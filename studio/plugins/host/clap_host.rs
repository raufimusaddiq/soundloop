// clap_host.rs — Cargo-free out-of-process CLAP 1.2.6 host worker.
// Speaks the Soundloop protocol: newline-delimited JSON control lines plus
// length-prefixed binary float32 audio frames on stdin/stdout.
#![allow(non_snake_case)]

#[path = "host_common.rs"]
mod host_common;
#[path = "clap_abi.rs"]
mod clap_abi;

use clap_abi::*;
use host_common::*;
use std::ffi::{c_char, c_void, CStr, CString};
use std::io::BufRead;
use std::path::PathBuf;

const MAX_IN_BUSES: usize = 2;
const MAX_OUT_BUSES: usize = 8;

#[derive(Clone, Copy)]
struct PendingOff {
    time: i64,
    key: i16,
    velocity: f64,
    note_id: i32,
}

#[inline]
fn llround(x: f64) -> i64 {
    x.round() as i64
}

fn json_cstring(s: &str) -> CString {
    let bytes: Vec<u8> = s.as_bytes().iter().copied().take_while(|&b| b != 0).collect();
    CString::new(bytes).unwrap()
}

fn fixed_c_bytes(buf: &[c_char]) -> &[u8] {
    let bytes = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, buf.len()) };
    let len = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    &bytes[..len]
}

fn cstr_vec_opt(ptr: *const c_char) -> Option<Vec<u8>> {
    if ptr.is_null() {
        None
    } else {
        Some(unsafe { CStr::from_ptr(ptr).to_bytes().to_vec() })
    }
}

// ---- input/output event lists ---------------------------------------------

#[repr(C)]
struct EvList {
    iface: ClapInputEvents,
    evs: *const ClapEvent,
    count: u32,
}

unsafe extern "C" fn evlist_size(l: *const ClapInputEvents) -> u32 {
    let e = unsafe { &*(l as *const EvList) };
    e.count
}

unsafe extern "C" fn evlist_get(l: *const ClapInputEvents, i: u32) -> *const ClapEventHeader {
    let e = unsafe { &*(l as *const EvList) };
    if i >= e.count {
        return std::ptr::null();
    }
    unsafe { e.evs.add(i as usize) as *const ClapEventHeader }
}

#[repr(C)]
struct OutList {
    iface: ClapOutputEvents,
    count: u32,
}

unsafe extern "C" fn outlist_push(l: *const ClapOutputEvents, _ev: *const ClapEventHeader) -> u8 {
    let o = unsafe { &mut *(l as *mut OutList) };
    o.count += 1;
    1
}

// ---- CLAP host callbacks --------------------------------------------------

unsafe extern "C" fn host_get_extension(_h: *const ClapHost, _id: *const c_char) -> *const c_void {
    std::ptr::null()
}
unsafe extern "C" fn host_request_restart(_h: *const ClapHost) {}
unsafe extern "C" fn host_request_process(_h: *const ClapHost) {}
unsafe extern "C" fn host_request_callback(_h: *const ClapHost) {}

// ---- state streams --------------------------------------------------------

struct ClapMemStream {
    buf: Vec<u8>,
    len: usize,
    pos: usize,
    err: bool,
    too_big: bool,
}

unsafe extern "C" fn ostream_write(s: *const ClapOStream, buf: *const c_void, size: u64) -> i64 {
    if s.is_null() {
        return -1;
    }
    let m = unsafe { &mut *((*s).ctx as *mut ClapMemStream) };
    if size > MAX_STATE as u64 || m.len.saturating_add(size as usize) > MAX_STATE {
        m.err = true;
        m.too_big = true;
        return -1;
    }
    let n = size as usize;
    if n > 0 {
        if buf.is_null() {
            m.err = true;
            return -1;
        }
        let bytes = unsafe { std::slice::from_raw_parts(buf as *const u8, n) };
        if m.buf.len() < m.len {
            m.buf.resize(m.len, 0);
        }
        m.buf.extend_from_slice(bytes);
        m.len += n;
    }
    size as i64
}

unsafe extern "C" fn istream_read(s: *const ClapIStream, buf: *mut c_void, size: u64) -> i64 {
    if s.is_null() {
        return -1;
    }
    let m = unsafe { &mut *((*s).ctx as *mut ClapMemStream) };
    let avail = m.len.saturating_sub(m.pos);
    let k = if size > avail as u64 { avail } else { size as usize };
    if k > 0 {
        if buf.is_null() {
            return -1;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(m.buf.as_ptr().add(m.pos), buf as *mut u8, k);
        }
        m.pos += k;
    }
    k as i64
}

// ---- preset discovery callbacks -------------------------------------------

#[repr(C)]
struct HostIndexer {
    iface: ClapPresetDiscoveryIndexer,
    locs: Vec<(u32, Option<Vec<u8>>)>,
}

unsafe extern "C" fn ix_declare_filetype(
    _i: *const ClapPresetDiscoveryIndexer,
    _f: *const ClapPresetDiscoveryFiletype,
) -> u8 {
    1
}

unsafe extern "C" fn ix_declare_location(
    i: *const ClapPresetDiscoveryIndexer,
    loc: *const ClapPresetDiscoveryLocation,
) -> u8 {
    if i.is_null() || loc.is_null() {
        return 0;
    }
    let ix = unsafe { &mut *(i as *mut HostIndexer) };
    let loc = unsafe { &*loc };
    if ix.locs.len() >= 8 {
        return 0;
    }
    let location = if loc.location.is_null() {
        None
    } else {
        let bytes = unsafe { CStr::from_ptr(loc.location).to_bytes() };
        let mut v = bytes.to_vec();
        v.push(0);
        Some(v)
    };
    ix.locs.push((loc.kind, location));
    1
}

unsafe extern "C" fn ix_declare_soundpack(
    _i: *const ClapPresetDiscoveryIndexer,
    _s: *const ClapPresetDiscoverySoundpack,
) -> u8 {
    1
}

unsafe extern "C" fn ix_get_extension(
    _i: *const c_void,
    _id: *const c_char,
) -> *const c_void {
    std::ptr::null()
}

struct PresetItem {
    name: Option<Vec<u8>>,
    load_key: Option<Vec<u8>>,
    plugin: Option<Vec<u8>>,
    flags: u32,
}

#[repr(C)]
struct PresetReceiver {
    iface: ClapPresetDiscoveryMetadataReceiver,
    items: Vec<PresetItem>,
}

unsafe extern "C" fn rec_on_error(
    _r: *const ClapPresetDiscoveryMetadataReceiver,
    _e: i32,
    _m: *const c_char,
) {
}

unsafe extern "C" fn rec_begin_preset(
    r: *const ClapPresetDiscoveryMetadataReceiver,
    name: *const c_char,
    load_key: *const c_char,
) -> u8 {
    if r.is_null() {
        return 0;
    }
    let rc = unsafe { &mut *(r as *mut PresetReceiver) };
    if rc.items.len() >= 256 {
        return 0;
    }
    rc.items.push(PresetItem {
        name: cstr_vec_opt(name),
        load_key: cstr_vec_opt(load_key),
        plugin: None,
        flags: 0,
    });
    1
}

unsafe extern "C" fn rec_add_plugin_id(
    r: *const ClapPresetDiscoveryMetadataReceiver,
    pid: *const ClapUniversalPluginId,
) {
    if r.is_null() || pid.is_null() {
        return;
    }
    let rc = unsafe { &mut *(r as *mut PresetReceiver) };
    if let Some(last) = rc.items.last_mut() {
        let id = unsafe { (*pid).id };
        if !id.is_null() {
            last.plugin = cstr_vec_opt(id);
        }
    }
}

unsafe extern "C" fn rec_set_soundpack_id(
    _r: *const ClapPresetDiscoveryMetadataReceiver,
    _s: *const c_char,
) {
}
unsafe extern "C" fn rec_set_flags(r: *const ClapPresetDiscoveryMetadataReceiver, flags: u32) {
    if r.is_null() {
        return;
    }
    let rc = unsafe { &mut *(r as *mut PresetReceiver) };
    if let Some(last) = rc.items.last_mut() {
        last.flags = flags;
    }
}
unsafe extern "C" fn rec_add_creator(
    _r: *const ClapPresetDiscoveryMetadataReceiver,
    _s: *const c_char,
) {
}
unsafe extern "C" fn rec_set_description(
    _r: *const ClapPresetDiscoveryMetadataReceiver,
    _s: *const c_char,
) {
}
unsafe extern "C" fn rec_set_timestamps(
    _r: *const ClapPresetDiscoveryMetadataReceiver,
    _c: u64,
    _m: u64,
) {
}
unsafe extern "C" fn rec_add_feature(
    _r: *const ClapPresetDiscoveryMetadataReceiver,
    _s: *const c_char,
) {
}
unsafe extern "C" fn rec_add_extra_info(
    _r: *const ClapPresetDiscoveryMetadataReceiver,
    _k: *const c_char,
    _v: *const c_char,
) {
}

