import json,os,subprocess,sys,tempfile
from pathlib import Path
d=Path(__file__).resolve().parents[1]
rows=json.load(open(d.parents[1]/'fixtures/blood/render.json'))['rows']
def go(exe,home,name,arg):
    x=subprocess.run(['nice','-n','19',exe,name,arg],cwd=home,env=dict(HOME=home,TMPDIR=home,SOUNDLOOP_HOME=home,PATH='/usr/bin'),capture_output=True,timeout=60)
    t=(x.stdout or x.stderr).decode()
    try:return x.returncode,json.loads(t)
    except Exception:return x.returncode,t[:200]
def diff(a,b,path=''):
    if isinstance(a,dict) and isinstance(b,dict):
        o=[] if list(a)==list(b) else [path+' keys %s != %s'%(list(a),list(b))]
        return o+[z for k in a if k in b for z in diff(a[k],b[k],path+'.'+k)]
    if isinstance(a,list) and isinstance(b,list) and len(a)==len(b):return [z for i in range(len(a)) for z in diff(a[i],b[i],path+'[%d]'%i)]
    if isinstance(a,(int,float)) and isinstance(b,(int,float)) and abs(a-b)<=1e-6*max(1,abs(a)):return []
    return [] if a==b else ['%s %s != %s'%(path,str(a)[:90],str(b)[:90])]

import re
root=d.parents[1];src=(root/'blood/rules/rules_tests.blood').read_text();e=str(d/'bin/reference-cli');cases=[];seen=set()
for m in re.finditer(r'(?:let (\w+)[^=\n]*= (?:j\()?)"((?:[^"\\]|\\.)*)"',src):
    try:v=json.loads(json.loads('"'+m[2]+'"'))
    except Exception:continue
    if not isinstance(v,dict) or 'patterns' not in v or m[2] in seen:continue
    seen.add(m[2]);runs=[]
    with tempfile.TemporaryDirectory(dir=d/'tmp') as h:
        c=go(e,h,'create','return '+json.dumps(v))
        if c[0]:print(m[1],'create refused',str(c[1])[:200]);continue
        for o in ({},dict(sectionBars=[1,5]),dict(sectionBars=[1,3]),dict(sectionBars=[1,3],sectionIntents={'3':'sustain'}),dict(maxRepeats=5),dict(maxRepeats=0)):
            x=go(e,h,'critique',json.dumps(dict(o,session=c[1]['session'])))
            runs.append(dict(args=o,**(dict(checks=x[1]) if x[0]==0 else dict(error=x[1]['code']+': '+x[1]['message']))))
    cases.append(dict(name=m[1],score=v,runs=runs))
    print(m[1],[ (r.get('error') or [c['id'][:9]+':'+c['status'] for c in (r['checks'] if isinstance(r['checks'],list) else r['checks'].get('checks',[]))]) for r in runs][:3])
out=json.dumps(dict(cases=cases),separators=(',',':'),ensure_ascii=False)+'\n'
(root/'fixtures/blood/critique.json').write_text(out);print(len(out),len(cases),json.dumps(cases[0]['runs'][0])[:500])
