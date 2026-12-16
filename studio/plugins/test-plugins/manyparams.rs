// manyparams.rs — passthrough CLAP effect with 70 parameters and check mode.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::{c_char, c_void};

const PLUGIN_ID: &[u8] = b"soundloop.manyparams";
const PARAM_COUNT: usize = 70;
const CHECK_PARAM_IDX: usize = 2;
const GAIN_PARAM_ID: u32 = 1;
const NOTE_LEVEL: f64 = 0.01;

static FEATURES: [CStrPtr; 3] = [
    CStrPtr::new(b"audio-effect\0"),
    CStrPtr::new(b"utility\0"),
    CStrPtr::null(),
];

static DESC: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.manyparams\0"),
    name: cstr(b"Soundloop Many Params\0"),
    vendor: cstr(b"Soundloop\0"),
    url: cstr(b"\0"),
    manual_url: cstr(b"\0"),
    support_url: cstr(b"\0"),
    version: cstr(b"1.0.0\0"),
    description: cstr(b"Passthrough effect with 70 parameters\0"),
    features: FEATURES.as_ptr() as *const *const c_char,
};

struct ManyState {
    values: [f64; PARAM_COUNT],
    active: [f64; 128],
    note_sum: f64,
}

impl ManyState {
    fn new() -> Self {
        let mut m = Self { values: [0.0; PARAM_COUNT], active: [0.0; 128], note_sum: 0.0 };
        reset_values(&mut m);
        m
    }
}

fn default_of(idx: usize) -> f64 {
    if idx == CHECK_PARAM_IDX { 0.0 } else { idx as f64 }
}

fn reset_values(m: &mut ManyState) {
    for i in 0..PARAM_COUNT { m.values[i] = default_of(i); }
    m.active = [0.0; 128];
    m.note_sum = 0.0;
}

#[repr(C)]
struct Obj {
    plugin: ClapPlugin,
    state: ManyState,
}

fn state_mut(p: *const ClapPlugin) -> *mut ManyState {
    unsafe { &mut (*(p as *mut Obj)).state as *mut ManyState }
}

