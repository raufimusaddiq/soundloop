/* testsynth.c — deterministic polyphonic saw + state-variable lowpass CLAP test synth. */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

#define PLUGIN_ID "soundloop.testsynth"
#define MAX_VOICES 32
#define PARAM_CUTOFF 1u
#define PARAM_RESONANCE 2u
#define PARAM_ATTACK 3u
#define PARAM_RELEASE 4u

typedef struct Voice {
  int active;
  int gate;
  int key;
  int32_t note_id;
  double vel;
  double phase;
  double baseFreq;   // un-bent frequency; freq = baseFreq * 2^(bend/12)
  double freq;
  double env;
  double low;
  double band;
  int pedalHeld;     // note-off arrived while sustain pedal was down
  double tune;       // CLAP note-expression tuning, semitones
  double pan;        // CLAP note-expression pan, 0 left .. 1 right (0.5 centre)
  double volume;     // CLAP note-expression volume, linear gain
  uint64_t age;
} Voice;

typedef struct Synth {
  const clap_plugin_t *plugin;
  clap_host_t *host;
  double cutoff, resonance, attack, release;
  double expr;       // CC11 expression scale, 0..1 (1 when unset)
  int pedal;         // CC64 sustain pedal state
  double bendSemis;  // pitch bend in semitones, -12..12
  double sample_rate;
  /* Last observed transport (state carries it out for verification). */
  double lastTempo, lastSongPosBeats, lastSongPosSeconds, lastBarStart;
  double lastBarNumber, lastTsigNum, lastTsigDenom;
  Voice voices[MAX_VOICES];
  uint64_t counter;
} Synth;

static const char *const synth_features[] = { CLAP_PLUGIN_FEATURE_INSTRUMENT, CLAP_PLUGIN_FEATURE_SYNTHESIZER, NULL };

static const clap_plugin_descriptor_t desc = {
  .clap_version = CLAP_VERSION_INIT,
  .id = PLUGIN_ID,
  .name = "Soundloop Test Synth",
  .vendor = "Soundloop",
  .url = "",
  .manual_url = "",
  .support_url = "",
  .version = "1.0.0",
  .description = "Deterministic polyphonic saw + lowpass test instrument",
  .features = synth_features,
};

static double clampd(double v, double lo, double hi) { return v < lo ? lo : v > hi ? hi : v; }

static void set_param_value(Synth *s, clap_id id, double v) {
  switch (id) {
    case PARAM_CUTOFF: s->cutoff = clampd(v, 20, 20000); break;
    case PARAM_RESONANCE: s->resonance = clampd(v, 0, 1); break;
    case PARAM_ATTACK: s->attack = clampd(v, 0.001, 2); break;
    case PARAM_RELEASE: s->release = clampd(v, 0.001, 2); break;
    default: break;
  }
}

static bool CLAP_ABI p_init(const clap_plugin_t *plugin) { (void)plugin; return true; }

static void CLAP_ABI p_destroy(const clap_plugin_t *plugin) {
  free(plugin->plugin_data);
  free((void *)plugin);
}

static bool CLAP_ABI p_activate(const clap_plugin_t *plugin, double sr, uint32_t minf, uint32_t maxf) {
  (void)minf; (void)maxf;
  Synth *s = plugin->plugin_data;
  s->sample_rate = sr > 0 ? sr : 48000;
  for (int i = 0; i < MAX_VOICES; i++) s->voices[i].active = 0;
  return true;
}
static void CLAP_ABI p_deactivate(const clap_plugin_t *plugin) { (void)plugin; }
static bool CLAP_ABI p_start_processing(const clap_plugin_t *plugin) { (void)plugin; return true; }
static void CLAP_ABI p_stop_processing(const clap_plugin_t *plugin) { (void)plugin; }
static void p_reset_fields(Synth *s) {
  for (int i = 0; i < MAX_VOICES; i++) s->voices[i].active = 0;
  s->counter = 0;
  s->expr = 1.0;
  s->pedal = 0;
  s->bendSemis = 0;
}

