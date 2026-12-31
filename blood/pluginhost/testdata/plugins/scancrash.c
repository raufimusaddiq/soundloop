#include "clap_abi.h"

#define PLUGIN_ID "soundloop.scancrash"

static const char *const FEATURES[] = {
    "audio-effect",
    NULL
};

static const ClapPluginDescriptor DESC = {
    CLAP_VERSION_INIT,
    "soundloop.scancrash",
    "Soundloop Scan Crash",
    "Soundloop",
    NULL,
    NULL,
    NULL,
    "1.0.0",
    "Crashes during init",
    FEATURES
};

static uint8_t p_init(const ClapPlugin *p) {
    (void)p;
    abort();
}

static void p_destroy(const ClapPlugin *p) {
    free((ClapPlugin *)p);
}

static uint8_t p_activate(const ClapPlugin *p, double sr, uint32_t a, uint32_t b) {
    (void)p;
    (void)sr;
    (void)a;
    (void)b;
    return 1;
}

static void p_deactivate(const ClapPlugin *p) { (void)p; }

static uint8_t p_start(const ClapPlugin *p) {
    (void)p;
    return 1;
}

static void p_stop(const ClapPlugin *p) { (void)p; }

static void p_reset(const ClapPlugin *p) { (void)p; }

static ClapProcessStatus p_process(const ClapPlugin *p, const ClapProcess *proc) {
    (void)p;
    (void)proc;
    return CLAP_PROCESS_ERROR;
}

static const void *p_get_ext(const ClapPlugin *p, const char *id) {
    (void)p;
    (void)id;
    return NULL;
}

static uint32_t factory_count(const ClapPluginFactory *f) {
    (void)f;
    return 1;
}

static const ClapPluginDescriptor *factory_desc(const ClapPluginFactory *f, uint32_t i) {
    (void)f;
    return i == 0 ? &DESC : NULL;
}

static const ClapPlugin *factory_create(const ClapPluginFactory *f, const ClapHost *h, const char *id) {
    (void)f;
    (void)h;
    if (!sl_c_id_eq(id, PLUGIN_ID)) return NULL;
    ClapPlugin *vtable = malloc(sizeof(ClapPlugin));
    if (!vtable) return NULL;
    *vtable = (ClapPlugin){
        &DESC,
        NULL,
        p_init,
        p_destroy,
        p_activate,
        p_deactivate,
        p_start,
        p_stop,
        p_reset,
        p_process,
        p_get_ext,
        NULL
    };
    return vtable;
}

static const ClapPluginFactory FACTORY = {
    factory_count,
    factory_desc,
    factory_create
};

static uint8_t entry_init(const char *path) {
    (void)path;
    return 1;
}

static void entry_deinit(void) {}

static const void *entry_factory(const char *id) {
    if (sl_c_id_eq(id, CLAP_PLUGIN_FACTORY_ID)) return &FACTORY;
    return NULL;
}

SL_EXPORT const ClapPluginEntry clap_entry = {
    CLAP_VERSION_INIT,
    entry_init,
    entry_deinit,
    entry_factory
};
