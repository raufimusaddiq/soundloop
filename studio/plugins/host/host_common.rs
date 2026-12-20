// host_common.rs — Cargo-free, pure-std protocol plumbing shared by the CLAP
// and VST3 hosts: bounded newline JSON, base64, binary frame I/O, private
// state-file transfer and an RAII dynamic library handle.
#![allow(dead_code)]

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};

pub const MAX_STATE: usize = 64 * 1024 * 1024;
pub const STATE_INLINE_MAX: usize = 256 * 1024;
pub const MAX_STATE_B64: usize = 4 * ((STATE_INLINE_MAX + 2) / 3);
pub const MAX_LINE: usize = MAX_STATE_B64 + 64 * 1024;
pub const MAX_PENDING_OFFS: usize = 4096;
pub const MAX_REQUEST_EVENTS: usize = 1024;
pub const MAX_EVENTS: usize = MAX_PENDING_OFFS + 2 * MAX_REQUEST_EVENTS;
pub const MAX_FRAMES_CAP: usize = 65536;
pub const MAX_NOTE_DURATION_SECONDS: f64 = 600.0;
pub const MAX_DEPTH: usize = 16;

#[cfg(windows)]
mod win {
    use std::ffi::{c_char, c_int, c_void};

    pub const SEM_FAILCRITICALERRORS: u32 = 0x0001;
    pub const SEM_NOGPFAULTERRORBOX: u32 = 0x0002;
    pub const SEM_NOOPENFILEERRORBOX: u32 = 0x8000;
    pub const FORMAT_MESSAGE_FROM_SYSTEM: u32 = 0x1000;
    pub const FORMAT_MESSAGE_IGNORE_INSERTS: u32 = 0x0200;
    pub const LANG_NEUTRAL_SUBLANG_DEFAULT: u32 = 0x0400;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn SetErrorMode(mode: u32) -> u32;
        pub fn LoadLibraryW(name: *const u16) -> *mut c_void;
        pub fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
        pub fn FreeLibrary(module: *mut c_void) -> i32;
        pub fn GetLastError() -> u32;
        pub fn FormatMessageW(
            flags: u32,
            source: *const c_void,
            message_id: u32,
            language_id: u32,
            buffer: *mut u16,
            size: u32,
            args: *const *const c_void,
        ) -> u32;
        pub fn CreateFileW(
            name: *const u16,
            access: u32,
            share: u32,
            security: *mut c_void,
            creation: u32,
            flags: u32,
            template: *mut c_void,
        ) -> *mut c_void;
        pub fn CreateFileMappingW(
            file: *mut c_void,
            attributes: *mut c_void,
            protect: u32,
            max_hi: u32,
            max_lo: u32,
            name: *const u16,
        ) -> *mut c_void;
        pub fn MapViewOfFile(file_mapping: *mut c_void, access: u32, off_hi: u32, off_lo: u32, bytes: u64) -> *mut c_void;
        pub fn UnmapViewOfFile(addr: *const c_void) -> i32;
        pub fn CloseHandle(handle: *mut c_void) -> i32;
    }

    pub const INVALID_HANDLE_VALUE: *mut c_void = usize::MAX as *mut c_void;

    unsafe extern "C" {
        fn _setmode(fd: c_int, mode: c_int) -> c_int;
        fn _set_abort_behavior(flags: u32, mask: u32) -> u32;
    }

    pub fn init_runtime() {
        unsafe {
            SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
            _set_abort_behavior(0, 0x1 | 0x2);
            _setmode(0, 0x8000);
            _setmode(1, 0x8000);
        }
    }

    pub fn last_error_message(code: u32) -> String {
        let mut buf = [0u16; 192];
        let n = unsafe {
            FormatMessageW(
                FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
                std::ptr::null(),
                code,
                LANG_NEUTRAL_SUBLANG_DEFAULT,
                buf.as_mut_ptr(),
                (buf.len() - 1) as u32,
                std::ptr::null(),
            )
        };
        let mut end = n as usize;
        while end > 0 {
            let c = buf[end - 1];
            if c == b'\r' as u16 || c == b'\n' as u16 || c == b' ' as u16 {
                end -= 1;
            } else {
                break;
            }
        }
        String::from_utf16_lossy(&buf[..end])
    }
}

