"""Run from the soundloop directory: python3 example.py"""
import json
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

session = uuid4().hex[:10]
with subprocess.Popen([sys.executable, "loop.py", "serve"], text=True,
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE) as engine:
    def run(*args):
        print(json.dumps([session, *args]), file=engine.stdin, flush=True)
        result = json.loads(engine.stdout.readline())
        if "error" in result:
            raise RuntimeError(result["error"])
        return result

    try:
        run("load", "demo.json")
        run("snapshot", "original")
        first = run("render", "first")
        print(first)
        gain = run("show")["gain_db"]
        run("edit", {"gain_db": gain - first["peak_dbfs"] - 2})
        revised = run("render", "revised")
        print(revised)
        assert not revised["clipped_samples"] and abs(revised["peak_dbfs"] + 2) < .01
        run("restore", "original")
        restored = run("render", "restored")
        assert Path(first["wav"]).read_bytes() == Path(restored["wav"]).read_bytes()
        print("Restored WAV matches byte for byte.")
    finally:
        engine.stdin.close()
