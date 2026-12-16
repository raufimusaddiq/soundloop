/* vst3-host.cpp — minimal out-of-process VST3 host worker for Soundloop.
 * Speaks exactly the clap-host.c stdio protocol: newline-delimited JSON control
 * messages; `process` carries a length-prefixed binary float32 frame (4-byte LE
 * byte count, n LE float32 L then n LE float32 R) before/after the JSON line.
 * Parameter values on the wire are PLAIN values (normalizedParamToPlain), like
 * CLAP; they are converted to normalized values for IParameterChanges.
 * Build (POSIX):   g++ -O2 -std=c++17 -Ivendor/vst3 -o vst3-host host/vst3-host.cpp -ldl -lpthread
 * Build (Windows): cl /O2 /EHsc /std:c++17 /Ivendor/vst3 host/vst3-host.cpp /Fe:vst3-host.exe
 */
#include "host-common.h"
#ifdef _WIN32
#include <wchar.h>
#else
#include <sys/stat.h>
#endif
#include "vst3_abi.h"

using namespace vst3;

#define MAX_POINTS (2 * MAX_REQUEST_EVENTS)
#define MAX_QUEUES 256
#define MAX_BUSES 16

/* ---- host-side COM objects ------------------------------------------------- */

struct HostApp : IHostApplication {
  tresult VST3_CALL queryInterface(const char *iid, void **obj) override {
    if (iidEq(iid, FUnknown::iid()) || iidEq(iid, IHostApplication::iid())) { *obj = this; return kResultOk; }
    *obj = nullptr;
    return kNoInterface;
  }
  uint32_t VST3_CALL addRef() override { return 1; }
  uint32_t VST3_CALL release() override { return 1; }
  tresult VST3_CALL getName(String128 name) override {
    static const char16_t n[] = u"Soundloop VST3 Host";
    memcpy(name, n, sizeof(n));
    return kResultOk;
  }
  /* shortcut: no IMessage/IAttributeList, so plugins that need controller<->processor
   * messaging through the host fail to create them; upgrade if a real plugin needs it. */
  tresult VST3_CALL createInstance(char *, char *, void **obj) override { *obj = nullptr; return kNotImplemented; }
};

struct Handler : IComponentHandler {
  tresult VST3_CALL queryInterface(const char *iid, void **obj) override {
    if (iidEq(iid, FUnknown::iid()) || iidEq(iid, IComponentHandler::iid())) { *obj = this; return kResultOk; }
    *obj = nullptr;
    return kNoInterface;
  }
  uint32_t VST3_CALL addRef() override { return 1; }
  uint32_t VST3_CALL release() override { return 1; }
  tresult VST3_CALL beginEdit(ParamID) override { return kResultOk; }
  tresult VST3_CALL performEdit(ParamID, ParamValue) override { return kResultOk; }
  tresult VST3_CALL endEdit(ParamID) override { return kResultOk; }
  tresult VST3_CALL restartComponent(int32_t) override { return kResultOk; }
};

static HostApp g_app;
static Handler g_handler;

struct MemStream : IBStream {
  uint8_t *buf = nullptr;
  size_t len = 0, cap = 0, pos = 0;
  int err = 0;
  tresult VST3_CALL queryInterface(const char *iid, void **obj) override {
    if (iidEq(iid, FUnknown::iid()) || iidEq(iid, IBStream::iid())) { *obj = this; return kResultOk; }
    *obj = nullptr;
    return kNoInterface;
  }
  uint32_t VST3_CALL addRef() override { return 1; }
  uint32_t VST3_CALL release() override { return 1; }
  tresult VST3_CALL read(void *b, int32_t n, int32_t *got) override {
    if (n < 0) return kInvalidArgument;
    size_t avail = len - pos, k = (size_t)n < avail ? (size_t)n : avail;
    if (k) memcpy(b, buf + pos, k);
    pos += k;
    if (got) *got = (int32_t)k;
    return kResultOk;
  }
  tresult VST3_CALL write(void *b, int32_t n, int32_t *put) override {
    if (n < 0 || len + (size_t)n > MAX_STATE) { err = 1; return kOutOfMemory; }
    size_t end = pos + (size_t)n;
    if (end > MAX_STATE) { err = 1; return kOutOfMemory; }
    if (end > cap) {
      size_t nc = cap ? cap : 256;
      while (nc < end) nc *= 2;
      uint8_t *nb = (uint8_t *)realloc(buf, nc);
      if (!nb) { err = 1; return kOutOfMemory; }
      buf = nb; cap = nc;
    }
    if (pos > len) memset(buf + len, 0, pos - len);
    memcpy(buf + pos, b, (size_t)n);
    pos = end;
    if (pos > len) len = pos;
    if (put) *put = n;
    return kResultOk;
  }
  tresult VST3_CALL seek(int64_t p, int32_t mode, int64_t *res) override {
    int64_t base = mode == kIBSeekSet ? 0 : mode == kIBSeekCur ? (int64_t)pos : mode == kIBSeekEnd ? (int64_t)len : -1;
    if (base < 0 || base + p < 0 || base + p > (int64_t)MAX_STATE) return kInvalidArgument;
    pos = (size_t)(base + p);
    if (res) *res = (int64_t)pos;
    return kResultOk;
  }
  tresult VST3_CALL tell(int64_t *p) override { if (p) *p = (int64_t)pos; return kResultOk; }
};

/* ---- per-block process inputs ---------------------------------------------- */

struct QEv { Event ev; int seq; };
struct PPoint { ParamID id; int off; double v; int seq; };

struct PQueue : IParamValueQueue {
  ParamID id = 0;
  const PPoint *pts = nullptr;
  int n = 0;
  tresult VST3_CALL queryInterface(const char *iid, void **obj) override {
    if (iidEq(iid, FUnknown::iid()) || iidEq(iid, IParamValueQueue::iid())) { *obj = this; return kResultOk; }
    *obj = nullptr;
    return kNoInterface;
  }
  uint32_t VST3_CALL addRef() override { return 1; }
  uint32_t VST3_CALL release() override { return 1; }
  ParamID VST3_CALL getParameterId() override { return id; }
  int32_t VST3_CALL getPointCount() override { return n; }
  tresult VST3_CALL getPoint(int32_t i, int32_t &off, ParamValue &v) override {
    if (i < 0 || i >= n) return kResultFalse;
    off = pts[i].off; v = pts[i].v;
    return kResultOk;
  }
  tresult VST3_CALL addPoint(int32_t, ParamValue, int32_t &idx) override { idx = 0; return kResultOk; }
};

struct PChanges : IParameterChanges {
  PQueue queues[MAX_QUEUES];
  int nq = 0;
  bool isOut = false;
  PQueue sink;
  tresult VST3_CALL queryInterface(const char *iid, void **obj) override {
    if (iidEq(iid, FUnknown::iid()) || iidEq(iid, IParameterChanges::iid())) { *obj = this; return kResultOk; }
    *obj = nullptr;
    return kNoInterface;
  }
  uint32_t VST3_CALL addRef() override { return 1; }
  uint32_t VST3_CALL release() override { return 1; }
  int32_t VST3_CALL getParameterCount() override { return isOut ? 0 : nq; }
  IParamValueQueue *VST3_CALL getParameterData(int32_t i) override { return i >= 0 && i < nq && !isOut ? &queues[i] : nullptr; }
  /* Output parameter changes (meters etc.) are accepted and discarded. */
  IParamValueQueue *VST3_CALL addParameterData(const ParamID &id, int32_t &idx) override { sink.id = id; idx = 0; return &sink; }
};