#[cfg(not(windows))]
mod unix {
    pub fn init_runtime() {}
}

#[cfg(windows)]
pub use win::init_runtime;
#[cfg(not(windows))]
pub use unix::init_runtime;

/// Raw binary stdio on Windows, safe handles on POSIX.
pub fn init_stdio() {
    init_runtime();
}

/// A loaded dynamic library. Drop always unloads it.
pub struct Library {
    handle: *mut c_void,
}

unsafe impl Send for Library {}

impl Library {
    pub fn load(path: &Path) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            let handle = unsafe { win::LoadLibraryW(wide.as_ptr()) };
            if handle.is_null() {
                let code = unsafe { win::GetLastError() };
                let msg = win::last_error_message(code);
                return Err(if msg.is_empty() {
                    format!("LoadLibrary failed: code {}", code)
                } else {
                    format!("LoadLibrary failed: {} (code {})", msg, code)
                });
            }
            Ok(Library { handle })
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::ffi::OsStrExt;
            let name = CString::new(path.as_os_str().as_bytes())
                .map_err(|_| "dlopen failed: invalid path".to_string())?;
            let handle = unsafe { dlopen(name.as_ptr(), RTLD_NOW | RTLD_LOCAL) };
            if handle.is_null() {
                let msg = unsafe {
                    let p = dlerror();
                    if p.is_null() {
                        "unknown error".to_string()
                    } else {
                        CStr::from_ptr(p).to_string_lossy().into_owned()
                    }
                };
                return Err(format!("dlopen failed: {}", msg));
            }
            Ok(Library { handle })
        }
    }

    pub fn raw_handle(&self) -> *mut c_void {
        self.handle
    }

    pub fn symbol(&self, name: &str) -> Option<*const c_void> {
        let Ok(cname) = CString::new(name) else { return None };
        #[cfg(windows)]
        {
            let p = unsafe { win::GetProcAddress(self.handle, cname.as_ptr()) };
            if p.is_null() { None } else { Some(p as *const c_void) }
        }
        #[cfg(not(windows))]
        {
            let p = unsafe { dlsym(self.handle, cname.as_ptr()) };
            if p.is_null() { None } else { Some(p as *const c_void) }
        }
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        if self.handle.is_null() {
            return;
        }
        #[cfg(windows)]
        unsafe {
            win::FreeLibrary(self.handle);
        }
        #[cfg(not(windows))]
        unsafe {
            dlclose(self.handle);
        }
        self.handle = std::ptr::null_mut();
    }
}

#[cfg(not(windows))]
#[cfg_attr(target_os = "linux", link(name = "dl"))]
unsafe extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlclose(handle: *mut c_void) -> c_int;
    fn dlerror() -> *mut c_char;
}

#[cfg(target_os = "macos")]
const RTLD_NOW: c_int = 0x2;
#[cfg(target_os = "macos")]
const RTLD_LOCAL: c_int = 0x4;
#[cfg(not(target_os = "macos"))]
const RTLD_NOW: c_int = 2;
#[cfg(not(target_os = "macos"))]
const RTLD_LOCAL: c_int = 0;

// ---- bounded JSON ---------------------------------------------------------

#[derive(Clone, Debug)]
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    pub fn get(&self, key: &str) -> Option<&Json> {
        let Json::Obj(pairs) = self else { return None };
        pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    pub fn as_str(&self) -> Option<&str> {
        match self { Json::Str(s) => Some(s), _ => None }
    }
    pub fn as_f64(&self) -> Option<f64> {
        match self { Json::Num(v) => Some(*v), _ => None }
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self { Json::Bool(v) => Some(*v), _ => None }
    }
    pub fn as_arr(&self) -> Option<&[Json]> {
        match self { Json::Arr(v) => Some(v), _ => None }
    }
}

pub fn jstr<'a>(obj: &'a Json, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(Json::as_str)
}
pub fn jnum(obj: &Json, key: &str, default: f64) -> f64 {
    obj.get(key).and_then(Json::as_f64).unwrap_or(default)
}
pub fn jbool(obj: &Json, key: &str, default: bool) -> bool {
    obj.get(key).and_then(Json::as_bool).unwrap_or(default)
}

