#include "vst3_abi.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define NAME "Soundloop VST3 Test Multi"
static const uint8_t CID_COMP[16] = VST3_UID(0x534C5334u, 0x4D554C54u, 0x49000001u, 0x00000003u);
static const uint8_t CID_CTRL[16] = VST3_UID(0x534C5334u, 0x4D554C54u, 0x43000001u, 0x00000004u);
#define GAIN_LO (-60.0)
#define GAIN_HI (24.0)

typedef struct Comp {
    const IComponentVtable *comp_vtbl;
    const IAudioProcessorVtable *proc_vtbl;
    uint32_t refs;
    double v;
} Comp;

typedef struct Ctrl {
    const IEditControllerVtable *ctrl_vtbl;
    uint32_t refs;
    double v;
} Ctrl;

static Comp *p_comp(void *this) {
    return (Comp *)((uint8_t *)this - offsetof(Comp, comp_vtbl));
}
static Comp *p_proc(void *this) {
    return (Comp *)((uint8_t *)this - offsetof(Comp, proc_vtbl));
}
static Ctrl *p_ctrl(void *this) {
    return (Ctrl *)((uint8_t *)this - offsetof(Ctrl, ctrl_vtbl));
}

static void set_bytes(uint8_t *dst, size_t n, const char *s) {
    memset(dst, 0, n);
    if (n == 0) return;
    size_t len = strlen(s);
    if (len > n - 1) len = n - 1;
    memcpy(dst, s, len);
}

static double clamp_norm(double n) {
    if (isnan(n)) return 0.0;
    if (n < 0.0) return 0.0;
    if (n > 1.0) return 1.0;
    return n;
}

static double norm_to_plain(double n) {
    return GAIN_LO + clamp_norm(n) * (GAIN_HI - GAIN_LO);
}
static double plain_to_norm(double v) {
    double x = (v - GAIN_LO) / (GAIN_HI - GAIN_LO);
    if (x < 0.0) return 0.0;
    if (x > 1.0) return 1.0;
    return x;
}
static double clamp_gain(double v) {
    if (v < GAIN_LO) return GAIN_LO;
    if (v > GAIN_HI) return GAIN_HI;
    return v;
}

static uint32_t comp_release_inner(Comp *p) {
    if (p->refs > 0) p->refs -= 1;
    if (p->refs == 0) {
        free(p);
        return 0;
    }
    return p->refs;
}
static uint32_t ctrl_release_inner(Ctrl *p) {
    if (p->refs > 0) p->refs -= 1;
    if (p->refs == 0) {
        free(p);
        return 0;
    }
    return p->refs;
}