struct EvList : IEventList {
  QEv *evs = nullptr;
  int count = 0;
  tresult VST3_CALL queryInterface(const char *iid, void **obj) override {
    if (iidEq(iid, FUnknown::iid()) || iidEq(iid, IEventList::iid())) { *obj = this; return kResultOk; }
    *obj = nullptr;
    return kNoInterface;
  }
  uint32_t VST3_CALL addRef() override { return 1; }
  uint32_t VST3_CALL release() override { return 1; }
  int32_t VST3_CALL getEventCount() override { return count; }
  tresult VST3_CALL getEvent(int32_t i, Event &e) override {
    if (i < 0 || i >= count) return kInvalidArgument;
    e = evs[i].ev;
    return kResultOk;
  }
  tresult VST3_CALL addEvent(Event &) override { return kResultOk; }
};

/* ---- host state -------------------------------------------------------------- */

typedef struct PendingOff { int64_t time; int16_t key; int32_t note_id; } PendingOff;

typedef IPluginFactory *(VST3_CALL *GetFactoryFn)();
typedef bool (VST3_CALL *InitFn)();
typedef bool (VST3_CALL *ExitFn)();
typedef bool (*ModuleEntryFn)(void *);
typedef bool (*ModuleExitFn)();

struct ClassDesc {
  char cid[16];
  char name[64];
  char vendor[64];
  char version[64];
  char sub[128];
};

struct HostState {
  void *dl;
  ExitFn exitDll;
  bool moduleInited;
  IPluginFactory *factory;
  IComponent *comp;
  IAudioProcessor *proc;
  IEditController *ctrl;
  IMidiMapping *midi;
  bool compInit, ctrlInit, ctrlSeparate;
  bool active, processing;
  double sample_rate;
  uint32_t max_frames;
  uint32_t in_channels, out_channels; /* main bus widths; 0 when the bus is absent */
  int in_main, out_main;              /* index of the main audio bus, -1 when none */
  int n_in_buses, n_out_buses, ev_in, ev_out;
  ClassDesc cls;
  float *inL, *inR, *outL, *outR;
  float *in_ptrs[2], *out_ptrs[2];
  QEv *events;
  PPoint *points;
  PendingOff offs[MAX_PENDING_OFFS];
  int noffs;
  int64_t clock;
  uint32_t last_latency;
  int32_t next_note_id;
  int32_t last_note_id[128];
  double tr_bpm, tr_beats, tr_seconds, tr_bar_start;
  int tr_num, tr_den;
  bool tr_playing;
};
static HostState H;
static PChanges g_in_changes, g_out_changes;
static EvList g_in_events, g_out_events;

static void utf16_to_utf8(const TChar *s, char *out, size_t cap) {
  size_t o = 0;
  for (size_t i = 0; s && s[i] && i < 128; i++) {
    uint32_t c = s[i];
    if (c >= 0xD800 && c < 0xDC00 && s[i + 1] >= 0xDC00 && s[i + 1] < 0xE000) {
      c = 0x10000 + ((c - 0xD800) << 10) + (s[i + 1] - 0xDC00);
      i++;
    } else if (c >= 0xD800 && c < 0xE000) c = '?';
    char tmp[4];
    int k;
    if (c < 0x80) { tmp[0] = (char)c; k = 1; }
    else if (c < 0x800) { tmp[0] = (char)(0xC0 | (c >> 6)); tmp[1] = (char)(0x80 | (c & 0x3F)); k = 2; }
    else if (c < 0x10000) { tmp[0] = (char)(0xE0 | (c >> 12)); tmp[1] = (char)(0x80 | ((c >> 6) & 0x3F)); tmp[2] = (char)(0x80 | (c & 0x3F)); k = 3; }
    else { tmp[0] = (char)(0xF0 | (c >> 18)); tmp[1] = (char)(0x80 | ((c >> 12) & 0x3F)); tmp[2] = (char)(0x80 | ((c >> 6) & 0x3F)); tmp[3] = (char)(0x80 | (c & 0x3F)); k = 4; }
    if (o + (size_t)k + 1 > cap) break;
    memcpy(out + o, tmp, (size_t)k);
    o += (size_t)k;
  }
  out[o] = 0;
}
static void print_json_str16(const TChar *s) {
  char buf[512];
  utf16_to_utf8(s, buf, sizeof(buf));
  print_json_str(buf);
}

static void cid_to_hex(const char *cid, char *out) {
  static const char hx[] = "0123456789abcdef";
  for (int i = 0; i < 16; i++) { out[2 * i] = hx[((unsigned char)cid[i]) >> 4]; out[2 * i + 1] = hx[((unsigned char)cid[i]) & 15]; }
  out[32] = 0;
}
static int hex_to_cid(const char *hex, char *cid) {
  if (strlen(hex) != 32) return -1;
  for (int i = 0; i < 16; i++) {
    int v = 0;
    for (int k = 0; k < 2; k++) {
      char c = hex[2 * i + k];
      int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
      if (d < 0) return -1;
      v = v * 16 + d;
    }
    cid[i] = (char)v;
  }
  return 0;
}

static void close_binary(void) {
  if (H.proc && H.processing) { H.proc->setProcessing(0); H.processing = 0; }
  if (H.comp && H.active) { H.comp->setActive(0); H.active = 0; }
  if (H.midi) { H.midi->release(); H.midi = nullptr; }
  if (H.ctrl) {
    if (H.ctrlInit && H.ctrlSeparate) H.ctrl->terminate();
    H.ctrl->release();
    H.ctrl = nullptr;
  }
  if (H.proc) { H.proc->release(); H.proc = nullptr; }
  if (H.comp) {
    if (H.compInit) H.comp->terminate();
    H.comp->release();
    H.comp = nullptr;
  }
  H.compInit = H.ctrlInit = H.ctrlSeparate = false;
  if (H.factory) { H.factory->release(); H.factory = nullptr; }
  if (H.dl) {
    if (H.moduleInited) {
#ifdef _WIN32
      if (H.exitDll) H.exitDll();
#else
      ModuleExitFn fn = (ModuleExitFn)dlsym(H.dl, "ModuleExit");
      if (fn) fn();
#endif
    }
    H.moduleInited = false;
#ifdef _WIN32
    FreeLibrary((HMODULE)H.dl);
#else
    dlclose(H.dl);
#endif
    H.dl = nullptr;
  }
  H.exitDll = nullptr;
  free(H.inL); free(H.inR); free(H.outL); free(H.outR);
  H.inL = H.inR = H.outL = H.outR = nullptr;
  free(H.events); H.events = nullptr;
  free(H.points); H.points = nullptr;
  H.noffs = 0;
  H.clock = 0;
  H.last_latency = 0;
  H.max_frames = 0;
}

/* The plugin path is the module binary, or a VST3 bundle directory whose binary
 * is Contents/<arch>-<os>/<stem>.vst3|.so. */
