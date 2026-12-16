// vst3_abi.rs — Cargo-free clean-room VST3 COM ABI subset shared by vst3-host
// and the Rust VST3 test plugins. Exact 64-bit vtable layouts and structs.
#![allow(non_camel_case_types, non_snake_case, dead_code)]

use std::ffi::{c_char, c_void};

pub type Tresult = i32;
pub type TBool = u8;
pub type ParamId = u32;
pub type ParamValue = f64;
pub type SpeakerArrangement = u64;
pub type Tuid = [u8; 16];

#[cfg(windows)]
pub const K_RESULT_OK: i32 = 0;
#[cfg(windows)]
pub const K_RESULT_TRUE: i32 = 0;
#[cfg(windows)]
pub const K_RESULT_FALSE: i32 = 1;
#[cfg(windows)]
pub const K_NO_INTERFACE: i32 = 0x80004002u32 as i32;
#[cfg(windows)]
pub const K_INVALID_ARGUMENT: i32 = 0x80070057u32 as i32;
#[cfg(windows)]
pub const K_NOT_IMPLEMENTED: i32 = 0x80004001u32 as i32;
#[cfg(windows)]
pub const K_OUT_OF_MEMORY: i32 = 0x8007000Eu32 as i32;

#[cfg(not(windows))]
pub const K_RESULT_OK: i32 = 0;
#[cfg(not(windows))]
pub const K_RESULT_TRUE: i32 = 0;
#[cfg(not(windows))]
pub const K_RESULT_FALSE: i32 = 1;
#[cfg(not(windows))]
pub const K_NO_INTERFACE: i32 = -1;
#[cfg(not(windows))]
pub const K_INVALID_ARGUMENT: i32 = 2;
#[cfg(not(windows))]
pub const K_NOT_IMPLEMENTED: i32 = 3;
#[cfg(not(windows))]
pub const K_OUT_OF_MEMORY: i32 = 6;

pub const K_AUDIO: i32 = 0;
pub const K_EVENT: i32 = 1;
pub const K_INPUT: i32 = 0;
pub const K_OUTPUT: i32 = 1;
pub const K_MAIN: i32 = 0;
pub const K_AUX: i32 = 1;
pub const K_DEFAULT_ACTIVE: u32 = 1;
pub const K_SAMPLE32: i32 = 0;
pub const K_SAMPLE64: i32 = 1;
pub const K_OFFLINE: i32 = 2;
pub const K_MANY_INSTANCES: i32 = 0x7fffffff;
pub const K_SPEAKER_MONO: u64 = 1u64 << 19;
pub const K_SPEAKER_STEREO: u64 = 3;

pub const K_NOTE_ON_EVENT: u16 = 0;
pub const K_NOTE_OFF_EVENT: u16 = 1;
pub const K_DATA_EVENT: u16 = 2;
pub const K_POLY_PRESSURE_EVENT: u16 = 3;
pub const K_NOTE_EXPRESSION_VALUE_EVENT: u16 = 4;

pub const K_VOLUME_TYPE_ID: u32 = 0;
pub const K_PAN_TYPE_ID: u32 = 1;
pub const K_TUNING_TYPE_ID: u32 = 2;
pub const K_BRIGHTNESS_TYPE_ID: u32 = 5;

pub const K_CTRL_PITCH_BEND: i16 = 129;

pub const K_IB_SEEK_SET: i32 = 0;
pub const K_IB_SEEK_CUR: i32 = 1;
pub const K_IB_SEEK_END: i32 = 2;

pub const K_PLAYING: u32 = 1 << 1;
pub const K_PROJECT_TIME_MUSIC_VALID: u32 = 1 << 9;
pub const K_TEMPO_VALID: u32 = 1 << 10;
pub const K_BAR_POSITION_VALID: u32 = 1 << 11;
pub const K_TIME_SIG_VALID: u32 = 1 << 13;
pub const K_CONT_TIME_VALID: u32 = 1 << 17;

pub const K_CAN_AUTOMATE: i32 = 1;
pub const K_IS_READ_ONLY: i32 = 1 << 1;
pub const K_IS_HIDDEN: i32 = 1 << 4;

