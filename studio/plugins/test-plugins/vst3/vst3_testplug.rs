// vst3_testplug.rs — shared Rust implementation of testgain.vst3/testcrash.vst3.
#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

use crate::vst3_abi::*;
use std::ffi::{c_char, c_void};
use std::mem::offset_of;

struct PDef {
    id: ParamId,
    name: &'static str,
    lo: f64,
    hi: f64,
    def: f64,
    steps: i32,
}

static P_GAIN: [PDef; 1] = [PDef { id: 1, name: "Gain", lo: -60.0, hi: 24.0, def: 0.0, steps: 0 }];
static P_CRASH: [PDef; 2] = [
    PDef { id: 1, name: "Crash", lo: 0.0, hi: 1.0, def: 0.0, steps: 1 },
    PDef { id: 2, name: "Hang", lo: 0.0, hi: 1.0, def: 0.0, steps: 1 },
];

const NORMAL_NAME: &str = "Soundloop VST3 Test Gain";
const CRASH_NAME: &str = "Soundloop VST3 Crash Test — 音";
const CID_GAIN: [u8; 16] = uid(0x534C5333, 0x54474149, 0x4E000001, 0x00000001);
const CID_CRASH: [u8; 16] = uid(0x534C5333, 0x54435241, 0x53480001, 0x00000002);

fn pdefs(crash: bool) -> &'static [PDef] {
    if crash { &P_CRASH } else { &P_GAIN }
}

fn find_pdef(crash: bool, id: ParamId) -> Option<(usize, &'static PDef)> {
    pdefs(crash).iter().enumerate().find(|(_, d)| d.id == id)
}

fn set_bytes<const N: usize>(dst: &mut [u8; N], s: &[u8]) {
    dst.fill(0);
    let n = s.len().min(N.saturating_sub(1));
    dst[..n].copy_from_slice(&s[..n]);
}

fn write_name_u16(dst: &mut [u16], name: &str) {
    dst.fill(0);
    for (i, u) in name.encode_utf16().enumerate() {
        if i + 1 >= dst.len() {
            break;
        }
        dst[i] = u;
    }
}

#[repr(C)]
struct TestPlug {
    comp_vtbl: *const IComponentVtable,
    proc_vtbl: *const IAudioProcessorVtable,
    ctrl_vtbl: *const IEditControllerVtable,
    midi_vtbl: *const IMidiMappingVtable,
    refs: u32,
    crash: bool,
    v: [f64; 2],
}

unsafe fn p_comp(this: *mut c_void) -> *mut TestPlug {
    this as *mut TestPlug
}
unsafe fn p_proc(this: *mut c_void) -> *mut TestPlug {
    (this as *mut u8).sub(offset_of!(TestPlug, proc_vtbl)) as *mut TestPlug
}
unsafe fn p_ctrl(this: *mut c_void) -> *mut TestPlug {
    (this as *mut u8).sub(offset_of!(TestPlug, ctrl_vtbl)) as *mut TestPlug
}
unsafe fn p_midi(this: *mut c_void) -> *mut TestPlug {
    (this as *mut u8).sub(offset_of!(TestPlug, midi_vtbl)) as *mut TestPlug
}

unsafe fn plug_query_interface(
    parent: *mut TestPlug,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() {
        return K_NO_INTERFACE;
    }
    if iid.is_null() {
        *obj = std::ptr::null_mut();
        return K_NO_INTERFACE;
    }
    if iid_eq(iid, &IID_FUNKNOWN)
        || iid_eq(iid, &IID_ICOMPONENT)
        || iid_eq(iid, &IID_IPLUGINBASE)
    {
        *obj = parent as *mut c_void;
    } else if iid_eq(iid, &IID_IAUDIOPROCESSOR) {
        *obj = std::ptr::addr_of_mut!((*parent).proc_vtbl) as *mut c_void;
    } else if iid_eq(iid, &IID_IEDITCONTROLLER) {
        *obj = std::ptr::addr_of_mut!((*parent).ctrl_vtbl) as *mut c_void;
    } else if iid_eq(iid, &IID_IMIDIMAPPING) {
        *obj = std::ptr::addr_of_mut!((*parent).midi_vtbl) as *mut c_void;
    } else {
        *obj = std::ptr::null_mut();
        return K_NO_INTERFACE;
    }
    (*parent).refs += 1;
    K_RESULT_OK
}