static int open_binary(const char *path, char *err, size_t errsz) {
  if (H.dl) return 0;
  if (!path || !*path) { snprintf(err, errsz, "missing path"); return -1; }
  GetFactoryFn getFactory = nullptr;
#ifdef _WIN32
  int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
  if (wlen <= 0) { snprintf(err, errsz, "LoadLibrary failed: invalid UTF-8 path"); return -1; }
  wchar_t *wpath = (wchar_t *)malloc(((size_t)wlen + 512) * sizeof(wchar_t));
  if (!wpath) { snprintf(err, errsz, "LoadLibrary failed: out of memory"); return -1; }
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wpath, wlen) <= 0) {
    free(wpath);
    snprintf(err, errsz, "LoadLibrary failed: path conversion failed");
    return -1;
  }
  DWORD attr = GetFileAttributesW(wpath);
  if (attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY)) {
    size_t n = wcslen(wpath);
    while (n > 0 && (wpath[n - 1] == L'\\' || wpath[n - 1] == L'/')) wpath[--n] = 0;
    const wchar_t *base = wpath;
    for (size_t i = 0; i < n; i++) if (wpath[i] == L'\\' || wpath[i] == L'/') base = wpath + i + 1;
    size_t blen = wcslen(base);
    if (blen > 5 && _wcsicmp(base + blen - 5, L".vst3") == 0) blen -= 5;
    if (n + blen + 64 > (size_t)wlen + 512) { free(wpath); snprintf(err, errsz, "LoadLibrary failed: bundle path too long"); return -1; }
    wchar_t stem[260] = {0};
    if (blen >= 260) { free(wpath); snprintf(err, errsz, "LoadLibrary failed: bundle name too long"); return -1; }
    wmemcpy(stem, base, blen);
    swprintf(wpath + n, 512, L"\\Contents\\x86_64-win\\%ls.vst3", stem);
  }
  HMODULE mod = LoadLibraryW(wpath);
  free(wpath);
  if (!mod) {
    DWORD gle = GetLastError();
    char msg[192] = {0};
    DWORD mlen = FormatMessageA(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, NULL, gle,
                                MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT), msg, (DWORD)(sizeof(msg) - 1), NULL);
    while (mlen > 0 && (msg[mlen - 1] == '\r' || msg[mlen - 1] == '\n' || msg[mlen - 1] == ' ')) msg[--mlen] = 0;
    if (mlen > 0) snprintf(err, errsz, "LoadLibrary failed: %s (code %lu)", msg, (unsigned long)gle);
    else snprintf(err, errsz, "LoadLibrary failed: code %lu", (unsigned long)gle);
    return -1;
  }
  H.dl = (void *)mod;
  getFactory = (GetFactoryFn)(void *)GetProcAddress(mod, "GetPluginFactory");
  InitFn initDll = (InitFn)(void *)GetProcAddress(mod, "InitDll");
  H.exitDll = (ExitFn)(void *)GetProcAddress(mod, "ExitDll");
  if (!getFactory) { snprintf(err, errsz, "missing GetPluginFactory symbol"); close_binary(); return -1; }
  if (initDll && !initDll()) { H.exitDll = nullptr; snprintf(err, errsz, "InitDll failed"); close_binary(); return -1; }
  H.moduleInited = true;
#else
  char full[4096];
  snprintf(full, sizeof(full), "%s", path);
  struct stat st;
  if (stat(path, &st) == 0 && S_ISDIR(st.st_mode)) {
    size_t n = strlen(full);
    while (n > 1 && full[n - 1] == '/') full[--n] = 0;
    const char *base = strrchr(full, '/');
    base = base ? base + 1 : full;
    char stem[256];
    snprintf(stem, sizeof(stem), "%s", base);
    size_t sl = strlen(stem);
    if (sl > 5 && strcmp(stem + sl - 5, ".vst3") == 0) stem[sl - 5] = 0;
#ifdef __APPLE__
    snprintf(full + n, sizeof(full) - n, "/Contents/MacOS/%s", stem);
#elif defined(__aarch64__)
    snprintf(full + n, sizeof(full) - n, "/Contents/aarch64-linux/%s.so", stem);
#else
    snprintf(full + n, sizeof(full) - n, "/Contents/x86_64-linux/%s.so", stem);
#endif
  }
  H.dl = dlopen(full, RTLD_NOW | RTLD_LOCAL);
  if (!H.dl) { snprintf(err, errsz, "dlopen failed: %s", dlerror()); return -1; }
  getFactory = (GetFactoryFn)dlsym(H.dl, "GetPluginFactory");
  if (!getFactory) { snprintf(err, errsz, "missing GetPluginFactory symbol"); close_binary(); return -1; }
  /* shortcut: macOS bundleEntry needs a CFBundleRef; macOS modules are untested here. */
  ModuleEntryFn entry = (ModuleEntryFn)dlsym(H.dl, "ModuleEntry");
  if (entry && !entry(H.dl)) { snprintf(err, errsz, "ModuleEntry failed"); close_binary(); return -1; }
  H.moduleInited = entry != nullptr;
#endif
  H.factory = getFactory();
  if (!H.factory) { snprintf(err, errsz, "no plugin factory"); close_binary(); return -1; }
  return 0;
}

static int class_count(void) { return H.factory ? (int)H.factory->countClasses() : 0; }

/* Fills `d` for index `i` when it is an audio module class; returns 0 on success. */
static int get_class(int i, ClassDesc *d) {
  memset(d, 0, sizeof(*d));
  PClassInfo2 i2;
  memset(&i2, 0, sizeof(i2));
  IPluginFactory2 *f2 = nullptr;
  if (H.factory->queryInterface(IPluginFactory2::iid(), (void **)&f2) == kResultOk && f2) {
    tresult r = f2->getClassInfo2(i, &i2);
    f2->release();
    if (r != kResultOk) return -1;
    if (strncmp(i2.category, "Audio Module Class", 32) != 0) return -1;
    memcpy(d->cid, i2.cid, 16);
    snprintf(d->name, sizeof(d->name), "%.63s", i2.name);
    snprintf(d->vendor, sizeof(d->vendor), "%.63s", i2.vendor);
    snprintf(d->version, sizeof(d->version), "%.63s", i2.version);
    snprintf(d->sub, sizeof(d->sub), "%.127s", i2.subCategories);
  } else {
    PClassInfo i1;
    memset(&i1, 0, sizeof(i1));
    if (H.factory->getClassInfo(i, &i1) != kResultOk) return -1;
    if (strncmp(i1.category, "Audio Module Class", 32) != 0) return -1;
    memcpy(d->cid, i1.cid, 16);
    snprintf(d->name, sizeof(d->name), "%.63s", i1.name);
  }
  if (!d->vendor[0]) {
    PFactoryInfo fi;
    memset(&fi, 0, sizeof(fi));
    if (H.factory->getFactoryInfo(&fi) == kResultOk) snprintf(d->vendor, sizeof(d->vendor), "%.63s", fi.vendor);
  }
  return 0;
}

static void print_desc(const ClassDesc *d) {
  char hex[33];
  cid_to_hex(d->cid, hex);
  putchar('{');
  print_key("id"); print_json_str(hex);
  putchar(','); print_key("name"); print_json_str(d->name);
  putchar(','); print_key("vendor"); print_json_str(d->vendor);
  putchar(','); print_key("version"); print_json_str(d->version);
  putchar(','); print_key("description"); print_json_str("");
  putchar(','); print_key("features"); putchar('[');
  const char *p = d->sub;
  int first = 1;
  while (*p) {
    const char *e = strchr(p, '|');
    size_t n = e ? (size_t)(e - p) : strlen(p);
    if (n > 0 && n < 64) {
      char tok[64];
      memcpy(tok, p, n);
      tok[n] = 0;
      if (!first) putchar(',');
      first = 0;
      print_json_str(tok);
    }
    if (!e) break;
    p = e + 1;
  }
  putchar(']');
  putchar('}');
}

/* ---- parameters ------------------------------------------------------------- */

static double to_plain(ParamID id, double norm) { return H.ctrl->normalizedParamToPlain(id, norm); }
static double to_norm(ParamID id, double plain) {
  double n = H.ctrl->plainParamToNormalized(id, plain);
  if (!(n >= 0)) n = 0;
  if (n > 1) n = 1;
  return n;
}