static Tresult comp_qi(void *this, const char *iid, void **obj) {
    if (obj == NULL) return K_NO_INTERFACE;
    Comp *p = p_comp(this);
    if (vst3_iid_eq(iid, IID_FUNKNOWN) || vst3_iid_eq(iid, IID_ICOMPONENT)) {
        *obj = (void *)p;
    } else if (vst3_iid_eq(iid, IID_IAUDIOPROCESSOR)) {
        *obj = (void *)&p->proc_vtbl;
    } else {
        *obj = NULL;
        return K_NO_INTERFACE;
    }
    p->refs += 1;
    return K_RESULT_OK;
}
static Tresult VST3_API comp_qi_fn(void *this, const char *iid, void **obj) {
    return comp_qi(this, iid, obj);
}
static uint32_t VST3_API comp_add_ref(void *this) {
    Comp *p = p_comp(this);
    p->refs += 1;
    return p->refs;
}
static uint32_t VST3_API comp_release(void *this) {
    return comp_release_inner(p_comp(this));
}
static Tresult VST3_API comp_initialize(void *this, void *ctx) {
    (void)this; (void)ctx;
    return K_RESULT_OK;
}
static Tresult VST3_API comp_terminate(void *this) {
    (void)this;
    return K_RESULT_OK;
}
static Tresult VST3_API comp_get_controller_class_id(void *this, char *id) {
    (void)this;
    if (id == NULL) return K_INVALID_ARGUMENT;
    memcpy(id, CID_CTRL, 16);
    return K_RESULT_OK;
}
static Tresult VST3_API comp_set_io_mode(void *this, int32_t mode) {
    (void)this; (void)mode;
    return K_RESULT_OK;
}
static int32_t VST3_API comp_get_bus_count(void *this, int32_t media_type, int32_t dir) {
    (void)this;
    if (media_type != K_AUDIO) return 0;
    if (dir == K_INPUT) return 2;
    if (dir == K_OUTPUT) return 3;
    return 0;
}
static Tresult VST3_API comp_get_bus_info(void *this, int32_t media_type, int32_t dir, int32_t index, BusInfo *bus) {
    (void)this;
    if (media_type != K_AUDIO || bus == NULL) return K_INVALID_ARGUMENT;
    if (dir == K_INPUT) {
        if (index < 0 || index >= 2) return K_INVALID_ARGUMENT;
    } else if (dir == K_OUTPUT) {
        if (index < 0 || index >= 3) return K_INVALID_ARGUMENT;
    } else {
        return K_INVALID_ARGUMENT;
    }
    memset(bus, 0, sizeof(*bus));
    bus->media_type = K_AUDIO;
    bus->direction = dir;
    bus->channel_count = 2;
    bus->bus_type = index == 0 ? K_MAIN : K_AUX;
    bus->flags = K_DEFAULT_ACTIVE;
    const char *name;
    if (dir == K_INPUT) {
        name = index == 0 ? "Main In" : "Sidechain In";
    } else if (index == 0) {
        name = "Main Out";
    } else if (index == 1) {
        name = "Aux 1 Out";
    } else {
        name = "Aux 2 Out";
    }
    vst3_write_u16_utf8(bus->name, 128, name);
    return K_RESULT_OK;
}
static Tresult VST3_API comp_get_routing_info(void *this, RoutingInfo *a, RoutingInfo *b) {
    (void)this; (void)a; (void)b;
    return K_NOT_IMPLEMENTED;
}
static Tresult VST3_API comp_activate_bus(void *this, int32_t ty, int32_t dir, int32_t index, uint8_t state) {
    (void)this; (void)ty; (void)dir; (void)index; (void)state;
    return K_RESULT_OK;
}
static Tresult VST3_API comp_set_active(void *this, uint8_t state) {
    (void)this; (void)state;
    return K_RESULT_OK;
}

static bool state_read_value(void *s, double *out) {
    if (s == NULL) return false;
    uint8_t b[16];
    int32_t got = 0;
    const IBStreamVtable *vt = *(const IBStreamVtable *const *)s;
    Tresult r = vt->read(s, b, 16, &got);
    if (r != K_RESULT_OK || got != 16) return false;
    uint32_t magic = vst3_le_get_u32(&b[0]);
    uint32_t ver = vst3_le_get_u32(&b[4]);
    if (magic != 0x33534D56u || ver != 1u) return false;
    *out = vst3_le_get_f64(&b[8]);
    return true;
}

static Tresult state_write_value(void *s, double v) {
    if (s == NULL) return K_RESULT_FALSE;
    uint8_t b[16];
    vst3_le_put_u32(&b[0], 0x33534D56u);
    vst3_le_put_u32(&b[4], 1u);
    vst3_le_put_f64(&b[8], v);
    int32_t put = 0;
    const IBStreamVtable *vt = *(const IBStreamVtable *const *)s;
    Tresult r = vt->write(s, b, 16, &put);
    if (r == K_RESULT_OK && put == 16) return K_RESULT_OK;
    return K_RESULT_FALSE;
}

static Tresult VST3_API comp_set_state(void *this, void *s) {
    Comp *p = p_comp(this);
    double v = 0.0;
    if (state_read_value(s, &v)) {
        p->v = clamp_gain(v);
        return K_RESULT_OK;
    }
    return K_RESULT_FALSE;
}
static Tresult VST3_API comp_get_state(void *this, void *s) {
    return state_write_value(s, p_comp(this)->v);
}

