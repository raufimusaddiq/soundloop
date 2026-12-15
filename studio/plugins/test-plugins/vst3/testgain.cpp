/* testgain.vst3 — stereo gain effect (param 1 = gain dB, -60..24) as a
 * single-component VST3 module: one object is IComponent + IAudioProcessor +
 * IEditController + IMidiMapping (CC 7 -> gain). State round-trips through IBStream.
 * Built with -DTESTPLUG_CRASH (see testcrash.cpp) it is a passthrough with a
 * crash param (1) and hang param (2) for out-of-process fault isolation tests. */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "vst3_abi.h"

using namespace vst3;

#ifdef TESTPLUG_CRASH
static const char kCid[16] = VST3_UID(0x534C5333u, 0x54435241u, 0x53480001u, 0x00000002u);
static const char kName[] = "Soundloop VST3 Crash Test";
#define NPARAMS 2
#else
static const char kCid[16] = VST3_UID(0x534C5333u, 0x54474149u, 0x4E000001u, 0x00000001u);
static const char kName[] = "Soundloop VST3 Test Gain";
#define NPARAMS 1
#endif

struct PDef { ParamID id; const char16_t *name; double lo, hi, def; int steps; };
#ifdef TESTPLUG_CRASH
static const PDef P[NPARAMS] = { { 1, u"Crash", 0, 1, 0, 1 }, { 2, u"Hang", 0, 1, 0, 1 } };
#else
static const PDef P[NPARAMS] = { { 1, u"Gain", -60, 24, 0, 0 } };
#endif

static const PDef *pdef(ParamID id) {
  for (int i = 0; i < NPARAMS; i++) if (P[i].id == id) return &P[i];
  return nullptr;
}

struct StateBlob { uint32_t magic; uint32_t version; double v[2]; };

struct TestPlug : IComponent, IAudioProcessor, IEditController, IMidiMapping {
  uint32_t refs = 1;
  double v[2] = { P[0].def, NPARAMS > 1 ? P[1].def : 0 };

  tresult VST3_CALL queryInterface(const char *iid, void **obj) override {
    if (iidEq(iid, FUnknown::iid()) || iidEq(iid, IComponent::iid()) || iidEq(iid, IPluginBase::iid())) *obj = static_cast<IComponent *>(this);
    else if (iidEq(iid, IAudioProcessor::iid())) *obj = static_cast<IAudioProcessor *>(this);
    else if (iidEq(iid, IEditController::iid())) *obj = static_cast<IEditController *>(this);
    else if (iidEq(iid, IMidiMapping::iid())) *obj = static_cast<IMidiMapping *>(this);
    else { *obj = nullptr; return kNoInterface; }
    refs++;
    return kResultOk;
  }
  uint32_t VST3_CALL addRef() override { return ++refs; }
  uint32_t VST3_CALL release() override { if (--refs == 0) { delete this; return 0; } return refs; }

  /* IPluginBase */
  tresult VST3_CALL initialize(FUnknown *) override { return kResultOk; }
  tresult VST3_CALL terminate() override { return kResultOk; }

  /* IComponent */
  tresult VST3_CALL getControllerClassId(char *) override { return kNotImplemented; }
  tresult VST3_CALL setIoMode(int32_t) override { return kResultOk; }
  int32_t VST3_CALL getBusCount(int32_t type, int32_t) override { return type == kAudio ? 1 : 0; }
  tresult VST3_CALL getBusInfo(int32_t type, int32_t dir, int32_t index, BusInfo &bus) override {
    if (type != kAudio || index != 0) return kInvalidArgument;
    memset(&bus, 0, sizeof(bus));
    bus.mediaType = kAudio; bus.direction = dir; bus.channelCount = 2; bus.busType = kMain; bus.flags = kDefaultActive;
    const char16_t *n = dir == kInput ? u"Input" : u"Output";
    for (int i = 0; n[i]; i++) bus.name[i] = n[i];
    return kResultOk;
  }
  tresult VST3_CALL getRoutingInfo(RoutingInfo &, RoutingInfo &) override { return kNotImplemented; }
  tresult VST3_CALL activateBus(int32_t, int32_t, int32_t, TBool) override { return kResultOk; }
  tresult VST3_CALL setActive(TBool) override { return kResultOk; }
  tresult VST3_CALL setState(IBStream *s) override {
    StateBlob b;
    int32_t got = 0;
    if (!s || s->read(&b, (int32_t)sizeof(b), &got) != kResultOk || got != (int32_t)sizeof(b)) return kResultFalse;
    if (b.magic != 0x33564C53u || b.version != 1) return kResultFalse;
    for (int i = 0; i < NPARAMS; i++) v[i] = fmin(P[i].hi, fmax(P[i].lo, b.v[i]));
    return kResultOk;
  }
  tresult VST3_CALL getState(IBStream *s) override {
    StateBlob b;
    memset(&b, 0, sizeof(b));
    b.magic = 0x33564C53u; b.version = 1;
    for (int i = 0; i < NPARAMS; i++) b.v[i] = v[i];
    int32_t put = 0;
    return s && s->write(&b, (int32_t)sizeof(b), &put) == kResultOk && put == (int32_t)sizeof(b) ? kResultOk : kResultFalse;
  }

