/* testcrash.vst3 — passthrough that crashes (param 1) or hangs (param 2) in process();
 * same single-component implementation as testgain.cpp, different personality. */
#define TESTPLUG_CRASH 1
#include "testgain.cpp"