static void CLAP_ABI p_reset(const clap_plugin_t *plugin) {
  p_reset_fields(plugin->plugin_data);
}

static void handle_note_on(Synth *s, int key, double vel, int32_t note_id) {
  int slot = -1;
  uint64_t oldest = UINT64_MAX;
  for (int i = 0; i < MAX_VOICES; i++) {
    if (!s->voices[i].active) { slot = i; break; }
    if (s->voices[i].age < oldest) { oldest = s->voices[i].age; slot = i; }
  }
  Voice *v = &s->voices[slot];
  memset(v, 0, sizeof(*v));
  v->active = 1; v->gate = 1; v->key = key;
  v->note_id = note_id;
  v->vel = vel;
  v->baseFreq = 440.0 * pow(2.0, ((double)key - 69.0) / 12.0);
  v->freq = v->baseFreq * pow(2.0, s->bendSemis / 12.0);
  v->pan = 0.5; v->volume = 1.0;
  v->age = ++s->counter;
}

/* CLAP_EVENT_NOTE_EXPRESSION: address the matching note id (or every note on the key). */
static void handle_note_expression(Synth *s, const clap_event_note_expression_t *e) {
  for (int i = 0; i < MAX_VOICES; i++) {
    Voice *v = &s->voices[i];
    if (!v->active || (e->note_id >= 0 ? v->note_id != e->note_id : (e->key >= 0 && v->key != e->key))) continue;
    if (e->expression_id == CLAP_NOTE_EXPRESSION_TUNING) {
      v->tune = e->value;
      v->freq = v->baseFreq * pow(2.0, (s->bendSemis + v->tune) / 12.0);
    } else if (e->expression_id == CLAP_NOTE_EXPRESSION_PAN) v->pan = clampd(e->value, 0, 1);
    else if (e->expression_id == CLAP_NOTE_EXPRESSION_VOLUME) v->volume = clampd(e->value, 0, 4);
  }
}

static void handle_note_off(Synth *s, int key, int32_t note_id) {
  for (int i = 0; i < MAX_VOICES; i++)
    if (s->voices[i].active && s->voices[i].gate && s->voices[i].key == key &&
        (note_id < 0 || s->voices[i].note_id == note_id)) {
      if (s->pedal) s->voices[i].pedalHeld = 1; /* sustain: hold past note-off */
      else s->voices[i].gate = 0;
    }
}

static void set_bend(Synth *s, double semis) {
  s->bendSemis = clampd(semis, -12, 12);
  double factor = pow(2.0, s->bendSemis / 12.0);
  for (int i = 0; i < MAX_VOICES; i++)
    if (s->voices[i].active) s->voices[i].freq = s->voices[i].baseFreq * factor * pow(2.0, s->voices[i].tune / 12.0);
}