  /* IAudioProcessor */
  tresult VST3_CALL setBusArrangements(SpeakerArrangement *in, int32_t nin, SpeakerArrangement *out, int32_t nout) override {
    return nin == 1 && nout == 1 && in[0] == kSpeakerStereo && out[0] == kSpeakerStereo ? kResultTrue : kResultFalse;
  }
  tresult VST3_CALL getBusArrangement(int32_t, int32_t index, SpeakerArrangement &arr) override {
    if (index != 0) return kInvalidArgument;
    arr = kSpeakerStereo;
    return kResultOk;
  }
  tresult VST3_CALL canProcessSampleSize(int32_t s) override { return s == kSample32 ? kResultTrue : kResultFalse; }
  uint32_t VST3_CALL getLatencySamples() override { return 0; }
  tresult VST3_CALL setupProcessing(ProcessSetup &) override { return kResultOk; }
  tresult VST3_CALL setProcessing(TBool) override { return kResultOk; }
  uint32_t VST3_CALL getTailSamples() override { return 0; }
  void setNorm(ParamID id, double n) {
    const PDef *d = pdef(id);
    if (d) v[d - P] = d->lo + fmin(1.0, fmax(0.0, n)) * (d->hi - d->lo);
  }
  tresult VST3_CALL process(ProcessData &d) override {
    IParameterChanges *pc = d.inputParameterChanges;
    IParamValueQueue *q[8];
    int np[8], ix[8], nq = pc ? pc->getParameterCount() : 0;
    if (nq > 8) nq = 8;
    for (int k = 0; k < nq; k++) { q[k] = pc->getParameterData(k); np[k] = q[k] ? q[k]->getPointCount() : 0; ix[k] = 0; }
    if (d.numInputs < 1 || d.numOutputs < 1 || !d.inputs[0].channelBuffers32 || !d.outputs[0].channelBuffers32) return kResultFalse;
    float **in = d.inputs[0].channelBuffers32, **out = d.outputs[0].channelBuffers32;
    for (int i = 0; i < d.numSamples; i++) {
      for (int k = 0; k < nq; k++)
        while (ix[k] < np[k]) {
          int32_t off = 0; double val = 0;
          q[k]->getPoint(ix[k], off, val);
          if (off > i) break;
          setNorm(q[k]->getParameterId(), val);
          ix[k]++;
        }
#ifdef TESTPLUG_CRASH
      if (v[0] >= 0.5) *(volatile int *)0 = 1; /* native crash: access violation / SIGSEGV */
      if (v[1] >= 0.5) for (;;) { volatile int spin = 0; (void)spin; }
      double g = 1.0;
#else
      double g = pow(10.0, v[0] / 20.0);
#endif
      out[0][i] = (float)(in[0][i] * g);
      out[1][i] = (float)(in[1][i] * g);
    }
    return kResultOk;
  }