static void print_params(void) {
  putchar('[');
  int n = H.ctrl ? (int)H.ctrl->getParameterCount() : 0;
  int first = 1;
  for (int i = 0; i < n && i < 4096; i++) {
    ParameterInfo info;
    memset(&info, 0, sizeof(info));
    if (H.ctrl->getParameterInfo(i, info) != kResultOk) continue;
    if (!first) putchar(',');
    first = 0;
    char idbuf[32];
    snprintf(idbuf, sizeof(idbuf), "%u", (unsigned)info.id);
    putchar('{');
    print_key("id"); print_json_str(idbuf);
    putchar(','); print_key("name"); print_json_str16(info.title);
    putchar(','); print_key("module"); print_json_str("");
    printf(",\"min\":%.17g,\"max\":%.17g,\"default\":%.17g,\"current\":%.17g",
           to_plain(info.id, 0.0), to_plain(info.id, 1.0), to_plain(info.id, info.defaultNormalizedValue),
           to_plain(info.id, H.ctrl->getParamNormalized(info.id)));
    printf(",\"stepped\":%s,\"automatable\":%s,\"hidden\":%s,\"readonly\":%s",
           info.stepCount > 0 ? "true" : "false",
           (info.flags & kCanAutomate) ? "true" : "false",
           (info.flags & kIsHidden) ? "true" : "false",
           (info.flags & kIsReadOnly) ? "true" : "false");
    putchar(','); print_key("choices");
    if (info.stepCount > 0 && info.stepCount <= 16) {
      putchar('[');
      for (int s = 0; s <= info.stepCount; s++) {
        TChar txt[128] = {0};
        if (s) putchar(',');
        if (H.ctrl->getParamStringByValue(info.id, (double)s / (double)info.stepCount, txt) == kResultOk) print_json_str16(txt);
        else printf("%d", s);
      }
      putchar(']');
    } else fputs("null", stdout);
    putchar('}');
  }
  putchar(']');
}

/* ---- ports / layout ---------------------------------------------------------- */

static void print_bus_list(int dir, int main_idx) {
  putchar('[');
  if (main_idx >= 0) {
    BusInfo bi;
    memset(&bi, 0, sizeof(bi));
    if (H.comp->getBusInfo(kAudio, dir, main_idx, bi) == kResultOk) {
      putchar('{'); print_key("id"); printf("%d", main_idx);
      putchar(','); print_key("name"); print_json_str16(bi.name);
      printf(",\"channels\":%d,\"type\":", bi.channelCount);
      print_json_str(bi.channelCount == 1 ? "mono" : bi.channelCount == 2 ? "stereo" : "");
      putchar('}');
    }
  }
  putchar(']');
}

static void print_ports(void) {
  putchar('{');
  print_key("audioInputs"); print_bus_list(kInput, H.in_main);
  putchar(','); print_key("audioOutputs"); print_bus_list(kOutput, H.out_main);
  putchar(','); print_key("noteInputs"); printf("%d", H.ev_in);
  putchar(','); print_key("noteOutputs"); printf("%d", H.ev_out);
  putchar('}');
}

static void print_extensions(void) {
  printf("{\"params\":%s,\"state\":true,\"latency\":true,\"audioPorts\":true,\"notePorts\":%s,\"tail\":true,\"gui\":false,\"presetLoad\":false}",
         H.ctrl ? "true" : "false", (H.ev_in || H.ev_out) ? "true" : "false");
}

/* Same minimum layout as clap-host.c: at most one main audio bus per direction,
 * mono/stereo, at least one output. Aux (side-chain) buses stay inactive. */
static int check_layout(char *reason, size_t sz) {
  int mains[2] = {0, 0};
  for (int dir = 0; dir < 2; dir++) {
    int n = dir == kInput ? H.n_in_buses : H.n_out_buses;
    for (int i = 0; i < n; i++) {
      BusInfo bi;
      memset(&bi, 0, sizeof(bi));
      if (H.comp->getBusInfo(kAudio, dir, i, bi) != kResultOk) {
        snprintf(reason, sz, "unsupported audio port layout: failed to read port info");
        return -1;
      }
      if (bi.busType != kMain) continue;
      mains[dir]++;
      if (bi.channelCount < 1 || bi.channelCount > 2) {
        snprintf(reason, sz, "unsupported audio port layout: %s port has %d channels (only mono/stereo supported)",
                 dir == kInput ? "input" : "output", bi.channelCount);
        return -1;
      }
    }
  }
  if (mains[kInput] > 1) { snprintf(reason, sz, "unsupported audio port layout: %d input ports (at most 1 supported)", mains[kInput]); return -1; }
  if (mains[kOutput] > 1) { snprintf(reason, sz, "unsupported audio port layout: %d output ports (at most 1 supported)", mains[kOutput]); return -1; }
  if (mains[kOutput] < 1) { snprintf(reason, sz, "unsupported audio port layout: no audio output port"); return -1; }
  return 0;
}

static int main_bus(int dir, int n) {
  for (int i = 0; i < n; i++) {
    BusInfo bi;
    memset(&bi, 0, sizeof(bi));
    if (H.comp->getBusInfo(kAudio, dir, i, bi) == kResultOk && bi.busType == kMain) return i;
  }
  return -1;
}

static int ensure_buffers(uint32_t maxFrames) {
  if (maxFrames > MAX_FRAMES_CAP) maxFrames = MAX_FRAMES_CAP;
  if (maxFrames < 1) maxFrames = 1;
  if (H.inL && H.max_frames >= maxFrames) return 0;
  free(H.inL); free(H.inR); free(H.outL); free(H.outR);
  H.inL = H.inR = H.outL = H.outR = nullptr;
  H.max_frames = 0;
  size_t bytes = (size_t)maxFrames * sizeof(float);
  H.inL = (float *)malloc(bytes); H.inR = (float *)malloc(bytes);
  H.outL = (float *)malloc(bytes); H.outR = (float *)malloc(bytes);
  if (!H.events) H.events = (QEv *)malloc(sizeof(QEv) * MAX_EVENTS);
  if (!H.points) H.points = (PPoint *)malloc(sizeof(PPoint) * MAX_POINTS);
  if (!H.inL || !H.inR || !H.outL || !H.outR || !H.events || !H.points) {
    free(H.inL); free(H.inR); free(H.outL); free(H.outR);
    H.inL = H.inR = H.outL = H.outR = nullptr;
    return -1;
  }
  H.max_frames = maxFrames;
  return 0;
}

/* ---- ops --------------------------------------------------------------------- */

static int op_list(const JVal *req) {
  char err[256] = {0};
  const char *path = jstr(req, "path");
  char *p = path ? xstrdup(path) : NULL;
  if (!p) { write_err("BAD_REQUEST", "missing path"); return 0; }
  if (open_binary(p, err, sizeof(err)) != 0) { free(p); write_err("LOAD_FAILED", err); return 0; }
  free(p);
  int n = class_count();
  fputs("{\"ok\":true,\"plugins\":[", stdout);
  int first = 1;
  for (int i = 0; i < n && i < 256; i++) {
    ClassDesc d;
    if (get_class(i, &d) != 0) continue;
    if (!first) putchar(',');
    first = 0;
    print_desc(&d);
  }
  fputs("]}\n", stdout);
  fflush(stdout);
  close_binary();
  return 0;
}

