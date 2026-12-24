import {createHash} from "node:crypto"
import {inflateSync} from "node:zlib"
import {FLAC_ST16,FLAC_M24} from "../../studio/p1-sfz-packs.fixtures.ts"
import {parseSfz,replayTriggers,decodeFlac} from "../../studio/sfz.ts"
import {writeZip,readZip} from "../../studio/dawproject.ts"
import {parseSectionIntents} from "../../studio/rules.ts"
import {renderPng} from "../../studio/png.ts"
const sha=b=>createHash("sha256").update(b).digest("hex")
const flac=[FLAC_ST16,FLAC_M24].map((data,idx)=>{
 const bytes=Buffer.from(data,"base64")
 const {sampleRate,channels}=decodeFlac(bytes)
 return {generator:idx===0?"legacy-flac-stereo16":"legacy-flac-mono24",sampleRate,frames:channels[0].length,sha256:sha(bytes),channels:channels.map(a=>sha(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)))}
})
const zip=writeZip([{name:"a.txt",data:Buffer.from("hi")},{name:"saved.bin",data:Uint8Array.of(1,2,255),store:true}])
const commented=Buffer.concat([zip,Buffer.from("x")])
commented.writeUInt16LE(1,zip.length-2)
const archives=[zip,commented].map(b=>({data:b.toString("base64"),files:readZip(b).map(f=>({name:f.name,sha:sha(f.data)}))}))
const mapping="<region> sample=a.wav key=60 seq_length=2 seq_position=1\n<region> sample=b.wav key=60 seq_length=2 seq_position=2\n<region> sample=release.wav key=60 trigger=release rt_decay=6"
const notes=[0,240,480].map(start=>({start,dur:240,pitch:60,velocity:100}))
const events=replayTriggers(parseSfz(mapping).regions,notes,48000).map(({frame,on,hits})=>({frame,on,hits:hits.map(({index,gain})=>({index,gain}))}))
const intents=['{"03":"breakdown","3":"sustain"}','{"21":"lift","3":"release"}','[{"bar":5,"intent":"lift"},{"bar":3,"intent":"breakdown"}]'].map(input=>({input,result:JSON.stringify(Object.fromEntries(parseSectionIntents(JSON.parse(input))))}))
const images=['<svg width="30" height="8"><text x="0" y="7" fill="#ffffff">é1</text></svg>','<svg width="12" height="8"><rect x="1" y="1" width="10" height="5" fill="#00ff00"/></svg>'].map(svg=>{
 const png=Buffer.from(renderPng(svg));const parts=[]
 for(let i=8;i<png.length;){const n=png.readUInt32BE(i);if(png.subarray(i+4,i+8).toString()==="IDAT")parts.push(png.subarray(i+8,i+8+n));i+=12+n}
 const raw=inflateSync(Buffer.concat(parts))
 const width=png.readUInt32BE(16),height=png.readUInt32BE(20)
 const rgba=Buffer.alloc(width*height*4)
 for(let y=0;y<height;y++){const p=y*(1+width*4);if(raw[p]!==0)throw Error("filter");raw.copy(rgba,y*width*4,p+1,p+1+width*4)}
 return {svg,width,height,rgba:sha(rgba)}
})
await Bun.write("fixtures/blood/media.json",JSON.stringify({commit:"381f247d5531446839d8bae8982cc57468af4630",bun:Bun.version,recorder:"tools/record-reference/media.mjs",input:"studio/sfz.ts, dawproject.ts, rules.ts, png.ts, fixtures",source:"381f247d5531446839d8bae8982cc57468af4630",flac,archives,mapping,notes,events,intents,images})+"\n")