// ---- host state -----------------------------------------------------------

struct HostState {
    lib: Option<Library>,
    entry: *const ClapPluginEntry,
    factory: *const ClapPluginFactory,
    plugin: *const ClapPlugin,
    params: *const ClapPluginParams,
    state: *const ClapPluginState,
    latency: *const ClapPluginLatency,
    audio_ports: *const ClapPluginAudioPorts,
    note_ports: *const ClapPluginNotePorts,
    tail: *const ClapPluginTail,
    host: ClapHost,
    inited: bool,
    active: bool,
    processing: bool,
    sample_rate: f64,
    max_frames: u32,
    in_ch: [u32; MAX_IN_BUSES],
    out_ch: [u32; MAX_OUT_BUSES],
    audio_in_ports: u32,
    audio_out_ports: u32,
    pool: Vec<f32>,
    offs: Vec<PendingOff>,
    clock: i64,
    last_latency: u32,
    next_note_id: i32,
    last_note_id: [i32; 128],
    tr: ClapEventTransport,
    tr_playing: bool,
    state_dir: Option<PathBuf>,
    shm: Option<ShmMap>,
}

impl HostState {
    fn new() -> Self {
        let host = ClapHost {
            clap_version: CLAP_VERSION_INIT,
            host_data: std::ptr::null_mut(),
            name: cstr(b"Soundloop CLAP Host\0"),
            vendor: cstr(b"Soundloop\0"),
            url: cstr(b"https://github.com/\0"),
            version: cstr(b"0.1.0\0"),
            get_extension: Some(host_get_extension),
            request_restart: Some(host_request_restart),
            request_process: Some(host_request_process),
            request_callback: Some(host_request_callback),
        };
        let mut tr: ClapEventTransport = unsafe { std::mem::zeroed() };
        tr.header.size = std::mem::size_of::<ClapEventTransport>() as u32;
        tr.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
        tr.header.kind = CLAP_EVENT_TRANSPORT;
        tr.tempo = 120.0;
        tr.tsig_num = 4;
        tr.tsig_denom = 4;
        let state_dir = std::env::var_os("SOUNDLOOP_STATE_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        HostState {
            lib: None,
            entry: std::ptr::null(),
            factory: std::ptr::null(),
            plugin: std::ptr::null(),
            params: std::ptr::null(),
            state: std::ptr::null(),
            latency: std::ptr::null(),
            audio_ports: std::ptr::null(),
            note_ports: std::ptr::null(),
            tail: std::ptr::null(),
            host,
            inited: false,
            active: false,
            processing: false,
            sample_rate: 0.0,
            max_frames: 0,
            in_ch: [2; MAX_IN_BUSES],
            out_ch: [2; MAX_OUT_BUSES],
            audio_in_ports: 0,
            audio_out_ports: 0,
            pool: Vec::new(),
            offs: Vec::new(),
            clock: 0,
            last_latency: 0,
            next_note_id: 0,
            last_note_id: [-1; 128],
            tr,
            tr_playing: false,
            state_dir,
            shm: None,
        }
    }

    fn close_binary(&mut self) {
        if self.active && !self.plugin.is_null() {
            let pl = unsafe { &*self.plugin };
            if self.processing {
                if let Some(f) = pl.stop_processing {
                    unsafe { f(self.plugin) };
                }
                self.processing = false;
            }
            if let Some(f) = pl.deactivate {
                unsafe { f(self.plugin) };
            }
            self.active = false;
        }
        if !self.plugin.is_null() {
            let pl = unsafe { &*self.plugin };
            if let Some(f) = pl.destroy {
                unsafe { f(self.plugin) };
            }
            self.plugin = std::ptr::null();
        }
        if let Some(lib) = self.lib.take() {
            if self.inited && !self.entry.is_null() {
                let entry = unsafe { &*self.entry };
                if let Some(f) = entry.deinit {
                    unsafe { f() };
                }
            }
            self.inited = false;
            drop(lib);
        }
        self.entry = std::ptr::null();
        self.factory = std::ptr::null();
        self.params = std::ptr::null();
        self.state = std::ptr::null();
        self.latency = std::ptr::null();
        self.audio_ports = std::ptr::null();
        self.note_ports = std::ptr::null();
        self.tail = std::ptr::null();
        self.pool = Vec::new();
        self.offs.clear();
        self.clock = 0;
        self.last_latency = 0;
        self.active = false;
        self.processing = false;
    }

    fn open_binary(&mut self, path: &str) -> Result<(), String> {
        if self.lib.is_some() {
            return Ok(());
        }
        if path.is_empty() {
            return Err("missing path".to_string());
        }
        let lib = Library::load(std::path::Path::new(path))?;
        let entry_ptr = match lib.symbol("clap_entry") {
            Some(p) => p as *const ClapPluginEntry,
            None => return Err("missing clap_entry symbol".to_string()),
        };
        self.lib = Some(lib);
        self.entry = entry_ptr;
        let entry = unsafe { &*self.entry };
        if entry.clap_version.major != CLAP_VERSION_MAJOR {
            let err = format!(
                "incompatible CLAP version {}.{}.{}",
                entry.clap_version.major, entry.clap_version.minor, entry.clap_version.revision
            );
            self.close_binary();
            return Err(err);
        }
        let cpath = json_cstring(path);
        let init_ok = match entry.init {
            Some(f) => unsafe { f(cpath.as_ptr()) != 0 },
            None => false,
        };
        if !init_ok {
            self.close_binary();
            return Err("clap_entry.init failed".to_string());
        }
        self.inited = true;
        let factory = match entry.get_factory {
            Some(f) => unsafe {
                f(CLAP_PLUGIN_FACTORY_ID.as_ptr() as *const c_char) as *const ClapPluginFactory
            },
            None => std::ptr::null(),
        };
        if factory.is_null() {
            self.close_binary();
            return Err("no plugin factory".to_string());
        }
        self.factory = factory;
        Ok(())
    }

    fn ensure_buffers(&mut self, max_frames: u32) -> bool {
        let mut max_frames = max_frames;
        if max_frames as usize > MAX_FRAMES_CAP {
            max_frames = MAX_FRAMES_CAP as u32;
        }
        if max_frames < 1 {
            max_frames = 1;
        }
        if !self.pool.is_empty() && self.max_frames >= max_frames {
            return true;
        }
        let total = max_frames as usize * (2 * MAX_IN_BUSES + 2 * MAX_OUT_BUSES);
        self.pool = vec![0.0f32; total];
        self.max_frames = max_frames;
        true
    }

    fn desc_features(d: *const ClapPluginDescriptor) -> *const *const c_char {
        if d.is_null() {
            return std::ptr::null();
        }
        unsafe { (*d).features }
    }

    fn desc_has_feature(&self, d: *const ClapPluginDescriptor, feat: &[u8]) -> bool {
        let fs = Self::desc_features(d);
        if fs.is_null() {
            return false;
        }
        for i in 0..64 {
            let p = unsafe { *fs.add(i) };
            if p.is_null() {
                break;
            }
            if unsafe { CStr::from_ptr(p).to_bytes_with_nul() } == feat {
                return true;
            }
        }
        false
    }

    fn factory_count(&self) -> u32 {
        if self.factory.is_null() {
            return 0;
        }
        let f = unsafe { &*self.factory };
        match f.get_plugin_count {
            Some(cb) => unsafe { cb(self.factory) },
            None => 0,
        }
    }

    fn factory_desc(&self, i: u32) -> *const ClapPluginDescriptor {
        if self.factory.is_null() {
            return std::ptr::null();
        }
        let f = unsafe { &*self.factory };
        match f.get_plugin_descriptor {
            Some(cb) => unsafe { cb(self.factory, i) },
            None => std::ptr::null(),
        }
    }

    fn find_desc(&self, id: Option<&str>) -> *const ClapPluginDescriptor {
        if self.factory.is_null() {
            return std::ptr::null();
        }
        let f = unsafe { &*self.factory };
        if f.get_plugin_descriptor.is_none() {
            return std::ptr::null();
        }
        let want = match id {
            Some(s) if !s.is_empty() => Some(s.as_bytes()),
            _ => None,
        };
        let n = self.factory_count();
        for i in 0..n {
            let d = self.factory_desc(i);
            if d.is_null() {
                continue;
            }
            let ds = unsafe { &*d };
            if ds.id.is_null() {
                continue;
            }
            let id_bytes = unsafe { CStr::from_ptr(ds.id).to_bytes() };
            if want.is_none() || Some(id_bytes) == want {
                return d;
            }
        }
        std::ptr::null()
    }

    fn find_params_count(&self) -> u32 {
        if self.params.is_null() || self.plugin.is_null() {
            return 0;
        }
        let p = unsafe { &*self.params };
        match p.count {
            Some(cb) => unsafe { cb(self.plugin) },
            None => 0,
        }
    }