static void apply_event(Synth *s, const clap_event_header_t *h) {
  if (h->space_id != CLAP_CORE_EVENT_SPACE_ID) return;
  if (h->type == CLAP_EVENT_NOTE_ON) {
    const clap_event_note_t *e = (const clap_event_note_t *)h;
    handle_note_on(s, e->key, e->velocity, e->note_id);
  } else if (h->type == CLAP_EVENT_NOTE_OFF || h->type == CLAP_EVENT_NOTE_CHOKE) {
    const clap_event_note_t *e = (const clap_event_note_t *)h;
    handle_note_off(s, e->key, e->note_id);
  } else if (h->type == CLAP_EVENT_NOTE_EXPRESSION) {
    handle_note_expression(s, (const clap_event_note_expression_t *)h);
  } else if (h->type == CLAP_EVENT_PARAM_VALUE) {
    const clap_event_param_value_t *e = (const clap_event_param_value_t *)h;
    set_param_value(s, e->param_id, e->value);
  } else if (h->type == CLAP_EVENT_MIDI) {
    const clap_event_midi_t *e = (const clap_event_midi_t *)h;
    uint8_t status = e->data[0] & 0xF0;
    if (status == 0xB0 && e->data[1] == 64) {          /* sustain pedal */
      s->pedal = e->data[2] >= 64;
      if (!s->pedal)
        for (int i = 0; i < MAX_VOICES; i++)
          if (s->voices[i].active && s->voices[i].pedalHeld) {
            s->voices[i].pedalHeld = 0;
            s->voices[i].gate = 0;
          }
    } else if (status == 0xB0 && e->data[1] == 1) {    /* mod wheel -> cutoff */
      set_param_value(s, PARAM_CUTOFF, 20.0 * pow(1000.0, e->data[2] / 127.0));
    } else if (status == 0xB0 && e->data[1] == 11) {   /* expression */
      s->expr = e->data[2] / 127.0;
    } else if (status == 0xE0) {                       /* pitch bend */
      int raw = (e->data[2] << 7) | e->data[1];
      set_bend(s, (raw - 8192) * 12.0 / 8191.0);
    }
  }
}

static clap_process_status CLAP_ABI p_process(const clap_plugin_t *plugin, const clap_process_t *proc) {
  Synth *s = plugin->plugin_data;
  uint32_t n = proc->frames_count;
  if (proc->audio_outputs_count < 1 || !proc->audio_outputs[0].data32) return CLAP_PROCESS_ERROR;
  float *outL = proc->audio_outputs[0].data32[0];
  float *outR = proc->audio_outputs[0].channel_count > 1 ? proc->audio_outputs[0].data32[1] : outL;
  const clap_event_transport_t *t = proc->transport;
  if (t) {
    if (t->flags & CLAP_TRANSPORT_HAS_TEMPO) s->lastTempo = t->tempo;
    if (t->flags & CLAP_TRANSPORT_HAS_BEATS_TIMELINE)
      s->lastSongPosBeats = (double)t->song_pos_beats / (double)CLAP_BEATTIME_FACTOR;
    if (t->flags & CLAP_TRANSPORT_HAS_SECONDS_TIMELINE)
      s->lastSongPosSeconds = (double)t->song_pos_seconds / (double)CLAP_SECTIME_FACTOR;
    s->lastBarStart = (double)t->bar_start / (double)CLAP_BEATTIME_FACTOR;
    s->lastBarNumber = t->bar_number;
    s->lastTsigNum = t->tsig_num;
    s->lastTsigDenom = t->tsig_denom;
  }
  uint32_t nev = proc->in_events ? proc->in_events->size(proc->in_events) : 0;
  uint32_t ei = 0;
  double sr = s->sample_rate > 0 ? s->sample_rate : 48000;
  for (uint32_t i = 0; i < n; i++) {
    while (ei < nev) {
      const clap_event_header_t *h = proc->in_events->get(proc->in_events, ei);
      if (!h || h->time > i) break;
      apply_event(s, h);
      ei++;
    }
    double f = 2.0 * sin(3.14159265358979323846 * clampd(s->cutoff, 20, sr * 0.45) / sr);
    if (f > 0.98) f = 0.98;
    double q = 1.0 / (0.5 + s->resonance * 8.0);
    double atk_inc = 1.0 / (s->attack * sr);
    double rel_inc = 1.0 / (s->release * sr);
    double sum = 0.0, sumR = 0.0;
    for (int vi = 0; vi < MAX_VOICES; vi++) {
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
        if (v->env <= 0.0) { v->env = 0.0; v->active = 0; continue; }
      }
      double high = saw - v->low - q * v->band;
      v->band += f * high;
      v->low += f * v->band;
      double x = v->low * v->env * v->vel * s->expr * v->volume;
      sum += x * (v->pan > 0.5 ? 1.0 - (v->pan - 0.5) * 2.0 : 1.0);
      sumR += x * (v->pan < 0.5 ? 1.0 - (0.5 - v->pan) * 2.0 : 1.0);
    }
    outL[i] = (float)(sum * 0.18);
    outR[i] = (float)(sumR * 0.18);
  }
  return CLAP_PROCESS_CONTINUE;
}

