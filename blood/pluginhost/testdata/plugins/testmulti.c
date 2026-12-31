#include "clap_abi.h"
#include <math.h>
#include <stdio.h>

#define PLUGIN_ID "soundloop.testmulti"
#define PARAM_DUCK 1u
#define PARAM_STATE_KIB 2u
#define STATE_MAGIC 0x544d4c53u
#define SEED 0x9e3779b9u

static const char *const FEATURES[3] = {
    "instrument",
    "synthesizer",
    NULL,
};

static const ClapPluginDescriptor DESC = {
    CLAP_VERSION_INIT,
    "soundloop.testmulti",
    "Soundloop Test Multi",
    "Soundloop",
    "",
    "",
    "",
    "1.0.0",
    "Deterministic 2-in (main+sidechain) / 3-out test instrument with configurable large state",
    FEATURES,
};

typedef struct MultiState {
    double duck;
    double state_kib;
    double sr;
    int32_t held;
    double phase[3];
} MultiState;

typedef struct Obj {
    ClapPlugin plugin;
    MultiState state;
} Obj;

static MultiState *state_mut(const ClapPlugin *p) {
    return (MultiState *)p->plugin_data;
}

static double clamp_f64(double v, double lo, double hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static void set_param(MultiState *m, clap_id id, double v) {
    if (id == PARAM_DUCK) {
        m->duck = clamp_f64(v, 0.0, 8.0);
    } else if (id == PARAM_STATE_KIB) {
        m->state_kib = floor(clamp_f64(v, 0.0, 70000.0));
    }
}

static void apply_event(MultiState *m, const ClapEventHeader *h) {
    if (h == NULL || h->space_id != CLAP_CORE_EVENT_SPACE_ID) {
        return;
    }
    uint16_t kind = h->kind;
    if (kind == CLAP_EVENT_NOTE_ON) {
        if (m->held == 0) {
            m->phase[0] = 0.0;
            m->phase[1] = 0.0;
            m->phase[2] = 0.0;
        }
        m->held += 1;
    } else if (kind == CLAP_EVENT_NOTE_OFF || kind == CLAP_EVENT_NOTE_CHOKE) {
        if (m->held > 0) {
            m->held -= 1;
        }
    } else if (kind == CLAP_EVENT_PARAM_VALUE) {
        const ClapEventParamValue *e = (const ClapEventParamValue *)h;
        set_param(m, e->param_id, e->value);
    }
}

static uint8_t p_init(const ClapPlugin *p) {
    (void)p;
    return 1;
}

static void p_destroy(const ClapPlugin *p) {
    free((void *)p);
}

static uint8_t p_activate(const ClapPlugin *p, double sr, uint32_t a, uint32_t b) {
    MultiState *m = state_mut(p);
    m->sr = sr > 0.0 ? sr : 48000.0;
    (void)a;
    (void)b;
    return 1;
}

static void p_deactivate(const ClapPlugin *p) {
    (void)p;
}

static uint8_t p_start(const ClapPlugin *p) {
    (void)p;
    return 1;
}

static void p_stop(const ClapPlugin *p) {
    (void)p;
}

static void p_reset(const ClapPlugin *p) {
    MultiState *m = state_mut(p);
    m->held = 0;
    m->phase[0] = 0.0;
    m->phase[1] = 0.0;
    m->phase[2] = 0.0;
}

static ClapProcessStatus p_process(const ClapPlugin *p, const ClapProcess *proc) {
    MultiState *m = state_mut(p);
    size_t n = (size_t)proc->frames_count;
    const double freq[3] = { 110.0, 440.0, 1760.0 };
    const double amp[3] = { 0.30, 0.20, 0.10 };
    const double TAU = 6.28318530717958647692;
    uint32_t nev = 0;
    if (proc->in_events != NULL) {
        if (proc->in_events->size != NULL) {
            nev = proc->in_events->size(proc->in_events);
        }
    }
    uint32_t ei = 0;
    const float *in_l = NULL;
    if (proc->audio_inputs_count > 0 && proc->audio_inputs != NULL) {
        const ClapAudioBuffer *a = &proc->audio_inputs[0];
        if (a->data32 == NULL) {
            in_l = NULL;
        } else {
            in_l = a->data32[0];
        }
    }
    const float *in_r;
    if (proc->audio_inputs_count > 0 && proc->audio_inputs != NULL) {
        const ClapAudioBuffer *a = &proc->audio_inputs[0];
        if (a->channel_count > 1 && a->data32 != NULL) {
            in_r = a->data32[1];
        } else {
            in_r = in_l;
        }
    } else {
        in_r = in_l;
    }
    const float *sc_l = NULL;
    if (proc->audio_inputs_count > 1 && proc->audio_inputs != NULL) {
        const ClapAudioBuffer *a = &proc->audio_inputs[1];
        if (a->data32 == NULL) {
            sc_l = NULL;
        } else {
            sc_l = a->data32[0];
        }
    }
    size_t nb = (size_t)proc->audio_outputs_count;
    if (nb > 3) nb = 3;
    for (size_t i = 0; i < n; i++) {
        while (ei < nev) {
            if (proc->in_events == NULL) break;
            if (proc->in_events->get == NULL) break;
            const ClapEventHeader *h = proc->in_events->get(proc->in_events, ei);
            if (h == NULL || (size_t)h->time > i) break;
            apply_event(m, h);
            ei += 1;
        }
        double gate = m->held > 0 ? 1.0 : 0.0;
        double duck_gain = 1.0;
        if (sc_l != NULL) {
            duck_gain = clamp_f64(1.0 - m->duck * fabs((double)sc_l[i]), 0.0, 1.0);
        }
        for (size_t b = 0; b < nb; b++) {
            ClapAudioBuffer *out_audio = &proc->audio_outputs[b];
            if (out_audio->data32 == NULL) continue;
            float *o_l = out_audio->data32[0];
            float *o_r = out_audio->channel_count > 1 ? out_audio->data32[1] : NULL;
            double t = gate * amp[b] * sin(m->phase[b]);
            double l, r;
            if (b == 0) {
                double il = in_l != NULL ? (double)in_l[i] : 0.0;
                double ir = in_r != NULL ? (double)in_r[i] : 0.0;
                l = (t + il) * duck_gain;
                r = (t + ir) * duck_gain;
            } else {
                l = t;
                r = t * 0.5;
            }
            if (o_l != NULL) o_l[i] = (float)l;
            if (o_r != NULL) o_r[i] = (float)r;
        }
        for (int b = 0; b < 3; b++) {
            m->phase[b] += (TAU * freq[b]) / m->sr;
            if (m->phase[b] > TAU) m->phase[b] -= TAU;
        }
    }
    return CLAP_PROCESS_CONTINUE;
}

static uint32_t params_count(const ClapPlugin *p) {
    (void)p;
    return 2;
}

static uint8_t params_info(const ClapPlugin *p, uint32_t idx, ClapParamInfo *info) {
    (void)p;
    memset(info, 0, sizeof(*info));
    if (idx == 0) {
        info->id = PARAM_DUCK;
        info->flags = CLAP_PARAM_IS_AUTOMATABLE;
        sl_write_cstr(info->name, sizeof(info->name), "Duck");
        sl_write_cstr(info->module, sizeof(info->module), "Sidechain");
        info->min_value = 0.0;
        info->max_value = 8.0;
        info->default_value = 4.0;
        return 1;
    }
    if (idx == 1) {
        info->id = PARAM_STATE_KIB;
        info->flags = CLAP_PARAM_IS_STEPPED;
        sl_write_cstr(info->name, sizeof(info->name), "StateKiB");
        sl_write_cstr(info->module, sizeof(info->module), "State");
        info->min_value = 0.0;
        info->max_value = 70000.0;
        info->default_value = 0.0;
        return 1;
    }
    return 0;
}

static uint8_t params_get(const ClapPlugin *p, clap_id id, double *out) {
    const MultiState *m = state_mut(p);
    if (id == PARAM_DUCK) {
        *out = m->duck;
        return 1;
    }
    if (id == PARAM_STATE_KIB) {
        *out = m->state_kib;
        return 1;
    }
    return 0;
}

static uint8_t params_text(const ClapPlugin *p, clap_id id, double v, char *buf, uint32_t cap) {
    (void)p;
    (void)id;
    if (buf == NULL || cap == 0) return 0;
    char tmp[64];
    int len = snprintf(tmp, sizeof(tmp), "%.2f", v);
    if (len < 0) len = 0;
    size_t n = (size_t)len;
    if (n > (size_t)cap - 1) n = (size_t)cap - 1;
    memcpy(buf, tmp, n);
    buf[n] = '\0';
    return 1;
}

static uint8_t params_parse(const ClapPlugin *p, clap_id id, const char *text, double *out) {
    (void)p;
    (void)id;
    if (text == NULL) return 0;
    double v;
    if (sl_parse_double_prefix(text, &v)) {
        *out = v;
        return 1;
    }
    return 0;
}

static void params_flush(const ClapPlugin *p, const ClapInputEvents *in_list, const ClapOutputEvents *out_list) {
    MultiState *m = state_mut(p);
    (void)out_list;
    if (in_list == NULL) return;
    uint32_t n = 0;
    if (in_list->size != NULL) n = in_list->size(in_list);
    for (uint32_t i = 0; i < n; i++) {
        if (in_list->get == NULL) break;
        const ClapEventHeader *h = in_list->get(in_list, i);
        if (h != NULL) apply_event(m, h);
    }
}

static uint32_t xs(uint32_t x) {
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    return x;
}

static uint8_t state_save(const ClapPlugin *p, const ClapOStream *stream) {
    const MultiState *m = state_mut(p);
    uint32_t blob_len = (uint32_t)(m->state_kib * 1024.0);
    uint8_t head[28];
    memset(head, 0, sizeof(head));
    sl_le_put_u32(head + 0, STATE_MAGIC);
    sl_le_put_u32(head + 4, 1u);
    sl_le_put_f64(head + 8, m->duck);
    sl_le_put_f64(head + 16, m->state_kib);
    sl_le_put_u32(head + 24, blob_len);
    if (!sl_stream_write_all(stream, head, sizeof(head))) return 0;
    uint8_t buf[65536];
    uint32_t x = SEED;
    uint32_t left = blob_len;
    while (left > 0) {
        uint32_t cap = (uint32_t)sizeof(buf);
        uint32_t c = left < cap ? left : cap;
        for (uint32_t i = 0; i < c; i++) {
            x = xs(x);
            buf[i] = (uint8_t)(x & 0xffu);
        }
        if (!sl_stream_write_all(stream, buf, c)) return 0;
        left -= c;
    }
    return 1;
}

static uint8_t state_load(const ClapPlugin *p, const ClapIStream *stream) {
    MultiState *m = state_mut(p);
    uint8_t head[28];
    if (!sl_stream_read_exact(stream, head, sizeof(head))) return 0;
    uint32_t magic = sl_le_get_u32(head + 0);
    uint32_t version = sl_le_get_u32(head + 4);
    if (magic != STATE_MAGIC || version != 1u) return 0;
    double duck = sl_le_get_f64(head + 8);
    double kib = sl_le_get_f64(head + 16);
    uint32_t blob_len = sl_le_get_u32(head + 24);
    uint8_t buf[65536];
    uint32_t x = SEED;
    while (blob_len > 0) {
        uint32_t cap = (uint32_t)sizeof(buf);
        uint32_t c = blob_len < cap ? blob_len : cap;
        if (!sl_stream_read_exact(stream, buf, c)) return 0;
        for (uint32_t i = 0; i < c; i++) {
            x = xs(x);
            if (buf[i] != (uint8_t)(x & 0xffu)) return 0;
        }
        blob_len -= c;
    }
    set_param(m, PARAM_DUCK, duck);
    set_param(m, PARAM_STATE_KIB, kib);
    return 1;
}

static uint32_t lat_get(const ClapPlugin *p) {
    (void)p;
    return 0;
}

static uint32_t ap_count(const ClapPlugin *p, uint8_t is_input) {
    (void)p;
    return is_input != 0 ? 2 : 3;
}

static uint8_t ap_get(const ClapPlugin *p, uint32_t idx, uint8_t is_input, ClapAudioPortInfo *info) {
    (void)p;
    static const char *const outs[3] = { "Kick", "Snare", "Hat" };
    uint32_t n = is_input != 0 ? 2 : 3;
    if (idx >= n) return 0;
    memset(info, 0, sizeof(*info));
    info->id = is_input != 0 ? 10u + idx : 20u + idx;
    const char *name;
    if (is_input != 0) {
        name = idx == 0 ? "Main" : "Sidechain";
    } else {
        name = outs[idx];
    }
    sl_write_cstr(info->name, sizeof(info->name), name);
    info->flags = idx == 0 ? CLAP_AUDIO_PORT_IS_MAIN : 0;
    info->channel_count = 2;
    info->port_type = CLAP_PORT_STEREO;
    info->in_place_pair = CLAP_INVALID_ID;
    return 1;
}

static uint32_t np_count(const ClapPlugin *p, uint8_t is_input) {
    (void)p;
    return is_input != 0 ? 1 : 0;
}

static uint8_t np_get(const ClapPlugin *p, uint32_t idx, uint8_t is_input, ClapNotePortInfo *info) {
    (void)p;
    (void)is_input;
    if (idx != 0) return 0;
    memset(info, 0, sizeof(*info));
    info->id = 1;
    info->supported_dialects = CLAP_NOTE_DIALECT_CLAP;
    info->preferred_dialect = CLAP_NOTE_DIALECT_CLAP;
    sl_write_cstr(info->name, sizeof(info->name), "Notes");
    return 1;
}

static const ClapPluginParams EXT_PARAMS = {
    params_count, params_info, params_get,
    params_text, params_parse, params_flush,
};
static const ClapPluginState EXT_STATE = { state_save, state_load };
static const ClapPluginLatency EXT_LATENCY = { lat_get };
static const ClapPluginAudioPorts EXT_AUDIO_PORTS = { ap_count, ap_get };
static const ClapPluginNotePorts EXT_NOTE_PORTS = { np_count, np_get };

static const void *p_get_ext(const ClapPlugin *p, const char *id) {
    (void)p;
    if (sl_c_id_eq(id, CLAP_EXT_PARAMS)) return &EXT_PARAMS;
    if (sl_c_id_eq(id, CLAP_EXT_STATE)) return &EXT_STATE;
    if (sl_c_id_eq(id, CLAP_EXT_LATENCY)) return &EXT_LATENCY;
    if (sl_c_id_eq(id, CLAP_EXT_AUDIO_PORTS)) return &EXT_AUDIO_PORTS;
    if (sl_c_id_eq(id, CLAP_EXT_NOTE_PORTS)) return &EXT_NOTE_PORTS;
    return NULL;
}

static ClapPlugin make_vtable(void) {
    ClapPlugin p;
    p.desc = &DESC;
    p.plugin_data = NULL;
    p.init = p_init;
    p.destroy = p_destroy;
    p.activate = p_activate;
    p.deactivate = p_deactivate;
    p.start_processing = p_start;
    p.stop_processing = p_stop;
    p.reset = p_reset;
    p.process = p_process;
    p.get_extension = p_get_ext;
    p.on_main_thread = NULL;
    return p;
}

static uint32_t factory_count(const ClapPluginFactory *f) {
    (void)f;
    return 1;
}

static const ClapPluginDescriptor *factory_desc(const ClapPluginFactory *f, uint32_t i) {
    (void)f;
    return i == 0 ? &DESC : NULL;
}

static const ClapPlugin *factory_create(const ClapPluginFactory *f, const ClapHost *host, const char *id) {
    (void)f;
    (void)host;
    if (!sl_c_id_eq(id, PLUGIN_ID)) return NULL;
    Obj *obj = (Obj *)calloc(1, sizeof(Obj));
    if (obj == NULL) return NULL;
    obj->plugin = make_vtable();
    obj->state.duck = 4.0;
    obj->state.state_kib = 0.0;
    obj->state.sr = 48000.0;
    obj->state.held = 0;
    obj->state.phase[0] = 0.0;
    obj->state.phase[1] = 0.0;
    obj->state.phase[2] = 0.0;
    obj->plugin.plugin_data = &obj->state;
    return &obj->plugin;
}

static const ClapPluginFactory FACTORY = {
    factory_count, factory_desc, factory_create,
};

static uint8_t entry_init(const char *path) {
    (void)path;
    return 1;
}

static void entry_deinit(void) {
}

static const void *entry_factory(const char *id) {
    if (sl_c_id_eq(id, CLAP_PLUGIN_FACTORY_ID)) return &FACTORY;
    return NULL;
}

SL_EXPORT const ClapPluginEntry clap_entry = {
    CLAP_VERSION_INIT, entry_init, entry_deinit, entry_factory,
};