static Tresult proc_qi(void *this, const char *iid, void **obj) {
    if (obj == NULL) return K_NO_INTERFACE;
    Comp *p = p_proc(this);
    if (vst3_iid_eq(iid, IID_FUNKNOWN) || vst3_iid_eq(iid, IID_IAUDIOPROCESSOR)) {
        *obj = (void *)&p->proc_vtbl;
    } else if (vst3_iid_eq(iid, IID_ICOMPONENT)) {
        *obj = (void *)p;
    } else {
        *obj = NULL;
        return K_NO_INTERFACE;
    }
    p->refs += 1;
    return K_RESULT_OK;
}
static uint32_t VST3_API proc_add_ref(void *this) {
    Comp *p = p_proc(this);
    p->refs += 1;
    return p->refs;
}
static uint32_t VST3_API proc_release(void *this) {
    return comp_release_inner(p_proc(this));
}
static Tresult VST3_API proc_set_bus_arrangements(void *this, SpeakerArrangement *inputs, int32_t nin, SpeakerArrangement *outputs, int32_t nout) {
    (void)this;
    if (nin != 2 || nout != 3 || inputs == NULL || outputs == NULL) return K_RESULT_FALSE;
    for (int i = 0; i < 2; i++) {
        if (inputs[i] != K_SPEAKER_STEREO) return K_RESULT_FALSE;
    }
    for (int i = 0; i < 3; i++) {
        if (outputs[i] != K_SPEAKER_STEREO) return K_RESULT_FALSE;
    }
    return K_RESULT_TRUE;
}
static Tresult VST3_API proc_get_bus_arrangement(void *this, int32_t dir, int32_t index, SpeakerArrangement *arr) {
    (void)this;
    if (arr == NULL) return K_INVALID_ARGUMENT;
    if (dir == K_INPUT) {
        if (index < 0 || index >= 2) return K_INVALID_ARGUMENT;
    } else if (dir == K_OUTPUT) {
        if (index < 0 || index >= 3) return K_INVALID_ARGUMENT;
    } else {
        return K_INVALID_ARGUMENT;
    }
    *arr = K_SPEAKER_STEREO;
    return K_RESULT_OK;
}
static Tresult VST3_API proc_can_process_sample_size(void *this, int32_t s) {
    (void)this;
    return s == K_SAMPLE32 ? K_RESULT_TRUE : K_RESULT_FALSE;
}
static uint32_t VST3_API proc_get_latency_samples(void *this) {
    (void)this;
    return 0;
}
static Tresult VST3_API proc_setup_processing(void *this, ProcessSetup *setup) {
    (void)this; (void)setup;
    return K_RESULT_OK;
}
static Tresult VST3_API proc_set_processing(void *this, uint8_t state) {
    (void)this; (void)state;
    return K_RESULT_OK;
}
static uint32_t VST3_API proc_get_tail_samples(void *this) {
    (void)this;
    return 0;
}

static void set_norm(Comp *p, double n) {
    p->v = norm_to_plain(n);
}