static const void *CLAP_ABI p_get_ext(const clap_plugin_t *plugin, const char *id);

static const clap_plugin_t plugin_vtable = {
  .desc = &desc,
  .plugin_data = NULL,
  .init = p_init,
  .destroy = p_destroy,
  .activate = p_activate,
  .deactivate = p_deactivate,
  .start_processing = p_start_processing,
  .stop_processing = p_stop_processing,
  .reset = p_reset,
  .process = p_process,
  .get_extension = p_get_ext,
  .on_main_thread = NULL,
};

static const clap_plugin_t *CLAP_ABI factory_create(const clap_plugin_factory_t *f, const clap_host_t *host,
                                                     const char *plugin_id) {
  (void)f;
  if (!plugin_id || strcmp(plugin_id, PLUGIN_ID) != 0) return NULL;
  Synth *s = calloc(1, sizeof(Synth));
  if (!s) return NULL;
  s->host = (clap_host_t *)host;
  s->plugin = &plugin_vtable;
  s->cutoff = 4000; s->resonance = 0.2; s->attack = 0.01; s->release = 0.2;
  s->expr = 1.0;
  s->sample_rate = 48000;
  const clap_plugin_t *p = malloc(sizeof(clap_plugin_t));
  if (!p) { free(s); return NULL; }
  * (clap_plugin_t *)p = plugin_vtable;
  ((clap_plugin_t *)p)->plugin_data = s;
  s->plugin = p;
  return p;
}
static uint32_t CLAP_ABI factory_count(const clap_plugin_factory_t *f) { (void)f; return 1; }
static const clap_plugin_descriptor_t *CLAP_ABI factory_desc(const clap_plugin_factory_t *f, uint32_t i) {
  (void)f;
  return i == 0 ? &desc : NULL;
}

/* params */
static uint32_t CLAP_ABI params_count(const clap_plugin_t *plugin) { (void)plugin; return 4; }
static bool CLAP_ABI params_info(const clap_plugin_t *plugin, uint32_t idx, clap_param_info_t *info) {
  (void)plugin;
  memset(info, 0, sizeof(*info));
  info->flags = CLAP_PARAM_IS_AUTOMATABLE;
  switch (idx) {
    case 0: info->id = PARAM_CUTOFF; strcpy(info->name, "Cutoff"); strcpy(info->module, "Filter");
            info->min_value = 20; info->max_value = 20000; info->default_value = 4000; return true;
    case 1: info->id = PARAM_RESONANCE; strcpy(info->name, "Resonance"); strcpy(info->module, "Filter");
            info->min_value = 0; info->max_value = 1; info->default_value = 0.2; return true;
    case 2: info->id = PARAM_ATTACK; strcpy(info->name, "Attack"); strcpy(info->module, "Envelope");
            info->min_value = 0.001; info->max_value = 2; info->default_value = 0.01; return true;
    case 3: info->id = PARAM_RELEASE; strcpy(info->name, "Release"); strcpy(info->module, "Envelope");
            info->min_value = 0.001; info->max_value = 2; info->default_value = 0.2; return true;
    default: return false;
  }
}
static bool CLAP_ABI params_get(const clap_plugin_t *plugin, clap_id id, double *out) {
  Synth *s = plugin->plugin_data;
  switch (id) {
    case PARAM_CUTOFF: *out = s->cutoff; return true;
    case PARAM_RESONANCE: *out = s->resonance; return true;
    case PARAM_ATTACK: *out = s->attack; return true;
    case PARAM_RELEASE: *out = s->release; return true;
    default: return false;
  }
}
static bool CLAP_ABI params_text(const clap_plugin_t *plugin, clap_id id, double v, char *buf, uint32_t cap) {
  (void)plugin;
  if (!buf || cap == 0) return false;
  if (id == PARAM_CUTOFF) snprintf(buf, cap, "%.1f Hz", v);
  else if (id == PARAM_ATTACK || id == PARAM_RELEASE) snprintf(buf, cap, "%.3f s", v);
  else snprintf(buf, cap, "%.2f", v);
  return true;
}
static bool CLAP_ABI params_parse(const clap_plugin_t *plugin, clap_id id, const char *text, double *out) {
  (void)plugin; (void)id;
  char *end = NULL;
  double v = strtod(text, &end);
  if (end == text) return false;
  *out = v;
  return true;
}
static void CLAP_ABI params_flush(const clap_plugin_t *plugin, const clap_input_events_t *in, const clap_output_events_t *out) {
  (void)out;
  Synth *s = plugin->plugin_data;
  uint32_t n = in ? in->size(in) : 0;
  for (uint32_t i = 0; i < n; i++) {
    const clap_event_header_t *h = in->get(in, i);
    if (h) apply_event(s, h);
  }
}