    fn print_choices(&self, out: &mut Vec<u8>, id: clap_id, minv: f64, maxv: f64) {
        if self.params.is_null() || self.plugin.is_null() {
            out.extend_from_slice(b"null");
            return;
        }
        let p = unsafe { &*self.params };
        let Some(v2t) = p.value_to_text else {
            out.extend_from_slice(b"null");
            return;
        };
        let lo = llround(minv);
        let hi = llround(maxv);
        if hi < lo || hi - lo > 16 {
            out.extend_from_slice(b"null");
            return;
        }
        out.push(b'[');
        let mut v = lo;
        while v <= hi {
            if v > lo {
                out.push(b',');
            }
            let mut buf = [0 as c_char; 128];
            let ok = unsafe { v2t(self.plugin, id, v as f64, buf.as_mut_ptr(), buf.len() as u32) };
            if ok != 0 {
                push_json_str(out, fixed_c_bytes(&buf));
            } else {
                out.extend_from_slice(v.to_string().as_bytes());
            }
            v += 1;
        }
        out.push(b']');
    }

    fn print_params(&self, out: &mut Vec<u8>) {
        out.push(b'[');
        let n = self.find_params_count();
        let p = if self.params.is_null() { None } else { Some(unsafe { &*self.params }) };
        if let Some(p) = p {
            let mut first = true;
            for i in 0..n.min(4096) {
                let mut info: ClapParamInfo = unsafe { std::mem::zeroed() };
                let Some(get_info) = p.get_info else { continue };
                if unsafe { get_info(self.plugin, i, &mut info) } == 0 {
                    continue;
                }
                let mut val = info.default_value;
                if let Some(get_value) = p.get_value {
                    unsafe { get_value(self.plugin, info.id, &mut val) };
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
                push_json_str(out, fixed_c_bytes(&info.name));
                out.push(b',');
                push_key(out, "module");
                push_json_str(out, fixed_c_bytes(&info.module));
                out.extend_from_slice(format!(",\"min\":{},\"max\":{},\"default\":{},\"current\":{}",
                    fmt_f64(info.min_value), fmt_f64(info.max_value), fmt_f64(info.default_value), fmt_f64(val)).as_bytes());
                out.extend_from_slice(format!(
                    ",\"stepped\":{},\"automatable\":{},\"hidden\":{},\"readonly\":{}",
                    info.flags & CLAP_PARAM_IS_STEPPED != 0,
                    info.flags & CLAP_PARAM_IS_AUTOMATABLE != 0,
                    info.flags & CLAP_PARAM_IS_HIDDEN != 0,
                    info.flags & CLAP_PARAM_IS_READONLY != 0
                ).as_bytes());
                out.push(b',');
                push_key(out, "choices");
                if info.flags & CLAP_PARAM_IS_STEPPED != 0 {
                    self.print_choices(out, info.id, info.min_value, info.max_value);
                } else {
                    out.extend_from_slice(b"null");
                }
                out.push(b'}');
            }
        }
        out.push(b']');
    }

    fn print_bus_list(&self, out: &mut Vec<u8>, is_in: bool, dir_in: u8) {
        out.push(b'[');
        if self.audio_ports.is_null() || self.plugin.is_null() {
            out.push(b']');
            return;
        }
        let ap = unsafe { &*self.audio_ports };
        let Some(count) = ap.count else {
            out.push(b']');
            return;
        };
        let Some(get) = ap.get else {
            out.push(b']');
            return;
        };
        let n = unsafe { count(self.plugin, dir_in) };
        let mut first = true;
        for i in 0..n.min(32) {
            let mut info: ClapAudioPortInfo = unsafe { std::mem::zeroed() };
            if unsafe { get(self.plugin, i, dir_in, &mut info) } == 0 {
                continue;
            }
            if !first {
                out.push(b',');
            }
            first = false;
            out.push(b'{');
            push_key(out, "id");
            out.extend_from_slice(info.id.to_string().as_bytes());
            out.push(b',');
            push_key(out, "name");
            push_json_str(out, fixed_c_bytes(&info.name));
            out.extend_from_slice(format!(",\"channels\":{}", info.channel_count).as_bytes());
            out.push(b',');
            push_key(out, "type");
            if info.port_type.is_null() {
                push_json_str(out, b"");
            } else {
                push_json_str(out, unsafe { CStr::from_ptr(info.port_type).to_bytes() });
            }
            out.push(b'}');
        }
        let _ = is_in;
        out.push(b']');
    }

    fn print_buses(&self, out: &mut Vec<u8>, is_in: bool) {
        let n = if !self.audio_ports.is_null() && !self.plugin.is_null() {
            let ap = unsafe { &*self.audio_ports };
            match ap.count {
                Some(c) => unsafe { c(self.plugin, if is_in { 1 } else { 0 }) },
                None => 0,
            }
        } else {
            0
        };
        out.extend_from_slice(b"{\"count\":");
        out.extend_from_slice(n.to_string().as_bytes());
        out.extend_from_slice(b",\"names\":[");
        for i in 0..n.min(32) {
            if i > 0 {
                out.push(b',');
            }
            if !self.audio_ports.is_null() && !self.plugin.is_null() {
                let ap = unsafe { &*self.audio_ports };
                let mut info: ClapAudioPortInfo = unsafe { std::mem::zeroed() };
                if let Some(get) = ap.get {
                    if unsafe { get(self.plugin, i, if is_in { 1 } else { 0 }, &mut info) } != 0 {
                        push_json_str(out, fixed_c_bytes(&info.name));
                    } else {
                        push_json_str(out, b"");
                    }
                } else {
                    push_json_str(out, b"");
                }
            } else {
                push_json_str(out, b"");
            }
        }
        out.push(b']');
        if is_in {
            out.extend_from_slice(if n >= 2 { b",\"hasSidechain\":true" } else { b",\"hasSidechain\":false" });
        }
        out.push(b'}');
    }

    fn print_ports(&self, out: &mut Vec<u8>) {
        out.push(b'{');
        push_key(out, "audioInputs");
        self.print_bus_list(out, true, 1);
        out.push(b',');
        push_key(out, "audioOutputs");
        self.print_bus_list(out, false, 0);
        out.push(b',');
        push_key(out, "audioInBuses");
        self.print_buses(out, true);
        out.push(b',');
        push_key(out, "audioOutBuses");
        self.print_buses(out, false);
        out.push(b',');
        push_key(out, "noteInputs");
        let ni = if !self.note_ports.is_null() && !self.plugin.is_null() {
            let np = unsafe { &*self.note_ports };
            match np.count {
                Some(c) => unsafe { c(self.plugin, 1) },
                None => 0,
            }
        } else { 0 };
        out.extend_from_slice(ni.to_string().as_bytes());
        out.push(b',');
        push_key(out, "noteOutputs");
        let no = if !self.note_ports.is_null() && !self.plugin.is_null() {
            let np = unsafe { &*self.note_ports };
            match np.count {
                Some(c) => unsafe { c(self.plugin, 0) },
                None => 0,
            }
        } else { 0 };
        out.extend_from_slice(no.to_string().as_bytes());
        out.push(b'}');
    }

    fn get_ext_id(&self, id: &[u8]) -> *const c_void {
        if self.plugin.is_null() {
            return std::ptr::null();
        }
        let pl = unsafe { &*self.plugin };
        match pl.get_extension {
            Some(f) => unsafe { f(self.plugin, id.as_ptr() as *const c_char) },
            None => std::ptr::null(),
        }
    }

    fn print_extensions(&self, out: &mut Vec<u8>) {
        let gui = !self.get_ext_id(CLAP_EXT_GUI).is_null();
        let preset_load = !self.get_ext_id(CLAP_EXT_PRESET_LOAD).is_null();
        out.extend_from_slice(b"{");
        out.extend_from_slice(format!(
            "\"params\":{},\"state\":{},\"latency\":{},\"audioPorts\":{},\"notePorts\":{},\"tail\":{},\"gui\":{},\"presetLoad\":{}",
            !self.params.is_null(),
            !self.state.is_null(),
            !self.latency.is_null(),
            !self.audio_ports.is_null(),
            !self.note_ports.is_null(),
            !self.tail.is_null(),
            gui,
            preset_load
        ).as_bytes());
        out.extend_from_slice(b"}");
    }

    fn check_layout(&self) -> Result<(), String> {
        if self.audio_in_ports as usize > MAX_IN_BUSES {
            return Err(format!(
                "unsupported audio port layout: {} input ports (at most {} supported)",
                self.audio_in_ports, MAX_IN_BUSES
            ));
        }
        if self.audio_out_ports as usize > MAX_OUT_BUSES {
            return Err(format!(
                "unsupported audio port layout: {} output ports (at most {} supported)",
                self.audio_out_ports, MAX_OUT_BUSES
            ));
        }
        if self.audio_out_ports < 1 {
            return Err("unsupported audio port layout: no audio output port".to_string());
        }
        if !self.audio_ports.is_null() {
            let ap = unsafe { &*self.audio_ports };
            let Some(get) = ap.get else {
                return Ok(());
            };
            for is_in in [true, false] {
                let n = if is_in { self.audio_in_ports } else { self.audio_out_ports };
                for i in 0..n {
                    let mut pi: ClapAudioPortInfo = unsafe { std::mem::zeroed() };
                    if unsafe { get(self.plugin, i, if is_in { 1 } else { 0 }, &mut pi) } == 0 {
                        return Err("unsupported audio port layout: failed to read port info".to_string());
                    }
                    if pi.channel_count < 1 || pi.channel_count > 2 {
                        return Err(format!(
                            "unsupported audio port layout: {} port has {} channels (only mono/stereo supported)",
                            if is_in { "input" } else { "output" },
                            pi.channel_count
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    fn apply_param(&mut self, id: clap_id, value: f64) -> i32 {
        if self.plugin.is_null() || self.params.is_null() {
            return -1;
        }
        let params = unsafe { &*self.params };
        let Some(flush) = params.flush else { return -1 };
        let mut ev: ClapEvent = unsafe { std::mem::zeroed() };
        unsafe {
            ev.param.header.size = std::mem::size_of::<ClapEventParamValue>() as u32;
            ev.param.header.time = 0;
            ev.param.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
            ev.param.header.kind = CLAP_EVENT_PARAM_VALUE;
            ev.param.param_id = id;
            ev.param.cookie = std::ptr::null_mut();
            ev.param.note_id = -1;
            ev.param.port_index = -1;
            ev.param.channel = -1;
            ev.param.key = -1;
            ev.param.value = value;
        }
        let mut in_list = EvList {
            iface: ClapInputEvents { ctx: std::ptr::null_mut(), size: Some(evlist_size), get: Some(evlist_get) },
            evs: &ev as *const ClapEvent,
            count: 1,
        };
        in_list.iface.ctx = &mut in_list as *mut EvList as *mut c_void;
        let mut out_list = OutList {
            iface: ClapOutputEvents { ctx: std::ptr::null_mut(), try_push: Some(outlist_push) },
            count: 0,
        };
        out_list.iface.ctx = &mut out_list as *mut OutList as *mut c_void;
        unsafe {
            flush(self.plugin, &in_list.iface as *const ClapInputEvents, &out_list.iface as *const ClapOutputEvents);
        }
        0
    }

    fn drain_audio<R: BufRead>(reader: &mut Reader<R>) {
        if let Some(len) = reader.read_u32() {
            if len as usize <= MAX_FRAMES_CAP * 8 * MAX_IN_BUSES {
                let mut tmp = vec![0u8; len as usize];
                let _ = reader.read_exact(&mut tmp);
            }
        }
    }

    fn print_desc(&self, out: &mut Vec<u8>, d: *const ClapPluginDescriptor) {
        if d.is_null() {
            out.extend_from_slice(b"{}");
            return;
        }
        let d = unsafe { &*d };
        out.push(b'{');
        push_key(out, "id");
        push_json_str(out, c_bytes(d.id));
        out.push(b',');
        push_key(out, "name");
        push_json_str(out, c_bytes(d.name));
        out.push(b',');
        push_key(out, "vendor");
        push_json_str(out, c_bytes(d.vendor));
        out.push(b',');
        push_key(out, "version");
        push_json_str(out, c_bytes(d.version));
        out.push(b',');
        push_key(out, "description");
        push_json_str(out, c_bytes(d.description));
        out.push(b',');
        push_key(out, "features");
        out.push(b'[');
        let fs = Self::desc_features(d as *const ClapPluginDescriptor);
        if !fs.is_null() {
            let mut first = true;
            for i in 0..64 {
                let p = unsafe { *fs.add(i) };
                if p.is_null() {
                    break;
                }
                if !first {
                    out.push(b',');
                }
                first = false;
                push_json_str(out, c_bytes(p));
            }
        }
        out.push(b']');
        out.push(b'}');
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
        let n = self.factory_count();
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"plugins\":[");
        let mut first = true;
        for i in 0..n.min(256) {
            let d = self.factory_desc(i);
            if d.is_null() {
                continue;
            }
            if !first {
                out.push(b',');
            }
            first = false;
            self.print_desc(&mut out, d);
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
        let pid = jstr(req, "plugin");
        self.close_binary();
        if let Err(e) = self.open_binary(path) {
            write_err("LOAD_FAILED", &e);
            return;
        }
        let d = self.find_desc(pid);
        if d.is_null() {
            self.close_binary();
            write_err("NOT_FOUND", "plugin id not found in binary");
            return;
        }
        let did = unsafe { (*d).id };
        let f = unsafe { &*self.factory };
        let pl = match f.create_plugin {
            Some(create) => unsafe { create(self.factory, &self.host as *const ClapHost, did) },
            None => std::ptr::null(),
        };
        if pl.is_null() {
            self.close_binary();
            write_err("LOAD_FAILED", "create_plugin failed");
            return;
        }
        self.plugin = pl;
        let pl_ref = unsafe { &*pl };
        let init_ok = match pl_ref.init {
            Some(init) => unsafe { init(pl) != 0 },
            None => false,
        };
        if !init_ok {
            if let Some(destroy) = pl_ref.destroy {
                unsafe { destroy(pl) };
            }
            self.plugin = std::ptr::null();
            self.close_binary();
            write_err("LOAD_FAILED", "plugin init failed");
            return;
        }
        self.params = self.get_ext_id(CLAP_EXT_PARAMS) as *const ClapPluginParams;
        self.state = self.get_ext_id(CLAP_EXT_STATE) as *const ClapPluginState;
        self.latency = self.get_ext_id(CLAP_EXT_LATENCY) as *const ClapPluginLatency;
        self.audio_ports = self.get_ext_id(CLAP_EXT_AUDIO_PORTS) as *const ClapPluginAudioPorts;
        self.note_ports = self.get_ext_id(CLAP_EXT_NOTE_PORTS) as *const ClapPluginNotePorts;
        self.tail = self.get_ext_id(CLAP_EXT_TAIL) as *const ClapPluginTail;
        self.audio_in_ports = if !self.audio_ports.is_null() {
            let ap = unsafe { &*self.audio_ports };
            match ap.count { Some(c) => unsafe { c(pl, 1) }, None => 0 }
        } else { 0 };
        self.audio_out_ports = if !self.audio_ports.is_null() {
            let ap = unsafe { &*self.audio_ports };
            match ap.count { Some(c) => unsafe { c(pl, 0) }, None => 0 }
        } else { 0 };
        self.in_ch = [2; MAX_IN_BUSES];
        self.out_ch = [2; MAX_OUT_BUSES];
        if !self.audio_ports.is_null() {
            let ap = unsafe { &*self.audio_ports };
            if let Some(get) = ap.get {
                for is_in in [true, false] {
                    let n = if is_in { self.audio_in_ports } else { self.audio_out_ports };
                    let cap = if is_in { MAX_IN_BUSES } else { MAX_OUT_BUSES };
                    for i in 0..n.min(cap as u32) {
                        let mut pi: ClapAudioPortInfo = unsafe { std::mem::zeroed() };
                        if unsafe { get(pl, i, if is_in { 1 } else { 0 }, &mut pi) } != 0
                            && pi.channel_count >= 1 && pi.channel_count <= 2
                        {
                            if is_in {
                                self.in_ch[i as usize] = pi.channel_count;
                            } else {
                                self.out_ch[i as usize] = pi.channel_count;
                            }
                        }
                    }
                }
            }
        }
        self.clock = 0;
        self.offs.clear();
        self.next_note_id = 0;
        self.last_note_id = [-1; 128];
        let note_ports_count = if !self.note_ports.is_null() {
            let np = unsafe { &*self.note_ports };
            match np.count { Some(c) => unsafe { c(pl, 1) }, None => 0 }
        } else { 0 };
        let is_instrument = self.desc_has_feature(d, CLAP_FEATURE_INSTRUMENT)
            || self.desc_has_feature(d, CLAP_FEATURE_SYNTHESIZER)
            || note_ports_count > 0
            || self.audio_in_ports == 0;
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"plugin\":");
        self.print_desc(&mut out, d);
        out.extend_from_slice(b",\"kind\":");
        push_json_str(&mut out, if is_instrument { b"instrument" } else { b"effect" });
        out.extend_from_slice(b",\"params\":");
        self.print_params(&mut out);
        out.extend_from_slice(b",\"ports\":");
        self.print_ports(&mut out);
        out.extend_from_slice(b",\"extensions\":");
        self.print_extensions(&mut out);
        out.extend_from_slice(format!(",\"latency\":{},\"maxFrames\":{},\"minFrames\":1}}",
            self.last_latency, self.max_frames).as_bytes());
        write_json_line(&out);
    }

    fn op_activate(&mut self, req: &Json) {
        if self.plugin.is_null() {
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
        if max_frames < 1 {
            max_frames = 1;
        }
        if max_frames as usize > MAX_FRAMES_CAP {
            max_frames = MAX_FRAMES_CAP as u32;
        }
        if self.active {
            let pl = unsafe { &*self.plugin };
            if self.processing {
                if let Some(f) = pl.stop_processing { unsafe { f(self.plugin) }; }
                self.processing = false;
            }
            if let Some(f) = pl.deactivate { unsafe { f(self.plugin) }; }
            self.active = false;
        }
        if !self.ensure_buffers(max_frames) {
            write_err("OOM", "buffer allocation failed");
            return;
        }
        self.sample_rate = sr;
        let pl = unsafe { &*self.plugin };
        let ok = match pl.activate {
            Some(f) => unsafe { f(self.plugin, sr, 1, max_frames) != 0 },
            None => false,
        };
        if !ok {
            write_err("ACTIVATE_FAILED", "plugin activate failed");
            return;
        }
        self.active = true;
        if let Some(f) = pl.start_processing {
            if unsafe { f(self.plugin) } == 0 {
                if let Some(df) = pl.deactivate { unsafe { df(self.plugin) }; }
                self.active = false;
                write_err("ACTIVATE_FAILED", "start_processing failed");
                return;
            }
        }
        self.processing = true;
        self.last_latency = if !self.latency.is_null() {
            let lat = unsafe { &*self.latency };
            match lat.get { Some(g) => unsafe { g(self.plugin) }, None => 0 }
        } else { 0 };
        let line = format!("{{\"ok\":true,\"latency\":{},\"maxFrames\":{}}}", self.last_latency, max_frames);
        write_json_line(line.as_bytes());
    }

    fn op_deactivate(&mut self) {
        if !self.plugin.is_null() && self.active {
            let pl = unsafe { &*self.plugin };
            if self.processing {
                if let Some(f) = pl.stop_processing { unsafe { f(self.plugin) }; }
                self.processing = false;
            }
            if let Some(f) = pl.deactivate { unsafe { f(self.plugin) }; }
            self.active = false;
        }
        write_json_line(b"{\"ok\":true}");
    }

    fn op_reset(&mut self) {
        if !self.plugin.is_null() && self.active {
            let pl = unsafe { &*self.plugin };
            if let Some(f) = pl.reset { unsafe { f(self.plugin) }; }
        }
        self.offs.clear();
        self.last_note_id = [-1; 128];
        write_json_line(b"{\"ok\":true}");
    }

    fn op_params(&mut self) {
        if self.plugin.is_null() {
            write_err("NOT_LOADED", "no plugin loaded");
            return;
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"params\":");
        self.print_params(&mut out);
        let latency = if !self.latency.is_null() && self.active {
            let l = unsafe { &*self.latency };
            match l.get { Some(g) => unsafe { g(self.plugin) }, None => 0 }
        } else {
            self.last_latency
        };
        out.extend_from_slice(format!(",\"latency\":{},\"extensions\":", latency).as_bytes());
        self.print_extensions(&mut out);
        out.push(b'}');
        write_json_line(&out);
    }

    fn op_get_param(&mut self, req: &Json) {
        if self.plugin.is_null() || self.params.is_null() {
            write_err("UNSUPPORTED", "no params extension");
            return;
        }
        let pid = jnum(req, "id", -1.0);
        let mut val = 0.0f64;
        let p = unsafe { &*self.params };
        let ok = pid >= 0.0 && match p.get_value {
            Some(f) => unsafe { f(self.plugin, pid as u32, &mut val) != 0 },
            None => false,
        };
        if !ok {
            write_err("NOT_FOUND", "unknown param id");
            return;
        }
        write_json_line(format!("{{\"ok\":true,\"value\":{}}}", fmt_f64(val)).as_bytes());
    }

    fn op_set_param(&mut self, req: &Json) {
        if self.plugin.is_null() || self.params.is_null() {
            write_err("UNSUPPORTED", "no params extension");
            return;
        }
        let pid = jnum(req, "id", -1.0);
        let val = jnum(req, "value", 0.0);
        if pid < 0.0 || self.apply_param(pid as u32, val) != 0 {
            write_err("NOT_FOUND", "unknown param id or set failed");
            return;
        }
        let mut cur = val;
        let p = unsafe { &*self.params };
        if let Some(f) = p.get_value {
            unsafe { f(self.plugin, pid as u32, &mut cur) };
        }
        write_json_line(format!("{{\"ok\":true,\"value\":{}}}", fmt_f64(cur)).as_bytes());
    }

    fn op_save_state(&mut self, req: &Json) {
        if self.plugin.is_null() || self.state.is_null() {
            write_err("UNSUPPORTED", "no state extension");
            return;
        }
        let file = jstr(req, "file");
        let st = unsafe { &*self.state };
        let mut m = ClapMemStream { buf: Vec::new(), len: 0, pos: 0, err: false, too_big: false };
        let os = ClapOStream { ctx: &mut m as *mut ClapMemStream as *mut c_void, write: Some(ostream_write) };
        let ok = match st.save {
            Some(f) => unsafe { f(self.plugin, &os as *const ClapOStream) != 0 },
            None => false,
        };
        if !ok || m.err {
            if m.too_big {
                write_err("STATE_TOO_LARGE", "plugin state exceeds 64 MiB");
            } else {
                write_err("STATE_FAILED", "plugin state save failed");
            }
            return;
        }
        let bytes = m.buf.len();
        if bytes <= STATE_INLINE_MAX {
            let b64 = b64_encode(&m.buf);
            let mut out = Vec::new();
            out.extend_from_slice(b"{\"ok\":true,\"state\":\"");
            out.extend_from_slice(b64.as_bytes());
            out.extend_from_slice(format!("\",\"bytes\":{}}}", bytes).as_bytes());
            write_json_line(&out);
            return;
        }
        let wrote = match file {
            Some(name) => write_state_file(self.state_dir.as_deref(), name, &m.buf),
            None => false,
        };
        if !wrote {
            write_err("STATE_TOO_LARGE", "state exceeds inline limit and no state file channel is available");
            return;
        }
        let name = file.unwrap();
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"stateFile\":");
        push_json_str(&mut out, name.as_bytes());
        out.extend_from_slice(format!(",\"bytes\":{}}}", bytes).as_bytes());
        write_json_line(&out);
    }

    fn op_load_state(&mut self, req: &Json) {
        if self.plugin.is_null() || self.state.is_null() {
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
        let rawlen = raw.len();
        let mut m = ClapMemStream { buf: raw, len: rawlen, pos: 0, err: false, too_big: false };
        let is = ClapIStream { ctx: &mut m as *mut ClapMemStream as *mut c_void, read: Some(istream_read) };
        let st = unsafe { &*self.state };
        let ok = match st.load {
            Some(f) => unsafe { f(self.plugin, &is as *const ClapIStream) != 0 },
            None => false,
        } && m.pos == m.len;
        if !ok {
            write_err("STATE_FAILED", "plugin state load failed");
            return;
        }
        write_json_line(b"{\"ok\":true}");
    }

    fn op_list_presets(&mut self, req: &Json) {
        if self.entry.is_null() {
            write_err("NOT_LOADED", "no plugin binary loaded");
            return;
        }
        let entry = unsafe { &*self.entry };
        let f = match entry.get_factory {
            Some(gf) => unsafe {
                gf(CLAP_PRESET_DISCOVERY_FACTORY_ID.as_ptr() as *const c_char) as *const ClapPresetDiscoveryFactory
            },
            None => std::ptr::null(),
        };
        if f.is_null() {
            write_json_line(b"{\"ok\":true,\"supported\":false,\"presets\":[]}");
            return;
        }
        let fref = unsafe { &*f };
        let Some(count) = fref.count else {
            write_json_line(b"{\"ok\":true,\"supported\":false,\"presets\":[]}");
            return;
        };
        let np = unsafe { count(f) };
        if np == 0 {
            write_json_line(b"{\"ok\":true,\"supported\":false,\"presets\":[]}");
            return;
        }
        let mut ix = HostIndexer {
            iface: ClapPresetDiscoveryIndexer {
                clap_version: CLAP_VERSION_INIT,
                name: cstr(b"Soundloop\0"),
                vendor: cstr(b"Soundloop\0"),
                url: std::ptr::null(),
                version: std::ptr::null(),
                indexer_data: std::ptr::null_mut(),
                declare_filetype: Some(ix_declare_filetype),
                declare_location: Some(ix_declare_location),
                declare_soundpack: Some(ix_declare_soundpack),
                get_extension: Some(ix_get_extension),
            },
            locs: Vec::new(),
        };
        let mut rc = PresetReceiver {
            iface: ClapPresetDiscoveryMetadataReceiver {
                receiver_data: std::ptr::null_mut(),
                on_error: Some(rec_on_error),
                begin_preset: Some(rec_begin_preset),
                add_plugin_id: Some(rec_add_plugin_id),
                set_soundpack_id: Some(rec_set_soundpack_id),
                set_flags: Some(rec_set_flags),
                add_creator: Some(rec_add_creator),
                set_description: Some(rec_set_description),
                set_timestamps: Some(rec_set_timestamps),
                add_feature: Some(rec_add_feature),
                add_extra_info: Some(rec_add_extra_info),
            },
            items: Vec::new(),
        };
        rc.iface.receiver_data = &mut rc as *mut PresetReceiver as *mut c_void;
        let _ = &mut ix.iface.indexer_data;
        for pi in 0..np {
            let Some(get_desc) = fref.get_descriptor else { continue };
            let d = unsafe { get_desc(f, pi) };
            if d.is_null() || unsafe { (*d).id.is_null() } {
                continue;
            }
            let Some(create) = fref.create else { continue };
            let prov = unsafe { create(f, &ix.iface as *const ClapPresetDiscoveryIndexer, (*d).id) };
            if prov.is_null() {
                continue;
            }
            let pref = unsafe { &*prov };
            let inited = match pref.init {
                Some(init) => unsafe { init(prov) != 0 },
                None => false,
            };
            if inited {
                let mut li = 0usize;
                while li < ix.locs.len() {
                    let kind = ix.locs[li].0;
                    let loc_copy = ix.locs[li].1.clone();
                    let loc_ptr = match &loc_copy {
                        Some(v) => v.as_ptr() as *const c_char,
                        None => std::ptr::null(),
                    };
                    if let Some(gm) = pref.get_metadata {
                        unsafe { gm(prov, kind, loc_ptr, &rc.iface as *const ClapPresetDiscoveryMetadataReceiver) };
                    }
                    li += 1;
                }
            }
            if let Some(destroy) = pref.destroy {
                unsafe { destroy(prov) };
            }
        }
        let want = jstr(req, "plugin");
        let mut out = Vec::new();
        out.extend_from_slice(b"{\"ok\":true,\"supported\":true,\"presets\":[");
        let mut first = true;
        for it in &rc.items {
            if let Some(w) = want {
                if !w.is_empty() {
                    if let Some(p) = &it.plugin {
                        if p.as_slice() != w.as_bytes() {
                            continue;
                        }
                    }
                }
            }
            if !first {
                out.push(b',');
            }
            first = false;
            out.push(b'{');
            push_key(&mut out, "name");
            push_json_str(&mut out, it.name.as_deref().unwrap_or(b""));
            out.push(b',');
            push_key(&mut out, "loadKey");
            push_json_str(&mut out, it.load_key.as_deref().unwrap_or(b""));
            out.extend_from_slice(format!(",\"flags\":{}", it.flags).as_bytes());
            out.push(b',');
            push_key(&mut out, "plugin");
            push_json_str(&mut out, it.plugin.as_deref().unwrap_or(b""));
            out.push(b'}');
        }
        out.extend_from_slice(b"]}");
        write_json_line(&out);
    }

    fn op_load_preset(&mut self, req: &Json) {
        if self.plugin.is_null() {
            write_err("NOT_LOADED", "no plugin loaded");
            return;
        }
        let ext = self.get_ext_id(CLAP_EXT_PRESET_LOAD) as *const ClapPluginPresetLoad;
        if ext.is_null() {
            write_err("UNSUPPORTED", "no preset-load extension");
            return;
        }
        let ext = unsafe { &*ext };
        let Some(from_location) = ext.from_location else {
            write_err("UNSUPPORTED", "no preset-load extension");
            return;
        };
        let Some(key) = jstr(req, "loadKey") else {
            write_err("BAD_REQUEST", "missing loadKey");
            return;
        };
        let kind = jnum(req, "kind", 1.0) as u32;
        let loc = jstr(req, "location");
        let ckey = json_cstring(key);
        let cloc = loc.map(json_cstring);
        let loc_ptr = match &cloc {
            Some(c) => c.as_ptr(),
            None => std::ptr::null(),
        };
        let ok = unsafe { from_location(self.plugin, kind, loc_ptr, ckey.as_ptr()) != 0 };
        if !ok {
            write_err("STATE_FAILED", "preset load failed");
            return;
        }
        write_json_line(b"{\"ok\":true}");
    }

    /// Returns false when the binary stream hit EOF mid-frame (host should exit).
    fn op_shm_attach(&mut self, req: &Json) {
        let Some(path) = jstr(req, "path") else {
            write_err("BAD_REQUEST", "missing shm path");
            return;
        };
        // B6: containment — only a plain basename inside stateDir may be
        // opened (matching read_state_file/write_state_file; no arbitrary or
        // traversal paths). The worker sends the basename.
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

    fn op_process<R: BufRead>(&mut self, req: &Json, reader: &mut Reader<R>) -> bool {
        self.op_process_inner(req, Some(reader), false)
    }

    fn op_process_shm(&mut self, req: &Json) -> bool {
        // No pipe audio: input/output ride the mapping (B6 minor #2: no dummy
        // 64 KiB BufReader allocated per audio block).
        self.op_process_inner::<std::io::BufReader<std::io::Stdin>>(req, None, true)
    }

    fn op_process_inner<R: BufRead>(&mut self, req: &Json, reader: Option<&mut Reader<R>>, shm: bool) -> bool {
        if self.plugin.is_null() || !self.active {
            if !shm { if let Some(r) = reader { Self::drain_audio(r); } }
            write_err("NOT_ACTIVE", "plugin not active");
            return true;
        }
        let frames = jnum(req, "frames", 0.0) as u32;
        if frames < 1 || frames > self.max_frames || frames as usize > MAX_FRAMES_CAP {
            if !shm { if let Some(r) = reader { Self::drain_audio(r); } }
            write_err("BAD_REQUEST", "invalid frame count");
            return true;
        }
        let sc = jnum(req, "sc", 0.0) != 0.0;
        let nout_d = jnum(req, "outBuses", 1.0);
        if (sc && self.audio_in_ports < 2)
            || !(nout_d >= 1.0 && nout_d <= self.audio_out_ports as f64)
        {
            if !shm { if let Some(r) = reader { Self::drain_audio(r); } }
            write_err("BAD_REQUEST", "invalid audio bus request");
            return true;
        }
        // B6: SHM pairs hold at most SHM_PAIR_FRAMES over at most SHM_MAX_PAIRS
        // buses. Reject up front — never index the mapping out of bounds.
        if shm && (frames as usize > SHM_PAIR_FRAMES || nout_d as usize > SHM_MAX_PAIRS) {
            write_err("BAD_REQUEST", "shm block exceeds mapping");
            return true;
        }
        let nout = nout_d as u32;
        let mf = self.max_frames as usize;
        let base = self.pool.as_mut_ptr();
        let mut in_ptrs = [[std::ptr::null_mut::<f32>(); 2]; MAX_IN_BUSES];
        let mut out_ptrs = [[std::ptr::null_mut::<f32>(); 2]; MAX_OUT_BUSES];
        for b in 0..MAX_IN_BUSES {
            in_ptrs[b][0] = unsafe { base.add((2 * b) * mf) };
            in_ptrs[b][1] = unsafe { base.add((2 * b + 1) * mf) };
        }
        for b in 0..MAX_OUT_BUSES {
            out_ptrs[b][0] = unsafe { base.add((2 * MAX_IN_BUSES + 2 * b) * mf) };
            out_ptrs[b][1] = unsafe { base.add((2 * MAX_IN_BUSES + 2 * b + 1) * mf) };
        }
        let frames_usize = frames as usize;
        if shm {
            if self.shm.is_none() {
                write_err("SHM_UNAVAILABLE", "shm not attached");
                return true;
            }
            // Copy in: pair 0 = main, pair 1 = sidechain (when requested).
            // B6: checked slices only (None => BAD_REQUEST, never UB).
            let map = self.shm.as_ref().unwrap();
            let mut ok = true;
            unsafe {
                for ch in 0..2 {
                    let dst = std::slice::from_raw_parts_mut(in_ptrs[0][ch], frames_usize);
                    match map.channel(0, ch, frames_usize) {
                        Some(src) => dst.copy_from_slice(src),
                        None => { ok = false; break; }
                    }
                }
                if ok && sc {
                    for ch in 0..2 {
                        let dst = std::slice::from_raw_parts_mut(in_ptrs[1][ch], frames_usize);
                        match map.channel(1, ch, frames_usize) {
                            Some(src) => dst.copy_from_slice(src),
                            None => { ok = false; break; }
                        }
                    }
                } else if ok && self.audio_in_ports >= 2 {
                    for ch in 0..2 {
                        let s = std::slice::from_raw_parts_mut(in_ptrs[1][ch], frames_usize);
                        s.fill(0.0);
                    }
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
            if len as usize <= MAX_FRAMES_CAP * 8 * MAX_IN_BUSES {
                let mut tmp = vec![0u8; len as usize];
                let _ = reader.read_exact(&mut tmp);
            }
            write_err("BAD_REQUEST", "bad audio frame length");
            return true;
        }
        unsafe {
            let s = std::slice::from_raw_parts_mut(in_ptrs[0][0], frames_usize);
            if !read_f32_slice(s, reader) { return false; }
            let s = std::slice::from_raw_parts_mut(in_ptrs[0][1], frames_usize);
            if !read_f32_slice(s, reader) { return false; }
            if sc {
                let s = std::slice::from_raw_parts_mut(in_ptrs[1][0], frames_usize);
                if !read_f32_slice(s, reader) { return false; }
                let s = std::slice::from_raw_parts_mut(in_ptrs[1][1], frames_usize);
                if !read_f32_slice(s, reader) { return false; }
            } else if self.audio_in_ports >= 2 {
                let s = std::slice::from_raw_parts_mut(in_ptrs[1][0], frames_usize);
                s.fill(0.0);
                let s = std::slice::from_raw_parts_mut(in_ptrs[1][1], frames_usize);
                s.fill(0.0);
            }
        }
        }

        let params_req = req.get("params");
        let evs_req = req.get("events");
        let param_events_req = req.get("paramEvents");
        fn arr_len(v: Option<&Json>) -> usize {
            match v {
                Some(Json::Arr(a)) => a.len(),
                _ => 0,
            }
        }
        let incoming = arr_len(evs_req) + arr_len(params_req) + arr_len(param_events_req);
        if incoming > MAX_REQUEST_EVENTS {
            write_err("PLUGIN_EVENT_LIMIT", "too many input events in process request");
            return true;
        }
        if let Some(Json::Arr(items)) = params_req {
            for p in items {
                if !matches!(p, Json::Obj(_)) { continue; }
                let pid = jnum(p, "id", -1.0);
                let val = jnum(p, "value", 0.0);
                if pid >= 0.0 {
                    self.apply_param(pid as u32, val);
                }
            }
        }

        let mut events: Vec<ClapEvent> = Vec::new();
        let block_start = self.clock;
        let block_end = block_start + frames as i64;
        let old_offs = std::mem::take(&mut self.offs);
        let mut keep: Vec<PendingOff> = Vec::with_capacity(old_offs.len());
        for po in old_offs {
            if po.time < block_end {
                if events.len() < MAX_EVENTS {
                    let mut ev: ClapEvent = unsafe { std::mem::zeroed() };
                    unsafe {
                        ev.note.header.size = std::mem::size_of::<ClapEventNote>() as u32;
                        ev.note.header.kind = CLAP_EVENT_NOTE_OFF;
                        let t = (po.time - block_start).max(0);
                        ev.note.header.time = t as u32;
                        ev.note.note_id = po.note_id;
                        ev.note.port_index = 0;
                        ev.note.channel = 0;
                        ev.note.key = po.key;
                        ev.note.velocity = po.velocity;
                    }
                    events.push(ev);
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
                if is_cc {
                    let mut cc = jnum(e, "cc", 0.0);
                    let mut val = jnum(e, "value", 0.0);
                    if cc < 0.0 { cc = 0.0; }
                    if cc > 127.0 { cc = 127.0; }
                    if val < 0.0 { val = 0.0; }
                    if val > 127.0 { val = 127.0; }
                    if events.len() < MAX_EVENTS {
                        let mut ev: ClapEvent = unsafe { std::mem::zeroed() };
                        unsafe {
                            ev.midi.header.size = std::mem::size_of::<ClapEventMidi>() as u32;
                            ev.midi.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
                            ev.midi.header.kind = CLAP_EVENT_MIDI;
                            ev.midi.header.time = off as u32;
                            ev.midi.port_index = 0;
                            ev.midi.data = [0xB0, cc as u8, val as u8];
                        }
                        events.push(ev);
                    }
                    continue;
                }
                if is_bend {
                    let mut semis = jnum(e, "pitchBend", 0.0);
                    if semis < -12.0 { semis = -12.0; }
                    if semis > 12.0 { semis = 12.0; }
                    let v14 = llround((semis + 12.0) * 16383.0 / 24.0) as i32;
                    if events.len() < MAX_EVENTS {
                        let mut ev: ClapEvent = unsafe { std::mem::zeroed() };
                        unsafe {
                            ev.midi.header.size = std::mem::size_of::<ClapEventMidi>() as u32;
                            ev.midi.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
                            ev.midi.header.kind = CLAP_EVENT_MIDI;
                            ev.midi.header.time = off as u32;
                            ev.midi.port_index = 0;
                            ev.midi.data = [0xE0, (v14 & 0x7F) as u8, ((v14 >> 7) & 0x7F) as u8];
                        }
                        events.push(ev);
                    }
                    continue;
                }
                if let Some(xname) = jstr(e, "noteExpr") {
                    let mut xkey = jnum(e, "pitch", 60.0) as i32;
                    if xkey < 0 { xkey = 0; }
                    if xkey > 127 { xkey = 127; }
                    let mut xv = jnum(e, "value", 0.0);
                    let xid = match xname {
                        "tuning" => {
                            xid_clamp(&mut xv, -120.0, 120.0);
                            CLAP_NOTE_EXPRESSION_TUNING
                        }
                        "pan" => {
                            xid_clamp(&mut xv, -1.0, 1.0);
                            xv = (xv + 1.0) * 0.5;
                            CLAP_NOTE_EXPRESSION_PAN
                        }
                        "pressure" => {
                            xid_clamp(&mut xv, 0.0, 1.0);
                            CLAP_NOTE_EXPRESSION_PRESSURE
                        }
                        "brightness" => {
                            xid_clamp(&mut xv, 0.0, 1.0);
                            CLAP_NOTE_EXPRESSION_BRIGHTNESS
                        }
                        "volume" => {
                            xid_clamp(&mut xv, 0.0, 4.0);
                            CLAP_NOTE_EXPRESSION_VOLUME
                        }
                        _ => {
                            write_err("BAD_REQUEST", "unknown note expression");
                            return true;
                        }
                    };
                    if events.len() < MAX_EVENTS {
                        let mut ev: ClapEvent = unsafe { std::mem::zeroed() };
                        unsafe {
                            ev.expr.header.size = std::mem::size_of::<ClapEventNoteExpression>() as u32;
                            ev.expr.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
                            ev.expr.header.kind = CLAP_EVENT_NOTE_EXPRESSION;
                            ev.expr.header.time = off as u32;
                            ev.expr.expression_id = xid;
                            ev.expr.note_id = self.last_note_id[xkey as usize];
                            ev.expr.port_index = 0;
                            ev.expr.channel = 0;
                            ev.expr.key = xkey as i16;
                            ev.expr.value = xv;
                        }
                        events.push(ev);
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
                if events.len() < MAX_EVENTS {
                    let mut ev: ClapEvent = unsafe { std::mem::zeroed() };
                    unsafe {
                        ev.note.header.size = std::mem::size_of::<ClapEventNote>() as u32;
                        ev.note.header.kind = if is_off { CLAP_EVENT_NOTE_OFF } else { CLAP_EVENT_NOTE_ON };
                        ev.note.header.time = off as u32;
                        ev.note.note_id = note_id;
                        ev.note.port_index = 0;
                        ev.note.channel = 0;
                        ev.note.key = key as i16;
                        ev.note.velocity = vel;
                    }
                    events.push(ev);
                    if !is_off {
                        let dur = jnum(e, "durationFrames", -1.0);
                        if dur >= 0.0 {
                            let max_dur = (if self.sample_rate > 0.0 { self.sample_rate } else { 48000.0 })
                                * MAX_NOTE_DURATION_SECONDS;
                            if !dur.is_finite() || dur > max_dur {
                                write_err("BAD_REQUEST", "note duration exceeds render limit");
                                return true;
                            }
                            let abs = block_start as f64 + off + dur;
                            let abs_time = llround(abs);
                            if abs_time < block_end {
                                if events.len() < MAX_EVENTS {
                                    let mut offev: ClapEvent = unsafe { std::mem::zeroed() };
                                    let mut t = abs_time - block_start;
                                    if t < 0 { t = 0; }
                                    if t >= frames as i64 { t = frames as i64 - 1; }
                                    unsafe {
                                        offev.note.header.size = std::mem::size_of::<ClapEventNote>() as u32;
                                        offev.note.header.kind = CLAP_EVENT_NOTE_OFF;
                                        offev.note.header.time = t as u32;
                                        offev.note.note_id = note_id;
                                        offev.note.port_index = 0;
                                        offev.note.channel = 0;
                                        offev.note.key = key as i16;
                                        offev.note.velocity = 0.0;
                                    }
                                    events.push(offev);
                                }
                            } else {
                                if self.offs.len() >= MAX_PENDING_OFFS {
                                    write_err("PLUGIN_EVENT_LIMIT", "too many outstanding note-offs");
                                    return true;
                                }
                                self.offs.push(PendingOff {
                                    time: abs_time,
                                    key: key as i16,
                                    velocity: 0.0,
                                    note_id,
                                });
                            }
                        }
                    }
                }
            }
        }
        if let Some(Json::Arr(items)) = param_events_req {
            for p in items {
                if !matches!(p, Json::Obj(_)) { continue; }
                let pid = jnum(p, "id", -1.0);
                let val = jnum(p, "value", 0.0);
                let mut off = jnum(p, "offset", 0.0);
                if pid < 0.0 { continue; }
                if !(off >= 0.0) { off = 0.0; }
                if off >= frames as f64 { off = frames as f64 - 1.0; }
                let mut t = llround(off) as u32;
                if t >= frames { t = frames - 1; }
                if events.len() >= MAX_EVENTS {
                    write_err("BAD_REQUEST", "too many events in block");
                    return true;
                }
                let mut ev: ClapEvent = unsafe { std::mem::zeroed() };
                unsafe {
                    ev.param.header.size = std::mem::size_of::<ClapEventParamValue>() as u32;
                    ev.param.header.time = t;
                    ev.param.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
                    ev.param.header.kind = CLAP_EVENT_PARAM_VALUE;
                    ev.param.param_id = pid as u32;
                    ev.param.cookie = std::ptr::null_mut();
                    ev.param.note_id = -1;
                    ev.param.port_index = -1;
                    ev.param.channel = -1;
                    ev.param.key = -1;
                    ev.param.value = val;
                }
                events.push(ev);
            }
        }
        if events.len() > 1 {
            events.sort_by_key(|e| {
                let h = unsafe { e.hdr };
                (h.time, h.kind)
            });
        }

        let mut in_list = EvList {
            iface: ClapInputEvents { ctx: std::ptr::null_mut(), size: Some(evlist_size), get: Some(evlist_get) },
            evs: events.as_ptr(),
            count: events.len() as u32,
        };
        in_list.iface.ctx = &mut in_list as *mut EvList as *mut c_void;
        let mut out_list = OutList {
            iface: ClapOutputEvents { ctx: std::ptr::null_mut(), try_push: Some(outlist_push) },
            count: 0,
        };
        out_list.iface.ctx = &mut out_list as *mut OutList as *mut c_void;

        let n_in = (self.audio_in_ports as usize).min(MAX_IN_BUSES);
        let n_out = (self.audio_out_ports as usize).min(MAX_OUT_BUSES);
        let mut abuf_in: [ClapAudioBuffer; MAX_IN_BUSES] = unsafe { std::mem::zeroed() };
        let mut abuf_out: [ClapAudioBuffer; MAX_OUT_BUSES] = unsafe { std::mem::zeroed() };
        for b in 0..n_in {
            abuf_in[b].data32 = in_ptrs[b].as_mut_ptr();
            abuf_in[b].channel_count = self.in_ch[b];
        }
        for b in 0..n_out {
            abuf_out[b].data32 = out_ptrs[b].as_mut_ptr();
            abuf_out[b].channel_count = self.out_ch[b];
            unsafe {
                let l = std::slice::from_raw_parts_mut(out_ptrs[b][0], frames_usize);
                l.fill(0.0);
                let r = std::slice::from_raw_parts_mut(out_ptrs[b][1], frames_usize);
                r.fill(0.0);
            }
        }

        if let Some(tr_req) = req.get("transport") {
            if matches!(tr_req, Json::Obj(_)) {
                let bpm = jnum(tr_req, "bpm", 0.0);
                if bpm > 0.0 { self.tr.tempo = bpm; }
                self.tr.song_pos_beats = llround(jnum(tr_req, "songPosBeats", 0.0) * CLAP_BEATTIME_FACTOR as f64);
                self.tr.song_pos_seconds = llround(jnum(tr_req, "songPosSeconds", 0.0) * CLAP_SECTIME_FACTOR as f64);
                self.tr.bar_start = llround(jnum(tr_req, "barStartBeats", 0.0) * CLAP_BEATTIME_FACTOR as f64);
                self.tr.bar_number = llround(jnum(tr_req, "barNumber", 0.0)) as i32;
                let tn = jnum(tr_req, "tsigNum", 0.0);
                let td = jnum(tr_req, "tsigDenom", 0.0);
                if tn > 0.0 && td > 0.0 {
                    self.tr.tsig_num = tn as u16;
                    self.tr.tsig_denom = td as u16;
                }
                self.tr_playing = jbool(tr_req, "playing", false);
            }
        }
        self.tr.flags = CLAP_TRANSPORT_HAS_TEMPO
            | CLAP_TRANSPORT_HAS_BEATS_TIMELINE
            | CLAP_TRANSPORT_HAS_SECONDS_TIMELINE
            | CLAP_TRANSPORT_HAS_TIME_SIGNATURE;
        if self.tr_playing {
            self.tr.flags |= CLAP_TRANSPORT_IS_PLAYING;
        }

        let tr_ptr: *const ClapEventTransport = &self.tr as *const _;
        let proc = ClapProcess {
            steady_time: block_start,
            frames_count: frames,
            transport: tr_ptr,
            audio_inputs: if n_in > 0 { abuf_in.as_ptr() } else { std::ptr::null() },
            audio_outputs: if n_out > 0 { abuf_out.as_mut_ptr() } else { std::ptr::null_mut() },
            audio_inputs_count: n_in as u32,
            audio_outputs_count: n_out as u32,
            in_events: &in_list.iface as *const ClapInputEvents,
            out_events: &out_list.iface as *const ClapOutputEvents,
        };
        let pl = unsafe { &*self.plugin };
        let st = match pl.process {
            Some(f) => unsafe { f(self.plugin, &proc as *const ClapProcess) },
            None => CLAP_PROCESS_ERROR,
        };
        self.clock += frames as i64;
        if st == CLAP_PROCESS_ERROR {
            write_err("PROCESS_FAILED", "plugin process returned error");
            return true;
        }
        if shm {
            // Copy out into the mapping; only the JSON line crosses the pipe.
            let map = self.shm.as_mut().unwrap();
            let mut ok = true;
            unsafe {
                for b in 0..nout as usize {
                    if self.out_ch[b] == 1 {
                        std::ptr::copy_nonoverlapping(out_ptrs[b][0], out_ptrs[b][1], frames_usize);
                    }
                    for ch in 0..2 {
                        let src = std::slice::from_raw_parts(out_ptrs[b][ch], frames_usize);
                        match map.channel_mut(b, ch, frames_usize) {
                            Some(dst) => dst.copy_from_slice(src),
                            None => { ok = false; break; }
                        }
                    }
                    if !ok { break; }
                }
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
        let olen = frames.wrapping_mul(8).wrapping_mul(nout);
        out.extend_from_slice(&olen.to_le_bytes());
        for b in 0..nout as usize {
            unsafe {
                if self.out_ch[b] == 1 {
                    std::ptr::copy_nonoverlapping(out_ptrs[b][0], out_ptrs[b][1], frames_usize);
                }
                let l = std::slice::from_raw_parts(out_ptrs[b][0], frames_usize);
                let r = std::slice::from_raw_parts(out_ptrs[b][1], frames_usize);
                write_f32_slice(&mut out, l);
                write_f32_slice(&mut out, r);
            }
        }
        write_bytes(&out);
        true
    }
}

fn xid_clamp(v: &mut f64, lo: f64, hi: f64) {
    if *v < lo { *v = lo; }
    if *v > hi { *v = hi; }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sparse_port_and_parameter_lists_are_valid_json() {
        unsafe extern "C" fn port(_: *const ClapPlugin, i: u32, _: u8, info: *mut ClapAudioPortInfo) -> u8 {
            if i == 0 { return 0; }
            unsafe { (*info).id = 11; }
            1
        }
        unsafe extern "C" fn param(_: *const ClapPlugin, i: u32, info: *mut ClapParamInfo) -> u8 {
            if i == 0 { return 0; }
            unsafe { (*info).id = 17; }
            1
        }
        unsafe extern "C" fn ports(_: *const ClapPlugin, _: u8) -> u32 { 2 }
        unsafe extern "C" fn params(_: *const ClapPlugin) -> u32 { 2 }
        let plugin: ClapPlugin = unsafe { std::mem::zeroed() };
        let audio = ClapPluginAudioPorts { count: Some(ports), get: Some(port) };
        let parameters = ClapPluginParams {
            count: Some(params), get_info: Some(param), get_value: None,
            value_to_text: None, text_to_value: None, flush: None,
        };
        let mut host = HostState::new();
        host.plugin = &plugin;
        host.audio_ports = &audio;
        host.params = &parameters;
        let mut out = Vec::new();
        host.print_bus_list(&mut out, true, 1);
        assert!(matches!(parse_json_line(&out), Some(Json::Arr(items)) if items.len() == 1));
        out.clear();
        host.print_params(&mut out);
        assert!(matches!(parse_json_line(&out), Some(Json::Arr(items)) if items.len() == 1));
    }

    #[test]
    fn parameter_units_can_be_multibyte() {
        assert_eq!(parse_double_prefix("12 µs"), Some(12.0));
        assert_eq!(parse_double_prefix(" -1.25e2 音"), Some(-125.0));
        assert_eq!(parse_double_prefix("音"), None);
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
            "list_presets" => host.op_list_presets(&req),
            "load_preset" => host.op_load_preset(&req),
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
