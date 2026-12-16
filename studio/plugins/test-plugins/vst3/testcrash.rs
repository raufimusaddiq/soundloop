// testcrash.rs — Soundloop VST3 Crash Test (passthrough with crash/hang params).
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../../host/vst3_abi.rs"]
mod vst3_abi;
#[path = "vst3_testplug.rs"]
mod testplug;

use std::ffi::c_void;

#[unsafe(no_mangle)]
pub unsafe extern "system" fn GetPluginFactory() -> *mut c_void {
    testplug::get_plugin_factory(true)
}
#[cfg(windows)]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn InitDll() -> u8 { 1 }
#[cfg(windows)]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn ExitDll() -> u8 { 1 }
#[cfg(not(windows))]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn ModuleEntry(_module: *mut c_void) -> u8 { 1 }
#[cfg(not(windows))]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn ModuleExit() -> u8 { 1 }