#[cfg(windows)]
pub const fn uid(l1: u32, l2: u32, l3: u32, l4: u32) -> [u8; 16] {
    [
        (l1 & 0xff) as u8,
        ((l1 >> 8) & 0xff) as u8,
        ((l1 >> 16) & 0xff) as u8,
        ((l1 >> 24) & 0xff) as u8,
        ((l2 >> 16) & 0xff) as u8,
        ((l2 >> 24) & 0xff) as u8,
        (l2 & 0xff) as u8,
        ((l2 >> 8) & 0xff) as u8,
        ((l3 >> 24) & 0xff) as u8,
        ((l3 >> 16) & 0xff) as u8,
        ((l3 >> 8) & 0xff) as u8,
        (l3 & 0xff) as u8,
        ((l4 >> 24) & 0xff) as u8,
        ((l4 >> 16) & 0xff) as u8,
        ((l4 >> 8) & 0xff) as u8,
        (l4 & 0xff) as u8,
    ]
}

#[cfg(not(windows))]
pub const fn uid(l1: u32, l2: u32, l3: u32, l4: u32) -> [u8; 16] {
    [
        ((l1 >> 24) & 0xff) as u8,
        ((l1 >> 16) & 0xff) as u8,
        ((l1 >> 8) & 0xff) as u8,
        (l1 & 0xff) as u8,
        ((l2 >> 24) & 0xff) as u8,
        ((l2 >> 16) & 0xff) as u8,
        ((l2 >> 8) & 0xff) as u8,
        (l2 & 0xff) as u8,
        ((l3 >> 24) & 0xff) as u8,
        ((l3 >> 16) & 0xff) as u8,
        ((l3 >> 8) & 0xff) as u8,
        (l3 & 0xff) as u8,
        ((l4 >> 24) & 0xff) as u8,
        ((l4 >> 16) & 0xff) as u8,
        ((l4 >> 8) & 0xff) as u8,
        (l4 & 0xff) as u8,
    ]
}

pub const IID_FUNKNOWN: [u8; 16] = uid(0x00000000, 0x00000000, 0xC0000000, 0x00000046);
pub const IID_IBSTREAM: [u8; 16] = uid(0xC3BF6EA2, 0x30994752, 0x9B6BF990, 0x1EE33E9B);
pub const IID_IPLUGINBASE: [u8; 16] = uid(0x22888DDB, 0x156E45AE, 0x8358B348, 0x08190625);
pub const IID_IPLUGINFACTORY: [u8; 16] = uid(0x7A4D811C, 0x52114A1F, 0xAED9D2EE, 0x0B43BF9F);
pub const IID_IPLUGINFACTORY2: [u8; 16] = uid(0x0007B650, 0xF24B4C0B, 0xA464EDB9, 0xF00B2ABB);
pub const IID_IPLUGINFACTORY3: [u8; 16] = uid(0x4555A2AB, 0xC1234E57, 0x9B122910, 0x36878931);
pub const IID_ICOMPONENT: [u8; 16] = uid(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802);
pub const IID_IPARAMVALUEQUEUE: [u8; 16] = uid(0x01263A18, 0xED074F6F, 0x98C9D356, 0x4686F9BA);
pub const IID_IPARAMETERCHANGES: [u8; 16] = uid(0xA4779663, 0x0BB64A56, 0xB44284A8, 0x466FEB11);
pub const IID_IEVENTLIST: [u8; 16] = uid(0x3A2C4214, 0x346349FE, 0xB2C4F397, 0xB9695A44);
pub const IID_IAUDIOPROCESSOR: [u8; 16] = uid(0x42043F99, 0xB7DA453C, 0xA569E79D, 0x9AAEC33D);
pub const IID_ICOMPONENTHANDLER: [u8; 16] = uid(0x93A0BEA3, 0x0BD045DB, 0x8E890B0C, 0xC1E46AC6);
pub const IID_IEDITCONTROLLER: [u8; 16] = uid(0xDCD7BBE3, 0x7742448D, 0xA874AACC, 0x979C759E);
pub const IID_IMIDIMAPPING: [u8; 16] = uid(0xDF0FF9F7, 0x49B74669, 0xB63AB732, 0x7ADBF5E5);
pub const IID_IHOSTAPPLICATION: [u8; 16] = uid(0x58E595CC, 0xDB2D4969, 0x8B6AAF8C, 0x36A664E5);

pub unsafe fn iid_eq(a: *const c_char, b: &[u8; 16]) -> bool {
    if a.is_null() {
        return false;
    }
    unsafe { std::slice::from_raw_parts(a as *const u8, 16) == b }
}

