/* manyparams.c — passthrough CLAP effect with 70 parameters (tests unpaged metadata).
 * Param 3 (writable, not automatable, default 0) is a check-mode switch: at >= 0.5 the plugin
 * stops being passthrough and renders the automation it receives, so tests can
 * observe event offsets, values and notes in the audio itself. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

#define PLUGIN_ID "soundloop.manyparams"
#define PARAM_COUNT 70u
#define CHECK_PARAM_IDX 2u   /* param id 3: check-mode switch */
#define GAIN_PARAM_ID 1u      /* check-mode gain driver (0..100 native) */
#define NOTE_LEVEL 0.01       /* output added per active note in check mode */

typedef struct Many {
  double values[PARAM_COUNT];
  double active[128];         /* per-key active-note count, check mode */
  double note_sum;            /* sum of active[] */
} Many;

static const char *const many_features[] = { CLAP_PLUGIN_FEATURE_AUDIO_EFFECT, CLAP_PLUGIN_FEATURE_UTILITY, NULL };

static const clap_plugin_descriptor_t desc = {
  .clap_version = CLAP_VERSION_INIT,
  .id = PLUGIN_ID,
  .name = "Soundloop Many Params",
  .vendor = "Soundloop",
  .url = "",
  .manual_url = "",
  .support_url = "",
  .version = "1.0.0",
  .description = "Passthrough effect with 70 parameters",
  .features = many_features,
};

/* Param 3 defaults to 0 (check mode off) so untouched callers stay passthrough. */
static double default_of(uint32_t idx) { return idx == CHECK_PARAM_IDX ? 0 : (double)idx; }
static void reset_values(Many *m) {
  for (uint32_t i = 0; i < PARAM_COUNT; i++) m->values[i] = default_of(i);
  memset(m->active, 0, sizeof(m->active));
  m->note_sum = 0;
}

static bool CLAP_ABI p_init(const clap_plugin_t *plugin) { (void)plugin; return true; }
static void CLAP_ABI p_destroy(const clap_plugin_t *plugin) { free(plugin->plugin_data); free((void *)plugin); }
static bool CLAP_ABI p_activate(const clap_plugin_t *plugin, double sr, uint32_t minf, uint32_t maxf) {
  (void)sr; (void)minf; (void)maxf;
  reset_values(plugin->plugin_data);
  return true;
}
static void CLAP_ABI p_deactivate(const clap_plugin_t *plugin) { (void)plugin; }
static bool CLAP_ABI p_start_processing(const clap_plugin_t *plugin) { (void)plugin; return true; }
static void CLAP_ABI p_stop_processing(const clap_plugin_t *plugin) { (void)plugin; }
static void CLAP_ABI p_reset(const clap_plugin_t *plugin) { reset_values(plugin->plugin_data); }

/* Check mode: render what the input timeline carries.
 * - Param 1 gain: out = in * (value / 100), value taken from the PARAM_VALUE
 *   event at or before each sample (before the first event, the flushed value).
 * - Notes: each NOTE_ON adds NOTE_LEVEL from its offset until the matching
 *   NOTE_OFF (per-key levels persist across blocks).
 * Events arrive sorted by (time, type), so one walk serves all samples. */
static clap_process_status CLAP_ABI process_checked(Many *m, const clap_process_t *proc) {
  uint32_t n = proc->frames_count;
  const clap_input_events_t *in = proc->in_events;
  uint32_t nev = in ? in->size(in) : 0;
  uint32_t ev = 0;
  uint32_t in_ch = proc->audio_inputs[0].channel_count;
  uint32_t out_ch = proc->audio_outputs[0].channel_count;
  double gain = m->values[GAIN_PARAM_ID - 1u];
  for (uint32_t t = 0; t < n; t++) {
    while (ev < nev) {
      const clap_event_header_t *h = in->get(in, ev);
      if (!h || h->time > t) break;
      if (h->space_id == CLAP_CORE_EVENT_SPACE_ID) {
        if (h->type == CLAP_EVENT_PARAM_VALUE) {
          const clap_event_param_value_t *pe = (const clap_event_param_value_t *)h;
          if (pe->param_id == GAIN_PARAM_ID) gain = pe->value;
        } else if (h->type == CLAP_EVENT_NOTE_ON || h->type == CLAP_EVENT_NOTE_OFF) {
          const clap_event_note_t *ne = (const clap_event_note_t *)h;
          if (ne->key >= 0 && ne->key < 128) {
            int delta = (h->type == CLAP_EVENT_NOTE_ON) ? 1 : -1;
            m->active[ne->key] += delta;
            m->note_sum += delta;
          }
        }
      }
      ev++;
    }
    for (uint32_t c = 0; c < out_ch; c++) {
      const float *src = proc->audio_inputs[0].data32[c < in_ch ? c : 0];
      proc->audio_outputs[0].data32[c][t] =
        (float)(src[t] * (gain / 100.0) + NOTE_LEVEL * m->note_sum);
    }
  }
  return CLAP_PROCESS_CONTINUE;
}