unsafe fn plug_add_ref(parent: *mut TestPlug) -> u32 {
    (*parent).refs += 1;
    (*parent).refs
}

unsafe fn plug_release(parent: *mut TestPlug) -> u32 {
    if (*parent).refs > 0 {
        (*parent).refs -= 1;
    }
    if (*parent).refs == 0 {
        drop(Box::from_raw(parent));
        0
    } else {
        (*parent).refs
    }
}

// ---- IComponent -----------------------------------------------------------

unsafe extern "system" fn comp_qi(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    plug_query_interface(p_comp(this), iid, obj)
}
unsafe extern "system" fn comp_add_ref(this: *mut c_void) -> u32 {
    plug_add_ref(p_comp(this))
}
unsafe extern "system" fn comp_release(this: *mut c_void) -> u32 {
    plug_release(p_comp(this))
}
unsafe extern "system" fn comp_initialize(_this: *mut c_void, _ctx: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn comp_terminate(_this: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn comp_get_controller_class_id(_this: *mut c_void, _id: *mut c_char) -> Tresult {
    K_NOT_IMPLEMENTED
}
unsafe extern "system" fn comp_set_io_mode(_this: *mut c_void, _mode: i32) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn comp_get_bus_count(_this: *mut c_void, media_type: i32, _dir: i32) -> i32 {
    if media_type == K_AUDIO { 1 } else { 0 }
}
unsafe extern "system" fn comp_get_bus_info(
    _this: *mut c_void,
    media_type: i32,
    dir: i32,
    index: i32,
    bus: *mut BusInfo,
) -> Tresult {
    if media_type != K_AUDIO || index != 0 || bus.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let bus = &mut *bus;
    *bus = std::mem::zeroed();
    bus.media_type = K_AUDIO;
    bus.direction = dir;
    bus.channel_count = 2;
    bus.bus_type = K_MAIN;
    bus.flags = K_DEFAULT_ACTIVE;
    let name = if dir == K_INPUT { "Input" } else { "Output" };
    for (i, u) in name.encode_utf16().enumerate() {
        if i < 128 {
            bus.name[i] = u;
        }
    }
    K_RESULT_OK
}
unsafe extern "system" fn comp_get_routing_info(
    _this: *mut c_void,
    _in_info: *mut RoutingInfo,
    _out_info: *mut RoutingInfo,
) -> Tresult {
    K_NOT_IMPLEMENTED
}
unsafe extern "system" fn comp_activate_bus(
    _this: *mut c_void,
    _ty: i32,
    _dir: i32,
    _index: i32,
    _state: u8,
) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn comp_set_active(_this: *mut c_void, _state: u8) -> Tresult { K_RESULT_OK }

unsafe fn state_set(plug: *mut TestPlug, s: *mut c_void) -> Tresult {
    if s.is_null() {
        return K_RESULT_FALSE;
    }
    let mut b = [0u8; 24];
    let mut got = 0i32;
    let vt = vtable::<IBStreamVtable>(s);
    let r = (vt.read)(s, b.as_mut_ptr() as *mut c_void, 24, &mut got);
    if r != K_RESULT_OK || got != 24 {
        return K_RESULT_FALSE;
    }
    let magic = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let version = u32::from_le_bytes([b[4], b[5], b[6], b[7]]);
    if magic != 0x33564C53 || version != 1 {
        return K_RESULT_FALSE;
    }
    let p = &mut *plug;
    let defs = pdefs(p.crash);
    for i in 0..defs.len() {
        let mut a = [0u8; 8];
        a.copy_from_slice(&b[8 + i * 8..16 + i * 8]);
        let mut val = f64::from_le_bytes(a);
        if val < defs[i].lo { val = defs[i].lo; }
        if val > defs[i].hi { val = defs[i].hi; }
        p.v[i] = val;
    }
    K_RESULT_OK
}

unsafe fn state_get(plug: *mut TestPlug, s: *mut c_void) -> Tresult {
    if s.is_null() {
        return K_RESULT_FALSE;
    }
    let p = &*plug;
    let defs = pdefs(p.crash);
    let mut b = [0u8; 24];
    b[0..4].copy_from_slice(&0x33564C53u32.to_le_bytes());
    b[4..8].copy_from_slice(&1u32.to_le_bytes());
    for i in 0..defs.len() {
        b[8 + i * 8..16 + i * 8].copy_from_slice(&p.v[i].to_le_bytes());
    }
    let mut put = 0i32;
    let vt = vtable::<IBStreamVtable>(s);
    let r = (vt.write)(s, b.as_mut_ptr() as *mut c_void, 24, &mut put);
    if r == K_RESULT_OK && put == 24 { K_RESULT_OK } else { K_RESULT_FALSE }
}

unsafe extern "system" fn comp_set_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    state_set(p_comp(this), s)
}
unsafe extern "system" fn comp_get_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    state_get(p_comp(this), s)
}

