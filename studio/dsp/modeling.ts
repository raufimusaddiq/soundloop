import { parseProgram } from "psychoscript"

// Pure building blocks are ordinary PsychoScript. Link only referenced
// functions; the compiler counts their expanded work exactly like user code.
const library = `
function tune(hz,cents) { return hz*Math.pow(2,cents/1200) }
function bowForce(relativeSpeed,pressure,grip) {
  const u=relativeSpeed*Math.max(0,grip)
  return Math.max(0,pressure)*2*u/(1+u*u)
}
function reedFlow(delta,opening,stiffness) {
  const gap=clamp(opening-delta/Math.max(0.0001,stiffness),0,1)
  return gap*(delta<0?-1:1)*Math.sqrt(Math.abs(delta))
}
function lipFlow(delta,aperture) {
  return clamp(aperture,0,1)*(delta<0?-1:1)*Math.sqrt(Math.abs(delta))
}
function slew(previous,target,riseS,fallS,sr) {
  const seconds=target>previous?riseS:fallS
  if(seconds<=0) return target
  return previous+(target-previous)*(1-Math.exp(-1/(seconds*sr)))
}
function dcBlock(input,previousInput,previousOutput,hz,sr) {
  const r=Math.exp(-2*Math.PI*clamp(hz/sr,0.000001,0.49))
  return (1+r)*0.5*(input-previousInput)+r*previousOutput
}
function panL(position) { return Math.cos((clamp(position,-1,1)+1)*Math.PI/4) }
function panR(position) { return Math.sin((clamp(position,-1,1)+1)*Math.PI/4) }
`
const parsed = parseProgram(library.replace(/\r\n?/g, "\n")) // CRLF checkout guard; see normalizeNewlines in compiler.ts
if (!parsed.ok) throw Error(parsed.error.message)
export const modelHelpers = new Map<string, any>(
  (parsed.program.body as any[]).map(fn => [fn.id.name, fn]),
)

export const modeling = {
  excitation: {
    "bowForce(relativeSpeed,pressure,grip)": "Nonlinear stick/slip friction. Subtract returning string velocity from bow speed.",
    "reedFlow(delta,opening,stiffness)": "Signed pressure flow through a closing reed. delta = breath minus bore pressure.",
    "lipFlow(delta,aperture)": "Signed pressure flow with externally driven lip opening 0..1.",
  },
  resonance: {
    "resonate(d.mode,input,hz,decayS)": "One damped rotating mode, decay to -60 dB. Dedicated delay of size 3. Sum independent modes for body resonances.",
    "waveguide(d.line,input,hz,feedback,damping)": "Fractional round-trip delay with signed reflection (-0.99999..0.99999) and high-frequency loss (0..1). Returns the new traveling signal. Allocate at least ceil(sr/minHz)+2.",
  },
  expression: {
    "tune(hz,cents)": "Continuous pitch offset. Combine player tuning, vibrato and gesture in cents.",
    "slew(previous,target,riseS,fallS,sr)": "Asymmetric one-pole smoothing. Assign the result back to a state field.",
    "dcBlock(input,previousInput,previousOutput,hz,sr)": "High-pass DC rejection. Store current input and output for the next frame, independently per channel.",
    "v.duration, v.releaseAge": "Scheduled note length and elapsed release in seconds; releaseAge is zero while held. Use v.gate for the transition.",
  },
  space: {
    "reflect(d.line,meters,coefficient)": "Read one path at 343 m/s with 1/max(1,meters) amplitude loss. Read all paths before one writeDelay per frame. Allocate ceil(sr*maxMeters/343)+1.",
    "panL(position), panR(position)": "Equal-power gains for a mono source or reflection at -1..1.",
  },
  memory: "Declare const delays={name:size}. Use separate lines per resonator or guide, called once per sample. State is per voice or effect instance. Delays clamp to available history.",
}