/* state: magic + version + 4 doubles; version 2 appends the last observed
 * transport (tempo, beats, seconds, barStart, barNumber, tsigNum, tsigDenom). */
static bool CLAP_ABI state_save(const clap_plugin_t *plugin, const clap_ostream_t *stream) {
  Synth *s = plugin->plugin_data;
  struct { uint32_t magic; uint32_t version; double vals[4]; double tr[7]; } blob;
  memset(&blob, 0, sizeof(blob));
  blob.magic = 0x534c5453; blob.version = 2;
  blob.vals[0] = s->cutoff; blob.vals[1] = s->resonance; blob.vals[2] = s->attack; blob.vals[3] = s->release;
  blob.tr[0] = s->lastTempo; blob.tr[1] = s->lastSongPosBeats; blob.tr[2] = s->lastSongPosSeconds;
  blob.tr[3] = s->lastBarStart; blob.tr[4] = s->lastBarNumber; blob.tr[5] = s->lastTsigNum;
  blob.tr[6] = s->lastTsigDenom;
  return stream->write(stream, &blob, sizeof(blob)) == (int64_t)sizeof(blob);
}
static bool CLAP_ABI state_load(const clap_plugin_t *plugin, const clap_istream_t *stream) {
  Synth *s = plugin->plugin_data;
  uint32_t magic = 0, version = 0;
  if (stream->read(stream, &magic, 4) != 4 || stream->read(stream, &version, 4) != 4) return false;
  if (magic != 0x534c5453) return false;
  double vals[4];
  if (stream->read(stream, vals, sizeof(vals)) != (int64_t)sizeof(vals)) return false;
  set_param_value(s, PARAM_CUTOFF, vals[0]);
  set_param_value(s, PARAM_RESONANCE, vals[1]);
  set_param_value(s, PARAM_ATTACK, vals[2]);
  set_param_value(s, PARAM_RELEASE, vals[3]);
  if (version >= 2) {
    double tr[7];
    if (stream->read(stream, tr, sizeof(tr)) != (int64_t)sizeof(tr)) return false;
    s->lastTempo = tr[0]; s->lastSongPosBeats = tr[1]; s->lastSongPosSeconds = tr[2];
    s->lastBarStart = tr[3]; s->lastBarNumber = tr[4]; s->lastTsigNum = tr[5];
    s->lastTsigDenom = tr[6];
  }
  return true;
}

/* latency */
static uint32_t CLAP_ABI lat_get(const clap_plugin_t *plugin) { (void)plugin; return 0; }

