#![allow(non_snake_case, unsafe_op_in_unsafe_fn)]

#[path = "../abi/vst3_abi.rs"]
mod vst3_abi;
use std::ffi::{c_char, c_void};
use std::mem::offset_of;
use vst3_abi::*;

const NAME: &str = "Soundloop VST3 Test Multi";
const CID_COMP: [u8; 16] = uid(0x534C5334, 0x4D554C54, 0x49000001, 0x00000003);
const CID_CTRL: [u8; 16] = uid(0x534C5334, 0x4D554C54, 0x43000001, 0x00000004);
const GAIN_LO: f64 = -60.0;
const GAIN_HI: f64 = 24.0;

#[repr(C)]
struct Comp {
    comp_vtbl: *const IComponentVtable,
    proc_vtbl: *const IAudioProcessorVtable,
    refs: u32,
    v: f64,
}

#[repr(C)]
struct Ctrl {
    ctrl_vtbl: *const IEditControllerVtable,
    refs: u32,
    v: f64,
}

unsafe fn p_comp(this: *mut c_void) -> *mut Comp {
    (this as *mut u8).sub(offset_of!(Comp, comp_vtbl)) as *mut Comp
}
unsafe fn p_proc(this: *mut c_void) -> *mut Comp {
    (this as *mut u8).sub(offset_of!(Comp, proc_vtbl)) as *mut Comp
}
unsafe fn p_ctrl(this: *mut c_void) -> *mut Ctrl {
    (this as *mut u8).sub(offset_of!(Ctrl, ctrl_vtbl)) as *mut Ctrl
}

fn set_bytes<const N: usize>(dst: &mut [u8; N], s: &[u8]) {
    dst.fill(0);
    let n = s.len().min(N.saturating_sub(1));
    dst[..n].copy_from_slice(&s[..n]);
}

fn write_name(dst: &mut [u16], name: &str) {
    dst.fill(0);
    for (i, u) in name.encode_utf16().enumerate() {
        if i + 1 >= dst.len() { break; }
        dst[i] = u;
    }
}

fn clamp_norm(n: f64) -> f64 {
    if n.is_nan() { 0.0 } else if n < 0.0 { 0.0 } else if n > 1.0 { 1.0 } else { n }
}

fn norm_to_plain(n: f64) -> f64 { GAIN_LO + clamp_norm(n) * (GAIN_HI - GAIN_LO) }
fn plain_to_norm(v: f64) -> f64 { ((v - GAIN_LO) / (GAIN_HI - GAIN_LO)).clamp(0.0, 1.0) }

unsafe fn comp_release_inner(p: *mut Comp) -> u32 {
    if (*p).refs > 0 { (*p).refs -= 1; }
    if (*p).refs == 0 { drop(Box::from_raw(p)); 0 } else { (*p).refs }
}

unsafe fn ctrl_release_inner(p: *mut Ctrl) -> u32 {
    if (*p).refs > 0 { (*p).refs -= 1; }
    if (*p).refs == 0 { drop(Box::from_raw(p)); 0 } else { (*p).refs }
}

