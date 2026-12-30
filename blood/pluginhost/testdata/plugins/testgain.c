#include "clap_abi.h"
#include <math.h>
#include <stdio.h>

#define PLUGIN_ID "soundloop.testgain"
#define DELAY 64u
#define PARAM_GAIN 1u
#define PARAM_PAD 2u
#define MAX_PAD 1048576u

static const char *const FEATURES[] = {
    "audio-effect",
    "utility",
    NULL
};

static const ClapPluginDescriptor DESC = {
    CLAP_VERSION_INIT,
    "soundloop.testgain",
    "Soundloop Test Gain",
    "Soundloop",
    "",
    "",
    "",
    "1.0.0",
    "Gain in dB with 64 samples latency",
    FEATURES
};

typedef struct GainState {
    double gain_db;
    uint32_t pad;
    float buf_l[DELAY];
    float buf_r[DELAY];
    uint32_t pos;
} GainState;

typedef struct Obj {
    ClapPlugin plugin;
    GainState state;
} Obj;

static GainState *state_mut(const ClapPlugin *p) {
    return &((Obj *)p)->state;
}

static void apply_event(GainState *g, const ClapEventHeader *h) {
    if (!h || h->space_id != CLAP_CORE_EVENT_SPACE_ID) return;
    if (h->kind == CLAP_EVENT_PARAM_VALUE) {
        const ClapEventParamValue *e = (const ClapEventParamValue *)h;
        if (e->param_id == PARAM_GAIN) {
            double v = e->value;
            if (v < -60.0) v = -60.0;
            else if (v > 24.0) v = 24.0;
            g->gain_db = v;
        } else if (e->param_id == PARAM_PAD) {
            double v = e->value;
            if (v < 0.0) v = 0.0;
            else if (v > (double)MAX_PAD) v = (double)MAX_PAD;
            g->pad = (v == v) ? (uint32_t)v : 0u;
        }
    }
}

static uint8_t p_init(const ClapPlugin *p) {
    (void)p;
    return 1;
}

static void p_destroy(const ClapPlugin *p) {
    free((Obj *)p);
}

static uint8_t p_activate(const ClapPlugin *p, double sr, uint32_t minf, uint32_t maxf) {
    (void)sr;
    (void)minf;
    (void)maxf;
    GainState *g = state_mut(p);
    memset(g->buf_l, 0, sizeof(g->buf_l));
    memset(g->buf_r, 0, sizeof(g->buf_r));
    g->pos = 0;
    return 1;
}

static void p_deactivate(const ClapPlugin *p) { (void)p; }

static uint8_t p_start_processing(const ClapPlugin *p) {
    (void)p;
    return 1;
}

static void p_stop_processing(const ClapPlugin *p) { (void)p; }

static void p_reset(const ClapPlugin *p) {
    GainState *g = state_mut(p);
    memset(g->buf_l, 0, sizeof(g->buf_l));
    memset(g->buf_r, 0, sizeof(g->buf_r));
    g->pos = 0;
}

static ClapProcessStatus p_process(const ClapPlugin *p, const ClapProcess *proc) {
    GainState *g = state_mut(p);
    size_t n = (size_t)proc->frames_count;
    if (proc->audio_inputs_count < 1 || proc->audio_outputs_count < 1 ||
        !proc->audio_inputs || !proc->audio_outputs) {
        return CLAP_PROCESS_ERROR;
    }
    const ClapAudioBuffer *in_audio = &proc->audio_inputs[0];
    const ClapAudioBuffer *out_audio = &proc->audio_outputs[0];
    if (!in_audio->data32 || !out_audio->data32) return CLAP_PROCESS_ERROR;
    const float *in_l = in_audio->data32[0];
    const float *in_r = in_audio->channel_count > 1 ? in_audio->data32[1] : in_l;
    float *out_l = out_audio->data32[0];
    float *out_r = out_audio->channel_count > 1 ? out_audio->data32[1] : out_l;
    if (!in_l || !out_l) return CLAP_PROCESS_ERROR;
    uint32_t nev = 0;
    if (proc->in_events && proc->in_events->size) {
        nev = proc->in_events->size(proc->in_events);
    }
    uint32_t ei = 0;
    for (size_t i = 0; i < n; i++) {
        while (ei < nev) {
            if (!proc->in_events) break;
            if (!proc->in_events->get) break;
            const ClapEventHeader *h = proc->in_events->get(proc->in_events, ei);
            if (!h || (size_t)h->time > i) break;
            apply_event(g, h);
            ei++;
        }
        double gain = pow(10.0, g->gain_db / 20.0);
        size_t pos = g->pos;
        float dl = g->buf_l[pos];
        float dr = g->buf_r[pos];
        float il = in_l[i];
        float ir = in_r[i];
        g->buf_l[pos] = il;
        g->buf_r[pos] = ir;
        g->pos = (uint32_t)((pos + 1) % DELAY);
        out_l[i] = (float)((double)dl * gain);
        out_r[i] = (float)((double)dr * gain);
    }
    return CLAP_PROCESS_CONTINUE;
}

