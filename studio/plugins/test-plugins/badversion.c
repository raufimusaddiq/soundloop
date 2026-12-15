/* badversion.c — incompatible CLAP version; deinit/init abort if called (F17). */
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

static bool CLAP_ABI entry_init(const char *path) { (void)path; abort(); return false; }
static void CLAP_ABI entry_deinit(void) { abort(); }
static const void *CLAP_ABI entry_factory(const char *id) { (void)id; return NULL; }
CLAP_EXPORT const clap_plugin_entry_t clap_entry = {
  .clap_version = { 999, 0, 0 }, .init = entry_init, .deinit = entry_deinit, .get_factory = entry_factory,
};
