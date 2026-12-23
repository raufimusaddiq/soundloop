import {createHash} from "node:crypto"
import {mkdtempSync,readFileSync} from "node:fs"
import {readScore,script} from "../../studio/compose.ts"
import {Project,canonical} from "../../studio/project.ts"
import {exportProject} from "../../studio/session.ts"
import * as score from "../../studio/score.ts"
import {publicError} from "../../studio/errors.ts"
import {encodeMidi} from "../../studio/midi.ts"
import {Soundloop,tools} from "../../studio/host.ts"
import {STOCK_TYPES} from "../../studio/mixer.ts"
import {MUSIC_HELP} from "../../studio/music.ts"
import {dispatch} from "../../studio/mcp.ts"
const sha=b=>createHash("sha256").update(b).digest("hex")
const root=mkdtempSync("artifacts/blood-rewrite/tmp/oracle-")
const write=async(name,v)=>Bun.write("fixtures/blood/"+name+".json",JSON.stringify(v,null,2)+"\n")
const header={source:"381f247d5531446839d8bae8982cc57468af4630",bun:Bun.version}
const inputs=[
 {bpm:120},{bpm:240},{bpm:33},
 {bpm:120,tempoMap:[{atTick:960,bpm:60}]},
 {bpm:120,tempoMap:[{atTick:0,bpm:120,curve:"linear"},{atTick:960,bpm:60}]},
 {bpm:93,tempoMap:[{atTick:123,bpm:49,curve:"linear"},{atTick:5227,bpm:231},{atTick:7300,bpm:88,curve:"step"}],meterMap:[{atTick:3840,numerator:3,denominator:4},{atTick:9600,numerator:7,denominator:8}]},
 {bpm:128,meterMap:[{atTick:0,numerator:6,denominator:8},{atTick:8640,numerator:9,denominator:16}]}
]
const rows=[]
for(const [i,t] of inputs.entries()){
 const rate=i===2?44100:i===6?96000:48000
 const ticks=[...new Set([0,1,22,959,960,961,3840,6720,12001,64*3840,...(t.tempoMap??[]).flatMap(x=>[x.atTick-1,x.atTick,x.atTick+1]),...(t.meterMap??[]).flatMap(x=>[x.atTick-1,x.atTick,x.atTick+1])])].filter(x=>x>=0).sort((a,b)=>a-b)
 const samples=ticks.map(tick=>{
  const frame=score.scoreTickToFrame(tick,t,rate)
  const bar=score.barAtTick(tick,t)
  return [tick,frame,score.scoreFrameToTick(frame,t,rate),bar,score.barStartTick(bar,t),score.bpmAtTick(tick,t),score.scoreTickToSeconds(tick,t),score.tickToFrame(tick,t.bpm,rate)]
 })
 rows.push({timing:t,rate,samples})
}
const errors=[]
for (const t of [{bpm:120,meterMap:[{atTick:3841,numerator:3,denominator:4}]},{bpm:120,meterMap:[{atTick:0,numerator:6,denominator:8},{atTick:7680,numerator:3,denominator:4}]}]){try{score.meterSegments(t);throw new Error("accepted")}catch(err){if(err.message==="accepted")throw err; errors.push({timing:t,error:publicError(err)})}}
const timing=JSON.stringify({...header,fields:["tick","frame","inverseTick","bar","barStartTick","bpm","seconds","legacyFrame"],rows,errors})
await Bun.write("fixtures/blood/timing.json",timing+"\n")
const host=new Soundloop(root)
const projects=[]
for(const name of ["house","drop"]){
 const source=readFileSync(`studio/${name}.js`,"utf8")
 const object=await readScore(source)
 const p=Project.create(`${root}/sessions/${name}`,object)
 const base=p.head()
 const plan=await host.call("plan",{session:name})
 const graph=await host.call("graph",{session:name})
 const raw=canonical(object)
 const midi=encodeMidi(object)
 const mutation={requestId:`change-${name}`,base,bpm:107}
 p.snapshot("original")
 const next=p.edit(mutation)
 const replay=p.edit(mutation)
 const diff=await host.call("diff",{session:name,before:base,after:next})
 const restored=p.restore("original",next,"undo")
 const bundle=exportProject(p)
 projects.push({name,source,score:object,objectHash:sha(raw),revision:base,midiHash:sha(midi),midiBytes:midi.length,expandedHash:sha(canonical(score.expandScore(object))),plan,graph,mutation,next,replay,diff,restored,bundleHash:sha(bundle)})
}
await write("projects",{...header,projects})
const notes=Array.from({length:4},(_,i)=>({id:`e${i}`,at:i*480,pitch:60+i*2,duration:360,velocity:82+i}))
const chords=[60,64,67,71].map((pitch,i)=>({...notes[i],pitch,at:0}))
const pattern={id:"lead",length:1920,notes}
const cases=[]
for (const [fn,args] of [
 ["humanize",[notes,1671,{atTicks:12,velocity:6}]],["swing",[notes,0.3333333333333333,{clampToLength:1920}]],
 ["modulate",[440,[{depth:-40,points:[{tick:0,value:0.25},{tick:240,value:1}]},{depth:100,points:[{tick:100,value:0.5},{tick:200,value:0.75}]}]]],
 ["phrase",[notes,{arc:"arch",breatheTicks:10,seed:11}]],["groove",[notes,"mpc16",0.75]],["voiceLead",[["Cmaj7","Am7","Dm7","G7"],{style:"drop2"}]],
 ["players",[pattern,55,{count:3,atTicks:7,durationTicks:6,cents:9,velocity:5,width:0.8}]],["strum",[chords,{spreadTicks:54,direction:"up"}]],
 ["note",["C#4"]],["note",["Gb3",{id:"root",at:17,duration:512,velocity:111}]],
 ["chord",["Fm7"]],["chord",["Dbmaj7"]],["chord",["Ab"]],["chord",["Eb"]],["chord",["Cmaj7",{voicing:"drop2",octave:3}]],
 ["scale",["D","minor"]],["bar",[9]],["barTick",[5,inputs[5]]],["barAt",[11000,inputs[5]]],["tickToFrame",[22,33,44100]],["seconds",[4567,inputs[5]]],["frameToTick",[18400,inputs[4]]],["bpmAt",[120,inputs[4]]]
]){
 const result=await script(`return await music.${fn}(...${JSON.stringify(args)})`)
 cases.push({fn,args,result})
}
await write("music",{...header,cases})
const catalog=await host.call("device",{})
const descriptors=[]
for (const type of STOCK_TYPES) descriptors.push(await host.call("device",{type}))
const listing=await dispatch(JSON.stringify({jsonrpc:"2.0",id:"list",method:"tools/list",params:{_meta:{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}),tools,host.call.bind(host))
const ordered=listing.result.tools.map(({name,description,inputSchema})=>[name,{description,inputSchema}])
if (JSON.stringify(Object.fromEntries(ordered))!==JSON.stringify(tools)) throw Error("reference discovery mismatch")
await Bun.write("fixtures/blood/discovery.json",JSON.stringify({...header,tools,descriptors})+"\n")
const wire=[]
for (const [id,method,params] of [[1,"initialize",{}],[2,"server/discover",{}],[3,"ping",{}],[4,"tools/call",{name:"read",arguments:{}}],[5,"tools/call",{name:"xyz",arguments:{}}],[6,"tools/call",{name:"phase",arguments:{session:"bad",a:"a",b:"b",bar:1,audio:"id"}}],[7,"tools/call",{name:"compare",arguments:{session:"bad"}}],[8,"not-an-op",{}]]){
 const input={id,jsonrpc:"2.0",method,params}
 const outcome=await dispatch(JSON.stringify(input),tools,host.call.bind(host))
 wire.push({input,outcome})
}
await write("contracts",{...header,stock:STOCK_TYPES,music:MUSIC_HELP.map(x=>x.name),schemas:Object.entries(tools).map(([name,s])=>({name,sha256:sha(canonical(s))})),devices:catalog.map(x=>({name:x.type,sha256:sha(canonical(x))})),wire})
console.log({inputs:rows.length,samples:rows.reduce((acc,x)=>acc+x.samples.length,0),projects:projects.map(p=>[p.name,p.revision,p.midiBytes]),cases:cases.length,wire:wire.length})
