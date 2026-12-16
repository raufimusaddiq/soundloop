// badlayout.rs — plugins with unsupported audio port layouts.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::{c_char, c_void};

static FEATURES: [CStrPtr; 2] = [CStrPtr::new(b"audio-effect\0"), CStrPtr::null()];

static DESC_EXTRA: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.badlayout.extra\0"),
    name: cstr(b"Bad Layout Extra Port\0"),
    vendor: cstr(b"Soundloop\0"),
    url: cstr(b"\0"), manual_url: cstr(b"\0"), support_url: cstr(b"\0"),
    version: cstr(b"1.0.0\0"), description: cstr(b"Effect with three audio input ports\0"),
    features: FEATURES.as_ptr() as *const *const c_char,
};

static DESC_CHANNELS: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.badlayout.channels\0"),
    name: cstr(b"Bad Layout Six Channels\0"),
    vendor: cstr(b"Soundloop\0"),
    url: cstr(b"\0"), manual_url: cstr(b"\0"), support_url: cstr(b"\0"),
    version: cstr(b"1.0.0\0"), description: cstr(b"Effect with a 6-channel output port\0"),
    features: FEATURES.as_ptr() as *const *const c_char,
};

#[repr(C)]
struct Obj {
    plugin: ClapPlugin,
    inputs: u32,
    out_channels: u32,
}

unsafe extern "C" fn p_init(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_destroy(p: *const ClapPlugin) { let _ = Box::from_raw(p as *mut Obj); }
unsafe extern "C" fn p_activate(_p: *const ClapPlugin, _sr: f64, _a: u32, _b: u32) -> u8 { 1 }
unsafe extern "C" fn p_deactivate(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_start(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_stop(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_reset(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_process(_p: *const ClapPlugin, _pr: *const ClapProcess) -> ClapProcessStatus {
    CLAP_PROCESS_CONTINUE
}

unsafe extern "C" fn ap_count(p: *const ClapPlugin, is_input: u8) -> u32 {
    let o = &*(p as *const Obj);
    if is_input != 0 { o.inputs } else { 1 }
}
unsafe extern "C" fn ap_get(p: *const ClapPlugin, idx: u32, is_input: u8, info: *mut ClapAudioPortInfo) -> u8 {
    let o = &*(p as *const Obj);
    let n = if is_input != 0 { o.inputs } else { 1 };
    if idx >= n { return 0; }
    let info = &mut *info;
    *info = zeroed();
    info.id = if is_input != 0 { 1 + idx } else { 100 + idx };
    let name = format!("{} {}", if is_input != 0 { "Input" } else { "Output" }, idx);
    write_cstr(&mut info.name, name.as_bytes());
    info.flags = if idx == 0 { CLAP_AUDIO_PORT_IS_MAIN } else { 0 };
    info.channel_count = if is_input != 0 { 2 } else { o.out_channels };
    info.port_type = if info.channel_count == 2 {
        CLAP_PORT_STEREO.as_ptr() as *const c_char
    } else {
        cstr(b"\0")
    };
    info.in_place_pair = CLAP_INVALID_ID;
    1
}

static EXT_AUDIO_PORTS: ClapPluginAudioPorts = ClapPluginAudioPorts { count: Some(ap_count), get: Some(ap_get) };

unsafe extern "C" fn p_get_ext(_p: *const ClapPlugin, id: *const c_char) -> *const c_void {
    if c_id_eq(id, CLAP_EXT_AUDIO_PORTS) { &EXT_AUDIO_PORTS as *const _ as *const c_void } else { std::ptr::null() }
}

fn make_vtable(desc: *const ClapPluginDescriptor) -> ClapPlugin {
    ClapPlugin {
        desc, plugin_data: std::ptr::null_mut(),
        init: Some(p_init), destroy: Some(p_destroy), activate: Some(p_activate),
        deactivate: Some(p_deactivate), start_processing: Some(p_start), stop_processing: Some(p_stop),
        reset: Some(p_reset), process: Some(p_process), get_extension: Some(p_get_ext), on_main_thread: None,
    }
}

unsafe extern "C" fn factory_count(_f: *const ClapPluginFactory) -> u32 { 2 }
unsafe extern "C" fn factory_desc(_f: *const ClapPluginFactory, i: u32) -> *const ClapPluginDescriptor {
    match i { 0 => &DESC_EXTRA, 1 => &DESC_CHANNELS, _ => std::ptr::null() }
}
unsafe extern "C" fn factory_create(_f: *const ClapPluginFactory, _h: *const ClapHost, id: *const c_char) -> *const ClapPlugin {
    if c_str_eq(id, b"soundloop.badlayout.extra") {
        let mut obj = Box::new(Obj { plugin: make_vtable(&DESC_EXTRA), inputs: 3, out_channels: 2 });
        let p = &mut obj.plugin as *mut ClapPlugin;
        let _ = Box::into_raw(obj);
        return p;
    }
    if c_str_eq(id, b"soundloop.badlayout.channels") {
        let mut obj = Box::new(Obj { plugin: make_vtable(&DESC_CHANNELS), inputs: 1, out_channels: 6 });
        let p = &mut obj.plugin as *mut ClapPlugin;
        let _ = Box::into_raw(obj);
        return p;
    }
    std::ptr::null()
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
