#ifndef SOUNDLOOP_VST3_TESTPLUG_H
#define SOUNDLOOP_VST3_TESTPLUG_H

#include "vst3_abi.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct PDef {
    ParamId id;
    const char *name;
    double lo;
    double hi;
    double def;
    int32_t steps;
} PDef;

static const PDef P_GAIN[1] = {
    { 1, "Gain", -60.0, 24.0, 0.0, 0 },
};
static const PDef P_CRASH[2] = {
    { 1, "Crash", 0.0, 1.0, 0.0, 1 },
    { 2, "Hang", 0.0, 1.0, 0.0, 1 },
};

#define NORMAL_NAME "Soundloop VST3 Test Gain"
#define CRASH_NAME "Soundloop VST3 Crash Test \xE2\x80\x94 \xE9\x9F\xB3"
static const uint8_t CID_GAIN[16] = VST3_UID(0x534C5333u, 0x54474149u, 0x4E000001u, 0x00000001u);
static const uint8_t CID_CRASH[16] = VST3_UID(0x534C5333u, 0x54435241u, 0x53480001u, 0x00000002u);

static const PDef *pdefs(bool crash) {
    return crash ? P_CRASH : P_GAIN;
}

static int pdef_count(bool crash) {
    return crash ? 2 : 1;
}

static const PDef *find_pdef(bool crash, ParamId id, int *idx_out) {
    const PDef *defs = pdefs(crash);
    int n = pdef_count(crash);
    for (int i = 0; i < n; i++) {
        if (defs[i].id == id) {
            if (idx_out) *idx_out = i;
            return &defs[i];
        }
    }
    return NULL;
}

static void set_bytes(uint8_t *dst, size_t n, const char *s) {
    memset(dst, 0, n);
    if (n == 0) return;
    size_t len = strlen(s);
    if (len > n - 1) len = n - 1;
    memcpy(dst, s, len);
}

typedef struct TestPlug {
    const IComponentVtable *comp_vtbl;
    const IAudioProcessorVtable *proc_vtbl;
    const IEditControllerVtable *ctrl_vtbl;
    const IMidiMappingVtable *midi_vtbl;
    uint32_t refs;
    bool crash;
    double v[2];
} TestPlug;

static TestPlug *p_comp(void *this) {
    return (TestPlug *)this;
}
static TestPlug *p_proc(void *this) {
    return (TestPlug *)((uint8_t *)this - offsetof(TestPlug, proc_vtbl));
}
static TestPlug *p_ctrl(void *this) {
    return (TestPlug *)((uint8_t *)this - offsetof(TestPlug, ctrl_vtbl));
}
static TestPlug *p_midi(void *this) {
    return (TestPlug *)((uint8_t *)this - offsetof(TestPlug, midi_vtbl));
}

static Tresult plug_query_interface(TestPlug *parent, const char *iid, void **obj) {
    if (obj == NULL) {
        return K_NO_INTERFACE;
    }
    if (iid == NULL) {
        *obj = NULL;
        return K_NO_INTERFACE;
    }
    if (vst3_iid_eq(iid, IID_FUNKNOWN)
        || vst3_iid_eq(iid, IID_ICOMPONENT)
        || vst3_iid_eq(iid, IID_IPLUGINBASE)) {
        *obj = (void *)parent;
    } else if (vst3_iid_eq(iid, IID_IAUDIOPROCESSOR)) {
        *obj = (void *)&parent->proc_vtbl;
    } else if (vst3_iid_eq(iid, IID_IEDITCONTROLLER)) {
        *obj = (void *)&parent->ctrl_vtbl;
    } else if (vst3_iid_eq(iid, IID_IMIDIMAPPING)) {
        *obj = (void *)&parent->midi_vtbl;
    } else {
        *obj = NULL;
        return K_NO_INTERFACE;
    }
    parent->refs += 1;
    return K_RESULT_OK;
}

static uint32_t plug_add_ref(TestPlug *parent) {
    parent->refs += 1;
    return parent->refs;
}

static uint32_t plug_release(TestPlug *parent) {
    if (parent->refs > 0) {
        parent->refs -= 1;
    }
    if (parent->refs == 0) {
        free(parent);
        return 0;
    }
    return parent->refs;
}

static void set_norm(TestPlug *p, ParamId id, double n) {
    int idx = 0;
    const PDef *def = find_pdef(p->crash, id, &idx);
    if (def == NULL) return;
    if (isnan(n)) {
        n = 0.0;
    } else if (n < 0.0) {
        n = 0.0;
    } else if (n > 1.0) {
        n = 1.0;
    }
    p->v[idx] = def->lo + n * (def->hi - def->lo);
}