static int op_init(const JVal *req) {
  char err[256] = {0};
  const char *path = jstr(req, "path");
  const char *pid = jstr(req, "plugin");
  char *p = path ? xstrdup(path) : NULL;
  if (!p) { write_err("BAD_REQUEST", "missing path"); return 0; }
  char *idcopy = pid ? xstrdup(pid) : NULL;
  close_binary();
  if (open_binary(p, err, sizeof(err)) != 0) { free(p); free(idcopy); write_err("LOAD_FAILED", err); return 0; }
  free(p);
  char want[16];
  int have_want = idcopy && *idcopy && hex_to_cid(idcopy, want) == 0;
  if (idcopy && *idcopy && !have_want) { free(idcopy); close_binary(); write_err("NOT_FOUND", "plugin id not found in binary"); return 0; }
  free(idcopy);
  int found = 0;
  int n = class_count();
  for (int i = 0; i < n && i < 256; i++) {
    ClassDesc d;
    if (get_class(i, &d) != 0) continue;
    if (!have_want || memcmp(d.cid, want, 16) == 0) { H.cls = d; found = 1; break; }
  }
  if (!found) { close_binary(); write_err("NOT_FOUND", "plugin id not found in binary"); return 0; }

  void *obj = nullptr;
  if (H.factory->createInstance(H.cls.cid, IComponent::iid(), &obj) != kResultOk || !obj) {
    close_binary(); write_err("LOAD_FAILED", "create_plugin failed"); return 0;
  }
  H.comp = (IComponent *)obj;
  if (H.comp->initialize(&g_app) != kResultOk) {
    close_binary(); write_err("LOAD_FAILED", "plugin init failed"); return 0;
  }
  H.compInit = true;
  obj = nullptr;
  if (H.comp->queryInterface(IAudioProcessor::iid(), &obj) != kResultOk || !obj) {
    close_binary(); write_err("LOAD_FAILED", "component has no IAudioProcessor"); return 0;
  }
  H.proc = (IAudioProcessor *)obj;
  /* Controller: either the component itself (single-component plugins) or a
   * separate class named by getControllerClassId. */
  obj = nullptr;
  if (H.comp->queryInterface(IEditController::iid(), &obj) == kResultOk && obj) {
    H.ctrl = (IEditController *)obj;
  } else {
    char ccid[16];
    memset(ccid, 0, sizeof(ccid));
    if (H.comp->getControllerClassId(ccid) == kResultOk) {
      obj = nullptr;
      if (H.factory->createInstance(ccid, IEditController::iid(), &obj) == kResultOk && obj) {
        H.ctrl = (IEditController *)obj;
        H.ctrlSeparate = true;
        if (H.ctrl->initialize(&g_app) != kResultOk) { H.ctrl->release(); H.ctrl = nullptr; H.ctrlSeparate = false; }
        else H.ctrlInit = true;
      }
    }
  }
  if (H.ctrl) {
    H.ctrl->setComponentHandler(&g_handler);
    /* shortcut: no IConnectionPoint wiring; separate controllers get the
     * component state only. Upgrade when a plugin needs the message link. */
    MemStream ms;
    if (H.comp->getState(&ms) == kResultOk) { ms.pos = 0; H.ctrl->setComponentState(&ms); }
    free(ms.buf);
    obj = nullptr;
    if (H.ctrl->queryInterface(IMidiMapping::iid(), &obj) == kResultOk) H.midi = (IMidiMapping *)obj;
  }
  H.n_in_buses = H.comp->getBusCount(kAudio, kInput);
  H.n_out_buses = H.comp->getBusCount(kAudio, kOutput);
  H.ev_in = H.comp->getBusCount(kEvent, kInput);
  H.ev_out = H.comp->getBusCount(kEvent, kOutput);
  if (H.n_in_buses > MAX_BUSES) H.n_in_buses = MAX_BUSES;
  if (H.n_out_buses > MAX_BUSES) H.n_out_buses = MAX_BUSES;
  H.in_main = main_bus(kInput, H.n_in_buses);
  H.out_main = main_bus(kOutput, H.n_out_buses);
  H.in_channels = H.out_channels = 0;
  for (int dir = 0; dir < 2; dir++) {
    int idx = dir == kInput ? H.in_main : H.out_main;
    BusInfo bi;
    memset(&bi, 0, sizeof(bi));
    if (idx >= 0 && H.comp->getBusInfo(kAudio, dir, idx, bi) == kResultOk && bi.channelCount >= 1 && bi.channelCount <= 2)
      (dir == kInput ? H.in_channels : H.out_channels) = (uint32_t)bi.channelCount;
  }
  H.clock = 0;
  H.noffs = 0;
  H.next_note_id = 0;
  for (int i = 0; i < 128; i++) H.last_note_id[i] = -1;
  H.tr_bpm = 120; H.tr_num = 4; H.tr_den = 4; H.tr_beats = H.tr_seconds = H.tr_bar_start = 0; H.tr_playing = false;
  int is_instrument = strstr(H.cls.sub, "Instrument") != NULL || H.in_main < 0;
  fputs("{\"ok\":true,\"plugin\":", stdout);
  print_desc(&H.cls);
  fputs(",\"kind\":", stdout);
  print_json_str(is_instrument ? "instrument" : "effect");
  fputs(",\"params\":", stdout); print_params();
  fputs(",\"ports\":", stdout); print_ports();
  fputs(",\"extensions\":", stdout); print_extensions();
  printf(",\"latency\":%u,\"maxFrames\":%u,\"minFrames\":1}\n", H.last_latency, H.max_frames);
  fflush(stdout);
  return 0;
}

static int op_activate(const JVal *req) {
  if (!H.comp || !H.proc) { write_err("NOT_LOADED", "no plugin loaded"); return 0; }
  char layout_err[256] = {0};
  if (check_layout(layout_err, sizeof(layout_err)) != 0) { write_err("UNSUPPORTED", layout_err); return 0; }
  double sr = jnum(req, "sampleRate", 48000);
  uint32_t maxFrames = (uint32_t)jnum(req, "maxFrames", 256);
  if (!(sr > 0) || sr > 768000) { write_err("BAD_REQUEST", "invalid sample rate"); return 0; }
  if (maxFrames < 1) maxFrames = 1;
  if (maxFrames > MAX_FRAMES_CAP) maxFrames = MAX_FRAMES_CAP;
  if (H.processing) { H.proc->setProcessing(0); H.processing = 0; }
  if (H.active) { H.comp->setActive(0); H.active = 0; }
  if (ensure_buffers(maxFrames) != 0) { write_err("OOM", "buffer allocation failed"); return 0; }
  H.sample_rate = sr;
  /* Main buses take the plugin's own width; aux buses keep their arrangement and stay inactive. */
  SpeakerArrangement ins[MAX_BUSES], outs[MAX_BUSES];
  for (int i = 0; i < H.n_in_buses; i++) {
    ins[i] = 0;
    if (i == H.in_main) ins[i] = H.in_channels == 1 ? kSpeakerMono : kSpeakerStereo;
    else H.proc->getBusArrangement(kInput, i, ins[i]);
  }
  for (int i = 0; i < H.n_out_buses; i++) {
    outs[i] = 0;
    if (i == H.out_main) outs[i] = H.out_channels == 1 ? kSpeakerMono : kSpeakerStereo;
    else H.proc->getBusArrangement(kOutput, i, outs[i]);
  }
  H.proc->setBusArrangements(H.n_in_buses ? ins : nullptr, H.n_in_buses, outs, H.n_out_buses); /* plugin may refuse; width re-read below */
  for (int dir = 0; dir < 2; dir++) {
    int n = dir == kInput ? H.n_in_buses : H.n_out_buses;
    int mainIdx = dir == kInput ? H.in_main : H.out_main;
    for (int i = 0; i < n; i++) H.comp->activateBus(kAudio, dir, i, i == mainIdx);
  }
  for (int i = 0; i < H.ev_in; i++) H.comp->activateBus(kEvent, kInput, i, 1);
  ProcessSetup setup;
  setup.processMode = kOffline;
  setup.symbolicSampleSize = kSample32;
  setup.maxSamplesPerBlock = (int32_t)maxFrames;
  setup.sampleRate = sr;
  if (H.proc->canProcessSampleSize(kSample32) != kResultOk) { write_err("ACTIVATE_FAILED", "plugin activate failed"); return 0; }
  if (H.proc->setupProcessing(setup) != kResultOk) { write_err("ACTIVATE_FAILED", "plugin activate failed"); return 0; }
  if (H.comp->setActive(1) != kResultOk) { write_err("ACTIVATE_FAILED", "plugin activate failed"); return 0; }
  H.active = 1;
  if (H.proc->setProcessing(1) != kResultOk) {
    H.comp->setActive(0);
    H.active = 0;
    write_err("ACTIVATE_FAILED", "start_processing failed");
    return 0;
  }
  H.processing = 1;
  H.last_latency = H.proc->getLatencySamples();
  printf("{\"ok\":true,\"latency\":%u,\"maxFrames\":%u}\n", H.last_latency, maxFrames);
  fflush(stdout);
  return 0;
}

static int op_deactivate(void) {
  if (H.comp && H.active) {
    if (H.processing) { H.proc->setProcessing(0); H.processing = 0; }
    H.comp->setActive(0);
    H.active = 0;
  }
  write_json("{\"ok\":true}");
  return 0;
}

