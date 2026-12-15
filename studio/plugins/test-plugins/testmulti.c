/* testmulti.c — deterministic multi-bus CLAP test instrument.
 * Audio ports: 2 stereo inputs (main + sidechain) and 3 stereo outputs.
 *   out 0 "Kick"  : 110 Hz sine (amp 0.30) + main input, ducked per sample by the sidechain: gain = clamp(1 - duck*|scL|, 0, 1)
 *   out 1 "Snare" : 440 Hz sine (amp 0.20), right channel = left * 0.5
 *   out 2 "Hat"   : 1760 Hz sine (amp 0.10), right channel = left * 0.5
 * Any held note gates all three tones (pitch independent, phase restarts at note-on from silence).
 * Params: 1 Duck (0..8, default 4), 2 StateKiB (0..70000, stepped, not automatable).
 * State = 28-byte header + StateKiB KiB of an xorshift32 byte stream, so tests can build
 * multi-MiB states and verify them bit for bit on load. */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

#define PLUGIN_ID "soundloop.testmulti"
#define PARAM_DUCK 1u
#define PARAM_STATE_KIB 2u
#define STATE_MAGIC 0x544d4c53u
#define SEED 0x9e3779b9u

typedef struct Multi {
  double duck, stateKiB, sr;
  int held;
  double phase[3];
} Multi;

static const char *const features[] = { CLAP_PLUGIN_FEATURE_INSTRUMENT, CLAP_PLUGIN_FEATURE_SYNTHESIZER, NULL };
static const clap_plugin_descriptor_t desc = {
  .clap_version = CLAP_VERSION_INIT, .id = PLUGIN_ID, .name = "Soundloop Test Multi",
  .vendor = "Soundloop", .url = "", .manual_url = "", .support_url = "", .version = "1.0.0",
  .description = "Deterministic 2-in (main+sidechain) / 3-out test instrument with configurable large state",
  .features = features,
};

static double clampd(double v, double lo, double hi) { return v < lo ? lo : v > hi ? hi : v; }
static void set_param(Multi *m, clap_id id, double v) {
  if (id == PARAM_DUCK) m->duck = clampd(v, 0, 8);
  else if (id == PARAM_STATE_KIB) m->stateKiB = floor(clampd(v, 0, 70000));
}

static bool CLAP_ABI p_init(const clap_plugin_t *p) { (void)p; return true; }
static void CLAP_ABI p_destroy(const clap_plugin_t *p) { free(p->plugin_data); free((void *)p); }
static bool CLAP_ABI p_activate(const clap_plugin_t *p, double sr, uint32_t a, uint32_t b) {
  (void)a; (void)b;
  Multi *m = p->plugin_data;
  m->sr = sr > 0 ? sr : 48000;
  return true;
}
static void CLAP_ABI p_deactivate(const clap_plugin_t *p) { (void)p; }
static bool CLAP_ABI p_start(const clap_plugin_t *p) { (void)p; return true; }
static void CLAP_ABI p_stop(const clap_plugin_t *p) { (void)p; }
static void CLAP_ABI p_reset(const clap_plugin_t *p) {
  Multi *m = p->plugin_data;
  m->held = 0;
  m->phase[0] = m->phase[1] = m->phase[2] = 0;
}

static void apply_event(Multi *m, const clap_event_header_t *h) {
  if (h->space_id != CLAP_CORE_EVENT_SPACE_ID) return;
  if (h->type == CLAP_EVENT_NOTE_ON) {
    if (m->held == 0) m->phase[0] = m->phase[1] = m->phase[2] = 0;
    m->held++;
  } else if (h->type == CLAP_EVENT_NOTE_OFF || h->type == CLAP_EVENT_NOTE_CHOKE) {
    if (m->held > 0) m->held--;
  } else if (h->type == CLAP_EVENT_PARAM_VALUE) {
    const clap_event_param_value_t *e = (const clap_event_param_value_t *)h;
    set_param(m, e->param_id, e->value);
  }
}

