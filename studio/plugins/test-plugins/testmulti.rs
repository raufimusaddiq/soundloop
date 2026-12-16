// testmulti.rs — deterministic multi-bus CLAP test instrument.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::{c_char, c_void};

const PLUGIN_ID: &[u8] = b"soundloop.testmulti";
const PARAM_DUCK: u32 = 1;
const PARAM_STATE_KIB: u32 = 2;
const STATE_MAGIC: u32 = 0x544d4c53;
const SEED: u32 = 0x9e3779b9;

static FEATURES: [CStrPtr; 3] = [
    CStrPtr::new(b"instrument\0"),
    CStrPtr::new(b"synthesizer\0"),
    CStrPtr::null(),
];

static DESC: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.testmulti\0"),
    name: cstr(b"Soundloop Test Multi\0"),
    vendor: cstr(b"Soundloop\0"),
    url: cstr(b"\0"),
    manual_url: cstr(b"\0"),
    support_url: cstr(b"\0"),
    version: cstr(b"1.0.0\0"),
    description: cstr(b"Deterministic 2-in (main+sidechain) / 3-out test instrument with configurable large state\0"),
    features: FEATURES.as_ptr() as *const *const c_char,
};

struct MultiState {
    duck: f64,
    state_kib: f64,
    sr: f64,
    held: i32,
    phase: [f64; 3],
}

impl MultiState {
    fn new() -> Self {
        Self { duck: 4.0, state_kib: 0.0, sr: 48000.0, held: 0, phase: [0.0; 3] }
    }
}

#[repr(C)]
struct Obj {
    plugin: ClapPlugin,
    state: MultiState,
}

fn state_mut(p: *const ClapPlugin) -> *mut MultiState {
    unsafe { &mut (*(p as *mut Obj)).state as *mut MultiState }
}

fn set_param(m: &mut MultiState, id: clap_id, v: f64) {
    if id == PARAM_DUCK {
        m.duck = v.clamp(0.0, 8.0);
    } else if id == PARAM_STATE_KIB {
        m.state_kib = v.clamp(0.0, 70000.0).floor();
    }
}

fn apply_event(m: &mut MultiState, h: *const ClapEventHeader) {
    unsafe {
        if h.is_null() || (*h).space_id != CLAP_CORE_EVENT_SPACE_ID {
            return;
        }
        let kind = (*h).kind;
        if kind == CLAP_EVENT_NOTE_ON {
            if m.held == 0 {
                m.phase = [0.0; 3];
            }
            m.held += 1;
        } else if kind == CLAP_EVENT_NOTE_OFF || kind == CLAP_EVENT_NOTE_CHOKE {
            if m.held > 0 {
                m.held -= 1;
            }
        } else if kind == CLAP_EVENT_PARAM_VALUE {
            let e = &*(h as *const ClapEventParamValue);
            set_param(m, e.param_id, e.value);
        }
    }
}