/* VST3 has no reset(): flush state by cycling the active/processing flags. */
static int op_reset(void) {
  if (H.comp && H.active) {
    if (H.processing) H.proc->setProcessing(0);
    H.comp->setActive(0);
    H.comp->setActive(1);
    H.processing = H.proc->setProcessing(1) == kResultOk;
  }
  H.noffs = 0;
  for (int i = 0; i < 128; i++) H.last_note_id[i] = -1;
  write_json("{\"ok\":true}");
  return 0;
}

static int add_point(int *npp, ParamID id, int off, double v) {
  if (*npp >= MAX_POINTS) return -1;
  PPoint *pt = &H.points[*npp];
  pt->id = id; pt->off = off; pt->v = v; pt->seq = *npp;
  (*npp)++;
  return 0;
}
static int pp_cmp(const void *a, const void *b) {
  const PPoint *x = (const PPoint *)a, *y = (const PPoint *)b;
  if (x->id != y->id) return x->id < y->id ? -1 : 1;
  if (x->off != y->off) return x->off < y->off ? -1 : 1;
  return x->seq < y->seq ? -1 : x->seq > y->seq ? 1 : 0;
}
static int qev_cmp(const void *a, const void *b) {
  const QEv *x = (const QEv *)a, *y = (const QEv *)b;
  if (x->ev.sampleOffset != y->ev.sampleOffset) return x->ev.sampleOffset < y->ev.sampleOffset ? -1 : 1;
  return x->seq < y->seq ? -1 : x->seq > y->seq ? 1 : 0;
}

static QEv *new_event(int *nev, int off, uint16_t type) {
  if (*nev >= MAX_EVENTS) return nullptr;
  QEv *q = &H.events[*nev];
  memset(q, 0, sizeof(*q));
  q->seq = *nev;
  q->ev.sampleOffset = off;
  q->ev.type = type;
  (*nev)++;
  return q;
}

static void drain(uint32_t len) {
  if (len <= (size_t)MAX_FRAMES_CAP * 8) {
    char *tmp = (char *)malloc(len ? len : 1);
    if (tmp) { read_exact(tmp, len); free(tmp); }
  }
}