unsafe fn comp_qi(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    if obj.is_null() { return K_NO_INTERFACE; }
    let p = p_comp(this);
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_ICOMPONENT) {
        *obj = p as *mut c_void;
    } else if iid_eq(iid, &IID_IAUDIOPROCESSOR) {
        *obj = std::ptr::addr_of_mut!((*p).proc_vtbl) as *mut c_void;
    } else {
        *obj = std::ptr::null_mut();
        return K_NO_INTERFACE;
    }
    (*p).refs += 1;
    K_RESULT_OK
}
unsafe extern "system" fn comp_qi_fn(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult { comp_qi(this, iid, obj) }
unsafe extern "system" fn comp_add_ref(this: *mut c_void) -> u32 { let p = p_comp(this); (*p).refs += 1; (*p).refs }
unsafe extern "system" fn comp_release(this: *mut c_void) -> u32 { comp_release_inner(p_comp(this)) }
unsafe extern "system" fn comp_initialize(_this: *mut c_void, _ctx: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn comp_terminate(_this: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn comp_get_controller_class_id(_this: *mut c_void, id: *mut c_char) -> Tresult {
    if id.is_null() { return K_INVALID_ARGUMENT; }
    std::ptr::copy_nonoverlapping(CID_CTRL.as_ptr(), id as *mut u8, 16);
    K_RESULT_OK
}
unsafe extern "system" fn comp_set_io_mode(_this: *mut c_void, _mode: i32) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn comp_get_bus_count(_this: *mut c_void, media_type: i32, dir: i32) -> i32 {
    if media_type != K_AUDIO { return 0; }
    if dir == K_INPUT { 2 } else if dir == K_OUTPUT { 3 } else { 0 }
}
unsafe extern "system" fn comp_get_bus_info(_this: *mut c_void, media_type: i32, dir: i32, index: i32, bus: *mut BusInfo) -> Tresult {
    if media_type != K_AUDIO || bus.is_null() { return K_INVALID_ARGUMENT; }
    if dir == K_INPUT {
        if index < 0 || index >= 2 { return K_INVALID_ARGUMENT; }
    } else if dir == K_OUTPUT {
        if index < 0 || index >= 3 { return K_INVALID_ARGUMENT; }
    } else { return K_INVALID_ARGUMENT; }
    let bus = &mut *bus;
    *bus = std::mem::zeroed();
    bus.media_type = K_AUDIO;
    bus.direction = dir;
    bus.channel_count = 2;
    bus.bus_type = if index == 0 { K_MAIN } else { K_AUX };
    bus.flags = K_DEFAULT_ACTIVE;
    let name = if dir == K_INPUT {
        if index == 0 { "Main In" } else { "Sidechain In" }
    } else if index == 0 { "Main Out" } else if index == 1 { "Aux 1 Out" } else { "Aux 2 Out" };
    write_name(&mut bus.name, name);
    K_RESULT_OK
}
unsafe extern "system" fn comp_get_routing_info(_this: *mut c_void, _a: *mut RoutingInfo, _b: *mut RoutingInfo) -> Tresult { K_NOT_IMPLEMENTED }
unsafe extern "system" fn comp_activate_bus(_this: *mut c_void, _ty: i32, _dir: i32, _index: i32, _state: u8) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn comp_set_active(_this: *mut c_void, _state: u8) -> Tresult { K_RESULT_OK }

unsafe fn state_read_value(s: *mut c_void) -> Result<f64, ()> {
    if s.is_null() { return Err(()); }
    let mut b = [0u8; 16];
    let mut got = 0i32;
    let vt = vtable::<IBStreamVtable>(s);
    let r = (vt.read)(s, b.as_mut_ptr() as *mut c_void, 16, &mut got);
    if r != K_RESULT_OK || got != 16 { return Err(()); }
    let magic = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let ver = u32::from_le_bytes([b[4], b[5], b[6], b[7]]);
    if magic != 0x33534D56 || ver != 1 { return Err(()); }
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[8..16]);
    Ok(f64::from_le_bytes(a))
}

unsafe fn state_write_value(s: *mut c_void, v: f64) -> Tresult {
    if s.is_null() { return K_RESULT_FALSE; }
    let mut b = [0u8; 16];
    b[0..4].copy_from_slice(&0x33534D56u32.to_le_bytes());
    b[4..8].copy_from_slice(&1u32.to_le_bytes());
    b[8..16].copy_from_slice(&v.to_le_bytes());
    let mut put = 0i32;
    let vt = vtable::<IBStreamVtable>(s);
    let r = (vt.write)(s, b.as_mut_ptr() as *mut c_void, 16, &mut put);
    if r == K_RESULT_OK && put == 16 { K_RESULT_OK } else { K_RESULT_FALSE }
}

unsafe extern "system" fn comp_set_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    let p = p_comp(this);
    match state_read_value(s) {
        Ok(v) => { (*p).v = v.clamp(GAIN_LO, GAIN_HI); K_RESULT_OK }
        Err(_) => K_RESULT_FALSE,
    }
}
unsafe extern "system" fn comp_get_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    state_write_value(s, (*p_comp(this)).v)
}