static clap_process_status CLAP_ABI p_process(const clap_plugin_t *plugin, const clap_process_t *proc) {
  Many *m = (Many *)plugin->plugin_data;
  uint32_t n = proc->frames_count;
  if (proc->audio_inputs_count < 1 || proc->audio_outputs_count < 1 ||
      !proc->audio_inputs[0].data32 || !proc->audio_outputs[0].data32)
    return CLAP_PROCESS_ERROR;
  if (m->values[CHECK_PARAM_IDX] >= 0.5) return process_checked(m, proc);
  for (uint32_t c = 0; c < proc->audio_outputs[0].channel_count; c++) {
    const float *in = proc->audio_inputs[0].data32[c < proc->audio_inputs[0].channel_count ? c : 0];
    float *out = proc->audio_outputs[0].data32[c];
    memcpy(out, in, (size_t)n * sizeof(float));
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
  Many *m = calloc(1, sizeof(Many));
  if (!m) return NULL;
  reset_values(m);
  const clap_plugin_t *p = malloc(sizeof(clap_plugin_t));
  if (!p) { free(m); return NULL; }
  *(clap_plugin_t *)p = plugin_vtable;
  ((clap_plugin_t *)p)->plugin_data = m;
  return p;
}

static uint32_t CLAP_ABI params_count(const clap_plugin_t *plugin) { (void)plugin; return PARAM_COUNT; }
static bool CLAP_ABI params_info(const clap_plugin_t *plugin, uint32_t idx, clap_param_info_t *info) {
  (void)plugin;
  if (idx >= PARAM_COUNT) return false;
  memset(info, 0, sizeof(*info));
  info->id = idx + 1u;
  info->flags = 0;
  if (idx != CHECK_PARAM_IDX) info->flags |= CLAP_PARAM_IS_AUTOMATABLE;
  if (idx % 10u == 9u) info->flags |= CLAP_PARAM_IS_STEPPED;
  if (idx == PARAM_COUNT - 1) info->flags |= CLAP_PARAM_IS_READONLY;
  snprintf(info->name, sizeof(info->name), "Param %u", idx + 1u);
  snprintf(info->module, sizeof(info->module), "%s", idx < 35u ? "Bank A" : "Bank B");
  if (idx == CHECK_PARAM_IDX) {
    info->min_value = 0;
    info->max_value = 1;
  } else {
    info->min_value = 0;
    info->max_value = 100;
  }
  info->default_value = default_of(idx);
  return true;
}
static bool CLAP_ABI params_get(const clap_plugin_t *plugin, clap_id id, double *out) {
  Many *m = plugin->plugin_data;
  if (id < 1 || id > PARAM_COUNT) return false;
  *out = m->values[id - 1u];
  return true;
}
static bool CLAP_ABI params_text(const clap_plugin_t *plugin, clap_id id, double v, char *buf, uint32_t cap) {
  (void)plugin; (void)id;
  if (!buf || cap == 0) return false;
  snprintf(buf, cap, "%.0f", v);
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
  Many *m = plugin->plugin_data;
  uint32_t n = in ? in->size(in) : 0;
  for (uint32_t i = 0; i < n; i++) {
    const clap_event_header_t *h = in->get(in, i);
    if (!h || h->space_id != CLAP_CORE_EVENT_SPACE_ID || h->type != CLAP_EVENT_PARAM_VALUE) continue;
    const clap_event_param_value_t *e = (const clap_event_param_value_t *)h;
    if (e->param_id >= 1 && e->param_id <= PARAM_COUNT) m->values[e->param_id - 1u] = e->value;
  }
}

static uint32_t CLAP_ABI lat_get(const clap_plugin_t *plugin) { (void)plugin; return 0; }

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
static const clap_plugin_latency_t ext_latency = { lat_get };
static const clap_plugin_audio_ports_t ext_audio_ports = { ap_count, ap_get };

static const void *CLAP_ABI p_get_ext(const clap_plugin_t *plugin, const char *id) {
  (void)plugin;
  if (strcmp(id, CLAP_EXT_PARAMS) == 0) return &ext_params;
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