static uint32_t params_count(const ClapPlugin *p) {
    (void)p;
    return 2;
}

static uint8_t params_info(const ClapPlugin *p, uint32_t idx, ClapParamInfo *info) {
    (void)p;
    if (idx > 1) return 0;
    memset(info, 0, sizeof(*info));
    if (idx == 0) {
        info->id = PARAM_GAIN;
        info->flags = CLAP_PARAM_IS_AUTOMATABLE;
        sl_write_cstr(info->name, sizeof(info->name), "Gain");
        sl_write_cstr(info->module, sizeof(info->module), "Output");
        info->min_value = -60.0;
        info->max_value = 24.0;
        info->default_value = 0.0;
    } else {
        info->id = PARAM_PAD;
        info->flags = CLAP_PARAM_IS_AUTOMATABLE | CLAP_PARAM_IS_STEPPED;
        sl_write_cstr(info->name, sizeof(info->name), "State Padding");
        sl_write_cstr(info->module, sizeof(info->module), "State");
        info->min_value = 0.0;
        info->max_value = (double)MAX_PAD;
        info->default_value = 0.0;
    }
    return 1;
}

static uint8_t params_get(const ClapPlugin *p, clap_id id, double *out) {
    const GainState *g = state_mut(p);
    if (id == PARAM_GAIN) { *out = g->gain_db; return 1; }
    if (id == PARAM_PAD) { *out = (double)g->pad; return 1; }
    return 0;
}

static uint8_t params_text(const ClapPlugin *p, clap_id id, double v, char *buf, uint32_t cap) {
    (void)p;
    (void)id;
    if (!buf || cap == 0) return 0;
    char tmp[64];
    snprintf(tmp, sizeof(tmp), "%.1f dB", v);
    sl_write_cstr(buf, cap, tmp);
    return 1;
}

static uint8_t params_parse(const ClapPlugin *p, clap_id id, const char *text, double *out) {
    (void)p;
    (void)id;
    if (!text) return 0;
    double v = 0.0;
    if (sl_parse_double_prefix(text, &v)) { *out = v; return 1; }
    return 0;
}

static void params_flush(const ClapPlugin *p, const ClapInputEvents *in_list, const ClapOutputEvents *out) {
    (void)out;
    GainState *g = state_mut(p);
    if (!in_list) return;
    uint32_t n = in_list->size ? in_list->size(in_list) : 0;
    for (uint32_t i = 0; i < n; i++) {
        if (!in_list->get) break;
        const ClapEventHeader *h = in_list->get(in_list, i);
        if (h) apply_event(g, h);
    }
}

static uint8_t state_save(const ClapPlugin *p, const ClapOStream *stream) {
    const GainState *g = state_mut(p);
    uint8_t blob[24];
    memset(blob, 0, sizeof(blob));
    sl_le_put_u32(blob + 0, 0x534c474eu);
    sl_le_put_u32(blob + 4, 1u);
    sl_le_put_f64(blob + 8, g->gain_db);
    sl_le_put_u32(blob + 16, g->pad);
    if (!sl_stream_write_all(stream, blob, sizeof(blob))) return 0;
    uint32_t left = g->pad;
    uint32_t pos = 0;
    uint8_t chunk[4096];
    while (left > 0) {
        uint32_t n = left < (uint32_t)sizeof(chunk) ? left : (uint32_t)sizeof(chunk);
        for (uint32_t i = 0; i < n; i++) {
            chunk[i] = (uint8_t)((pos + i) & 0xffu);
        }
        if (!sl_stream_write_all(stream, chunk, n)) return 0;
        left -= n;
        pos += n;
    }
    return 1;
}

