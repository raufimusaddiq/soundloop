/* badinit.c — entry_init fails; entry_deinit aborts if called (F17). */
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

static bool CLAP_ABI entry_init(const char *path) { (void)path; return false; }
static void CLAP_ABI entry_deinit(void) { abort(); }
static const void *CLAP_ABI entry_factory(const char *id) { (void)id; return NULL; }
CLAP_EXPORT const clap_plugin_entry_t clap_entry = {
  .clap_version = CLAP_VERSION_INIT, .init = entry_init, .deinit = entry_deinit, .get_factory = entry_factory,
};
