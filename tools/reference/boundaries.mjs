import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import {existsSync,readFileSync,readdirSync,mkdirSync,writeFileSync,mkdtempSync} from "node:fs"
import {Project,canonical,validate} from "../../studio/project.ts"
import {exportProject,importProject} from "../../studio/session.ts"
import {Soundloop,tools} from "../../studio/host.ts"
import {publicError} from "../../studio/errors.ts"
import {readScore,script} from "../../studio/compose.ts"
import {dispatch} from "../../studio/mcp.ts"
const root=mkdtempSync("artifacts/blood-rewrite/tmp/rejections-")
const dir=root+"/sessions/source"
const sha=v=>createHash("sha256").update(v).digest("hex")
const header={source:"381f247d5531446839d8bae8982cc57468af4630",bun:Bun.version}
const save=async (name,data)=>Bun.write(`fixtures/blood/${name}.json`,JSON.stringify({...header,...data},null,2)+"\n")
const original=await readScore(readFileSync("studio/house.js","utf8"))
const p=Project.create(dir,original)
const manifest=()=>readFileSync(dir+"/project.json","utf8")
const versions=[]
const capture=(op,request,revision)=>versions.push({op,request,revision,manifest:manifest()})
const initial=p.head()
capture("create",original,initial)
capture("snapshot","original",p.snapshot("original"))
const update={base:initial,requestId:"x",bpm:107}
const next=p.edit(update)
capture("edit",update,next)
capture("edit",update,p.edit(update))
const noop={base:next,requestId:"noop",bpm:107}
capture("edit",noop,p.edit(noop))
const restore={base:next,requestId:"return",name:"original"}
capture("restore",restore,p.restore(restore.name,restore.base,restore.requestId))
const head=p.head()
function fail(fn){
  try { fn() } catch(e){return publicError(e)}
  throw Error("reference accepted invalid input")
}
const snapshot=()=>readdirSync(dir,{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>{
  const path=`${f.parentPath}/${f.name}`
  return [path.slice(dir.length),sha(readFileSync(path))]
}).sort()
const rejected=[]
for(const [name,fields] of Object.entries({
 stale:{base:initial,bpm:64},conflict:{requestId:"x",bpm:97},invalidTempo:{bpm:-1},badOrder:{order:{track:["kick","kick"]}},
 unknownEntity:{remove:[{kind:"track",id:"missing"}]},unknownField:{replace:[{kind:"track",...original.tracks[0],mystery:1}]},
 invalidMix:{replace:[{kind:"track",...original.tracks[0],output:"missing-bus"}]},
 badKind:{remove:[{kind:"toString",id:"missing"}]},emptyRequest:{requestId:" "},
 invalidGrid:{meterMap:[{atTick:3841,numerator:3,denominator:4}]}
})){
 const input={base:head,requestId:name,...fields}
 const before=snapshot()
 const error=fail(()=>p.edit(input))
 assert.deepEqual(snapshot(),before)
 rejected.push({name,input,error})
}
const badScores=[]
for(const data of [{...original,unknown:true},{...original,bpm:-1},{...original,tracks:[]},{...original,tracks:[original.tracks[1],original.tracks[1]]}]){
 badScores.push({data,error:fail(()=>validate(data))})
}
const goodBundle=JSON.parse(exportProject(p))
const corrupt=[]
for(const [name,change] of [
 ["invalid-key",b=>{b.objects["../bad"]="{}"}],
 ["bad-object",b=>{b.objects[Object.keys(b.objects)[0]]="{}"}],
 ["bad-record",b=>{b.revisions[b.head]="{}"}],
 ["dangling-parent",b=>{delete b.revisions[next]}],
 ["missing-snapshot",b=>{b.snapshots.other="a".repeat(64)}],
 ["bad-asset",b=>{b.assets["0".repeat(64)]="AA=="}],
 ["bad-blob",b=>{b.blobs["a".repeat(64)]="AA=="}],
 ["occupied",()=>{}]
]){
 const b=structuredClone(goodBundle)
 change(b)
 const to=`${root}/dest-${name}`
 if(name==="occupied"){mkdirSync(to);writeFileSync(to+"/keep","preserved")}
 const error=fail(()=>importProject(JSON.stringify(b),to))
 error.message=error.message.replaceAll(to,"<target>")
 assert.equal(existsSync(to),name==="occupied")
 if(existsSync(to))assert.deepEqual(readdirSync(to),["keep"])
 corrupt.push({name,error})
}
const pin=[]
for(const ref of [{patch:"fm_ep"},{source:"patch:fm_ep"},{source:"fm_ep"}]){
 const device={id:"d",type:"dsl",params:{},...ref}
 const created=Project.create(root+"/pin-"+pin.length,{...original,devices:[device]})
 const edited=Project.create(root+"/e-"+pin.length,original)
 const after=edited.edit({base:edited.head(),requestId:"pin",replace:[{kind:"device",...device}]})
 const actual=edited.read().devices[0]
 assert(!("patch" in actual))
 pin.push({device,created:created.head(),edited:after,sourceHash:sha(actual.source)})
}
const blob=new Uint8Array([0,3,4,255]),asset=new Uint8Array([5,4,3,2,1])
const withState={...original,devices:[{id:"plugin",type:"plugin",plugin:"clap:test",state:sha(blob),params:{}}],assets:[{id:"available",hash:sha(asset)},{id:"offline",hash:sha("missing")}]}
const stateDir=root+"/state"
const s=Project.create(stateDir,withState)
mkdirSync(stateDir+"/assets",{recursive:true})
writeFileSync(stateDir+"/objects/"+sha(blob),blob)
writeFileSync(stateDir+"/assets/"+sha(asset),asset)
const mediaBundle=JSON.parse(exportProject(s))
const broken=structuredClone(mediaBundle)
delete broken.blobs[sha(blob)]
const missingBlob=fail(()=>importProject(JSON.stringify(broken),root+"/invalid-state"))
assert(!existsSync(root+"/invalid-state"))
const valid=importProject(JSON.stringify(mediaBundle),root+"/ok-state")
assert.equal(valid.head(),s.head())
const brokenFile=dir+"/revisions/"+head+".json"
writeFileSync(brokenFile,"{}")
const damagedRevision=fail(()=>p.read(head))
await save("storage",{versions,rejected,badScores,goodBundle,corrupt,pin,mediaBundle,missingBlob,damagedRevision})
const scripts=[]
for(const code of ["return [Object.keys(music),typeof music.missing]","return music.note(60)","return {a:NaN,b:undefined,c:null}","return [music.bar(9),await music.bar(9)]","return music.chord('Fm7',null)","const x = 2\r\nreturn x + 1","return music.note('H4')","return music.bar(0)","return music.bar('2')","return music.note('C4',null)"]){
 try{scripts.push({code,value:await script(code)})}catch(e){try{scripts.push({code,error:JSON.parse(e.message)})}catch{scripts.push({code,error:e.message})}}
}
const current=new Soundloop(root)
const requests=[null,[],{jsonrpc:"2.0",method:"notifications/initialized"},{jsonrpc:"2.0",id:1,method:"ping",params:{_meta:{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}]
for(const [name,args] of [["device",{type:"stock.gain"}],["list",{}],["device",{type:12}],["device",{type:"stock.gain",extra:true}],["plugins.scan",{dirs:["/input"]}],["read",{session:"../invalid"}],["read",{session:"absent"}],["plan",{session:"source",fromFrame:1.7}]]){
 requests.push({jsonrpc:"2.0",id:requests.length,method:"tools/call",params:{name,arguments:args}})
}
const rpc=[]
for(const line of ["{", ...requests.map(r=>JSON.stringify(r))]){
 const response=await dispatch(line,tools,current.call.bind(current))
 rpc.push({line,response:response??null})
}
const oversized=await dispatch("x".repeat(8*1024*1024+1),tools,current.call.bind(current))
const cli=[]
const scratch=`${root}/client`
mkdirSync(scratch)
const request='{"type":"stock.gain"}'
writeFileSync(scratch+"/query.json",request)
for(const args of [["--version"],["-V"],["version","--json"],["device","stock.gain"],["device","@query.json"],["device","--file","query.json"],["device","--stdin"],["read"],["device",'{"type":2}'],["not-soundloop"],["dsl","{ const x = 1; }"]]){
 const result=Bun.spawnSync([process.execPath,`${process.cwd()}/studio/cli.ts`,...args],{cwd:scratch,stdin:Buffer.from(request),env:{...process.env,SOUNDLOOP_HOME:process.cwd()+"/"+scratch+"/home",SOUNDLOOP_REGISTRY:""}})
 cli.push({args,exitCode:result.exitCode,stdout:result.stdout.toString(),stderr:result.stderr.toString()})
}
assert(cli[0].exitCode===0&&cli.at(-2).exitCode===1)
await save("boundaries",{scripts,rpc,oversized,request,cli})
console.log({rejected:rejected.map(x=>x.error.code),scripts:scripts.length,corrupt:corrupt.length,cli:cli.length,rpc:rpc.length})