static uint8_t state_load(const ClapPlugin *p, const ClapIStream *stream) {
    GainState *g = state_mut(p);
    uint8_t blob[24];
    if (!sl_stream_read_exact(stream, blob, sizeof(blob))) return 0;
    uint32_t magic = sl_le_get_u32(blob + 0);
    uint32_t version = sl_le_get_u32(blob + 4);
    double gain_db = sl_le_get_f64(blob + 8);
    uint32_t pad_len = sl_le_get_u32(blob + 16);
    if (magic != 0x534c474eu || version != 1u || pad_len > MAX_PAD) return 0;
    uint32_t left = pad_len;
    uint8_t chunk[4096];
    while (left > 0) {
        uint32_t n = left < (uint32_t)sizeof(chunk) ? left : (uint32_t)sizeof(chunk);
        if (!sl_stream_read_exact(stream, chunk, n)) return 0;
        left -= n;
    }
    if (gain_db < -60.0) gain_db = -60.0;
    else if (gain_db > 24.0) gain_db = 24.0;
    g->gain_db = gain_db;
    g->pad = pad_len;
    return 1;
}

static uint32_t lat_get(const ClapPlugin *p) {
    (void)p;
    return DELAY;
}

static uint32_t ap_count(const ClapPlugin *p, uint8_t is_input) {
    (void)p;
    (void)is_input;
    return 1;
}

static uint8_t ap_get(const ClapPlugin *p, uint32_t idx, uint8_t is_input, ClapAudioPortInfo *info) {
    (void)p;
    if (idx != 0) return 0;
    memset(info, 0, sizeof(*info));
    info->id = is_input != 0 ? 1u : 2u;
    sl_write_cstr(info->name, sizeof(info->name), is_input != 0 ? "Input" : "Output");
    info->flags = CLAP_AUDIO_PORT_IS_MAIN;
    info->channel_count = 2;
    info->port_type = CLAP_PORT_STEREO;
    info->in_place_pair = CLAP_INVALID_ID;
    return 1;
}

static const ClapPluginParams EXT_PARAMS = {
    params_count,
    params_info,
    params_get,
    params_text,
    params_parse,
    params_flush
};

static const ClapPluginState EXT_STATE = {
    state_save,
    state_load
};

static const ClapPluginLatency EXT_LATENCY = {
    lat_get
};

static const ClapPluginAudioPorts EXT_AUDIO_PORTS = {
    ap_count,
    ap_get
};

static const void *p_get_ext(const ClapPlugin *p, const char *id) {
    (void)p;
    if (sl_c_id_eq(id, CLAP_EXT_PARAMS)) return &EXT_PARAMS;
    if (sl_c_id_eq(id, CLAP_EXT_STATE)) return &EXT_STATE;
    if (sl_c_id_eq(id, CLAP_EXT_LATENCY)) return &EXT_LATENCY;
    if (sl_c_id_eq(id, CLAP_EXT_AUDIO_PORTS)) return &EXT_AUDIO_PORTS;
    return NULL;
}

static ClapPlugin make_vtable(void) {
    ClapPlugin v = {
        &DESC,
        NULL,
        p_init,
        p_destroy,
        p_activate,
        p_deactivate,
        p_start_processing,
        p_stop_processing,
        p_reset,
        p_process,
        p_get_ext,
        NULL
    };
    return v;
}

static uint32_t factory_count(const ClapPluginFactory *f) {
    (void)f;
    return 1;
}

static const ClapPluginDescriptor *factory_desc(const ClapPluginFactory *f, uint32_t i) {
    (void)f;
    return i == 0 ? &DESC : NULL;
}

static const ClapPlugin *factory_create(const ClapPluginFactory *f, const ClapHost *host, const char *plugin_id) {
    (void)f;
    (void)host;
    if (!sl_c_id_eq(plugin_id, PLUGIN_ID)) return NULL;
    Obj *obj = calloc(1, sizeof(Obj));
    if (!obj) return NULL;
    obj->plugin = make_vtable();
    obj->plugin.plugin_data = &obj->state;
    obj->state.gain_db = 0.0;
    obj->state.pad = 0;
    obj->state.pos = 0;
    return &obj->plugin;
}

static const ClapPluginFactory FACTORY = {
    factory_count,
    factory_desc,
    factory_create
};

static uint8_t entry_init(const char *path) {
    (void)path;
    return 1;
}

static void entry_deinit(void) {}

static const void *entry_factory(const char *id) {
    if (sl_c_id_eq(id, CLAP_PLUGIN_FACTORY_ID)) return &FACTORY;
    return NULL;
}

SL_EXPORT const ClapPluginEntry clap_entry = {
    CLAP_VERSION_INIT,
    entry_init,
    entry_deinit,
    entry_factory
};