unsafe extern "C" fn p_init(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_destroy(p: *const ClapPlugin) {
    let _ = Box::from_raw(p as *mut Obj);
}

unsafe extern "C" fn p_activate(p: *const ClapPlugin, sr: f64, _a: u32, _b: u32) -> u8 {
    let m = &mut *state_mut(p);
    m.sr = if sr > 0.0 { sr } else { 48000.0 };
    1
}
unsafe extern "C" fn p_deactivate(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_start(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_stop(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_reset(p: *const ClapPlugin) {
    let m = &mut *state_mut(p);
    m.held = 0;
    m.phase = [0.0; 3];
}

unsafe extern "C" fn p_process(p: *const ClapPlugin, proc: *const ClapProcess) -> ClapProcessStatus {
    let m = &mut *state_mut(p);
    let proc = &*proc;
    let n = proc.frames_count as usize;
    let freq = [110.0f64, 440.0, 1760.0];
    let amp = [0.30f64, 0.20, 0.10];
    const TAU: f64 = 6.28318530717958647692;
    let nev = if proc.in_events.is_null() {
        0
    } else {
        match (*proc.in_events).size { Some(f) => f(proc.in_events), None => 0 }
    };
    let mut ei = 0u32;
    let in_l = if proc.audio_inputs_count > 0 && !proc.audio_inputs.is_null() {
        let a = &*proc.audio_inputs;
        if a.data32.is_null() { std::ptr::null() } else { *a.data32 }
    } else { std::ptr::null() };
    let in_r = if proc.audio_inputs_count > 0 && !proc.audio_inputs.is_null() {
        let a = &*proc.audio_inputs;
        if a.channel_count > 1 && !a.data32.is_null() { *a.data32.add(1) } else { in_l }
    } else { in_l };
    let sc_l = if proc.audio_inputs_count > 1 && !proc.audio_inputs.is_null() {
        let a = &*proc.audio_inputs.add(1);
        if a.data32.is_null() { std::ptr::null() } else { *a.data32 }
    } else { std::ptr::null() };
    let nb = (proc.audio_outputs_count as usize).min(3);
    for i in 0..n {
        while ei < nev {
            if proc.in_events.is_null() { break; }
            let Some(get) = (*proc.in_events).get else { break };
            let h = get(proc.in_events, ei);
            if h.is_null() || (*h).time as usize > i { break; }
            apply_event(m, h);
            ei += 1;
        }
        let gate = if m.held > 0 { 1.0 } else { 0.0 };
        let duck_gain = if !sc_l.is_null() {
            (1.0 - m.duck * (*sc_l.add(i) as f64).abs()).clamp(0.0, 1.0)
        } else { 1.0 };
        for b in 0..nb {
            let out_audio = &*proc.audio_outputs.add(b);
            if out_audio.data32.is_null() { continue; }
            let o_l = *out_audio.data32;
            let o_r = if out_audio.channel_count > 1 { *out_audio.data32.add(1) } else { std::ptr::null_mut() };
            let t = gate * amp[b] * m.phase[b].sin();
            let (l, r) = if b == 0 {
                let il = if !in_l.is_null() { *in_l.add(i) as f64 } else { 0.0 };
                let ir = if !in_r.is_null() { *in_r.add(i) as f64 } else { 0.0 };
                ((t + il) * duck_gain, (t + ir) * duck_gain)
            } else {
                (t, t * 0.5)
            };
            if !o_l.is_null() { *o_l.add(i) = l as f32; }
            if !o_r.is_null() { *o_r.add(i) = r as f32; }
        }
        for b in 0..3 {
            m.phase[b] += TAU * freq[b] / m.sr;
            if m.phase[b] > TAU { m.phase[b] -= TAU; }
        }
    }
    CLAP_PROCESS_CONTINUE
}

unsafe extern "C" fn params_count(_p: *const ClapPlugin) -> u32 { 2 }
unsafe extern "C" fn params_info(_p: *const ClapPlugin, idx: u32, info: *mut ClapParamInfo) -> u8 {
    let info = &mut *info;
    *info = zeroed();
    if idx == 0 {
        info.id = PARAM_DUCK;
        info.flags = CLAP_PARAM_IS_AUTOMATABLE;
        write_cstr(&mut info.name, b"Duck");
        write_cstr(&mut info.module, b"Sidechain");
        info.min_value = 0.0;
        info.max_value = 8.0;
        info.default_value = 4.0;
        return 1;
    }
    if idx == 1 {
        info.id = PARAM_STATE_KIB;
        info.flags = CLAP_PARAM_IS_STEPPED;
        write_cstr(&mut info.name, b"StateKiB");
        write_cstr(&mut info.module, b"State");
        info.min_value = 0.0;
        info.max_value = 70000.0;
        info.default_value = 0.0;
        return 1;
    }
    0
}
unsafe extern "C" fn params_get(p: *const ClapPlugin, id: clap_id, out: *mut f64) -> u8 {
    let m = &*state_mut(p);
    if id == PARAM_DUCK { *out = m.duck; return 1; }
    if id == PARAM_STATE_KIB { *out = m.state_kib; return 1; }
    0
}
unsafe extern "C" fn params_text(_p: *const ClapPlugin, _id: clap_id, v: f64, buf: *mut c_char, cap: u32) -> u8 {
    if buf.is_null() || cap == 0 { return 0; }
    let s = format!("{:.2}", v);
    write_c_buf(buf, cap, s.as_bytes());
    1
}
unsafe extern "C" fn params_parse(_p: *const ClapPlugin, _id: clap_id, text: *const c_char, out: *mut f64) -> u8 {
    if text.is_null() { return 0; }
    let s = std::ffi::CStr::from_ptr(text).to_string_lossy();
    match parse_double_prefix(&s) {
        Some(v) => { *out = v; 1 }
        None => 0,
    }
}
unsafe extern "C" fn params_flush(p: *const ClapPlugin, in_list: *const ClapInputEvents, _out: *const ClapOutputEvents) {
    let m = &mut *state_mut(p);
    if in_list.is_null() { return; }
    let n = match (*in_list).size { Some(f) => f(in_list), None => 0 };
    for i in 0..n {
        let Some(get) = (*in_list).get else { break };
        let h = get(in_list, i);
        if !h.is_null() { apply_event(m, h); }
    }
}

fn xs(mut x: u32) -> u32 {
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    x
}

unsafe extern "C" fn state_save(p: *const ClapPlugin, stream: *const ClapOStream) -> u8 {
    let m = &*state_mut(p);
    let blob_len = (m.state_kib * 1024.0) as u32;
    let mut head = [0u8; 28];
    head[0..4].copy_from_slice(&STATE_MAGIC.to_le_bytes());
    head[4..8].copy_from_slice(&1u32.to_le_bytes());
    head[8..16].copy_from_slice(&m.duck.to_le_bytes());
    head[16..24].copy_from_slice(&m.state_kib.to_le_bytes());
    head[24..28].copy_from_slice(&blob_len.to_le_bytes());
    if !stream_write_all(stream, &head) { return 0; }
    let mut buf = [0u8; 65536];
    let mut x = SEED;
    let mut left = blob_len;
    while left > 0 {
        let c = left.min(buf.len() as u32) as usize;
        for i in 0..c {
            x = xs(x);
            buf[i] = (x & 0xff) as u8;
        }
        if !stream_write_all(stream, &buf[..c]) { return 0; }
        left -= c as u32;
    }
    1
}

unsafe extern "C" fn state_load(p: *const ClapPlugin, stream: *const ClapIStream) -> u8 {
    let m = &mut *state_mut(p);
    let mut head = [0u8; 28];
    if !stream_read_exact(stream, &mut head) { return 0; }
    let magic = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
    let version = u32::from_le_bytes([head[4], head[5], head[6], head[7]]);
    if magic != STATE_MAGIC || version != 1 { return 0; }
    let mut a = [0u8; 8];
    a.copy_from_slice(&head[8..16]);
    let duck = f64::from_le_bytes(a);
    a.copy_from_slice(&head[16..24]);
    let kib = f64::from_le_bytes(a);
    let mut blob_len = u32::from_le_bytes([head[24], head[25], head[26], head[27]]);
    let mut buf = [0u8; 65536];
    let mut x = SEED;
    while blob_len > 0 {
        let c = blob_len.min(buf.len() as u32) as usize;
        if !stream_read_exact(stream, &mut buf[..c]) { return 0; }
        for i in 0..c {
            x = xs(x);
            if buf[i] != (x & 0xff) as u8 { return 0; }
        }
        blob_len -= c as u32;
    }
    set_param(m, PARAM_DUCK, duck);
    set_param(m, PARAM_STATE_KIB, kib);
    1
}

unsafe extern "C" fn lat_get(_p: *const ClapPlugin) -> u32 { 0 }

unsafe extern "C" fn ap_count(_p: *const ClapPlugin, is_input: u8) -> u32 { if is_input != 0 { 2 } else { 3 } }
unsafe extern "C" fn ap_get(_p: *const ClapPlugin, idx: u32, is_input: u8, info: *mut ClapAudioPortInfo) -> u8 {
    let outs = ["Kick", "Snare", "Hat"];
    let n = if is_input != 0 { 2 } else { 3 };
    if idx >= n { return 0; }
    let info = &mut *info;
    *info = zeroed();
    info.id = if is_input != 0 { 10 + idx } else { 20 + idx };
    let name = if is_input != 0 {
        if idx == 0 { "Main" } else { "Sidechain" }
    } else {
        outs[idx as usize]
    };
    write_cstr(&mut info.name, name.as_bytes());
    info.flags = if idx == 0 { CLAP_AUDIO_PORT_IS_MAIN } else { 0 };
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
    info.supported_dialects = CLAP_NOTE_DIALECT_CLAP;
    info.preferred_dialect = CLAP_NOTE_DIALECT_CLAP;
    write_cstr(&mut info.name, b"Notes");
    1
}

static EXT_PARAMS: ClapPluginParams = ClapPluginParams {
    count: Some(params_count), get_info: Some(params_info), get_value: Some(params_get),
    value_to_text: Some(params_text), text_to_value: Some(params_parse), flush: Some(params_flush),
};
static EXT_STATE: ClapPluginState = ClapPluginState { save: Some(state_save), load: Some(state_load) };
static EXT_LATENCY: ClapPluginLatency = ClapPluginLatency { get: Some(lat_get) };
static EXT_AUDIO_PORTS: ClapPluginAudioPorts = ClapPluginAudioPorts { count: Some(ap_count), get: Some(ap_get) };
static EXT_NOTE_PORTS: ClapPluginNotePorts = ClapPluginNotePorts { count: Some(np_count), get: Some(np_get) };

unsafe extern "C" fn p_get_ext(_p: *const ClapPlugin, id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_EXT_PARAMS) { return &EXT_PARAMS as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_STATE) { return &EXT_STATE as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_LATENCY) { return &EXT_LATENCY as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_AUDIO_PORTS) { return &EXT_AUDIO_PORTS as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_NOTE_PORTS) { return &EXT_NOTE_PORTS as *const _ as *const c_void; }
    std::ptr::null()
}

fn make_vtable() -> ClapPlugin {
    ClapPlugin {
        desc: &DESC as *const ClapPluginDescriptor,
        plugin_data: std::ptr::null_mut(),
        init: Some(p_init), destroy: Some(p_destroy), activate: Some(p_activate),
        deactivate: Some(p_deactivate), start_processing: Some(p_start), stop_processing: Some(p_stop),
        reset: Some(p_reset), process: Some(p_process), get_extension: Some(p_get_ext), on_main_thread: None,
    }
}

unsafe extern "C" fn factory_count(_f: *const ClapPluginFactory) -> u32 { 1 }
unsafe extern "C" fn factory_desc(_f: *const ClapPluginFactory, i: u32) -> *const ClapPluginDescriptor {
    if i == 0 { &DESC } else { std::ptr::null() }
}
unsafe extern "C" fn factory_create(_f: *const ClapPluginFactory, _host: *const ClapHost, id: *const c_char) -> *const ClapPlugin {
    if !c_str_eq(id, PLUGIN_ID) { return std::ptr::null(); }
    let mut obj = Box::new(Obj { plugin: make_vtable(), state: MultiState::new() });
    let state_ptr = &mut obj.state as *mut MultiState as *mut c_void;
    obj.plugin.plugin_data = state_ptr;
    let p = &mut obj.plugin as *mut ClapPlugin;
    let _ = Box::into_raw(obj);
    p
}

static FACTORY: ClapPluginFactory = ClapPluginFactory {
    get_plugin_count: Some(factory_count), get_plugin_descriptor: Some(factory_desc), create_plugin: Some(factory_create),
};

unsafe extern "C" fn entry_init(_path: *const c_char) -> u8 { 1 }
unsafe extern "C" fn entry_deinit() {}
unsafe extern "C" fn entry_factory(id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_PLUGIN_FACTORY_ID) { &FACTORY as *const _ as *const c_void } else { std::ptr::null() }
}

#[unsafe(no_mangle)]
pub static clap_entry: ClapPluginEntry = ClapPluginEntry {
    clap_version: CLAP_VERSION_INIT, init: Some(entry_init), deinit: Some(entry_deinit), get_factory: Some(entry_factory),
};
