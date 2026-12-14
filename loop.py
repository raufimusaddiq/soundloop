"""Headless score editor. Run python3 loop.py help for commands."""
import json
import math
import re
import sqlite3
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np

RATE = 44100
HELP = """python3 loop.py SESSION COMMAND [ARG]
  load FILE | show | edit JSON | snapshot NAME | restore NAME | render NAME
  serve   (one JSON array per line, e.g. ["demo","show"])
"""


def name(value):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", value):
        raise ValueError("Use letters, numbers, underscores or hyphens")
    return value


def number(x, lo, hi):
    if type(x) not in (int, float) or not lo <= x <= hi:
        raise ValueError(f"Expected number in [{lo}, {hi}]")
    return x


def validate(score):
    if set(score) != {"bpm", "beats", "gain_db", "tracks"}:
        raise ValueError("Expected bpm, beats, gain_db and tracks")
    number(score["bpm"], 50, 240)
    beats = number(score["beats"], 1, 64)
    number(score["gain_db"], -60, 12)
    tracks = score["tracks"]
    if not isinstance(tracks, dict) or not 1 <= len(tracks) <= 24:
        raise ValueError("Expected 1–24 tracks")
    budget = 2048
    for key, track in tracks.items():
        name(key)
        if set(track) != {"voice", "gain_db", "notes"}:
            raise ValueError("Expected voice, gain_db and notes")
        if track["voice"] not in ("kick", "hat", "bass", "keys"):
            raise ValueError("Unknown voice")
        number(track["gain_db"], -60, 6)
        for start, length, midi, velocity in track["notes"]:
            number(start, 0, beats - .001)
            number(length, .01, 16)
            number(midi, 21, 96)
            number(velocity, 0, 1)
            budget -= max(1, length)
            if budget < 0:
                raise ValueError("Score exceeds render budget")


def synth(voice, midi, n, seed):
    t = np.arange(n) / RATE
    p = 2 * np.pi * 440 * 2 ** ((midi - 69) / 12) * t
    if voice == "kick":
        y = np.sin(p + 24 * (1 - np.exp(-38*t))) * np.exp(-9*t)
    elif voice == "hat":
        noise = np.random.default_rng(seed).standard_normal(n)
        y = np.diff(noise, prepend=0) * .28 * np.exp(-44*t)
    elif voice == "bass":
        y = np.sin(p) + .22 * np.sin(2*p) + .11 * np.sin(3*p)
    else:
        y = np.sin(p + 1.3*np.sin(2*p)*np.exp(-7*t)) * np.exp(-2*t)
    return y * np.minimum(1, t*500) * np.minimum(1, (n-1-np.arange(n))/600)


def db(x):
    return round(20 * math.log10(x), 3) if x else None


def render(score, folder):
    step = RATE * 60 / score["bpm"]
    mix = np.zeros(round(step * score["beats"]))
    peaks = {}
    for key, track in score["tracks"].items():
        audio = np.zeros_like(mix)
        for i, (beat, length, pitch, vel) in enumerate(track["notes"]):
            start = round(beat * step)
            part = audio[start:start + round(length * step)]
            part += vel * synth(track["voice"], pitch, len(part), i)
        audio *= 10 ** (track["gain_db"]/20)
        peaks[key] = db(np.max(np.abs(audio)))
        mix += audio
    mix *= 10 ** (score["gain_db"]/20)
    folder.mkdir(parents=True, exist_ok=False)
    wav = folder / "mix.wav"
    with wave.open(str(wav), "wb") as out:
        out.setparams((1, 2, RATE, 0, "NONE", "NONE"))
        out.writeframes(np.rint(np.clip(mix, -1, 1)*32767).astype("<i2").tobytes())
    report = dict(wav=str(wav), track_peak_dbfs=peaks,
                  peak_dbfs=db(np.max(np.abs(mix))),
                  rms_dbfs=db(np.sqrt(np.mean(mix**2))),
                  clipped_samples=int(np.sum(np.abs(mix) > 1)))
    (folder / "score.json").write_text(json.dumps(score, indent=2))
    (folder / "report.json").write_text(json.dumps(report, indent=2))
    subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(wav), "-lavfi",
                    "showspectrumpic=s=1024x512:fscale=log", str(folder/"spectrum.png")],
                   check=True, stdin=subprocess.DEVNULL)
    return report


def merge(base, patch):
    if not isinstance(patch, dict):
        return patch
    result = dict(base) if isinstance(base, dict) else {}
    for k, v in patch.items():
        if v is None:
            result.pop(k, None)
        else:
            result[k] = merge(result.get(k), v)
    return result


def command(session, op, arg=None):
    name(session)
    def get(label):
        row = dbh.execute("SELECT score FROM scores WHERE session=? AND label=?",
                          (session, label)).fetchone()
        if not row:
            raise ValueError("Missing session or snapshot")
        return json.loads(row[0])

    if op == "render":
        return render(get("."), Path("renders") / session / name(arg))
    if op == "show":
        return get(".")
    with dbh:
        dbh.execute("BEGIN IMMEDIATE")
        if op == "snapshot":
            dbh.execute("INSERT INTO scores VALUES (?,?,?)",
                        (session, name(arg), json.dumps(get("."))))
            return {"snapshot": arg}
        if op == "restore":
            score = get(name(arg))
        elif op == "load":
            score = json.loads(Path(arg).read_text())
        elif op == "edit":
            score = merge(get("."), json.loads(arg) if isinstance(arg, str) else arg)
        else:
            raise ValueError(HELP)
        validate(score)
        dbh.execute("INSERT OR REPLACE INTO scores VALUES (?,?,?)",
                    (session, ".", json.dumps(score)))
    return {"session": session, "tracks": list(score["tracks"])}


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args or args == ["help"]:
        print(HELP)
        sys.exit()
    dbh = sqlite3.connect("soundloop.sqlite")
    dbh.execute("CREATE TABLE IF NOT EXISTS scores(session, label, score, PRIMARY KEY(session,label))")
    for line in sys.stdin if args == ["serve"] else [json.dumps(args)]:
        try:
            print(json.dumps(command(*json.loads(line))), flush=True)
        except Exception as exc:
            print(json.dumps({"error": str(exc)}), flush=True)
            if args != ["serve"]:
                sys.exit(1)
