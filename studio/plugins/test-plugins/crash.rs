// crash.rs — passthrough effect with crash/hang params for isolation tests.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::{c_char, c_void};

const PLUGIN_ID: &[u8] = b"soundloop.crash";
const PARAM_CRASH: u32 = 1;
const PARAM_HANG: u32 = 2;

static FEATURES: [CStrPtr; 3] = [
    CStrPtr::new(b"audio-effect\0"),
    CStrPtr::new(b"utility\0"),
    CStrPtr::null(),
];

static DESC: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.crash\0"),
    name: cstr(b"Soundloop Crash Test\0"),
    vendor: cstr(b"Soundloop\0"),
    url: cstr(b"\0"),
    manual_url: cstr(b"\0"),
    support_url: cstr(b"\0"),
    version: cstr(b"1.0.0\0"),
    description: cstr(b"Passthrough that crashes or hangs when parameter set\0"),
    features: FEATURES.as_ptr() as *const *const c_char,
};

struct CrashState {
    crash: f64,
    hang: f64,
}

#[repr(C)]
struct Obj {
    plugin: ClapPlugin,
    state: CrashState,
}

fn state_mut(p: *const ClapPlugin) -> *mut CrashState {
    unsafe { &mut (*(p as *mut Obj)).state as *mut CrashState }
}

fn apply_event(c: &mut CrashState, h: *const ClapEventHeader) {
    unsafe {
        if h.is_null() || (*h).space_id != CLAP_CORE_EVENT_SPACE_ID { return; }
        if (*h).kind == CLAP_EVENT_PARAM_VALUE {
            let e = &*(h as *const ClapEventParamValue);
            if e.param_id == PARAM_CRASH { c.crash = e.value; }
            else if e.param_id == PARAM_HANG { c.hang = e.value; }
        }
    }
}

unsafe extern "C" fn p_init(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_destroy(p: *const ClapPlugin) { let _ = Box::from_raw(p as *mut Obj); }
unsafe extern "C" fn p_activate(_p: *const ClapPlugin, _sr: f64, _a: u32, _b: u32) -> u8 { 1 }
unsafe extern "C" fn p_deactivate(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_start(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_stop(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_reset(_p: *const ClapPlugin) {}

unsafe extern "C" fn p_process(p: *const ClapPlugin, proc: *const ClapProcess) -> ClapProcessStatus {
    let c = &mut *state_mut(p);
    let proc = &*proc;
    let n = proc.frames_count as usize;
    if c.crash >= 0.5 {
        std::process::abort();
    }
    if c.hang >= 0.5 {
        let mut spin = 0u64;
        loop {
            spin = spin.wrapping_add(1);
            std::ptr::read_volatile(&spin);
        }
    }
    let nev = if proc.in_events.is_null() {
        0
    } else {
        match (*proc.in_events).size { Some(f) => f(proc.in_events), None => 0 }
    };
    let mut ei = 0u32;
    if proc.audio_inputs_count > 0 && proc.audio_outputs_count > 0
        && !proc.audio_inputs.is_null() && !proc.audio_outputs.is_null()
    {
        let in_audio = &*proc.audio_inputs;
        let out_audio = &*proc.audio_outputs;
        if !in_audio.data32.is_null() && !out_audio.data32.is_null() {
            for i in 0..n {
                while ei < nev {
                    if proc.in_events.is_null() { break; }
                    let Some(get) = (*proc.in_events).get else { break };
                    let h = get(proc.in_events, ei);
                    if h.is_null() || (*h).time as usize > i { break; }
                    apply_event(c, h);
                    ei += 1;
                }
                for ch in 0..2usize {
                    let ic = in_audio.channel_count as usize;
                    let oc = out_audio.channel_count as usize;
                    let idx = if ch < ic { ch } else { ic.saturating_sub(1) };
                    let src = *in_audio.data32.add(idx);
                    let v = if src.is_null() { 0.0 } else { *src.add(i) };
                    if ch < oc {
                        let dst = *out_audio.data32.add(ch);
                        if !dst.is_null() { *dst.add(i) = v; }
                    }
                }
            }
        }
    }
    CLAP_PROCESS_CONTINUE
}

unsafe extern "C" fn params_count(_p: *const ClapPlugin) -> u32 { 2 }
unsafe extern "C" fn params_info(_p: *const ClapPlugin, idx: u32, info: *mut ClapParamInfo) -> u8 {
    if idx > 1 { return 0; }
    let info = &mut *info;
    *info = zeroed();
    info.id = if idx == 0 { PARAM_CRASH } else { PARAM_HANG };
    info.flags = CLAP_PARAM_IS_STEPPED | CLAP_PARAM_IS_AUTOMATABLE;
    write_cstr(&mut info.name, if idx == 0 { b"Crash" } else { b"Hang" });
    write_cstr(&mut info.module, b"Test");
    info.min_value = 0.0;
    info.max_value = 1.0;
    info.default_value = 0.0;
    1
}
unsafe extern "C" fn params_get(p: *const ClapPlugin, id: clap_id, out: *mut f64) -> u8 {
    let c = &*state_mut(p);
    if id == PARAM_CRASH { *out = c.crash; return 1; }
    if id == PARAM_HANG { *out = c.hang; return 1; }
    0
}
unsafe extern "C" fn params_text(_p: *const ClapPlugin, _id: clap_id, v: f64, buf: *mut c_char, cap: u32) -> u8 {
    if buf.is_null() || cap == 0 { return 0; }
    write_c_buf(buf, cap, if v >= 0.5 { b"on" } else { b"off" });
    1
}
unsafe extern "C" fn params_parse(_p: *const ClapPlugin, _id: clap_id, text: *const c_char, out: *mut f64) -> u8 {
    if text.is_null() { return 0; }
    *out = if c_str_eq(text, b"on") { 1.0 } else { 0.0 };
    1
}
unsafe extern "C" fn params_flush(p: *const ClapPlugin, in_list: *const ClapInputEvents, _out: *const ClapOutputEvents) {
    let c = &mut *state_mut(p);
    if in_list.is_null() { return; }
    let n = match (*in_list).size { Some(f) => f(in_list), None => 0 };
    for i in 0..n {
        let Some(get) = (*in_list).get else { break };
        let h = get(in_list, i);
        if !h.is_null() { apply_event(c, h); }
    }
}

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
static EXT_AUDIO_PORTS: ClapPluginAudioPorts = ClapPluginAudioPorts { count: Some(ap_count), get: Some(ap_get) };

unsafe extern "C" fn p_get_ext(_p: *const ClapPlugin, id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_EXT_PARAMS) { return &EXT_PARAMS as *const _ as *const c_void; }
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
    let mut obj = Box::new(Obj { plugin: make_vtable(), state: CrashState { crash: 0.0, hang: 0.0 } });
    let sp = &mut obj.state as *mut CrashState as *mut c_void;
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
