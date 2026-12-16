/* crash.c — passthrough effect with crash/hang params for isolation tests. */
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

#define PLUGIN_ID "soundloop.crash"
#define PARAM_CRASH 1u
#define PARAM_HANG 2u

typedef struct Crash {
  double crash;
  double hang;
} Crash;

static const char *const crash_features[] = { CLAP_PLUGIN_FEATURE_AUDIO_EFFECT, CLAP_PLUGIN_FEATURE_UTILITY, NULL };

static const clap_plugin_descriptor_t desc = {
  .clap_version = CLAP_VERSION_INIT,
  .id = PLUGIN_ID,
  .name = "Soundloop Crash Test",
  .vendor = "Soundloop",
  .url = "",
  .manual_url = "",
  .support_url = "",
  .version = "1.0.0",
  .description = "Passthrough that crashes or hangs when parameter set",
  .features = crash_features,
};

static void apply_event(Crash *c, const clap_event_header_t *h) {
  if (h->space_id != CLAP_CORE_EVENT_SPACE_ID) return;
  if (h->type == CLAP_EVENT_PARAM_VALUE) {
    const clap_event_param_value_t *e = (const clap_event_param_value_t *)h;
    if (e->param_id == PARAM_CRASH) c->crash = e->value;
    else if (e->param_id == PARAM_HANG) c->hang = e->value;
  }
}

static bool CLAP_ABI p_init(const clap_plugin_t *plugin) { (void)plugin; return true; }
static void CLAP_ABI p_destroy(const clap_plugin_t *plugin) { free(plugin->plugin_data); free((void *)plugin); }
static bool CLAP_ABI p_activate(const clap_plugin_t *plugin, double sr, uint32_t minf, uint32_t maxf) {
  (void)plugin; (void)sr; (void)minf; (void)maxf; return true;
}
static void CLAP_ABI p_deactivate(const clap_plugin_t *plugin) { (void)plugin; }
static bool CLAP_ABI p_start_processing(const clap_plugin_t *plugin) { (void)plugin; return true; }
static void CLAP_ABI p_stop_processing(const clap_plugin_t *plugin) { (void)plugin; }
static void CLAP_ABI p_reset(const clap_plugin_t *plugin) { (void)plugin; }

static clap_process_status CLAP_ABI p_process(const clap_plugin_t *plugin, const clap_process_t *proc) {
  Crash *c = plugin->plugin_data;
  uint32_t n = proc->frames_count;
  if (c->crash >= 0.5) {
    raise(SIGSEGV);
    return CLAP_PROCESS_ERROR;
  }
  if (c->hang >= 0.5) {
    volatile uint64_t spin = 0;
    for (;;) spin++;
  }
  uint32_t nev = proc->in_events ? proc->in_events->size(proc->in_events) : 0;
  uint32_t ei = 0;
  if (proc->audio_inputs_count > 0 && proc->audio_outputs_count > 0 &&
      proc->audio_inputs[0].data32 && proc->audio_outputs[0].data32) {
    for (uint32_t i = 0; i < n; i++) {
      while (ei < nev) {
        const clap_event_header_t *h = proc->in_events->get(proc->in_events, ei);
        if (!h || h->time > i) break;
        apply_event(c, h);
        ei++;
      }
      for (uint32_t ch = 0; ch < 2; ch++) {
        uint32_t ic = proc->audio_inputs[0].channel_count;
        uint32_t oc = proc->audio_outputs[0].channel_count;
        float v = proc->audio_inputs[0].data32[ch < ic ? ch : ic - 1][i];
        if (ch < oc) proc->audio_outputs[0].data32[ch][i] = v;
      }
    }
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
  Crash *c = calloc(1, sizeof(Crash));
  if (!c) return NULL;
  const clap_plugin_t *p = malloc(sizeof(clap_plugin_t));
  if (!p) { free(c); return NULL; }
  *(clap_plugin_t *)p = plugin_vtable;
  ((clap_plugin_t *)p)->plugin_data = c;
  return p;
}

static uint32_t CLAP_ABI params_count(const clap_plugin_t *plugin) { (void)plugin; return 2; }
static bool CLAP_ABI params_info(const clap_plugin_t *plugin, uint32_t idx, clap_param_info_t *info) {
  (void)plugin;
  if (idx > 1) return false;
  memset(info, 0, sizeof(*info));
  info->id = idx == 0 ? PARAM_CRASH : PARAM_HANG;
  info->flags = CLAP_PARAM_IS_STEPPED | CLAP_PARAM_IS_AUTOMATABLE;
  strcpy(info->name, idx == 0 ? "Crash" : "Hang");
  strcpy(info->module, "Test");
  info->min_value = 0; info->max_value = 1; info->default_value = 0;
  return true;
}
static bool CLAP_ABI params_get(const clap_plugin_t *plugin, clap_id id, double *out) {
  Crash *c = plugin->plugin_data;
  if (id == PARAM_CRASH) { *out = c->crash; return true; }
  if (id == PARAM_HANG) { *out = c->hang; return true; }
  return false;
}
static bool CLAP_ABI params_text(const clap_plugin_t *plugin, clap_id id, double v, char *buf, uint32_t cap) {
  (void)plugin; (void)id;
  if (!buf || cap == 0) return false;
  snprintf(buf, cap, "%s", v >= 0.5 ? "on" : "off");
  return true;
}
static bool CLAP_ABI params_parse(const clap_plugin_t *plugin, clap_id id, const char *text, double *out) {
  (void)plugin; (void)id;
  *out = strcmp(text, "on") == 0 ? 1 : 0;
  return true;
}
static void CLAP_ABI params_flush(const clap_plugin_t *plugin, const clap_input_events_t *in, const clap_output_events_t *out) {
  (void)out;
  Crash *c = plugin->plugin_data;
  uint32_t n = in ? in->size(in) : 0;
  for (uint32_t i = 0; i < n; i++) {
    const clap_event_header_t *h = in->get(in, i);
    if (h) apply_event(c, h);
  }
}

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
static const clap_plugin_audio_ports_t ext_audio_ports = { ap_count, ap_get };

static const void *CLAP_ABI p_get_ext(const clap_plugin_t *plugin, const char *id) {
  (void)plugin;
  if (strcmp(id, CLAP_EXT_PARAMS) == 0) return &ext_params;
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