fn skip_ws(p: &mut usize, b: &[u8]) {
    while *p < b.len() && matches!(b[*p], b' ' | b'\t' | b'\r' | b'\n') {
        *p += 1;
    }
}

fn hex_unit(p: &mut usize, b: &[u8]) -> Result<u16, ()> {
    let digits = b.get(*p..*p + 4).ok_or(())?;
    let mut unit = 0;
    for &digit in digits {
        unit = (unit << 4) | (digit as char).to_digit(16).ok_or(())? as u16;
    }
    *p += 4;
    Ok(unit)
}

fn parse_string(p: &mut usize, b: &[u8]) -> Result<String, ()> {
    if *p >= b.len() || b[*p] != b'"' {
        return Err(());
    }
    *p += 1;
    let mut out: Vec<u8> = Vec::new();
    while *p < b.len() {
        let c = b[*p];
        *p += 1;
        if c == b'"' {
            let s = std::str::from_utf8(&out).map_err(|_| ())?;
            return Ok(s.to_string());
        }
        if c == b'\\' {
            if *p >= b.len() {
                return Err(());
            }
            let e = b[*p];
            *p += 1;
            let v = match e {
                b'"' => b'"',
                b'\\' => b'\\',
                b'/' => b'/',
                b'b' => 0x08,
                b'f' => 0x0c,
                b'n' => b'\n',
                b'r' => b'\r',
                b't' => b'\t',
                b'u' => {
                    let first = hex_unit(p, b)?;
                    let ch = if (0xd800..=0xdbff).contains(&first) {
                        if !b[*p..].starts_with(br"\u") { return Err(()); }
                        *p += 2;
                        let second = hex_unit(p, b)?;
                        char::decode_utf16([first, second]).next().ok_or(())?.map_err(|_| ())?
                    } else {
                        char::from_u32(first as u32).ok_or(())?
                    };
                    if out.len() + ch.len_utf8() > MAX_LINE { return Err(()); }
                    out.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
                    continue;
                }
                _ => return Err(()),
            };
            if out.len() >= MAX_LINE {
                return Err(());
            }
            out.push(v);
            continue;
        }
        if c < 0x20 {
            return Err(());
        }
        if out.len() >= MAX_LINE {
            return Err(());
        }
        out.push(c);
    }
    Err(())
}

