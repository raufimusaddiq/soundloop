// testsynth.rs — deterministic polyphonic saw + state-variable lowpass CLAP test synth.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::{c_char, c_void};

const PLUGIN_ID: &[u8] = b"soundloop.testsynth";
const MAX_VOICES: usize = 32;
const PARAM_CUTOFF: u32 = 1;
const PARAM_RESONANCE: u32 = 2;
const PARAM_ATTACK: u32 = 3;
const PARAM_RELEASE: u32 = 4;
const N_PRESETS: usize = 3;

static PRESET_NAMES: [&[u8]; N_PRESETS] = [b"Init\0", b"Bright Lead\0", b"Deep Bass\0"];
static PRESET_KEYS: [&[u8]; N_PRESETS] = [b"init\0", b"bright-lead\0", b"deep-bass\0"];

static FEATURES: [CStrPtr; 3] = [
    CStrPtr::new(b"instrument\0"),
    CStrPtr::new(b"synthesizer\0"),
    CStrPtr::null(),
];

static DESC: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.testsynth\0"),
    name: cstr(b"Soundloop Test Synth\0"),
    vendor: cstr(b"Soundloop\0"),
    url: cstr(b"\0"), manual_url: cstr(b"\0"), support_url: cstr(b"\0"),
    version: cstr(b"1.0.0\0"),
    description: cstr(b"Deterministic polyphonic saw + lowpass test instrument\0"),
    features: FEATURES.as_ptr() as *const *const c_char,
};

#[derive(Clone, Copy)]
struct Voice {
    active: bool,
    gate: bool,
    key: i32,
    note_id: i32,
    vel: f64,
    phase: f64,
    base_freq: f64,
    freq: f64,
    env: f64,
    low: f64,
    band: f64,
    pedal_held: bool,
    tune: f64,
    pan: f64,
    volume: f64,
    age: u64,
}

impl Default for Voice {
    fn default() -> Self {
        Self {
            active: false, gate: false, key: 0, note_id: 0, vel: 0.0, phase: 0.0,
            base_freq: 0.0, freq: 0.0, env: 0.0, low: 0.0, band: 0.0, pedal_held: false,
            tune: 0.0, pan: 0.0, volume: 0.0, age: 0,
        }
    }
}

struct SynthState {
    plugin: *const ClapPlugin,
    host: *const ClapHost,
    cutoff: f64,
    resonance: f64,
    attack: f64,
    release: f64,
    expr: f64,
    pedal: i32,
    bend_semis: f64,
    sample_rate: f64,
    last_tempo: f64,
    last_song_pos_beats: f64,
    last_song_pos_seconds: f64,
    last_bar_start: f64,
    last_bar_number: f64,
    last_tsig_num: f64,
    last_tsig_denom: f64,
    voices: [Voice; MAX_VOICES],
    counter: u64,
}

impl SynthState {
    fn new(host: *const ClapHost) -> Self {
        Self {
            plugin: std::ptr::null(),
            host,
            cutoff: 4000.0, resonance: 0.2, attack: 0.01, release: 0.2,
            expr: 1.0, pedal: 0, bend_semis: 0.0, sample_rate: 48000.0,
            last_tempo: 0.0, last_song_pos_beats: 0.0, last_song_pos_seconds: 0.0,
            last_bar_start: 0.0, last_bar_number: 0.0, last_tsig_num: 0.0, last_tsig_denom: 0.0,
            voices: [Voice::default(); MAX_VOICES],
            counter: 0,
        }
    }
}

#[repr(C)]
struct Obj {
    plugin: ClapPlugin,
    state: SynthState,
}

fn state_mut(p: *const ClapPlugin) -> *mut SynthState {
    unsafe { &mut (*(p as *mut Obj)).state as *mut SynthState }
}

fn set_param_value(s: &mut SynthState, id: clap_id, v: f64) {
    match id {
        PARAM_CUTOFF => s.cutoff = v.clamp(20.0, 20000.0),
        PARAM_RESONANCE => s.resonance = v.clamp(0.0, 1.0),
        PARAM_ATTACK => s.attack = v.clamp(0.001, 2.0),
        PARAM_RELEASE => s.release = v.clamp(0.001, 2.0),
        _ => {}
    }
}