/* audio ports: 1 stereo output, no input */
static uint32_t CLAP_ABI ap_count(const clap_plugin_t *plugin, bool is_input) { (void)plugin; return is_input ? 0 : 1; }
static bool CLAP_ABI ap_get(const clap_plugin_t *plugin, uint32_t idx, bool is_input, clap_audio_port_info_t *info) {
  (void)plugin; (void)is_input;
  if (idx != 0) return false;
  memset(info, 0, sizeof(*info));
  info->id = 1;
  strcpy(info->name, "Output");
  info->flags = CLAP_AUDIO_PORT_IS_MAIN;
  info->channel_count = 2;
  info->port_type = CLAP_PORT_STEREO;
  info->in_place_pair = CLAP_INVALID_ID;
  return true;
}

/* note ports: 1 input */
static uint32_t CLAP_ABI np_count(const clap_plugin_t *plugin, bool is_input) { (void)plugin; return is_input ? 1 : 0; }
static bool CLAP_ABI np_get(const clap_plugin_t *plugin, uint32_t idx, bool is_input, clap_note_port_info_t *info) {
  (void)plugin; (void)is_input;
  if (idx != 0) return false;
  memset(info, 0, sizeof(*info));
  info->id = 1;
  info->supported_dialects = CLAP_NOTE_DIALECT_CLAP | CLAP_NOTE_DIALECT_MIDI;
  info->preferred_dialect = CLAP_NOTE_DIALECT_CLAP;
  strcpy(info->name, "Notes");
  return true;
}

/* presets: 3 deterministic in-binary presets, discovered via the CLAP preset
 * discovery factory and loaded through CLAP_EXT_PRESET_LOAD. */
#define N_PRESETS 3
static const char *const preset_names[N_PRESETS] = { "Init", "Bright Lead", "Deep Bass" };
static const char *const preset_keys[N_PRESETS] = { "init", "bright-lead", "deep-bass" };

static bool CLAP_ABI preset_load_from_location(const clap_plugin_t *plugin, uint32_t kind,
                                               const char *location, const char *load_key) {
  (void)kind; (void)location;
  Synth *s = plugin->plugin_data;
  if (!load_key) return false;
  if (strcmp(load_key, "init") == 0) {
    s->cutoff = 4000; s->resonance = 0.2; s->attack = 0.01; s->release = 0.2;
  } else if (strcmp(load_key, "bright-lead") == 0) {
    s->cutoff = 8000; s->resonance = 0.5; s->attack = 0.005; s->release = 0.1;
  } else if (strcmp(load_key, "deep-bass") == 0) {
    s->cutoff = 300; s->resonance = 0.8; s->attack = 0.02; s->release = 0.5;
  } else {
    return false;
  }
  p_reset_fields(s);
  return true;
}

static const clap_preset_discovery_provider_descriptor_t preset_provider_desc = {
  .clap_version = CLAP_VERSION_INIT,
  .id = "soundloop.testsynth.presets",
  .name = "Soundloop Test Synth presets",
  .vendor = "Soundloop",
};

static bool CLAP_ABI pd_init(const clap_preset_discovery_provider_t *provider) {
  const clap_preset_discovery_indexer_t *ix =
      (const clap_preset_discovery_indexer_t *)provider->provider_data;
  if (!ix || !ix->declare_location) return false;
  clap_preset_discovery_location_t loc;
  memset(&loc, 0, sizeof(loc));
  loc.flags = CLAP_PRESET_DISCOVERY_IS_FACTORY_CONTENT;
  loc.name = "Soundloop Test Synth presets";
  loc.kind = CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN;
  loc.location = NULL; /* presets live inside the plugin binary */
  return ix->declare_location(ix, &loc);
}
static void CLAP_ABI pd_destroy(const clap_preset_discovery_provider_t *provider) {
  free((void *)provider);
}
static bool CLAP_ABI pd_get_metadata(const clap_preset_discovery_provider_t *provider, uint32_t kind,
                                     const char *location, const clap_preset_discovery_metadata_receiver_t *receiver) {
  (void)provider; (void)location;
  if (kind != CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN) return false;
  for (int i = 0; i < N_PRESETS; i++) {
    if (!receiver->begin_preset(receiver, preset_names[i], preset_keys[i])) return true;
    receiver->set_flags(receiver, CLAP_PRESET_DISCOVERY_IS_FACTORY_CONTENT);
    receiver->add_feature(receiver, "synth");
  }
  return true;
}
static const void *CLAP_ABI pd_get_extension(const clap_preset_discovery_provider_t *provider, const char *id) {
  (void)provider; (void)id;
  return NULL;
}