static Tresult VST3_API proc_process(void *this, ProcessData *d) {
    if (d == NULL) return K_INVALID_ARGUMENT;
    if (d->num_inputs < 2 || d->num_outputs < 3 || d->inputs == NULL || d->outputs == NULL) return K_RESULT_FALSE;
    void *pc = d->input_parameter_changes;
    void *q[8];
    int32_t np[8];
    int32_t ix[8];
    for (int k = 0; k < 8; k++) {
        q[k] = NULL;
        np[k] = 0;
        ix[k] = 0;
    }
    int32_t nq = 0;
    if (pc != NULL) {
        const IParameterChangesVtable *pcvt = *(const IParameterChangesVtable *const *)pc;
        nq = pcvt->get_parameter_count(pc);
    }
    if (nq > 8) nq = 8;
    if (nq < 0) nq = 0;
    for (int k = 0; k < nq; k++) {
        const IParameterChangesVtable *pcvt = *(const IParameterChangesVtable *const *)pc;
        q[k] = pcvt->get_parameter_data(pc, k);
        if (q[k] != NULL) {
            const IParamValueQueueVtable *qvt = *(const IParamValueQueueVtable *const *)q[k];
            np[k] = qvt->get_point_count(q[k]);
        } else {
            np[k] = 0;
        }
        ix[k] = 0;
    }
    const AudioBusBuffers *in0 = &d->inputs[0];
    const AudioBusBuffers *in1 = &d->inputs[1];
    const AudioBusBuffers *out0 = &d->outputs[0];
    const AudioBusBuffers *out1 = &d->outputs[1];
    const AudioBusBuffers *out2 = &d->outputs[2];
    float **main_p = in0->ptrs.channel_buffers32;
    float **sc_p = in1->ptrs.channel_buffers32;
    float **o0 = out0->ptrs.channel_buffers32;
    float **o1 = out1->ptrs.channel_buffers32;
    float **o2 = out2->ptrs.channel_buffers32;
    if (main_p == NULL || o0 == NULL || o1 == NULL || o2 == NULL) return K_RESULT_FALSE;
    Comp *plug = p_proc(this);
    for (int32_t i = 0; i < d->num_samples; i++) {
        for (int k = 0; k < nq; k++) {
            while (ix[k] < np[k]) {
                if (q[k] == NULL) break;
                int32_t off = 0;
                double val = 0.0;
                const IParamValueQueueVtable *qvt = *(const IParamValueQueueVtable *const *)q[k];
                Tresult r = qvt->get_point(q[k], ix[k], &off, &val);
                if (r != K_RESULT_OK || off > i) break;
                ParamId id = qvt->get_parameter_id(q[k]);
                if (id == 1u) set_norm(plug, val);
                ix[k] += 1;
            }
        }
        double g = pow(10.0, plug->v / 20.0);
        size_t idx = (size_t)i;
        for (size_t ch = 0; ch < 2; ch++) {
            float *mp = main_p[ch];
            double ml = mp == NULL ? 0.0 : (double)mp[idx];
            float *sp = sc_p == NULL ? NULL : sc_p[ch];
            double scv = sp == NULL ? 0.0 : (double)sp[idx];
            float *d0 = o0[ch];
            if (d0 != NULL) d0[idx] = (float)((ml + scv * 0.5) * g);
            float *d1 = o1[ch];
            if (d1 != NULL) d1[idx] = (float)(scv * g);
            float *d2 = o2[ch];
            if (d2 != NULL) d2[idx] = (float)(ml * -0.5);
        }
    }
    return K_RESULT_OK;
}