#[test]
fn escaped_plugin_paths_preserve_unicode() {
    let req = parse_json_line(br#"{"path":"\u97f3\u697d/\ud83c\udfb5.clap"}"#).unwrap();
    assert_eq!(jstr(&req, "path"), Some("音楽/🎵.clap"));
    for bad in [r#""\ud800""#, r#""\ud800\u0061""#, r#""\udc00""#, r#""\u+123""#] {
        assert!(parse_json_line(bad.as_bytes()).is_none());
    }
}

fn parse_number(p: &mut usize, b: &[u8]) -> Result<Json, ()> {
    let start = *p;
    let mut len = 0usize;
    while start + len < b.len()
        && len < 64
        && matches!(b[start + len],
            b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
    {
        len += 1;
    }
    if len == 0 || len >= 64 {
        return Err(());
    }
    let tok = std::str::from_utf8(&b[start..start + len]).map_err(|_| ())?;
    let v: f64 = tok.parse().map_err(|_| ())?;
    if !v.is_finite() {
        return Err(());
    }
    *p = start + len;
    Ok(Json::Num(v))
}

fn parse_value(p: &mut usize, b: &[u8], depth: usize) -> Result<Json, ()> {
    if depth > MAX_DEPTH {
        return Err(());
    }
    skip_ws(p, b);
    if *p >= b.len() {
        return Err(());
    }
    let c = b[*p];
    if c == b'{' {
        *p += 1;
        let mut pairs: Vec<(String, Json)> = Vec::new();
        skip_ws(p, b);
        if *p < b.len() && b[*p] == b'}' {
            *p += 1;
            return Ok(Json::Obj(pairs));
        }
        loop {
            skip_ws(p, b);
            let key = parse_string(p, b)?;
            skip_ws(p, b);
            if *p >= b.len() || b[*p] != b':' {
                return Err(());
            }
            *p += 1;
            let val = parse_value(p, b, depth + 1)?;
            if pairs.len() >= 1024 {
                return Err(());
            }
            pairs.push((key, val));
            skip_ws(p, b);
            if *p < b.len() && b[*p] == b',' {
                *p += 1;
                continue;
            }
            if *p < b.len() && b[*p] == b'}' {
                *p += 1;
                return Ok(Json::Obj(pairs));
            }
            return Err(());
        }
    }
    if c == b'[' {
        *p += 1;
        let mut items: Vec<Json> = Vec::new();
        skip_ws(p, b);
        if *p < b.len() && b[*p] == b']' {
            *p += 1;
            return Ok(Json::Arr(items));
        }
        loop {
            let val = parse_value(p, b, depth + 1)?;
            if items.len() >= 4096 {
                return Err(());
            }
            items.push(val);
            skip_ws(p, b);
            if *p < b.len() && b[*p] == b',' {
                *p += 1;
                continue;
            }
            if *p < b.len() && b[*p] == b']' {
                *p += 1;
                return Ok(Json::Arr(items));
            }
            return Err(());
        }
    }
    if c == b'"' {
        return Ok(Json::Str(parse_string(p, b)?));
    }
    if b.len() - *p >= 4 && &b[*p..*p + 4] == b"true" {
        *p += 4;
        return Ok(Json::Bool(true));
    }
    if b.len() - *p >= 5 && &b[*p..*p + 5] == b"false" {
        *p += 5;
        return Ok(Json::Bool(false));
    }
    if b.len() - *p >= 4 && &b[*p..*p + 4] == b"null" {
        *p += 4;
        return Ok(Json::Null);
    }
    if c == b'-' || c.is_ascii_digit() {
        return parse_number(p, b);
    }
    Err(())
}

/// Parse one complete JSON value; trailing non-whitespace is invalid.
pub fn parse_json_line(b: &[u8]) -> Option<Json> {
    let mut p = 0usize;
    let v = parse_value(&mut p, b, 0).ok()?;
    skip_ws(&mut p, b);
    if p == b.len() { Some(v) } else { None }
}

// ---- JSON output ----------------------------------------------------------

pub fn push_json_str(out: &mut Vec<u8>, s: &[u8]) {
    out.push(b'"');
    for &c in s {
        match c {
            b'"' | b'\\' => {
                out.push(b'\\');
                out.push(c);
            }
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            0x00..=0x1f => {
                let text = format!("\\u{:04x}", c);
                out.extend_from_slice(text.as_bytes());
            }
            _ => out.push(c),
        }
    }
    out.push(b'"');
}

pub fn push_key(out: &mut Vec<u8>, key: &str) {
    push_json_str(out, key.as_bytes());
    out.push(b':');
}

pub fn fmt_f64(v: f64) -> String {
    if !v.is_finite() {
        return "0".to_string();
    }
    format!("{}", v)
}

pub fn push_f64(out: &mut Vec<u8>, v: f64) {
    out.extend_from_slice(fmt_f64(v).as_bytes());
}

pub fn error_line(code: &str, msg: &str) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"{\"ok\":false,\"code\":\"");
    out.extend_from_slice(code.as_bytes());
    out.extend_from_slice(b"\",\"error\":\"");
    for &c in msg.as_bytes() {
        if c == b'"' || c == b'\\' {
            out.push(b'\\');
        }
        if c >= 0x20 {
            out.push(c);
        }
    }
    out.extend_from_slice(b"\"}\n");
    out
}

pub fn write_bytes(bytes: &[u8]) {
    let mut out = io::stdout().lock();
    let _ = out.write_all(bytes);
    let _ = out.flush();
}

pub fn write_json_line(line: &[u8]) {
    let mut v = Vec::with_capacity(line.len() + 1);
    v.extend_from_slice(line);
    v.push(b'\n');
    write_bytes(&v);
}

pub fn write_err(code: &str, msg: &str) {
    write_bytes(&error_line(code, msg));
}

// ---- base64 ---------------------------------------------------------------

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(4 * ((input.len() + 2) / 3));
    let mut i = 0usize;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };
        let v = ((b0 as u32) << 16) | ((b1 as u32) << 8) | b2 as u32;
        out.push(B64[((v >> 18) & 63) as usize] as char);
        out.push(B64[((v >> 12) & 63) as usize] as char);
        out.push(if i + 1 < input.len() { B64[((v >> 6) & 63) as usize] as char } else { '=' });
        out.push(if i + 2 < input.len() { B64[(v & 63) as usize] as char } else { '=' });
        i += 3;
    }
    out
}

