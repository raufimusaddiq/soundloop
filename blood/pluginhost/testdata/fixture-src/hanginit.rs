#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../../../../studio/plugins/host/clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use std::ffi::c_char;

unsafe extern "C" fn entry_init(_path: *const c_char) -> u8 {
    loop {
        std::thread::sleep(std::time::Duration::from_secs(3600));
    }
}

unsafe extern "C" fn entry_deinit() {}

unsafe extern "C" fn entry_factory(_id: *const c_char) -> *const std::ffi::c_void {
    std::ptr::null()
}

#[unsafe(no_mangle)]
pub static clap_entry: ClapPluginEntry = ClapPluginEntry {
    clap_version: CLAP_VERSION_INIT,
    init: Some(entry_init),
    deinit: Some(entry_deinit),
    get_factory: Some(entry_factory),
};
