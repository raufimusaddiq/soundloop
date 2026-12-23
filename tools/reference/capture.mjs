import {parseProgram} from "psychoscript"
import {Soundloop} from "../../studio/host.ts"
import {canonical} from "../../studio/project.ts"
import {listPatches,getPatch} from "../../studio/dsp/patches.ts"
import {compileDsl} from "../../studio/dsp/compiler.ts"
import {createHash} from "node:crypto"
const head={source:"381f247d5531446839d8bae8982cc57468af4630",bun:Bun.version}
const host=new Soundloop(process.env.SOUNDLOOP_HOME)
const sha=s=>createHash("sha256").update(s).digest("hex")
const patches=[]
const trees=[]
const offsets=source=>{
 const parsed=parseProgram(source)
 if (!parsed.ok) return {error:parsed.error.location}
 const nodes=[]
 const visit=node=>{
  if(Array.isArray(node)){for(const item of node)visit(item);return}
  if(node===null||typeof node!=="object")return
  if(node.loc&&node.type){
   const {start,end}=node.loc
   nodes.push([node.type,node.start,node.end,start.line,start.column,end.line,end.column])
  }
  for(const key of Object.keys(node).sort())if(!["loc","range"].includes(key))visit(node[key])
 }
 visit(parsed.program)
 return {nodes}
}
for(const {name} of listPatches()){
 const {source}=getPatch(name)
 const {nodes}=offsets(source)
 if(!nodes)throw Error("cannot parse "+name)
 trees.push({name,nodeCount:nodes.length,spanHash:sha(JSON.stringify(nodes))})
 const {ok,work,memoryBytes,...meta}=await host.call("dsl",{source})
 if(!ok) throw new Error(name)
 patches.push({name,sourceHash:sha(source),descriptionHash:sha(canonical(meta)),work,memoryBytes})
}
const invalid=[]
for (const src of [
 "function voice(v,p,s,d){return nowhere(v.freq)}",
 "function voice(v,p,s,d){return voice(v,p,s,d)}",
 "function voice(v,p,s,d){while(true){}return 0}",
 "function voice(v,p,s,d){let x=0;for(let i=0;i<65;i++)x+=i;return x}",
 "function voice(v,p,s,d) {const x = v.freq}",
 "function process(inL,inR,p,s,d,ctx){return inL}",
 "const polyphony = 33\nfunction voice(v,p,s,d){return 0}",
 "const delays = {q: 9000000}\nfunction voice(v,p,s,d){return 0}",
 "function voice(v,p,s,d){return v.unknown}",
 "function voice(v,p,s,d) { return NaN }",
 "function voice(v,p,s,d){return eval('bad')}",
 "function process(inL,inR,p,s,d,ctx){return [inL,inR,inL]}"
]){
 const r=compileDsl(src)
 if(!r.ok)invalid.push({source:src,...r.error});else console.log("accepted prior",src)
}
const raw = [
  '{"n":-0,"x":1.0,"large":1e21}',
  '{"k":1,"k":2,"nested":{"x":null,"x":"last"}}',
  '{"lone":"\\ud800","low":"\\udfff"}',
  '{"10":1,"9":2,"first":"a","𝄞":"b","\\ue000":"c"}'
].map(input=>{
  const text=canonical(JSON.parse(input))
  return {input,text,hash:sha(text)}
})
const identity=[]
for (const value of [
 {z:0,a:1,foo:[null,true,"🎵\t\n"]},
 {"2":"y","10":"x",z:null,n:-0,x:1e-7},
 {"é":"\u0001","𐀀":"Ω","\uE000":"\b\\\"", "😊":-1.25e-5},
 JSON.parse('{"__proto__":{"constructor":true},"0":0,"a":1,"4294967295":5,"4294967294":6}'),
 [1e21,1e20,1e-6,1e-7,Number.MIN_VALUE,Number.MAX_VALUE,0.000124,0.30000000000000004]
]) {
 const text=canonical(value);identity.push({value,text,hash:sha(text)})
}
await Bun.write("fixtures/blood/dsp.json",JSON.stringify({...head,patches,invalid},null,2)+"\n")
await Bun.write("fixtures/blood/identity.json",JSON.stringify({...head,identity,raw},null,2)+"\n")
console.log({compiled:patches.length,invalid:invalid.length,identity:identity.length})
const examples=["a + b;","let a = 1\nlet b = 2;","(a + b) * c;","let a = -2 ** 2","let a = 1 ?? 2 || 3","const x;","1_000","0b101","(a ?? b) && c;","(-2) ** 2","const label='🎵';"].map(source=>({source,...offsets(source)}))
await Bun.write("fixtures/blood/positions.json",JSON.stringify({...head,trees,examples},null,2)+"\n")
