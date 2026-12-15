/* scancrash.c — plugin whose init segfaults, to test scan blocklisting. */
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

#define PLUGIN_ID "soundloop.scancrash"

static const char *const scancrash_features[] = { CLAP_PLUGIN_FEATURE_AUDIO_EFFECT, NULL };

static const clap_plugin_descriptor_t desc = {
  .clap_version = CLAP_VERSION_INIT,
  .id = PLUGIN_ID,
  .name = "Soundloop Scan Crash",
  .vendor = "Soundloop",
  .version = "1.0.0",
  .description = "Crashes during init",
  .features = scancrash_features,
};

static bool CLAP_ABI p_init(const clap_plugin_t *plugin) { (void)plugin; raise(SIGSEGV); return false; }
static void CLAP_ABI p_destroy(const clap_plugin_t *plugin) { free(plugin->plugin_data); free((void *)plugin); }
static bool CLAP_ABI p_activate(const clap_plugin_t *p, double sr, uint32_t a, uint32_t b) { (void)p; (void)sr; (void)a; (void)b; return true; }
static void CLAP_ABI p_deactivate(const clap_plugin_t *p) { (void)p; }
static bool CLAP_ABI p_start(const clap_plugin_t *p) { (void)p; return true; }
static void CLAP_ABI p_stop(const clap_plugin_t *p) { (void)p; }
static void CLAP_ABI p_reset(const clap_plugin_t *p) { (void)p; }
static clap_process_status CLAP_ABI p_process(const clap_plugin_t *p, const clap_process_t *pr) { (void)p; (void)pr; return CLAP_PROCESS_ERROR; }
static const void *CLAP_ABI p_get_ext(const clap_plugin_t *p, const char *id) { (void)p; (void)id; return NULL; }
static const clap_plugin_t plugin_vtable = {
  .desc = &desc, .plugin_data = NULL, .init = p_init, .destroy = p_destroy,
  .activate = p_activate, .deactivate = p_deactivate, .start_processing = p_start,
  .stop_processing = p_stop, .reset = p_reset, .process = p_process,
  .get_extension = p_get_ext, .on_main_thread = NULL,
};

static uint32_t CLAP_ABI factory_count(const clap_plugin_factory_t *f) { (void)f; return 1; }
static const clap_plugin_descriptor_t *CLAP_ABI factory_desc(const clap_plugin_factory_t *f, uint32_t i) {
  (void)f;
  return i == 0 ? &desc : NULL;
}
static const clap_plugin_t *CLAP_ABI factory_create(const clap_plugin_factory_t *f, const clap_host_t *h, const char *id) {
  (void)f; (void)h;
  if (!id || strcmp(id, PLUGIN_ID) != 0) return NULL;
  clap_plugin_t *p = malloc(sizeof(clap_plugin_t));
  if (!p) return NULL;
  *p = plugin_vtable;
  return p;
}
static const clap_plugin_factory_t factory = { factory_count, factory_desc, factory_create };
static bool CLAP_ABI entry_init(const char *path) { (void)path; return true; }
static void CLAP_ABI entry_deinit(void) {}
static const void *CLAP_ABI entry_factory(const char *id) {
  if (strcmp(id, CLAP_PLUGIN_FACTORY_ID) == 0) return &factory;
  return NULL;
}
CLAP_EXPORT const clap_plugin_entry_t clap_entry = {
  .clap_version = CLAP_VERSION_INIT, .init = entry_init, .deinit = entry_deinit, .get_factory = entry_factory,
};
