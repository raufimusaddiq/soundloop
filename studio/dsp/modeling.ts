import { parseProgram } from "psychoscript"

// Pure building blocks are ordinary PsychoScript. Link only referenced
// functions; the compiler counts their expanded work exactly like user code.
const library = `
function contactForce(compression,speed,stiffness,loss) {
  const x=Math.max(0,compression)
  return Math.max(0,stiffness)*x*Math.sqrt(x)*Math.max(0,1+Math.max(0,loss)*speed)
}
function frictionMemory(previous,slipSpeed,travel,sr) {
  const target=slipSpeed<0?-1:1
  const retained=Math.exp(-Math.abs(slipSpeed)/(Math.max(0.00000001,travel)*sr))
  return target+(clamp(previous,-1,1)-target)*retained
}
function bridgeVelocity(inA,inB,impedanceA,impedanceB) {
  const a=Math.max(0.000001,impedanceA)
  const b=Math.max(0.000001,impedanceB)
  return 2*(a*inA+b*inB)/(a+b)
}
function disperse(input,previousInput,previousOutput,coefficient) {
  const k=clamp(coefficient,-0.999,0.999)
  return previousInput+k*(input-previousOutput)
}
function stiffPartial(hz,partial,stiffness) {
  const b=Math.max(0,stiffness)
  return hz*partial*Math.sqrt((1+b*partial*partial)/(1+b))
}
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
    "contactForce(compression,speed,stiffness,loss)": "Non-adhesive Hertz contact with velocity loss. Positive speed closes the gap. Apply equal and opposite forces to striker and surface.",
    "frictionMemory(previous,slipSpeed,travel,sr)": "Signed friction state -1..1 with hysteresis. Store result per contact. Travel in slip distance units sets reversal lag. Multiply by normal load and friction coefficient.",
    "whiteNoise()": "Deterministic centered white noise in [-1,1). Legacy noise() stays in [-1,0) for render compatibility.",
    "bowForce(relativeSpeed,pressure,grip)": "Nonlinear stick/slip friction. Subtract returning string velocity from bow speed.",
    "reedFlow(delta,opening,stiffness)": "Signed pressure flow through a closing reed. delta = breath minus bore pressure.",
    "lipFlow(delta,aperture)": "Signed pressure flow with externally driven lip opening 0..1.",
  },
  resonance: {
    "coupledBody(d.pair,drive,sourceHz,sourceDecayS,bodyHz,bodyDecayS,couplingHz,material)": "Two-way energy exchange. Returns body output; readDelay(d.pair,3) immediately after gives the source. Dedicated line size 5, one call per sample. Decays are T60. Signed coupling in cycles/s, 0 isolates. Material -1..1 softens/hardens with amplitude, 0 linear.",
    "bridgeVelocity(inA,inB,impedanceA,impedanceB)": "Two-port velocity-wave junction. Positive relative impedances. Outgoing waves are result minus each respective incoming wave. Include delays on both feedback paths.",
    "resonate(d.mode,input,hz,decayS)": "One rotating mode, unit sine impulse envelope decaying to -60 dB. Not gain normalized: sustained resonant drive accumulates. Probe before summing. Dedicated delay size 3.",
    "stiffPartial(hz,partial,stiffness)": "Stretch a positive harmonic index with a nonnegative string stiffness coefficient; preserves partial 1. Keep modes below Nyquist.",
    "disperse(input,previousInput,previousOutput,coefficient)": "First-order allpass for frequency-dependent delay. Store both histories per path. Retune loop length after insertion.",
    "waveguide(d.line,input,hz,feedback,damping)": "Fractional round-trip delay with signed reflection (-0.99999..0.99999) and high-frequency loss (0..1). Returns the new traveling signal. Allocate at least ceil(sr/minHz)+2.",
  },
  expression: {
    "note.bendCents, note.expression": "Independent {from,to,ticks,at?} ramps relative to each onset. v.freq includes bend, v.pitch stays at the written MIDI pitch after transpose. v.expression scales the returned voice automatically.",
    "s.bank[i]": "Declare const state={bank:[0,0,0]}; each fixed array contains 1..256 finite numbers. Integer indices only, checked before every access. Per-voice or per-effect history.",
    "tune(hz,cents)": "Continuous pitch offset. Combine player tuning, vibrato and gesture in cents.",
    "slew(previous,target,riseS,fallS,sr)": "Asymmetric one-pole smoothing. Assign the result back to a state field.",
    "dcBlock(input,previousInput,previousOutput,hz,sr)": "High-pass DC rejection. Store current input and output for the next frame, independently per channel.",
    "v.duration, v.releaseAge": "Scheduled note length and elapsed release in seconds; releaseAge is zero while held. Use v.gate for the transition.",
    "v.voiceId": "Deterministic integer slot index (0..polyphony-1) of this voice. Use it for per-voice pan, tremolo phase and subtle analog drift.",
    "expAdsr(v,a,d,sus,r)": "Analog exponential ADSR: normalized exponential rise/decay/release (charge-curve attack), clean tail cutoff. Voice mode; like adsr it also sets the voice release tail to r seconds.",
    "v.pitch": "Scheduled MIDI note number (C4 = 60) after clip transpose, constant for the note. Not Hz: use v.freq for frequency. Key-tracking: (v.pitch - 60) / 12 octaves from middle C.",
    "Math.sign(x)": "Returns -1 or 1 for nonzero numbers and preserves signed zero and NaN.",
  },
  filters: {
    "svf(d.line,input,hz,res,mode)": "Zero-delay-feedback state-variable filter (trapezoidal integrators, stable under fast modulation). mode 0=lp 1=hp 2=bp 3=notch; res 0..1 (1 self-oscillates). Dedicated delay of size >= 4.",
    "ladder(d.line,input,hz,res,drive)": "4-pole 24 dB/oct one-pole ladder with tanh drive and resonant feedback. hz is the per-stage pole; drive ~1 lifts gently, >1 saturates. Dedicated delay of size >= 5.",
    "pinkNoise()": "Kellet-refined pink noise from the shared noise LCG. Per-voice state in instrument mode, shared in effect mode.",
  },
  space: {
    "reflect(d.line,meters,coefficient)": "Read one path at 343 m/s with 1/max(1,meters) amplitude loss. Read all paths before one writeDelay per frame. Allocate ceil(sr*maxMeters/343)+1.",
    "panL(position), panR(position)": "Equal-power gains for a mono source or reflection at -1..1.",
  },
  memory: "Declare const delays={name:size}. Use separate lines per resonator or guide, called once per sample. State is per voice or effect instance. Delays clamp to available history.",
}
