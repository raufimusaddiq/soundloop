/* badlayout.c — plugins with unsupported audio port layouts (3 inputs / 6 ch; 2 stereo inputs = main + sidechain are supported). */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

static const char *const badlayout_features[] = { CLAP_PLUGIN_FEATURE_AUDIO_EFFECT, NULL };

static const clap_plugin_descriptor_t desc_extra = {
  .clap_version = CLAP_VERSION_INIT,
  .id = "soundloop.badlayout.extra",
  .name = "Bad Layout Extra Port",
  .vendor = "Soundloop",
  .url = "", .manual_url = "", .support_url = "",
  .version = "1.0.0",
  .description = "Effect with three audio input ports",
  .features = badlayout_features,
};

static const clap_plugin_descriptor_t desc_channels = {
  .clap_version = CLAP_VERSION_INIT,
  .id = "soundloop.badlayout.channels",
  .name = "Bad Layout Six Channels",
  .vendor = "Soundloop",
  .url = "", .manual_url = "", .support_url = "",
  .version = "1.0.0",
  .description = "Effect with a 6-channel output port",
  .features = badlayout_features,
};

typedef struct Def { const clap_plugin_descriptor_t *desc; uint32_t inputs; uint32_t out_channels; } Def;
static const Def defs[] = {
  { &desc_extra, 3, 2 },
  { &desc_channels, 1, 6 },
};

static bool CLAP_ABI p_init(const clap_plugin_t *p) { (void)p; return true; }
static void CLAP_ABI p_destroy(const clap_plugin_t *p) { free((void *)p); }
static bool CLAP_ABI p_activate(const clap_plugin_t *p, double sr, uint32_t a, uint32_t b) { (void)p; (void)sr; (void)a; (void)b; return true; }
static void CLAP_ABI p_deactivate(const clap_plugin_t *p) { (void)p; }
static bool CLAP_ABI p_start(const clap_plugin_t *p) { (void)p; return true; }
static void CLAP_ABI p_stop(const clap_plugin_t *p) { (void)p; }
static void CLAP_ABI p_reset(const clap_plugin_t *p) { (void)p; }
static clap_process_status CLAP_ABI p_process(const clap_plugin_t *p, const clap_process_t *pr) { (void)p; (void)pr; return CLAP_PROCESS_CONTINUE; }

static uint32_t CLAP_ABI ap_count(const clap_plugin_t *p, bool is_input) {
  const Def *d = (const Def *)p->plugin_data;
  return is_input ? d->inputs : 1;
}
static bool CLAP_ABI ap_get(const clap_plugin_t *p, uint32_t idx, bool is_input, clap_audio_port_info_t *info) {
  const Def *d = (const Def *)p->plugin_data;
  uint32_t n = is_input ? d->inputs : 1;
  if (idx >= n) return false;
  memset(info, 0, sizeof(*info));
  info->id = (is_input ? 1u : 100u) + idx;
  snprintf(info->name, sizeof(info->name), is_input ? "Input %u" : "Output %u", idx);
  info->flags = idx == 0 ? CLAP_AUDIO_PORT_IS_MAIN : 0;
  info->channel_count = is_input ? 2 : d->out_channels;
  info->port_type = info->channel_count == 2 ? CLAP_PORT_STEREO : "";
  info->in_place_pair = CLAP_INVALID_ID;
  return true;
}
static const clap_plugin_audio_ports_t ext_audio_ports = { ap_count, ap_get };
static const void *CLAP_ABI p_get_ext(const clap_plugin_t *p, const char *id) {
  (void)p;
  if (strcmp(id, CLAP_EXT_AUDIO_PORTS) == 0) return &ext_audio_ports;
  return NULL;
}
static const clap_plugin_t plugin_vtable = {
  .desc = NULL, .plugin_data = NULL, .init = p_init, .destroy = p_destroy,
  .activate = p_activate, .deactivate = p_deactivate, .start_processing = p_start,
  .stop_processing = p_stop, .reset = p_reset, .process = p_process,
  .get_extension = p_get_ext, .on_main_thread = NULL,
};
static uint32_t CLAP_ABI factory_count(const clap_plugin_factory_t *f) { (void)f; return 2; }
static const clap_plugin_descriptor_t *CLAP_ABI factory_desc(const clap_plugin_factory_t *f, uint32_t i) {
  (void)f;
  return i < 2 ? defs[i].desc : NULL;
}
static const clap_plugin_t *CLAP_ABI factory_create(const clap_plugin_factory_t *f, const clap_host_t *h, const char *id) {
  (void)f; (void)h;
  for (int i = 0; i < 2; i++) {
    if (id && strcmp(id, defs[i].desc->id) == 0) {
      clap_plugin_t *p = malloc(sizeof(clap_plugin_t));
      if (!p) return NULL;
      *p = plugin_vtable;
      p->desc = defs[i].desc;
      p->plugin_data = (void *)&defs[i];
      return p;
    }
  }
  return NULL;
}
static const clap_plugin_factory_t factory = { factory_count, factory_desc, factory_create };
static bool CLAP_ABI entry_init(const char *path) { (void)path; return true; }
static void CLAP_ABI entry_deinit(void) {}
static const void *CLAP_ABI entry_factory(const char *id) {
  return strcmp(id, CLAP_PLUGIN_FACTORY_ID) == 0 ? &factory : NULL;
}
CLAP_EXPORT const clap_plugin_entry_t clap_entry = {
  .clap_version = CLAP_VERSION_INIT, .init = entry_init, .deinit = entry_deinit, .get_factory = entry_factory,
};