fn reset_fields(s: &mut SynthState) {
    for v in s.voices.iter_mut() { v.active = false; }
    s.counter = 0;
    s.expr = 1.0;
    s.pedal = 0;
    s.bend_semis = 0.0;
}

fn handle_note_on(s: &mut SynthState, key: i32, vel: f64, note_id: i32) {
    let mut slot = 0usize;
    let mut oldest = u64::MAX;
    for i in 0..MAX_VOICES {
        if !s.voices[i].active { slot = i; break; }
        if s.voices[i].age < oldest {
            oldest = s.voices[i].age;
            slot = i;
        }
    }
    s.counter = s.counter.wrapping_add(1);
    let age = s.counter;
    let bend = s.bend_semis;
    let v = &mut s.voices[slot];
    *v = Voice::default();
    v.active = true;
    v.gate = true;
    v.key = key;
    v.note_id = note_id;
    v.vel = vel;
    v.base_freq = 440.0 * 2.0f64.powf((key as f64 - 69.0) / 12.0);
    v.freq = v.base_freq * 2.0f64.powf(bend / 12.0);
    v.pan = 0.5;
    v.volume = 1.0;
    v.age = age;
}

fn handle_note_expression(s: &mut SynthState, e: &ClapEventNoteExpression) {
    for i in 0..MAX_VOICES {
        let v = &mut s.voices[i];
        if !v.active { continue; }
        if e.note_id >= 0 {
            if v.note_id != e.note_id { continue; }
        } else if e.key >= 0 && v.key != e.key as i32 {
            continue;
        }
        if e.expression_id == CLAP_NOTE_EXPRESSION_TUNING {
            v.tune = e.value;
            v.freq = v.base_freq * 2.0f64.powf((s.bend_semis + v.tune) / 12.0);
        } else if e.expression_id == CLAP_NOTE_EXPRESSION_PAN {
            v.pan = e.value.clamp(0.0, 1.0);
        } else if e.expression_id == CLAP_NOTE_EXPRESSION_VOLUME {
            v.volume = e.value.clamp(0.0, 4.0);
        }
    }
}

fn handle_note_off(s: &mut SynthState, key: i32, note_id: i32) {
    for i in 0..MAX_VOICES {
        let v = &mut s.voices[i];
        if v.active && v.gate && v.key == key && (note_id < 0 || v.note_id == note_id) {
            if s.pedal != 0 { v.pedal_held = true; } else { v.gate = false; }
        }
    }
}

fn set_bend(s: &mut SynthState, semis: f64) {
    s.bend_semis = semis.clamp(-12.0, 12.0);
    let factor = 2.0f64.powf(s.bend_semis / 12.0);
    for v in s.voices.iter_mut() {
        if v.active {
            v.freq = v.base_freq * factor * 2.0f64.powf(v.tune / 12.0);
        }
    }
}

fn apply_event(s: &mut SynthState, h: *const ClapEventHeader) {
    unsafe {
        if h.is_null() || (*h).space_id != CLAP_CORE_EVENT_SPACE_ID { return; }
        let kind = (*h).kind;
        if kind == CLAP_EVENT_NOTE_ON {
            let e = &*(h as *const ClapEventNote);
            handle_note_on(s, e.key as i32, e.velocity, e.note_id);
        } else if kind == CLAP_EVENT_NOTE_OFF || kind == CLAP_EVENT_NOTE_CHOKE {
            let e = &*(h as *const ClapEventNote);
            handle_note_off(s, e.key as i32, e.note_id);
        } else if kind == CLAP_EVENT_NOTE_EXPRESSION {
            let e = &*(h as *const ClapEventNoteExpression);
            handle_note_expression(s, e);
        } else if kind == CLAP_EVENT_PARAM_VALUE {
            let e = &*(h as *const ClapEventParamValue);
            set_param_value(s, e.param_id, e.value);
        } else if kind == CLAP_EVENT_MIDI {
            let e = &*(h as *const ClapEventMidi);
            let status = e.data[0] & 0xF0;
            if status == 0xB0 && e.data[1] == 64 {
                s.pedal = if e.data[2] >= 64 { 1 } else { 0 };
                if s.pedal == 0 {
                    for v in s.voices.iter_mut() {
                        if v.active && v.pedal_held {
                            v.pedal_held = false;
                            v.gate = false;
                        }
                    }
                }
            } else if status == 0xB0 && e.data[1] == 1 {
                let v = 20.0 * 1000.0f64.powf(e.data[2] as f64 / 127.0);
                set_param_value(s, PARAM_CUTOFF, v);
            } else if status == 0xB0 && e.data[1] == 11 {
                s.expr = e.data[2] as f64 / 127.0;
            } else if status == 0xE0 {
                let raw = ((e.data[2] as i32) << 7) | (e.data[1] as i32);
                set_bend(s, ((raw - 8192) as f64) * 12.0 / 8191.0);
            }
        }
    }
}