static const clap_preset_discovery_provider_t *CLAP_ABI pd_create(
    const clap_preset_discovery_factory_t *factory, const clap_preset_discovery_indexer_t *indexer,
    const char *provider_id) {
  (void)factory;
  if (!provider_id || strcmp(provider_id, preset_provider_desc.id) != 0) return NULL;
  clap_preset_discovery_provider_t *p = calloc(1, sizeof(*p));
  if (!p) return NULL;
  p->desc = &preset_provider_desc;
  p->provider_data = (void *)indexer;
  p->init = pd_init;
  p->destroy = pd_destroy;
  p->get_metadata = pd_get_metadata;
  p->get_extension = pd_get_extension;
  return p;
}
static uint32_t CLAP_ABI pd_count(const clap_preset_discovery_factory_t *factory) {
  (void)factory;
  return 1;
}
static const clap_preset_discovery_provider_descriptor_t *CLAP_ABI pd_get_descriptor(
    const clap_preset_discovery_factory_t *factory, uint32_t i) {
  (void)factory;
  return i == 0 ? &preset_provider_desc : NULL;
}
static const clap_preset_discovery_factory_t preset_factory = { pd_count, pd_get_descriptor, pd_create };

static const clap_plugin_params_t ext_params = { params_count, params_info, params_get, params_text, params_parse, params_flush };
static const clap_plugin_state_t ext_state = { state_save, state_load };
static const clap_plugin_latency_t ext_latency = { lat_get };
static const clap_plugin_audio_ports_t ext_audio_ports = { ap_count, ap_get };
static const clap_plugin_note_ports_t ext_note_ports = { np_count, np_get };
static const clap_plugin_preset_load_t ext_preset_load = { preset_load_from_location };

static const void *CLAP_ABI p_get_ext(const clap_plugin_t *plugin, const char *id) {
  (void)plugin;
  if (strcmp(id, CLAP_EXT_PARAMS) == 0) return &ext_params;
  if (strcmp(id, CLAP_EXT_STATE) == 0) return &ext_state;
  if (strcmp(id, CLAP_EXT_LATENCY) == 0) return &ext_latency;
  if (strcmp(id, CLAP_EXT_AUDIO_PORTS) == 0) return &ext_audio_ports;
  if (strcmp(id, CLAP_EXT_NOTE_PORTS) == 0) return &ext_note_ports;
  if (strcmp(id, CLAP_EXT_PRESET_LOAD) == 0) return &ext_preset_load;
  return NULL;
}

static const clap_plugin_factory_t factory = { factory_count, factory_desc, factory_create };

static bool CLAP_ABI entry_init(const char *path) { (void)path; return true; }
static void CLAP_ABI entry_deinit(void) {}
static const void *CLAP_ABI entry_factory(const char *id) {
  if (strcmp(id, CLAP_PLUGIN_FACTORY_ID) == 0) return &factory;
  if (strcmp(id, CLAP_PRESET_DISCOVERY_FACTORY_ID) == 0) return &preset_factory;
  return NULL;
}

CLAP_EXPORT const clap_plugin_entry_t clap_entry = {
  .clap_version = CLAP_VERSION_INIT,
  .init = entry_init,
  .deinit = entry_deinit,
  .get_factory = entry_factory,
};