unsafe extern "system" fn proc_qi(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    if obj.is_null() { return K_NO_INTERFACE; }
    let p = p_proc(this);
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IAUDIOPROCESSOR) {
        *obj = std::ptr::addr_of_mut!((*p).proc_vtbl) as *mut c_void;
    } else if iid_eq(iid, &IID_ICOMPONENT) {
        *obj = p as *mut c_void;
    } else {
        *obj = std::ptr::null_mut();
        return K_NO_INTERFACE;
    }
    (*p).refs += 1;
    K_RESULT_OK
}
unsafe extern "system" fn proc_add_ref(this: *mut c_void) -> u32 { let p = p_proc(this); (*p).refs += 1; (*p).refs }
unsafe extern "system" fn proc_release(this: *mut c_void) -> u32 { comp_release_inner(p_proc(this)) }
unsafe extern "system" fn proc_set_bus_arrangements(_this: *mut c_void, inputs: *mut SpeakerArrangement, nin: i32, outputs: *mut SpeakerArrangement, nout: i32) -> Tresult {
    if nin != 2 || nout != 3 || inputs.is_null() || outputs.is_null() { return K_RESULT_FALSE; }
    for i in 0..2 {
        if *inputs.add(i) != K_SPEAKER_STEREO { return K_RESULT_FALSE; }
    }
    for i in 0..3 {
        if *outputs.add(i) != K_SPEAKER_STEREO { return K_RESULT_FALSE; }
    }
    K_RESULT_TRUE
}
unsafe extern "system" fn proc_get_bus_arrangement(_this: *mut c_void, dir: i32, index: i32, arr: *mut SpeakerArrangement) -> Tresult {
    if arr.is_null() { return K_INVALID_ARGUMENT; }
    if dir == K_INPUT {
        if index < 0 || index >= 2 { return K_INVALID_ARGUMENT; }
    } else if dir == K_OUTPUT {
        if index < 0 || index >= 3 { return K_INVALID_ARGUMENT; }
    } else { return K_INVALID_ARGUMENT; }
    *arr = K_SPEAKER_STEREO;
    K_RESULT_OK
}
unsafe extern "system" fn proc_can_process_sample_size(_this: *mut c_void, s: i32) -> Tresult {
    if s == K_SAMPLE32 { K_RESULT_TRUE } else { K_RESULT_FALSE }
}
unsafe extern "system" fn proc_get_latency_samples(_this: *mut c_void) -> u32 { 0 }
unsafe extern "system" fn proc_setup_processing(_this: *mut c_void, _setup: *mut ProcessSetup) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn proc_set_processing(_this: *mut c_void, _state: u8) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn proc_get_tail_samples(_this: *mut c_void) -> u32 { 0 }

fn set_norm(p: &mut Comp, n: f64) { p.v = norm_to_plain(n); }

