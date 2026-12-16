/* testgain.c — stereo gain effect with a 64-sample delay (reports latency 64). */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

#define PLUGIN_ID "soundloop.testgain"
#define DELAY 64
#define PARAM_GAIN 1u
#define PARAM_PAD 2u
#define MAX_PAD 1048576u

typedef struct Gain {
  double gain_db;
  uint32_t pad;
  float bufL[DELAY];
  float bufR[DELAY];
  uint32_t pos;
} Gain;

static const char *const gain_features[] = { CLAP_PLUGIN_FEATURE_AUDIO_EFFECT, CLAP_PLUGIN_FEATURE_UTILITY, NULL };

static const clap_plugin_descriptor_t desc = {
  .clap_version = CLAP_VERSION_INIT,
  .id = PLUGIN_ID,
  .name = "Soundloop Test Gain",
  .vendor = "Soundloop",
  .url = "",
  .manual_url = "",
  .support_url = "",
  .version = "1.0.0",
  .description = "Gain in dB with 64 samples latency",
  .features = gain_features,
};

static double clampd(double v, double lo, double hi) { return v < lo ? lo : v > hi ? hi : v; }

static void apply_event(Gain *g, const clap_event_header_t *h) {
  if (h->space_id != CLAP_CORE_EVENT_SPACE_ID) return;
  if (h->type == CLAP_EVENT_PARAM_VALUE) {
    const clap_event_param_value_t *e = (const clap_event_param_value_t *)h;
    if (e->param_id == PARAM_GAIN) g->gain_db = clampd(e->value, -60, 24);
    else if (e->param_id == PARAM_PAD) g->pad = (uint32_t)clampd(e->value, 0, (double)MAX_PAD);
  }
}

static bool CLAP_ABI p_init(const clap_plugin_t *plugin) { (void)plugin; return true; }
static void CLAP_ABI p_destroy(const clap_plugin_t *plugin) { free(plugin->plugin_data); free((void *)plugin); }
static bool CLAP_ABI p_activate(const clap_plugin_t *plugin, double sr, uint32_t minf, uint32_t maxf) {
  (void)sr; (void)minf; (void)maxf;
  Gain *g = plugin->plugin_data;
  memset(g->bufL, 0, sizeof(g->bufL));
  memset(g->bufR, 0, sizeof(g->bufR));
  g->pos = 0;
  return true;
}
static void CLAP_ABI p_deactivate(const clap_plugin_t *plugin) { (void)plugin; }
static bool CLAP_ABI p_start_processing(const clap_plugin_t *plugin) { (void)plugin; return true; }
static void CLAP_ABI p_stop_processing(const clap_plugin_t *plugin) { (void)plugin; }
static void CLAP_ABI p_reset(const clap_plugin_t *plugin) {
  Gain *g = plugin->plugin_data;
  memset(g->bufL, 0, sizeof(g->bufL));
  memset(g->bufR, 0, sizeof(g->bufR));
  g->pos = 0;
}