// ---- IAudioProcessor ------------------------------------------------------

unsafe extern "system" fn proc_qi(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    plug_query_interface(p_proc(this), iid, obj)
}
unsafe extern "system" fn proc_add_ref(this: *mut c_void) -> u32 {
    plug_add_ref(p_proc(this))
}
unsafe extern "system" fn proc_release(this: *mut c_void) -> u32 {
    plug_release(p_proc(this))
}
unsafe extern "system" fn proc_set_bus_arrangements(
    _this: *mut c_void,
    inputs: *mut SpeakerArrangement,
    nin: i32,
    outputs: *mut SpeakerArrangement,
    nout: i32,
) -> Tresult {
    if nin == 1 && nout == 1 && !inputs.is_null() && !outputs.is_null()
        && *inputs == K_SPEAKER_STEREO && *outputs == K_SPEAKER_STEREO
    {
        K_RESULT_TRUE
    } else {
        K_RESULT_FALSE
    }
}
unsafe extern "system" fn proc_get_bus_arrangement(
    _this: *mut c_void,
    _dir: i32,
    index: i32,
    arr: *mut SpeakerArrangement,
) -> Tresult {
    if index != 0 || arr.is_null() {
        return K_INVALID_ARGUMENT;
    }
    *arr = K_SPEAKER_STEREO;
    K_RESULT_OK
}
unsafe extern "system" fn proc_can_process_sample_size(_this: *mut c_void, s: i32) -> Tresult {
    if s == K_SAMPLE32 { K_RESULT_TRUE } else { K_RESULT_FALSE }
}
unsafe extern "system" fn proc_get_latency_samples(_this: *mut c_void) -> u32 { 0 }
unsafe extern "system" fn proc_setup_processing(
    _this: *mut c_void,
    _setup: *mut ProcessSetup,
) -> Tresult {
    K_RESULT_OK
}
// Like the SDK SyncDelay sample, the gain fixture needs no start/stop callback.
unsafe extern "system" fn proc_set_processing(this: *mut c_void, _state: u8) -> Tresult {
    if (*p_proc(this)).crash { K_RESULT_OK } else { K_NOT_IMPLEMENTED }
}
unsafe extern "system" fn proc_get_tail_samples(_this: *mut c_void) -> u32 { 0 }

fn set_norm(p: &mut TestPlug, id: ParamId, n: f64) {
    let Some((idx, def)) = find_pdef(p.crash, id) else { return };
    let n = if n.is_nan() {
        0.0
    } else if n < 0.0 {
        0.0
    } else if n > 1.0 {
        1.0
    } else {
        n
    };
    p.v[idx] = def.lo + n * (def.hi - def.lo);
}