fn b64_val(c: u8) -> i32 {
    match c {
        b'A'..=b'Z' => (c - b'A') as i32,
        b'a'..=b'z' => (c - b'a' + 26) as i32,
        b'0'..=b'9' => (c - b'0' + 52) as i32,
        b'+' => 62,
        b'/' => 63,
        _ => -1,
    }
}

pub fn b64_decode(s: &[u8]) -> Option<Vec<u8>> {
    if s.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity((s.len() / 4) * 3);
    let mut i = 0usize;
    while i < s.len() {
        let a = b64_val(s[i]);
        let b = b64_val(s[i + 1]);
        if a < 0 || b < 0 {
            return None;
        }
        let c = if s[i + 2] == b'=' { -1 } else { b64_val(s[i + 2]) };
        let d = if s[i + 3] == b'=' { -1 } else { b64_val(s[i + 3]) };
        let mut v = ((a as u32) << 18) | ((b as u32) << 12);
        if c >= 0 {
            v |= (c as u32) << 6;
        }
        if d >= 0 {
            v |= d as u32;
        }
        out.push((v >> 16) as u8);
        if c >= 0 {
            out.push((v >> 8) as u8);
        }
        if d >= 0 {
            out.push(v as u8);
        }
        i += 4;
    }
    Some(out)
}

// ---- state file transfer --------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub enum StateReadError {
    Unavailable,
    Unreadable,
    TooLarge,
    ShortRead,
}

pub fn state_path(state_dir: Option<&Path>, name: &str) -> Option<PathBuf> {
    let dir = state_dir?;
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || bytes[0] == b'.' {
        return None;
    }
    if !bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_' || *b == b'.') {
        return None;
    }
    Some(dir.join(name))
}

pub fn read_state_file(state_dir: Option<&Path>, name: &str) -> Result<Vec<u8>, StateReadError> {
    let path = state_path(state_dir, name).ok_or(StateReadError::Unavailable)?;
    let mut f = File::open(path).map_err(|_| StateReadError::Unavailable)?;
    let len = f.metadata().map_err(|_| StateReadError::Unreadable)?.len();
    if len > MAX_STATE as u64 {
        return Err(StateReadError::TooLarge);
    }
    let mut buf = vec![0u8; len as usize];
    f.read_exact(&mut buf).map_err(|_| StateReadError::ShortRead)?;
    Ok(buf)
}

pub fn write_state_file(state_dir: Option<&Path>, name: &str, data: &[u8]) -> bool {
    let Some(path) = state_path(state_dir, name) else { return false };
    let Ok(mut f) = File::create(path) else { return false };
    f.write_all(data).is_ok()
}

// ---- binary line/frame reader --------------------------------------------

pub struct Reader<R: BufRead> {
    inner: R,
    line: Vec<u8>,
}

pub enum Line {
    Eof,
    Line(usize),
    TooLong,
}

impl<R: BufRead> Reader<R> {
    pub fn new(inner: R) -> Self {
        Self { inner, line: Vec::with_capacity(4096) }
    }

    pub fn read_line(&mut self) -> Line {
        self.line.clear();
        loop {
            let mut consume_n = 0usize;
            let mut hit_newline = false;
            let mut too_long = false;
            let mut eof = false;
            {
                let available = match self.inner.fill_buf() {
                    Ok(b) => b,
                    Err(_) => return Line::Eof,
                };
                if available.is_empty() {
                    eof = true;
                } else {
                    for (i, &c) in available.iter().enumerate() {
                        consume_n = i + 1;
                        if c == b'\n' {
                            hit_newline = true;
                            break;
                        }
                        if self.line.len() >= MAX_LINE {
                            too_long = true;
                            break;
                        }
                        self.line.push(c);
                    }
                }
            }
            if consume_n > 0 {
                self.inner.consume(consume_n);
            }
            if eof {
                if self.line.is_empty() {
                    return Line::Eof;
                }
                break;
            }
            if too_long {
                loop {
                    let mut drain_n = 0usize;
                    let mut found = false;
                    {
                        let buf = match self.inner.fill_buf() {
                            Ok(b) => b,
                            Err(_) => break,
                        };
                        if buf.is_empty() {
                            break;
                        }
                        if let Some(pos) = buf.iter().position(|&x| x == b'\n') {
                            drain_n = pos + 1;
                            found = true;
                        } else {
                            drain_n = buf.len();
                        }
                    }
                    if drain_n == 0 {
                        break;
                    }
                    self.inner.consume(drain_n);
                    if found {
                        break;
                    }
                }
                self.line.clear();
                return Line::TooLong;
            }
            if hit_newline {
                break;
            }
        }
        let mut n = self.line.len();
        if n > 0 && self.line[n - 1] == b'\r' {
            n -= 1;
        }
        self.line.truncate(n);
        Line::Line(n)
    }