unsafe extern "system" fn proc_process(this: *mut c_void, d: *mut ProcessData) -> Tresult {
    if d.is_null() { return K_INVALID_ARGUMENT; }
    let d = &mut *d;
    if d.num_inputs < 2 || d.num_outputs < 3 || d.inputs.is_null() || d.outputs.is_null() { return K_RESULT_FALSE; }
    let pc = d.input_parameter_changes;
    let mut q: [*mut c_void; 8] = [std::ptr::null_mut(); 8];
    let mut np = [0i32; 8];
    let mut ix = [0i32; 8];
    let mut nq = if !pc.is_null() {
        (vtable::<IParameterChangesVtable>(pc).get_parameter_count)(pc)
    } else { 0 };
    if nq > 8 { nq = 8; }
    if nq < 0 { nq = 0; }
    for k in 0..nq as usize {
        q[k] = (vtable::<IParameterChangesVtable>(pc).get_parameter_data)(pc, k as i32);
        np[k] = if !q[k].is_null() { (vtable::<IParamValueQueueVtable>(q[k]).get_point_count)(q[k]) } else { 0 };
        ix[k] = 0;
    }
    let in0 = &*d.inputs;
    let in1 = &*d.inputs.add(1);
    let out0 = &*d.outputs;
    let out1 = &*d.outputs.add(1);
    let out2 = &*d.outputs.add(2);
    let main_p = in0.ptrs.channel_buffers32;
    let sc_p = in1.ptrs.channel_buffers32;
    let o0 = out0.ptrs.channel_buffers32;
    let o1 = out1.ptrs.channel_buffers32;
    let o2 = out2.ptrs.channel_buffers32;
    if main_p.is_null() || o0.is_null() || o1.is_null() || o2.is_null() { return K_RESULT_FALSE; }
    let plug = &mut *p_proc(this);
    for i in 0..d.num_samples {
        for k in 0..nq as usize {
            while ix[k] < np[k] {
                if q[k].is_null() { break; }
                let mut off = 0i32;
                let mut val = 0f64;
                let r = (vtable::<IParamValueQueueVtable>(q[k]).get_point)(q[k], ix[k], &mut off, &mut val);
                if r != K_RESULT_OK || off > i { break; }
                let id = (vtable::<IParamValueQueueVtable>(q[k]).get_parameter_id)(q[k]);
                if id == 1u32 { set_norm(plug, val); }
                ix[k] += 1;
            }
        }
        let g = 10.0f64.powf(plug.v / 20.0);
        let idx = i as usize;
        for ch in 0..2usize {
            let mp = *main_p.add(ch);
            let ml = if mp.is_null() { 0.0f64 } else { *mp.add(idx) as f64 };
            let sp = if sc_p.is_null() { std::ptr::null_mut() } else { *sc_p.add(ch) };
            let scv = if sp.is_null() { 0.0f64 } else { *sp.add(idx) as f64 };
            let d0 = *o0.add(ch);
            if !d0.is_null() { *d0.add(idx) = ((ml + scv * 0.5) * g) as f32; }
            let d1 = *o1.add(ch);
            if !d1.is_null() { *d1.add(idx) = (scv * g) as f32; }
            let d2 = *o2.add(ch);
            if !d2.is_null() { *d2.add(idx) = (ml * -0.5) as f32; }
        }
    }
    K_RESULT_OK
}