unsafe extern "C" fn p_init(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_destroy(p: *const ClapPlugin) { let _ = Box::from_raw(p as *mut Obj); }
unsafe extern "C" fn p_activate(p: *const ClapPlugin, _sr: f64, _minf: u32, _maxf: u32) -> u8 {
    reset_values(&mut *state_mut(p));
    1
}
unsafe extern "C" fn p_deactivate(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_start(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_stop(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_reset(p: *const ClapPlugin) { reset_values(&mut *state_mut(p)); }

unsafe fn process_checked(m: &mut ManyState, proc: &ClapProcess) -> ClapProcessStatus {
    let n = proc.frames_count as usize;
    let nev = if proc.in_events.is_null() {
        0
    } else {
        match (*proc.in_events).size { Some(f) => f(proc.in_events), None => 0 }
    };
    let mut ev = 0u32;
    let in_audio = &*proc.audio_inputs;
    let out_audio = &*proc.audio_outputs;
    let in_ch = in_audio.channel_count as usize;
    let out_ch = out_audio.channel_count as usize;
    let mut gain = m.values[(GAIN_PARAM_ID - 1) as usize];
    for t in 0..n {
        while ev < nev {
            if proc.in_events.is_null() { break; }
            let Some(get) = (*proc.in_events).get else { break };
            let h = get(proc.in_events, ev);
            if h.is_null() || (*h).time as usize > t { break; }
            if (*h).space_id == CLAP_CORE_EVENT_SPACE_ID {
                if (*h).kind == CLAP_EVENT_PARAM_VALUE {
                    let pe = &*(h as *const ClapEventParamValue);
                    if pe.param_id == GAIN_PARAM_ID {
                        gain = pe.value;
                    }
                } else if (*h).kind == CLAP_EVENT_NOTE_ON || (*h).kind == CLAP_EVENT_NOTE_OFF {
                    let ne = &*(h as *const ClapEventNote);
                    if ne.key >= 0 && ne.key < 128 {
                        let delta = if (*h).kind == CLAP_EVENT_NOTE_ON { 1.0 } else { -1.0 };
                        m.active[ne.key as usize] += delta;
                        m.note_sum += delta;
                    }
                }
            }
            ev += 1;
        }
        for c in 0..out_ch {
            let src = *in_audio.data32.add(if c < in_ch { c } else { 0 });
            let dst = *out_audio.data32.add(c);
            *dst.add(t) = ((*src.add(t) as f64) * (gain / 100.0) + NOTE_LEVEL * m.note_sum) as f32;
        }
    }
    CLAP_PROCESS_CONTINUE
}

unsafe extern "C" fn p_process(p: *const ClapPlugin, proc: *const ClapProcess) -> ClapProcessStatus {
    let m = &mut *state_mut(p);
    let proc = &*proc;
    let n = proc.frames_count as usize;
    if proc.audio_inputs_count < 1 || proc.audio_outputs_count < 1
        || proc.audio_inputs.is_null() || proc.audio_outputs.is_null()
        || (*proc.audio_inputs).data32.is_null() || (*proc.audio_outputs).data32.is_null()
    {
        return CLAP_PROCESS_ERROR;
    }
    if m.values[CHECK_PARAM_IDX] >= 0.5 {
        return process_checked(m, proc);
    }
    let in_audio = &*proc.audio_inputs;
    let out_audio = &*proc.audio_outputs;
    for c in 0..out_audio.channel_count as usize {
        let in_ch = in_audio.channel_count as usize;
        let src = *in_audio.data32.add(if c < in_ch { c } else { 0 });
        let dst = *out_audio.data32.add(c);
        if !src.is_null() && !dst.is_null() {
            std::ptr::copy_nonoverlapping(src, dst, n);
        }
    }
    CLAP_PROCESS_CONTINUE
}

unsafe extern "C" fn params_count(_p: *const ClapPlugin) -> u32 { PARAM_COUNT as u32 }
unsafe extern "C" fn params_info(_p: *const ClapPlugin, idx: u32, info: *mut ClapParamInfo) -> u8 {
    let idx = idx as usize;
    if idx >= PARAM_COUNT { return 0; }
    let info = &mut *info;
    *info = zeroed();
    info.id = idx as u32 + 1;
    info.flags = 0;
    if idx != CHECK_PARAM_IDX { info.flags |= CLAP_PARAM_IS_AUTOMATABLE; }
    if idx % 10 == 9 { info.flags |= CLAP_PARAM_IS_STEPPED; }
    if idx == PARAM_COUNT - 1 { info.flags |= CLAP_PARAM_IS_READONLY; }
    write_cstr(&mut info.name, format!("Param {}", idx + 1).as_bytes());
    write_cstr(&mut info.module, if idx < 35 { b"Bank A" } else { b"Bank B" });
    if idx == CHECK_PARAM_IDX {
        info.min_value = 0.0;
        info.max_value = 1.0;
    } else {
        info.min_value = 0.0;
        info.max_value = 100.0;
    }
    info.default_value = default_of(idx);
    1
}
unsafe extern "C" fn params_get(p: *const ClapPlugin, id: clap_id, out: *mut f64) -> u8 {
    let m = &*state_mut(p);
    if id < 1 || id as usize > PARAM_COUNT { return 0; }
    *out = m.values[id as usize - 1];
    1
}
unsafe extern "C" fn params_text(_p: *const ClapPlugin, _id: clap_id, v: f64, buf: *mut c_char, cap: u32) -> u8 {
    if buf.is_null() || cap == 0 { return 0; }
    write_c_buf(buf, cap, format!("{:.0}", v).as_bytes());
    1
}
unsafe extern "C" fn params_parse(_p: *const ClapPlugin, _id: clap_id, text: *const c_char, out: *mut f64) -> u8 {
    if text.is_null() { return 0; }
    let s = std::ffi::CStr::from_ptr(text).to_string_lossy();
    match parse_double_prefix(&s) { Some(v) => { *out = v; 1 } None => 0 }
}
unsafe extern "C" fn params_flush(p: *const ClapPlugin, in_list: *const ClapInputEvents, _out: *const ClapOutputEvents) {
    let m = &mut *state_mut(p);
    if in_list.is_null() { return; }
    let n = match (*in_list).size { Some(f) => f(in_list), None => 0 };
    for i in 0..n {
        let Some(get) = (*in_list).get else { break };
        let h = get(in_list, i);
        if h.is_null() || (*h).space_id != CLAP_CORE_EVENT_SPACE_ID || (*h).kind != CLAP_EVENT_PARAM_VALUE {
            continue;
        }
        let e = &*(h as *const ClapEventParamValue);
        if e.param_id >= 1 && e.param_id as usize <= PARAM_COUNT {
            m.values[e.param_id as usize - 1] = e.value;
        }
    }
}

unsafe extern "C" fn lat_get(_p: *const ClapPlugin) -> u32 { 0 }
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
    count: Some(params_count), get_info: Some(params_info), get_value: Some(params_get),
    value_to_text: Some(params_text), text_to_value: Some(params_parse), flush: Some(params_flush),
};
static EXT_LATENCY: ClapPluginLatency = ClapPluginLatency { get: Some(lat_get) };
static EXT_AUDIO_PORTS: ClapPluginAudioPorts = ClapPluginAudioPorts { count: Some(ap_count), get: Some(ap_get) };

unsafe extern "C" fn p_get_ext(_p: *const ClapPlugin, id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_EXT_PARAMS) { return &EXT_PARAMS as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_LATENCY) { return &EXT_LATENCY as *const _ as *const c_void; }
    if c_id_eq(id, CLAP_EXT_AUDIO_PORTS) { return &EXT_AUDIO_PORTS as *const _ as *const c_void; }
    std::ptr::null()
}

fn make_vtable() -> ClapPlugin {
    ClapPlugin {
        desc: &DESC as *const ClapPluginDescriptor, plugin_data: std::ptr::null_mut(),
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
    let mut obj = Box::new(Obj { plugin: make_vtable(), state: ManyState::new() });
    let sp = &mut obj.state as *mut ManyState as *mut c_void;
    obj.plugin.plugin_data = sp;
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