static int op_process(const JVal *req) {
  if (!H.proc || !H.active) { write_err("NOT_ACTIVE", "plugin not active"); return 0; }
  uint32_t frames = (uint32_t)jnum(req, "frames", 0);
  if (frames < 1 || frames > H.max_frames || frames > MAX_FRAMES_CAP) {
    uint32_t len = 0;
    if (read_exact(&len, 4) == 0) drain(len);
    write_err("BAD_REQUEST", "invalid frame count");
    return 0;
  }
  uint32_t len = 0;
  if (read_exact(&len, 4) != 0) return -1;
  if (len != frames * 8) { drain(len); write_err("BAD_REQUEST", "bad audio frame length"); return 0; }
  if (read_exact(H.inL, (size_t)frames * 4) != 0) return -1;
  if (read_exact(H.inR, (size_t)frames * 4) != 0) return -1;

  JVal *params = jget(req, "params");
  JVal *evs = jget(req, "events");
  JVal *param_events = jget(req, "paramEvents");
  int incoming = (evs ? evs->n : 0) + (params ? params->n : 0) + (param_events ? param_events->n : 0);
  if (incoming > MAX_REQUEST_EVENTS) { write_err("PLUGIN_EVENT_LIMIT", "too many input events in process request"); return 0; }

  int nev = 0, npp = 0;
  int64_t block_start = H.clock, block_end = block_start + frames;
  if (params && params->type == J_ARR && H.ctrl) {
    for (int i = 0; i < params->n; i++) {
      JVal *p = params->items[i];
      if (!p || p->type != J_OBJ) continue;
      double pid = jnum(p, "id", -1);
      if (pid >= 0) add_point(&npp, (ParamID)pid, 0, to_norm((ParamID)pid, jnum(p, "value", 0)));
    }
  }
  /* Pending note-offs due in this block first. */
  int keep = 0;
  for (int i = 0; i < H.noffs; i++) {
    PendingOff *po = &H.offs[i];
    if (po->time < block_end) {
      int64_t t = po->time - block_start;
      if (t < 0) t = 0;
      QEv *q = new_event(&nev, (int)t, kNoteOffEvent);
      if (q) { q->ev.noteOff.pitch = po->key; q->ev.noteOff.noteId = po->note_id; }
    } else H.offs[keep++] = *po;
  }
  H.noffs = keep;

  if (evs && evs->type == J_ARR) {
    for (int i = 0; i < evs->n; i++) {
      JVal *e = evs->items[i];
      if (!e || e->type != J_OBJ) continue;
      double off = jnum(e, "offset", 0);
      if (off < 0) off = 0;
      if (off >= frames) off = frames - 1;
      const char *type = jstr(e, "type");
      const int isCc = (type && strcmp(type, "cc") == 0) || jget(e, "cc") != NULL;
      const int isBend = (type && strcmp(type, "pitch_bend") == 0) || jget(e, "pitchBend") != NULL;
      if (isCc || isBend) {
        /* VST3 has no raw MIDI input: route through IMidiMapping to a parameter. */
        int16_t ctrlNo;
        double norm;
        if (isCc) {
          double cc = jnum(e, "cc", 0), val = jnum(e, "value", 0);
          if (cc < 0) cc = 0; if (cc > 127) cc = 127;
          if (val < 0) val = 0; if (val > 127) val = 127;
          ctrlNo = (int16_t)cc; norm = val / 127.0;
        } else {
          double semis = jnum(e, "pitchBend", 0);
          if (semis < -12) semis = -12; if (semis > 12) semis = 12;
          ctrlNo = kCtrlPitchBend; norm = (semis + 12.0) / 24.0;
        }
        ParamID pid = 0;
        if (H.midi && H.midi->getMidiControllerAssignment(0, 0, ctrlNo, pid) == kResultOk) add_point(&npp, pid, (int)off, norm);
        continue;
      }
      const char *xname = jstr(e, "noteExpr");
      if (xname) {
        int xkey = (int)jnum(e, "pitch", 60);
        if (xkey < 0) xkey = 0;
        if (xkey > 127) xkey = 127;
        double xv = jnum(e, "value", 0);
        uint32_t xid;
        double nv;
        bool pressure = false;
        if (strcmp(xname, "tuning") == 0) { xid = kTuningTypeID; if (xv < -120) xv = -120; if (xv > 120) xv = 120; nv = (xv + 120.0) / 240.0; }
        else if (strcmp(xname, "pan") == 0) { xid = kPanTypeID; if (xv < -1) xv = -1; if (xv > 1) xv = 1; nv = (xv + 1.0) * 0.5; }
        else if (strcmp(xname, "pressure") == 0) { xid = 0; pressure = true; if (xv < 0) xv = 0; if (xv > 1) xv = 1; nv = xv; }
        else if (strcmp(xname, "brightness") == 0) { xid = kBrightnessTypeID; if (xv < 0) xv = 0; if (xv > 1) xv = 1; nv = xv; }
        else if (strcmp(xname, "volume") == 0) { xid = kVolumeTypeID; if (xv < 0) xv = 0; if (xv > 4) xv = 4; nv = xv / 4.0; }
        else { write_err("BAD_REQUEST", "unknown note expression"); return 0; }
        if (pressure) {
          QEv *q = new_event(&nev, (int)off, kPolyPressureEvent);
          if (q) { q->ev.polyPressure.pitch = (int16_t)xkey; q->ev.polyPressure.pressure = (float)nv; q->ev.polyPressure.noteId = H.last_note_id[xkey]; }
        } else {
          QEv *q = new_event(&nev, (int)off, kNoteExpressionValueEvent);
          if (q) { q->ev.noteExpressionValue.typeId = xid; q->ev.noteExpressionValue.noteId = H.last_note_id[xkey]; q->ev.noteExpressionValue.value = nv; }
        }
        continue;
      }
      int key = (int)jnum(e, "pitch", 60);
      if (key < 0) key = 0;
      if (key > 127) key = 127;
      double vel = jnum(e, "velocity", 100) / 127.0;
      if (vel < 0) vel = 0;
      if (vel > 1) vel = 1;
      int is_off = (type && strcmp(type, "note_off") == 0) || jnum(e, "kind", 0) == 1;
      int32_t note_id;
      if (is_off) note_id = H.last_note_id[key] >= 0 ? H.last_note_id[key] : H.next_note_id++;
      else { note_id = H.next_note_id++; H.last_note_id[key] = note_id; }
      QEv *q = new_event(&nev, (int)off, is_off ? kNoteOffEvent : kNoteOnEvent);
      if (!q) continue;
      if (is_off) {
        q->ev.noteOff.pitch = (int16_t)key; q->ev.noteOff.velocity = (float)vel; q->ev.noteOff.noteId = note_id;
        continue;
      }
      q->ev.noteOn.pitch = (int16_t)key; q->ev.noteOn.velocity = (float)vel; q->ev.noteOn.noteId = note_id;
      double dur = jnum(e, "durationFrames", -1);
      if (dur >= 0) {
        double max_dur = (H.sample_rate > 0 ? H.sample_rate : 48000.0) * MAX_NOTE_DURATION_SECONDS;
        if (!isfinite(dur) || dur > max_dur) { write_err("BAD_REQUEST", "note duration exceeds render limit"); return 0; }
        int64_t abs_time = (int64_t)llround((double)block_start + off + dur);
        if (abs_time < block_end) {
          int64_t t = abs_time - block_start;
          if (t < 0) t = 0;
          if (t >= (int64_t)frames) t = (int64_t)frames - 1;
          QEv *o = new_event(&nev, (int)t, kNoteOffEvent);
          if (o) { o->ev.noteOff.pitch = (int16_t)key; o->ev.noteOff.noteId = note_id; }
        } else {
          if (H.noffs >= MAX_PENDING_OFFS) { write_err("PLUGIN_EVENT_LIMIT", "too many outstanding note-offs"); return 0; }
          H.offs[H.noffs].time = abs_time; H.offs[H.noffs].key = (int16_t)key; H.offs[H.noffs].note_id = note_id;
          H.noffs++;
        }
      }
    }
  }
  if (param_events && param_events->type == J_ARR && H.ctrl) {
    for (int i = 0; i < param_events->n; i++) {
      JVal *p = param_events->items[i];
      if (!p || p->type != J_OBJ) continue;
      double pid = jnum(p, "id", -1), off = jnum(p, "offset", 0);
      if (pid < 0) continue;
      if (!(off >= 0)) off = 0;
      if (off >= (double)frames) off = (double)frames - 1.0;
      if (add_point(&npp, (ParamID)pid, (int)llround(off), to_norm((ParamID)pid, jnum(p, "value", 0))) != 0) {
        write_err("BAD_REQUEST", "too many events in block");
        return 0;
      }
    }
  }
  if (nev > 1) qsort(H.events, (size_t)nev, sizeof(QEv), qev_cmp);
  if (npp > 1) qsort(H.points, (size_t)npp, sizeof(PPoint), pp_cmp);
  /* Group sorted points into one queue per parameter. */
  g_in_changes.nq = 0;
  g_in_changes.isOut = false;
  for (int i = 0; i < npp;) {
    int j = i;
    while (j < npp && H.points[j].id == H.points[i].id) j++;
    if (g_in_changes.nq >= MAX_QUEUES) { write_err("PLUGIN_EVENT_LIMIT", "too many parameters in block"); return 0; }
    PQueue *q = &g_in_changes.queues[g_in_changes.nq++];
    q->id = H.points[i].id; q->pts = &H.points[i]; q->n = j - i;
    i = j;
  }
  g_out_changes.isOut = true;
  g_in_events.evs = H.events; g_in_events.count = nev;
  g_out_events.evs = H.events; g_out_events.count = 0;

  JVal *trReq = jget(req, "transport");
  if (trReq && trReq->type == J_OBJ) {
    double bpmVal = jnum(trReq, "bpm", 0);
    if (bpmVal > 0) H.tr_bpm = bpmVal;
    H.tr_beats = jnum(trReq, "songPosBeats", 0);
    H.tr_seconds = jnum(trReq, "songPosSeconds", 0);
    H.tr_bar_start = jnum(trReq, "barStartBeats", 0);
    double tn = jnum(trReq, "tsigNum", 0), td = jnum(trReq, "tsigDenom", 0);
    if (tn > 0 && td > 0) { H.tr_num = (int)tn; H.tr_den = (int)td; }
    H.tr_playing = jbool(trReq, "playing", 0) != 0;
  }
  ProcessContext ctx;
  memset(&ctx, 0, sizeof(ctx));
  ctx.state = kTempoValid | kTimeSigValid | kProjectTimeMusicValid | kBarPositionValid | kContTimeValid |
              (H.tr_playing ? kPlaying : 0u);
  ctx.sampleRate = H.sample_rate;
  ctx.projectTimeSamples = (int64_t)llround(H.tr_seconds * H.sample_rate);
  ctx.continousTimeSamples = block_start;
  ctx.projectTimeMusic = H.tr_beats;
  ctx.barPositionMusic = H.tr_bar_start;
  ctx.tempo = H.tr_bpm;
  ctx.timeSigNumerator = H.tr_num;
  ctx.timeSigDenominator = H.tr_den;

  H.in_ptrs[0] = H.inL; H.in_ptrs[1] = H.inR;
  H.out_ptrs[0] = H.outL; H.out_ptrs[1] = H.outR;
  memset(H.outL, 0, (size_t)frames * 4);
  memset(H.outR, 0, (size_t)frames * 4);
  AudioBusBuffers ib[MAX_BUSES], ob[MAX_BUSES];
  memset(ib, 0, sizeof(ib));
  memset(ob, 0, sizeof(ob));
  if (H.in_main >= 0) { ib[H.in_main].numChannels = (int32_t)H.in_channels; ib[H.in_main].channelBuffers32 = H.in_ptrs; }
  if (H.out_main >= 0) { ob[H.out_main].numChannels = (int32_t)H.out_channels; ob[H.out_main].channelBuffers32 = H.out_ptrs; }

  ProcessData pd;
  memset(&pd, 0, sizeof(pd));
  pd.processMode = kOffline;
  pd.symbolicSampleSize = kSample32;
  pd.numSamples = (int32_t)frames;
  pd.numInputs = H.n_in_buses;
  pd.numOutputs = H.n_out_buses;
  pd.inputs = H.n_in_buses ? ib : nullptr;
  pd.outputs = ob;
  pd.inputParameterChanges = &g_in_changes;
  pd.outputParameterChanges = &g_out_changes;
  pd.inputEvents = &g_in_events;
  pd.outputEvents = &g_out_events;
  pd.processContext = &ctx;

  tresult st = H.proc->process(pd);
  H.clock += frames;
  if (st != kResultOk) { write_err("PROCESS_FAILED", "plugin process returned error"); return 0; }
  /* Mirror the last value of each queue into the controller (after process, so a
   * single-component plugin sharing state cannot apply it before its offset) so
   * params/get_param read back what was sent. */
  for (int k = 0; H.ctrl && k < g_in_changes.nq; k++) {
    PQueue *q = &g_in_changes.queues[k];
    H.ctrl->setParamNormalized(q->id, q->pts[q->n - 1].v);
  }
  if (H.out_channels == 1) memcpy(H.outR, H.outL, (size_t)frames * 4);
  fputs("{\"ok\":true}\n", stdout);
  uint32_t olen = frames * 8;
  fwrite(&olen, 4, 1, stdout);
  fwrite(H.outL, 4, frames, stdout);
  fwrite(H.outR, 4, frames, stdout);
  fflush(stdout);
  return 0;
}