    pub fn bytes(&self) -> &[u8] {
        &self.line
    }

    pub fn read_exact(&mut self, buf: &mut [u8]) -> bool {
        self.inner.read_exact(buf).is_ok()
    }

    pub fn read_u32(&mut self) -> Option<u32> {
        let mut b = [0u8; 4];
        if self.read_exact(&mut b) {
            Some(u32::from_le_bytes(b))
        } else {
            None
        }
    }
}

pub fn stdin_reader() -> Reader<BufReader<io::Stdin>> {
    Reader::new(BufReader::with_capacity(64 * 1024, io::stdin()))
}

// ---- misc helpers ---------------------------------------------------------

pub fn c_bytes(ptr: *const c_char) -> &'static [u8] {
    if ptr.is_null() {
        b""
    } else {
        unsafe { CStr::from_ptr(ptr).to_bytes() }
    }
}

pub fn c_str_eq(ptr: *const c_char, expected: &[u8]) -> bool {
    if ptr.is_null() {
        false
    } else {
        unsafe { CStr::from_ptr(ptr).to_bytes() == expected }
    }
}

pub fn c_string_lossy(ptr: *const c_char) -> String {
    String::from_utf8_lossy(c_bytes(ptr)).into_owned()
}

pub fn clampd(v: f64, lo: f64, hi: f64) -> f64 {
    if v < lo { lo } else if v > hi { hi } else { v }
}

pub fn write_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

pub fn write_f32_slice(out: &mut Vec<u8>, values: &[f32]) {
    out.reserve(values.len() * 4);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
}

pub fn read_f32_slice(values: &mut [f32], bytes: &mut Reader<impl BufRead>) -> bool {
    let mut raw = vec![0u8; values.len() * 4];
    if !bytes.read_exact(&mut raw) {
        return false;
    }
    for (i, chunk) in raw.chunks_exact(4).enumerate() {
        values[i] = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
    }
    true
}

// ---- shared-memory audio ring (opt-in process_shm) --------------------------
//
// One memory-mapped file per host process. Layout (little-endian f32):
//   pair p (bus p, ch 0/1): offset 65536 + p*2*PAIR_FRAMES*4 (+ PAIR_FRAMES*4 for R)
// PAIR_FRAMES mirrors protocol.ts MAX_BLOCK_FRAMES (4096). The first page is
// reserved for the magic/version header so a foreign/stale file never parses.
// Only the tiny JSON control line travels the pipe; audio stays in the mapping.
pub const SHM_MAGIC: u32 = 0x316D_6853; // "Shm1"
pub const SHM_VERSION: u32 = 1;
pub const SHM_PAIR_FRAMES: usize = 4096;
pub const SHM_MAX_PAIRS: usize = 10; // in buses (2) + out buses (8); bus-major order
pub const SHM_HEADER_BYTES: usize = 65536;
pub const SHM_PAIR_BYTES: usize = SHM_PAIR_FRAMES * 4;
pub const SHM_BYTES: usize = SHM_HEADER_BYTES + SHM_MAX_PAIRS * 2 * SHM_PAIR_BYTES;

pub struct ShmMap {
    ptr: *mut u8,
    bytes: usize,
    #[cfg(windows)]
    map_handle: *mut c_void,
    #[cfg(windows)]
    file_handle: *mut c_void,
    #[cfg(not(windows))]
    fd: c_int,
}

unsafe impl Send for ShmMap {}

