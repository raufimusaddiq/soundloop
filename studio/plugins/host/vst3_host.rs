// vst3_host.rs — Cargo-free out-of-process VST3 host worker.
// Speaks the same newline-JSON + float32 frame protocol as clap-host.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "host_common.rs"]
mod host_common;
#[path = "vst3_abi.rs"]
mod vst3_abi;

use host_common::*;
use std::ffi::{c_char, c_void};
use std::io::BufRead;
use std::path::PathBuf;
use vst3_abi::*;

const MAX_POINTS: usize = 2 * MAX_REQUEST_EVENTS;
const MAX_QUEUES: usize = 256;
const MAX_BUSES: usize = 16;
const MAX_OUT_BUSES_VST3: i32 = 8;

trait CopyToShm {
    fn copy_to_shm(&self, map: &mut ShmMap, pair: usize, ch: usize) -> bool;
}
impl CopyToShm for [f32] {
    fn copy_to_shm(&self, map: &mut ShmMap, pair: usize, ch: usize) -> bool {
        match map.channel_mut(pair, ch, self.len()) {
            Some(dst) => { dst.copy_from_slice(self); true }
            None => false, // B6: out-of-range never writes OOB
        }
    }
}

// Windows/Linux derive the module file name from the bundle stem; macOS asks
// the bundle for its executable instead.
#[cfg_attr(any(target_os = "macos", soundloop_macos_check), allow(dead_code))]
fn bundle_stem(base: &str) -> &str {
    if let Some((stem, ext)) = base.rsplit_once('.') {
        if !stem.is_empty() && ext.eq_ignore_ascii_case("vst3") {
            return stem;
        }
    }
    base
}

// ---- macOS bundle module entry ---------------------------------------------
//
// VST3 SDK conventions (public.sdk/source/main/macmain.cpp and
// public.sdk/source/vst/hosting/module_mac.mm):
//   extern "C" bool bundleEntry (CFBundleRef);   // mandatory export
//   extern "C" bool bundleExit (void);           // mandatory export
// The host keeps its own reference to the CFBundleRef for the whole module
// lifetime, calls bundleEntry once after loading, does NOT call bundleExit when
// bundleEntry fails, releases the factory before bundleExit, and releases its
// bundle reference only after bundleExit (the plug-in retains the ref inside
// bundleEntry and releases it in bundleExit). macOS plug-ins do not use
// ModuleEntry/ModuleExit (Linux) or InitDll/ExitDll (Windows).
//
// The binary is still opened with dlopen at the digest-verified path (the CF
// bundle is created only to hand the plug-in a valid bundle ref, never to load
// a different executable), so the host checks that the bundle's executable is
// that same file. The path rules and sequencing below are portable so Linux
// unit tests cover them; only the CoreFoundation shim (`cf`) is macOS-only.
// `--cfg soundloop_macos_check` selects the macOS code paths on any host for a
// type-check (`--emit=metadata`); such a build cannot be linked or run.

#[cfg_attr(not(any(target_os = "macos", soundloop_macos_check)), allow(dead_code))]
/// C ABI `bool` return of bundleEntry: read as u8 (nonzero = true) to avoid
/// assuming the callee normalized the value to 0/1.
type BundleEntryFn = unsafe extern "C" fn(*mut c_void) -> u8;
#[cfg_attr(not(any(target_os = "macos", soundloop_macos_check)), allow(dead_code))]
type BundleExitFn = unsafe extern "C" fn() -> u8;

#[cfg_attr(not(any(target_os = "macos", soundloop_macos_check)), allow(dead_code))]
/// `<bundle>/Contents/MacOS/<executable>` -> `<bundle>`; None outside that layout.
fn mac_bundle_dir_for_binary(binary: &std::path::Path) -> Option<PathBuf> {
    let macos = binary.parent()?;
    let contents = macos.parent()?;
    if binary.file_name().is_none() || macos.file_name()? != "MacOS" || contents.file_name()? != "Contents" {
        return None;
    }
    let bundle = contents.parent()?;
    if bundle.as_os_str().is_empty() { None } else { Some(bundle.to_path_buf()) }
}

#[cfg_attr(not(any(target_os = "macos", soundloop_macos_check)), allow(dead_code))]
/// The bundle facilities the macOS loader needs (CoreFoundation in production,
/// fakes in tests). `Bundle` owns one retained bundle reference; dropping it
/// releases that reference.
trait BundleApi {
    type Bundle;
    fn create(&self, dir: &std::path::Path) -> Option<Self::Bundle>;
    fn executable(&self, bundle: &Self::Bundle) -> Option<PathBuf>;
}

#[cfg_attr(not(any(target_os = "macos", soundloop_macos_check)), allow(dead_code))]
/// Resolve the CF bundle and the binary to dlopen from either a `.vst3` bundle
/// directory or the module binary inside it (the form scan/resolve pin by digest).
fn mac_resolve_module<A: BundleApi>(
    api: &A,
    path: &std::path::Path,
    is_dir: bool,
) -> Result<(A::Bundle, PathBuf), String> {
    let dir = if is_dir {
        path.to_path_buf()
    } else {
        mac_bundle_dir_for_binary(path).ok_or_else(|| {
            "macOS VST3 module must be a .vst3 bundle or its Contents/MacOS/<executable>".to_string()
        })?
    };
    let bundle = api
        .create(&dir)
        .ok_or_else(|| format!("CFBundleCreate failed for {}", dir.display()))?;
    let exe = api
        .executable(&bundle)
        .ok_or_else(|| format!("bundle {} has no executable", dir.display()))?;
    if is_dir {
        return Ok((bundle, exe));
    }
    let same = match (std::fs::canonicalize(&exe), std::fs::canonicalize(path)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if !same {
        return Err(format!(
            "bundle executable {} does not match module binary {}",
            exe.display(),
            path.display()
        ));
    }
    Ok((bundle, path.to_path_buf()))
}

#[cfg_attr(not(any(target_os = "macos", soundloop_macos_check)), allow(dead_code))]
/// Look up the mandatory exports and call bundleEntry. On success the returned
/// bundleExit must be called exactly once before the bundle ref is released and
/// the image unloaded; on any error nothing has been entered and bundleExit must
/// not be called.
unsafe fn mac_bundle_entry(
    symbol: impl Fn(&str) -> Option<*const c_void>,
    bundle_ref: *mut c_void,
) -> Result<BundleExitFn, String> {
    if bundle_ref.is_null() {
        return Err("invalid CFBundleRef".to_string());
    }
    let entry = symbol("bundleEntry")
        .ok_or_else(|| "missing bundleEntry symbol (required on macOS)".to_string())?;
    let exit = symbol("bundleExit")
        .ok_or_else(|| "missing bundleExit symbol (required on macOS)".to_string())?;
    let entry: BundleEntryFn = std::mem::transmute(entry);
    let exit: BundleExitFn = std::mem::transmute(exit);
    if entry(bundle_ref) == 0 {
        return Err("bundleEntry failed".to_string());
    }
    Ok(exit)
}

#[cfg_attr(not(any(target_os = "macos", soundloop_macos_check)), allow(dead_code))]
/// SDK teardown order once the factory is released: module exit while the
/// host's bundle ref is still held and the image is mapped, then release the
/// bundle ref, then unload the image.
fn mac_teardown<B, L>(exit: Option<BundleExitFn>, bundle: Option<B>, lib: L) {
    if let Some(f) = exit {
        unsafe { f(); }
    }
    drop(bundle);
    drop(lib);
}

#[cfg(any(target_os = "macos", soundloop_macos_check))]
mod cf {
    use std::ffi::c_void;
    use std::path::{Path, PathBuf};

    type CFTypeRef = *const c_void;
    type CFAllocatorRef = *const c_void; // NULL = kCFAllocatorDefault
    type CFURLRef = *const c_void;
    type CFBundleRef = *mut c_void;
    type CFIndex = isize;
    type Boolean = u8;

    #[cfg_attr(target_os = "macos", link(name = "CoreFoundation", kind = "framework"))]
    unsafe extern "C" {
        fn CFURLCreateFromFileSystemRepresentation(
            allocator: CFAllocatorRef,
            buffer: *const u8,
            buf_len: CFIndex,
            is_directory: Boolean,
        ) -> CFURLRef;
        fn CFURLGetFileSystemRepresentation(
            url: CFURLRef,
            resolve_against_base: Boolean,
            buffer: *mut u8,
            max_buf_len: CFIndex,
        ) -> Boolean;
        fn CFBundleCreate(allocator: CFAllocatorRef, bundle_url: CFURLRef) -> CFBundleRef;
        fn CFBundleCopyExecutableURL(bundle: CFBundleRef) -> CFURLRef;
        fn CFRelease(cf: CFTypeRef);
    }

    /// One owned (+1) CFBundleRef; Drop releases it.
    pub struct Bundle(CFBundleRef);

    // CFRetain/CFRelease are thread-safe; the ref is only handed to the plug-in.
    unsafe impl Send for Bundle {}

    impl Bundle {
        pub fn raw(&self) -> *mut c_void {
            self.0
        }
    }

    impl Drop for Bundle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0 as CFTypeRef) };
                self.0 = std::ptr::null_mut();
            }
        }
    }

    pub struct CoreFoundation;

    impl super::BundleApi for CoreFoundation {
        type Bundle = Bundle;

        fn create(&self, dir: &Path) -> Option<Bundle> {
            use std::os::unix::ffi::OsStrExt;
            let bytes = dir.as_os_str().as_bytes();
            unsafe {
                let url = CFURLCreateFromFileSystemRepresentation(
                    std::ptr::null(),
                    bytes.as_ptr(),
                    bytes.len() as CFIndex,
                    1,
                );
                if url.is_null() {
                    return None;
                }
                let bundle = CFBundleCreate(std::ptr::null(), url);
                CFRelease(url);
                if bundle.is_null() { None } else { Some(Bundle(bundle)) }
            }
        }

        fn executable(&self, bundle: &Bundle) -> Option<PathBuf> {
            use std::os::unix::ffi::OsStrExt;
            unsafe {
                let url = CFBundleCopyExecutableURL(bundle.0);
                if url.is_null() {
                    return None;
                }
                let mut buf = vec![0u8; 4096];
                let ok = CFURLGetFileSystemRepresentation(url, 1, buf.as_mut_ptr(), buf.len() as CFIndex);
                CFRelease(url);
                if ok == 0 {
                    return None;
                }
                let n = buf.iter().position(|&b| b == 0)?;
                Some(PathBuf::from(std::ffi::OsStr::from_bytes(&buf[..n])))
            }
        }
    }
}

// A processor may implement process() without implementing the optional
// start/stop notification (e.g. the SDK SyncDelay sample).
unsafe fn start_processing(proc: *mut c_void) -> bool {
    matches!((vtable::<IAudioProcessorVtable>(proc).set_processing)(proc, 1),
        K_RESULT_OK | K_NOT_IMPLEMENTED)
}

#[inline]
fn llround(x: f64) -> i64 {
    x.round() as i64
}

fn fixed_bytes(buf: &[u8]) -> &[u8] {
    let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    &buf[..len]
}

fn copy_fixed(dst: &mut [u8], src: &[u8]) {
    let bytes = fixed_bytes(src);
    let n = bytes.len().min(dst.len().saturating_sub(1));
    dst[..n].copy_from_slice(&bytes[..n]);
    if !dst.is_empty() {
        dst[n..].fill(0);
    }
}

