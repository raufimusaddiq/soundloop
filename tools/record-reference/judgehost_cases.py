import json, subprocess, tempfile, hashlib, struct, base64
from pathlib import Path
REPO=Path('/home/ubuntu/soundloop'); D=REPO/'artifacts/blood-rewrite'; EXE=str(D/'bin/reference-cli')
def go(home,name,arg):
    x=subprocess.run([EXE,name,json.dumps(arg)],cwd=home,env=dict(HOME=home,TMPDIR=home,SOUNDLOOP_HOME=home,PATH='/usr/bin'),capture_output=True,timeout=600)
    txt=(x.stdout or x.stderr).decode()
    if x.returncode!=0: raise RuntimeError(f"{name} rc={x.returncode}: {txt[:800]}")
    return json.loads(txt)
def synth_wav():
    samples=[]
    for _ in range(1200): samples += [0,16384,49152,16384]
    data=b''.join(struct.pack('<H',x) for x in samples)
    hdr=b'RIFF'+struct.pack('<I',36+len(data))+b'WAVEfmt '+struct.pack('<IHHIIHH',16,1,1,48000,96000,2,16)+b'data'+struct.pack('<I',len(data))
    return hdr+data
def long_wav():
    frames=96000; vals=[]
    for i in range(frames):
        amp=8000 if i<48000 else 24000
        vals.append(32768+amp if i%2==0 else 32768-amp)
    data=b''.join(struct.pack('<H',x) for x in vals)
    hdr=b'RIFF'+struct.pack('<I',36+len(data))+b'WAVEfmt '+struct.pack('<IHHIIHH',16,1,1,48000,96000,2,16)+b'data'+struct.pack('<I',len(data))
    return hdr+data
SW=synth_wav(); SID=hashlib.sha256(SW).hexdigest(); LW=long_wav(); LID=hashlib.sha256(LW).hexdigest()
assets={SID: base64.b64encode(SW).decode(), LID: base64.b64encode(LW).decode()}
def mk(score, audios=(), asset_list=()):
    home=tempfile.mkdtemp(dir=str(D/'tmp'),prefix='jhcase')
    c=go(home,'create',{"source":"return "+json.dumps(score)})
    sid=c['session']; rev=c['revision']
    for aid,data in audios:
        p=Path(home)/'sessions'/sid/'exports'; p.mkdir(parents=True,exist_ok=True); (p/f'{aid}.wav').write_bytes(data)
    for name,data in asset_list:
        p=Path(home)/'sessions'/sid/'assets'; p.mkdir(parents=True,exist_ok=True); (p/name).write_bytes(data)
    return home,sid,rev
def short_score(devices=None, chains=None, sections=None, bpm=120, pat_len=1920, notes=None):
    s={"version":1,"bpm":bpm,"patterns":[{"id":"p","length":pat_len,"notes":notes or [{"id":"n1","at":0,"duration":960,"pitch":60,"velocity":100}]}],"tracks":[{"id":"lead","name":"Lead","clips":[{"pattern":"p","at":0,"repeats":1,"transpose":0}]}],"devices":devices or [{"id":"syn","type":"stock.synth","params":{}}],"chains":chains or [{"id":"c1","owner":"lead","order":["syn"]}]}
    if sections is not None: s['sections']=sections
    return s
cases=[]
score=short_score([{"id":"syn","type":"stock.synth","params":{}},{"id":"comp","type":"stock.compressor","params":{}}],[{"id":"c1","owner":"lead","order":["syn","comp"]}])
home,sid,rev=mk(score); exp=go(home,'mix',{"session":sid,"fromFrame":2400,"untilFrame":24000})
cases.append({"name":"compressor","score":score,"args":{"fromFrame":2400,"untilFrame":24000},"expected":exp})
score=short_score([{"id":"syn","type":"stock.synth","params":{}},{"id":"lim","type":"stock.limiter","params":{"inputGainDb":12,"ceilingDbtp":-1}}],[{"id":"c1","owner":"lead","order":["syn"]},{"id":"c2","owner":"master","order":["lim"]}])
home,sid,rev=mk(score); exp=go(home,'mix',{"session":sid})
cases.append({"name":"limiter","score":score,"args":{},"expected":exp})
score=short_score([{"id":"smp","type":"stock.sampler","asset":SID,"params":{}}],[{"id":"c1","owner":"lead","order":["smp"]}]); score['assets']=[{"id":SID,"hash":SID,"meta":{"role":"sample"}}]
home,sid,rev=mk(score,asset_list=[(SID,SW)]); exp=go(home,'mix',{"session":sid})
cases.append({"name":"sampler","score":score,"args":{},"expected":exp})
score=short_score([{"id":"syn","type":"stock.synth","params":{}},{"id":"rev","type":"stock.reverb","params":{"decayS":4.0,"preDelayMs":20}}],[{"id":"c1","owner":"lead","order":["syn"]},{"id":"c2","owner":"master","order":["rev"]}])
home,sid,rev=mk(score); exp=go(home,'mix',{"session":sid,"verifyTails":True,"monoTones":True})
cases.append({"name":"reverbTail","score":score,"args":{"verifyTails":True,"monoTones":True},"expected":exp})
mix_until=327360
exp=go(home,'mix',{"session":sid,"revision":rev,"fromFrame":2400,"untilFrame":mix_until,"verifyTails":True,"monoTones":True})
cases.append({"name":"mixAllOptions","score":score,"args":{"revision":rev,"fromFrame":2400,"untilFrame":mix_until,"verifyTails":True,"monoTones":True},"expected":exp})
pat_notes=[{"id":"n1","at":0,"duration":3840,"pitch":60,"velocity":100},{"id":"n2","at":3840,"duration":3840,"pitch":64,"velocity":120}]
score=short_score([{"id":"syn","type":"stock.synth","params":{}}],[{"id":"c1","owner":"lead","order":["syn"]}],sections=[{"id":"intro","startBar":1,"energyTarget":0.3},{"id":"lift","startBar":2,"energyTarget":0.7}],bpm=240,pat_len=7680,notes=pat_notes)
home,sid,rev=mk(score,audios=[(LID,LW)])
args={"textOnly":True,"sectionBars":[1,2],"sectionIntents":{"2":"lift"}}
exp=go(home,'review',{"session":sid,"audio":LID,**args})
cases.append({"name":"sectionChange","score":score,"audioId":LID,"args":args,"expected":exp})
score=short_score()
home,sid,rev=mk(score,audios=[(SID,SW)])
args={"detailed":True,"sectionBars":[{"bar":1,"role":"intro"}],"sectionIntents":{"2":"lift"},"source":"return \"ok\"","textOnly":True,"reference":SID,"vocal":SID,"bed":SID}
exp=go(home,'review',{"session":sid,"audio":SID,**args})
cases.append({"name":"reviewAllOptions","score":score,"audioId":SID,"args":args,"expected":exp})
p=REPO/'fixtures/blood/judgehost_cases.json'
p.write_text(json.dumps({"assets":assets,"cases":cases},separators=(',',':'))+'\n')
print('wrote', p.stat().st_size)