static Tresult VST3_API ctrl_qi(void *this, const char *iid, void **obj) {
    if (obj == NULL) return K_NO_INTERFACE;
    Ctrl *p = p_ctrl(this);
    if (vst3_iid_eq(iid, IID_FUNKNOWN) || vst3_iid_eq(iid, IID_IEDITCONTROLLER)) {
        *obj = (void *)p;
    } else {
        *obj = NULL;
        return K_NO_INTERFACE;
    }
    p->refs += 1;
    return K_RESULT_OK;
}
static uint32_t VST3_API ctrl_add_ref(void *this) {
    Ctrl *p = p_ctrl(this);
    p->refs += 1;
    return p->refs;
}
static uint32_t VST3_API ctrl_release(void *this) {
    return ctrl_release_inner(p_ctrl(this));
}
static Tresult VST3_API ctrl_initialize(void *this, void *ctx) {
    (void)this; (void)ctx;
    return K_RESULT_OK;
}
static Tresult VST3_API ctrl_terminate(void *this) {
    (void)this;
    return K_RESULT_OK;
}
static Tresult VST3_API ctrl_set_component_state(void *this, void *s) {
    Ctrl *p = p_ctrl(this);
    double v = 0.0;
    if (state_read_value(s, &v)) {
        p->v = clamp_gain(v);
        return K_RESULT_OK;
    }
    return K_RESULT_FALSE;
}
static Tresult VST3_API ctrl_set_state(void *this, void *s) {
    Ctrl *p = p_ctrl(this);
    double v = 0.0;
    if (state_read_value(s, &v)) {
        p->v = clamp_gain(v);
        return K_RESULT_OK;
    }
    return K_RESULT_FALSE;
}
static Tresult VST3_API ctrl_get_state(void *this, void *s) {
    return state_write_value(s, p_ctrl(this)->v);
}
static int32_t VST3_API ctrl_get_parameter_count(void *this) {
    (void)this;
    return 1;
}
static Tresult VST3_API ctrl_get_parameter_info(void *this, int32_t i, ParameterInfo *info) {
    (void)this;
    if (i != 0 || info == NULL) return K_INVALID_ARGUMENT;
    memset(info, 0, sizeof(*info));
    info->id = 1;
    vst3_write_u16_utf8(info->title, 128, "Gain");
    vst3_write_u16_utf8(info->short_title, 128, "Gain");
    info->step_count = 0;
    info->default_normalized_value = plain_to_norm(0.0);
    info->flags = K_CAN_AUTOMATE;
    return K_RESULT_OK;
}
static Tresult VST3_API ctrl_get_param_string_by_value(void *this, ParamId id, ParamValue n, uint16_t *s) {
    (void)this;
    if (id != 1 || s == NULL) return K_INVALID_ARGUMENT;
    char text[512];
    snprintf(text, sizeof(text), "%.1f", norm_to_plain(n));
    vst3_write_u16_utf8(s, 511, text);
    return K_RESULT_OK;
}
static Tresult VST3_API ctrl_get_param_value_by_string(void *this, ParamId id, uint16_t *s, ParamValue *value) {
    (void)this; (void)id; (void)s; (void)value;
    return K_NOT_IMPLEMENTED;
}
static ParamValue VST3_API ctrl_normalized_param_to_plain(void *this, ParamId id, ParamValue n) {
    (void)this; (void)id;
    return norm_to_plain(n);
}
static ParamValue VST3_API ctrl_plain_param_to_normalized(void *this, ParamId id, ParamValue plain) {
    (void)this; (void)id;
    return plain_to_norm(plain);
}
static ParamValue VST3_API ctrl_get_param_normalized(void *this, ParamId id) {
    if (id != 1) return 0.0;
    return plain_to_norm(p_ctrl(this)->v);
}
static Tresult VST3_API ctrl_set_param_normalized(void *this, ParamId id, ParamValue n) {
    if (id != 1) return K_INVALID_ARGUMENT;
    p_ctrl(this)->v = norm_to_plain(n);
    return K_RESULT_OK;
}
static Tresult VST3_API ctrl_set_component_handler(void *this, void *handler) {
    (void)this; (void)handler;
    return K_RESULT_OK;
}
static void *VST3_API ctrl_create_view(void *this, const char *name) {
    (void)this; (void)name;
    return NULL;
}

static const IComponentVtable COMP_VTABLE = {
    .query_interface = comp_qi_fn,
    .add_ref = comp_add_ref,
    .release = comp_release,
    .initialize = comp_initialize,
    .terminate = comp_terminate,
    .get_controller_class_id = comp_get_controller_class_id,
    .set_io_mode = comp_set_io_mode,
    .get_bus_count = comp_get_bus_count,
    .get_bus_info = comp_get_bus_info,
    .get_routing_info = comp_get_routing_info,
    .activate_bus = comp_activate_bus,
    .set_active = comp_set_active,
    .set_state = comp_set_state,
    .get_state = comp_get_state,
};

static const IAudioProcessorVtable PROC_VTABLE = {
    .query_interface = proc_qi,
    .add_ref = proc_add_ref,
    .release = proc_release,
    .set_bus_arrangements = proc_set_bus_arrangements,
    .get_bus_arrangement = proc_get_bus_arrangement,
    .can_process_sample_size = proc_can_process_sample_size,
    .get_latency_samples = proc_get_latency_samples,
    .setup_processing = proc_setup_processing,
    .set_processing = proc_set_processing,
    .process = proc_process,
    .get_tail_samples = proc_get_tail_samples,
};