fn cid_to_hex(cid: &[u8; 16]) -> String {
    let mut s = String::with_capacity(32);
    for b in cid {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

fn hex_to_cid(s: &str) -> Option<[u8; 16]> {
    let bytes = s.as_bytes();
    if bytes.len() != 32 {
        return None;
    }
    let mut cid = [0u8; 16];
    for i in 0..16 {
        let hi = match bytes[2 * i] {
            b'0'..=b'9' => bytes[2 * i] - b'0',
            b'a'..=b'f' => bytes[2 * i] - b'a' + 10,
            b'A'..=b'F' => bytes[2 * i] - b'A' + 10,
            _ => return None,
        };
        let lo = match bytes[2 * i + 1] {
            b'0'..=b'9' => bytes[2 * i + 1] - b'0',
            b'a'..=b'f' => bytes[2 * i + 1] - b'a' + 10,
            b'A'..=b'F' => bytes[2 * i + 1] - b'A' + 10,
            _ => return None,
        };
        cid[i] = (hi << 4) | lo;
    }
    Some(cid)
}

fn utf16_to_utf8(s: &[u16]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < s.len().min(128) {
        let mut c = s[i] as u32;
        if c == 0 {
            break;
        }
        if (0xD800..0xDC00).contains(&c)
            && i + 1 < s.len().min(128)
            && (0xDC00..0xE000).contains(&(s[i + 1] as u32))
        {
            c = 0x10000 + ((c - 0xD800) << 10) + (s[i + 1] as u32 - 0xDC00);
            i += 1;
        } else if (0xD800..0xE000).contains(&c) {
            c = b'?' as u32;
        }
        let mut tmp = [0u8; 4];
        let k: usize;
        if c < 0x80 {
            tmp[0] = c as u8;
            k = 1;
        } else if c < 0x800 {
            tmp[0] = (0xC0 | (c >> 6)) as u8;
            tmp[1] = (0x80 | (c & 0x3F)) as u8;
            k = 2;
        } else if c < 0x10000 {
            tmp[0] = (0xE0 | (c >> 12)) as u8;
            tmp[1] = (0x80 | ((c >> 6) & 0x3F)) as u8;
            tmp[2] = (0x80 | (c & 0x3F)) as u8;
            k = 3;
        } else {
            tmp[0] = (0xF0 | (c >> 18)) as u8;
            tmp[1] = (0x80 | ((c >> 12) & 0x3F)) as u8;
            tmp[2] = (0x80 | ((c >> 6) & 0x3F)) as u8;
            tmp[3] = (0x80 | (c & 0x3F)) as u8;
            k = 4;
        }
        if out.len() + k + 1 > 512 {
            break;
        }
        out.extend_from_slice(&tmp[..k]);
        i += 1;
    }
    out
}

fn print_json_str16(out: &mut Vec<u8>, s: &[u16]) {
    push_json_str(out, &utf16_to_utf8(s));
}

// ---- host COM objects -----------------------------------------------------

#[repr(C)]
struct HostApp {
    vtbl: *const IHostApplicationVtable,
}
unsafe impl Sync for HostApp {}

#[repr(C)]
struct Handler {
    vtbl: *const IComponentHandlerVtable,
}
unsafe impl Sync for Handler {}

unsafe extern "system" fn app_query_interface(
    this: *mut c_void,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() {
        return K_NO_INTERFACE;
    }
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IHOSTAPPLICATION) {
        *obj = this;
        K_RESULT_OK
    } else {
        *obj = std::ptr::null_mut();
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn app_add_ref(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn app_release(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn app_get_name(_this: *mut c_void, name: *mut u16) -> Tresult {
    if name.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let n = "Soundloop VST3 Host";
    let mut idx = 0usize;
    for u in n.encode_utf16() {
        if idx < 128 {
            *name.add(idx) = u;
            idx += 1;
        }
    }
    if idx < 128 {
        *name.add(idx) = 0;
    }
    K_RESULT_OK
}
unsafe extern "system" fn app_create_instance(
    _this: *mut c_void,
    _cid: *mut c_char,
    _iid: *mut c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if !obj.is_null() {
        *obj = std::ptr::null_mut();
    }
    K_NOT_IMPLEMENTED
}

static HOST_APP_VTABLE: IHostApplicationVtable = IHostApplicationVtable {
    query_interface: app_query_interface,
    add_ref: app_add_ref,
    release: app_release,
    get_name: app_get_name,
    create_instance: app_create_instance,
};

unsafe extern "system" fn handler_query_interface(
    this: *mut c_void,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() {
        return K_NO_INTERFACE;
    }
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_ICOMPONENTHANDLER) {
        *obj = this;
        K_RESULT_OK
    } else {
        *obj = std::ptr::null_mut();
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn handler_add_ref(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn handler_release(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn handler_begin_edit(_this: *mut c_void, _id: ParamId) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn handler_perform_edit(
    _this: *mut c_void,
    _id: ParamId,
    _value: ParamValue,
) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn handler_end_edit(_this: *mut c_void, _id: ParamId) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn handler_restart_component(_this: *mut c_void, _flags: i32) -> Tresult {
    K_RESULT_OK
}

static HANDLER_VTABLE: IComponentHandlerVtable = IComponentHandlerVtable {
    query_interface: handler_query_interface,
    add_ref: handler_add_ref,
    release: handler_release,
    begin_edit: handler_begin_edit,
    perform_edit: handler_perform_edit,
    end_edit: handler_end_edit,
    restart_component: handler_restart_component,
};

#[repr(C)]
struct MemStream {
    vtbl: *const IBStreamVtable,
    buf: Vec<u8>,
    len: usize,
    pos: usize,
    err: bool,
}

impl MemStream {
    fn new_empty() -> Self {
        Self { vtbl: &MEMSTREAM_VTABLE, buf: Vec::new(), len: 0, pos: 0, err: false }
    }
    fn new_with(buf: Vec<u8>) -> Self {
        let len = buf.len();
        Self { vtbl: &MEMSTREAM_VTABLE, buf, len, pos: 0, err: false }
    }
    fn as_ptr(&mut self) -> *mut c_void {
        self as *mut MemStream as *mut c_void
    }
}

unsafe extern "system" fn stream_query_interface(
    this: *mut c_void,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() {
        return K_NO_INTERFACE;
    }
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IBSTREAM) {
        *obj = this;
        K_RESULT_OK
    } else {
        *obj = std::ptr::null_mut();
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn stream_add_ref(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn stream_release(_this: *mut c_void) -> u32 { 1 }

unsafe extern "system" fn stream_read(
    this: *mut c_void,
    b: *mut c_void,
    n: i32,
    got: *mut i32,
) -> Tresult {
    if this.is_null() || n < 0 {
        return if n < 0 { K_INVALID_ARGUMENT } else { K_NO_INTERFACE };
    }
    let m = &mut *(this as *mut MemStream);
    let avail = m.len.saturating_sub(m.pos);
    let k = (n as usize).min(avail);
    if k > 0 {
        if b.is_null() {
            return K_INVALID_ARGUMENT;
        }
        std::ptr::copy_nonoverlapping(m.buf.as_ptr().add(m.pos), b as *mut u8, k);
        m.pos += k;
    }
    if !got.is_null() {
        *got = k as i32;
    }
    K_RESULT_OK
}

unsafe extern "system" fn stream_write(
    this: *mut c_void,
    b: *mut c_void,
    n: i32,
    put: *mut i32,
) -> Tresult {
    if this.is_null() {
        return K_NO_INTERFACE;
    }
    let m = &mut *(this as *mut MemStream);
    if n < 0 || m.len.saturating_add(n as usize) > MAX_STATE {
        m.err = true;
        return K_OUT_OF_MEMORY;
    }
    let end = match m.pos.checked_add(n as usize) {
        Some(v) if v <= MAX_STATE => v,
        _ => {
            m.err = true;
            return K_OUT_OF_MEMORY;
        }
    };
    if end > MAX_STATE {
        m.err = true;
        return K_OUT_OF_MEMORY;
    }
    if end > m.buf.len() {
        m.buf.resize(end, 0);
    }
    if m.pos > m.len {
        for x in &mut m.buf[m.len..m.pos] {
            *x = 0;
        }
    }
    if n > 0 {
        if b.is_null() {
            m.err = true;
            return K_INVALID_ARGUMENT;
        }
        let src = std::slice::from_raw_parts(b as *const u8, n as usize);
        m.buf[m.pos..m.pos + n as usize].copy_from_slice(src);
    }
    m.pos = end;
    if m.pos > m.len {
        m.len = m.pos;
    }
    if !put.is_null() {
        *put = n;
    }
    K_RESULT_OK
}

unsafe extern "system" fn stream_seek(
    this: *mut c_void,
    p: i64,
    mode: i32,
    res: *mut i64,
) -> Tresult {
    if this.is_null() {
        return K_NO_INTERFACE;
    }
    let m = &mut *(this as *mut MemStream);
    let base: i64 = match mode {
        K_IB_SEEK_SET => 0,
        K_IB_SEEK_CUR => m.pos as i64,
        K_IB_SEEK_END => m.len as i64,
        _ => -1,
    };
    let target = match base.checked_add(p) {
        Some(v) if base >= 0 && v >= 0 && v <= MAX_STATE as i64 => v,
        _ => return K_INVALID_ARGUMENT,
    };
    m.pos = target as usize;
    if !res.is_null() {
        *res = target;
    }
    K_RESULT_OK
}

unsafe extern "system" fn stream_tell(this: *mut c_void, p: *mut i64) -> Tresult {
    if this.is_null() {
        return K_NO_INTERFACE;
    }
    let m = &*(this as *mut MemStream);
    if !p.is_null() {
        *p = m.pos as i64;
    }
    K_RESULT_OK
}

static MEMSTREAM_VTABLE: IBStreamVtable = IBStreamVtable {
    query_interface: stream_query_interface,
    add_ref: stream_add_ref,
    release: stream_release,
    read: stream_read,
    write: stream_write,
    seek: stream_seek,
    tell: stream_tell,
};

// ---- per-block process inputs ---------------------------------------------

#[derive(Clone, Copy)]
struct QEv {
    ev: Event,
    seq: i32,
}

#[derive(Clone, Copy)]
struct PPoint {
    id: ParamId,
    off: i32,
    v: f64,
    seq: usize,
}

#[repr(C)]
struct PQueue {
    vtbl: *const IParamValueQueueVtable,
    id: ParamId,
    pts: *const PPoint,
    n: i32,
}

impl PQueue {
    fn empty() -> Self {
        Self { vtbl: &PQUEUE_VTABLE, id: 0, pts: std::ptr::null(), n: 0 }
    }
}

unsafe extern "system" fn queue_query_interface(
    this: *mut c_void,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() {
        return K_NO_INTERFACE;
    }
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IPARAMVALUEQUEUE) {
        *obj = this;
        K_RESULT_OK
    } else {
        *obj = std::ptr::null_mut();
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn queue_add_ref(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn queue_release(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn queue_get_parameter_id(this: *mut c_void) -> ParamId {
    let q = &*(this as *const PQueue);
    q.id
}
unsafe extern "system" fn queue_get_point_count(this: *mut c_void) -> i32 {
    let q = &*(this as *const PQueue);
    q.n
}
unsafe extern "system" fn queue_get_point(
    this: *mut c_void,
    i: i32,
    off: *mut i32,
    v: *mut ParamValue,
) -> Tresult {
    let q = &*(this as *const PQueue);
    if i < 0 || i >= q.n || q.pts.is_null() {
        return K_RESULT_FALSE;
    }
    let pt = &*q.pts.add(i as usize);
    if !off.is_null() {
        *off = pt.off;
    }
    if !v.is_null() {
        *v = pt.v;
    }
    K_RESULT_OK
}
unsafe extern "system" fn queue_add_point(
    _this: *mut c_void,
    _off: i32,
    _v: ParamValue,
    idx: *mut i32,
) -> Tresult {
    if !idx.is_null() {
        *idx = 0;
    }
    K_RESULT_OK
}

static PQUEUE_VTABLE: IParamValueQueueVtable = IParamValueQueueVtable {
    query_interface: queue_query_interface,
    add_ref: queue_add_ref,
    release: queue_release,
    get_parameter_id: queue_get_parameter_id,
    get_point_count: queue_get_point_count,
    get_point: queue_get_point,
    add_point: queue_add_point,
};

#[repr(C)]
struct PChanges {
    vtbl: *const IParameterChangesVtable,
    queues: Vec<PQueue>,
    nq: i32,
    is_out: bool,
    sink: PQueue,
}

impl PChanges {
    fn new(is_out: bool) -> Self {
        Self {
            vtbl: &PCHANGES_VTABLE,
            queues: Vec::new(),
            nq: 0,
            is_out,
            sink: PQueue::empty(),
        }
    }
}

unsafe extern "system" fn changes_query_interface(
    this: *mut c_void,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() {
        return K_NO_INTERFACE;
    }
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IPARAMETERCHANGES) {
        *obj = this;
        K_RESULT_OK
    } else {
        *obj = std::ptr::null_mut();
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn changes_add_ref(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn changes_release(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn changes_get_parameter_count(this: *mut c_void) -> i32 {
    let c = &*(this as *const PChanges);
    if c.is_out { 0 } else { c.nq }
}
unsafe extern "system" fn changes_get_parameter_data(this: *mut c_void, i: i32) -> *mut c_void {
    let c = &mut *(this as *mut PChanges);
    if i >= 0 && i < c.nq && !c.is_out {
        &mut c.queues[i as usize] as *mut PQueue as *mut c_void
    } else {
        std::ptr::null_mut()
    }
}
unsafe extern "system" fn changes_add_parameter_data(
    this: *mut c_void,
    id: *const ParamId,
    idx: *mut i32,
) -> *mut c_void {
    let c = &mut *(this as *mut PChanges);
    if !id.is_null() {
        c.sink.id = *id;
    }
    c.sink.vtbl = &PQUEUE_VTABLE;
    c.sink.pts = std::ptr::null();
    c.sink.n = 0;
    if !idx.is_null() {
        *idx = 0;
    }
    &mut c.sink as *mut PQueue as *mut c_void
}

static PCHANGES_VTABLE: IParameterChangesVtable = IParameterChangesVtable {
    query_interface: changes_query_interface,
    add_ref: changes_add_ref,
    release: changes_release,
    get_parameter_count: changes_get_parameter_count,
    get_parameter_data: changes_get_parameter_data,
    add_parameter_data: changes_add_parameter_data,
};

#[repr(C)]
struct EvList {
    vtbl: *const IEventListVtable,
    evs: *const QEv,
    count: i32,
}

impl EvList {
    fn new(evs: *const QEv, count: i32) -> Self {
        Self { vtbl: &EVLIST_VTABLE, evs, count }
    }
}

unsafe extern "system" fn events_query_interface(
    this: *mut c_void,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() {
        return K_NO_INTERFACE;
    }
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IEVENTLIST) {
        *obj = this;
        K_RESULT_OK
    } else {
        *obj = std::ptr::null_mut();
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn events_add_ref(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn events_release(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn events_get_event_count(this: *mut c_void) -> i32 {
    let e = &*(this as *const EvList);
    e.count
}
unsafe extern "system" fn events_get_event(this: *mut c_void, i: i32, e: *mut Event) -> Tresult {
    let el = &*(this as *const EvList);
    if i < 0 || i >= el.count || el.evs.is_null() || e.is_null() {
        return K_INVALID_ARGUMENT;
    }
    *e = (*el.evs.add(i as usize)).ev;
    K_RESULT_OK
}
unsafe extern "system" fn events_add_event(_this: *mut c_void, _e: *mut Event) -> Tresult {
    K_RESULT_OK
}

static EVLIST_VTABLE: IEventListVtable = IEventListVtable {
    query_interface: events_query_interface,
    add_ref: events_add_ref,
    release: events_release,
    get_event_count: events_get_event_count,
    get_event: events_get_event,
    add_event: events_add_event,
};

// ---- host state -----------------------------------------------------------

#[derive(Clone, Copy)]
struct ClassDesc {
    cid: [u8; 16],
    // Up to three UTF-8 bytes per UTF-16 code unit, plus NUL.
    name: [u8; 193],
    vendor: [u8; 193],
    version: [u8; 193],
    sub: [u8; 128],
}

impl ClassDesc {
    fn empty() -> Self {
        Self { cid: [0; 16], name: [0; 193], vendor: [0; 193], version: [0; 193], sub: [0; 128] }
    }
}

#[derive(Clone, Copy)]
struct PendingOff {
    time: i64,
    key: i16,
    note_id: i32,
}

struct HostState {
    lib: Option<Library>,
    exit_dll: Option<unsafe extern "system" fn() -> u8>,
    /// macOS: the host's own retained CFBundleRef, held until after bundleExit.
    #[cfg(any(target_os = "macos", soundloop_macos_check))]
    mac_bundle: Option<cf::Bundle>,
    #[cfg(any(target_os = "macos", soundloop_macos_check))]
    bundle_exit: Option<BundleExitFn>,
    module_inited: bool,
    factory: *mut c_void,
    comp: *mut c_void,
    proc: *mut c_void,
    ctrl: *mut c_void,
    midi: *mut c_void,
    comp_init: bool,
    ctrl_init: bool,
    ctrl_separate: bool,
    active: bool,
    processing: bool,
    sample_rate: f64,
    max_frames: u32,
    in_channels: u32,
    out_channels: u32,
    in_main: i32,
    out_main: i32,
    n_in_buses: i32,
    n_out_buses: i32,
    ev_in: i32,
    ev_out: i32,
    cls: ClassDesc,
    in_l: Vec<f32>,
    in_r: Vec<f32>,
    out_l: Vec<f32>,
    out_r: Vec<f32>,
    /// Aux buffers: sidechain in (bus 1) and aux outs 1..MAX_BUSES. Index = bus-order position.
    sc_l: Vec<f32>,
    sc_r: Vec<f32>,
    aux_out: Vec<Vec<f32>>, // [bus-order-1] left buffers for aux outs
    aux_out_r: Vec<Vec<f32>>,
    in_sc: bool,
    n_out_want: i32,
    off_count: usize,
    bus_ch_in: Vec<i32>,
    bus_ch_out: Vec<i32>,
    shm: Option<ShmMap>,
    offs: Vec<PendingOff>,
    clock: i64,
    last_latency: u32,
    next_note_id: i32,
    last_note_id: [i32; 128],
    tr_bpm: f64,
    tr_beats: f64,
    tr_seconds: f64,
    tr_bar_start: f64,
    tr_num: i32,
    tr_den: i32,
    tr_playing: bool,
    app: Box<HostApp>,
    handler: Box<Handler>,
    state_dir: Option<PathBuf>,
}

impl HostState {
    fn new() -> Self {
        let state_dir = std::env::var_os("SOUNDLOOP_STATE_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        HostState {
            lib: None,
            exit_dll: None,
            #[cfg(any(target_os = "macos", soundloop_macos_check))]
            mac_bundle: None,
            #[cfg(any(target_os = "macos", soundloop_macos_check))]
            bundle_exit: None,
            module_inited: false,
            factory: std::ptr::null_mut(),
            comp: std::ptr::null_mut(),
            proc: std::ptr::null_mut(),
            ctrl: std::ptr::null_mut(),
            midi: std::ptr::null_mut(),
            comp_init: false,
            ctrl_init: false,
            ctrl_separate: false,
            active: false,
            processing: false,
            sample_rate: 0.0,
            max_frames: 0,
            in_channels: 0,
            out_channels: 0,
            in_main: -1,
            out_main: -1,
            n_in_buses: 0,
            n_out_buses: 0,
            ev_in: 0,
            ev_out: 0,
            cls: ClassDesc::empty(),
            in_l: Vec::new(),
            in_r: Vec::new(),
            out_l: Vec::new(),
            out_r: Vec::new(),
            sc_l: Vec::new(),
            sc_r: Vec::new(),
            aux_out: Vec::new(),
            aux_out_r: Vec::new(),
            in_sc: false,
            n_out_want: 1,
            off_count: 0,
            bus_ch_in: Vec::new(),
            bus_ch_out: Vec::new(),
            shm: None,
            offs: Vec::new(),
            clock: 0,
            last_latency: 0,
            next_note_id: 0,
            last_note_id: [-1; 128],
            tr_bpm: 0.0,
            tr_beats: 0.0,
            tr_seconds: 0.0,
            tr_bar_start: 0.0,
            tr_num: 0,
            tr_den: 0,
            tr_playing: false,
            app: Box::new(HostApp { vtbl: &HOST_APP_VTABLE }),
            handler: Box::new(Handler { vtbl: &HANDLER_VTABLE }),
            state_dir,
        }
    }

    fn close_binary(&mut self) {
        unsafe {
            if !self.proc.is_null() && self.processing {
                let _ = (vtable::<IAudioProcessorVtable>(self.proc).set_processing)(self.proc, 0);
                self.processing = false;
            }
            if !self.comp.is_null() && self.active {
                let _ = (vtable::<IComponentVtable>(self.comp).set_active)(self.comp, 0);
                self.active = false;
            }
            if !self.midi.is_null() {
                let _ = (vtable::<IMidiMappingVtable>(self.midi).release)(self.midi);
                self.midi = std::ptr::null_mut();
            }
            if !self.ctrl.is_null() {
                if self.ctrl_init && self.ctrl_separate {
                    let _ = (vtable::<IEditControllerVtable>(self.ctrl).terminate)(self.ctrl);
                }
                let _ = (vtable::<IEditControllerVtable>(self.ctrl).release)(self.ctrl);
                self.ctrl = std::ptr::null_mut();
            }
            if !self.proc.is_null() {
                let _ = (vtable::<IAudioProcessorVtable>(self.proc).release)(self.proc);
                self.proc = std::ptr::null_mut();
            }
            if !self.comp.is_null() {
                if self.comp_init {
                    let _ = (vtable::<IComponentVtable>(self.comp).terminate)(self.comp);
                }
                let _ = (vtable::<IComponentVtable>(self.comp).release)(self.comp);
                self.comp = std::ptr::null_mut();
            }
        }
        self.comp_init = false;
        self.ctrl_init = false;
        self.ctrl_separate = false;
        if !self.factory.is_null() {
            unsafe {
                let _ = (vtable::<IPluginFactoryVtable>(self.factory).release)(self.factory);
            }
            self.factory = std::ptr::null_mut();
        }
        #[cfg(any(target_os = "macos", soundloop_macos_check))]
        {
            // bundleExit only after a successful bundleEntry; then release the
            // host's bundle ref, then dlclose (the factory was released above).
            let exit = if self.module_inited { self.bundle_exit.take() } else { None };
            mac_teardown(exit, self.mac_bundle.take(), self.lib.take());
            self.bundle_exit = None;
            self.module_inited = false;
        }
        if let Some(lib) = self.lib.take() {
            if self.module_inited {
                #[cfg(windows)]
                {
                    if let Some(f) = self.exit_dll {
                        unsafe { f(); }
                    }
                }
                #[cfg(all(not(windows), not(any(target_os = "macos", soundloop_macos_check))))]
                {
                    if let Some(sym) = lib.symbol("ModuleExit") {
                        let f: unsafe extern "system" fn() -> u8 =
                            unsafe { std::mem::transmute(sym) };
                        unsafe { f(); }
                    }
                }
            }
            self.module_inited = false;
            drop(lib);
        }
        self.exit_dll = None;
        self.in_l = Vec::new();
        self.in_r = Vec::new();
        self.out_l = Vec::new();
        self.out_r = Vec::new();
        self.sc_l = Vec::new();
        self.sc_r = Vec::new();
        self.aux_out = Vec::new();
        self.aux_out_r = Vec::new();
        self.in_sc = false;
        self.n_out_want = 1;
        self.off_count = 0;
        self.bus_ch_in.clear();
        self.bus_ch_out.clear();
        self.offs.clear();
        self.clock = 0;
        self.last_latency = 0;
        self.max_frames = 0;
    }

    fn open_binary(&mut self, path: &str) -> Result<(), String> {
        if self.lib.is_some() {
            return Ok(());
        }
        if path.is_empty() {
            return Err("missing path".to_string());
        }
        let mut full = path.to_string();
        let is_dir = std::fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false);
        if is_dir {
            #[cfg(windows)]
            {
                while full.ends_with('\\') || full.ends_with('/') {
                    full.pop();
                }
                let base = full.rsplit(['\\', '/']).next().unwrap_or(&full).to_string();
                let stem = bundle_stem(&base);
                if stem.len() >= 260 {
                    return Err("LoadLibrary failed: bundle name too long".to_string());
                }
                if full.len() + stem.len() + 64 > path.len() + 512 {
                    return Err("LoadLibrary failed: bundle path too long".to_string());
                }
                full = format!("{}\\Contents\\x86_64-win\\{}.vst3", full, stem);
            }
            #[cfg(all(not(windows), not(any(target_os = "macos", soundloop_macos_check))))]
            {
                while full.len() > 1 && full.ends_with('/') {
                    full.pop();
                }
                let base = full.rsplit('/').next().unwrap_or(&full).to_string();
                let stem = bundle_stem(&base);
                {
                    #[cfg(target_arch = "aarch64")]
                    {
                        full = format!("{}/Contents/aarch64-linux/{}.so", full, stem);
                    }
                    #[cfg(not(target_arch = "aarch64"))]
                    {
                        full = format!("{}/Contents/x86_64-linux/{}.so", full, stem);
                    }
                }
            }
        }
        // macOS: create (and retain) the CFBundleRef first; the binary comes from
        // the bundle's executable, or must equal it when a binary path is given.
        #[cfg(any(target_os = "macos", soundloop_macos_check))]
        let (mac_bundle, load_path) = {
            while full.len() > 1 && full.ends_with('/') {
                full.pop();
            }
            mac_resolve_module(&cf::CoreFoundation, std::path::Path::new(&full), is_dir)?
        };
        #[cfg(not(any(target_os = "macos", soundloop_macos_check)))]
        let load_path = PathBuf::from(&full);
        let lib = Library::load(&load_path)?;
        let get_factory_sym = lib
            .symbol("GetPluginFactory")
            .ok_or_else(|| "missing GetPluginFactory symbol".to_string())?;
        let get_factory: unsafe extern "system" fn() -> *mut c_void =
            unsafe { std::mem::transmute(get_factory_sym) };
        #[cfg(windows)]
        {
            let init_sym = lib.symbol("InitDll");
            let exit_sym = lib.symbol("ExitDll");
            let init_dll: Option<unsafe extern "system" fn() -> u8> =
                init_sym.map(|p| unsafe { std::mem::transmute(p) });
            let exit_dll: Option<unsafe extern "system" fn() -> u8> =
                exit_sym.map(|p| unsafe { std::mem::transmute(p) });
            if let Some(init) = init_dll {
                if unsafe { init() } == 0 {
                    return Err("InitDll failed".to_string());
                }
            }
            self.lib = Some(lib);
            self.exit_dll = exit_dll;
            self.module_inited = true;
        }
        #[cfg(any(target_os = "macos", soundloop_macos_check))]
        {
            // Errors here drop `lib` (dlclose) and `mac_bundle` (CFRelease)
            // without bundleExit, as bundleEntry did not succeed.
            let exit = unsafe { mac_bundle_entry(|n| lib.symbol(n), mac_bundle.raw())? };
            self.lib = Some(lib);
            self.mac_bundle = Some(mac_bundle);
            self.bundle_exit = Some(exit);
            self.module_inited = true;
        }
        #[cfg(all(not(windows), not(any(target_os = "macos", soundloop_macos_check))))]
        {
            let entry_sym = lib.symbol("ModuleEntry");
            if let Some(p) = entry_sym {
                let entry: unsafe extern "system" fn(*mut c_void) -> u8 =
                    unsafe { std::mem::transmute(p) };
                if unsafe { entry(lib.raw_handle()) } == 0 {
                    return Err("ModuleEntry failed".to_string());
                }
            }
            self.module_inited = entry_sym.is_some();
            self.lib = Some(lib);
        }
        let factory = unsafe { get_factory() };
        if factory.is_null() {
            self.close_binary();
            return Err("no plugin factory".to_string());
        }
        self.factory = factory;
        Ok(())
    }

    fn class_count(&self) -> i32 {
        if self.factory.is_null() {
            return 0;
        }
        unsafe { (vtable::<IPluginFactoryVtable>(self.factory).count_classes)(self.factory) }
    }

    fn get_class(&self, i: i32) -> Result<ClassDesc, ()> {
        if self.factory.is_null() {
            return Err(());
        }
        let mut d = ClassDesc::empty();
        let mut f2: *mut c_void = std::ptr::null_mut();
        let qr = unsafe {
            (vtable::<IPluginFactoryVtable>(self.factory).query_interface)(
                self.factory,
                iid_ptr(&IID_IPLUGINFACTORY2),
                &mut f2,
            )
        };
        let mut found = false;
        if qr == K_RESULT_OK && !f2.is_null() {
            let mut i2: PClassInfo2 = unsafe { std::mem::zeroed() };
            let r = unsafe {
                (vtable::<IPluginFactory2Vtable>(f2).get_class_info2)(f2, i, &mut i2)
            };
            unsafe {
                let _ = (vtable::<IPluginFactoryVtable>(f2).release)(f2);
            }
            if r == K_RESULT_OK {
                if fixed_bytes(&i2.category) != b"Audio Module Class" {
                    return Err(());
                }
                d.cid = i2.cid;
                copy_fixed(&mut d.name, &i2.name);
                copy_fixed(&mut d.vendor, &i2.vendor);
                copy_fixed(&mut d.version, &i2.version);
                copy_fixed(&mut d.sub, &i2.sub_categories);
                found = true;
            }
        }
        // Class availability is per index: one factory may register both
        // narrow and Unicode-only classes. Release each queried interface.
        if !found {
            let mut f3 = std::ptr::null_mut();
            let qr = unsafe {
                (vtable::<IPluginFactoryVtable>(self.factory).query_interface)(
                    self.factory, iid_ptr(&IID_IPLUGINFACTORY3), &mut f3,
                )
            };
            if qr == K_RESULT_OK && !f3.is_null() {
                let mut wide: PClassInfoW = unsafe { std::mem::zeroed() };
                let r = unsafe {
                    let table = vtable::<IPluginFactory3Vtable>(f3);
                    let result = (table.get_class_info_unicode)(f3, i, &mut wide);
                    (table.base.release)(f3);
                    result
                };
                if r == K_RESULT_OK {
                    if fixed_bytes(&wide.category) != b"Audio Module Class" {
                        return Err(());
                    }
                    d.cid = wide.cid;
                    copy_fixed(&mut d.name, &utf16_to_utf8(&wide.name));
                    copy_fixed(&mut d.vendor, &utf16_to_utf8(&wide.vendor));
                    copy_fixed(&mut d.version, &utf16_to_utf8(&wide.version));
                    copy_fixed(&mut d.sub, &wide.sub_categories);
                    found = true;
                }
            }
        }
        if !found {
            let mut i1: PClassInfo = unsafe { std::mem::zeroed() };
            let r = unsafe {
                (vtable::<IPluginFactoryVtable>(self.factory).get_class_info)(
                    self.factory,
                    i,
                    &mut i1,
                )
            };
            if r != K_RESULT_OK {
                return Err(());
            }
            if fixed_bytes(&i1.category) != b"Audio Module Class" {
                return Err(());
            }
            d.cid = i1.cid;
            copy_fixed(&mut d.name, &i1.name);
        }
        if d.vendor.first().copied().unwrap_or(0) == 0 {
            let mut fi: PFactoryInfo = unsafe { std::mem::zeroed() };
            let r = unsafe {
                (vtable::<IPluginFactoryVtable>(self.factory).get_factory_info)(
                    self.factory,
                    &mut fi,
                )
            };
            if r == K_RESULT_OK {
                copy_fixed(&mut d.vendor, &fi.vendor);
            }
        }
        Ok(d)
    }

    fn print_desc(&self, out: &mut Vec<u8>, d: &ClassDesc) {
        out.push(b'{');
        push_key(out, "id");
        push_json_str(out, cid_to_hex(&d.cid).as_bytes());
        out.push(b',');
        push_key(out, "name");
        push_json_str(out, fixed_bytes(&d.name));
        out.push(b',');
        push_key(out, "vendor");
        push_json_str(out, fixed_bytes(&d.vendor));
        out.push(b',');
        push_key(out, "version");
        push_json_str(out, fixed_bytes(&d.version));
        out.push(b',');
        push_key(out, "description");
        push_json_str(out, b"");
        out.push(b',');
        push_key(out, "features");
        out.push(b'[');
        let sub = fixed_bytes(&d.sub);
        let mut first = true;
        for tok in sub.split(|&b| b == b'|') {
            if !tok.is_empty() && tok.len() < 64 {
                if !first {
                    out.push(b',');
                }
                first = false;
                push_json_str(out, tok);
            }
        }
        out.push(b']');
        out.push(b'}');
    }

    fn to_plain(&self, id: ParamId, norm: f64) -> f64 {
        if self.ctrl.is_null() {
            return norm;
        }
        unsafe {
            (vtable::<IEditControllerVtable>(self.ctrl).normalized_param_to_plain)(
                self.ctrl, id, norm,
            )
        }
    }

    fn to_norm(&self, id: ParamId, plain: f64) -> f64 {
        if self.ctrl.is_null() {
            return 0.0;
        }
        let mut n = unsafe {
            (vtable::<IEditControllerVtable>(self.ctrl).plain_param_to_normalized)(
                self.ctrl, id, plain,
            )
        };
        if !(n >= 0.0) {
            n = 0.0;
        }
        if n > 1.0 {
            n = 1.0;
        }
        n
    }

    fn print_params(&self, out: &mut Vec<u8>) {
        out.push(b'[');
        let n = if self.ctrl.is_null() {
            0
        } else {
            unsafe { (vtable::<IEditControllerVtable>(self.ctrl).get_parameter_count)(self.ctrl) }
        };
        let mut first = true;
        for i in 0..n.min(4096) {
            if self.ctrl.is_null() {
                break;
            }
            let mut info: ParameterInfo = unsafe { std::mem::zeroed() };
            let r = unsafe {
                (vtable::<IEditControllerVtable>(self.ctrl).get_parameter_info)(
                    self.ctrl, i, &mut info,
                )
            };
            if r != K_RESULT_OK {
                continue;
            }
            if !first {
                out.push(b',');
            }
            first = false;
            out.push(b'{');
            push_key(out, "id");
            push_json_str(out, info.id.to_string().as_bytes());
            out.push(b',');
            push_key(out, "name");
            print_json_str16(out, &info.title);
            out.push(b',');
            push_key(out, "module");
            push_json_str(out, b"");
            let current_norm = unsafe {
                (vtable::<IEditControllerVtable>(self.ctrl).get_param_normalized)(self.ctrl, info.id)
            };
            out.extend_from_slice(format!(
                ",\"min\":{},\"max\":{},\"default\":{},\"current\":{}",
                fmt_f64(self.to_plain(info.id, 0.0)),
                fmt_f64(self.to_plain(info.id, 1.0)),
                fmt_f64(self.to_plain(info.id, info.default_normalized_value)),
                fmt_f64(self.to_plain(info.id, current_norm)),
            ).as_bytes());
            out.extend_from_slice(format!(
                ",\"stepped\":{},\"automatable\":{},\"hidden\":{},\"readonly\":{}",
                info.step_count > 0,
                info.flags & K_CAN_AUTOMATE != 0,
                info.flags & K_IS_HIDDEN != 0,
                info.flags & K_IS_READ_ONLY != 0,
            ).as_bytes());
            out.push(b',');
            push_key(out, "choices");
            if info.step_count > 0 && info.step_count <= 16 {
                out.push(b'[');
                for s in 0..=info.step_count {
                    if s > 0 {
                        out.push(b',');
                    }
                    let mut txt = [0u16; 128];
                    let val = s as f64 / info.step_count as f64;
                    let rr = unsafe {
                        (vtable::<IEditControllerVtable>(self.ctrl).get_param_string_by_value)(
                            self.ctrl,
                            info.id,
                            val,
                            txt.as_mut_ptr(),
                        )
                    };
                    if rr == K_RESULT_OK {
                        print_json_str16(out, &txt);
                    } else {
                        out.extend_from_slice(s.to_string().as_bytes());
                    }
                }
                out.push(b']');
            } else {
                out.extend_from_slice(b"null");
            }
            out.push(b'}');
        }
        out.push(b']');
    }

    fn print_bus_list(&self, out: &mut Vec<u8>, dir: i32, main_idx: i32) {
        out.push(b'[');
        if main_idx >= 0 && !self.comp.is_null() {
            let mut bi: BusInfo = unsafe { std::mem::zeroed() };
            let r = unsafe {
                (vtable::<IComponentVtable>(self.comp).get_bus_info)(
                    self.comp, K_AUDIO, dir, main_idx, &mut bi,
                )
            };
            if r == K_RESULT_OK {
                out.push(b'{');
                push_key(out, "id");
                out.extend_from_slice(main_idx.to_string().as_bytes());
                out.push(b',');
                push_key(out, "name");
                print_json_str16(out, &bi.name);
                out.extend_from_slice(format!(",\"channels\":{}", bi.channel_count).as_bytes());
                out.push(b',');
                push_key(out, "type");
                push_json_str(
                    out,
                    if bi.channel_count == 1 {
                        b"mono"
                    } else if bi.channel_count == 2 {
                        b"stereo"
                    } else {
                        b""
                    },
                );
                out.push(b'}');
            }
        }
        out.push(b']');
    }

    /// All audio buses in `dir` (main + aux/sidechain), CLAP-parity shape:
    /// `{"count":N,"names":[...],"hasSidechain":bool}` for inputs.
    fn print_buses(&self, out: &mut Vec<u8>, dir: i32) {
        let n_all = if dir == K_INPUT { self.n_in_buses } else { self.n_out_buses };
        out.extend_from_slice(b"{\"count\":");
        out.extend_from_slice(n_all.to_string().as_bytes());
        out.extend_from_slice(b",\"names\":[");
        for i in 0..n_all.min(32) {
            if i > 0 {
                out.push(b',');
            }
            let mut bi: BusInfo = unsafe { std::mem::zeroed() };
            let r = if self.comp.is_null() {
                K_INVALID_ARGUMENT
            } else {
                unsafe {
                    (vtable::<IComponentVtable>(self.comp).get_bus_info)(
                        self.comp, K_AUDIO, dir, i, &mut bi,
                    )
                }
            };
            if r == K_RESULT_OK {
                print_json_str16(out, &bi.name);
            } else {
                push_json_str(out, b"");
            }
        }
        out.push(b']');
        if dir == K_INPUT {
            let mut has_sc = false;
            for i in 0..n_all {
                let mut bi: BusInfo = unsafe { std::mem::zeroed() };
                let r = if self.comp.is_null() {
                    K_INVALID_ARGUMENT
                } else {
                    unsafe {
                        (vtable::<IComponentVtable>(self.comp).get_bus_info)(
                            self.comp, K_AUDIO, K_INPUT, i, &mut bi,
                        )
                    }
                };
                if r == K_RESULT_OK && bi.bus_type == K_AUX {
                    has_sc = true;
                    break;
                }
            }
            out.extend_from_slice(if has_sc || n_all >= 2 {
                b",\"hasSidechain\":true"
            } else {
                b",\"hasSidechain\":false"
            });
        }
        out.push(b'}');
    }

    fn print_ports(&self, out: &mut Vec<u8>) {
        out.push(b'{');
        push_key(out, "audioInputs");
        self.print_bus_list(out, K_INPUT, self.in_main);
        out.push(b',');
        push_key(out, "audioOutputs");
        self.print_bus_list(out, K_OUTPUT, self.out_main);
        out.push(b',');
        push_key(out, "audioInBuses");
        self.print_buses(out, K_INPUT);
        out.push(b',');
        push_key(out, "audioOutBuses");
        self.print_buses(out, K_OUTPUT);
        out.push(b',');
        push_key(out, "noteInputs");
        out.extend_from_slice(self.ev_in.to_string().as_bytes());
        out.push(b',');
        push_key(out, "noteOutputs");
        out.extend_from_slice(self.ev_out.to_string().as_bytes());
        out.push(b'}');
    }

    fn print_extensions(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(format!(
            "{{\"params\":{},\"state\":true,\"latency\":true,\"audioPorts\":true,\"notePorts\":{},\"tail\":true,\"gui\":false,\"presetLoad\":false}}",
            !self.ctrl.is_null(),
            self.ev_in != 0 || self.ev_out != 0,
        ).as_bytes());
    }

    fn check_layout(&self) -> Result<(), String> {
        let mut mains = [0i32; 2];
        for dir in 0..2 {
            let n = if dir == K_INPUT { self.n_in_buses } else { self.n_out_buses };
            for i in 0..n {
                let mut bi: BusInfo = unsafe { std::mem::zeroed() };
                let r = unsafe {
                    (vtable::<IComponentVtable>(self.comp).get_bus_info)(
                        self.comp, K_AUDIO, dir, i, &mut bi,
                    )
                };
                if r != K_RESULT_OK {
                    return Err("unsupported audio port layout: failed to read port info".to_string());
                }
                if bi.bus_type != K_MAIN {
                    // Minor #8: an aux bus with >2 channels (e.g. surround) is
                    // simply never activated/wired — it must not reject the
                    // whole plugin. Main buses stay mono/stereo-only below.
                    continue;
                }
                mains[dir as usize] += 1;
                if bi.channel_count < 1 || bi.channel_count > 2 {
                    return Err(format!(
                        "unsupported audio port layout: {} port has {} channels (only mono/stereo supported)",
                        if dir == K_INPUT { "input" } else { "output" },
                        bi.channel_count
                    ));
                }
            }
        }
        if mains[0] > 1 {
            return Err(format!(
                "unsupported audio port layout: {} input ports (at most 1 supported)", mains[0]
            ));
        }
        if mains[1] > 1 {
            return Err(format!(
                "unsupported audio port layout: {} output ports (at most 1 supported)", mains[1]
            ));
        }
        if mains[1] < 1 {
            return Err("unsupported audio port layout: no audio output port".to_string());
        }
        Ok(())
    }

    fn main_bus(&self, dir: i32, n: i32) -> i32 {
        for i in 0..n {
            let mut bi: BusInfo = unsafe { std::mem::zeroed() };
            let r = unsafe {
                (vtable::<IComponentVtable>(self.comp).get_bus_info)(
                    self.comp, K_AUDIO, dir, i, &mut bi,
                )
            };
            if r == K_RESULT_OK && bi.bus_type == K_MAIN {
                return i;
            }
        }
        -1
    }

    fn ensure_buffers(&mut self, max_frames: u32) -> bool {
        let mut max_frames = max_frames;
        if max_frames as usize > MAX_FRAMES_CAP {
            max_frames = MAX_FRAMES_CAP as u32;
        }
        if max_frames < 1 {
            max_frames = 1;
        }
        if !self.in_l.is_empty() && self.max_frames >= max_frames {
            return true;
        }
        let n = max_frames as usize;
        self.in_l = vec![0.0; n];
        self.in_r = vec![0.0; n];
        self.out_l = vec![0.0; n];
        self.out_r = vec![0.0; n];
        self.sc_l = vec![0.0; n];
        self.sc_r = vec![0.0; n];
        while self.aux_out.len() < MAX_BUSES {
            self.aux_out.push(vec![0.0; n]);
            self.aux_out_r.push(vec![0.0; n]);
        }
        for v in self.aux_out.iter_mut() {
            if v.len() < n { v.resize(n, 0.0); }
        }
        for v in self.aux_out_r.iter_mut() {
            if v.len() < n { v.resize(n, 0.0); }
        }
        self.max_frames = max_frames;
        true
    }

    fn bus_channels(&mut self) {
        self.bus_ch_in.clear();
        self.bus_ch_out.clear();
        for dir in [K_INPUT, K_OUTPUT] {
            let n = if dir == K_INPUT { self.n_in_buses } else { self.n_out_buses };
            let mut v: Vec<i32> = Vec::new();
            for i in 0..n {
                let mut bi: BusInfo = unsafe { std::mem::zeroed() };
                let r = if self.comp.is_null() {
                    K_INVALID_ARGUMENT
                } else {
                    unsafe {
                        (vtable::<IComponentVtable>(self.comp).get_bus_info)(
                            self.comp, K_AUDIO, dir, i, &mut bi,
                        )
                    }
                };
                v.push(if r == K_RESULT_OK && bi.channel_count >= 1 && bi.channel_count <= 2 {
                    bi.channel_count
                } else {
                    2
                });
            }
            if dir == K_INPUT {
                self.bus_ch_in = v;
            } else {
                self.bus_ch_out = v;
            }
        }
    }

    fn op_shm_attach(&mut self, req: &Json) {
        let Some(path) = jstr(req, "path") else {
            write_err("BAD_REQUEST", "missing shm path");
            return;
        };
        // B6: containment — plain basename inside stateDir only (see clap_host).
        let base = std::path::Path::new(path)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string());
        if base != path {
            write_err("BAD_REQUEST", "shm path outside state dir");
            return;
        }
        let Some(resolved) = state_path(self.state_dir.as_deref(), &base) else {
            write_err("BAD_REQUEST", "shm path outside state dir");
            return;
        };
        match ShmMap::open(&resolved.to_string_lossy()) {
            Ok(m) => {
                let bytes = m.bytes();
                self.shm = Some(m);
                write_json_line(
                    format!("{{\"ok\":true,\"shm\":true,\"bytes\":{},\"pairFrames\":{}}}", bytes, SHM_PAIR_FRAMES)
                        .as_bytes(),
                );
            }
            Err(e) => write_err("SHM_UNAVAILABLE", &e),
        }
    }

    fn op_list(&mut self, req: &Json) {
        let Some(path) = jstr(req, "path") else {
            write_err("BAD_REQUEST", "missing path");
            return;
        };
        if let Err(e) = self.open_binary(path) {
            write_err("LOAD_FAILED", &e);
            return;
        }
        let n = self.class_count();
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"plugins\":[");
        let mut first = true;
        for i in 0..n.min(256) {
            let Ok(d) = self.get_class(i) else { continue };
            if !first {
                out.push(b',');
            }
            first = false;
            self.print_desc(&mut out, &d);
        }
        out.extend_from_slice(b"]}");
        write_json_line(&out);
        self.close_binary();
    }

    fn op_init(&mut self, req: &Json) {
        let Some(path) = jstr(req, "path") else {
            write_err("BAD_REQUEST", "missing path");
            return;
        };
        let pid = jstr(req, "plugin").map(|s| s.to_string());
        self.close_binary();
        if let Err(e) = self.open_binary(path) {
            write_err("LOAD_FAILED", &e);
            return;
        }
        let mut want = [0u8; 16];
        let mut have_want = false;
        if let Some(id) = &pid {
            if !id.is_empty() {
                match hex_to_cid(id) {
                    Some(cid) => {
                        want = cid;
                        have_want = true;
                    }
                    None => {
                        self.close_binary();
                        write_err("NOT_FOUND", "plugin id not found in binary");
                        return;
                    }
                }
            }
        }
        let mut found = false;
        let n = self.class_count();
        for i in 0..n.min(256) {
            let Ok(d) = self.get_class(i) else { continue };
            if !have_want || d.cid == want {
                self.cls = d;
                found = true;
                break;
            }
        }
        if !found {
            self.close_binary();
            write_err("NOT_FOUND", "plugin id not found in binary");
            return;
        }
        let mut obj: *mut c_void = std::ptr::null_mut();
        let r = unsafe {
            (vtable::<IPluginFactoryVtable>(self.factory).create_instance)(
                self.factory,
                self.cls.cid.as_ptr() as *const c_char,
                iid_ptr(&IID_ICOMPONENT),
                &mut obj,
            )
        };
        if r != K_RESULT_OK || obj.is_null() {
            self.close_binary();
            write_err("LOAD_FAILED", "create_plugin failed");
            return;
        }
        self.comp = obj;
        let app_ptr = &mut *self.app as *mut HostApp as *mut c_void;
        let r = unsafe {
            (vtable::<IComponentVtable>(self.comp).initialize)(self.comp, app_ptr)
        };
        if r != K_RESULT_OK {
            self.close_binary();
            write_err("LOAD_FAILED", "plugin init failed");
            return;
        }
        self.comp_init = true;
        obj = std::ptr::null_mut();
        let r = unsafe {
            (vtable::<IComponentVtable>(self.comp).query_interface)(
                self.comp, iid_ptr(&IID_IAUDIOPROCESSOR), &mut obj,
            )
        };
        if r != K_RESULT_OK || obj.is_null() {
            self.close_binary();
            write_err("LOAD_FAILED", "component has no IAudioProcessor");
            return;
        }
        self.proc = obj;
        obj = std::ptr::null_mut();
        let r = unsafe {
            (vtable::<IComponentVtable>(self.comp).query_interface)(
                self.comp, iid_ptr(&IID_IEDITCONTROLLER), &mut obj,
            )
        };
        if r == K_RESULT_OK && !obj.is_null() {
            self.ctrl = obj;
        } else {
            let mut ccid = [0u8; 16];
            let r = unsafe {
                (vtable::<IComponentVtable>(self.comp).get_controller_class_id)(
                    self.comp, ccid.as_mut_ptr() as *mut c_char,
                )
            };
            if r == K_RESULT_OK {
                obj = std::ptr::null_mut();
                let r = unsafe {
                    (vtable::<IPluginFactoryVtable>(self.factory).create_instance)(
                        self.factory,
                        ccid.as_ptr() as *const c_char,
                        iid_ptr(&IID_IEDITCONTROLLER),
                        &mut obj,
                    )
                };
                if r == K_RESULT_OK && !obj.is_null() {
                    self.ctrl = obj;
                    self.ctrl_separate = true;
                    let app_ptr = &mut *self.app as *mut HostApp as *mut c_void;
                    let r = unsafe {
                        (vtable::<IEditControllerVtable>(self.ctrl).initialize)(self.ctrl, app_ptr)
                    };
                    if r != K_RESULT_OK {
                        unsafe {
                            let _ = (vtable::<IEditControllerVtable>(self.ctrl).release)(self.ctrl);
                        }
                        self.ctrl = std::ptr::null_mut();
                        self.ctrl_separate = false;
                    } else {
                        self.ctrl_init = true;
                    }
                }
            }
        }
        if !self.ctrl.is_null() {
            let hptr = &mut *self.handler as *mut Handler as *mut c_void;
            unsafe {
                let _ = (vtable::<IEditControllerVtable>(self.ctrl).set_component_handler)(
                    self.ctrl, hptr,
                );
            }
            let mut ms = MemStream::new_empty();
            let r = unsafe {
                (vtable::<IComponentVtable>(self.comp).get_state)(self.comp, ms.as_ptr())
            };
            if r == K_RESULT_OK {
                ms.pos = 0;
                unsafe {
                    let _ = (vtable::<IEditControllerVtable>(self.ctrl).set_component_state)(
                        self.ctrl, ms.as_ptr(),
                    );
                }
            }
            drop(ms);
            obj = std::ptr::null_mut();
            let r = unsafe {
                (vtable::<IEditControllerVtable>(self.ctrl).query_interface)(
                    self.ctrl, iid_ptr(&IID_IMIDIMAPPING), &mut obj,
                )
            };
            if r == K_RESULT_OK {
                self.midi = obj;
            }
        }
        unsafe {
            self.n_in_buses = (vtable::<IComponentVtable>(self.comp).get_bus_count)(
                self.comp, K_AUDIO, K_INPUT,
            );
            self.n_out_buses = (vtable::<IComponentVtable>(self.comp).get_bus_count)(
                self.comp, K_AUDIO, K_OUTPUT,
            );
            self.ev_in = (vtable::<IComponentVtable>(self.comp).get_bus_count)(
                self.comp, K_EVENT, K_INPUT,
            );
            self.ev_out = (vtable::<IComponentVtable>(self.comp).get_bus_count)(
                self.comp, K_EVENT, K_OUTPUT,
            );
        }
        if self.n_in_buses > MAX_BUSES as i32 { self.n_in_buses = MAX_BUSES as i32; }
        if self.n_out_buses > MAX_BUSES as i32 { self.n_out_buses = MAX_BUSES as i32; }
        self.in_main = self.main_bus(K_INPUT, self.n_in_buses);
        self.out_main = self.main_bus(K_OUTPUT, self.n_out_buses);
        self.bus_channels();
        self.in_channels = 0;
        self.out_channels = 0;
        for dir in 0..2 {
            let idx = if dir == K_INPUT { self.in_main } else { self.out_main };
            let mut bi: BusInfo = unsafe { std::mem::zeroed() };
            if idx >= 0 {
                let r = unsafe {
                    (vtable::<IComponentVtable>(self.comp).get_bus_info)(
                        self.comp, K_AUDIO, dir, idx, &mut bi,
                    )
                };
                if r == K_RESULT_OK && bi.channel_count >= 1 && bi.channel_count <= 2 {
                    if dir == K_INPUT {
                        self.in_channels = bi.channel_count as u32;
                    } else {
                        self.out_channels = bi.channel_count as u32;
                    }
                }
            }
        }
        self.clock = 0;
        self.offs.clear();
        self.next_note_id = 0;
        self.last_note_id = [-1; 128];
        self.tr_bpm = 120.0;
        self.tr_num = 4;
        self.tr_den = 4;
        self.tr_beats = 0.0;
        self.tr_seconds = 0.0;
        self.tr_bar_start = 0.0;
        self.tr_playing = false;
        let sub = fixed_bytes(&self.cls.sub);
        let is_instrument = sub.windows(b"Instrument".len()).any(|w| w == b"Instrument")
            || self.in_main < 0;
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"plugin\":");
        self.print_desc(&mut out, &self.cls);
        out.extend_from_slice(b",\"kind\":");
        push_json_str(&mut out, if is_instrument { b"instrument" } else { b"effect" });
        out.extend_from_slice(b",\"params\":");
        self.print_params(&mut out);
        out.extend_from_slice(b",\"ports\":");
        self.print_ports(&mut out);
        out.extend_from_slice(b",\"extensions\":");
        self.print_extensions(&mut out);
        out.extend_from_slice(format!(
            ",\"latency\":{},\"maxFrames\":{},\"minFrames\":1}}",
            self.last_latency, self.max_frames
        ).as_bytes());
        write_json_line(&out);
    }

    fn op_activate(&mut self, req: &Json) {
        if self.comp.is_null() || self.proc.is_null() {
            write_err("NOT_LOADED", "no plugin loaded");
            return;
        }
        if let Err(reason) = self.check_layout() {
            write_err("UNSUPPORTED", &reason);
            return;
        }
        let sr = jnum(req, "sampleRate", 48000.0);
        let mut max_frames = jnum(req, "maxFrames", 256.0) as u32;
        if !(sr > 0.0) || sr > 768000.0 {
            write_err("BAD_REQUEST", "invalid sample rate");
            return;
        }
        if max_frames < 1 { max_frames = 1; }
        if max_frames as usize > MAX_FRAMES_CAP { max_frames = MAX_FRAMES_CAP as u32; }
        unsafe {
            if self.processing {
                let _ = (vtable::<IAudioProcessorVtable>(self.proc).set_processing)(self.proc, 0);
                self.processing = false;
            }
            if self.active {
                let _ = (vtable::<IComponentVtable>(self.comp).set_active)(self.comp, 0);
                self.active = false;
            }
        }
        if !self.ensure_buffers(max_frames) {
            write_err("OOM", "buffer allocation failed");
            return;
        }
        self.sample_rate = sr;
        let mut ins = [0u64; MAX_BUSES];
        let mut outs = [0u64; MAX_BUSES];
        let n_in = self.n_in_buses.clamp(0, MAX_BUSES as i32) as usize;
        let n_out = self.n_out_buses.clamp(0, MAX_BUSES as i32) as usize;
        unsafe {
            for i in 0..n_in {
                ins[i] = 0;
                if i as i32 == self.in_main {
                    ins[i] = if self.in_channels == 1 { K_SPEAKER_MONO } else { K_SPEAKER_STEREO };
                } else {
                    let _ = (vtable::<IAudioProcessorVtable>(self.proc).get_bus_arrangement)(
                        self.proc, K_INPUT, i as i32, &mut ins[i],
                    );
                }
            }
            for i in 0..n_out {
                outs[i] = 0;
                if i as i32 == self.out_main {
                    outs[i] = if self.out_channels == 1 { K_SPEAKER_MONO } else { K_SPEAKER_STEREO };
                } else {
                    let _ = (vtable::<IAudioProcessorVtable>(self.proc).get_bus_arrangement)(
                        self.proc, K_OUTPUT, i as i32, &mut outs[i],
                    );
                }
            }
            let _ = (vtable::<IAudioProcessorVtable>(self.proc).set_bus_arrangements)(
                self.proc,
                if self.n_in_buses > 0 { ins.as_mut_ptr() } else { std::ptr::null_mut() },
                self.n_in_buses,
                outs.as_mut_ptr(),
                self.n_out_buses,
            );
            // B8: activate every bus we may wire ONCE, while inactive — main
            // in, at most one sidechain in, main out + up to
            // MAX_OUT_BUSES_VST3-1 aux outs. activate_bus during processing
            // (the old per-block path) violates the VST3 contract.
            let mut sc_done = false;
            for i in 0..self.n_in_buses {
                let on = i == self.in_main || (!sc_done && i != self.in_main && self.bus_ch_in.get(i as usize).copied().unwrap_or(2) <= 2);
                if on && i != self.in_main { sc_done = true; }
                let _ = (vtable::<IComponentVtable>(self.comp).activate_bus)(
                    self.comp, K_AUDIO, K_INPUT, i, if on { 1 } else { 0 },
                );
            }
            let mut aux_on = 0i32;
            for i in 0..self.n_out_buses {
                let on = i == self.out_main
                    || (aux_on < MAX_OUT_BUSES_VST3 - 1 && self.bus_ch_out.get(i as usize).copied().unwrap_or(2) <= 2);
                if on && i != self.out_main { aux_on += 1; }
                let _ = (vtable::<IComponentVtable>(self.comp).activate_bus)(
                    self.comp, K_AUDIO, K_OUTPUT, i, if on { 1 } else { 0 },
                );
            }
            for i in 0..self.ev_in {
                let _ = (vtable::<IComponentVtable>(self.comp).activate_bus)(
                    self.comp, K_EVENT, K_INPUT, i, 1,
                );
            }
            let mut setup = ProcessSetup {
                process_mode: K_OFFLINE,
                symbolic_sample_size: K_SAMPLE32,
                max_samples_per_block: max_frames as i32,
                sample_rate: sr,
            };
            if (vtable::<IAudioProcessorVtable>(self.proc).can_process_sample_size)(
                self.proc, K_SAMPLE32,
            ) != K_RESULT_OK {
                write_err("ACTIVATE_FAILED", "plugin activate failed");
                return;
            }
            if (vtable::<IAudioProcessorVtable>(self.proc).setup_processing)(
                self.proc, &mut setup,
            ) != K_RESULT_OK {
                write_err("ACTIVATE_FAILED", "plugin activate failed");
                return;
            }
            if (vtable::<IComponentVtable>(self.comp).set_active)(self.comp, 1) != K_RESULT_OK {
                write_err("ACTIVATE_FAILED", "plugin activate failed");
                return;
            }
            self.active = true;
            if !start_processing(self.proc) {
                let _ = (vtable::<IComponentVtable>(self.comp).set_active)(self.comp, 0);
                self.active = false;
                write_err("ACTIVATE_FAILED", "start_processing failed");
                return;
            }
            self.processing = true;
            self.last_latency =
                (vtable::<IAudioProcessorVtable>(self.proc).get_latency_samples)(self.proc);
        }
        write_json_line(format!(
            "{{\"ok\":true,\"latency\":{},\"maxFrames\":{}}}",
            self.last_latency, max_frames
        ).as_bytes());
    }

    fn op_deactivate(&mut self) {
        unsafe {
            if !self.comp.is_null() && self.active {
                if self.processing {
                    let _ = (vtable::<IAudioProcessorVtable>(self.proc).set_processing)(self.proc, 0);
                    self.processing = false;
                }
                let _ = (vtable::<IComponentVtable>(self.comp).set_active)(self.comp, 0);
                self.active = false;
            }
        }
        write_json_line(b"{\"ok\":true}");
    }

    fn op_reset(&mut self) {
        // A failed restart must not leave events queued for a later activation.
        self.offs.clear();
        self.last_note_id = [-1; 128];
        unsafe {
            if !self.comp.is_null() && self.active {
                if self.processing {
                    let _ = (vtable::<IAudioProcessorVtable>(self.proc).set_processing)(self.proc, 0);
                }
                let _ = (vtable::<IComponentVtable>(self.comp).set_active)(self.comp, 0);
                self.active = (vtable::<IComponentVtable>(self.comp).set_active)(self.comp, 1) == K_RESULT_OK;
                self.processing = self.active && start_processing(self.proc);
                if !self.processing {
                    if self.active {
                        let _ = (vtable::<IComponentVtable>(self.comp).set_active)(self.comp, 0);
                        self.active = false;
                    }
                    write_err("ACTIVATE_FAILED", "restart processing failed");
                    return;
                }
            }
        }
        write_json_line(b"{\"ok\":true}");
    }

    fn drain_reader(len: u32, reader: &mut Reader<impl BufRead>) {
        if len as usize <= MAX_FRAMES_CAP * 8 {
            let mut tmp = vec![0u8; len as usize];
            let _ = reader.read_exact(&mut tmp);
        }
    }

    fn op_params(&mut self) {
        if self.comp.is_null() {
            write_err("NOT_LOADED", "no plugin loaded");
            return;
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"params\":");
        self.print_params(&mut out);
        let latency = if !self.proc.is_null() && self.active {
            unsafe { (vtable::<IAudioProcessorVtable>(self.proc).get_latency_samples)(self.proc) }
        } else {
            self.last_latency
        };
        out.extend_from_slice(format!(",\"latency\":{},\"extensions\":", latency).as_bytes());
        self.print_extensions(&mut out);
        out.push(b'}');
        write_json_line(&out);
    }

    fn op_get_param(&mut self, req: &Json) {
        if self.ctrl.is_null() {
            write_err("UNSUPPORTED", "no params extension");
            return;
        }
        let pid = jnum(req, "id", -1.0);
        if pid < 0.0 {
            write_err("NOT_FOUND", "unknown param id");
            return;
        }
        let norm = unsafe {
            (vtable::<IEditControllerVtable>(self.ctrl).get_param_normalized)(
                self.ctrl, pid as u32,
            )
        };
        let val = self.to_plain(pid as u32, norm);
        write_json_line(format!("{{\"ok\":true,\"value\":{}}}", fmt_f64(val)).as_bytes());
    }

    fn op_set_param(&mut self, req: &Json) {
        if self.ctrl.is_null() {
            write_err("UNSUPPORTED", "no params extension");
            return;
        }
        let pid = jnum(req, "id", -1.0);
        let val = jnum(req, "value", 0.0);
        if pid < 0.0 {
            write_err("NOT_FOUND", "unknown param id or set failed");
            return;
        }
        let norm = self.to_norm(pid as u32, val);
        let r = unsafe {
            (vtable::<IEditControllerVtable>(self.ctrl).set_param_normalized)(
                self.ctrl, pid as u32, norm,
            )
        };
        if r != K_RESULT_OK {
            write_err("NOT_FOUND", "unknown param id or set failed");
            return;
        }
        let cur = unsafe {
            (vtable::<IEditControllerVtable>(self.ctrl).get_param_normalized)(self.ctrl, pid as u32)
        };
        let out = self.to_plain(pid as u32, cur);
        write_json_line(format!("{{\"ok\":true,\"value\":{}}}", fmt_f64(out)).as_bytes());
    }

    fn op_save_state(&mut self, req: &Json) {
        if self.comp.is_null() {
            write_err("UNSUPPORTED", "no state extension");
            return;
        }
        let file = jstr(req, "file").map(|s| s.to_string());
        let mut ms = MemStream::new_empty();
        let r = unsafe {
            (vtable::<IComponentVtable>(self.comp).get_state)(self.comp, ms.as_ptr())
        };
        if r != K_RESULT_OK || ms.err {
            write_err("STATE_FAILED", "plugin state save failed");
            return;
        }
        let bytes = ms.len;
        if bytes <= STATE_INLINE_MAX {
            let b64 = b64_encode(&ms.buf[..bytes]);
            let mut out = Vec::new();
            out.extend_from_slice(b"{\"ok\":true,\"state\":\"");
            out.extend_from_slice(b64.as_bytes());
            out.extend_from_slice(format!("\",\"bytes\":{}}}", bytes).as_bytes());
            write_json_line(&out);
            return;
        }
        let Some(name) = file else {
            write_err("STATE_TOO_LARGE", "state exceeds inline limit and no state file channel is available");
            return;
        };
        let Some(path) = state_path(self.state_dir.as_deref(), &name) else {
            write_err("STATE_TOO_LARGE", "state exceeds inline limit and no state file channel is available");
            return;
        };
        let Ok(mut f) = std::fs::File::create(&path) else {
            write_err("STATE_TOO_LARGE", "state exceeds inline limit and no state file channel is available");
            return;
        };
        use std::io::Write;
        let wrote = f.write_all(&ms.buf[..bytes]).is_ok();
        drop(f);
        if !wrote {
            write_err("STATE_FAILED", "state file write failed");
            return;
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"stateFile\":");
        push_json_str(&mut out, name.as_bytes());
        out.extend_from_slice(format!(",\"bytes\":{}}}", bytes).as_bytes());
        write_json_line(&out);
    }

    fn op_load_state(&mut self, req: &Json) {
        if self.comp.is_null() {
            write_err("UNSUPPORTED", "no state extension");
            return;
        }
        let b64 = jstr(req, "state");
        let file = jstr(req, "file");
        let raw: Vec<u8>;
        if let Some(name) = file {
            match read_state_file(self.state_dir.as_deref(), name) {
                Ok(v) => raw = v,
                Err(StateReadError::Unavailable) => { write_err("BAD_REQUEST", "state file unavailable"); return; }
                Err(StateReadError::Unreadable) => { write_err("STATE_FAILED", "state file unreadable"); return; }
                Err(StateReadError::TooLarge) => { write_err("STATE_TOO_LARGE", "state exceeds 64 MiB"); return; }
                Err(StateReadError::ShortRead) => { write_err("STATE_FAILED", "state file short read"); return; }
            }
        } else {
            let Some(b64) = b64 else {
                write_err("BAD_REQUEST", "missing state");
                return;
            };
            if b64.len() > MAX_STATE_B64 {
                write_err("BAD_REQUEST", "state too large for inline transfer");
                return;
            }
            match b64_decode(b64.as_bytes()) {
                Some(v) => raw = v,
                None => { write_err("BAD_REQUEST", "invalid base64"); return; }
            }
        }
        let mut ms = MemStream::new_with(raw);
        let r = unsafe {
            (vtable::<IComponentVtable>(self.comp).set_state)(self.comp, ms.as_ptr())
        };
        // Valid states may carry trailing padding the plugin did not consume
        // (alignment/future-version fields); accept them. Truncated reads
        // still fail: set_state returning false, or got < requested, is caught
        // by the plugin itself and surfaces as != K_RESULT_OK above.
        let mut ok = r == K_RESULT_OK && ms.pos <= ms.len;
        if ok && !self.ctrl.is_null() {
            ms.pos = 0;
            unsafe {
                let _ = (vtable::<IEditControllerVtable>(self.ctrl).set_component_state)(
                    self.ctrl, ms.as_ptr(),
                );
            }
        }
        if !ok {
            ok = false;
            write_err("STATE_FAILED", "plugin state load failed");
            return;
        }
        write_json_line(b"{\"ok\":true}");
    }

    fn op_process<R: BufRead>(&mut self, req: &Json, reader: &mut Reader<R>) -> bool {
        self.op_process_inner(req, Some(reader), false)
    }

    fn op_process_shm(&mut self, req: &Json) -> bool {
        // Minor #2: no dummy 64 KiB BufReader per SHM block.
        self.op_process_inner::<std::io::BufReader<std::io::Stdin>>(req, None, true)
    }

    fn op_process_inner<R: BufRead>(&mut self, req: &Json, mut reader: Option<&mut Reader<R>>, shm: bool) -> bool {
        if self.proc.is_null() || !self.active {
            if !shm {
                if let Some(r) = reader.as_deref_mut() {
                    if let Some(len) = r.read_u32() {
                        Self::drain_reader(len, r);
                    }
                }
            }
            write_err("NOT_ACTIVE", "plugin not active");
            return true;
        }
        let frames = jnum(req, "frames", 0.0) as u32;
        if frames < 1 || frames > self.max_frames || frames as usize > MAX_FRAMES_CAP {
            if !shm {
                if let Some(r) = reader.as_deref_mut() {
                    if let Some(len) = r.read_u32() {
                        Self::drain_reader(len, r);
                    }
                }
            }
            write_err("BAD_REQUEST", "invalid frame count");
            return true;
        }
        let sc = jnum(req, "sc", 0.0) != 0.0;
        let nout_d = jnum(req, "outBuses", 1.0);
        let n_in_have = self.n_in_buses;
        let n_out_have = self.n_out_buses;
        let n_out = nout_d as i32;
        let bus_ok = (!sc || n_in_have >= 2)
            && nout_d >= 1.0
            && nout_d <= n_out_have as f64
            && n_out >= 1
            && n_out <= MAX_OUT_BUSES_VST3;
        if !bus_ok {
            if !shm {
                if let Some(r) = reader.as_deref_mut() {
                    if let Some(len) = r.read_u32() {
                        Self::drain_reader(len, r);
                    }
                }
            }
            write_err("BAD_REQUEST", "invalid audio bus request");
            return true;
        }
        // B6: SHM mapping bounds — reject before any channel access.
        if shm && (frames as usize > SHM_PAIR_FRAMES || nout_d as usize > SHM_MAX_PAIRS) {
            write_err("BAD_REQUEST", "shm block exceeds mapping");
            return true;
        }
        self.in_sc = sc;
        self.n_out_want = n_out;
        self.off_count = if sc { 1 } else { 0 };
        // B8: buses were activated once in op_activate (before set_active).
        // NEVER activate_bus here: processing is live.
        let n = frames as usize;
        if shm {
            if self.shm.is_none() {
                write_err("SHM_UNAVAILABLE", "shm not attached");
                return true;
            }
            let map = self.shm.as_ref().unwrap();
            let mut ok = true;
            // B6: checked slices (None => BAD_REQUEST, never UB/null slices).
            match (map.channel(0, 0, n), map.channel(0, 1, n)) {
                (Some(l), Some(r)) => { self.in_l[..n].copy_from_slice(l); self.in_r[..n].copy_from_slice(r); }
                _ => ok = false,
            }
            if ok {
                if sc {
                    match (map.channel(1, 0, n), map.channel(1, 1, n)) {
                        (Some(l), Some(r)) => { self.sc_l[..n].copy_from_slice(l); self.sc_r[..n].copy_from_slice(r); }
                        _ => ok = false,
                    }
                } else {
                    self.sc_l[..n].fill(0.0);
                    self.sc_r[..n].fill(0.0);
                }
            }
            if !ok {
                write_err("BAD_REQUEST", "shm channel out of range");
                return true;
            }
        } else {
            let reader = reader.expect("pipe process requires a reader");
            let Some(len) = reader.read_u32() else { return false };
            let expected = frames.wrapping_mul(8).wrapping_mul(if sc { 2 } else { 1 });
            if len != expected {
                Self::drain_reader(len, reader);
                write_err("BAD_REQUEST", "bad audio frame length");
                return true;
            }
            if !read_f32_slice(&mut self.in_l[..n], reader) { return false; }
            if !read_f32_slice(&mut self.in_r[..n], reader) { return false; }
            if sc {
                if !read_f32_slice(&mut self.sc_l[..n], reader) { return false; }
                if !read_f32_slice(&mut self.sc_r[..n], reader) { return false; }
            } else {
                self.sc_l[..n].fill(0.0);
                self.sc_r[..n].fill(0.0);
            }
        }
        let params_req = req.get("params");
        let evs_req = req.get("events");
        let param_events_req = req.get("paramEvents");
        fn arr_len(v: Option<&Json>) -> usize {
            match v { Some(Json::Arr(a)) => a.len(), _ => 0 }
        }
        let incoming = arr_len(params_req) + arr_len(evs_req) + arr_len(param_events_req);
        if incoming > MAX_REQUEST_EVENTS {
            write_err("PLUGIN_EVENT_LIMIT", "too many input events in process request");
            return true;
        }
        let mut events: Vec<QEv> = Vec::new();
        let mut points: Vec<PPoint> = Vec::new();
        fn add_point(points: &mut Vec<PPoint>, id: ParamId, off: i32, v: f64) -> bool {
            if points.len() >= MAX_POINTS {
                return false;
            }
            let seq = points.len();
            points.push(PPoint { id, off, v, seq });
            true
        }
        fn new_event(events: &mut Vec<QEv>, off: i32, kind: u16) -> Option<usize> {
            if events.len() >= MAX_EVENTS {
                return None;
            }
            let seq = events.len() as i32;
            let mut ev: Event = unsafe { std::mem::zeroed() };
            ev.sample_offset = off;
            ev.event_type = kind;
            events.push(QEv { ev, seq });
            Some(events.len() - 1)
        }
        let block_start = self.clock;
        let block_end = block_start + frames as i64;
        if let Some(Json::Arr(items)) = params_req {
            if !self.ctrl.is_null() {
                for p in items {
                    if !matches!(p, Json::Obj(_)) { continue; }
                    let pid = jnum(p, "id", -1.0);
                    if pid >= 0.0 {
                        let val = self.to_norm(pid as u32, jnum(p, "value", 0.0));
                        add_point(&mut points, pid as u32, 0, val);
                    }
                }
            }
        }
        let old_offs = std::mem::take(&mut self.offs);
        let mut keep: Vec<PendingOff> = Vec::with_capacity(old_offs.len());
        for po in old_offs {
            if po.time < block_end {
                let t = (po.time - block_start).max(0) as i32;
                if let Some(idx) = new_event(&mut events, t, K_NOTE_OFF_EVENT) {
                    events[idx].ev.payload.note_off.pitch = po.key;
                    events[idx].ev.payload.note_off.note_id = po.note_id;
                }
            } else {
                keep.push(po);
            }
        }
        self.offs = keep;

        if let Some(Json::Arr(items)) = evs_req {
            for e in items {
                if !matches!(e, Json::Obj(_)) { continue; }
                let mut off = jnum(e, "offset", 0.0);
                if off < 0.0 { off = 0.0; }
                if off >= frames as f64 { off = frames as f64 - 1.0; }
                let ty = jstr(e, "type");
                let is_cc = ty == Some("cc") || e.get("cc").is_some();
                let is_bend = ty == Some("pitch_bend") || e.get("pitchBend").is_some();
                if is_cc || is_bend {
                    let mut ctrl_no: i16;
                    let mut norm: f64;
                    if is_cc {
                        let mut cc = jnum(e, "cc", 0.0);
                        let mut val = jnum(e, "value", 0.0);
                        if cc < 0.0 { cc = 0.0; }
                        if cc > 127.0 { cc = 127.0; }
                        if val < 0.0 { val = 0.0; }
                        if val > 127.0 { val = 127.0; }
                        ctrl_no = cc as i16;
                        norm = val / 127.0;
                    } else {
                        let mut semis = jnum(e, "pitchBend", 0.0);
                        if semis < -12.0 { semis = -12.0; }
                        if semis > 12.0 { semis = 12.0; }
                        ctrl_no = K_CTRL_PITCH_BEND;
                        norm = (semis + 12.0) / 24.0;
                    }
                    let mut pid: ParamId = 0;
                    let ok = if !self.midi.is_null() {
                        (unsafe {
                            (vtable::<IMidiMappingVtable>(self.midi).get_midi_controller_assignment)(
                                self.midi, 0, 0, ctrl_no, &mut pid,
                            )
                        }) == K_RESULT_OK
                    } else { false };
                    if ok {
                        add_point(&mut points, pid, off as i32, norm);
                    }
                    continue;
                }
                if let Some(xname) = jstr(e, "noteExpr") {
                    let mut xkey = jnum(e, "pitch", 60.0) as i32;
                    if xkey < 0 { xkey = 0; }
                    if xkey > 127 { xkey = 127; }
                    let mut xv = jnum(e, "value", 0.0);
                    let xid: u32;
                    let nv: f64;
                    let mut pressure = false;
                    if xname == "tuning" {
                        if xv < -120.0 { xv = -120.0; }
                        if xv > 120.0 { xv = 120.0; }
                        xid = K_TUNING_TYPE_ID;
                        nv = (xv + 120.0) / 240.0;
                    } else if xname == "pan" {
                        if xv < -1.0 { xv = -1.0; }
                        if xv > 1.0 { xv = 1.0; }
                        xid = K_PAN_TYPE_ID;
                        nv = (xv + 1.0) * 0.5;
                    } else if xname == "pressure" {
                        if xv < 0.0 { xv = 0.0; }
                        if xv > 1.0 { xv = 1.0; }
                        xid = 0;
                        pressure = true;
                        nv = xv;
                    } else if xname == "brightness" {
                        if xv < 0.0 { xv = 0.0; }
                        if xv > 1.0 { xv = 1.0; }
                        xid = K_BRIGHTNESS_TYPE_ID;
                        nv = xv;
                    } else if xname == "volume" {
                        if xv < 0.0 { xv = 0.0; }
                        if xv > 4.0 { xv = 4.0; }
                        xid = K_VOLUME_TYPE_ID;
                        nv = xv / 4.0;
                    } else {
                        write_err("BAD_REQUEST", "unknown note expression");
                        return true;
                    }
                    let note_id = self.last_note_id[xkey as usize];
                    if pressure {
                        if let Some(idx) = new_event(&mut events, off as i32, K_POLY_PRESSURE_EVENT) {
                            events[idx].ev.payload.poly_pressure.pitch = xkey as i16;
                            events[idx].ev.payload.poly_pressure.pressure = nv as f32;
                            events[idx].ev.payload.poly_pressure.note_id = note_id;
                        }
                    } else if let Some(idx) = new_event(&mut events, off as i32, K_NOTE_EXPRESSION_VALUE_EVENT) {
                        events[idx].ev.payload.note_expression_value.type_id = xid;
                        events[idx].ev.payload.note_expression_value.note_id = note_id;
                        events[idx].ev.payload.note_expression_value.value = nv;
                    }
                    continue;
                }
                let mut key = jnum(e, "pitch", 60.0) as i32;
                if key < 0 { key = 0; }
                if key > 127 { key = 127; }
                let mut vel = jnum(e, "velocity", 100.0) / 127.0;
                if vel < 0.0 { vel = 0.0; }
                if vel > 1.0 { vel = 1.0; }
                let is_off = ty == Some("note_off") || jnum(e, "kind", 0.0) == 1.0;
                let note_id = if is_off {
                    if self.last_note_id[key as usize] >= 0 {
                        self.last_note_id[key as usize]
                    } else {
                        let id = self.next_note_id;
                        self.next_note_id += 1;
                        id
                    }
                } else {
                    let id = self.next_note_id;
                    self.next_note_id += 1;
                    self.last_note_id[key as usize] = id;
                    id
                };
                let kind = if is_off { K_NOTE_OFF_EVENT } else { K_NOTE_ON_EVENT };
                let Some(idx) = new_event(&mut events, off as i32, kind) else { continue };
                if is_off {
                    events[idx].ev.payload.note_off.pitch = key as i16;
                    events[idx].ev.payload.note_off.velocity = vel as f32;
                    events[idx].ev.payload.note_off.note_id = note_id;
                    continue;
                }
                events[idx].ev.payload.note_on.pitch = key as i16;
                events[idx].ev.payload.note_on.velocity = vel as f32;
                events[idx].ev.payload.note_on.note_id = note_id;
                let dur = jnum(e, "durationFrames", -1.0);
                if dur >= 0.0 {
                    let max_dur = (if self.sample_rate > 0.0 { self.sample_rate } else { 48000.0 })
                        * MAX_NOTE_DURATION_SECONDS;
                    if !dur.is_finite() || dur > max_dur {
                        write_err("BAD_REQUEST", "note duration exceeds render limit");
                        return true;
                    }
                    let abs_time = llround(block_start as f64 + off + dur);
                    if abs_time < block_end {
                        let mut t = abs_time - block_start;
                        if t < 0 { t = 0; }
                        if t >= frames as i64 { t = frames as i64 - 1; }
                        if let Some(oidx) = new_event(&mut events, t as i32, K_NOTE_OFF_EVENT) {
                            events[oidx].ev.payload.note_off.pitch = key as i16;
                            events[oidx].ev.payload.note_off.note_id = note_id;
                        }
                    } else {
                        if self.offs.len() >= MAX_PENDING_OFFS {
                            write_err("PLUGIN_EVENT_LIMIT", "too many outstanding note-offs");
                            return true;
                        }
                        self.offs.push(PendingOff { time: abs_time, key: key as i16, note_id });
                    }
                }
            }
        }
        if let Some(Json::Arr(items)) = param_events_req {
            if !self.ctrl.is_null() {
                for p in items {
                    if !matches!(p, Json::Obj(_)) { continue; }
                    let pid = jnum(p, "id", -1.0);
                    let mut off = jnum(p, "offset", 0.0);
                    if pid < 0.0 { continue; }
                    if !(off >= 0.0) { off = 0.0; }
                    if off >= frames as f64 { off = frames as f64 - 1.0; }
                    let norm = self.to_norm(pid as u32, jnum(p, "value", 0.0));
                    if !add_point(&mut points, pid as u32, llround(off) as i32, norm) {
                        write_err("BAD_REQUEST", "too many events in block");
                        return true;
                    }
                }
            }
        }
        if events.len() > 1 {
            events.sort_by_key(|q| (q.ev.sample_offset, q.seq));
        }
        if points.len() > 1 {
            points.sort_by_key(|p| (p.id, p.off, p.seq));
        }

        let mut in_changes = Box::new(PChanges::new(false));
        let mut i = 0usize;
        while i < points.len() {
            let mut j = i + 1;
            while j < points.len() && points[j].id == points[i].id {
                j += 1;
            }
            if in_changes.queues.len() >= MAX_QUEUES {
                write_err("PLUGIN_EVENT_LIMIT", "too many parameters in block");
                return true;
            }
            in_changes.queues.push(PQueue {
                vtbl: &PQUEUE_VTABLE,
                id: points[i].id,
                pts: unsafe { points.as_ptr().add(i) },
                n: (j - i) as i32,
            });
            i = j;
        }
        in_changes.nq = in_changes.queues.len() as i32;
        let mut out_changes = Box::new(PChanges::new(true));
        let mut in_events = Box::new(EvList::new(events.as_ptr(), events.len() as i32));
        let mut out_events = Box::new(EvList::new(events.as_ptr(), 0));

        if let Some(tr_req) = req.get("transport") {
            if matches!(tr_req, Json::Obj(_)) {
                let bpm = jnum(tr_req, "bpm", 0.0);
                if bpm > 0.0 { self.tr_bpm = bpm; }
                self.tr_beats = jnum(tr_req, "songPosBeats", 0.0);
                self.tr_seconds = jnum(tr_req, "songPosSeconds", 0.0);
                self.tr_bar_start = jnum(tr_req, "barStartBeats", 0.0);
                let tn = jnum(tr_req, "tsigNum", 0.0);
                let td = jnum(tr_req, "tsigDenom", 0.0);
                if tn > 0.0 && td > 0.0 {
                    self.tr_num = tn as i32;
                    self.tr_den = td as i32;
                }
                self.tr_playing = jbool(tr_req, "playing", false);
            }
        }
        let mut ctx: ProcessContext = unsafe { std::mem::zeroed() };
        ctx.state = K_TEMPO_VALID | K_TIME_SIG_VALID | K_PROJECT_TIME_MUSIC_VALID
            | K_BAR_POSITION_VALID | K_CONT_TIME_VALID
            | if self.tr_playing { K_PLAYING } else { 0 };
        ctx.sample_rate = self.sample_rate;
        ctx.project_time_samples = llround(self.tr_seconds * self.sample_rate);
        ctx.continous_time_samples = block_start;
        ctx.project_time_music = self.tr_beats;
        ctx.bar_position_music = self.tr_bar_start;
        ctx.tempo = self.tr_bpm;
        ctx.time_sig_numerator = self.tr_num;
        ctx.time_sig_denominator = self.tr_den;

        let in_l_ptr = self.in_l.as_mut_ptr();
        let in_r_ptr = self.in_r.as_mut_ptr();
        let out_l_ptr = self.out_l.as_mut_ptr();
        let out_r_ptr = self.out_r.as_mut_ptr();
        self.out_l[..n].fill(0.0);
        self.out_r[..n].fill(0.0);
        for i in 0..self.aux_out.len() {
            self.aux_out[i][..n].fill(0.0);
            self.aux_out_r[i][..n].fill(0.0);
        }
        let mut in_ptrs = [in_l_ptr, in_r_ptr];
        let mut sc_ptrs = [self.sc_l.as_mut_ptr(), self.sc_r.as_mut_ptr()];
        let mut out_ptrs = [out_l_ptr, out_r_ptr];
        let mut ib: [AudioBusBuffers; MAX_BUSES] = unsafe { std::mem::zeroed() };
        let mut ob: [AudioBusBuffers; MAX_BUSES] = unsafe { std::mem::zeroed() };
        if self.in_main >= 0 && (self.in_main as usize) < MAX_BUSES {
            ib[self.in_main as usize].num_channels = self.in_channels as i32;
            ib[self.in_main as usize].ptrs.channel_buffers32 = in_ptrs.as_mut_ptr();
        }
        // B8: EVERY activated bus gets valid buffer pointers on every block.
        // The sidechain input (first non-main input bus, activated in
        // op_activate) always carries sc_ptrs — zeros when sc is unused.
        {
            let mut done = false;
            for i in 0..self.n_in_buses {
                if i == self.in_main || (i as usize) >= MAX_BUSES || done {
                    continue;
                }
                ib[i as usize].num_channels = self.bus_ch_in.get(i as usize).copied().unwrap_or(2);
                ib[i as usize].ptrs.channel_buffers32 = sc_ptrs.as_mut_ptr();
                done = true; // one sidechain bus, matching activation
            }
        }
        if self.out_main >= 0 && (self.out_main as usize) < MAX_BUSES {
            ob[self.out_main as usize].num_channels = self.out_channels as i32;
            ob[self.out_main as usize].ptrs.channel_buffers32 = out_ptrs.as_mut_ptr();
        }
        // Aux outputs: every activated aux out is wired. Requested ones
        // (first n_out_want-1 in bus order) feed the wire; the rest stay
        // silent (zero-filled above) but never NULL.
        let mut aux_ptrs: [[*mut f32; 2]; MAX_BUSES] = [[std::ptr::null_mut(); 2]; MAX_BUSES];
        {
            let mut aux_idx = 0usize;
            for i in 0..self.n_out_buses {
                if i == self.out_main {
                    continue;
                }
                let ch = self.bus_ch_out.get(i as usize).copied().unwrap_or(2);
                if ch > 2 {
                    continue; // never activated in op_activate
                }
                if (i as usize) < MAX_BUSES && aux_idx < MAX_BUSES {
                    let src_idx = aux_idx.min(self.aux_out.len().saturating_sub(1));
                    aux_ptrs[i as usize] = [self.aux_out[src_idx].as_mut_ptr(), self.aux_out_r[src_idx].as_mut_ptr()];
                    ob[i as usize].num_channels = ch;
                    ob[i as usize].ptrs.channel_buffers32 = aux_ptrs[i as usize].as_mut_ptr();
                    ob[i as usize].silence_flags = if (aux_idx as i32) + 1 >= self.n_out_want { u64::MAX } else { 0 };
                }
                aux_idx += 1;
            }
        }
        let mut pd: ProcessData = unsafe { std::mem::zeroed() };
        pd.process_mode = K_OFFLINE;
        pd.symbolic_sample_size = K_SAMPLE32;
        pd.num_samples = frames as i32;
        pd.num_inputs = self.n_in_buses;
        pd.num_outputs = self.n_out_buses;
        pd.inputs = if self.n_in_buses > 0 { ib.as_mut_ptr() } else { std::ptr::null_mut() };
        pd.outputs = ob.as_mut_ptr();
        pd.input_parameter_changes = &mut *in_changes as *mut PChanges as *mut c_void;
        pd.output_parameter_changes = &mut *out_changes as *mut PChanges as *mut c_void;
        pd.input_events = &mut *in_events as *mut EvList as *mut c_void;
        pd.output_events = &mut *out_events as *mut EvList as *mut c_void;
        pd.process_context = &mut ctx as *mut ProcessContext;
        let st = unsafe {
            (vtable::<IAudioProcessorVtable>(self.proc).process)(self.proc, &mut pd)
        };
        self.clock += frames as i64;
        if st != K_RESULT_OK {
            write_err("PROCESS_FAILED", "plugin process returned error");
            return true;
        }
        if !self.ctrl.is_null() {
            for k in 0..in_changes.nq as usize {
                let q = &in_changes.queues[k];
                if q.n > 0 && !q.pts.is_null() {
                    let pt = unsafe { &*q.pts.add((q.n - 1) as usize) };
                    unsafe {
                        let _ = (vtable::<IEditControllerVtable>(self.ctrl).set_param_normalized)(
                            self.ctrl, q.id, pt.v,
                        );
                    }
                }
            }
        }
        if self.out_channels == 1 {
            self.out_r[..n].copy_from_slice(&self.out_l[..n]);
        }
        let nout = self.n_out_want;
        // Wire bus order: bus 0 = main out, buses 1.. = aux outs in bus order.
        // Written straight from the aux buffers (minor #2: no per-block clones).
        let mut wire_aux: Vec<usize> = Vec::new(); // aux_out buffer indices on the wire
        {
            let mut aux_idx = 0usize;
            for i in 0..self.n_out_buses {
                if i == self.out_main {
                    continue;
                }
                if (aux_idx as i32) + 1 >= nout {
                    break;
                }
                if aux_idx < self.aux_out.len() {
                    let ch = self.bus_ch_out.get(i as usize).copied().unwrap_or(2);
                    if ch == 1 {
                        self.aux_out_r[aux_idx][..n].copy_from_slice(&self.aux_out[aux_idx][..n]);
                    }
                    wire_aux.push(aux_idx);
                }
                aux_idx += 1;
            }
        }
        if shm {
            let map = self.shm.as_mut().unwrap();
            let mut ok = self.out_l[..n].copy_to_shm(map, 0, 0);
            ok = self.out_r[..n].copy_to_shm(map, 0, 1) && ok;
            for (wire, &ai) in wire_aux.iter().enumerate() {
                ok = self.aux_out[ai][..n].copy_to_shm(map, wire + 1, 0) && ok;
                ok = self.aux_out_r[ai][..n].copy_to_shm(map, wire + 1, 1) && ok;
                if !ok { break; }
            }
            if !ok {
                write_err("BAD_REQUEST", "shm channel out of range");
                return true;
            }
            write_json_line(b"{\"ok\":true}");
            return true;
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true}\n");
        let olen = frames.wrapping_mul(8).wrapping_mul(nout as u32);
        out.extend_from_slice(&olen.to_le_bytes());
        write_f32_slice(&mut out, &self.out_l[..n]);
        write_f32_slice(&mut out, &self.out_r[..n]);
        for &ai in &wire_aux {
            write_f32_slice(&mut out, &self.aux_out[ai][..n]);
            write_f32_slice(&mut out, &self.aux_out_r[ai][..n]);
        }
        write_bytes(&out);
        true
    }
}

#[test]
fn sdk_parameter_changes_query_interface() {
    // Steinberg ivstparameterchanges.h, independent of the shared fixture
    // declarations and uid() implementation. Windows uses COM byte order.
    #[cfg(windows)]
    let iid = [0x63, 0x96, 0x77, 0xa4, 0xb6, 0x0b, 0x56, 0x4a, 0xb4, 0x43, 0x84, 0xa8, 0x46, 0x6f, 0xeb, 0x9d];
    #[cfg(not(windows))]
    let iid = [0xa4, 0x77, 0x96, 0x63, 0x0b, 0xb6, 0x4a, 0x56, 0xb4, 0x43, 0x84, 0xa8, 0x46, 0x6f, 0xeb, 0x9d];
    for is_out in [false, true] {
        let mut changes = PChanges::new(is_out);
        let this = std::ptr::addr_of_mut!(changes).cast::<c_void>();
        let mut obj = std::ptr::null_mut();
        unsafe {
            assert_eq!(((*changes.vtbl).query_interface)(this, iid_ptr(&iid), &mut obj), K_RESULT_OK);
            assert_eq!(obj, this);
            ((*changes.vtbl).release)(obj);
        }
    }
}

#[test]
fn bundle_extension_is_safe_for_non_ascii_paths() {
    assert_eq!(bundle_stem("音楽"), "音楽");
    assert_eq!(bundle_stem("音楽.VsT3"), "音楽");
    assert_eq!(bundle_stem("a.b.vst3"), "a.b");
}

// ---- macOS module entry: portable logic, exercised on every host ----------

#[cfg(test)]
mod mac_entry_tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::Path;

    thread_local! {
        static LOG: RefCell<Vec<String>> = RefCell::new(Vec::new());
        static ENTRY_RESULT: RefCell<u8> = RefCell::new(1);
    }
    fn log(s: impl Into<String>) {
        LOG.with(|l| l.borrow_mut().push(s.into()));
    }
    fn take_log() -> Vec<String> {
        LOG.with(|l| std::mem::take(&mut *l.borrow_mut()))
    }

    unsafe extern "C" fn fake_entry(bundle: *mut c_void) -> u8 {
        log(format!("bundleEntry:{:#x}", bundle as usize));
        ENTRY_RESULT.with(|r| *r.borrow())
    }
    unsafe extern "C" fn fake_exit() -> u8 {
        log("bundleExit");
        1
    }

    struct FakeBundle(&'static str);
    impl Drop for FakeBundle {
        fn drop(&mut self) {
            log(format!("release:{}", self.0));
        }
    }
    struct FakeLib;
    impl Drop for FakeLib {
        fn drop(&mut self) {
            log("dlclose");
        }
    }

    struct FakeCf {
        exe: Option<PathBuf>,
        create_ok: bool,
    }
    impl BundleApi for FakeCf {
        type Bundle = FakeBundle;
        fn create(&self, dir: &Path) -> Option<FakeBundle> {
            log(format!("create:{}", dir.file_name().unwrap().to_string_lossy()));
            if self.create_ok { Some(FakeBundle("bundle")) } else { None }
        }
        fn executable(&self, _: &FakeBundle) -> Option<PathBuf> {
            self.exe.clone()
        }
    }

    fn temp_bundle(tag: &str) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("sl-vst3-mac-{}-{}", std::process::id(), tag));
        let _ = std::fs::remove_dir_all(&root);
        let bundle = root.join("Gain.vst3");
        let macos = bundle.join("Contents").join("MacOS");
        std::fs::create_dir_all(&macos).unwrap();
        let exe = macos.join("Gain");
        std::fs::write(&exe, b"x").unwrap();
        (bundle, exe)
    }

    fn sym(entry: bool, exit: bool) -> impl Fn(&str) -> Option<*const c_void> {
        move |name: &str| match name {
            "bundleEntry" if entry => Some(fake_entry as *const c_void),
            "bundleExit" if exit => Some(fake_exit as *const c_void),
            _ => None,
        }
    }

    #[test]
    fn bundle_dir_is_derived_only_from_contents_macos_layout() {
        let d = |p: &str| mac_bundle_dir_for_binary(Path::new(p));
        assert_eq!(d("/L/VST3/Gain.vst3/Contents/MacOS/Gain"), Some(PathBuf::from("/L/VST3/Gain.vst3")));
        assert_eq!(d("rel/Gain.vst3/Contents/MacOS/Gain"), Some(PathBuf::from("rel/Gain.vst3")));
        assert_eq!(d("/L/Gain.vst3/Contents/x86_64-linux/Gain.so"), None);
        assert_eq!(d("/L/Gain.vst3/MacOS/Gain"), None);
        assert_eq!(d("/L/Gain.vst3/contents/MacOS/Gain"), None);
        assert_eq!(d("Contents/MacOS/Gain"), None);
        assert_eq!(d("/Gain"), None);
        assert_eq!(d(""), None);
    }

    #[test]
    fn resolve_from_bundle_dir_uses_bundle_executable() {
        let (bundle, exe) = temp_bundle("dir");
        let cf = FakeCf { exe: Some(exe.clone()), create_ok: true };
        let (b, binary) = mac_resolve_module(&cf, &bundle, true).unwrap();
        assert_eq!(binary, exe);
        assert_eq!(take_log(), vec!["create:Gain.vst3"]);
        drop(b);
        assert_eq!(take_log(), vec!["release:bundle"]);
        let _ = std::fs::remove_dir_all(bundle.parent().unwrap());
    }

    #[test]
    fn resolve_from_module_binary_requires_matching_bundle_executable() {
        let (bundle, exe) = temp_bundle("bin");
        // Same file through a non-canonical spelling still matches.
        let alias = bundle.join("Contents").join("MacOS").join("..").join("MacOS").join("Gain");
        let cf = FakeCf { exe: Some(alias), create_ok: true };
        let (b, binary) = mac_resolve_module(&cf, &exe, false).unwrap();
        assert_eq!(binary, exe, "the digest-verified path is what gets loaded");
        drop(b);
        take_log();

        let other = bundle.join("Contents").join("MacOS").join("Other");
        std::fs::write(&other, b"y").unwrap();
        let cf = FakeCf { exe: Some(other), create_ok: true };
        let err = mac_resolve_module(&cf, &exe, false).err().unwrap();
        assert!(err.contains("does not match module binary"), "{err}");
        assert_eq!(take_log(), vec!["create:Gain.vst3", "release:bundle"], "bundle ref released on error");

        let cf = FakeCf { exe: Some(bundle.join("Contents/MacOS/Missing")), create_ok: true };
        assert!(mac_resolve_module(&cf, &exe, false).is_err());
        take_log();
        let _ = std::fs::remove_dir_all(bundle.parent().unwrap());
    }

    #[test]
    fn resolve_error_paths_release_or_never_create() {
        let (bundle, exe) = temp_bundle("err");
        let cf = FakeCf { exe: Some(exe.clone()), create_ok: true };
        let err = mac_resolve_module(&cf, &bundle.join("Gain.dylib"), false).err().unwrap();
        assert!(err.contains("Contents/MacOS"), "{err}");
        assert!(take_log().is_empty(), "no bundle created outside the bundle layout");

        let cf = FakeCf { exe: Some(exe.clone()), create_ok: false };
        assert!(mac_resolve_module(&cf, &exe, false).err().unwrap().contains("CFBundleCreate failed"));
        assert_eq!(take_log(), vec!["create:Gain.vst3"]);

        let cf = FakeCf { exe: None, create_ok: true };
        assert!(mac_resolve_module(&cf, &bundle, true).err().unwrap().contains("no executable"));
        assert_eq!(take_log(), vec!["create:Gain.vst3", "release:bundle"]);
        let _ = std::fs::remove_dir_all(bundle.parent().unwrap());
    }

    #[test]
    fn bundle_entry_passes_bundle_ref_and_returns_exit() {
        let bundle_ref = 0x1234usize as *mut c_void;
        for result in [1u8, 2, 0xff] {
            ENTRY_RESULT.with(|r| *r.borrow_mut() = result);
            let exit = unsafe { mac_bundle_entry(sym(true, true), bundle_ref) }.unwrap();
            assert_eq!(take_log(), vec!["bundleEntry:0x1234"], "nonzero C bool {result} is success");
            assert_eq!(unsafe { exit() }, 1);
            assert_eq!(take_log(), vec!["bundleExit"]);
        }
    }

    #[test]
    fn bundle_entry_failures_never_call_exit() {
        let bundle_ref = 0x1234usize as *mut c_void;
        ENTRY_RESULT.with(|r| *r.borrow_mut() = 0);
        let err = unsafe { mac_bundle_entry(sym(true, true), bundle_ref) }.err().unwrap();
        assert_eq!(err, "bundleEntry failed");
        assert_eq!(take_log(), vec!["bundleEntry:0x1234"]);

        ENTRY_RESULT.with(|r| *r.borrow_mut() = 1);
        // Both exports are checked before bundleEntry runs (SDK module_mac.mm).
        let err = unsafe { mac_bundle_entry(sym(true, false), bundle_ref) }.err().unwrap();
        assert!(err.contains("missing bundleExit"), "{err}");
        let err = unsafe { mac_bundle_entry(sym(false, true), bundle_ref) }.err().unwrap();
        assert!(err.contains("missing bundleEntry"), "{err}");
        let err = unsafe { mac_bundle_entry(sym(true, true), std::ptr::null_mut()) }.err().unwrap();
        assert!(err.contains("invalid CFBundleRef"), "{err}");
        assert!(take_log().is_empty(), "neither bundleEntry nor bundleExit ran");
    }

    #[test]
    fn teardown_exits_before_releasing_bundle_and_unloading() {
        mac_teardown(Some(fake_exit as BundleExitFn), Some(FakeBundle("bundle")), Some(FakeLib));
        assert_eq!(take_log(), vec!["bundleExit", "release:bundle", "dlclose"]);
        // Not entered (or already torn down): no bundleExit, still release + unload.
        mac_teardown::<FakeBundle, Option<FakeLib>>(None, Some(FakeBundle("bundle")), Some(FakeLib));
        assert_eq!(take_log(), vec!["release:bundle", "dlclose"]);
        mac_teardown::<FakeBundle, Option<FakeLib>>(None, None, None);
        assert!(take_log().is_empty());
    }
}

fn main() {
    init_runtime();
    let mut host = HostState::new();
    let mut reader = stdin_reader();
    loop {
        let line = match reader.read_line() {
            Line::Eof => break,
            Line::TooLong => {
                write_err("BAD_REQUEST", "line too long");
                continue;
            }
            Line::Line(_) => reader.bytes().to_vec(),
        };
        if line.is_empty() {
            continue;
        }
        let req = match parse_json_line(&line) {
            Some(v @ Json::Obj(_)) => v,
            _ => {
                write_err("BAD_REQUEST", "invalid JSON");
                continue;
            }
        };
        let Some(op) = jstr(&req, "op") else {
            write_err("BAD_REQUEST", "missing op");
            continue;
        };
        match op {
            "process" => {
                if !host.op_process(&req, &mut reader) {
                    break;
                }
            }
            "process_shm" => {
                if !host.op_process_shm(&req) {
                    break;
                }
            }
            "shm_attach" => host.op_shm_attach(&req),
            "list" => host.op_list(&req),
            "init" => host.op_init(&req),
            "activate" => host.op_activate(&req),
            "deactivate" => host.op_deactivate(),
            "reset" => host.op_reset(),
            "params" => host.op_params(),
            "get_param" => host.op_get_param(&req),
            "set_param" => host.op_set_param(&req),
            "save_state" => host.op_save_state(&req),
            "load_state" => host.op_load_state(&req),
            "list_presets" => write_json_line(b"{\"ok\":true,\"supported\":false,\"presets\":[]}"),
            "load_preset" => write_err("UNSUPPORTED", "no preset-load extension"),
            "ping" => write_json_line(b"{\"ok\":true,\"pong\":true}"),
            "quit" => {
                host.close_binary();
                write_json_line(b"{\"ok\":true}");
                break;
            }
            _ => write_err("UNKNOWN_OP", "unknown op"),
        }
    }
    host.close_binary();
}