static clap_process_status CLAP_ABI p_process(const clap_plugin_t *p, const clap_process_t *proc) {
  static const double freq[3] = { 110.0, 440.0, 1760.0 };
  static const double amp[3] = { 0.30, 0.20, 0.10 };
  Multi *m = p->plugin_data;
  const double TAU = 6.28318530717958647692;
  uint32_t n = proc->frames_count, nev = proc->in_events ? proc->in_events->size(proc->in_events) : 0, ei = 0;
  const float *inL = proc->audio_inputs_count > 0 ? proc->audio_inputs[0].data32[0] : NULL;
  const float *inR = proc->audio_inputs_count > 0 && proc->audio_inputs[0].channel_count > 1 ? proc->audio_inputs[0].data32[1] : inL;
  const float *scL = proc->audio_inputs_count > 1 ? proc->audio_inputs[1].data32[0] : NULL;
  uint32_t nb = proc->audio_outputs_count < 3 ? proc->audio_outputs_count : 3;
  for (uint32_t i = 0; i < n; i++) {
    while (ei < nev) {
      const clap_event_header_t *h = proc->in_events->get(proc->in_events, ei);
      if (!h || h->time > i) break;
      apply_event(m, h);
      ei++;
    }
    double gate = m->held > 0 ? 1.0 : 0.0;
    double duckGain = scL ? clampd(1.0 - m->duck * fabs((double)scL[i]), 0.0, 1.0) : 1.0;
    for (uint32_t b = 0; b < nb; b++) {
      float *oL = proc->audio_outputs[b].data32[0];
      float *oR = proc->audio_outputs[b].channel_count > 1 ? proc->audio_outputs[b].data32[1] : NULL;
      double t = gate * amp[b] * sin(m->phase[b]);
      double l = t, r = t;
      if (b == 0) {
        l = (t + (inL ? inL[i] : 0.0)) * duckGain;
        r = (t + (inR ? inR[i] : 0.0)) * duckGain;
      } else {
        r = t * 0.5;
      }
      oL[i] = (float)l;
      if (oR) oR[i] = (float)r;
    }
    for (int b = 0; b < 3; b++) {
      m->phase[b] += TAU * freq[b] / m->sr;
      if (m->phase[b] > TAU) m->phase[b] -= TAU;
    }
  }
  return CLAP_PROCESS_CONTINUE;
}

static const void *CLAP_ABI p_get_ext(const clap_plugin_t *p, const char *id);
static const clap_plugin_t plugin_vtable = {
  .desc = &desc, .plugin_data = NULL, .init = p_init, .destroy = p_destroy, .activate = p_activate,
  .deactivate = p_deactivate, .start_processing = p_start, .stop_processing = p_stop, .reset = p_reset,
  .process = p_process, .get_extension = p_get_ext, .on_main_thread = NULL,
};

static const clap_plugin_t *CLAP_ABI factory_create(const clap_plugin_factory_t *f, const clap_host_t *host, const char *id) {
  (void)f; (void)host;
  if (!id || strcmp(id, PLUGIN_ID) != 0) return NULL;
  Multi *m = calloc(1, sizeof(Multi));
  clap_plugin_t *p = malloc(sizeof(clap_plugin_t));
  if (!m || !p) { free(m); free(p); return NULL; }
  m->duck = 4; m->sr = 48000;
  *p = plugin_vtable;
  p->plugin_data = m;
  return p;
}
static uint32_t CLAP_ABI factory_count(const clap_plugin_factory_t *f) { (void)f; return 1; }
static const clap_plugin_descriptor_t *CLAP_ABI factory_desc(const clap_plugin_factory_t *f, uint32_t i) { (void)f; return i == 0 ? &desc : NULL; }

/* params */
static uint32_t CLAP_ABI params_count(const clap_plugin_t *p) { (void)p; return 2; }
static bool CLAP_ABI params_info(const clap_plugin_t *p, uint32_t idx, clap_param_info_t *info) {
  (void)p;
  memset(info, 0, sizeof(*info));
  if (idx == 0) {
    info->id = PARAM_DUCK; info->flags = CLAP_PARAM_IS_AUTOMATABLE; strcpy(info->name, "Duck"); strcpy(info->module, "Sidechain");
    info->min_value = 0; info->max_value = 8; info->default_value = 4; return true;
  }
  if (idx == 1) {
    info->id = PARAM_STATE_KIB; info->flags = CLAP_PARAM_IS_STEPPED; strcpy(info->name, "StateKiB"); strcpy(info->module, "State");
    info->min_value = 0; info->max_value = 70000; info->default_value = 0; return true;
  }
  return false;
}
static bool CLAP_ABI params_get(const clap_plugin_t *p, clap_id id, double *out) {
  Multi *m = p->plugin_data;
  if (id == PARAM_DUCK) { *out = m->duck; return true; }
  if (id == PARAM_STATE_KIB) { *out = m->stateKiB; return true; }
  return false;
}
static bool CLAP_ABI params_text(const clap_plugin_t *p, clap_id id, double v, char *buf, uint32_t cap) {
  (void)p; (void)id;
  if (!buf || !cap) return false;
  snprintf(buf, cap, "%.2f", v);
  return true;
}
static bool CLAP_ABI params_parse(const clap_plugin_t *p, clap_id id, const char *text, double *out) {
  (void)p; (void)id;
  char *end = NULL;
  double v = strtod(text, &end);
  if (end == text) return false;
  *out = v;
  return true;
}
static void CLAP_ABI params_flush(const clap_plugin_t *p, const clap_input_events_t *in, const clap_output_events_t *out) {
  (void)out;
  Multi *m = p->plugin_data;
  uint32_t n = in ? in->size(in) : 0;
  for (uint32_t i = 0; i < n; i++) { const clap_event_header_t *h = in->get(in, i); if (h) apply_event(m, h); }
}