unsafe extern "system" fn proc_process(this: *mut c_void, d: *mut ProcessData) -> Tresult {
    if d.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let d = &mut *d;
    let pc = d.input_parameter_changes;
    let mut q: [*mut c_void; 8] = [std::ptr::null_mut(); 8];
    let mut np = [0i32; 8];
    let mut ix = [0i32; 8];
    let mut nq = if !pc.is_null() {
        (vtable::<IParameterChangesVtable>(pc).get_parameter_count)(pc)
    } else {
        0
    };
    if nq > 8 { nq = 8; }
    if nq < 0 { nq = 0; }
    for k in 0..nq as usize {
        q[k] = (vtable::<IParameterChangesVtable>(pc).get_parameter_data)(pc, k as i32);
        np[k] = if !q[k].is_null() {
            (vtable::<IParamValueQueueVtable>(q[k]).get_point_count)(q[k])
        } else {
            0
        };
        ix[k] = 0;
    }
    if d.num_inputs < 1 || d.num_outputs < 1 || d.inputs.is_null() || d.outputs.is_null() {
        return K_RESULT_FALSE;
    }
    let in_audio = &*d.inputs;
    let out_audio = &*d.outputs;
    let in_ptrs = in_audio.ptrs.channel_buffers32;
    let out_ptrs = out_audio.ptrs.channel_buffers32;
    if in_ptrs.is_null() || out_ptrs.is_null() {
        return K_RESULT_FALSE;
    }
    let in0 = *in_ptrs;
    let in1 = *in_ptrs.add(1);
    let out0 = *out_ptrs;
    let out1 = *out_ptrs.add(1);
    let plug = &mut *p_proc(this);
    let crash = plug.crash;
    let defs_len = pdefs(crash).len();
    for i in 0..d.num_samples {
        for k in 0..nq as usize {
            while ix[k] < np[k] {
                if q[k].is_null() {
                    break;
                }
                let mut off = 0i32;
                let mut val = 0f64;
                let r = (vtable::<IParamValueQueueVtable>(q[k]).get_point)(
                    q[k], ix[k], &mut off, &mut val,
                );
                if r != K_RESULT_OK || off > i {
                    break;
                }
                let id = (vtable::<IParamValueQueueVtable>(q[k]).get_parameter_id)(q[k]);
                set_norm(plug, id, val);
                ix[k] += 1;
            }
        }
        let g = if crash {
            if plug.v[0] >= 0.5 {
                std::process::abort();
            }
            if defs_len > 1 && plug.v[1] >= 0.5 {
                let mut spin = 0u64;
                loop {
                    spin = spin.wrapping_add(1);
                    std::ptr::read_volatile(&spin);
                }
            }
            1.0f64
        } else {
            10.0f64.powf(plug.v[0] / 20.0)
        };
        let idx = i as usize;
        if !in0.is_null() && !out0.is_null() {
            *out0.add(idx) = (*in0.add(idx) as f64 * g) as f32;
        }
        if !in1.is_null() && !out1.is_null() {
            *out1.add(idx) = (*in1.add(idx) as f64 * g) as f32;
        }
    }
    K_RESULT_OK
}

// ---- IEditController ------------------------------------------------------

