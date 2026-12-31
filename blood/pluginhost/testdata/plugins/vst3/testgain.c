#include "vst3_testplug.h"

SL_EXPORT void *VST3_API GetPluginFactory(void) {
    return get_plugin_factory(false);
}

#ifdef _WIN32
SL_EXPORT uint8_t VST3_API InitDll(void) { return 1; }
SL_EXPORT uint8_t VST3_API ExitDll(void) { return 1; }
#elif defined(__APPLE__)
SL_EXPORT uint8_t bundleEntry(void *bundle) { return mac_entry(bundle); }
SL_EXPORT uint8_t bundleExit(void) { return mac_exit(); }
#else
SL_EXPORT uint8_t VST3_API ModuleEntry(void *module) { (void)module; return 1; }
SL_EXPORT uint8_t VST3_API ModuleExit(void) { return 1; }
#endif