/* ---- IComponent --------------------------------------------------------- */

static Tresult VST3_API comp_qi(void *this, const char *iid, void **obj) {
    return plug_query_interface(p_comp(this), iid, obj);
}
static uint32_t VST3_API comp_add_ref(void *this) {
    return plug_add_ref(p_comp(this));
}
static uint32_t VST3_API comp_release(void *this) {
    return plug_release(p_comp(this));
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
    (void)this; (void)id;
    return K_NOT_IMPLEMENTED;
}
static Tresult VST3_API comp_set_io_mode(void *this, int32_t mode) {
    (void)this; (void)mode;
    return K_RESULT_OK;
}
static int32_t VST3_API comp_get_bus_count(void *this, int32_t media_type, int32_t dir) {
    (void)this; (void)dir;
    return media_type == K_AUDIO ? 1 : 0;
}
static Tresult VST3_API comp_get_bus_info(void *this, int32_t media_type, int32_t dir, int32_t index, BusInfo *bus) {
    (void)this;
    if (media_type != K_AUDIO || index != 0 || bus == NULL) {
        return K_INVALID_ARGUMENT;
    }
    memset(bus, 0, sizeof(*bus));
    bus->media_type = K_AUDIO;
    bus->direction = dir;
    bus->channel_count = 2;
    bus->bus_type = K_MAIN;
    bus->flags = K_DEFAULT_ACTIVE;
    const char *name = dir == K_INPUT ? "Input" : "Output";
    vst3_write_u16_utf8(bus->name, 128, name);
    return K_RESULT_OK;
}
static Tresult VST3_API comp_get_routing_info(void *this, RoutingInfo *in_info, RoutingInfo *out_info) {
    (void)this; (void)in_info; (void)out_info;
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

static Tresult state_set(TestPlug *plug, void *s) {
    if (s == NULL) {
        return K_RESULT_FALSE;
    }
    uint8_t b[24];
    int32_t got = 0;
    const IBStreamVtable *vt = *(const IBStreamVtable *const *)s;
    Tresult r = vt->read(s, b, 24, &got);
    if (r != K_RESULT_OK || got != 24) {
        return K_RESULT_FALSE;
    }
    uint32_t magic = vst3_le_get_u32(&b[0]);
    uint32_t version = vst3_le_get_u32(&b[4]);
    if (magic != 0x33564C53u || version != 1u) {
        return K_RESULT_FALSE;
    }
    const PDef *defs = pdefs(plug->crash);
    int n = pdef_count(plug->crash);
    for (int i = 0; i < n; i++) {
        double val = vst3_le_get_f64(&b[8 + i * 8]);
        if (val < defs[i].lo) val = defs[i].lo;
        if (val > defs[i].hi) val = defs[i].hi;
        plug->v[i] = val;
    }
    return K_RESULT_OK;
}

static Tresult state_get(TestPlug *plug, void *s) {
    if (s == NULL) {
        return K_RESULT_FALSE;
    }
    uint8_t b[24];
    memset(b, 0, sizeof(b));
    vst3_le_put_u32(&b[0], 0x33564C53u);
    vst3_le_put_u32(&b[4], 1u);
    int n = pdef_count(plug->crash);
    for (int i = 0; i < n; i++) {
        vst3_le_put_f64(&b[8 + i * 8], plug->v[i]);
    }
    int32_t put = 0;
    const IBStreamVtable *vt = *(const IBStreamVtable *const *)s;
    Tresult r = vt->write(s, b, 24, &put);
    if (r == K_RESULT_OK && put == 24) {
        return K_RESULT_OK;
    }
    return K_RESULT_FALSE;
}

static Tresult VST3_API comp_set_state(void *this, void *s) {
    return state_set(p_comp(this), s);
}
static Tresult VST3_API comp_get_state(void *this, void *s) {
    return state_get(p_comp(this), s);
}

/* ---- IAudioProcessor ---------------------------------------------------- */

static Tresult VST3_API proc_qi(void *this, const char *iid, void **obj) {
    return plug_query_interface(p_proc(this), iid, obj);
}
static uint32_t VST3_API proc_add_ref(void *this) {
    return plug_add_ref(p_proc(this));
}
static uint32_t VST3_API proc_release(void *this) {
    return plug_release(p_proc(this));
}
static Tresult VST3_API proc_set_bus_arrangements(void *this, SpeakerArrangement *inputs, int32_t nin, SpeakerArrangement *outputs, int32_t nout) {
    (void)this;
    if (nin == 1 && nout == 1 && inputs != NULL && outputs != NULL
        && *inputs == K_SPEAKER_STEREO && *outputs == K_SPEAKER_STEREO) {
        return K_RESULT_TRUE;
    }
    return K_RESULT_FALSE;
}
static Tresult VST3_API proc_get_bus_arrangement(void *this, int32_t dir, int32_t index, SpeakerArrangement *arr) {
    (void)this; (void)dir;
    if (index != 0 || arr == NULL) {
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
    (void)state;
    return p_proc(this)->crash ? K_RESULT_OK : K_NOT_IMPLEMENTED;
}
static uint32_t VST3_API proc_get_tail_samples(void *this) {
    (void)this;
    return 0;
}

static Tresult VST3_API proc_process(void *this, ProcessData *d) {
    if (d == NULL) {
        return K_INVALID_ARGUMENT;
    }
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
    if (d->num_inputs < 1 || d->num_outputs < 1 || d->inputs == NULL || d->outputs == NULL) {
        return K_RESULT_FALSE;
    }
    const AudioBusBuffers *in_audio = &d->inputs[0];
    const AudioBusBuffers *out_audio = &d->outputs[0];
    float **in_ptrs = in_audio->ptrs.channel_buffers32;
    float **out_ptrs = out_audio->ptrs.channel_buffers32;
    if (in_ptrs == NULL || out_ptrs == NULL) {
        return K_RESULT_FALSE;
    }
    float *in0 = in_ptrs[0];
    float *in1 = in_ptrs[1];
    float *out0 = out_ptrs[0];
    float *out1 = out_ptrs[1];
    TestPlug *plug = p_proc(this);
    bool crash = plug->crash;
    int defs_len = pdef_count(crash);
    for (int32_t i = 0; i < d->num_samples; i++) {
        for (int k = 0; k < nq; k++) {
            while (ix[k] < np[k]) {
                if (q[k] == NULL) {
                    break;
                }
                int32_t off = 0;
                double val = 0.0;
                const IParamValueQueueVtable *qvt = *(const IParamValueQueueVtable *const *)q[k];
                Tresult r = qvt->get_point(q[k], ix[k], &off, &val);
                if (r != K_RESULT_OK || off > i) {
                    break;
                }
                ParamId id = qvt->get_parameter_id(q[k]);
                set_norm(plug, id, val);
                ix[k] += 1;
            }
        }
        double g;
        if (crash) {
            if (plug->v[0] >= 0.5) {
                abort();
            }
            if (defs_len > 1 && plug->v[1] >= 0.5) {
                volatile uint64_t spin = 0;
                for (;;) {
                    spin = spin + 1;
                }
            }
            g = 1.0;
        } else {
            g = pow(10.0, plug->v[0] / 20.0);
        }
        size_t idx = (size_t)i;
        if (in0 != NULL && out0 != NULL) {
            out0[idx] = (float)((double)in0[idx] * g);
        }
        if (in1 != NULL && out1 != NULL) {
            out1[idx] = (float)((double)in1[idx] * g);
        }
    }
    return K_RESULT_OK;
}

/* ---- IEditController ---------------------------------------------------- */

static Tresult VST3_API ctrl_qi(void *this, const char *iid, void **obj) {
    return plug_query_interface(p_ctrl(this), iid, obj);
}
static uint32_t VST3_API ctrl_add_ref(void *this) {
    return plug_add_ref(p_ctrl(this));
}
static uint32_t VST3_API ctrl_release(void *this) {
    return plug_release(p_ctrl(this));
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
    (void)this; (void)s;
    return K_RESULT_OK;
}
static Tresult VST3_API ctrl_set_state(void *this, void *s) {
    return state_set(p_ctrl(this), s);
}
static Tresult VST3_API ctrl_get_state(void *this, void *s) {
    return state_get(p_ctrl(this), s);
}
static int32_t VST3_API ctrl_get_parameter_count(void *this) {
    return pdef_count(p_ctrl(this)->crash);
}
static Tresult VST3_API ctrl_get_parameter_info(void *this, int32_t i, ParameterInfo *info) {
    TestPlug *p = p_ctrl(this);
    int n = pdef_count(p->crash);
    if (i < 0 || i >= n || info == NULL) {
        return K_INVALID_ARGUMENT;
    }
    const PDef *d = &pdefs(p->crash)[i];
    memset(info, 0, sizeof(*info));
    info->id = d->id;
    vst3_write_u16_utf8(info->title, 128, d->name);
    vst3_write_u16_utf8(info->short_title, 128, d->name);
    info->step_count = d->steps;
    info->default_normalized_value = (d->def - d->lo) / (d->hi - d->lo);
    info->flags = K_CAN_AUTOMATE;
    return K_RESULT_OK;
}
static Tresult VST3_API ctrl_get_param_string_by_value(void *this, ParamId id, ParamValue n, uint16_t *s) {
    TestPlug *p = p_ctrl(this);
    const PDef *d = find_pdef(p->crash, id, NULL);
    if (d == NULL) return K_INVALID_ARGUMENT;
    if (s == NULL) return K_INVALID_ARGUMENT;
    char text[512];
    snprintf(text, sizeof(text), "%.1f", d->lo + n * (d->hi - d->lo));
    vst3_write_u16_utf8(s, 511, text);
    return K_RESULT_OK;
}
static Tresult VST3_API ctrl_get_param_value_by_string(void *this, ParamId id, uint16_t *s, ParamValue *value) {
    (void)this; (void)id; (void)s; (void)value;
    return K_NOT_IMPLEMENTED;
}
static ParamValue VST3_API ctrl_normalized_param_to_plain(void *this, ParamId id, ParamValue n) {
    TestPlug *p = p_ctrl(this);
    const PDef *d = find_pdef(p->crash, id, NULL);
    if (d == NULL) return n;
    return d->lo + n * (d->hi - d->lo);
}
static ParamValue VST3_API ctrl_plain_param_to_normalized(void *this, ParamId id, ParamValue plain) {
    TestPlug *p = p_ctrl(this);
    const PDef *d = find_pdef(p->crash, id, NULL);
    if (d == NULL) return plain;
    return (plain - d->lo) / (d->hi - d->lo);
}
static ParamValue VST3_API ctrl_get_param_normalized(void *this, ParamId id) {
    TestPlug *p = p_ctrl(this);
    int idx = 0;
    const PDef *d = find_pdef(p->crash, id, &idx);
    if (d == NULL) return 0.0;
    return (p->v[idx] - d->lo) / (d->hi - d->lo);
}
static Tresult VST3_API ctrl_set_param_normalized(void *this, ParamId id, ParamValue n) {
    TestPlug *p = p_ctrl(this);
    if (find_pdef(p->crash, id, NULL) == NULL) {
        return K_INVALID_ARGUMENT;
    }
    set_norm(p, id, n);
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

/* ---- IMidiMapping ------------------------------------------------------- */

static Tresult VST3_API midi_qi(void *this, const char *iid, void **obj) {
    return plug_query_interface(p_midi(this), iid, obj);
}
static uint32_t VST3_API midi_add_ref(void *this) {
    return plug_add_ref(p_midi(this));
}
static uint32_t VST3_API midi_release(void *this) {
    return plug_release(p_midi(this));
}
static Tresult VST3_API midi_get_assignment(void *this, int32_t bus_index, int16_t channel, int16_t cc, ParamId *id) {
    (void)bus_index; (void)channel;
    TestPlug *p = p_midi(this);
    if (!p->crash && cc == 7) {
        if (id != NULL) {
            *id = 1;
        }
        return K_RESULT_OK;
    }
    return K_RESULT_FALSE;
}

static const IComponentVtable COMP_VTABLE = {
    .query_interface = comp_qi,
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

static const IMidiMappingVtable MIDI_VTABLE = {
    .query_interface = midi_qi,
    .add_ref = midi_add_ref,
    .release = midi_release,
    .get_midi_controller_assignment = midi_get_assignment,
};

/* ---- Factory ------------------------------------------------------------ */

typedef struct Factory {
    const IPluginFactory3Vtable *vtbl;
    bool crash;
} Factory;

static Tresult VST3_API factory_qi(void *this, const char *iid, void **obj) {
    if (obj == NULL) {
        return K_NO_INTERFACE;
    }
    if (vst3_iid_eq(iid, IID_FUNKNOWN)
        || vst3_iid_eq(iid, IID_IPLUGINFACTORY)
        || vst3_iid_eq(iid, IID_IPLUGINFACTORY2)
        || vst3_iid_eq(iid, IID_IPLUGINFACTORY3)) {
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
    if (info == NULL) {
        return K_INVALID_ARGUMENT;
    }
    memset(info, 0, sizeof(*info));
    set_bytes(info->vendor, 64, "Soundloop");
    return K_RESULT_OK;
}
static int32_t VST3_API factory_count_classes(void *this) {
    (void)this;
    return 1;
}
static Tresult VST3_API factory_get_class_info(void *this, int32_t idx, PClassInfo *info) {
    const Factory *f = (const Factory *)this;
    if (f->crash) return K_NOT_IMPLEMENTED;
    if (idx != 0 || info == NULL) {
        return K_INVALID_ARGUMENT;
    }
    memset(info, 0, sizeof(*info));
    memcpy(info->cid, CID_GAIN, 16);
    info->cardinality = K_MANY_INSTANCES;
    set_bytes(info->category, 32, "Audio Module Class");
    set_bytes(info->name, 64, NORMAL_NAME);
    return K_RESULT_OK;
}
static Tresult VST3_API factory_create_instance(void *this, const char *cid, const char *iid, void **obj) {
    const Factory *f = (const Factory *)this;
    if (cid == NULL || iid == NULL || obj == NULL) {
        return K_NO_INTERFACE;
    }
    const uint8_t *expected = f->crash ? CID_CRASH : CID_GAIN;
    if (!vst3_iid_eq(cid, expected)) {
        return K_NO_INTERFACE;
    }
    bool crash = f->crash;
    double initial[2];
    if (crash) {
        initial[0] = P_CRASH[0].def;
        initial[1] = P_CRASH[1].def;
    } else {
        initial[0] = P_GAIN[0].def;
        initial[1] = 0.0;
    }
    TestPlug *parent = (TestPlug *)malloc(sizeof(TestPlug));
    if (parent == NULL) return K_OUT_OF_MEMORY;
    parent->comp_vtbl = &COMP_VTABLE;
    parent->proc_vtbl = &PROC_VTABLE;
    parent->ctrl_vtbl = &CTRL_VTABLE;
    parent->midi_vtbl = &MIDI_VTABLE;
    parent->refs = 1;
    parent->crash = crash;
    parent->v[0] = initial[0];
    parent->v[1] = initial[1];
    Tresult r = plug_query_interface(parent, iid, obj);
    plug_release(parent);
    return r;
}
static Tresult VST3_API factory_get_class_info2(void *this, int32_t idx, PClassInfo2 *info) {
    const Factory *f = (const Factory *)this;
    if (f->crash) return K_NOT_IMPLEMENTED;
    if (idx != 0 || info == NULL) {
        return K_INVALID_ARGUMENT;
    }
    memset(info, 0, sizeof(*info));
    memcpy(info->cid, CID_GAIN, 16);
    info->cardinality = K_MANY_INSTANCES;
    set_bytes(info->category, 32, "Audio Module Class");
    set_bytes(info->name, 64, NORMAL_NAME);
    set_bytes(info->sub_categories, 128, "Fx");
    set_bytes(info->vendor, 64, "Soundloop");
    set_bytes(info->version, 64, "1.0.0");
    set_bytes(info->sdk_version, 64, "VST 3.7");
    return K_RESULT_OK;
}
static Tresult VST3_API factory_unicode(void *this, int32_t idx, PClassInfoW *info) {
    if (idx != 0 || info == NULL) return K_INVALID_ARGUMENT;
    if (!((const Factory *)this)->crash) return K_NOT_IMPLEMENTED;
    memset(info, 0, sizeof(*info));
    memcpy(info->cid, CID_CRASH, 16);
    info->cardinality = K_MANY_INSTANCES;
    set_bytes(info->category, 32, "Audio Module Class");
    set_bytes(info->sub_categories, 128, "Fx");
    vst3_write_u16_utf8(info->name, 64, CRASH_NAME);
    vst3_write_u16_utf8(info->vendor, 64, "Soundloop");
    vst3_write_u16_utf8(info->version, 64, "1.0.0");
    return K_RESULT_OK;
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

static Factory FACTORY_GAIN = { &FACTORY_VTABLE, false };
static Factory FACTORY_CRASH = { &FACTORY_VTABLE, true };

static void *get_plugin_factory(bool crash) {
    return crash ? (void *)&FACTORY_CRASH : (void *)&FACTORY_GAIN;
}

#ifdef __APPLE__
#include <stdatomic.h>
static atomic_int MAC_ENTERED = 0;
static uint8_t mac_entry(void *bundle) {
    if (bundle == NULL) {
        return 0;
    }
    atomic_fetch_add(&MAC_ENTERED, 1);
    return 1;
}
static uint8_t mac_exit(void) {
    if (atomic_fetch_sub(&MAC_ENTERED, 1) <= 0) {
        abort();
    }
    return 1;
}
#endif

#endif
