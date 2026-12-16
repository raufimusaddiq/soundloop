// badversion.rs — incompatible CLAP version; init/deinit abort if called.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::{c_char, c_void};

unsafe extern "C" fn entry_init(_path: *const c_char) -> u8 { std::process::abort(); }
unsafe extern "C" fn entry_deinit() { std::process::abort(); }
unsafe extern "C" fn entry_factory(_id: *const c_char) -> *const c_void { std::ptr::null() }

#[unsafe(no_mangle)]
pub static clap_entry: ClapPluginEntry = ClapPluginEntry {
    clap_version: ClapVersion { major: 999, minor: 0, revision: 0 },
    init: Some(entry_init),
    deinit: Some(entry_deinit),
    get_factory: Some(entry_factory),
};
