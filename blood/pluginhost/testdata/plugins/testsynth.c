#include "clap_abi.h"
#include <math.h>
#include <stdio.h>

#define PLUGIN_ID "soundloop.testsynth"
#define MAX_VOICES 32u
#define PARAM_CUTOFF 1u
#define PARAM_RESONANCE 2u
#define PARAM_ATTACK 3u
#define PARAM_RELEASE 4u
#define N_PRESETS 3u
#define SL_PI 3.14159265358979323846

static const char *const PRESET_NAMES[N_PRESETS] = { "Init", "Bright Lead", "Deep Bass" };
static const char *const PRESET_KEYS[N_PRESETS] = { "init", "bright-lead", "deep-bass" };

static const char *const FEATURES[3] = {
    "instrument",
    "synthesizer",
    NULL,
};

static const ClapPluginDescriptor DESC = {
    .clap_version = CLAP_VERSION_INIT,
    .id = "soundloop.testsynth",
    .name = "Soundloop Test Synth",
    .vendor = "Soundloop",
    .url = "",
    .manual_url = "",
    .support_url = "",
    .version = "1.0.0",
    .description = "Deterministic polyphonic saw + lowpass test instrument",
    .features = FEATURES,
};

typedef struct Voice {
    bool active;
    bool gate;
    int32_t key;
    int32_t note_id;
    double vel;
    double phase;
    double base_freq;
    double freq;
    double env;
    double low;
    double band;
    bool pedal_held;
    double tune;
    double pan;
    double volume;
    uint64_t age;
} Voice;

typedef struct SynthState {
    const ClapPlugin *plugin;
    const ClapHost *host;
    double cutoff;
    double resonance;
    double attack;
    double release;
    double expr;
    int32_t pedal;
    double bend_semis;
    double sample_rate;
    double last_tempo;
    double last_song_pos_beats;
    double last_song_pos_seconds;
    double last_bar_start;
    double last_bar_number;
    double last_tsig_num;
    double last_tsig_denom;
    Voice voices[MAX_VOICES];
    uint64_t counter;
} SynthState;

typedef struct Obj {
    ClapPlugin plugin;
    SynthState state;
} Obj;

