#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, shutil
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
COMMIT = "381f247d5531446839d8bae8982cc57468af4630"
SPECS = {
 "contracts": ("record.mjs", "studio/host.ts tools/STOCK_TYPES/MUSIC_HELP/mcp.ts"),
 "projects": ("record.mjs", "studio/house.js, studio/drop.js"),
 "music": ("record.mjs", "studio/music.ts helpers"),
 "timing": ("record.mjs", "studio/score.ts timing functions"),
 "discovery": ("record.mjs", "studio/host.ts tools, STOCK_TYPES, mcp.ts dispatch"),
 "dsp": ("capture.mjs", "studio/dsp/patches.ts, studio/dsp/compiler.ts"),
 "identity": ("capture.mjs", "studio/project.ts canonical"),
 "positions": ("capture.mjs", "psychoscript parseProgram on patches and 11 sources"),
 "storage": ("boundaries.mjs", "studio/project.ts, studio/session.ts"),
 "boundaries": ("boundaries.mjs", "studio scripts/rpc/cli boundary behavior"),
}
def run(name):
    script, inp = SPECS[name]
    base = ROOT / "artifacts/blood-rewrite/tmp/testtrust2"
    base.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="rec-", dir=str(base)))
    try:
        for item in ("studio", "package.json", "bun.lock", "tsconfig.json"):
            p = ROOT / item
            if p.exists(): os.symlink(p, tmp / item)
        (tmp / "fixtures/blood").mkdir(parents=True)
        (tmp / "artifacts/blood-rewrite/tmp").mkdir(parents=True)
        home = tmp / "home"; home.mkdir()
        env = dict(os.environ)
        env["SOUNDLOOP_HOME"] = str(home)
        env.pop("SOUNDLOOP_REGISTRY", None); env.pop("SOUNDLOOP_PLUGIN_PATH", None); env.pop("SOUNDLOOP_KERNELS", None)
        subprocess.run(["bun", str(ROOT / "tools/reference" / script)], cwd=str(tmp), env=env, check=True, stdout=subprocess.DEVNULL)
        gen = json.loads((tmp / "fixtures/blood" / (name + ".json")).read_text())
        gen.pop("source", None); gen.pop("bun", None)
        out = {"commit": COMMIT, "bun": "1.4.5", "recorder": "tools/record-reference/reproduce_legacy.py", "input": inp, "source": COMMIT}
        out.update(gen)
        text = json.dumps(out, separators=(",", ":")) + "\n"
        (ROOT / "fixtures/blood" / (name + ".json")).write_text(text)
        return True
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
if __name__ == "__main__":
    names = sys.argv[1:] or list(SPECS)
    for n in names:
        if n not in SPECS: raise SystemExit("unknown fixture " + n)
        run(n)
        print("recorded", n)