static const IEditControllerVtable CTRL_VTABLE = {
    .query_interface = ctrl_qi,
    .add_ref = ctrl_add_ref,
    .release = ctrl_release,
    .initialize = ctrl_initialize,
    .terminate = ctrl_terminate,
    .set_component_state = ctrl_set_component_state,
    .set_state = ctrl_set_state,
    .get_state = ctrl_get_state,
    .get_parameter_count = ctrl_get_parameter_count,
    .get_parameter_info = ctrl_get_parameter_info,
    .get_param_string_by_value = ctrl_get_param_string_by_value,
    .get_param_value_by_string = ctrl_get_param_value_by_string,
    .normalized_param_to_plain = ctrl_normalized_param_to_plain,
    .plain_param_to_normalized = ctrl_plain_param_to_normalized,
    .get_param_normalized = ctrl_get_param_normalized,
    .set_param_normalized = ctrl_set_param_normalized,
    .set_component_handler = ctrl_set_component_handler,
    .create_view = ctrl_create_view,
};

typedef struct Factory {
    const IPluginFactory3Vtable *vtbl;
} Factory;

static Tresult VST3_API factory_qi(void *this, const char *iid, void **obj) {
    if (obj == NULL) return K_NO_INTERFACE;
    if (vst3_iid_eq(iid, IID_FUNKNOWN) || vst3_iid_eq(iid, IID_IPLUGINFACTORY)
        || vst3_iid_eq(iid, IID_IPLUGINFACTORY2) || vst3_iid_eq(iid, IID_IPLUGINFACTORY3)) {
        *obj = this;
        return K_RESULT_OK;
    }
    *obj = NULL;
    return K_NO_INTERFACE;
}
static uint32_t VST3_API factory_add_ref(void *this) {
    (void)this;
    return 2;
}
static uint32_t VST3_API factory_release(void *this) {
    (void)this;
    return 1;
}
static Tresult VST3_API factory_get_info(void *this, PFactoryInfo *info) {
    (void)this;
    if (info == NULL) return K_INVALID_ARGUMENT;
    memset(info, 0, sizeof(*info));
    set_bytes(info->vendor, 64, "Soundloop");
    return K_RESULT_OK;
}
static int32_t VST3_API factory_count_classes(void *this) {
    (void)this;
    return 2;
}
static Tresult VST3_API factory_get_class_info(void *this, int32_t idx, PClassInfo *info) {
    (void)this;
    if (idx < 0 || idx > 1 || info == NULL) return K_INVALID_ARGUMENT;
    memset(info, 0, sizeof(*info));
    if (idx == 0) {
        memcpy(info->cid, CID_COMP, 16);
        info->cardinality = K_MANY_INSTANCES;
        set_bytes(info->category, 32, "Audio Module Class");
        set_bytes(info->name, 64, NAME);
    } else {
        memcpy(info->cid, CID_CTRL, 16);
        info->cardinality = K_MANY_INSTANCES;
        set_bytes(info->category, 32, "Component Controller Class");
        set_bytes(info->name, 64, NAME);
    }
    return K_RESULT_OK;
}
static Tresult VST3_API factory_create_instance(void *this, const char *cid, const char *iid, void **obj) {
    (void)this;
    if (cid == NULL || iid == NULL || obj == NULL) return K_NO_INTERFACE;
    if (vst3_iid_eq(cid, CID_COMP)) {
        if (vst3_iid_eq(iid, IID_FUNKNOWN) || vst3_iid_eq(iid, IID_ICOMPONENT)) {
            Comp *p = (Comp *)malloc(sizeof(Comp));
            if (p == NULL) return K_OUT_OF_MEMORY;
            p->comp_vtbl = &COMP_VTABLE;
            p->proc_vtbl = &PROC_VTABLE;
            p->refs = 1;
            p->v = 0.0;
            *obj = (void *)p;
            return K_RESULT_OK;
        }
        if (vst3_iid_eq(iid, IID_IAUDIOPROCESSOR)) {
            Comp *p = (Comp *)malloc(sizeof(Comp));
            if (p == NULL) return K_OUT_OF_MEMORY;
            p->comp_vtbl = &COMP_VTABLE;
            p->proc_vtbl = &PROC_VTABLE;
            p->refs = 1;
            p->v = 0.0;
            *obj = (void *)&p->proc_vtbl;
            return K_RESULT_OK;
        }
        *obj = NULL;
        return K_NO_INTERFACE;
    }
    if (vst3_iid_eq(cid, CID_CTRL)) {
        if (vst3_iid_eq(iid, IID_FUNKNOWN) || vst3_iid_eq(iid, IID_IEDITCONTROLLER)) {
            Ctrl *p = (Ctrl *)malloc(sizeof(Ctrl));
            if (p == NULL) return K_OUT_OF_MEMORY;
            p->ctrl_vtbl = &CTRL_VTABLE;
            p->refs = 1;
            p->v = 0.0;
            *obj = (void *)p;
            return K_RESULT_OK;
        }
        *obj = NULL;
        return K_NO_INTERFACE;
    }
    *obj = NULL;
    return K_NO_INTERFACE;
}
static Tresult VST3_API factory_get_class_info2(void *this, int32_t idx, PClassInfo2 *info) {
    (void)this;
    if (idx < 0 || idx > 1 || info == NULL) return K_INVALID_ARGUMENT;
    memset(info, 0, sizeof(*info));
    if (idx == 0) {
        memcpy(info->cid, CID_COMP, 16);
        info->cardinality = K_MANY_INSTANCES;
        set_bytes(info->category, 32, "Audio Module Class");
        set_bytes(info->name, 64, NAME);
        set_bytes(info->sub_categories, 128, "Fx");
    } else {
        memcpy(info->cid, CID_CTRL, 16);
        info->cardinality = K_MANY_INSTANCES;
        set_bytes(info->category, 32, "Component Controller Class");
        set_bytes(info->name, 64, NAME);
    }
    set_bytes(info->vendor, 64, "Soundloop");
    set_bytes(info->version, 64, "1.0.0");
    set_bytes(info->sdk_version, 64, "VST 3.7");
    return K_RESULT_OK;
}
static Tresult VST3_API factory_unicode(void *this, int32_t idx, PClassInfoW *info) {
    (void)this; (void)idx; (void)info;
    return K_NOT_IMPLEMENTED;
}
static Tresult VST3_API factory_set_context(void *this, void *ctx) {
    (void)this; (void)ctx;
    return K_NOT_IMPLEMENTED;
}

