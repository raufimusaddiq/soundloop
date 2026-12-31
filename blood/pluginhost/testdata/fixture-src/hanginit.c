#include "clap_abi.h"

#ifdef _WIN32
#include <windows.h>
#else
#include <unistd.h>
#endif

static uint8_t entry_init(const char *path) {
    (void)path;
    for (;;) {
#ifdef _WIN32
        Sleep(3600000);
#else
        sleep(3600);
#endif
    }
}

static void entry_deinit(void) {}

static const void *entry_factory(const char *id) {
    (void)id;
    return NULL;
}

SL_EXPORT const ClapPluginEntry clap_entry = {
    CLAP_VERSION_INIT,
    entry_init,
    entry_deinit,
    entry_factory
};