unsafe extern "system" fn ctrl_qi(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    plug_query_interface(p_ctrl(this), iid, obj)
}
unsafe extern "system" fn ctrl_add_ref(this: *mut c_void) -> u32 {
    plug_add_ref(p_ctrl(this))
}
unsafe extern "system" fn ctrl_release(this: *mut c_void) -> u32 {
    plug_release(p_ctrl(this))
}
unsafe extern "system" fn ctrl_initialize(_this: *mut c_void, _ctx: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn ctrl_terminate(_this: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn ctrl_set_component_state(_this: *mut c_void, _s: *mut c_void) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_set_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    state_set(p_ctrl(this), s)
}
unsafe extern "system" fn ctrl_get_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    state_get(p_ctrl(this), s)
}
unsafe extern "system" fn ctrl_get_parameter_count(this: *mut c_void) -> i32 {
    pdefs((*p_ctrl(this)).crash).len() as i32
}
unsafe extern "system" fn ctrl_get_parameter_info(
    this: *mut c_void,
    i: i32,
    info: *mut ParameterInfo,
) -> Tresult {
    let p = &*p_ctrl(this);
    let defs = pdefs(p.crash);
    if i < 0 || i as usize >= defs.len() || info.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let d = &defs[i as usize];
    let info = &mut *info;
    *info = std::mem::zeroed();
    info.id = d.id;
    write_name_u16(&mut info.title, d.name);
    write_name_u16(&mut info.short_title, d.name);
    info.step_count = d.steps;
    info.default_normalized_value = (d.def - d.lo) / (d.hi - d.lo);
    info.flags = K_CAN_AUTOMATE;
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_get_param_string_by_value(
    this: *mut c_void,
    id: ParamId,
    n: ParamValue,
    s: *mut u16,
) -> Tresult {
    let p = &*p_ctrl(this);
    let Some((_, d)) = find_pdef(p.crash, id) else { return K_INVALID_ARGUMENT };
    if s.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let text = format!("{:.1}", d.lo + n * (d.hi - d.lo));
    let mut k = 0usize;
    for u in text.encode_utf16() {
        *s.add(k) = u;
        k += 1;
    }
    *s.add(k) = 0;
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_get_param_value_by_string(
    _this: *mut c_void,
    _id: ParamId,
    _s: *mut u16,
    _value: *mut ParamValue,
) -> Tresult {
    K_NOT_IMPLEMENTED
}
unsafe extern "system" fn ctrl_normalized_param_to_plain(
    this: *mut c_void,
    id: ParamId,
    n: ParamValue,
) -> ParamValue {
    let p = &*p_ctrl(this);
    match find_pdef(p.crash, id) {
        Some((_, d)) => d.lo + n * (d.hi - d.lo),
        None => n,
    }
}
unsafe extern "system" fn ctrl_plain_param_to_normalized(
    this: *mut c_void,
    id: ParamId,
    plain: ParamValue,
) -> ParamValue {
    let p = &*p_ctrl(this);
    match find_pdef(p.crash, id) {
        Some((_, d)) => (plain - d.lo) / (d.hi - d.lo),
        None => plain,
    }
}
unsafe extern "system" fn ctrl_get_param_normalized(this: *mut c_void, id: ParamId) -> ParamValue {
    let p = &*p_ctrl(this);
    match find_pdef(p.crash, id) {
        Some((idx, d)) => (p.v[idx] - d.lo) / (d.hi - d.lo),
        None => 0.0,
    }
}
unsafe extern "system" fn ctrl_set_param_normalized(
    this: *mut c_void,
    id: ParamId,
    n: ParamValue,
) -> Tresult {
    let p = &mut *p_ctrl(this);
    if find_pdef(p.crash, id).is_none() {
        return K_INVALID_ARGUMENT;
    }
    set_norm(p, id, n);
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_set_component_handler(
    _this: *mut c_void,
    _handler: *mut c_void,
) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_create_view(_this: *mut c_void, _name: *const c_char) -> *mut c_void {
    std::ptr::null_mut()
}

// ---- IMidiMapping ---------------------------------------------------------

unsafe extern "system" fn midi_qi(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    plug_query_interface(p_midi(this), iid, obj)
}
unsafe extern "system" fn midi_add_ref(this: *mut c_void) -> u32 {
    plug_add_ref(p_midi(this))
}
unsafe extern "system" fn midi_release(this: *mut c_void) -> u32 {
    plug_release(p_midi(this))
}
unsafe extern "system" fn midi_get_assignment(
    this: *mut c_void,
    _bus_index: i32,
    _channel: i16,
    cc: i16,
    id: *mut ParamId,
) -> Tresult {
    let p = &*p_midi(this);
    if !p.crash && cc == 7 {
        if !id.is_null() {
            *id = 1;
        }
        return K_RESULT_OK;
    }
    K_RESULT_FALSE
}

static COMP_VTABLE: IComponentVtable = IComponentVtable {
    query_interface: comp_qi,
    add_ref: comp_add_ref,
    release: comp_release,
    initialize: comp_initialize,
    terminate: comp_terminate,
    get_controller_class_id: comp_get_controller_class_id,
    set_io_mode: comp_set_io_mode,
    get_bus_count: comp_get_bus_count,
    get_bus_info: comp_get_bus_info,
    get_routing_info: comp_get_routing_info,
    activate_bus: comp_activate_bus,
    set_active: comp_set_active,
    set_state: comp_set_state,
    get_state: comp_get_state,
};

static PROC_VTABLE: IAudioProcessorVtable = IAudioProcessorVtable {
    query_interface: proc_qi,
    add_ref: proc_add_ref,
    release: proc_release,
    set_bus_arrangements: proc_set_bus_arrangements,
    get_bus_arrangement: proc_get_bus_arrangement,
    can_process_sample_size: proc_can_process_sample_size,
    get_latency_samples: proc_get_latency_samples,
    setup_processing: proc_setup_processing,
    set_processing: proc_set_processing,
    process: proc_process,
    get_tail_samples: proc_get_tail_samples,
};

static CTRL_VTABLE: IEditControllerVtable = IEditControllerVtable {
    query_interface: ctrl_qi,
    add_ref: ctrl_add_ref,
    release: ctrl_release,
    initialize: ctrl_initialize,
    terminate: ctrl_terminate,
    set_component_state: ctrl_set_component_state,
    set_state: ctrl_set_state,
    get_state: ctrl_get_state,
    get_parameter_count: ctrl_get_parameter_count,
    get_parameter_info: ctrl_get_parameter_info,
    get_param_string_by_value: ctrl_get_param_string_by_value,
    get_param_value_by_string: ctrl_get_param_value_by_string,
    normalized_param_to_plain: ctrl_normalized_param_to_plain,
    plain_param_to_normalized: ctrl_plain_param_to_normalized,
    get_param_normalized: ctrl_get_param_normalized,
    set_param_normalized: ctrl_set_param_normalized,
    set_component_handler: ctrl_set_component_handler,
    create_view: ctrl_create_view,
};

static MIDI_VTABLE: IMidiMappingVtable = IMidiMappingVtable {
    query_interface: midi_qi,
    add_ref: midi_add_ref,
    release: midi_release,
    get_midi_controller_assignment: midi_get_assignment,
};

// ---- Factory --------------------------------------------------------------

#[repr(C)]
struct Factory {
    vtbl: *const IPluginFactory3Vtable,
    crash: bool,
}
unsafe impl Sync for Factory {}

static FACTORY_GAIN: Factory = Factory { vtbl: &FACTORY_VTABLE, crash: false };
static FACTORY_CRASH: Factory = Factory { vtbl: &FACTORY_VTABLE, crash: true };

unsafe extern "system" fn factory_qi(
    this: *mut c_void,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() {
        return K_NO_INTERFACE;
    }
    if iid_eq(iid, &IID_FUNKNOWN)
        || iid_eq(iid, &IID_IPLUGINFACTORY)
        || iid_eq(iid, &IID_IPLUGINFACTORY2)
        || iid_eq(iid, &IID_IPLUGINFACTORY3)
    {
        *obj = this;
        K_RESULT_OK
    } else {
        *obj = std::ptr::null_mut();
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn factory_add_ref(_this: *mut c_void) -> u32 { 2 }
unsafe extern "system" fn factory_release(_this: *mut c_void) -> u32 { 1 }
unsafe extern "system" fn factory_get_info(_this: *mut c_void, info: *mut PFactoryInfo) -> Tresult {
    if info.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let info = &mut *info;
    *info = std::mem::zeroed();
    set_bytes(&mut info.vendor, b"Soundloop");
    K_RESULT_OK
}
unsafe extern "system" fn factory_count_classes(_this: *mut c_void) -> i32 { 1 }
unsafe extern "system" fn factory_get_class_info(
    this: *mut c_void,
    idx: i32,
    info: *mut PClassInfo,
) -> Tresult {
    let f = &*(this as *const Factory);
    if f.crash { return K_NOT_IMPLEMENTED; }
    if idx != 0 || info.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let info = &mut *info;
    *info = std::mem::zeroed();
    info.cid = CID_GAIN;
    info.cardinality = K_MANY_INSTANCES;
    set_bytes(&mut info.category, b"Audio Module Class");
    set_bytes(&mut info.name, NORMAL_NAME.as_bytes());
    K_RESULT_OK
}
unsafe extern "system" fn factory_create_instance(
    this: *mut c_void,
    cid: *const c_char,
    iid: *const c_char,
    obj: *mut *mut c_void,
) -> Tresult {
    let f = &*(this as *const Factory);
    if cid.is_null() || iid.is_null() || obj.is_null() {
        return K_NO_INTERFACE;
    }
    let expected = if f.crash { &CID_CRASH } else { &CID_GAIN };
    if !iid_eq(cid, expected) {
        return K_NO_INTERFACE;
    }
    let crash = f.crash;
    let initial = if crash { [P_CRASH[0].def, P_CRASH[1].def] } else { [P_GAIN[0].def, 0.0] };
    let parent = Box::into_raw(Box::new(TestPlug {
        comp_vtbl: &COMP_VTABLE,
        proc_vtbl: &PROC_VTABLE,
        ctrl_vtbl: &CTRL_VTABLE,
        midi_vtbl: &MIDI_VTABLE,
        refs: 1,
        crash,
        v: initial,
    }));
    let r = plug_query_interface(parent, iid, obj);
    plug_release(parent);
    r
}
unsafe extern "system" fn factory_get_class_info2(
    this: *mut c_void,
    idx: i32,
    info: *mut PClassInfo2,
) -> Tresult {
    let f = &*(this as *const Factory);
    if f.crash { return K_NOT_IMPLEMENTED; }
    if idx != 0 || info.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let info = &mut *info;
    *info = std::mem::zeroed();
    info.cid = CID_GAIN;
    info.cardinality = K_MANY_INSTANCES;
    set_bytes(&mut info.category, b"Audio Module Class");
    set_bytes(&mut info.name, NORMAL_NAME.as_bytes());
    set_bytes(&mut info.sub_categories, b"Fx");
    set_bytes(&mut info.vendor, b"Soundloop");
    set_bytes(&mut info.version, b"1.0.0");
    set_bytes(&mut info.sdk_version, b"VST 3.7");
    K_RESULT_OK
}

// Exercise a Unicode-only registration without requiring SDK binaries in CI.
unsafe extern "system" fn factory_unicode(this: *mut c_void, idx: i32, info: *mut PClassInfoW) -> Tresult {
    if idx != 0 || info.is_null() { return K_INVALID_ARGUMENT; }
    if !(*(this as *const Factory)).crash { return K_NOT_IMPLEMENTED; }
    let info = &mut *info;
    *info = std::mem::zeroed();
    info.cid = CID_CRASH;
    info.cardinality = K_MANY_INSTANCES;
    set_bytes(&mut info.category, b"Audio Module Class");
    set_bytes(&mut info.sub_categories, b"Fx");
    write_name_u16(&mut info.name, CRASH_NAME);
    write_name_u16(&mut info.vendor, "Soundloop");
    write_name_u16(&mut info.version, "1.0.0");
    K_RESULT_OK
}

unsafe extern "system" fn factory_set_context(_: *mut c_void, _: *mut c_void) -> Tresult {
    K_NOT_IMPLEMENTED
}

static FACTORY_VTABLE: IPluginFactory3Vtable = IPluginFactory3Vtable {
    base: IPluginFactory2Vtable {
        query_interface: factory_qi,
        add_ref: factory_add_ref,
        release: factory_release,
        get_factory_info: factory_get_info,
        count_classes: factory_count_classes,
        get_class_info: factory_get_class_info,
        create_instance: factory_create_instance,
        get_class_info2: factory_get_class_info2,
    },
    get_class_info_unicode: factory_unicode,
    set_host_context: factory_set_context,
};

pub fn get_plugin_factory(crash: bool) -> *mut c_void {
    if crash {
        &FACTORY_CRASH as *const Factory as *mut c_void
    } else {
        &FACTORY_GAIN as *const Factory as *mut c_void
    }
}

/// macOS bundle entry/exit bookkeeping (VST3 SDK macmain.cpp semantics): every
/// bundleExit must pair with an earlier successful bundleEntry that received a
/// non-null CFBundleRef. An unpaired bundleExit aborts so host tests catch it.
#[cfg(any(target_os = "macos", soundloop_macos_check))]
pub mod mac_entry {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicI32, Ordering};

    static ENTERED: AtomicI32 = AtomicI32::new(0);

    pub fn entry(bundle: *mut c_void) -> u8 {
        if bundle.is_null() {
            return 0;
        }
        ENTERED.fetch_add(1, Ordering::SeqCst);
        1
    }

    pub fn exit() -> u8 {
        if ENTERED.fetch_sub(1, Ordering::SeqCst) <= 0 {
            std::process::abort();
        }
        1
    }
}
