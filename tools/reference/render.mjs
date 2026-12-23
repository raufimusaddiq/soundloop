import {createHash} from "node:crypto"
import {mkdtempSync,readFileSync} from "node:fs"
import {Soundloop} from "../../studio/host.ts"
import {decodeWav} from "../../studio/wav.ts"

const sha = bytes => createHash("sha256").update(bytes).digest("hex")
const note = {id:"n",at:0,pitch:60,duration:48,velocity:100}
const score = (id,expression) => ({
  version:1,bpm:120,
  patterns:[{id:"p",length:960,notes:[{...note,...(expression?{expression}:{})}]}],
  tracks:[{id,name:id,clips:[{pattern:"p",at:0,repeats:1,transpose:0}]}]
})
const master = {fromFrame:0,untilFrame:1031}
const bent = score("lead",{bend:[{offsetTick:0,semitones:0},{offsetTick:32,semitones:2}]})
const fade = score("lead")
fade.automation = [
  {id:"gain",target:{kind:"track",id:"lead",parameter:"gainDb"},unit:"dB",curve:"linear",points:[{tick:0,value:-12},{tick:32,value:-3}]},
  {id:"cc",target:{kind:"track",id:"lead",parameter:"cc11"},unit:"cc",curve:"linear",points:[{tick:0,value:127},{tick:32,value:100}]}
]
const inputs = [
  ["synth",score("lead"),master],
  ["kick",score("kick"),master],
  ["seek",score("lead"),{fromFrame:257,untilFrame:1031}],
  ["expression",bent,master],
  ["track-automation",fade,master],
  ["tap",score("lead"),{...master,tap:"lead"}]
]
const rows=[]
for(const [name,project,args] of inputs){
  const modes=[]
  for(const mode of ["ts","wasm"]){
    process.env.SOUNDLOOP_KERNELS=mode
    const root=mkdtempSync("artifacts/blood-rewrite/tmp/render-")
    const host=new Soundloop(root)
    const {session,revision}=await host.call("create",{source:`return ${JSON.stringify(project)}`})
    const plan=await host.call("plan",{session,...args})
    const result=await host.call("bounce",{session,...args,verifyCache:true})
    const bytes=readFileSync(`${root}/sessions/${session}/exports/${result.id}.wav`)
    const pcm=decodeWav(bytes)
    if(!result.verification.identical||sha(bytes)!==result.id||pcm.channels.length!==2||pcm.channels[0].length!==plan.frames||
       pcm.channels.some(c=>!c.every(Number.isFinite)||!c.some(x=>x!==0))) throw Error(`${name}: invalid reference`)
    modes.push({requested:mode,actual:result.kernels,revision,plan,id:result.id,pcm:pcm.channels.map(c=>Buffer.from(c.buffer,c.byteOffset,c.byteLength).toString("base64"))})
  }
  const [ts,wasm]=modes
  if(ts.revision!==wasm.revision||JSON.stringify(ts.plan)!==JSON.stringify(wasm.plan))throw Error(`${name}: unstable plan`)
  const {revision,plan}=ts
  rows.push({name,score:project,args,revision,plan,ts:{id:ts.id,actual:ts.actual,pcm:ts.pcm},wasm:{id:wasm.id,actual:wasm.actual,...(wasm.id===ts.id?{}:{pcm:wasm.pcm})}})
}
await Bun.write("fixtures/blood/render.json",JSON.stringify({source:"381f247d5531446839d8bae8982cc57468af4630",bun:Bun.version,rows},null,2)+"\n")
