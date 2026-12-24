import {createHash} from "node:crypto"
import {mkdtempSync,readFileSync,writeFileSync} from "node:fs"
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
const stereo=score("lead")
stereo.tracks[0].pan=-0.65
stereo.tracks.push({id:"echo",name:"Echo",pan:0.7,gainDb:-6,clips:[{pattern:"p",at:5,repeats:1,transpose:7}]})
const extended={fromFrame:0,untilFrame:2053}
const bus={
  ...stereo,
  sends:[{id:"parallel",from:"lead",to:"aux",tap:"postFader",gainDb:-10}],
  returns:[{id:"aux",output:"premaster",gainDb:-2}],
  devices:[
    {id:"trim",type:"stock.gain",params:{trimDb:-3}},
    {id:"control",type:"stock.limiter",params:{ceilingDbtp:-1,lookaheadMs:4}}
  ],
  chains:[{id:"insert",owner:"aux",order:["trim"]},{id:"output",owner:"master",order:["control"]}]
}
const fine=structuredClone(stereo)
fine.patterns[0].notes[0].detuneCents=10
const tape={
  ...stereo,
  devices:[{id:"motion",type:"stock.tape",params:{wowRateHz:3}}],
  automation:[{id:"depth",device:"motion",parameter:"wowDepthMs",unit:"ms",curve:"linear",points:[{tick:0,value:0},{tick:32,value:10}]}],
  chains:[{id:"mastering",owner:"master",order:["motion"]}]
}
const inputs = [
  ["synth",score("lead"),master],
  ["kick",score("kick"),master],
  ["seek",score("lead"),{fromFrame:257,untilFrame:1031}],
  ["expression",bent,master],
  ["track-automation",fade,master],
  ["stereo",stereo,extended],
  ["tap",stereo,{...extended,tap:"lead"}],
  ["insert-send-latency",bus,extended],
  ["fine-tuning",fine,extended],
  ["tape-automation",tape,extended]
]
const summary = channels => {
  const frames = channels[0].length
  const spotFrames = []
  for (let i = 0; i < 8; i++) spotFrames.push(i)
  for (let i = 1; i <= 14; i++) spotFrames.push(Math.floor(((frames - 1) * i) / 15))
  for (let i = frames - 8; i < frames; i++) spotFrames.push(i)
  const peak = [], rms = [], spot = []
  for (const c of channels) {
    let p = 0, kahan = 0, comp = 0
    for (let i = 0; i < c.length; i++) {
      const v = c[i]; const av = Math.abs(v); if (av > p) p = av
      const y = v * v - comp; const t = kahan + y; comp = (t - kahan) - y; kahan = t
    }
    peak.push(p); rms.push(Math.sqrt(kahan / frames)); spot.push(spotFrames.map(i => c[i]))
  }
  return {frames, channels: channels.length, peak, rms, spotFrames, spot}
}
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
    modes.push({requested:mode,actual:result.kernels,revision,plan,id:result.id,audio:summary(pcm.channels),same:null})
  }
  const [ts,wasm]=modes
  if(ts.revision!==wasm.revision||JSON.stringify(ts.plan)!==JSON.stringify(wasm.plan))throw Error(`${name}: unstable plan`)
  const {revision,plan}=ts
  rows.push({name,score:project,args,revision,plan,ts:{id:ts.id,actual:ts.actual,audio:ts.audio},wasm:{id:wasm.id,actual:wasm.actual,...(wasm.id===ts.id?{}:{audio:wasm.audio})}})
}
const fixture={commit:"381f247d5531446839d8bae8982cc57468af4630",bun:Bun.version,recorder:"tools/record-reference/render.mjs",input:"10 scores x ts/wasm kernels, studio/host.ts plan/bounce",source:"381f247d5531446839d8bae8982cc57468af4630",rows}
writeFileSync("fixtures/blood/render.json",JSON.stringify(fixture)+"\n")
