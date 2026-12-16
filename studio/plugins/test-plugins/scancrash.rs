// scancrash.rs — plugin whose init crashes, to test scan blocklisting.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::{c_char, c_void};

const PLUGIN_ID: &[u8] = b"soundloop.scancrash";

static FEATURES: [CStrPtr; 2] = [CStrPtr::new(b"audio-effect\0"), CStrPtr::null()];

static DESC: ClapPluginDescriptor = ClapPluginDescriptor {
    clap_version: CLAP_VERSION_INIT,
    id: cstr(b"soundloop.scancrash\0"),
    name: cstr(b"Soundloop Scan Crash\0"),
    vendor: cstr(b"Soundloop\0"),
    url: std::ptr::null(),
    manual_url: std::ptr::null(),
    support_url: std::ptr::null(),
    version: cstr(b"1.0.0\0"),
    description: cstr(b"Crashes during init\0"),
    features: FEATURES.as_ptr() as *const *const c_char,
};

unsafe extern "C" fn p_init(_p: *const ClapPlugin) -> u8 {
    std::process::abort();
}
unsafe extern "C" fn p_destroy(p: *const ClapPlugin) { let _ = Box::from_raw(p as *mut ClapPlugin); }
unsafe extern "C" fn p_activate(_p: *const ClapPlugin, _sr: f64, _a: u32, _b: u32) -> u8 { 1 }
unsafe extern "C" fn p_deactivate(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_start(_p: *const ClapPlugin) -> u8 { 1 }
unsafe extern "C" fn p_stop(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_reset(_p: *const ClapPlugin) {}
unsafe extern "C" fn p_process(_p: *const ClapPlugin, _proc: *const ClapProcess) -> ClapProcessStatus {
    CLAP_PROCESS_ERROR
}
unsafe extern "C" fn p_get_ext(_p: *const ClapPlugin, _id: *const c_char) -> *const c_void {
    std::ptr::null()
}

unsafe extern "C" fn factory_count(_f: *const ClapPluginFactory) -> u32 { 1 }
unsafe extern "C" fn factory_desc(_f: *const ClapPluginFactory, i: u32) -> *const ClapPluginDescriptor {
    if i == 0 { &DESC } else { std::ptr::null() }
}
unsafe extern "C" fn factory_create(_f: *const ClapPluginFactory, _h: *const ClapHost, id: *const c_char) -> *const ClapPlugin {
    if !c_str_eq(id, PLUGIN_ID) { return std::ptr::null(); }
    let vtable = ClapPlugin {
        desc: &DESC as *const ClapPluginDescriptor, plugin_data: std::ptr::null_mut(),
        init: Some(p_init), destroy: Some(p_destroy), activate: Some(p_activate),
        deactivate: Some(p_deactivate), start_processing: Some(p_start), stop_processing: Some(p_stop),
        reset: Some(p_reset), process: Some(p_process), get_extension: Some(p_get_ext), on_main_thread: None,
    };
    Box::into_raw(Box::new(vtable))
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