  /* IEditController */
  tresult VST3_CALL setComponentState(IBStream *) override { return kResultOk; }
  int32_t VST3_CALL getParameterCount() override { return NPARAMS; }
  tresult VST3_CALL getParameterInfo(int32_t i, ParameterInfo &info) override {
    if (i < 0 || i >= NPARAMS) return kInvalidArgument;
    memset(&info, 0, sizeof(info));
    info.id = P[i].id;
    for (int k = 0; P[i].name[k]; k++) info.title[k] = info.shortTitle[k] = P[i].name[k];
    info.stepCount = P[i].steps;
    info.defaultNormalizedValue = (P[i].def - P[i].lo) / (P[i].hi - P[i].lo);
    info.flags = kCanAutomate;
    return kResultOk;
  }
  tresult VST3_CALL getParamStringByValue(ParamID id, ParamValue n, TChar *s) override {
    const PDef *d = pdef(id);
    if (!d) return kInvalidArgument;
    char tmp[32];
    snprintf(tmp, sizeof(tmp), "%.1f", d->lo + n * (d->hi - d->lo));
    int k = 0;
    for (; tmp[k]; k++) s[k] = (TChar)tmp[k];
    s[k] = 0;
    return kResultOk;
  }
  tresult VST3_CALL getParamValueByString(ParamID, TChar *, ParamValue &) override { return kNotImplemented; }
  ParamValue VST3_CALL normalizedParamToPlain(ParamID id, ParamValue n) override {
    const PDef *d = pdef(id);
    return d ? d->lo + n * (d->hi - d->lo) : n;
  }
  ParamValue VST3_CALL plainParamToNormalized(ParamID id, ParamValue p) override {
    const PDef *d = pdef(id);
    return d ? (p - d->lo) / (d->hi - d->lo) : p;
  }
  ParamValue VST3_CALL getParamNormalized(ParamID id) override {
    const PDef *d = pdef(id);
    return d ? (v[d - P] - d->lo) / (d->hi - d->lo) : 0.0;
  }
  tresult VST3_CALL setParamNormalized(ParamID id, ParamValue n) override {
    if (!pdef(id)) return kInvalidArgument;
    setNorm(id, n);
    return kResultOk;
  }
  tresult VST3_CALL setComponentHandler(IComponentHandler *) override { return kResultOk; }
  IPlugView *VST3_CALL createView(FIDString) override { return nullptr; }

  /* IMidiMapping: CC 7 (channel volume) drives the gain parameter. */
  tresult VST3_CALL getMidiControllerAssignment(int32_t, int16_t, int16_t cc, ParamID &id) override {
#ifndef TESTPLUG_CRASH
    if (cc == 7) { id = 1; return kResultOk; }
#endif
    (void)cc; (void)id;
    return kResultFalse;
  }
};

struct Factory : IPluginFactory2 {
  tresult VST3_CALL queryInterface(const char *iid, void **obj) override {
    if (iidEq(iid, FUnknown::iid()) || iidEq(iid, IPluginFactory::iid()) || iidEq(iid, IPluginFactory2::iid())) { *obj = this; return kResultOk; }
    *obj = nullptr;
    return kNoInterface;
  }
  uint32_t VST3_CALL addRef() override { return 2; }
  uint32_t VST3_CALL release() override { return 1; }
  tresult VST3_CALL getFactoryInfo(PFactoryInfo *i) override {
    memset(i, 0, sizeof(*i));
    strcpy(i->vendor, "Soundloop");
    return kResultOk;
  }
  int32_t VST3_CALL countClasses() override { return 1; }
  tresult VST3_CALL getClassInfo(int32_t idx, PClassInfo *i) override {
    if (idx != 0) return kInvalidArgument;
    memset(i, 0, sizeof(*i));
    memcpy(i->cid, kCid, 16);
    i->cardinality = kManyInstances;
    strcpy(i->category, "Audio Module Class");
    strcpy(i->name, kName);
    return kResultOk;
  }
  tresult VST3_CALL getClassInfo2(int32_t idx, PClassInfo2 *i) override {
    if (idx != 0) return kInvalidArgument;
    memset(i, 0, sizeof(*i));
    memcpy(i->cid, kCid, 16);
    i->cardinality = kManyInstances;
    strcpy(i->category, "Audio Module Class");
    strcpy(i->name, kName);
    strcpy(i->subCategories, "Fx");
    strcpy(i->vendor, "Soundloop");
    strcpy(i->version, "1.0.0");
    strcpy(i->sdkVersion, "VST 3.7");
    return kResultOk;
  }
  tresult VST3_CALL createInstance(FIDString cid, FIDString iid, void **obj) override {
    if (!cid || !iid || !obj || !iidEq(cid, kCid)) return kNoInterface;
    TestPlug *p = new TestPlug();
    tresult r = p->queryInterface(iid, obj);
    p->release();
    return r;
  }
};
static Factory g_factory;

VST3_EXPORT IPluginFactory *VST3_CALL GetPluginFactory() { return &g_factory; }
#ifdef _WIN32
VST3_EXPORT bool VST3_CALL InitDll() { return true; }
VST3_EXPORT bool VST3_CALL ExitDll() { return true; }
#else
VST3_EXPORT bool ModuleEntry(void *) { return true; }
VST3_EXPORT bool ModuleExit() { return true; }
#endif