/* state */
static uint32_t xs(uint32_t x) { x ^= x << 13; x ^= x >> 17; x ^= x << 5; return x; }
#pragma pack(push, 1)
typedef struct StateHead { uint32_t magic, version; double duck, kib; uint32_t blobLen; } StateHead;
#pragma pack(pop)
static bool CLAP_ABI state_save(const clap_plugin_t *p, const clap_ostream_t *s) {
  Multi *m = p->plugin_data;
  StateHead h = { STATE_MAGIC, 1, m->duck, m->stateKiB, (uint32_t)(m->stateKiB * 1024.0) };
  if (s->write(s, &h, sizeof(h)) != (int64_t)sizeof(h)) return false;
  uint8_t buf[65536];
  uint32_t x = SEED, left = h.blobLen;
  while (left) {
    uint32_t c = left < sizeof(buf) ? left : (uint32_t)sizeof(buf);
    for (uint32_t i = 0; i < c; i++) { x = xs(x); buf[i] = (uint8_t)(x & 0xff); }
    if (s->write(s, buf, c) != (int64_t)c) return false;
    left -= c;
  }
  return true;
}
static bool CLAP_ABI state_load(const clap_plugin_t *p, const clap_istream_t *s) {
  Multi *m = p->plugin_data;
  StateHead h;
  if (s->read(s, &h, sizeof(h)) != (int64_t)sizeof(h) || h.magic != STATE_MAGIC || h.version != 1) return false;
  uint8_t buf[65536];
  uint32_t x = SEED, left = h.blobLen;
  while (left) {
    uint32_t c = left < sizeof(buf) ? left : (uint32_t)sizeof(buf);
    if (s->read(s, buf, c) != (int64_t)c) return false;
    for (uint32_t i = 0; i < c; i++) { x = xs(x); if (buf[i] != (uint8_t)(x & 0xff)) return false; }
    left -= c;
  }
  set_param(m, PARAM_DUCK, h.duck);
  set_param(m, PARAM_STATE_KIB, h.kib);
  return true;
}

static uint32_t CLAP_ABI lat_get(const clap_plugin_t *p) { (void)p; return 0; }

/* audio ports: in 0 main stereo, in 1 sidechain stereo; out 0..2 stereo */
static uint32_t CLAP_ABI ap_count(const clap_plugin_t *p, bool is_input) { (void)p; return is_input ? 2 : 3; }
static bool CLAP_ABI ap_get(const clap_plugin_t *p, uint32_t idx, bool is_input, clap_audio_port_info_t *info) {
  static const char *const outs[3] = { "Kick", "Snare", "Hat" };
  (void)p;
  if (idx >= (is_input ? 2u : 3u)) return false;
  memset(info, 0, sizeof(*info));
  info->id = (is_input ? 10u : 20u) + idx;
  snprintf(info->name, sizeof(info->name), "%s", is_input ? (idx == 0 ? "Main" : "Sidechain") : outs[idx]);
  info->flags = idx == 0 ? CLAP_AUDIO_PORT_IS_MAIN : 0;
  info->channel_count = 2;
  info->port_type = CLAP_PORT_STEREO;
  info->in_place_pair = CLAP_INVALID_ID;
  return true;
}
static uint32_t CLAP_ABI np_count(const clap_plugin_t *p, bool is_input) { (void)p; return is_input ? 1 : 0; }
static bool CLAP_ABI np_get(const clap_plugin_t *p, uint32_t idx, bool is_input, clap_note_port_info_t *info) {
  (void)p; (void)is_input;
  if (idx != 0) return false;
  memset(info, 0, sizeof(*info));
  info->id = 1;
  info->supported_dialects = CLAP_NOTE_DIALECT_CLAP;
  info->preferred_dialect = CLAP_NOTE_DIALECT_CLAP;
  strcpy(info->name, "Notes");
  return true;
}

static const clap_plugin_params_t ext_params = { params_count, params_info, params_get, params_text, params_parse, params_flush };
static const clap_plugin_state_t ext_state = { state_save, state_load };
static const clap_plugin_latency_t ext_latency = { lat_get };
static const clap_plugin_audio_ports_t ext_audio_ports = { ap_count, ap_get };
static const clap_plugin_note_ports_t ext_note_ports = { np_count, np_get };
static const void *CLAP_ABI p_get_ext(const clap_plugin_t *p, const char *id) {
  (void)p;
  if (strcmp(id, CLAP_EXT_PARAMS) == 0) return &ext_params;
  if (strcmp(id, CLAP_EXT_STATE) == 0) return &ext_state;
  if (strcmp(id, CLAP_EXT_LATENCY) == 0) return &ext_latency;
  if (strcmp(id, CLAP_EXT_AUDIO_PORTS) == 0) return &ext_audio_ports;
  if (strcmp(id, CLAP_EXT_NOTE_PORTS) == 0) return &ext_note_ports;
  return NULL;
}

static const clap_plugin_factory_t factory = { factory_count, factory_desc, factory_create };
static bool CLAP_ABI entry_init(const char *path) { (void)path; return true; }
static void CLAP_ABI entry_deinit(void) {}
static const void *CLAP_ABI entry_factory(const char *id) { return strcmp(id, CLAP_PLUGIN_FACTORY_ID) == 0 ? &factory : NULL; }

CLAP_EXPORT const clap_plugin_entry_t clap_entry = {
  .clap_version = CLAP_VERSION_INIT, .init = entry_init, .deinit = entry_deinit, .get_factory = entry_factory,
};