static double clamp_f64(double v, double lo, double hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static SynthState *state_mut(const ClapPlugin *p) {
    return &((Obj *)p)->state;
}

static void set_param_value(SynthState *s, clap_id id, double v) {
    switch (id) {
    case PARAM_CUTOFF: s->cutoff = clamp_f64(v, 20.0, 20000.0); break;
    case PARAM_RESONANCE: s->resonance = clamp_f64(v, 0.0, 1.0); break;
    case PARAM_ATTACK: s->attack = clamp_f64(v, 0.001, 2.0); break;
    case PARAM_RELEASE: s->release = clamp_f64(v, 0.001, 2.0); break;
    default: break;
    }
}

static void reset_fields(SynthState *s) {
    for (unsigned i = 0; i < MAX_VOICES; i++) s->voices[i].active = false;
    s->counter = 0;
    s->expr = 1.0;
    s->pedal = 0;
    s->bend_semis = 0.0;
}

static void handle_note_on(SynthState *s, int32_t key, double vel, int32_t note_id) {
    unsigned slot = 0;
    uint64_t oldest = UINT64_MAX;
    for (unsigned i = 0; i < MAX_VOICES; i++) {
        if (!s->voices[i].active) { slot = i; break; }
        if (s->voices[i].age < oldest) {
            oldest = s->voices[i].age;
            slot = i;
        }
    }
    s->counter = s->counter + 1u;
    uint64_t age = s->counter;
    double bend = s->bend_semis;
    Voice *v = &s->voices[slot];
    *v = (Voice){0};
    v->active = true;
    v->gate = true;
    v->key = key;
    v->note_id = note_id;
    v->vel = vel;
    v->base_freq = 440.0 * pow(2.0, ((double)key - 69.0) / 12.0);
    v->freq = v->base_freq * pow(2.0, bend / 12.0);
    v->pan = 0.5;
    v->volume = 1.0;
    v->age = age;
}

static void handle_note_expression(SynthState *s, const ClapEventNoteExpression *e) {
    for (unsigned i = 0; i < MAX_VOICES; i++) {
        Voice *v = &s->voices[i];
        if (!v->active) continue;
        if (e->note_id >= 0) {
            if (v->note_id != e->note_id) continue;
        } else if (e->key >= 0 && v->key != (int32_t)e->key) {
            continue;
        }
        if (e->expression_id == CLAP_NOTE_EXPRESSION_TUNING) {
            v->tune = e->value;
            v->freq = v->base_freq * pow(2.0, (s->bend_semis + v->tune) / 12.0);
        } else if (e->expression_id == CLAP_NOTE_EXPRESSION_PAN) {
            v->pan = clamp_f64(e->value, 0.0, 1.0);
        } else if (e->expression_id == CLAP_NOTE_EXPRESSION_VOLUME) {
            v->volume = clamp_f64(e->value, 0.0, 4.0);
        }
    }
}

static void handle_note_off(SynthState *s, int32_t key, int32_t note_id) {
    for (unsigned i = 0; i < MAX_VOICES; i++) {
        Voice *v = &s->voices[i];
        if (v->active && v->gate && v->key == key && (note_id < 0 || v->note_id == note_id)) {
            if (s->pedal != 0) v->pedal_held = true; else v->gate = false;
        }
    }
}

static void set_bend(SynthState *s, double semis) {
    s->bend_semis = clamp_f64(semis, -12.0, 12.0);
    double factor = pow(2.0, s->bend_semis / 12.0);
    for (unsigned i = 0; i < MAX_VOICES; i++) {
        Voice *v = &s->voices[i];
        if (v->active) {
            v->freq = v->base_freq * factor * pow(2.0, v->tune / 12.0);
        }
    }
}

static void apply_event(SynthState *s, const ClapEventHeader *h) {
    if (h == NULL || h->space_id != CLAP_CORE_EVENT_SPACE_ID) return;
    uint16_t kind = h->kind;
    if (kind == CLAP_EVENT_NOTE_ON) {
        const ClapEventNote *e = (const ClapEventNote *)h;
        handle_note_on(s, (int32_t)e->key, e->velocity, e->note_id);
    } else if (kind == CLAP_EVENT_NOTE_OFF || kind == CLAP_EVENT_NOTE_CHOKE) {
        const ClapEventNote *e = (const ClapEventNote *)h;
        handle_note_off(s, (int32_t)e->key, e->note_id);
    } else if (kind == CLAP_EVENT_NOTE_EXPRESSION) {
        const ClapEventNoteExpression *e = (const ClapEventNoteExpression *)h;
        handle_note_expression(s, e);
    } else if (kind == CLAP_EVENT_PARAM_VALUE) {
        const ClapEventParamValue *e = (const ClapEventParamValue *)h;
        set_param_value(s, e->param_id, e->value);
    } else if (kind == CLAP_EVENT_MIDI) {
        const ClapEventMidi *e = (const ClapEventMidi *)h;
        uint8_t status = e->data[0] & 0xF0;
        if (status == 0xB0 && e->data[1] == 64) {
            s->pedal = e->data[2] >= 64 ? 1 : 0;
            if (s->pedal == 0) {
                for (unsigned i = 0; i < MAX_VOICES; i++) {
                    Voice *v = &s->voices[i];
                    if (v->active && v->pedal_held) {
                        v->pedal_held = false;
                        v->gate = false;
                    }
                }
            }
        } else if (status == 0xB0 && e->data[1] == 1) {
            double v = 20.0 * pow(1000.0, (double)e->data[2] / 127.0);
            set_param_value(s, PARAM_CUTOFF, v);
        } else if (status == 0xB0 && e->data[1] == 11) {
            s->expr = (double)e->data[2] / 127.0;
        } else if (status == 0xE0) {
            int32_t raw = ((int32_t)e->data[2] << 7) | (int32_t)e->data[1];
            set_bend(s, ((double)(raw - 8192)) * 12.0 / 8191.0);
        }
    }
}

static uint8_t p_init(const ClapPlugin *p) { (void)p; return 1; }
static void p_destroy(const ClapPlugin *p) { free((void *)p); }

static uint8_t p_activate(const ClapPlugin *p, double sr, uint32_t minf, uint32_t maxf) {
    (void)minf; (void)maxf;
    SynthState *s = state_mut(p);
    s->sample_rate = sr > 0.0 ? sr : 48000.0;
    for (unsigned i = 0; i < MAX_VOICES; i++) s->voices[i].active = false;
    return 1;
}
static void p_deactivate(const ClapPlugin *p) { (void)p; }
static uint8_t p_start_processing(const ClapPlugin *p) { (void)p; return 1; }
static void p_stop_processing(const ClapPlugin *p) { (void)p; }
static void p_reset(const ClapPlugin *p) { reset_fields(state_mut(p)); }

static ClapProcessStatus p_process(const ClapPlugin *p, const ClapProcess *proc) {
    SynthState *s = state_mut(p);
    size_t n = (size_t)proc->frames_count;
    if (proc->audio_outputs_count < 1 || proc->audio_outputs == NULL
        || proc->audio_outputs->data32 == NULL)
    {
        return CLAP_PROCESS_ERROR;
    }
    const ClapAudioBuffer *out_audio = proc->audio_outputs;
    float *out_l = *out_audio->data32;
    float *out_r = out_audio->channel_count > 1 ? *(out_audio->data32 + 1) : out_l;
    if (out_l == NULL) return CLAP_PROCESS_ERROR;
    if (proc->transport != NULL) {
        const ClapEventTransport *t = proc->transport;
        if (t->flags & CLAP_TRANSPORT_HAS_TEMPO) s->last_tempo = t->tempo;
        if (t->flags & CLAP_TRANSPORT_HAS_BEATS_TIMELINE) {
            s->last_song_pos_beats = (double)t->song_pos_beats / (double)CLAP_BEATTIME_FACTOR;
        }
        if (t->flags & CLAP_TRANSPORT_HAS_SECONDS_TIMELINE) {
            s->last_song_pos_seconds = (double)t->song_pos_seconds / (double)CLAP_SECTIME_FACTOR;
        }
        s->last_bar_start = (double)t->bar_start / (double)CLAP_BEATTIME_FACTOR;
        s->last_bar_number = (double)t->bar_number;
        s->last_tsig_num = (double)t->tsig_num;
        s->last_tsig_denom = (double)t->tsig_denom;
    }
    uint32_t nev = 0;
    if (proc->in_events != NULL) {
        if (proc->in_events->size != NULL) nev = proc->in_events->size(proc->in_events);
    }
    uint32_t ei = 0;
    double sr = s->sample_rate > 0.0 ? s->sample_rate : 48000.0;
    for (size_t i = 0; i < n; i++) {
        while (ei < nev) {
            if (proc->in_events == NULL) break;
            if (proc->in_events->get == NULL) break;
            const ClapEventHeader *h = proc->in_events->get(proc->in_events, ei);
            if (h == NULL || (size_t)h->time > i) break;
            apply_event(s, h);
            ei += 1;
        }
        double f = 2.0 * sin((SL_PI * clamp_f64(s->cutoff, 20.0, sr * 0.45)) / sr);
        if (f > 0.98) f = 0.98;
        double q = 1.0 / (0.5 + s->resonance * 8.0);
        double atk_inc = 1.0 / (s->attack * sr);
        double rel_inc = 1.0 / (s->release * sr);
        double sum = 0.0;
        double sum_r = 0.0;
        for (unsigned vi = 0; vi < MAX_VOICES; vi++) {
            Voice *v = &s->voices[vi];
            if (!v->active) continue;
            double saw = 2.0 * v->phase - 1.0;
            v->phase += v->freq / sr;
            if (v->phase >= 1.0) v->phase -= 1.0;
            if (v->gate) {
                v->env += atk_inc;
                if (v->env > 1.0) v->env = 1.0;
            } else {
                v->env -= rel_inc;
                if (v->env <= 0.0) {
                    v->env = 0.0;
                    v->active = false;
                    continue;
                }
            }
            double high = saw - v->low - q * v->band;
            v->band += f * high;
            v->low += f * v->band;
            double x = v->low * v->env * v->vel * s->expr * v->volume;
            if (v->pan > 0.5) {
                sum += x * (1.0 - (v->pan - 0.5) * 2.0);
            } else {
                sum += x;
            }
            if (v->pan < 0.5) {
                sum_r += x * (1.0 - (0.5 - v->pan) * 2.0);
            } else {
                sum_r += x;
            }
        }
        out_l[i] = (float)(sum * 0.18);
        out_r[i] = (float)(sum_r * 0.18);
    }
    return CLAP_PROCESS_CONTINUE;
}

static uint32_t params_count(const ClapPlugin *p) { (void)p; return 4; }
static uint8_t params_info(const ClapPlugin *p, uint32_t idx, ClapParamInfo *info) {
    (void)p;
    memset(info, 0, sizeof(*info));
    info->flags = CLAP_PARAM_IS_AUTOMATABLE;
    switch (idx) {
    case 0:
        info->id = PARAM_CUTOFF;
        sl_write_cstr(info->name, CLAP_NAME_SIZE, "Cutoff");
        sl_write_cstr(info->module, CLAP_PATH_SIZE, "Filter");
        info->min_value = 20.0; info->max_value = 20000.0; info->default_value = 4000.0;
        return 1;
    case 1:
        info->id = PARAM_RESONANCE;
        sl_write_cstr(info->name, CLAP_NAME_SIZE, "Resonance");
        sl_write_cstr(info->module, CLAP_PATH_SIZE, "Filter");
        info->min_value = 0.0; info->max_value = 1.0; info->default_value = 0.2;
        return 1;
    case 2:
        info->id = PARAM_ATTACK;
        sl_write_cstr(info->name, CLAP_NAME_SIZE, "Attack");
        sl_write_cstr(info->module, CLAP_PATH_SIZE, "Envelope");
        info->min_value = 0.001; info->max_value = 2.0; info->default_value = 0.01;
        return 1;
    case 3:
        info->id = PARAM_RELEASE;
        sl_write_cstr(info->name, CLAP_NAME_SIZE, "Release");
        sl_write_cstr(info->module, CLAP_PATH_SIZE, "Envelope");
        info->min_value = 0.001; info->max_value = 2.0; info->default_value = 0.2;
        return 1;
    default:
        return 0;
    }
}
static uint8_t params_get(const ClapPlugin *p, clap_id id, double *out) {
    const SynthState *s = state_mut(p);
    switch (id) {
    case PARAM_CUTOFF: *out = s->cutoff; return 1;
    case PARAM_RESONANCE: *out = s->resonance; return 1;
    case PARAM_ATTACK: *out = s->attack; return 1;
    case PARAM_RELEASE: *out = s->release; return 1;
    default: return 0;
    }
}
static uint8_t params_text(const ClapPlugin *p, clap_id id, double v, char *buf, uint32_t cap) {
    (void)p;
    if (buf == NULL || cap == 0) return 0;
    if (id == PARAM_CUTOFF) {
        snprintf(buf, cap, "%.1f Hz", v);
    } else if (id == PARAM_ATTACK || id == PARAM_RELEASE) {
        snprintf(buf, cap, "%.3f s", v);
    } else {
        snprintf(buf, cap, "%.2f", v);
    }
    return 1;
}
static uint8_t params_parse(const ClapPlugin *p, clap_id id, const char *text, double *out) {
    (void)p; (void)id;
    if (text == NULL) return 0;
    double v = 0.0;
    if (sl_parse_double_prefix(text, &v)) { *out = v; return 1; }
    return 0;
}
static void params_flush(const ClapPlugin *p, const ClapInputEvents *in_list, const ClapOutputEvents *out) {
    (void)out;
    SynthState *s = state_mut(p);
    if (in_list == NULL) return;
    uint32_t n = in_list->size != NULL ? in_list->size(in_list) : 0;
    for (uint32_t i = 0; i < n; i++) {
        if (in_list->get == NULL) break;
        const ClapEventHeader *h = in_list->get(in_list, i);
        if (h != NULL) apply_event(s, h);
    }
}

static uint8_t state_save(const ClapPlugin *p, const ClapOStream *stream) {
    const SynthState *s = state_mut(p);
    uint8_t blob[96];
    memset(blob, 0, sizeof(blob));
    sl_le_put_u32(&blob[0], 0x534c5453u);
    sl_le_put_u32(&blob[4], 2u);
    double vals[4] = { s->cutoff, s->resonance, s->attack, s->release };
    double tr[7] = {
        s->last_tempo, s->last_song_pos_beats, s->last_song_pos_seconds, s->last_bar_start,
        s->last_bar_number, s->last_tsig_num, s->last_tsig_denom,
    };
    for (int i = 0; i < 4; i++) {
        sl_le_put_f64(&blob[8 + i * 8], vals[i]);
    }
    for (int i = 0; i < 7; i++) {
        sl_le_put_f64(&blob[40 + i * 8], tr[i]);
    }
    return sl_stream_write_all(stream, blob, sizeof(blob)) ? 1 : 0;
}

static uint8_t state_load(const ClapPlugin *p, const ClapIStream *stream) {
    SynthState *s = state_mut(p);
    uint8_t magic_b[4];
    uint8_t version_b[4];
    if (!sl_stream_read_exact(stream, magic_b, 4) || !sl_stream_read_exact(stream, version_b, 4)) {
        return 0;
    }
    uint32_t magic = sl_le_get_u32(magic_b);
    uint32_t version = sl_le_get_u32(version_b);
    if (magic != 0x534c5453u) return 0;
    uint8_t vals_b[32];
    if (!sl_stream_read_exact(stream, vals_b, 32)) return 0;
    double vals[4];
    for (int i = 0; i < 4; i++) {
        vals[i] = sl_le_get_f64(&vals_b[i * 8]);
    }
    set_param_value(s, PARAM_CUTOFF, vals[0]);
    set_param_value(s, PARAM_RESONANCE, vals[1]);
    set_param_value(s, PARAM_ATTACK, vals[2]);
    set_param_value(s, PARAM_RELEASE, vals[3]);
    if (version >= 2) {
        uint8_t tr_b[56];
        if (!sl_stream_read_exact(stream, tr_b, 56)) return 0;
        double tr[7];
        for (int i = 0; i < 7; i++) {
            tr[i] = sl_le_get_f64(&tr_b[i * 8]);
        }
        s->last_tempo = tr[0];
        s->last_song_pos_beats = tr[1];
        s->last_song_pos_seconds = tr[2];
        s->last_bar_start = tr[3];
        s->last_bar_number = tr[4];
        s->last_tsig_num = tr[5];
        s->last_tsig_denom = tr[6];
    }
    return 1;
}

static uint32_t lat_get(const ClapPlugin *p) { (void)p; return 0; }

static uint32_t ap_count(const ClapPlugin *p, uint8_t is_input) {
    (void)p;
    return is_input != 0 ? 0 : 1;
}
static uint8_t ap_get(const ClapPlugin *p, uint32_t idx, uint8_t is_input, ClapAudioPortInfo *info) {
    (void)p; (void)is_input;
    if (idx != 0) return 0;
    memset(info, 0, sizeof(*info));
    info->id = 1;
    sl_write_cstr(info->name, CLAP_NAME_SIZE, "Output");
    info->flags = CLAP_AUDIO_PORT_IS_MAIN;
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
    (void)p; (void)is_input;
    if (idx != 0) return 0;
    memset(info, 0, sizeof(*info));
    info->id = 1;
    info->supported_dialects = CLAP_NOTE_DIALECT_CLAP | CLAP_NOTE_DIALECT_MIDI;
    info->preferred_dialect = CLAP_NOTE_DIALECT_CLAP;
    sl_write_cstr(info->name, CLAP_NAME_SIZE, "Notes");
    return 1;
}

static uint8_t preset_load_from_location(
    const ClapPlugin *p,
    uint32_t kind,
    const char *location,
    const char *load_key
) {
    (void)kind; (void)location;
    SynthState *s = state_mut(p);
    if (load_key == NULL) return 0;
    if (sl_c_id_eq(load_key, "init")) {
        s->cutoff = 4000.0; s->resonance = 0.2; s->attack = 0.01; s->release = 0.2;
    } else if (sl_c_id_eq(load_key, "bright-lead")) {
        s->cutoff = 8000.0; s->resonance = 0.5; s->attack = 0.005; s->release = 0.1;
    } else if (sl_c_id_eq(load_key, "deep-bass")) {
        s->cutoff = 300.0; s->resonance = 0.8; s->attack = 0.02; s->release = 0.5;
    } else {
        return 0;
    }
    reset_fields(s);
    return 1;
}

static const ClapPresetDiscoveryProviderDescriptor PRESET_PROVIDER_DESC = {
    .clap_version = CLAP_VERSION_INIT,
    .id = "soundloop.testsynth.presets",
    .name = "Soundloop Test Synth presets",
    .vendor = "Soundloop",
};

static uint8_t pd_init(const ClapPresetDiscoveryProvider *provider) {
    if (provider == NULL) return 0;
    const ClapPresetDiscoveryIndexer *ix = (const ClapPresetDiscoveryIndexer *)provider->provider_data;
    if (ix == NULL) return 0;
    if (ix->declare_location == NULL) return 0;
    ClapPresetDiscoveryLocation loc = {
        .flags = CLAP_PRESET_DISCOVERY_IS_FACTORY_CONTENT,
        .name = "Soundloop Test Synth presets",
        .kind = CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN,
        .location = NULL,
    };
    return ix->declare_location(ix, &loc) != 0 ? 1 : 0;
}

static void pd_destroy(const ClapPresetDiscoveryProvider *provider) {
    if (provider != NULL) {
        free((void *)provider);
    }
}

static uint8_t pd_get_metadata(
    const ClapPresetDiscoveryProvider *provider,
    uint32_t kind,
    const char *location,
    const ClapPresetDiscoveryMetadataReceiver *receiver
) {
    (void)provider; (void)location;
    if (kind != CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN) return 0;
    if (receiver == NULL) return 0;
    for (unsigned i = 0; i < N_PRESETS; i++) {
        if (receiver->begin_preset == NULL) return 0;
        if (receiver->begin_preset(receiver, PRESET_NAMES[i], PRESET_KEYS[i]) == 0) {
            return 1;
        }
        if (receiver->set_flags != NULL) {
            receiver->set_flags(receiver, CLAP_PRESET_DISCOVERY_IS_FACTORY_CONTENT);
        }
        if (receiver->add_feature != NULL) {
            receiver->add_feature(receiver, "synth");
        }
    }
    return 1;
}

static const void *pd_get_extension(const ClapPresetDiscoveryProvider *provider, const char *id) {
    (void)provider; (void)id;
    return NULL;
}

static const ClapPresetDiscoveryProvider *pd_create(
    const ClapPresetDiscoveryFactory *factory,
    const ClapPresetDiscoveryIndexer *indexer,
    const char *provider_id
) {
    (void)factory;
    if (!sl_c_id_eq(provider_id, "soundloop.testsynth.presets")) return NULL;
    ClapPresetDiscoveryProvider *provider = (ClapPresetDiscoveryProvider *)malloc(sizeof(*provider));
    if (provider == NULL) return NULL;
    provider->desc = &PRESET_PROVIDER_DESC;
    provider->provider_data = (void *)indexer;
    provider->init = pd_init;
    provider->destroy = pd_destroy;
    provider->get_metadata = pd_get_metadata;
    provider->get_extension = pd_get_extension;
    return provider;
}

static uint32_t pd_count(const ClapPresetDiscoveryFactory *f) { (void)f; return 1; }
static const ClapPresetDiscoveryProviderDescriptor *pd_get_descriptor(
    const ClapPresetDiscoveryFactory *f,
    uint32_t i
) {
    (void)f;
    if (i == 0) return &PRESET_PROVIDER_DESC;
    return NULL;
}

static const ClapPresetDiscoveryFactory PRESET_FACTORY = {
    .count = pd_count,
    .get_descriptor = pd_get_descriptor,
    .create = pd_create,
};

static const ClapPluginParams EXT_PARAMS = {
    .count = params_count,
    .get_info = params_info,
    .get_value = params_get,
    .value_to_text = params_text,
    .text_to_value = params_parse,
    .flush = params_flush,
};
static const ClapPluginState EXT_STATE = {
    .save = state_save,
    .load = state_load,
};
static const ClapPluginLatency EXT_LATENCY = {
    .get = lat_get,
};
static const ClapPluginAudioPorts EXT_AUDIO_PORTS = {
    .count = ap_count,
    .get = ap_get,
};
static const ClapPluginNotePorts EXT_NOTE_PORTS = {
    .count = np_count,
    .get = np_get,
};
static const ClapPluginPresetLoad EXT_PRESET_LOAD = {
    .from_location = preset_load_from_location,
};

static const void *p_get_ext(const ClapPlugin *p, const char *id) {
    (void)p;
    if (sl_c_id_eq(id, CLAP_EXT_PARAMS)) return &EXT_PARAMS;
    if (sl_c_id_eq(id, CLAP_EXT_STATE)) return &EXT_STATE;
    if (sl_c_id_eq(id, CLAP_EXT_LATENCY)) return &EXT_LATENCY;
    if (sl_c_id_eq(id, CLAP_EXT_AUDIO_PORTS)) return &EXT_AUDIO_PORTS;
    if (sl_c_id_eq(id, CLAP_EXT_NOTE_PORTS)) return &EXT_NOTE_PORTS;
    if (sl_c_id_eq(id, CLAP_EXT_PRESET_LOAD)) return &EXT_PRESET_LOAD;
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
    p.start_processing = p_start_processing;
    p.stop_processing = p_stop_processing;
    p.reset = p_reset;
    p.process = p_process;
    p.get_extension = p_get_ext;
    p.on_main_thread = NULL;
    return p;
}

static uint32_t factory_count(const ClapPluginFactory *f) { (void)f; return 1; }
static const ClapPluginDescriptor *factory_desc(const ClapPluginFactory *f, uint32_t i) {
    (void)f;
    if (i == 0) return &DESC;
    return NULL;
}
static const ClapPlugin *factory_create(
    const ClapPluginFactory *f,
    const ClapHost *host,
    const char *id
) {
    (void)f;
    if (!sl_c_id_eq(id, PLUGIN_ID)) return NULL;
    Obj *obj = (Obj *)malloc(sizeof(*obj));
    if (obj == NULL) return NULL;
    obj->plugin = make_vtable();
    SynthState *s = &obj->state;
    s->plugin = NULL;
    s->host = host;
    s->cutoff = 4000.0; s->resonance = 0.2; s->attack = 0.01; s->release = 0.2;
    s->expr = 1.0; s->pedal = 0; s->bend_semis = 0.0; s->sample_rate = 48000.0;
    s->last_tempo = 0.0; s->last_song_pos_beats = 0.0; s->last_song_pos_seconds = 0.0;
    s->last_bar_start = 0.0; s->last_bar_number = 0.0; s->last_tsig_num = 0.0; s->last_tsig_denom = 0.0;
    for (unsigned i = 0; i < MAX_VOICES; i++) s->voices[i] = (Voice){0};
    s->counter = 0;
    obj->plugin.plugin_data = (void *)s;
    obj->state.plugin = &obj->plugin;
    return &obj->plugin;
}

static const ClapPluginFactory FACTORY = {
    .get_plugin_count = factory_count,
    .get_plugin_descriptor = factory_desc,
    .create_plugin = factory_create,
};

static uint8_t entry_init(const char *path) { (void)path; return 1; }
static void entry_deinit(void) {}
static const void *entry_factory(const char *id) {
    if (sl_c_id_eq(id, CLAP_PLUGIN_FACTORY_ID)) {
        return &FACTORY;
    } else if (sl_c_id_eq(id, CLAP_PRESET_DISCOVERY_FACTORY_ID)) {
        return &PRESET_FACTORY;
    } else {
        return NULL;
    }
}

SL_EXPORT const ClapPluginEntry clap_entry = {
    .clap_version = CLAP_VERSION_INIT,
    .init = entry_init,
    .deinit = entry_deinit,
    .get_factory = entry_factory,
};