pub fn iid_ptr(iid: &[u8; 16]) -> *const c_char {
    iid.as_ptr() as *const c_char
}

pub unsafe fn vtable<T>(obj: *mut c_void) -> &'static T {
    let p = unsafe { *(obj as *const *const T) };
    unsafe { &*p }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PFactoryInfo {
    pub vendor: [u8; 64],
    pub url: [u8; 256],
    pub email: [u8; 128],
    pub flags: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PClassInfo {
    pub cid: [u8; 16],
    pub cardinality: i32,
    pub category: [u8; 32],
    pub name: [u8; 64],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PClassInfo2 {
    pub cid: [u8; 16],
    pub cardinality: i32,
    pub category: [u8; 32],
    pub name: [u8; 64],
    pub class_flags: u32,
    pub sub_categories: [u8; 128],
    pub vendor: [u8; 64],
    pub version: [u8; 64],
    pub sdk_version: [u8; 64],
}

// IPluginFactory3 widens only the display strings, not the category identifiers.
#[repr(C)]
pub struct PClassInfoW {
    pub cid: [u8; 16],
    pub cardinality: i32,
    pub category: [u8; 32],
    pub name: [u16; 64],
    pub class_flags: u32,
    pub sub_categories: [u8; 128],
    pub vendor: [u16; 64],
    pub version: [u16; 64],
    pub sdk_version: [u16; 64],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct BusInfo {
    pub media_type: i32,
    pub direction: i32,
    pub channel_count: i32,
    pub name: [u16; 128],
    pub bus_type: i32,
    pub flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct RoutingInfo {
    pub media_type: i32,
    pub bus_index: i32,
    pub channel: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NoteOnEvent {
    pub channel: i16,
    pub pitch: i16,
    pub tuning: f32,
    pub velocity: f32,
    pub length: i32,
    pub note_id: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NoteOffEvent {
    pub channel: i16,
    pub pitch: i16,
    pub velocity: f32,
    pub note_id: i32,
    pub tuning: f32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PolyPressureEvent {
    pub channel: i16,
    pub pitch: i16,
    pub pressure: f32,
    pub note_id: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NoteExpressionValueEvent {
    pub type_id: u32,
    pub note_id: i32,
    pub value: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct DataEvent {
    pub size: u32,
    pub data_type: u32,
    pub bytes: *const u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LegacyMidiCcOutEvent {
    pub control_number: u8,
    pub channel: i8,
    pub value: i8,
    pub value2: i8,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union EventPayload {
    pub note_on: NoteOnEvent,
    pub note_off: NoteOffEvent,
    pub poly_pressure: PolyPressureEvent,
    pub note_expression_value: NoteExpressionValueEvent,
    pub data: DataEvent,
    pub midi_cc_out: LegacyMidiCcOutEvent,
    pub align: f64,
    pub raw: [u8; 24],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Event {
    pub bus_index: i32,
    pub sample_offset: i32,
    pub ppq_position: f64,
    pub flags: u16,
    pub event_type: u16,
    pub payload: EventPayload,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ProcessSetup {
    pub process_mode: i32,
    pub symbolic_sample_size: i32,
    pub max_samples_per_block: i32,
    pub sample_rate: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union AudioBusBuffersPtrs {
    pub channel_buffers32: *mut *mut f32,
    pub channel_buffers64: *mut *mut f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AudioBusBuffers {
    pub num_channels: i32,
    pub silence_flags: u64,
    pub ptrs: AudioBusBuffersPtrs,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Chord {
    pub key_note: u8,
    pub root_note: u8,
    pub chord_mask: i16,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct FrameRate {
    pub frames_per_second: u32,
    pub flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ProcessContext {
    pub state: u32,
    pub sample_rate: f64,
    pub project_time_samples: i64,
    pub system_time: i64,
    pub continous_time_samples: i64,
    pub project_time_music: f64,
    pub bar_position_music: f64,
    pub cycle_start_music: f64,
    pub cycle_end_music: f64,
    pub tempo: f64,
    pub time_sig_numerator: i32,
    pub time_sig_denominator: i32,
    pub chord: Chord,
    pub smpte_offset_subframes: i32,
    pub frame_rate: FrameRate,
    pub samples_to_next_clock: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ProcessData {
    pub process_mode: i32,
    pub symbolic_sample_size: i32,
    pub num_samples: i32,
    pub num_inputs: i32,
    pub num_outputs: i32,
    pub inputs: *mut AudioBusBuffers,
    pub outputs: *mut AudioBusBuffers,
    pub input_parameter_changes: *mut c_void,
    pub output_parameter_changes: *mut c_void,
    pub input_events: *mut c_void,
    pub output_events: *mut c_void,
    pub process_context: *mut ProcessContext,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ParameterInfo {
    pub id: ParamId,
    pub title: [u16; 128],
    pub short_title: [u16; 128],
    pub units: [u16; 128],
    pub step_count: i32,
    pub default_normalized_value: ParamValue,
    pub unit_id: i32,
    pub flags: i32,
}

// ---- COM vtables ----------------------------------------------------------

#[repr(C)]
pub struct IBStreamVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub read: unsafe extern "system" fn(*mut c_void, *mut c_void, i32, *mut i32) -> Tresult,
    pub write: unsafe extern "system" fn(*mut c_void, *mut c_void, i32, *mut i32) -> Tresult,
    pub seek: unsafe extern "system" fn(*mut c_void, i64, i32, *mut i64) -> Tresult,
    pub tell: unsafe extern "system" fn(*mut c_void, *mut i64) -> Tresult,
}

#[repr(C)]
pub struct IPluginBaseVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub initialize: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub terminate: unsafe extern "system" fn(*mut c_void) -> Tresult,
}

#[repr(C)]
pub struct IPluginFactoryVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub get_factory_info: unsafe extern "system" fn(*mut c_void, *mut PFactoryInfo) -> Tresult,
    pub count_classes: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_class_info: unsafe extern "system" fn(*mut c_void, i32, *mut PClassInfo) -> Tresult,
    pub create_instance: unsafe extern "system" fn(*mut c_void, *const c_char, *const c_char, *mut *mut c_void) -> Tresult,
}

#[repr(C)]
pub struct IPluginFactory2Vtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub get_factory_info: unsafe extern "system" fn(*mut c_void, *mut PFactoryInfo) -> Tresult,
    pub count_classes: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_class_info: unsafe extern "system" fn(*mut c_void, i32, *mut PClassInfo) -> Tresult,
    pub create_instance: unsafe extern "system" fn(*mut c_void, *const c_char, *const c_char, *mut *mut c_void) -> Tresult,
    pub get_class_info2: unsafe extern "system" fn(*mut c_void, i32, *mut PClassInfo2) -> Tresult,
}

#[repr(C)]
pub struct IPluginFactory3Vtable {
    pub base: IPluginFactory2Vtable,
    pub get_class_info_unicode: unsafe extern "system" fn(*mut c_void, i32, *mut PClassInfoW) -> Tresult,
    pub set_host_context: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

#[repr(C)]
pub struct IComponentVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub initialize: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub terminate: unsafe extern "system" fn(*mut c_void) -> Tresult,
    pub get_controller_class_id: unsafe extern "system" fn(*mut c_void, *mut c_char) -> Tresult,
    pub set_io_mode: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
    pub get_bus_count: unsafe extern "system" fn(*mut c_void, i32, i32) -> i32,
    pub get_bus_info: unsafe extern "system" fn(*mut c_void, i32, i32, i32, *mut BusInfo) -> Tresult,
    pub get_routing_info: unsafe extern "system" fn(*mut c_void, *mut RoutingInfo, *mut RoutingInfo) -> Tresult,
    pub activate_bus: unsafe extern "system" fn(*mut c_void, i32, i32, i32, u8) -> Tresult,
    pub set_active: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    pub set_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub get_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

#[repr(C)]
pub struct IParamValueQueueVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub get_parameter_id: unsafe extern "system" fn(*mut c_void) -> ParamId,
    pub get_point_count: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_point: unsafe extern "system" fn(*mut c_void, i32, *mut i32, *mut ParamValue) -> Tresult,
    pub add_point: unsafe extern "system" fn(*mut c_void, i32, ParamValue, *mut i32) -> Tresult,
}

#[repr(C)]
pub struct IParameterChangesVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub get_parameter_count: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_parameter_data: unsafe extern "system" fn(*mut c_void, i32) -> *mut c_void,
    pub add_parameter_data: unsafe extern "system" fn(*mut c_void, *const ParamId, *mut i32) -> *mut c_void,
}

#[repr(C)]
pub struct IEventListVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub get_event_count: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_event: unsafe extern "system" fn(*mut c_void, i32, *mut Event) -> Tresult,
    pub add_event: unsafe extern "system" fn(*mut c_void, *mut Event) -> Tresult,
}

#[repr(C)]
pub struct IAudioProcessorVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub set_bus_arrangements: unsafe extern "system" fn(*mut c_void, *mut SpeakerArrangement, i32, *mut SpeakerArrangement, i32) -> Tresult,
    pub get_bus_arrangement: unsafe extern "system" fn(*mut c_void, i32, i32, *mut SpeakerArrangement) -> Tresult,
    pub can_process_sample_size: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
    pub get_latency_samples: unsafe extern "system" fn(*mut c_void) -> u32,
    pub setup_processing: unsafe extern "system" fn(*mut c_void, *mut ProcessSetup) -> Tresult,
    pub set_processing: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    pub process: unsafe extern "system" fn(*mut c_void, *mut ProcessData) -> Tresult,
    pub get_tail_samples: unsafe extern "system" fn(*mut c_void) -> u32,
}

#[repr(C)]
pub struct IComponentHandlerVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub begin_edit: unsafe extern "system" fn(*mut c_void, ParamId) -> Tresult,
    pub perform_edit: unsafe extern "system" fn(*mut c_void, ParamId, ParamValue) -> Tresult,
    pub end_edit: unsafe extern "system" fn(*mut c_void, ParamId) -> Tresult,
    pub restart_component: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
}

#[repr(C)]
pub struct IEditControllerVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub initialize: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub terminate: unsafe extern "system" fn(*mut c_void) -> Tresult,
    pub set_component_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub set_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub get_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub get_parameter_count: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_parameter_info: unsafe extern "system" fn(*mut c_void, i32, *mut ParameterInfo) -> Tresult,
    pub get_param_string_by_value: unsafe extern "system" fn(*mut c_void, ParamId, ParamValue, *mut u16) -> Tresult,
    pub get_param_value_by_string: unsafe extern "system" fn(*mut c_void, ParamId, *mut u16, *mut ParamValue) -> Tresult,
    pub normalized_param_to_plain: unsafe extern "system" fn(*mut c_void, ParamId, ParamValue) -> ParamValue,
    pub plain_param_to_normalized: unsafe extern "system" fn(*mut c_void, ParamId, ParamValue) -> ParamValue,
    pub get_param_normalized: unsafe extern "system" fn(*mut c_void, ParamId) -> ParamValue,
    pub set_param_normalized: unsafe extern "system" fn(*mut c_void, ParamId, ParamValue) -> Tresult,
    pub set_component_handler: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub create_view: unsafe extern "system" fn(*mut c_void, *const c_char) -> *mut c_void,
}

#[repr(C)]
pub struct IMidiMappingVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub get_midi_controller_assignment: unsafe extern "system" fn(*mut c_void, i32, i16, i16, *mut ParamId) -> Tresult,
}

#[repr(C)]
pub struct IHostApplicationVtable {
    pub query_interface: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub get_name: unsafe extern "system" fn(*mut c_void, *mut u16) -> Tresult,
    pub create_instance: unsafe extern "system" fn(*mut c_void, *mut c_char, *mut c_char, *mut *mut c_void) -> Tresult,
}

const _: () = {
    assert!(std::mem::size_of::<PFactoryInfo>() == 452);
    assert!(std::mem::size_of::<PClassInfo>() == 116);
    assert!(std::mem::size_of::<PClassInfo2>() == 440);
    assert!(std::mem::size_of::<PClassInfoW>() == 696);
    assert!(std::mem::size_of::<BusInfo>() == 276);
    assert!(std::mem::size_of::<Event>() == 48);
    assert!(std::mem::size_of::<ProcessSetup>() == 24);
    assert!(std::mem::size_of::<AudioBusBuffers>() == 24);
    assert!(std::mem::size_of::<ProcessContext>() == 112);
    assert!(std::mem::size_of::<ProcessData>() == 80);
    assert!(std::mem::size_of::<ParameterInfo>() == 792);
};