static const IPluginFactory3Vtable FACTORY_VTABLE = {
    .base = {
        .query_interface = factory_qi,
        .add_ref = factory_add_ref,
        .release = factory_release,
        .get_factory_info = factory_get_info,
        .count_classes = factory_count_classes,
        .get_class_info = factory_get_class_info,
        .create_instance = factory_create_instance,
        .get_class_info2 = factory_get_class_info2,
    },
    .get_class_info_unicode = factory_unicode,
    .set_host_context = factory_set_context,
};

static Factory FACTORY = { &FACTORY_VTABLE };

SL_EXPORT void *VST3_API GetPluginFactory(void) {
    return (void *)&FACTORY;
}

#ifdef _WIN32
SL_EXPORT uint8_t VST3_API InitDll(void) { return 1; }
SL_EXPORT uint8_t VST3_API ExitDll(void) { return 1; }
#elif defined(__APPLE__)
#include <stdatomic.h>
static atomic_int BUNDLE_ENTERED = 0;
SL_EXPORT uint8_t bundleEntry(void *bundle) {
    if (bundle == NULL) return 0;
    atomic_fetch_add(&BUNDLE_ENTERED, 1);
    return 1;
}
SL_EXPORT uint8_t bundleExit(void) {
    if (atomic_fetch_sub(&BUNDLE_ENTERED, 1) <= 0) abort();
    return 1;
}
#else
SL_EXPORT uint8_t VST3_API ModuleEntry(void *module) { (void)module; return 1; }
SL_EXPORT uint8_t VST3_API ModuleExit(void) { return 1; }
#endif