unsafe extern "system" fn ctrl_qi(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    if obj.is_null() { return K_NO_INTERFACE; }
    let p = p_ctrl(this);
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IEDITCONTROLLER) {
        *obj = p as *mut c_void;
    } else {
        *obj = std::ptr::null_mut();
        return K_NO_INTERFACE;
    }
    (*p).refs += 1;
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_add_ref(this: *mut c_void) -> u32 { let p = p_ctrl(this); (*p).refs += 1; (*p).refs }
unsafe extern "system" fn ctrl_release(this: *mut c_void) -> u32 { ctrl_release_inner(p_ctrl(this)) }
unsafe extern "system" fn ctrl_initialize(_this: *mut c_void, _ctx: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn ctrl_terminate(_this: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn ctrl_set_component_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    let p = p_ctrl(this);
    match state_read_value(s) {
        Ok(v) => { (*p).v = v.clamp(GAIN_LO, GAIN_HI); K_RESULT_OK }
        Err(_) => K_RESULT_FALSE,
    }
}
unsafe extern "system" fn ctrl_set_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    let p = p_ctrl(this);
    match state_read_value(s) {
        Ok(v) => { (*p).v = v.clamp(GAIN_LO, GAIN_HI); K_RESULT_OK }
        Err(_) => K_RESULT_FALSE,
    }
}
unsafe extern "system" fn ctrl_get_state(this: *mut c_void, s: *mut c_void) -> Tresult {
    state_write_value(s, (*p_ctrl(this)).v)
}
unsafe extern "system" fn ctrl_get_parameter_count(_this: *mut c_void) -> i32 { 1 }
unsafe extern "system" fn ctrl_get_parameter_info(_this: *mut c_void, i: i32, info: *mut ParameterInfo) -> Tresult {
    if i != 0 || info.is_null() { return K_INVALID_ARGUMENT; }
    let info = &mut *info;
    *info = std::mem::zeroed();
    info.id = 1;
    write_name(&mut info.title, "Gain");
    write_name(&mut info.short_title, "Gain");
    info.step_count = 0;
    info.default_normalized_value = plain_to_norm(0.0);
    info.flags = K_CAN_AUTOMATE;
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_get_param_string_by_value(_this: *mut c_void, id: ParamId, n: ParamValue, s: *mut u16) -> Tresult {
    if id != 1 || s.is_null() { return K_INVALID_ARGUMENT; }
    let text = format!("{:.1}", norm_to_plain(n));
    let mut k = 0usize;
    for u in text.encode_utf16() { *s.add(k) = u; k += 1; }
    *s.add(k) = 0;
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_get_param_value_by_string(_this: *mut c_void, _id: ParamId, _s: *mut u16, _value: *mut ParamValue) -> Tresult { K_NOT_IMPLEMENTED }
unsafe extern "system" fn ctrl_normalized_param_to_plain(_this: *mut c_void, _id: ParamId, n: ParamValue) -> ParamValue { norm_to_plain(n) }
unsafe extern "system" fn ctrl_plain_param_to_normalized(_this: *mut c_void, _id: ParamId, plain: ParamValue) -> ParamValue { plain_to_norm(plain) }
unsafe extern "system" fn ctrl_get_param_normalized(this: *mut c_void, id: ParamId) -> ParamValue {
    if id != 1 { return 0.0; }
    plain_to_norm((*p_ctrl(this)).v)
}
unsafe extern "system" fn ctrl_set_param_normalized(this: *mut c_void, id: ParamId, n: ParamValue) -> Tresult {
    if id != 1 { return K_INVALID_ARGUMENT; }
    (*p_ctrl(this)).v = norm_to_plain(n);
    K_RESULT_OK
}
unsafe extern "system" fn ctrl_set_component_handler(_this: *mut c_void, _handler: *mut c_void) -> Tresult { K_RESULT_OK }
unsafe extern "system" fn ctrl_create_view(_this: *mut c_void, _name: *const c_char) -> *mut c_void { std::ptr::null_mut() }

static COMP_VTABLE: IComponentVtable = IComponentVtable {
    query_interface: comp_qi_fn,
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

#[repr(C)]
struct Factory {
    vtbl: *const IPluginFactory3Vtable,
}
unsafe impl Sync for Factory {}
static FACTORY: Factory = Factory { vtbl: &FACTORY_VTABLE };

unsafe extern "system" fn factory_qi(this: *mut c_void, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    if obj.is_null() { return K_NO_INTERFACE; }
    if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IPLUGINFACTORY) || iid_eq(iid, &IID_IPLUGINFACTORY2) || iid_eq(iid, &IID_IPLUGINFACTORY3) {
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
    if info.is_null() { return K_INVALID_ARGUMENT; }
    let info = &mut *info;
    *info = std::mem::zeroed();
    set_bytes(&mut info.vendor, b"Soundloop");
    K_RESULT_OK
}
unsafe extern "system" fn factory_count_classes(_this: *mut c_void) -> i32 { 2 }
unsafe extern "system" fn factory_get_class_info(_this: *mut c_void, idx: i32, info: *mut PClassInfo) -> Tresult {
    if idx < 0 || idx > 1 || info.is_null() { return K_INVALID_ARGUMENT; }
    let info = &mut *info;
    *info = std::mem::zeroed();
    if idx == 0 {
        info.cid = CID_COMP;
        info.cardinality = K_MANY_INSTANCES;
        set_bytes(&mut info.category, b"Audio Module Class");
        set_bytes(&mut info.name, NAME.as_bytes());
    } else {
        info.cid = CID_CTRL;
        info.cardinality = K_MANY_INSTANCES;
        set_bytes(&mut info.category, b"Component Controller Class");
        set_bytes(&mut info.name, NAME.as_bytes());
    }
    K_RESULT_OK
}
unsafe extern "system" fn factory_create_instance(_this: *mut c_void, cid: *const c_char, iid: *const c_char, obj: *mut *mut c_void) -> Tresult {
    if cid.is_null() || iid.is_null() || obj.is_null() { return K_NO_INTERFACE; }
    if iid_eq(cid, &CID_COMP) {
        if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_ICOMPONENT) {
            let p = Box::into_raw(Box::new(Comp { comp_vtbl: &COMP_VTABLE, proc_vtbl: &PROC_VTABLE, refs: 1, v: 0.0 }));
            *obj = p as *mut c_void;
            return K_RESULT_OK;
        }
        if iid_eq(iid, &IID_IAUDIOPROCESSOR) {
            let p = Box::into_raw(Box::new(Comp { comp_vtbl: &COMP_VTABLE, proc_vtbl: &PROC_VTABLE, refs: 1, v: 0.0 }));
            *obj = std::ptr::addr_of_mut!((*p).proc_vtbl) as *mut c_void;
            return K_RESULT_OK;
        }
        *obj = std::ptr::null_mut();
        return K_NO_INTERFACE;
    }
    if iid_eq(cid, &CID_CTRL) {
        if iid_eq(iid, &IID_FUNKNOWN) || iid_eq(iid, &IID_IEDITCONTROLLER) {
            let p = Box::into_raw(Box::new(Ctrl { ctrl_vtbl: &CTRL_VTABLE, refs: 1, v: 0.0 }));
            *obj = p as *mut c_void;
            return K_RESULT_OK;
        }
        *obj = std::ptr::null_mut();
        return K_NO_INTERFACE;
    }
    *obj = std::ptr::null_mut();
    K_NO_INTERFACE
}
unsafe extern "system" fn factory_get_class_info2(_this: *mut c_void, idx: i32, info: *mut PClassInfo2) -> Tresult {
    if idx < 0 || idx > 1 || info.is_null() { return K_INVALID_ARGUMENT; }
    let info = &mut *info;
    *info = std::mem::zeroed();
    if idx == 0 {
        info.cid = CID_COMP;
        info.cardinality = K_MANY_INSTANCES;
        set_bytes(&mut info.category, b"Audio Module Class");
        set_bytes(&mut info.name, NAME.as_bytes());
        set_bytes(&mut info.sub_categories, b"Fx");
    } else {
        info.cid = CID_CTRL;
        info.cardinality = K_MANY_INSTANCES;
        set_bytes(&mut info.category, b"Component Controller Class");
        set_bytes(&mut info.name, NAME.as_bytes());
    }
    set_bytes(&mut info.vendor, b"Soundloop");
    set_bytes(&mut info.version, b"1.0.0");
    set_bytes(&mut info.sdk_version, b"VST 3.7");
    K_RESULT_OK
}
unsafe extern "system" fn factory_unicode(_this: *mut c_void, _idx: i32, _info: *mut PClassInfoW) -> Tresult { K_NOT_IMPLEMENTED }
unsafe extern "system" fn factory_set_context(_: *mut c_void, _: *mut c_void) -> Tresult { K_NOT_IMPLEMENTED }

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

#[unsafe(no_mangle)]
pub unsafe extern "system" fn GetPluginFactory() -> *mut c_void { &FACTORY as *const Factory as *mut c_void }
#[cfg(windows)]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn InitDll() -> u8 { 1 }
#[cfg(windows)]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn ExitDll() -> u8 { 1 }
#[cfg(all(not(windows), not(any(target_os = "macos", soundloop_macos_check))))]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn ModuleEntry(_module: *mut c_void) -> u8 { 1 }
#[cfg(all(not(windows), not(any(target_os = "macos", soundloop_macos_check))))]
#[unsafe(no_mangle)]
pub unsafe extern "system" fn ModuleExit() -> u8 { 1 }
#[cfg(any(target_os = "macos", soundloop_macos_check))]
static BUNDLE_ENTERED: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);
#[cfg(any(target_os = "macos", soundloop_macos_check))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bundleEntry(bundle: *mut c_void) -> u8 {
    if bundle.is_null() { return 0; }
    BUNDLE_ENTERED.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    1
}
#[cfg(any(target_os = "macos", soundloop_macos_check))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bundleExit() -> u8 {
    if BUNDLE_ENTERED.fetch_sub(1, std::sync::atomic::Ordering::SeqCst) <= 0 { std::process::abort(); }
    1
}
