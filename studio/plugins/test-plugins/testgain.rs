// testgain.rs — stereo gain effect with a 64-sample delay (reports latency 64).
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::{c_char, c_void};

const PLUGIN_ID: &[u8] = b"soundloop.testgain";
const DELAY: usize = 64;
const PARAM_GAIN: u32 = 1;
const PARAM_PAD: u32 = 2;
const MAX_PAD: u32 = 1048576;

static FEATURES: [CStrPtr; 3] = [
    CStrPtr::new(b"audio-effect\0"),
    CStrPtr::new(b"utility\0"),
    CStrPtr::null(),
];

static DESC: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.testgain\0"),
    name: cstr(b"Soundloop Test Gain\0"),
    vendor: cstr(b"Soundloop\0"),
    url: cstr(b"\0"),
    manual_url: cstr(b"\0"),
    support_url: cstr(b"\0"),
    version: cstr(b"1.0.0\0"),
    description: cstr(b"Gain in dB with 64 samples latency\0"),
    features: FEATURES.as_ptr() as *const *const c_char,
};

#[derive(Clone, Copy)]
struct GainState {
    gain_db: f64,
    pad: u32,
    buf_l: [f32; DELAY],
    buf_r: [f32; DELAY],
    pos: u32,
}

impl GainState {
    fn new() -> Self {
        Self { gain_db: 0.0, pad: 0, buf_l: [0.0; DELAY], buf_r: [0.0; DELAY], pos: 0 }
    }
}

#[repr(C)]
struct Obj {
    plugin: ClapPlugin,
    state: GainState,
}

fn state_mut(p: *const ClapPlugin) -> *mut GainState {
    unsafe { &mut (*(p as *mut Obj)).state as *mut GainState }
}

fn apply_event(g: &mut GainState, h: *const ClapEventHeader) {
    unsafe {
        if h.is_null() || (*h).space_id != CLAP_CORE_EVENT_SPACE_ID {
            return;
        }
        if (*h).kind == CLAP_EVENT_PARAM_VALUE {
            let e = &*(h as *const ClapEventParamValue);
            if e.param_id == PARAM_GAIN {
                g.gain_db = e.value.clamp(-60.0, 24.0);
            } else if e.param_id == PARAM_PAD {
                g.pad = e.value.clamp(0.0, MAX_PAD as f64) as u32;
            }
        }
    }
}

unsafe extern "C" fn p_init(_p: *const ClapPlugin) -> u8 { 1 }

unsafe extern "C" fn p_destroy(p: *const ClapPlugin) {
    drop(Box::from_raw(p as *mut Obj));
}

unsafe extern "C" fn p_activate(p: *const ClapPlugin, _sr: f64, _minf: u32, _maxf: u32) -> u8 {
    let g = &mut *state_mut(p);
    g.buf_l = [0.0; DELAY];
    g.buf_r = [0.0; DELAY];
    g.pos = 0;
    1
}

