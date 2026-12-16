// clap_abi.rs — Cargo-free CLAP 1.2.6 binary ABI subset shared by clap-host
// and the Rust CLAP test plugins. Exact #[repr(C)] layouts matching the
// published CLAP headers and 64-bit natural alignment.
#![allow(non_camel_case_types, non_snake_case, dead_code)]

use std::ffi::{c_char, c_void};

pub const CLAP_VERSION_MAJOR: u32 = 1;
pub const CLAP_VERSION_MINOR: u32 = 2;
pub const CLAP_VERSION_REVISION: u32 = 6;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClapVersion {
    pub major: u32,
    pub minor: u32,
    pub revision: u32,
}
pub const CLAP_VERSION_INIT: ClapVersion = ClapVersion {
    major: CLAP_VERSION_MAJOR,
    minor: CLAP_VERSION_MINOR,
    revision: CLAP_VERSION_REVISION,
};

pub type clap_id = u32;
pub const CLAP_INVALID_ID: clap_id = u32::MAX;
pub type clap_beattime = i64;
pub type clap_sectime = i64;
pub const CLAP_BEATTIME_FACTOR: i64 = 1i64 << 31;
pub const CLAP_SECTIME_FACTOR: i64 = 1i64 << 31;

pub const CLAP_NAME_SIZE: usize = 256;
pub const CLAP_PATH_SIZE: usize = 1024;
pub const CLAP_CORE_EVENT_SPACE_ID: u16 = 0;

pub const CLAP_PLUGIN_FACTORY_ID: &[u8] = b"clap.plugin-factory\0";
pub const CLAP_PRESET_DISCOVERY_FACTORY_ID: &[u8] = b"clap.preset-discovery-factory/2\0";

pub const CLAP_EXT_PARAMS: &[u8] = b"clap.params\0";
pub const CLAP_EXT_STATE: &[u8] = b"clap.state\0";
pub const CLAP_EXT_LATENCY: &[u8] = b"clap.latency\0";
pub const CLAP_EXT_AUDIO_PORTS: &[u8] = b"clap.audio-ports\0";
pub const CLAP_EXT_NOTE_PORTS: &[u8] = b"clap.note-ports\0";
pub const CLAP_EXT_TAIL: &[u8] = b"clap.tail\0";
pub const CLAP_EXT_GUI: &[u8] = b"clap.gui\0";
pub const CLAP_EXT_PRESET_LOAD: &[u8] = b"clap.preset-load/2\0";

pub const CLAP_FEATURE_INSTRUMENT: &[u8] = b"instrument\0";
pub const CLAP_FEATURE_AUDIO_EFFECT: &[u8] = b"audio-effect\0";
pub const CLAP_FEATURE_UTILITY: &[u8] = b"utility\0";
pub const CLAP_FEATURE_SYNTHESIZER: &[u8] = b"synthesizer\0";

pub const CLAP_PORT_MONO: &[u8] = b"mono\0";
pub const CLAP_PORT_STEREO: &[u8] = b"stereo\0";
pub const CLAP_AUDIO_PORT_IS_MAIN: u32 = 1 << 0;

pub const CLAP_PARAM_IS_STEPPED: u32 = 1 << 0;
pub const CLAP_PARAM_IS_HIDDEN: u32 = 1 << 2;
pub const CLAP_PARAM_IS_READONLY: u32 = 1 << 3;
pub const CLAP_PARAM_IS_AUTOMATABLE: u32 = 1 << 5;

pub const CLAP_NOTE_DIALECT_CLAP: u32 = 1 << 0;
pub const CLAP_NOTE_DIALECT_MIDI: u32 = 1 << 1;

pub const CLAP_EVENT_NOTE_ON: u16 = 0;
pub const CLAP_EVENT_NOTE_OFF: u16 = 1;
pub const CLAP_EVENT_NOTE_CHOKE: u16 = 2;
pub const CLAP_EVENT_NOTE_END: u16 = 3;
pub const CLAP_EVENT_NOTE_EXPRESSION: u16 = 4;
pub const CLAP_EVENT_PARAM_VALUE: u16 = 5;
pub const CLAP_EVENT_PARAM_MOD: u16 = 6;
pub const CLAP_EVENT_TRANSPORT: u16 = 9;
pub const CLAP_EVENT_MIDI: u16 = 10;