static clap_process_status CLAP_ABI p_process(const clap_plugin_t *plugin, const clap_process_t *proc) {
  Gain *g = plugin->plugin_data;
  uint32_t n = proc->frames_count;
  if (proc->audio_inputs_count < 1 || proc->audio_outputs_count < 1 ||
      !proc->audio_inputs[0].data32 || !proc->audio_outputs[0].data32)
    return CLAP_PROCESS_ERROR;
  const float *inL = proc->audio_inputs[0].data32[0];
  const float *inR = proc->audio_inputs[0].channel_count > 1 ? proc->audio_inputs[0].data32[1] : inL;
  float *outL = proc->audio_outputs[0].data32[0];
  float *outR = proc->audio_outputs[0].channel_count > 1 ? proc->audio_outputs[0].data32[1] : outL;
  uint32_t nev = proc->in_events ? proc->in_events->size(proc->in_events) : 0;
  uint32_t ei = 0;
  for (uint32_t i = 0; i < n; i++) {
    while (ei < nev) {
      const clap_event_header_t *h = proc->in_events->get(proc->in_events, ei);
      if (!h || h->time > i) break;
      apply_event(g, h);
      ei++;
    }
    double gain = pow(10.0, g->gain_db / 20.0);
    uint32_t p = g->pos;
    float dl = g->bufL[p], dr = g->bufR[p];
    g->bufL[p] = inL[i];
    g->bufR[p] = inR[i];
    g->pos = (p + 1) % DELAY;
    outL[i] = (float)(dl * gain);
    outR[i] = (float)(dr * gain);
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

static uint32_t CLAP_ABI factory_count(const clap_plugin_factory_t *f) { (void)f; return 1; }
static const clap_plugin_descriptor_t *CLAP_ABI factory_desc(const clap_plugin_factory_t *f, uint32_t i) {
  (void)f;
  return i == 0 ? &desc : NULL;
}
static const clap_plugin_t *CLAP_ABI factory_create(const clap_plugin_factory_t *f, const clap_host_t *host,
                                                     const char *plugin_id) {
  (void)f; (void)host;
  if (!plugin_id || strcmp(plugin_id, PLUGIN_ID) != 0) return NULL;
  Gain *g = calloc(1, sizeof(Gain));
  if (!g) return NULL;
  g->gain_db = 0;
  g->pad = 0;
  const clap_plugin_t *p = malloc(sizeof(clap_plugin_t));
  if (!p) { free(g); return NULL; }
  *(clap_plugin_t *)p = plugin_vtable;
  ((clap_plugin_t *)p)->plugin_data = g;
  return p;
}

static uint32_t CLAP_ABI params_count(const clap_plugin_t *plugin) { (void)plugin; return 2; }
static bool CLAP_ABI params_info(const clap_plugin_t *plugin, uint32_t idx, clap_param_info_t *info) {
  (void)plugin;
  if (idx > 1) return false;
  memset(info, 0, sizeof(*info));
  if (idx == 0) {
    info->id = PARAM_GAIN;
    info->flags = CLAP_PARAM_IS_AUTOMATABLE;
    strcpy(info->name, "Gain");
    strcpy(info->module, "Output");
    info->min_value = -60; info->max_value = 24; info->default_value = 0;
  } else {
    info->id = PARAM_PAD;
    info->flags = CLAP_PARAM_IS_AUTOMATABLE | CLAP_PARAM_IS_STEPPED;
    strcpy(info->name, "State Padding");
    strcpy(info->module, "State");
    info->min_value = 0; info->max_value = (double)MAX_PAD; info->default_value = 0;
  }
  return true;
}
static bool CLAP_ABI params_get(const clap_plugin_t *plugin, clap_id id, double *out) {
  Gain *g = plugin->plugin_data;
  if (id == PARAM_GAIN) { *out = g->gain_db; return true; }
  if (id == PARAM_PAD) { *out = (double)g->pad; return true; }
  return false;
}
static bool CLAP_ABI params_text(const clap_plugin_t *plugin, clap_id id, double v, char *buf, uint32_t cap) {
  (void)plugin; (void)id;
  if (!buf || cap == 0) return false;
  snprintf(buf, cap, "%.1f dB", v);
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
  Gain *g = plugin->plugin_data;
  uint32_t n = in ? in->size(in) : 0;
  for (uint32_t i = 0; i < n; i++) {
    const clap_event_header_t *h = in->get(in, i);
    if (h) apply_event(g, h);
  }
}

static bool CLAP_ABI state_save(const clap_plugin_t *plugin, const clap_ostream_t *stream) {
  Gain *g = plugin->plugin_data;
  struct { uint32_t magic; uint32_t version; double gain_db; uint32_t pad_len; } blob;
  memset(&blob, 0, sizeof(blob));
  blob.magic = 0x534c474e;
  blob.version = 1;
  blob.gain_db = g->gain_db;
  blob.pad_len = g->pad;
  if (stream->write(stream, &blob, sizeof(blob)) != (int64_t)sizeof(blob)) return false;
  uint32_t left = g->pad;
  uint8_t chunk[4096];
  uint32_t pos = 0;
  while (left > 0) {
    uint32_t n = left > sizeof(chunk) ? (uint32_t)sizeof(chunk) : left;
    for (uint32_t i = 0; i < n; i++) chunk[i] = (uint8_t)((pos + i) & 0xFF);
    if (stream->write(stream, chunk, n) != (int64_t)n) return false;
    left -= n; pos += n;
  }
  return true;
}
static bool CLAP_ABI state_load(const clap_plugin_t *plugin, const clap_istream_t *stream) {
  Gain *g = plugin->plugin_data;
  struct { uint32_t magic; uint32_t version; double gain_db; uint32_t pad_len; } blob;
  if (stream->read(stream, &blob, sizeof(blob)) != (int64_t)sizeof(blob)) return false;
  if (blob.magic != 0x534c474e || blob.version != 1 || blob.pad_len > MAX_PAD) return false;
  uint8_t chunk[4096];
  uint32_t left = blob.pad_len;
  while (left > 0) {
    uint32_t n = left > sizeof(chunk) ? (uint32_t)sizeof(chunk) : left;
    if (stream->read(stream, chunk, n) != (int64_t)n) return false;
    left -= n;
  }
  g->gain_db = clampd(blob.gain_db, -60, 24);
  g->pad = blob.pad_len;
  return true;
}

static uint32_t CLAP_ABI lat_get(const clap_plugin_t *plugin) { (void)plugin; return DELAY; }

static uint32_t CLAP_ABI ap_count(const clap_plugin_t *plugin, bool is_input) { (void)plugin; (void)is_input; return 1; }
static bool CLAP_ABI ap_get(const clap_plugin_t *plugin, uint32_t idx, bool is_input, clap_audio_port_info_t *info) {
  (void)plugin;
  if (idx != 0) return false;
  memset(info, 0, sizeof(*info));
  info->id = is_input ? 1 : 2;
  strcpy(info->name, is_input ? "Input" : "Output");
  info->flags = CLAP_AUDIO_PORT_IS_MAIN;
  info->channel_count = 2;
  info->port_type = CLAP_PORT_STEREO;
  info->in_place_pair = CLAP_INVALID_ID;
  return true;
}

static const clap_plugin_params_t ext_params = { params_count, params_info, params_get, params_text, params_parse, params_flush };
static const clap_plugin_state_t ext_state = { state_save, state_load };
static const clap_plugin_latency_t ext_latency = { lat_get };
static const clap_plugin_audio_ports_t ext_audio_ports = { ap_count, ap_get };

static const void *CLAP_ABI p_get_ext(const clap_plugin_t *plugin, const char *id) {
  (void)plugin;
  if (strcmp(id, CLAP_EXT_PARAMS) == 0) return &ext_params;
  if (strcmp(id, CLAP_EXT_STATE) == 0) return &ext_state;
  if (strcmp(id, CLAP_EXT_LATENCY) == 0) return &ext_latency;
  if (strcmp(id, CLAP_EXT_AUDIO_PORTS) == 0) return &ext_audio_ports;
  return NULL;
}

static const clap_plugin_factory_t factory = { factory_count, factory_desc, factory_create };
static bool CLAP_ABI entry_init(const char *path) { (void)path; return true; }
static void CLAP_ABI entry_deinit(void) {}
static const void *CLAP_ABI entry_factory(const char *id) {
  if (strcmp(id, CLAP_PLUGIN_FACTORY_ID) == 0) return &factory;
  return NULL;
}

CLAP_EXPORT const clap_plugin_entry_t clap_entry = {
  .clap_version = CLAP_VERSION_INIT,
  .init = entry_init,
  .deinit = entry_deinit,
  .get_factory = entry_factory,
};