unsafe extern "C" fn p_deactivate(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_start_processing(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_stop_processing(_p: *const ClapPlugin) {}

unsafe extern "C" fn p_reset(p: *const ClapPlugin) {
    let g = &mut *state_mut(p);
    g.buf_l = [0.0; DELAY];
    g.buf_r = [0.0; DELAY];
    g.pos = 0;
}

unsafe extern "C" fn p_process(p: *const ClapPlugin, proc: *const ClapProcess) -> ClapProcessStatus {
    let g = &mut *state_mut(p);
    let proc = &*proc;
    let n = proc.frames_count as usize;
    if proc.audio_inputs_count < 1 || proc.audio_outputs_count < 1
        || proc.audio_inputs.is_null() || proc.audio_outputs.is_null()
    {
        return CLAP_PROCESS_ERROR;
    }
    let in_audio = &*proc.audio_inputs;
    let out_audio = &*proc.audio_outputs;
    if in_audio.data32.is_null() || out_audio.data32.is_null() {
        return CLAP_PROCESS_ERROR;
    }
    let in_l = *in_audio.data32;
    let in_r = if in_audio.channel_count > 1 { *in_audio.data32.add(1) } else { in_l };
    let out_l = *out_audio.data32;
    let out_r = if out_audio.channel_count > 1 { *out_audio.data32.add(1) } else { out_l };
    if in_l.is_null() || out_l.is_null() {
        return CLAP_PROCESS_ERROR;
    }
    let nev = if proc.in_events.is_null() {
        0
    } else {
        match (*proc.in_events).size {
            Some(f) => f(proc.in_events),
            None => 0,
        }
    };
    let mut ei = 0u32;
    for i in 0..n {
        while ei < nev {
            if proc.in_events.is_null() { break; }
            let Some(get) = (*proc.in_events).get else { break };
            let h = get(proc.in_events, ei);
            if h.is_null() || (*h).time as usize > i { break; }
            apply_event(g, h);
            ei += 1;
        }
        let gain = 10.0f64.powf(g.gain_db / 20.0);
        let pos = g.pos as usize;
        let dl = g.buf_l[pos];
        let dr = g.buf_r[pos];
        let (il, ir) = (*in_l.add(i), *in_r.add(i));
        g.buf_l[pos] = il;
        g.buf_r[pos] = ir;
        g.pos = ((pos + 1) % DELAY) as u32;
        *out_l.add(i) = (dl as f64 * gain) as f32;
        *out_r.add(i) = (dr as f64 * gain) as f32;
    }
    CLAP_PROCESS_CONTINUE
}

unsafe extern "C" fn params_count(_p: *const ClapPlugin) -> u32 { 2 }

unsafe extern "C" fn params_info(_p: *const ClapPlugin, idx: u32, info: *mut ClapParamInfo) -> u8 {
    if idx > 1 { return 0; }
    let info = &mut *info;
    *info = zeroed();
    if idx == 0 {
        info.id = PARAM_GAIN;
        info.flags = CLAP_PARAM_IS_AUTOMATABLE;
        write_cstr(&mut info.name, b"Gain");
        write_cstr(&mut info.module, b"Output");
        info.min_value = -60.0;
        info.max_value = 24.0;
        info.default_value = 0.0;
    } else {
        info.id = PARAM_PAD;
        info.flags = CLAP_PARAM_IS_AUTOMATABLE | CLAP_PARAM_IS_STEPPED;
        write_cstr(&mut info.name, b"State Padding");
        write_cstr(&mut info.module, b"State");
        info.min_value = 0.0;
        info.max_value = MAX_PAD as f64;
        info.default_value = 0.0;
    }
    1
}

unsafe extern "C" fn params_get(p: *const ClapPlugin, id: clap_id, out: *mut f64) -> u8 {
    let g = &*state_mut(p);
    if id == PARAM_GAIN { *out = g.gain_db; return 1; }
    if id == PARAM_PAD { *out = g.pad as f64; return 1; }
    0
}

unsafe extern "C" fn params_text(_p: *const ClapPlugin, _id: clap_id, v: f64, buf: *mut c_char, cap: u32) -> u8 {
    if buf.is_null() || cap == 0 { return 0; }
    let s = format!("{:.1} dB", v);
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
    let g = &mut *state_mut(p);
    if in_list.is_null() { return; }
    let n = match (*in_list).size { Some(f) => f(in_list), None => 0 };
    for i in 0..n {
        let Some(get) = (*in_list).get else { break };
        let h = get(in_list, i);
        if !h.is_null() { apply_event(g, h); }
    }
}

unsafe extern "C" fn state_save(p: *const ClapPlugin, stream: *const ClapOStream) -> u8 {
    let g = &*state_mut(p);
    let mut blob = [0u8; 24];
    blob[0..4].copy_from_slice(&0x534c474eu32.to_le_bytes());
    blob[4..8].copy_from_slice(&1u32.to_le_bytes());
    blob[8..16].copy_from_slice(&g.gain_db.to_le_bytes());
    blob[16..20].copy_from_slice(&g.pad.to_le_bytes());
    if !stream_write_all(stream, &blob) { return 0; }
    let mut left = g.pad;
    let mut pos = 0u32;
    let mut chunk = [0u8; 4096];
    while left > 0 {
        let n = left.min(chunk.len() as u32);
        for i in 0..n as usize {
            chunk[i] = ((pos as usize + i) & 0xff) as u8;
        }
        if !stream_write_all(stream, &chunk[..n as usize]) { return 0; }
        left -= n;
        pos += n;
    }
    1
}

unsafe extern "C" fn state_load(p: *const ClapPlugin, stream: *const ClapIStream) -> u8 {
    let g = &mut *state_mut(p);
    let mut blob = [0u8; 24];
    if !stream_read_exact(stream, &mut blob) { return 0; }
    let magic = u32::from_le_bytes([blob[0], blob[1], blob[2], blob[3]]);
    let version = u32::from_le_bytes([blob[4], blob[5], blob[6], blob[7]]);
    let mut gain_arr = [0u8; 8];
    gain_arr.copy_from_slice(&blob[8..16]);
    let gain_db = f64::from_le_bytes(gain_arr);
    let pad_len = u32::from_le_bytes([blob[16], blob[17], blob[18], blob[19]]);
    if magic != 0x534c474e || version != 1 || pad_len > MAX_PAD { return 0; }
    let mut left = pad_len;
    let mut chunk = [0u8; 4096];
    while left > 0 {
        let n = left.min(chunk.len() as u32);
        if !stream_read_exact(stream, &mut chunk[..n as usize]) { return 0; }
        left -= n;
    }
    g.gain_db = gain_db.clamp(-60.0, 24.0);
    g.pad = pad_len;
    1
}

unsafe extern "C" fn lat_get(_p: *const ClapPlugin) -> u32 { DELAY as u32 }

unsafe extern "C" fn ap_count(_p: *const ClapPlugin, _is_input: u8) -> u32 { 1 }

unsafe extern "C" fn ap_get(_p: *const ClapPlugin, idx: u32, is_input: u8, info: *mut ClapAudioPortInfo) -> u8 {
    if idx != 0 { return 0; }
    let info = &mut *info;
    *info = zeroed();
    info.id = if is_input != 0 { 1 } else { 2 };
    write_cstr(&mut info.name, if is_input != 0 { b"Input" } else { b"Output" });
    info.flags = CLAP_AUDIO_PORT_IS_MAIN;
    info.channel_count = 2;
    info.port_type = CLAP_PORT_STEREO.as_ptr() as *const c_char;
    info.in_place_pair = CLAP_INVALID_ID;
    1
}

static EXT_PARAMS: ClapPluginParams = ClapPluginParams {
    count: Some(params_count),
    get_info: Some(params_info),
    get_value: Some(params_get),
    value_to_text: Some(params_text),
    text_to_value: Some(params_parse),
    flush: Some(params_flush),
};
static EXT_STATE: ClapPluginState = ClapPluginState { save: Some(state_save), load: Some(state_load) };
static EXT_LATENCY: ClapPluginLatency = ClapPluginLatency { get: Some(lat_get) };
static EXT_AUDIO_PORTS: ClapPluginAudioPorts = ClapPluginAudioPorts { count: Some(ap_count), get: Some(ap_get) };

unsafe extern "C" fn p_get_ext(_p: *const ClapPlugin, id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_EXT_PARAMS) { return &EXT_PARAMS as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_STATE) { return &EXT_STATE as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_LATENCY) { return &EXT_LATENCY as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_AUDIO_PORTS) { return &EXT_AUDIO_PORTS as *const _ as *const c_void; }
    std::ptr::null()
}

fn make_vtable() -> ClapPlugin {
    ClapPlugin {
        desc: &DESC as *const ClapPluginDescriptor,
        plugin_data: std::ptr::null_mut(),
        init: Some(p_init),
        destroy: Some(p_destroy),
        activate: Some(p_activate),
        deactivate: Some(p_deactivate),
        start_processing: Some(p_start_processing),
        stop_processing: Some(p_stop_processing),
        reset: Some(p_reset),
        process: Some(p_process),
        get_extension: Some(p_get_ext),
        on_main_thread: None,
    }
}

unsafe extern "C" fn factory_count(_f: *const ClapPluginFactory) -> u32 { 1 }

unsafe extern "C" fn factory_desc(_f: *const ClapPluginFactory, i: u32) -> *const ClapPluginDescriptor {
    if i == 0 { &DESC } else { std::ptr::null() }
}

unsafe extern "C" fn factory_create(
    _f: *const ClapPluginFactory,
    _host: *const ClapHost,
    plugin_id: *const c_char,
) -> *const ClapPlugin {
    if !c_str_eq(plugin_id, PLUGIN_ID) { return std::ptr::null(); }
    let mut obj = Box::new(Obj { plugin: make_vtable(), state: GainState::new() });
    let state_ptr = &mut obj.state as *mut GainState as *mut c_void;
    obj.plugin.plugin_data = state_ptr;
    let p = &mut obj.plugin as *mut ClapPlugin;
    let _ = Box::into_raw(obj);
    p
}

static FACTORY: ClapPluginFactory = ClapPluginFactory {
    get_plugin_count: Some(factory_count),
    get_plugin_descriptor: Some(factory_desc),
    create_plugin: Some(factory_create),
};

unsafe extern "C" fn entry_init(_path: *const c_char) -> u8 { 1 }
unsafe extern "C" fn entry_deinit() {}
unsafe extern "C" fn entry_factory(id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_PLUGIN_FACTORY_ID) {
        &FACTORY as *const _ as *const c_void
    } else {
        std::ptr::null()
    }
}

#[unsafe(no_mangle)]
pub static clap_entry: ClapPluginEntry = ClapPluginEntry {
    clap_version: CLAP_VERSION_INIT,
    init: Some(entry_init),
    deinit: Some(entry_deinit),
    get_factory: Some(entry_factory),
};