pub const CLAP_NOTE_EXPRESSION_VOLUME: i32 = 0;
pub const CLAP_NOTE_EXPRESSION_PAN: i32 = 1;
pub const CLAP_NOTE_EXPRESSION_TUNING: i32 = 2;
pub const CLAP_NOTE_EXPRESSION_BRIGHTNESS: i32 = 5;
pub const CLAP_NOTE_EXPRESSION_PRESSURE: i32 = 6;

pub const CLAP_TRANSPORT_HAS_TEMPO: u32 = 1 << 0;
pub const CLAP_TRANSPORT_HAS_BEATS_TIMELINE: u32 = 1 << 1;
pub const CLAP_TRANSPORT_HAS_SECONDS_TIMELINE: u32 = 1 << 2;
pub const CLAP_TRANSPORT_HAS_TIME_SIGNATURE: u32 = 1 << 3;
pub const CLAP_TRANSPORT_IS_PLAYING: u32 = 1 << 4;

pub const CLAP_PROCESS_ERROR: i32 = 0;
pub const CLAP_PROCESS_CONTINUE: i32 = 1;

pub const CLAP_PRESET_DISCOVERY_LOCATION_FILE: u32 = 0;
pub const CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN: u32 = 1;
pub const CLAP_PRESET_DISCOVERY_IS_FACTORY_CONTENT: u32 = 1 << 0;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct ClapEventHeader {
    pub size: u32,
    pub time: u32,
    pub space_id: u16,
    pub kind: u16,
    pub flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapEventNote {
    pub header: ClapEventHeader,
    pub note_id: i32,
    pub port_index: i16,
    pub channel: i16,
    pub key: i16,
    pub velocity: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapEventNoteExpression {
    pub header: ClapEventHeader,
    pub expression_id: i32,
    pub note_id: i32,
    pub port_index: i16,
    pub channel: i16,
    pub key: i16,
    pub value: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapEventParamValue {
    pub header: ClapEventHeader,
    pub param_id: clap_id,
    pub cookie: *mut c_void,
    pub note_id: i32,
    pub port_index: i16,
    pub channel: i16,
    pub key: i16,
    pub value: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapEventMidi {
    pub header: ClapEventHeader,
    pub port_index: u16,
    pub data: [u8; 3],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union ClapEvent {
    pub hdr: ClapEventHeader,
    pub note: ClapEventNote,
    pub param: ClapEventParamValue,
    pub midi: ClapEventMidi,
    pub expr: ClapEventNoteExpression,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapEventTransport {
    pub header: ClapEventHeader,
    pub flags: u32,
    pub song_pos_beats: clap_beattime,
    pub song_pos_seconds: clap_sectime,
    pub tempo: f64,
    pub tempo_inc: f64,
    pub loop_start_beats: clap_beattime,
    pub loop_end_beats: clap_beattime,
    pub loop_start_seconds: clap_sectime,
    pub loop_end_seconds: clap_sectime,
    pub bar_start: clap_beattime,
    pub bar_number: i32,
    pub tsig_num: u16,
    pub tsig_denom: u16,
}

pub type InputEventsSizeFn = unsafe extern "C" fn(*const ClapInputEvents) -> u32;
pub type InputEventsGetFn =
    unsafe extern "C" fn(*const ClapInputEvents, u32) -> *const ClapEventHeader;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapInputEvents {
    pub ctx: *mut c_void,
    pub size: Option<InputEventsSizeFn>,
    pub get: Option<InputEventsGetFn>,
}

pub type OutputEventsPushFn = unsafe extern "C" fn(*const ClapOutputEvents, *const ClapEventHeader) -> u8;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapOutputEvents {
    pub ctx: *mut c_void,
    pub try_push: Option<OutputEventsPushFn>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapAudioBuffer {
    pub data32: *mut *mut f32,
    pub data64: *mut *mut f64,
    pub channel_count: u32,
    pub latency: u32,
    pub constant_mask: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapProcess {
    pub steady_time: i64,
    pub frames_count: u32,
    pub transport: *const ClapEventTransport,
    pub audio_inputs: *const ClapAudioBuffer,
    pub audio_outputs: *mut ClapAudioBuffer,
    pub audio_inputs_count: u32,
    pub audio_outputs_count: u32,
    pub in_events: *const ClapInputEvents,
    pub out_events: *const ClapOutputEvents,
}

pub type ClapProcessStatus = i32;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginEntry {
    pub clap_version: ClapVersion,
    pub init: Option<unsafe extern "C" fn(*const c_char) -> u8>,
    pub deinit: Option<unsafe extern "C" fn()>,
    pub get_factory: Option<unsafe extern "C" fn(*const c_char) -> *const c_void>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginDescriptor {
    pub clap_version: ClapVersion,
    pub id: *const c_char,
    pub name: *const c_char,
    pub vendor: *const c_char,
    pub url: *const c_char,
    pub manual_url: *const c_char,
    pub support_url: *const c_char,
    pub version: *const c_char,
    pub description: *const c_char,
    pub features: *const *const c_char,
}
unsafe impl Sync for ClapPluginDescriptor {}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPlugin {
    pub desc: *const ClapPluginDescriptor,
    pub plugin_data: *mut c_void,
    pub init: Option<unsafe extern "C" fn(*const ClapPlugin) -> u8>,
    pub destroy: Option<unsafe extern "C" fn(*const ClapPlugin)>,
    pub activate: Option<unsafe extern "C" fn(*const ClapPlugin, f64, u32, u32) -> u8>,
    pub deactivate: Option<unsafe extern "C" fn(*const ClapPlugin)>,
    pub start_processing: Option<unsafe extern "C" fn(*const ClapPlugin) -> u8>,
    pub stop_processing: Option<unsafe extern "C" fn(*const ClapPlugin)>,
    pub reset: Option<unsafe extern "C" fn(*const ClapPlugin)>,
    pub process: Option<unsafe extern "C" fn(*const ClapPlugin, *const ClapProcess) -> ClapProcessStatus>,
    pub get_extension: Option<unsafe extern "C" fn(*const ClapPlugin, *const c_char) -> *const c_void>,
    pub on_main_thread: Option<unsafe extern "C" fn(*const ClapPlugin)>,
}
unsafe impl Sync for ClapPlugin {}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapHost {
    pub clap_version: ClapVersion,
    pub host_data: *mut c_void,
    pub name: *const c_char,
    pub vendor: *const c_char,
    pub url: *const c_char,
    pub version: *const c_char,
    pub get_extension: Option<unsafe extern "C" fn(*const ClapHost, *const c_char) -> *const c_void>,
    pub request_restart: Option<unsafe extern "C" fn(*const ClapHost)>,
    pub request_process: Option<unsafe extern "C" fn(*const ClapHost)>,
    pub request_callback: Option<unsafe extern "C" fn(*const ClapHost)>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginFactory {
    pub get_plugin_count: Option<unsafe extern "C" fn(*const ClapPluginFactory) -> u32>,
    pub get_plugin_descriptor:
        Option<unsafe extern "C" fn(*const ClapPluginFactory, u32) -> *const ClapPluginDescriptor>,
    pub create_plugin: Option<
        unsafe extern "C" fn(*const ClapPluginFactory, *const ClapHost, *const c_char) -> *const ClapPlugin,
    >,
}

#[repr(C)]
pub struct ClapParamInfo {
    pub id: clap_id,
    pub flags: u32,
    pub cookie: *mut c_void,
    pub name: [c_char; CLAP_NAME_SIZE],
    pub module: [c_char; CLAP_PATH_SIZE],
    pub min_value: f64,
    pub max_value: f64,
    pub default_value: f64,
}

pub type ClapParamsCountFn = unsafe extern "C" fn(*const ClapPlugin) -> u32;
pub type ClapParamsGetInfoFn =
    unsafe extern "C" fn(*const ClapPlugin, u32, *mut ClapParamInfo) -> u8;
pub type ClapParamsGetValueFn =
    unsafe extern "C" fn(*const ClapPlugin, clap_id, *mut f64) -> u8;
pub type ClapParamsValueToTextFn = unsafe extern "C" fn(
    *const ClapPlugin,
    clap_id,
    f64,
    *mut c_char,
    u32,
) -> u8;
pub type ClapParamsTextToValueFn =
    unsafe extern "C" fn(*const ClapPlugin, clap_id, *const c_char, *mut f64) -> u8;
pub type ClapParamsFlushFn = unsafe extern "C" fn(
    *const ClapPlugin,
    *const ClapInputEvents,
    *const ClapOutputEvents,
);

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginParams {
    pub count: Option<ClapParamsCountFn>,
    pub get_info: Option<ClapParamsGetInfoFn>,
    pub get_value: Option<ClapParamsGetValueFn>,
    pub value_to_text: Option<ClapParamsValueToTextFn>,
    pub text_to_value: Option<ClapParamsTextToValueFn>,
    pub flush: Option<ClapParamsFlushFn>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapIStream {
    pub ctx: *mut c_void,
    pub read: Option<unsafe extern "C" fn(*const ClapIStream, *mut c_void, u64) -> i64>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapOStream {
    pub ctx: *mut c_void,
    pub write: Option<unsafe extern "C" fn(*const ClapOStream, *const c_void, u64) -> i64>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginState {
    pub save: Option<unsafe extern "C" fn(*const ClapPlugin, *const ClapOStream) -> u8>,
    pub load: Option<unsafe extern "C" fn(*const ClapPlugin, *const ClapIStream) -> u8>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginLatency {
    pub get: Option<unsafe extern "C" fn(*const ClapPlugin) -> u32>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginTail {
    pub get: Option<unsafe extern "C" fn(*const ClapPlugin) -> u32>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapAudioPortInfo {
    pub id: clap_id,
    pub name: [c_char; CLAP_NAME_SIZE],
    pub flags: u32,
    pub channel_count: u32,
    pub port_type: *const c_char,
    pub in_place_pair: clap_id,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginAudioPorts {
    pub count: Option<unsafe extern "C" fn(*const ClapPlugin, u8) -> u32>,
    pub get: Option<
        unsafe extern "C" fn(*const ClapPlugin, u32, u8, *mut ClapAudioPortInfo) -> u8,
    >,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapNotePortInfo {
    pub id: clap_id,
    pub supported_dialects: u32,
    pub preferred_dialect: u32,
    pub name: [c_char; CLAP_NAME_SIZE],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginNotePorts {
    pub count: Option<unsafe extern "C" fn(*const ClapPlugin, u8) -> u32>,
    pub get: Option<
        unsafe extern "C" fn(*const ClapPlugin, u32, u8, *mut ClapNotePortInfo) -> u8,
    >,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPluginPresetLoad {
    pub from_location: Option<
        unsafe extern "C" fn(*const ClapPlugin, u32, *const c_char, *const c_char) -> u8,
    >,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapUniversalPluginId {
    pub abi: *const c_char,
    pub id: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPresetDiscoveryFiletype {
    pub name: *const c_char,
    pub description: *const c_char,
    pub file_extension: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPresetDiscoveryLocation {
    pub flags: u32,
    pub name: *const c_char,
    pub kind: u32,
    pub location: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPresetDiscoverySoundpack {
    pub flags: u32,
    pub id: *const c_char,
    pub name: *const c_char,
    pub description: *const c_char,
    pub homepage_url: *const c_char,
    pub vendor: *const c_char,
    pub image_path: *const c_char,
    pub release_timestamp: u64,
}

pub type PresetOnErrorFn =
    unsafe extern "C" fn(*const ClapPresetDiscoveryMetadataReceiver, i32, *const c_char);
pub type PresetBeginFn = unsafe extern "C" fn(
    *const ClapPresetDiscoveryMetadataReceiver,
    *const c_char,
    *const c_char,
) -> u8;
pub type PresetAddPluginIdFn = unsafe extern "C" fn(
    *const ClapPresetDiscoveryMetadataReceiver,
    *const ClapUniversalPluginId,
);
pub type PresetStringFn =
    unsafe extern "C" fn(*const ClapPresetDiscoveryMetadataReceiver, *const c_char);
pub type PresetFlagsFn =
    unsafe extern "C" fn(*const ClapPresetDiscoveryMetadataReceiver, u32);
pub type PresetTimestampsFn =
    unsafe extern "C" fn(*const ClapPresetDiscoveryMetadataReceiver, u64, u64);
pub type PresetExtraInfoFn = unsafe extern "C" fn(
    *const ClapPresetDiscoveryMetadataReceiver,
    *const c_char,
    *const c_char,
);

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPresetDiscoveryMetadataReceiver {
    pub receiver_data: *mut c_void,
    pub on_error: Option<PresetOnErrorFn>,
    pub begin_preset: Option<PresetBeginFn>,
    pub add_plugin_id: Option<PresetAddPluginIdFn>,
    pub set_soundpack_id: Option<PresetStringFn>,
    pub set_flags: Option<PresetFlagsFn>,
    pub add_creator: Option<PresetStringFn>,
    pub set_description: Option<PresetStringFn>,
    pub set_timestamps: Option<PresetTimestampsFn>,
    pub add_feature: Option<PresetStringFn>,
    pub add_extra_info: Option<PresetExtraInfoFn>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPresetDiscoveryProviderDescriptor {
    pub clap_version: ClapVersion,
    pub id: *const c_char,
    pub name: *const c_char,
    pub vendor: *const c_char,
}
unsafe impl Sync for ClapPresetDiscoveryProviderDescriptor {}

pub type PresetDeclareFiletypeFn = unsafe extern "C" fn(
    *const ClapPresetDiscoveryIndexer,
    *const ClapPresetDiscoveryFiletype,
) -> u8;
pub type PresetDeclareLocationFn = unsafe extern "C" fn(
    *const ClapPresetDiscoveryIndexer,
    *const ClapPresetDiscoveryLocation,
) -> u8;
pub type PresetDeclareSoundpackFn = unsafe extern "C" fn(
    *const ClapPresetDiscoveryIndexer,
    *const ClapPresetDiscoverySoundpack,
) -> u8;
pub type PresetGetExtensionFn =
    unsafe extern "C" fn(*const c_void, *const c_char) -> *const c_void;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPresetDiscoveryIndexer {
    pub clap_version: ClapVersion,
    pub name: *const c_char,
    pub vendor: *const c_char,
    pub url: *const c_char,
    pub version: *const c_char,
    pub indexer_data: *mut c_void,
    pub declare_filetype: Option<PresetDeclareFiletypeFn>,
    pub declare_location: Option<PresetDeclareLocationFn>,
    pub declare_soundpack: Option<PresetDeclareSoundpackFn>,
    pub get_extension: Option<GeneralGetExtensionFn>,
}

pub type GeneralGetExtensionFn =
    unsafe extern "C" fn(*const c_void, *const c_char) -> *const c_void;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPresetDiscoveryProvider {
    pub desc: *const ClapPresetDiscoveryProviderDescriptor,
    pub provider_data: *mut c_void,
    pub init: Option<unsafe extern "C" fn(*const ClapPresetDiscoveryProvider) -> u8>,
    pub destroy: Option<unsafe extern "C" fn(*const ClapPresetDiscoveryProvider)>,
    pub get_metadata: Option<
        unsafe extern "C" fn(
            *const ClapPresetDiscoveryProvider,
            u32,
            *const c_char,
            *const ClapPresetDiscoveryMetadataReceiver,
        ) -> u8,
    >,
    pub get_extension:
        Option<unsafe extern "C" fn(*const ClapPresetDiscoveryProvider, *const c_char) -> *const c_void>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ClapPresetDiscoveryFactory {
    pub count: Option<unsafe extern "C" fn(*const ClapPresetDiscoveryFactory) -> u32>,
    pub get_descriptor: Option<
        unsafe extern "C" fn(
            *const ClapPresetDiscoveryFactory,
            u32,
        ) -> *const ClapPresetDiscoveryProviderDescriptor,
    >,
    pub create: Option<
        unsafe extern "C" fn(
            *const ClapPresetDiscoveryFactory,
            *const ClapPresetDiscoveryIndexer,
            *const c_char,
        ) -> *const ClapPresetDiscoveryProvider,
    >,
}

pub const fn cstr(s: &'static [u8]) -> *const c_char {
    s.as_ptr() as *const c_char
}

#[repr(transparent)]
#[derive(Clone, Copy)]
pub struct CStrPtr(pub *const c_char);
unsafe impl Sync for CStrPtr {}
impl CStrPtr {
    pub const fn new(s: &'static [u8]) -> Self {
        CStrPtr(s.as_ptr() as *const c_char)
    }
    pub const fn null() -> Self {
        CStrPtr(std::ptr::null())
    }
}

pub fn zeroed<T>() -> T {
    unsafe { std::mem::zeroed() }
}

pub fn write_cstr<const N: usize>(dst: &mut [c_char; N], s: &[u8]) {
    let n = s.len().min(N.saturating_sub(1));
    for i in 0..n {
        dst[i] = s[i] as c_char;
    }
    if N > 0 {
        dst[n] = 0;
    }
}

pub unsafe fn write_c_buf(buf: *mut c_char, cap: u32, text: &[u8]) {
    if buf.is_null() || cap == 0 {
        return;
    }
    let n = text.len().min(cap as usize - 1);
    unsafe {
        std::ptr::copy_nonoverlapping(text.as_ptr(), buf as *mut u8, n);
        *buf.add(n) = 0;
    }
}

pub fn parse_double_prefix(s: &str) -> Option<f64> {
    let t = s.trim_start();
    for (i, c) in t.char_indices().rev() {
        let end = i + c.len_utf8();
        if let Ok(v) = t[..end].parse::<f64>() {
            return Some(v);
        }
    }
    None
}

pub unsafe fn stream_write_all(s: *const ClapOStream, data: &[u8]) -> bool {
    if s.is_null() {
        return false;
    }
    let Some(f) = (unsafe { &*s }).write else { return false };
    let r = unsafe { f(s, data.as_ptr() as *const c_void, data.len() as u64) };
    r == data.len() as i64
}

pub unsafe fn stream_read_exact(s: *const ClapIStream, data: &mut [u8]) -> bool {
    if s.is_null() {
        return false;
    }
    let Some(f) = (unsafe { &*s }).read else { return false };
    let r = unsafe { f(s, data.as_mut_ptr() as *mut c_void, data.len() as u64) };
    r == data.len() as i64
}

pub fn write_u16_str<const N: usize>(dst: &mut [u16; N], s: &str) {
    let mut n = 0usize;
    for u in s.encode_utf16() {
        if n + 1 >= N {
            break;
        }
        dst[n] = u;
        n += 1;
    }
    if N > 0 {
        dst[n] = 0;
    }
}

pub fn c_str_eq(ptr: *const c_char, expected: &[u8]) -> bool {
    if ptr.is_null() {
        return false;
    }
    unsafe { std::ffi::CStr::from_ptr(ptr).to_bytes() == expected }
}

pub fn c_id_eq(ptr: *const c_char, expected_with_nul: &[u8]) -> bool {
    if ptr.is_null() {
        return false;
    }
    unsafe { std::ffi::CStr::from_ptr(ptr).to_bytes_with_nul() == expected_with_nul }
}

const _: () = {
    assert!(std::mem::size_of::<ClapVersion>() == 12);
    assert!(std::mem::size_of::<ClapEventHeader>() == 16);
    assert!(std::mem::size_of::<ClapEventNote>() == 40);
    assert!(std::mem::size_of::<ClapEventParamValue>() == 56);
    assert!(std::mem::size_of::<ClapEventNoteExpression>() == 40);
    assert!(std::mem::size_of::<ClapEventMidi>() == 24);
    assert!(std::mem::size_of::<ClapEvent>() == 56);
    assert!(std::mem::size_of::<ClapEventTransport>() == 104);
    assert!(std::mem::size_of::<ClapProcess>() == 64);
    assert!(std::mem::size_of::<ClapAudioBuffer>() == 32);
    assert!(std::mem::size_of::<ClapParamInfo>() == 1320);
    assert!(std::mem::size_of::<ClapAudioPortInfo>() == 288);
    assert!(std::mem::size_of::<ClapNotePortInfo>() == 268);
    assert!(std::mem::size_of::<ClapPluginDescriptor>() == 88);
    assert!(std::mem::size_of::<ClapPlugin>() == 96);
    assert!(std::mem::size_of::<ClapPluginEntry>() == 40);
    assert!(std::mem::size_of::<ClapHost>() == 88);
    assert!(std::mem::size_of::<ClapPresetDiscoveryLocation>() == 32);
    assert!(std::mem::size_of::<ClapPresetDiscoveryIndexer>() == 88);
    assert!(std::mem::size_of::<ClapPresetDiscoveryMetadataReceiver>() == 88);
};