unsafe extern "C" fn p_init(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_destroy(p: *const ClapPlugin) { let _ = Box::from_raw(p as *mut Obj); }

unsafe extern "C" fn p_activate(p: *const ClapPlugin, sr: f64, _minf: u32, _maxf: u32) -> u8 {
    let s = &mut *state_mut(p);
    s.sample_rate = if sr > 0.0 { sr } else { 48000.0 };
    for v in s.voices.iter_mut() { v.active = false; }
    1
}
unsafe extern "C" fn p_deactivate(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_start_processing(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_stop_processing(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_reset(p: *const ClapPlugin) { reset_fields(&mut *state_mut(p)); }

unsafe extern "C" fn p_process(p: *const ClapPlugin, proc: *const ClapProcess) -> ClapProcessStatus {
    let s = &mut *state_mut(p);
    let proc = &*proc;
    let n = proc.frames_count as usize;
    if proc.audio_outputs_count < 1 || proc.audio_outputs.is_null()
        || (*proc.audio_outputs).data32.is_null()
    {
        return CLAP_PROCESS_ERROR;
    }
    let out_audio = &*proc.audio_outputs;
    let out_l = *out_audio.data32;
    let out_r = if out_audio.channel_count > 1 { *out_audio.data32.add(1) } else { out_l };
    if out_l.is_null() { return CLAP_PROCESS_ERROR; }
    if !proc.transport.is_null() {
        let t = &*proc.transport;
        if t.flags & CLAP_TRANSPORT_HAS_TEMPO != 0 { s.last_tempo = t.tempo; }
        if t.flags & CLAP_TRANSPORT_HAS_BEATS_TIMELINE != 0 {
            s.last_song_pos_beats = t.song_pos_beats as f64 / CLAP_BEATTIME_FACTOR as f64;
        }
        if t.flags & CLAP_TRANSPORT_HAS_SECONDS_TIMELINE != 0 {
            s.last_song_pos_seconds = t.song_pos_seconds as f64 / CLAP_SECTIME_FACTOR as f64;
        }
        s.last_bar_start = t.bar_start as f64 / CLAP_BEATTIME_FACTOR as f64;
        s.last_bar_number = t.bar_number as f64;
        s.last_tsig_num = t.tsig_num as f64;
        s.last_tsig_denom = t.tsig_denom as f64;
    }
    let nev = if proc.in_events.is_null() {
        0
    } else {
        match (*proc.in_events).size { Some(f) => f(proc.in_events), None => 0 }
    };
    let mut ei = 0u32;
    let sr = if s.sample_rate > 0.0 { s.sample_rate } else { 48000.0 };
    for i in 0..n {
        while ei < nev {
            if proc.in_events.is_null() { break; }
            let Some(get) = (*proc.in_events).get else { break };
            let h = get(proc.in_events, ei);
            if h.is_null() || (*h).time as usize > i { break; }
            apply_event(s, h);
            ei += 1;
        }
        let mut f = 2.0 * (std::f64::consts::PI * s.cutoff.clamp(20.0, sr * 0.45) / sr).sin();
        if f > 0.98 { f = 0.98; }
        let q = 1.0 / (0.5 + s.resonance * 8.0);
        let atk_inc = 1.0 / (s.attack * sr);
        let rel_inc = 1.0 / (s.release * sr);
        let mut sum = 0.0f64;
        let mut sum_r = 0.0f64;
        for vi in 0..MAX_VOICES {
            let v = &mut s.voices[vi];
            if !v.active { continue; }
            let saw = 2.0 * v.phase - 1.0;
            v.phase += v.freq / sr;
            if v.phase >= 1.0 { v.phase -= 1.0; }
            if v.gate {
                v.env += atk_inc;
                if v.env > 1.0 { v.env = 1.0; }
            } else {
                v.env -= rel_inc;
                if v.env <= 0.0 {
                    v.env = 0.0;
                    v.active = false;
                    continue;
                }
            }
            let high = saw - v.low - q * v.band;
            v.band += f * high;
            v.low += f * v.band;
            let x = v.low * v.env * v.vel * s.expr * v.volume;
            if v.pan > 0.5 {
                sum += x * (1.0 - (v.pan - 0.5) * 2.0);
            } else {
                sum += x;
            }
            if v.pan < 0.5 {
                sum_r += x * (1.0 - (0.5 - v.pan) * 2.0);
            } else {
                sum_r += x;
            }
        }
        *out_l.add(i) = (sum * 0.18) as f32;
        *out_r.add(i) = (sum_r * 0.18) as f32;
    }
    CLAP_PROCESS_CONTINUE
}

unsafe extern "C" fn params_count(_p: *const ClapPlugin) -> u32 { 4 }
unsafe extern "C" fn params_info(_p: *const ClapPlugin, idx: u32, info: *mut ClapParamInfo) -> u8 {
    let info = &mut *info;
    *info = zeroed();
    info.flags = CLAP_PARAM_IS_AUTOMATABLE;
    match idx {
        0 => {
            info.id = PARAM_CUTOFF;
            write_cstr(&mut info.name, b"Cutoff");
            write_cstr(&mut info.module, b"Filter");
            info.min_value = 20.0; info.max_value = 20000.0; info.default_value = 4000.0;
            1
        }
        1 => {
            info.id = PARAM_RESONANCE;
            write_cstr(&mut info.name, b"Resonance");
            write_cstr(&mut info.module, b"Filter");
            info.min_value = 0.0; info.max_value = 1.0; info.default_value = 0.2;
            1
        }
        2 => {
            info.id = PARAM_ATTACK;
            write_cstr(&mut info.name, b"Attack");
            write_cstr(&mut info.module, b"Envelope");
            info.min_value = 0.001; info.max_value = 2.0; info.default_value = 0.01;
            1
        }
        3 => {
            info.id = PARAM_RELEASE;
            write_cstr(&mut info.name, b"Release");
            write_cstr(&mut info.module, b"Envelope");
            info.min_value = 0.001; info.max_value = 2.0; info.default_value = 0.2;
            1
        }
        _ => 0,
    }
}
unsafe extern "C" fn params_get(p: *const ClapPlugin, id: clap_id, out: *mut f64) -> u8 {
    let s = &*state_mut(p);
    match id {
        PARAM_CUTOFF => { *out = s.cutoff; 1 }
        PARAM_RESONANCE => { *out = s.resonance; 1 }
        PARAM_ATTACK => { *out = s.attack; 1 }
        PARAM_RELEASE => { *out = s.release; 1 }
        _ => 0,
    }
}
unsafe extern "C" fn params_text(_p: *const ClapPlugin, id: clap_id, v: f64, buf: *mut c_char, cap: u32) -> u8 {
    if buf.is_null() || cap == 0 { return 0; }
    let text = if id == PARAM_CUTOFF {
        format!("{:.1} Hz", v)
    } else if id == PARAM_ATTACK || id == PARAM_RELEASE {
        format!("{:.3} s", v)
    } else {
        format!("{:.2}", v)
    };
    write_c_buf(buf, cap, text.as_bytes());
    1
}
unsafe extern "C" fn params_parse(_p: *const ClapPlugin, _id: clap_id, text: *const c_char, out: *mut f64) -> u8 {
    if text.is_null() { return 0; }
    let s = std::ffi::CStr::from_ptr(text).to_string_lossy();
    match parse_double_prefix(&s) { Some(v) => { *out = v; 1 } None => 0 }
}
unsafe extern "C" fn params_flush(p: *const ClapPlugin, in_list: *const ClapInputEvents, _out: *const ClapOutputEvents) {
    let s = &mut *state_mut(p);
    if in_list.is_null() { return; }
    let n = match (*in_list).size { Some(f) => f(in_list), None => 0 };
    for i in 0..n {
        let Some(get) = (*in_list).get else { break };
        let h = get(in_list, i);
        if !h.is_null() { apply_event(s, h); }
    }
}

unsafe extern "C" fn state_save(p: *const ClapPlugin, stream: *const ClapOStream) -> u8 {
    let s = &*state_mut(p);
    let mut blob = [0u8; 96];
    blob[0..4].copy_from_slice(&0x534c5453u32.to_le_bytes());
    blob[4..8].copy_from_slice(&2u32.to_le_bytes());
    let vals = [s.cutoff, s.resonance, s.attack, s.release];
    let tr = [
        s.last_tempo, s.last_song_pos_beats, s.last_song_pos_seconds, s.last_bar_start,
        s.last_bar_number, s.last_tsig_num, s.last_tsig_denom,
    ];
    for i in 0..4 {
        blob[8 + i * 8..16 + i * 8].copy_from_slice(&vals[i].to_le_bytes());
    }
    for i in 0..7 {
        blob[40 + i * 8..48 + i * 8].copy_from_slice(&tr[i].to_le_bytes());
    }
    if stream_write_all(stream, &blob) { 1 } else { 0 }
}

unsafe extern "C" fn state_load(p: *const ClapPlugin, stream: *const ClapIStream) -> u8 {
    let s = &mut *state_mut(p);
    let mut magic_b = [0u8; 4];
    let mut version_b = [0u8; 4];
    if !stream_read_exact(stream, &mut magic_b) || !stream_read_exact(stream, &mut version_b) {
        return 0;
    }
    let magic = u32::from_le_bytes(magic_b);
    let version = u32::from_le_bytes(version_b);
    if magic != 0x534c5453 { return 0; }
    let mut vals_b = [0u8; 32];
    if !stream_read_exact(stream, &mut vals_b) { return 0; }
    let mut vals = [0.0f64; 4];
    for i in 0..4 {
        let mut a = [0u8; 8];
        a.copy_from_slice(&vals_b[i * 8..(i + 1) * 8]);
        vals[i] = f64::from_le_bytes(a);
    }
    set_param_value(s, PARAM_CUTOFF, vals[0]);
    set_param_value(s, PARAM_RESONANCE, vals[1]);
    set_param_value(s, PARAM_ATTACK, vals[2]);
    set_param_value(s, PARAM_RELEASE, vals[3]);
    if version >= 2 {
        let mut tr_b = [0u8; 56];
        if !stream_read_exact(stream, &mut tr_b) { return 0; }
        let mut tr = [0.0f64; 7];
        for i in 0..7 {
            let mut a = [0u8; 8];
            a.copy_from_slice(&tr_b[i * 8..(i + 1) * 8]);
            tr[i] = f64::from_le_bytes(a);
        }
        s.last_tempo = tr[0];
        s.last_song_pos_beats = tr[1];
        s.last_song_pos_seconds = tr[2];
        s.last_bar_start = tr[3];
        s.last_bar_number = tr[4];
        s.last_tsig_num = tr[5];
        s.last_tsig_denom = tr[6];
    }
    1
}

unsafe extern "C" fn lat_get(_p: *const ClapPlugin) -> u32 { 0 }

unsafe extern "C" fn ap_count(_p: *const ClapPlugin, is_input: u8) -> u32 { if is_input != 0 { 0 } else { 1 } }
unsafe extern "C" fn ap_get(_p: *const ClapPlugin, idx: u32, _is_input: u8, info: *mut ClapAudioPortInfo) -> u8 {
    if idx != 0 { return 0; }
    let info = &mut *info;
    *info = zeroed();
    info.id = 1;
    write_cstr(&mut info.name, b"Output");
    info.flags = CLAP_AUDIO_PORT_IS_MAIN;
    info.channel_count = 2;
    info.port_type = CLAP_PORT_STEREO.as_ptr() as *const c_char;
    info.in_place_pair = CLAP_INVALID_ID;
    1
}

unsafe extern "C" fn np_count(_p: *const ClapPlugin, is_input: u8) -> u32 { if is_input != 0 { 1 } else { 0 } }
unsafe extern "C" fn np_get(_p: *const ClapPlugin, idx: u32, _is_input: u8, info: *mut ClapNotePortInfo) -> u8 {
    if idx != 0 { return 0; }
    let info = &mut *info;
    *info = zeroed();
    info.id = 1;
    info.supported_dialects = CLAP_NOTE_DIALECT_CLAP | CLAP_NOTE_DIALECT_MIDI;
    info.preferred_dialect = CLAP_NOTE_DIALECT_CLAP;
    write_cstr(&mut info.name, b"Notes");
    1
}

unsafe extern "C" fn preset_load_from_location(
    p: *const ClapPlugin,
    _kind: u32,
    _location: *const c_char,
    load_key: *const c_char,
) -> u8 {
    let s = &mut *state_mut(p);
    if load_key.is_null() { return 0; }
    if c_str_eq(load_key, b"init") {
        s.cutoff = 4000.0; s.resonance = 0.2; s.attack = 0.01; s.release = 0.2;
    } else if c_str_eq(load_key, b"bright-lead") {
        s.cutoff = 8000.0; s.resonance = 0.5; s.attack = 0.005; s.release = 0.1;
    } else if c_str_eq(load_key, b"deep-bass") {
        s.cutoff = 300.0; s.resonance = 0.8; s.attack = 0.02; s.release = 0.5;
    } else {
        return 0;
    }
    reset_fields(s);
    1
}

static PRESET_PROVIDER_DESC: ClapPresetDiscoveryProviderDescriptor = ClapPresetDiscoveryProviderDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.testsynth.presets\0"),
    name: cstr(b"Soundloop Test Synth presets\0"),
    vendor: cstr(b"Soundloop\0"),
};

unsafe extern "C" fn pd_init(provider: *const ClapPresetDiscoveryProvider) -> u8 {
    if provider.is_null() { return 0; }
    let ix = (*provider).provider_data as *const ClapPresetDiscoveryIndexer;
    if ix.is_null() { return 0; }
    let Some(declare) = (*ix).declare_location else { return 0; };
    let loc = ClapPresetDiscoveryLocation {
        flags: CLAP_PRESET_DISCOVERY_IS_FACTORY_CONTENT,
        name: cstr(b"Soundloop Test Synth presets\0"),
        kind: CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN,
        location: std::ptr::null(),
    };
    if declare(ix, &loc as *const ClapPresetDiscoveryLocation) != 0 { 1 } else { 0 }
}

unsafe extern "C" fn pd_destroy(provider: *const ClapPresetDiscoveryProvider) {
    if !provider.is_null() {
        let _ = Box::from_raw(provider as *mut ClapPresetDiscoveryProvider);
    }
}

unsafe extern "C" fn pd_get_metadata(
    _provider: *const ClapPresetDiscoveryProvider,
    kind: u32,
    _location: *const c_char,
    receiver: *const ClapPresetDiscoveryMetadataReceiver,
) -> u8 {
    if kind != CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN { return 0; }
    if receiver.is_null() { return 0; }
    for i in 0..N_PRESETS {
        let Some(begin) = (*receiver).begin_preset else { return 0; };
        if begin(
            receiver,
            PRESET_NAMES[i].as_ptr() as *const c_char,
            PRESET_KEYS[i].as_ptr() as *const c_char,
        ) == 0
        {
            return 1;
        }
        if let Some(set_flags) = (*receiver).set_flags {
            set_flags(receiver, CLAP_PRESET_DISCOVERY_IS_FACTORY_CONTENT);
        }
        if let Some(add_feature) = (*receiver).add_feature {
            add_feature(receiver, b"synth\0".as_ptr() as *const c_char);
        }
    }
    1
}

unsafe extern "C" fn pd_get_extension(
    _provider: *const ClapPresetDiscoveryProvider,
    _id: *const c_char,
) -> *const c_void {
    std::ptr::null()
}

unsafe extern "C" fn pd_create(
    _factory: *const ClapPresetDiscoveryFactory,
    indexer: *const ClapPresetDiscoveryIndexer,
    provider_id: *const c_char,
) -> *const ClapPresetDiscoveryProvider {
    if !c_str_eq(provider_id, b"soundloop.testsynth.presets") { return std::ptr::null(); }
    let provider = ClapPresetDiscoveryProvider {
        desc: &PRESET_PROVIDER_DESC as *const ClapPresetDiscoveryProviderDescriptor,
        provider_data: indexer as *mut c_void,
        init: Some(pd_init),
        destroy: Some(pd_destroy),
        get_metadata: Some(pd_get_metadata),
        get_extension: Some(pd_get_extension),
    };
    Box::into_raw(Box::new(provider))
}

unsafe extern "C" fn pd_count(_f: *const ClapPresetDiscoveryFactory) -> u32 { 1 }
unsafe extern "C" fn pd_get_descriptor(
    _f: *const ClapPresetDiscoveryFactory,
    i: u32,
) -> *const ClapPresetDiscoveryProviderDescriptor {
    if i == 0 { &PRESET_PROVIDER_DESC } else { std::ptr::null() }
}

static PRESET_FACTORY: ClapPresetDiscoveryFactory = ClapPresetDiscoveryFactory {
    count: Some(pd_count),
    get_descriptor: Some(pd_get_descriptor),
    create: Some(pd_create),
};

static EXT_PARAMS: ClapPluginParams = ClapPluginParams {
    count: Some(params_count), get_info: Some(params_info), get_value: Some(params_get),
    value_to_text: Some(params_text), text_to_value: Some(params_parse), flush: Some(params_flush),
};
static EXT_STATE: ClapPluginState = ClapPluginState { save: Some(state_save), load: Some(state_load) };
static EXT_LATENCY: ClapPluginLatency = ClapPluginLatency { get: Some(lat_get) };
static EXT_AUDIO_PORTS: ClapPluginAudioPorts = ClapPluginAudioPorts { count: Some(ap_count), get: Some(ap_get) };
static EXT_NOTE_PORTS: ClapPluginNotePorts = ClapPluginNotePorts { count: Some(np_count), get: Some(np_get) };
static EXT_PRESET_LOAD: ClapPluginPresetLoad = ClapPluginPresetLoad { from_location: Some(preset_load_from_location) };

unsafe extern "C" fn p_get_ext(_p: *const ClapPlugin, id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_EXT_PARAMS) { return &EXT_PARAMS as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_STATE) { return &EXT_STATE as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_LATENCY) { return &EXT_LATENCY as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_AUDIO_PORTS) { return &EXT_AUDIO_PORTS as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_NOTE_PORTS) { return &EXT_NOTE_PORTS as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_PRESET_LOAD) { return &EXT_PRESET_LOAD as *const _ as *const c_void; }
    std::ptr::null()
}

fn make_vtable() -> ClapPlugin {
    ClapPlugin {
        desc: &DESC as *const ClapPluginDescriptor, plugin_data: std::ptr::null_mut(),
        init: Some(p_init), destroy: Some(p_destroy), activate: Some(p_activate),
        deactivate: Some(p_deactivate), start_processing: Some(p_start_processing),
        stop_processing: Some(p_stop_processing), reset: Some(p_reset), process: Some(p_process),
        get_extension: Some(p_get_ext), on_main_thread: None,
    }
}

unsafe extern "C" fn factory_count(_f: *const ClapPluginFactory) -> u32 { 1 }
unsafe extern "C" fn factory_desc(_f: *const ClapPluginFactory, i: u32) -> *const ClapPluginDescriptor {
    if i == 0 { &DESC } else { std::ptr::null() }
}
unsafe extern "C" fn factory_create(
    _f: *const ClapPluginFactory,
    host: *const ClapHost,
    id: *const c_char,
) -> *const ClapPlugin {
    if !c_str_eq(id, PLUGIN_ID) { return std::ptr::null(); }
    let mut obj = Box::new(Obj { plugin: make_vtable(), state: SynthState::new(host) });
    let sp = &mut obj.state as *mut SynthState as *mut c_void;
    obj.plugin.plugin_data = sp;
    let p = &mut obj.plugin as *mut ClapPlugin;
    obj.state.plugin = p;
    let _ = Box::into_raw(obj);
    p
}

static FACTORY: ClapPluginFactory = ClapPluginFactory {
    get_plugin_count: Some(factory_count), get_plugin_descriptor: Some(factory_desc), create_plugin: Some(factory_create),
};

unsafe extern "C" fn entry_init(_path: *const c_char) -> u8 { 1 }
unsafe extern "C" fn entry_deinit() {}
unsafe extern "C" fn entry_factory(id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_PLUGIN_FACTORY_ID) {
        &FACTORY as *const _ as *const c_void
    } else if c_id_eq(id, CLAP_PRESET_DISCOVERY_FACTORY_ID) {
        &PRESET_FACTORY as *const _ as *const c_void
    } else {
        std::ptr::null()
    }
}

#[unsafe(no_mangle)]
pub static clap_entry: ClapPluginEntry = ClapPluginEntry {
    clap_version: CLAP_VERSION_INIT, init: Some(entry_init), deinit: Some(entry_deinit), get_factory: Some(entry_factory),
};