static int op_params(void) {
  if (!H.comp) { write_err("NOT_LOADED", "no plugin loaded"); return 0; }
  fputs("{\"ok\":true,\"params\":", stdout);
  print_params();
  printf(",\"latency\":%u,\"extensions\":", H.proc && H.active ? H.proc->getLatencySamples() : H.last_latency);
  print_extensions();
  fputs("}\n", stdout);
  fflush(stdout);
  return 0;
}

static int op_get_param(const JVal *req) {
  if (!H.ctrl) { write_err("UNSUPPORTED", "no params extension"); return 0; }
  double pid = jnum(req, "id", -1);
  if (pid < 0) { write_err("NOT_FOUND", "unknown param id"); return 0; }
  printf("{\"ok\":true,\"value\":%.17g}\n", to_plain((ParamID)pid, H.ctrl->getParamNormalized((ParamID)pid)));
  fflush(stdout);
  return 0;
}

/* Immediate set: the controller is updated now and the processor receives the
 * value as a parameter change on the next `process` (sent by the client). */
static int op_set_param(const JVal *req) {
  if (!H.ctrl) { write_err("UNSUPPORTED", "no params extension"); return 0; }
  double pid = jnum(req, "id", -1);
  if (pid < 0 || H.ctrl->setParamNormalized((ParamID)pid, to_norm((ParamID)pid, jnum(req, "value", 0))) != kResultOk) {
    write_err("NOT_FOUND", "unknown param id or set failed");
    return 0;
  }
  printf("{\"ok\":true,\"value\":%.17g}\n", to_plain((ParamID)pid, H.ctrl->getParamNormalized((ParamID)pid)));
  fflush(stdout);
  return 0;
}

static int op_save_state(const JVal *req) {
  if (!H.comp) { write_err("UNSUPPORTED", "no state extension"); return 0; }
  const char *file = jstr(req, "file");
  MemStream m;
  if (H.comp->getState(&m) != kResultOk || m.err) {
    free(m.buf);
    write_err("STATE_FAILED", "plugin state save failed");
    return 0;
  }
  size_t bytes = m.len;
  if (bytes <= STATE_INLINE_MAX) {
    size_t blen = 0;
    char *b64 = b64encode(m.buf, m.len, &blen);
    free(m.buf);
    if (!b64) { write_err("OOM", "state encode failed"); return 0; }
    fputs("{\"ok\":true,\"state\":\"", stdout);
    fwrite(b64, 1, blen, stdout);
    printf("\",\"bytes\":%zu}\n", bytes);
    fflush(stdout);
    free(b64);
    return 0;
  }
  FILE *f = file ? open_state_file(file, "wb") : NULL;
  if (!f) {
    free(m.buf);
    write_err("STATE_TOO_LARGE", "state exceeds inline limit and no state file channel is available");
    return 0;
  }
  int ok = fwrite(m.buf, 1, bytes, f) == bytes;
  ok = (fclose(f) == 0) && ok;
  free(m.buf);
  if (!ok) { write_err("STATE_FAILED", "state file write failed"); return 0; }
  printf("{\"ok\":true,\"stateFile\":\"%s\",\"bytes\":%zu}\n", file, bytes);
  fflush(stdout);
  return 0;
}

static int op_load_state(const JVal *req) {
  if (!H.comp) { write_err("UNSUPPORTED", "no state extension"); return 0; }
  const char *b64 = jstr(req, "state");
  const char *file = jstr(req, "file");
  uint8_t *raw = NULL;
  size_t rawlen = 0;
  if (file) {
    FILE *f = open_state_file(file, "rb");
    if (!f) { write_err("BAD_REQUEST", "state file unavailable"); return 0; }
    long sz = -1;
    if (fseek(f, 0, SEEK_END) == 0) sz = ftell(f);
    if (sz < 0 || fseek(f, 0, SEEK_SET) != 0) { fclose(f); write_err("STATE_FAILED", "state file unreadable"); return 0; }
    if ((unsigned long)sz > MAX_STATE) { fclose(f); write_err("STATE_TOO_LARGE", "state exceeds 64 MiB"); return 0; }
    rawlen = (size_t)sz;
    raw = (uint8_t *)malloc(rawlen ? rawlen : 1);
    if (!raw) { fclose(f); write_err("OOM", "state buffer allocation failed"); return 0; }
    size_t got = fread(raw, 1, rawlen, f);
    fclose(f);
    if (got != rawlen) { free(raw); write_err("STATE_FAILED", "state file short read"); return 0; }
  } else {
    if (!b64) { write_err("BAD_REQUEST", "missing state"); return 0; }
    size_t n = strlen(b64);
    if (n > MAX_STATE_B64) { write_err("BAD_REQUEST", "state too large for inline transfer"); return 0; }
    raw = b64decode(b64, n, &rawlen);
    if (!raw) { write_err("BAD_REQUEST", "invalid base64"); return 0; }
  }
  MemStream m;
  m.buf = raw; m.len = rawlen; m.cap = rawlen;
  int ok = H.comp->setState(&m) == kResultOk && m.pos == m.len;
  if (ok && H.ctrl) { m.pos = 0; H.ctrl->setComponentState(&m); }
  free(raw);
  if (!ok) { write_err("STATE_FAILED", "plugin state load failed"); return 0; }
  write_json("{\"ok\":true}");
  return 0;
}

int main(void) {
#ifdef _WIN32
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
#ifdef _MSC_VER
  _set_abort_behavior(0, _WRITE_ABORT_MSG | _CALL_REPORTFAULT);
#endif
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  init_state_dir();
  setvbuf(stdout, NULL, _IOFBF, 65536);
  char *line = NULL;
  size_t cap = 0;
  for (;;) {
    errno = 0;
    ssize_t n = read_line(&line, &cap);
    if (n == -1) break;
    if (n == -2) { write_err("BAD_REQUEST", "line too long"); continue; }
    if (n == 0) continue;
    if (cap > 65536 && n <= 65536) {
      char *nb = (char *)realloc(line, 65536);
      if (nb) { line = nb; cap = 65536; }
    }
    arena_pos = 0;
    const char *p = line, *end = line + n;
    JVal *req = parse_value(&p, end, 0);
    skip_ws(&p, end);
    if (!req || req->type != J_OBJ || p != end) { jfree(req); write_err("BAD_REQUEST", "invalid JSON"); continue; }
    const char *op = jstr(req, "op");
    if (!op) { jfree(req); write_err("BAD_REQUEST", "missing op"); continue; }
    if (strcmp(op, "process") == 0) {
      int r = op_process(req);
      jfree(req);
      if (r != 0) break;
      continue;
    }
    if (strcmp(op, "list") == 0) op_list(req);
    else if (strcmp(op, "init") == 0) op_init(req);
    else if (strcmp(op, "activate") == 0) op_activate(req);
    else if (strcmp(op, "deactivate") == 0) op_deactivate();
    else if (strcmp(op, "reset") == 0) op_reset();
    else if (strcmp(op, "params") == 0) op_params();
    else if (strcmp(op, "get_param") == 0) op_get_param(req);
    else if (strcmp(op, "set_param") == 0) op_set_param(req);
    else if (strcmp(op, "save_state") == 0) op_save_state(req);
    else if (strcmp(op, "load_state") == 0) op_load_state(req);
    else if (strcmp(op, "list_presets") == 0) write_json("{\"ok\":true,\"supported\":false,\"presets\":[]}");
    else if (strcmp(op, "load_preset") == 0) write_err("UNSUPPORTED", "no preset-load extension");
    else if (strcmp(op, "ping") == 0) write_json("{\"ok\":true,\"pong\":true}");
    else if (strcmp(op, "quit") == 0) {
      close_binary();
      write_json("{\"ok\":true}");
      jfree(req);
      break;
    } else write_err("UNKNOWN_OP", "unknown op");
    jfree(req);
  }
  close_binary();
  free(line);
  free(state_dir);
  return 0;
}