impl ShmMap {
    /// Open (or create) the mapping at `path`, zero it on first creation, and
    /// validate the header magic/version. Any failure returns Err; callers fall
    /// back to the pipe transport and never see a partial map.
    pub fn open(path: &str) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            let wide: Vec<u16> = std::path::Path::new(path)
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
            const GENERIC_READ: u32 = 0x8000_0000;
            const GENERIC_WRITE: u32 = 0x4000_0000;
            const FILE_SHARE_READ: u32 = 0x0000_0001;
            const FILE_SHARE_WRITE: u32 = 0x0000_0002;
            const OPEN_EXISTING: u32 = 3;
            const CREATE_ALWAYS: u32 = 2;
            const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
            const PAGE_READWRITE: u32 = 0x04;
            const FILE_MAP_READ: u32 = 0x0004;
            const FILE_MAP_WRITE: u32 = 0x0002;
            let file_handle = unsafe {
                win::CreateFileW(
                    wide.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    std::ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    std::ptr::null_mut(),
                )
            };
            let (file_handle, created) = if file_handle == win::INVALID_HANDLE_VALUE {
                let h = unsafe {
                    win::CreateFileW(
                        wide.as_ptr(),
                        GENERIC_READ | GENERIC_WRITE,
                        FILE_SHARE_READ | FILE_SHARE_WRITE,
                        std::ptr::null_mut(),
                        CREATE_ALWAYS,
                        FILE_ATTRIBUTE_NORMAL,
                        std::ptr::null_mut(),
                    )
                };
                if h == win::INVALID_HANDLE_VALUE {
                    return Err(format!("shm CreateFile failed: {}", unsafe {
                        win::last_error_message(unsafe { win::GetLastError() })
                    }));
                }
                (h, true)
            } else {
                (file_handle, false)
            };
            const SEC_COMMIT: u32 = 0x0800_0000;
            let map_handle = unsafe {
                win::CreateFileMappingW(
                    file_handle,
                    std::ptr::null_mut(),
                    PAGE_READWRITE | SEC_COMMIT,
                    (SHM_BYTES >> 32) as u32,
                    SHM_BYTES as u32,
                    std::ptr::null(),
                )
            };
            if map_handle.is_null() {
                unsafe { win::CloseHandle(file_handle) };
                return Err(format!("shm CreateFileMapping failed: {}", unsafe {
                    win::last_error_message(unsafe { win::GetLastError() })
                }));
            }
            let ptr = unsafe {
                win::MapViewOfFile(map_handle, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, SHM_BYTES as u64)
            } as *mut u8;
            if ptr.is_null() {
                unsafe {
                    win::CloseHandle(map_handle);
                    win::CloseHandle(file_handle);
                }
                return Err(format!("shm MapViewOfFile failed: {}", unsafe {
                    win::last_error_message(unsafe { win::GetLastError() })
                }));
            }
            let mut m = ShmMap { ptr, bytes: SHM_BYTES, map_handle, file_handle };
            if created || !m.header_ok() {
                m.init_header();
            }
            Ok(m)
        }
        #[cfg(not(windows))]
        {
            // B7: open the plain file the worker created via std::fs (no shared
            // `shm_open` namespace mismatch, no hardcoded Linux O_CREAT).
            use std::os::unix::io::AsRawFd;
            let file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(path)
                .map_err(|e| format!("shm open failed: {e}"))?;
            // Keep the File alive for the mapping's lifetime: store it in a
            // leaked handle via fd ownership; finish_posix owns the fd and
            //Drop closes it. Prevent double-close by forgetting the File.
            let fd = file.as_raw_fd();
            std::mem::forget(file);
            Self::finish_posix(fd)
        }
    }

    #[cfg(not(windows))]
    fn finish_posix(fd: c_int) -> Result<Self, String> {
        const PROT_READ: c_int = 0x1;
        const PROT_WRITE: c_int = 0x2;
        const MAP_SHARED: c_int = 0x01;
        if unsafe { ftruncate(fd, SHM_BYTES as i64) } != 0 {
            unsafe { close(fd) };
            return Err("shm ftruncate failed".to_string());
        }
        let ptr = unsafe {
            mmap(
                std::ptr::null_mut(),
                SHM_BYTES,
                PROT_READ | PROT_WRITE,
                MAP_SHARED,
                fd,
                0,
            )
        } as *mut u8;
        if ptr.is_null() || ptr as usize == usize::MAX {
            unsafe { close(fd) };
            return Err("shm mmap failed".to_string());
        }
        let mut m = ShmMap { ptr, bytes: SHM_BYTES, fd };
        if !m.header_ok() {
            m.init_header();
        }
        Ok(m)
    }

    fn header_ok(&self) -> bool {
        if self.bytes < 16 {
            return false;
        }
        let h = unsafe { std::slice::from_raw_parts(self.ptr, 16) };
        u32::from_le_bytes([h[0], h[1], h[2], h[3]]) == SHM_MAGIC
            && u32::from_le_bytes([h[4], h[5], h[6], h[7]]) == SHM_VERSION
    }

    fn init_header(&mut self) {
        unsafe {
            std::ptr::write_bytes(self.ptr, 0, self.bytes.min(64));
            let h = std::slice::from_raw_parts_mut(self.ptr, 16);
            h[0..4].copy_from_slice(&SHM_MAGIC.to_le_bytes());
            h[4..8].copy_from_slice(&SHM_VERSION.to_le_bytes());
            h[8..12].copy_from_slice(&(SHM_PAIR_FRAMES as u32).to_le_bytes());
            h[12..16].copy_from_slice(&(SHM_MAX_PAIRS as u32).to_le_bytes());
        }
    }

    /// Byte offset of (bus pair, channel) inside the mapping.
    pub fn pair_offset(pair: usize, ch: usize) -> usize {
        SHM_HEADER_BYTES + (pair * 2 + ch) * SHM_PAIR_BYTES
    }

    pub fn as_mut_ptr(&mut self) -> *mut u8 {
        self.ptr
    }

    /// Checked channel slice for `frames` samples (B6): None when out of
    /// range — never a null pointer a caller could feed to from_raw_parts
    /// (UB, and LLVM elides surrounding guards in release builds).
    pub fn channel(&self, pair: usize, ch: usize, frames: usize) -> Option<&[f32]> {
        let off = Self::checked_offset(pair, ch, frames)?;
        if off.checked_add(frames.checked_mul(4)?)? > self.bytes {
            return None;
        }
        Some(unsafe { std::slice::from_raw_parts(self.ptr.add(off) as *const f32, frames) })
    }

    /// Mutable variant of `channel` (B6).
    pub fn channel_mut(&mut self, pair: usize, ch: usize, frames: usize) -> Option<&mut [f32]> {
        let off = Self::checked_offset(pair, ch, frames)?;
        if off.checked_add(frames.checked_mul(4)?)? > self.bytes {
            return None;
        }
        Some(unsafe { std::slice::from_raw_parts_mut(self.ptr.add(off) as *mut f32, frames) })
    }

    fn checked_offset(pair: usize, ch: usize, frames: usize) -> Option<usize> {
        if pair >= SHM_MAX_PAIRS || ch > 1 || frames > SHM_PAIR_FRAMES {
            return None;
        }
        SHM_HEADER_BYTES.checked_add(pair.checked_mul(2)?.checked_add(ch)?.checked_mul(SHM_PAIR_BYTES)?)
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }
}

impl Drop for ShmMap {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            if !self.ptr.is_null() {
                win::UnmapViewOfFile(self.ptr as *const c_void);
                self.ptr = std::ptr::null_mut();
            }
            if !self.map_handle.is_null() {
                win::CloseHandle(self.map_handle);
                self.map_handle = std::ptr::null_mut();
            }
            if !self.file_handle.is_null() {
                win::CloseHandle(self.file_handle);
                self.file_handle = std::ptr::null_mut();
            }
        }
        #[cfg(not(windows))]
        unsafe {
            if !self.ptr.is_null() {
                munmap(self.ptr as *mut c_void, self.bytes);
                self.ptr = std::ptr::null_mut();
            }
            if self.fd >= 0 {
                close(self.fd);
                self.fd = -1;
            }
        }
    }
}

#[cfg(not(windows))]
unsafe extern "C" {
    fn close(fd: c_int) -> c_int;
    fn ftruncate(fd: c_int, len: i64) -> c_int;
    fn mmap(addr: *mut c_void, length: usize, prot: c_int, flags: c_int, fd: c_int, offset: i64) -> *mut c_void;
    fn munmap(addr: *mut c_void, length: usize) -> c_int;
}
