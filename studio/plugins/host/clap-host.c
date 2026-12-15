/* clap-host.c — minimal out-of-process CLAP host worker for Soundloop.
 * Protocol on stdin/stdout: newline-delimited JSON control messages; audio for
 * `process` is a length-prefixed binary frame (4-byte LE byte count, n LE
 * float32 L then n LE float32 R) directly before/after the JSON line.
 * Build (POSIX):   gcc -O2 -o clap-host clap-host.c -ldl -lpthread -lm
 * Build (Windows): cl /O2 /Ivendor/clap host/clap-host.c /Fe:clap-host.exe
 */
#ifdef _WIN32
#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <stddef.h>
#ifdef _MSC_VER
typedef ptrdiff_t ssize_t;
#endif
#else
#define _GNU_SOURCE
#include <dlfcn.h>
#endif
#include <errno.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clap/clap.h"

static char *xstrdup(const char *s) {
  if (!s) return NULL;
  size_t n = strlen(s) + 1;
  char *p = malloc(n);
  if (p) memcpy(p, s, n);
  return p;
}

/* State: up to 64 MiB raw. States <= STATE_INLINE_MAX travel base64 inside the
 * JSON control line (so MAX_LINE stays small and read_line never balloons);
 * larger ones move as binary files in SOUNDLOOP_STATE_DIR (see op_*_state). */
#define MAX_STATE (64u * 1024u * 1024u)
#define STATE_INLINE_MAX (256u * 1024u)
#define MAX_STATE_B64 (4u * ((STATE_INLINE_MAX + 2u) / 3u))
#define MAX_LINE (MAX_STATE_B64 + 64u * 1024u)
#define MAX_IN_BUSES 2   /* main + optional sidechain */
#define MAX_OUT_BUSES 8
#define MAX_PENDING_OFFS 4096
/* Reserve room for all pending offs plus on/off pairs for a full request. */
#define MAX_REQUEST_EVENTS 1024
#define MAX_EVENTS (MAX_PENDING_OFFS + 2 * MAX_REQUEST_EVENTS)
#define MAX_FRAMES_CAP 65536
#define MAX_NOTE_DURATION_SECONDS 600.0
#define ARENA_SIZE (512u * 1024u)
#define MAX_DEPTH 16

/* ---- bounded arena JSON parser ------------------------------------------- */

typedef enum { J_NULL, J_BOOL, J_NUM, J_STR, J_ARR, J_OBJ } JType;
typedef struct JVal {
  JType type;
  double num;
  int b;
  char *str;
  size_t len;
  struct JVal **items;
  int n;
  char **keys;
  struct JVal **vals;
  int nkv;
} JVal;

static char arena[ARENA_SIZE];
static size_t arena_pos;

static void *aalloc(size_t n) {
  n = (n + 7u) & ~(size_t)7u;
  if (arena_pos + n > ARENA_SIZE) return NULL;
  void *p = arena + arena_pos;
  arena_pos += n;
  memset(p, 0, n);
  return p;
}

static void skip_ws(const char **p, const char *end) {
  while (*p < end && (**p == ' ' || **p == '\t' || **p == '\r' || **p == '\n')) (*p)++;
}

static int valid_utf8(const unsigned char *s, size_t n) {
  for (size_t i = 0; i < n; ) {
    unsigned char c = s[i];
    if (c < 0x80) { i++; continue; }
    size_t need;
    uint32_t cp;
    if ((c & 0xE0) == 0xC0) { need = 1; cp = c & 0x1F; }
    else if ((c & 0xF0) == 0xE0) { need = 2; cp = c & 0x0F; }
    else if ((c & 0xF8) == 0xF0) { need = 3; cp = c & 0x07; }
    else return 0;
    if (i + need >= n) return 0;
    for (size_t k = 1; k <= need; k++) {
      unsigned char cc = s[i + k];
      if ((cc & 0xC0) != 0x80) return 0;
      cp = (cp << 6) | (cc & 0x3F);
    }
    if ((need == 1 && cp < 0x80) || (need == 2 && cp < 0x800) ||
        (need == 3 && cp < 0x10000) || cp > 0x10FFFF ||
        (cp >= 0xD800 && cp <= 0xDFFF)) return 0;
    i += need + 1;
  }
  return 1;
}

static char *parse_string_raw(const char **p, const char *end, size_t *out_len) {
  if (*p >= end || **p != '"') return NULL;
  (*p)++;
  size_t cap = 64, n = 0;
  char *s = malloc(cap);
  if (!s) return NULL;
  while (*p < end) {
    char c = *(*p)++;
    if (c == '"') {
      if (!valid_utf8((const unsigned char *)s, n)) { free(s); return NULL; }
      s[n] = 0;
      *out_len = n;
      return s;
    }
    if (c == '\\') {
      if (*p >= end) { free(s); return NULL; }
      char e = *(*p)++;
      switch (e) {
        case '"': c = '"'; break;
        case '\\': c = '\\'; break;
        case '/': c = '/'; break;
        case 'b': c = '\b'; break;
        case 'f': c = '\f'; break;
        case 'n': c = '\n'; break;
        case 'r': c = '\r'; break;
        case 't': c = '\t'; break;
        case 'u': {
          if (end - *p < 4) { free(s); return NULL; }
          unsigned v = 0;
          for (int i = 0; i < 4; i++) {
            char h = (*p)[i];
            unsigned d;
            if (h >= '0' && h <= '9') d = (unsigned)(h - '0');
            else if (h >= 'a' && h <= 'f') d = (unsigned)(h - 'a' + 10);
            else if (h >= 'A' && h <= 'F') d = (unsigned)(h - 'A' + 10);
            else { free(s); return NULL; }
            v = (v << 4) | d;
          }
          *p += 4;
          c = v < 0x80 ? (char)v : '?'; /* ponytail: non-ASCII escapes -> '?' */
          break;
        }
        default: free(s); return NULL;
      }
    } else if ((unsigned char)c < 0x20) {
      free(s); return NULL;
    }
    if (n + 1 >= cap) {
      if (cap >= MAX_LINE) { free(s); return NULL; }
      size_t nc = cap * 2;
      if (nc > MAX_LINE) nc = MAX_LINE;
      char *ns = realloc(s, nc);
      if (!ns) { free(s); return NULL; }
      s = ns;
      cap = nc;
    }
    s[n++] = c;
  }
  free(s);
  return NULL;
}

static JVal *parse_value(const char **p, const char *end, int depth);
static void jfree(JVal *j);

static JVal *parse_number(const char **p, const char *end) {
  const char *s = *p;
  char *endp = NULL;
  /* copy bounded token for strtod */
  size_t len = 0;
  while (s + len < end && len < 64 &&
         ((s[len] >= '0' && s[len] <= '9') || s[len] == '-' || s[len] == '+' ||
          s[len] == '.' || s[len] == 'e' || s[len] == 'E'))
    len++;
  if (len == 0 || len >= 64) return NULL;
  char buf[64];
  memcpy(buf, s, len);
  buf[len] = 0;
  double v = strtod(buf, &endp);
  if (endp != buf + len) return NULL;
  if (!isfinite(v)) return NULL;
  JVal *j = aalloc(sizeof(JVal));
  if (!j) return NULL;
  j->type = J_NUM;
  j->num = v;
  *p = s + len;
  return j;
}

static JVal *parse_value(const char **p, const char *end, int depth) {
  if (depth > MAX_DEPTH) return NULL;
  skip_ws(p, end);
  if (*p >= end) return NULL;
  char c = **p;
  if (c == '{') {
    (*p)++;
    JVal *j = aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_OBJ;
    int cap = 8;
    j->keys = malloc(sizeof(char *) * (size_t)cap);
    j->vals = malloc(sizeof(JVal *) * (size_t)cap);
    if (!j->keys || !j->vals) { free(j->keys); free(j->vals); return NULL; }
    skip_ws(p, end);
    if (*p < end && **p == '}') { (*p)++; return j; }
    for (;;) {
      skip_ws(p, end);
      size_t klen = 0;
      char *key = parse_string_raw(p, end, &klen);
      if (!key) goto fail_obj;
      skip_ws(p, end);
      if (*p >= end || **p != ':') { free(key); goto fail_obj; }
      (*p)++;
      JVal *v = parse_value(p, end, depth + 1);
      if (!v) { free(key); goto fail_obj; }
      if (j->nkv == cap) {
        if (cap >= 1024) { free(key); jfree(v); goto fail_obj; }
        cap *= 2;
        char **nk = realloc(j->keys, sizeof(char *) * (size_t)cap);
        if (!nk) { free(key); jfree(v); goto fail_obj; }
        j->keys = nk;
        JVal **nv = realloc(j->vals, sizeof(JVal *) * (size_t)cap);
        if (!nv) { free(key); jfree(v); goto fail_obj; }
        j->vals = nv;
      }
      j->keys[j->nkv] = key;
      j->vals[j->nkv] = v;
      j->nkv++;
      skip_ws(p, end);
      if (*p < end && **p == ',') { (*p)++; continue; }
      if (*p < end && **p == '}') { (*p)++; return j; }
      goto fail_obj;
    }
  fail_obj:
    for (int i = 0; i < j->nkv; i++) { free(j->keys[i]); jfree(j->vals[i]); }
    free(j->keys);
    free(j->vals);
    return NULL;
  }
  if (c == '[') {
    (*p)++;
    JVal *j = aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_ARR;
    int cap = 8;
    j->items = malloc(sizeof(JVal *) * (size_t)cap);
    if (!j->items) return NULL;
    skip_ws(p, end);
    if (*p < end && **p == ']') { (*p)++; return j; }
    for (;;) {
      JVal *v = parse_value(p, end, depth + 1);
      if (!v) goto fail_arr;
      if (j->n == cap) {
        if (cap >= 4096) { jfree(v); goto fail_arr; }
        cap *= 2;
        JVal **ni = realloc(j->items, sizeof(JVal *) * (size_t)cap);
        if (!ni) { jfree(v); goto fail_arr; }
        j->items = ni;
      }
      j->items[j->n++] = v;
      skip_ws(p, end);
      if (*p < end && **p == ',') { (*p)++; continue; }
      if (*p < end && **p == ']') { (*p)++; return j; }
      goto fail_arr;
    }
  fail_arr:
    for (int i = 0; i < j->n; i++) jfree(j->items[i]);
    free(j->items);
    return NULL;
  }
  if (c == '"') {
    size_t len = 0;
    char *s = parse_string_raw(p, end, &len);
    if (!s) return NULL;
    JVal *j = aalloc(sizeof(JVal));
    if (!j) { free(s); return NULL; }
    j->type = J_STR;
    j->str = s;
    j->len = len;
    return j;
  }
  if (end - *p >= 4 && memcmp(*p, "true", 4) == 0) {
    *p += 4;
    JVal *j = aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_BOOL; j->b = 1;
    return j;
  }
  if (end - *p >= 5 && memcmp(*p, "false", 5) == 0) {
    *p += 5;
    JVal *j = aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_BOOL; j->b = 0;
    return j;
  }
  if (end - *p >= 4 && memcmp(*p, "null", 4) == 0) {
    *p += 4;
    JVal *j = aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_NULL;
    return j;
  }
  if (c == '-' || (c >= '0' && c <= '9')) return parse_number(p, end);
  return NULL;
}

/* Free only heap parts not in the arena. */
static void jfree(JVal *j) {
  if (!j) return;
  if (j->type == J_STR) { free(j->str); j->str = NULL; }
  else if (j->type == J_ARR && j->items) {
    for (int i = 0; i < j->n; i++) jfree(j->items[i]);
    free(j->items); j->items = NULL;
  } else if (j->type == J_OBJ) {
    for (int i = 0; i < j->nkv; i++) { free(j->keys[i]); jfree(j->vals[i]); }
    free(j->keys); free(j->vals);
    j->keys = NULL; j->vals = NULL;
  }
}

static JVal *jget(const JVal *o, const char *key) {
  if (!o || o->type != J_OBJ) return NULL;
  for (int i = 0; i < o->nkv; i++)
    if (strcmp(o->keys[i], key) == 0) return o->vals[i];
  return NULL;
}
static const char *jstr(const JVal *o, const char *key) {
  JVal *v = jget(o, key);
  return (v && v->type == J_STR) ? v->str : NULL;
}
static double jnum(const JVal *o, const char *key, double def) {
  JVal *v = jget(o, key);
  return (v && v->type == J_NUM) ? v->num : def;
}
static int jbool(const JVal *o, const char *key, int def) {
  JVal *v = jget(o, key);
  return (v && v->type == J_BOOL) ? v->b : def;
}

/* ---- base64 -------------------------------------------------------------- */

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static char *b64encode(const uint8_t *in, size_t n, size_t *out_len) {
  size_t olen = 4 * ((n + 2) / 3);
  char *out = malloc(olen + 1);
  if (!out) return NULL;
  size_t o = 0;
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = (uint32_t)in[i] << 16;
    if (i + 1 < n) v |= (uint32_t)in[i + 1] << 8;
    if (i + 2 < n) v |= in[i + 2];
    out[o++] = B64[(v >> 18) & 63];
    out[o++] = B64[(v >> 12) & 63];
    out[o++] = (i + 1 < n) ? B64[(v >> 6) & 63] : '=';
    out[o++] = (i + 2 < n) ? B64[v & 63] : '=';
  }
  out[o] = 0;
  *out_len = o;
  return out;
}

static int b64val(char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

static uint8_t *b64decode(const char *s, size_t n, size_t *out_len) {
  if (n % 4 != 0) return NULL;
  size_t olen = (n / 4) * 3;
  uint8_t *out = malloc(olen + 1);
  if (!out) return NULL;
  size_t o = 0;
  for (size_t i = 0; i < n; i += 4) {
    int a = b64val(s[i]), b = b64val(s[i + 1]);
    if (a < 0 || b < 0) { free(out); return NULL; }
    int c = s[i + 2] == '=' ? -1 : b64val(s[i + 2]);
    int d = s[i + 3] == '=' ? -1 : b64val(s[i + 3]);
    uint32_t v = ((uint32_t)a << 18) | ((uint32_t)b << 12);
    if (c >= 0) v |= (uint32_t)c << 6;
    if (d >= 0) v |= (uint32_t)d;
    out[o++] = (uint8_t)(v >> 16);
    if (c >= 0) out[o++] = (uint8_t)(v >> 8);
    if (d >= 0) out[o++] = (uint8_t)v;
  }
  *out_len = o;
  return out;
}

/* ---- plugin host --------------------------------------------------------- */

union Ev {
  clap_event_header_t hdr;
  clap_event_note_t note;
  clap_event_param_value_t param;
  clap_event_midi_t midi;
  clap_event_note_expression_t expr;
};
typedef struct PendingOff {
  int64_t time;
  int16_t key;
  double velocity;
  int32_t note_id;
} PendingOff;

typedef struct HostState {
  void *dl;
  const clap_plugin_entry_t *entry;
  const clap_plugin_factory_t *factory;
  const clap_plugin_t *plugin;
  const clap_plugin_params_t *params;
  const clap_plugin_state_t *state;
  const clap_plugin_latency_t *latency;
  const clap_plugin_audio_ports_t *audio_ports;
  const clap_plugin_note_ports_t *note_ports;
  const clap_plugin_tail_t *tail;
  clap_host_t host;
  int inited;
  int active;
  int processing;
  double sample_rate;
  uint32_t max_frames;
  uint32_t in_ch[MAX_IN_BUSES];
  uint32_t out_ch[MAX_OUT_BUSES];
  uint32_t audio_in_ports;
  uint32_t audio_out_ports;
  /* One pool: channel c lives at pool + c * max_frames. Input buses use
   * channels 0..2*MAX_IN_BUSES-1, output buses follow. */
  float *pool;
  float *in_ptrs[MAX_IN_BUSES][2], *out_ptrs[MAX_OUT_BUSES][2];
  union Ev *events;
  PendingOff offs[MAX_PENDING_OFFS];
  int noffs;
  int64_t clock;
  uint32_t last_latency;
  int32_t next_note_id;
  int32_t last_note_id[128];
  /* Musical transport, populated from every `process` request's `transport`
   * object and passed to the plugin as clap_event_transport on every block. */
  clap_event_transport_t tr;
  int trPlaying;
} HostState;

static HostState H;

static const void *CLAP_ABI host_get_extension(const clap_host_t *h, const char *id) {
  (void)h; (void)id;
  return NULL;
}
static void CLAP_ABI host_request_restart(const clap_host_t *h) { (void)h; }
static void CLAP_ABI host_request_process(const clap_host_t *h) { (void)h; }
static void CLAP_ABI host_request_callback(const clap_host_t *h) { (void)h; }

static void init_host_struct(void) {
  H.host.clap_version = (clap_version_t)CLAP_VERSION_INIT;
  H.host.host_data = &H;
  H.host.name = "Soundloop CLAP Host";
  H.host.vendor = "Soundloop";
  H.host.url = "https://github.com/";
  H.host.version = "0.1.0";
  H.host.get_extension = host_get_extension;
  H.host.request_restart = host_request_restart;
  H.host.request_process = host_request_process;
  H.host.request_callback = host_request_callback;
}

/* Transport defaults: 120 bpm in 4/4 at song position 0 until the first
 * `process` request carries a `transport` object; flags are set per block. */
static void init_transport(void) {
  memset(&H.tr, 0, sizeof(H.tr));
  H.tr.header.size = sizeof(clap_event_transport_t);
  H.tr.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
  H.tr.header.type = CLAP_EVENT_TRANSPORT;
  H.tr.tempo = 120.0;
  H.tr.tsig_num = 4;
  H.tr.tsig_denom = 4;
  H.trPlaying = 0;
}

/* input event list */
typedef struct EvList {
  clap_input_events_t iface;
  union Ev *evs;
  uint32_t count;
} EvList;

static uint32_t CLAP_ABI evlist_size(const clap_input_events_t *l) {
  return ((const EvList *)l)->count;
}
static const clap_event_header_t *CLAP_ABI evlist_get(const clap_input_events_t *l, uint32_t i) {
  const EvList *e = (const EvList *)l;
  if (i >= e->count) return NULL;
  return &e->evs[i].hdr;
}
static int ev_cmp(const void *a, const void *b) {
  const union Ev *ea = (const union Ev *)a, *eb = (const union Ev *)b;
  if (ea->hdr.time < eb->hdr.time) return -1;
  if (ea->hdr.time > eb->hdr.time) return 1;
  if (ea->hdr.type < eb->hdr.type) return -1;
  if (ea->hdr.type > eb->hdr.type) return 1;
  return 0;
}

typedef struct OutList { clap_output_events_t iface; uint32_t count; } OutList;
static bool CLAP_ABI outlist_push(const clap_output_events_t *l, const clap_event_header_t *ev) {
  (void)ev;
  ((OutList *)l)->count++;
  return true;
}

static const clap_plugin_descriptor_t *find_desc(const clap_plugin_factory_t *f, const char *id) {
  if (!f || !f->get_plugin_descriptor) return NULL;
  uint32_t n = f->get_plugin_count ? f->get_plugin_count(f) : 0;
  for (uint32_t i = 0; i < n; i++) {
    const clap_plugin_descriptor_t *d = f->get_plugin_descriptor(f, i);
    if (!d || !d->id) continue;
    if (!id || !*id || strcmp(d->id, id) == 0) return d;
  }
  return NULL;
}

static void close_binary(void) {
  if (H.active && H.plugin) {
    if (H.processing) {
      H.plugin->stop_processing(H.plugin);
      H.processing = 0;
    }
    H.plugin->deactivate(H.plugin);
    H.active = 0;
  }
  if (H.plugin) { H.plugin->destroy(H.plugin); H.plugin = NULL; }
  if (H.dl) {
    if (H.inited && H.entry) H.entry->deinit();
    H.inited = 0;
#ifdef _WIN32
    FreeLibrary((HMODULE)H.dl);
#else
    dlclose(H.dl);
#endif
    H.dl = NULL;
  }
  H.entry = NULL; H.factory = NULL;
  H.params = NULL; H.state = NULL; H.latency = NULL;
  H.audio_ports = NULL; H.note_ports = NULL; H.tail = NULL;
  free(H.pool); H.pool = NULL;
  free(H.events); H.events = NULL;
  H.noffs = 0;
  H.clock = 0;
  H.last_latency = 0;
}

static int open_binary(const char *path, char *err, size_t errsz) {
  if (H.dl) return 0;
  if (!path || !*path) { snprintf(err, errsz, "missing path"); return -1; }
#ifdef _WIN32
  int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
  if (wlen <= 0) { snprintf(err, errsz, "LoadLibrary failed: invalid UTF-8 path"); return -1; }
  wchar_t *wpath = (wchar_t *)malloc((size_t)wlen * sizeof(wchar_t));
  if (!wpath) { snprintf(err, errsz, "LoadLibrary failed: out of memory"); return -1; }
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wpath, wlen) <= 0) {
    free(wpath);
    snprintf(err, errsz, "LoadLibrary failed: path conversion failed");
    return -1;
  }
  HMODULE mod = LoadLibraryW(wpath);
  free(wpath);
  if (!mod) {
    DWORD gle = GetLastError();
    char msg[192] = {0};
    DWORD mlen = FormatMessageA(
      FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
      NULL, gle, MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT),
      msg, (DWORD)(sizeof(msg) - 1), NULL);
    while (mlen > 0 && (msg[mlen - 1] == '\r' || msg[mlen - 1] == '\n' || msg[mlen - 1] == ' '))
      msg[--mlen] = 0;
    if (mlen > 0) snprintf(err, errsz, "LoadLibrary failed: %s (code %lu)", msg, (unsigned long)gle);
    else snprintf(err, errsz, "LoadLibrary failed: code %lu", (unsigned long)gle);
    return -1;
  }
  H.dl = (void *)mod;
  const clap_plugin_entry_t *entry = (const clap_plugin_entry_t *)(void *)GetProcAddress(mod, "clap_entry");
#else
  H.dl = dlopen(path, RTLD_NOW | RTLD_LOCAL);
  if (!H.dl) { snprintf(err, errsz, "dlopen failed: %s", dlerror()); return -1; }
  const clap_plugin_entry_t *entry = (const clap_plugin_entry_t *)dlsym(H.dl, "clap_entry");
#endif
  if (!entry) { snprintf(err, errsz, "missing clap_entry symbol"); close_binary(); return -1; }
  H.entry = entry;
  if (entry->clap_version.major != CLAP_VERSION_MAJOR) {
    snprintf(err, errsz, "incompatible CLAP version %u.%u.%u",
             entry->clap_version.major, entry->clap_version.minor, entry->clap_version.revision);
    close_binary();
    return -1;
  }
  if (!entry->init(path)) { snprintf(err, errsz, "clap_entry.init failed"); close_binary(); return -1; }
  H.inited = 1;
  const clap_plugin_factory_t *f = (const clap_plugin_factory_t *)entry->get_factory(CLAP_PLUGIN_FACTORY_ID);
  if (!f) { snprintf(err, errsz, "no plugin factory"); close_binary(); return -1; }
  H.factory = f;
  return 0;
}

static void write_json(const char *s) {
  fputs(s, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}
static void write_err(const char *code, const char *msg) {
  printf("{\"ok\":false,\"code\":\"%s\",\"error\":\"", code ? code : "ERROR");
  for (const char *p = msg ? msg : ""; *p; p++) {
    unsigned char c = (unsigned char)*p;
    if (c == '"' || c == '\\') putchar('\\');
    if (c >= 0x20) putchar((int)c);
  }
  fputs("\"}\n", stdout);
  fflush(stdout);
}
static void print_json_str(const char *s) {
  putchar('"');
  if (s) {
    for (const char *p = s; *p; p++) {
      unsigned char c = (unsigned char)*p;
      if (c == '"' || c == '\\') { putchar('\\'); putchar((int)c); }
      else if (c == '\n') fputs("\\n", stdout);
      else if (c == '\r') fputs("\\r", stdout);
      else if (c == '\t') fputs("\\t", stdout);
      else if (c < 0x20) printf("\\u%04x", c);
      else putchar((int)c);
    }
  }
  putchar('"');
}
static void print_key(const char *k) { print_json_str(k); putchar(':'); }

static const char *const *desc_features(const clap_plugin_descriptor_t *d) {
  return d && d->features ? d->features : NULL;
}
static int desc_has_feature(const clap_plugin_descriptor_t *d, const char *feat) {
  const char *const *fs = desc_features(d);
  if (!fs) return 0;
  for (int i = 0; fs[i] && i < 64; i++)
    if (strcmp(fs[i], feat) == 0) return 1;
  return 0;
}

static void print_desc(const clap_plugin_descriptor_t *d) {
  putchar('{');
  print_key("id"); print_json_str(d->id ? d->id : "");
  putchar(','); print_key("name"); print_json_str(d->name ? d->name : "");
  putchar(','); print_key("vendor"); print_json_str(d->vendor ? d->vendor : "");
  putchar(','); print_key("version"); print_json_str(d->version ? d->version : "");
  putchar(','); print_key("description"); print_json_str(d->description ? d->description : "");
  putchar(','); print_key("features"); putchar('[');
  const char *const *fs = desc_features(d);
  int first = 1;
  if (fs) for (int i = 0; fs[i] && i < 64; i++) {
    if (!first) putchar(',');
    first = 0;
    print_json_str(fs[i]);
  }
  putchar(']');
  putchar('}');
}

static int param_count(void) {
  if (!H.params || !H.plugin) return 0;
  return (int)H.params->count(H.plugin);
}

static void print_choices(clap_id id, double minv, double maxv) {
  if (!H.params->value_to_text) { fputs("null", stdout); return; }
  long lo = (long)llround(minv), hi = (long)llround(maxv);
  if (hi < lo || hi - lo > 16) { fputs("null", stdout); return; }
  putchar('[');
  for (long v = lo; v <= hi; v++) {
    char buf[128];
    if (v > lo) putchar(',');
    if (H.params->value_to_text(H.plugin, id, (double)v, buf, (uint32_t)sizeof(buf)))
      print_json_str(buf);
    else
      printf("%ld", v);
  }
  putchar(']');
}

static void print_params(void) {
  putchar('[');
  int n = param_count();
  for (int i = 0; i < n && i < 4096; i++) {
    clap_param_info_t info;
    memset(&info, 0, sizeof(info));
    if (!H.params->get_info(H.plugin, (uint32_t)i, &info)) continue;
    double val = info.default_value;
    if (H.params->get_value) H.params->get_value(H.plugin, info.id, &val);
    if (i > 0) putchar(',');
    putchar('{');
    print_key("id"); { char idbuf[32]; snprintf(idbuf, sizeof(idbuf), "%u", (unsigned)info.id); print_json_str(idbuf); }
    putchar(','); print_key("name"); print_json_str(info.name);
    putchar(','); print_key("module"); print_json_str(info.module);
    printf(",\"min\":%.17g,\"max\":%.17g,\"default\":%.17g,\"current\":%.17g",
           info.min_value, info.max_value, info.default_value, val);
    printf(",\"stepped\":%s,\"automatable\":%s,\"hidden\":%s,\"readonly\":%s",
           (info.flags & CLAP_PARAM_IS_STEPPED) ? "true" : "false",
           (info.flags & CLAP_PARAM_IS_AUTOMATABLE) ? "true" : "false",
           (info.flags & CLAP_PARAM_IS_HIDDEN) ? "true" : "false",
           (info.flags & CLAP_PARAM_IS_READONLY) ? "true" : "false");
    putchar(','); print_key("choices");
    if (info.flags & CLAP_PARAM_IS_STEPPED) print_choices(info.id, info.min_value, info.max_value);
    else fputs("null", stdout);
    putchar('}');
  }
  putchar(']');
}

/* Bus summary for describe/scan: count, port names and (inputs) whether a
 * second input bus exists for the sidechain. */
static void print_buses(int is_in) {
  uint32_t n = H.audio_ports ? H.audio_ports->count(H.plugin, is_in == 1) : 0;
  printf("{\"count\":%u,\"names\":[", n);
  for (uint32_t i = 0; i < n && i < 32; i++) {
    clap_audio_port_info_t info;
    memset(&info, 0, sizeof(info));
    if (i > 0) putchar(',');
    if (H.audio_ports->get(H.plugin, i, is_in == 1, &info)) print_json_str(info.name);
    else print_json_str("");
  }
  putchar(']');
  if (is_in) printf(",\"hasSidechain\":%s", n >= 2 ? "true" : "false");
  putchar('}');
}

static void print_ports(void) {
  putchar('{');
  print_key("audioInputs"); putchar('[');
  if (H.audio_ports) {
    uint32_t n = H.audio_ports->count(H.plugin, true);
    int first = 1;
    for (uint32_t i = 0; i < n && i < 32; i++) {
      clap_audio_port_info_t info;
      memset(&info, 0, sizeof(info));
      if (!H.audio_ports->get(H.plugin, i, true, &info)) continue;
      if (!first) putchar(',');
      first = 0;
      putchar('{'); print_key("id"); printf("%u", (unsigned)info.id);
      putchar(','); print_key("name"); print_json_str(info.name);
      printf(",\"channels\":%u,\"type\":", info.channel_count);
      print_json_str(info.port_type ? info.port_type : "");
      putchar('}');
    }
  }
  fputs("],", stdout);
  print_key("audioOutputs"); putchar('[');
  if (H.audio_ports) {
    uint32_t n = H.audio_ports->count(H.plugin, false);
    int first = 1;
    for (uint32_t i = 0; i < n && i < 32; i++) {
      clap_audio_port_info_t info;
      memset(&info, 0, sizeof(info));
      if (!H.audio_ports->get(H.plugin, i, false, &info)) continue;
      if (!first) putchar(',');
      first = 0;
      putchar('{'); print_key("id"); printf("%u", (unsigned)info.id);
      putchar(','); print_key("name"); print_json_str(info.name);
      printf(",\"channels\":%u,\"type\":", info.channel_count);
      print_json_str(info.port_type ? info.port_type : "");
      putchar('}');
    }
  }
  fputs("],", stdout);
  print_key("audioInBuses"); print_buses(1); putchar(',');
  print_key("audioOutBuses"); print_buses(0); putchar(',');
  print_key("noteInputs");
  printf("%u", H.note_ports ? H.note_ports->count(H.plugin, true) : 0);
  putchar(','); print_key("noteOutputs");
  printf("%u", H.note_ports ? H.note_ports->count(H.plugin, false) : 0);
  putchar('}');
}

static void print_extensions(void) {
  const int gui = H.plugin && H.plugin->get_extension &&
                  H.plugin->get_extension(H.plugin, CLAP_EXT_GUI) != NULL;
  const int presetLoad = H.plugin && H.plugin->get_extension &&
                         H.plugin->get_extension(H.plugin, CLAP_EXT_PRESET_LOAD) != NULL;
  putchar('{');
  printf("\"params\":%s,\"state\":%s,\"latency\":%s,\"audioPorts\":%s,\"notePorts\":%s,\"tail\":%s,\"gui\":%s,\"presetLoad\":%s",
         H.params ? "true" : "false",
         H.state ? "true" : "false",
         H.latency ? "true" : "false",
         H.audio_ports ? "true" : "false",
         H.note_ports ? "true" : "false",
         H.tail ? "true" : "false",
         gui ? "true" : "false",
         presetLoad ? "true" : "false");
  putchar('}');
}

static int ensure_buffers(uint32_t maxFrames) {
  if (maxFrames > MAX_FRAMES_CAP) maxFrames = MAX_FRAMES_CAP;
  if (maxFrames < 1) maxFrames = 1;
  if (H.pool && H.max_frames >= maxFrames) return 0;
  free(H.pool);
  H.pool = NULL;
  H.max_frames = 0;
  H.pool = malloc((size_t)maxFrames * sizeof(float) * (2 * MAX_IN_BUSES + 2 * MAX_OUT_BUSES));
  if (!H.pool) return -1;
  H.max_frames = maxFrames;
  if (!H.events) {
    H.events = malloc(sizeof(union Ev) * MAX_EVENTS);
    if (!H.events) {
      free(H.pool); H.pool = NULL;
      H.max_frames = 0;
      return -1;
    }
  }
  return 0;
}

/* Supported layout: a main input plus an optional sidechain input (<= 2
 * input buses) and 1..8 output buses, every bus mono or stereo. Anything else
 * is rejected by scan (status unsupported) and again at activation. */
static int check_layout(char *reason, size_t sz) {
  if (H.audio_in_ports > MAX_IN_BUSES) {
    snprintf(reason, sz, "unsupported audio port layout: %u input ports (at most 2 supported)", H.audio_in_ports);
    return -1;
  }
  if (H.audio_out_ports > MAX_OUT_BUSES) {
    snprintf(reason, sz, "unsupported audio port layout: %u output ports (at most 8 supported)", H.audio_out_ports);
    return -1;
  }
  if (H.audio_out_ports < 1) {
    snprintf(reason, sz, "unsupported audio port layout: no audio output port");
    return -1;
  }
  if (H.audio_ports) {
    for (int is_in = 1; is_in >= 0; is_in--) {
      uint32_t n = is_in ? H.audio_in_ports : H.audio_out_ports;
      for (uint32_t i = 0; i < n; i++) {
        clap_audio_port_info_t pi;
        memset(&pi, 0, sizeof(pi));
        if (!H.audio_ports->get(H.plugin, i, is_in == 1, &pi)) {
          snprintf(reason, sz, "unsupported audio port layout: failed to read port info");
          return -1;
        }
        if (pi.channel_count < 1 || pi.channel_count > 2) {
          snprintf(reason, sz, "unsupported audio port layout: %s port has %u channels (only mono/stereo supported)",
                   is_in ? "input" : "output", pi.channel_count);
          return -1;
        }
      }
    }
  }
  return 0;
}

static int op_list(const JVal *req) {
  char err[256] = {0};
  const char *path = jstr(req, "path");
  /* keep path copy because arena resets next message */
  char *p = path ? xstrdup(path) : NULL;
  if (!p) { write_err("BAD_REQUEST", "missing path"); return 0; }
  if (open_binary(p, err, sizeof(err)) != 0) { free(p); write_err("LOAD_FAILED", err); return 0; }
  free(p);
  uint32_t n = H.factory->get_plugin_count ? H.factory->get_plugin_count(H.factory) : 0;
  fputs("{\"ok\":true,\"plugins\":[", stdout);
  for (uint32_t i = 0; i < n && i < 256; i++) {
    const clap_plugin_descriptor_t *d = H.factory->get_plugin_descriptor(H.factory, i);
    if (!d) continue;
    if (i > 0) putchar(',');
    print_desc(d);
  }
  fputs("]}\n", stdout);
  fflush(stdout);
  close_binary();
  return 0;
}

static int op_init(const JVal *req, char *plugin_id_out, size_t outsz) {
  char err[256] = {0};
  const char *path = jstr(req, "path");
  const char *pid = jstr(req, "plugin");
  char *p = path ? xstrdup(path) : NULL;
  if (!p) { write_err("BAD_REQUEST", "missing path"); return 0; }
  char *idcopy = pid ? xstrdup(pid) : NULL;
  close_binary();
  if (open_binary(p, err, sizeof(err)) != 0) { free(p); free(idcopy); write_err("LOAD_FAILED", err); return 0; }
  free(p);
  const clap_plugin_descriptor_t *d = find_desc(H.factory, idcopy);
  if (!d) { free(idcopy); close_binary(); write_err("NOT_FOUND", "plugin id not found in binary"); return 0; }
  if (plugin_id_out) { snprintf(plugin_id_out, outsz, "%s", d->id); }
  const clap_plugin_t *pl = H.factory->create_plugin(H.factory, &H.host, d->id);
  free(idcopy);
  if (!pl) { close_binary(); write_err("LOAD_FAILED", "create_plugin failed"); return 0; }
  H.plugin = pl;
  if (!pl->init(pl)) {
    pl->destroy(pl);
    H.plugin = NULL;
    close_binary();
    write_err("LOAD_FAILED", "plugin init failed");
    return 0;
  }
  H.params = (const clap_plugin_params_t *)pl->get_extension(pl, CLAP_EXT_PARAMS);
  H.state = (const clap_plugin_state_t *)pl->get_extension(pl, CLAP_EXT_STATE);
  H.latency = (const clap_plugin_latency_t *)pl->get_extension(pl, CLAP_EXT_LATENCY);
  H.audio_ports = (const clap_plugin_audio_ports_t *)pl->get_extension(pl, CLAP_EXT_AUDIO_PORTS);
  H.note_ports = (const clap_plugin_note_ports_t *)pl->get_extension(pl, CLAP_EXT_NOTE_PORTS);
  H.tail = (const clap_plugin_tail_t *)pl->get_extension(pl, CLAP_EXT_TAIL);
  H.audio_in_ports = H.audio_ports ? H.audio_ports->count(pl, true) : 0;
  H.audio_out_ports = H.audio_ports ? H.audio_ports->count(pl, false) : 0;
  for (uint32_t i = 0; i < MAX_IN_BUSES; i++) H.in_ch[i] = 2;
  for (uint32_t i = 0; i < MAX_OUT_BUSES; i++) H.out_ch[i] = 2;
  for (int is_in = 1; is_in >= 0 && H.audio_ports; is_in--) {
    uint32_t n = is_in ? H.audio_in_ports : H.audio_out_ports;
    uint32_t cap = is_in ? MAX_IN_BUSES : MAX_OUT_BUSES;
    for (uint32_t i = 0; i < n && i < cap; i++) {
      clap_audio_port_info_t pi;
      memset(&pi, 0, sizeof(pi));
      if (H.audio_ports->get(pl, i, is_in == 1, &pi) && pi.channel_count >= 1 && pi.channel_count <= 2)
        (is_in ? H.in_ch : H.out_ch)[i] = pi.channel_count;
    }
  }
  H.clock = 0;
  H.noffs = 0;
  H.next_note_id = 0;
  for (int i = 0; i < 128; i++) H.last_note_id[i] = -1;
  int is_instrument = desc_has_feature(d, CLAP_PLUGIN_FEATURE_INSTRUMENT) ||
                      desc_has_feature(d, CLAP_PLUGIN_FEATURE_SYNTHESIZER) ||
                      (H.note_ports && H.note_ports->count(pl, true) > 0) ||
                      H.audio_in_ports == 0;
  fputs("{\"ok\":true,\"plugin\":", stdout);
  print_desc(d);
  fputs(",\"kind\":", stdout);
  print_json_str(is_instrument ? "instrument" : "effect");
  fputs(",\"params\":", stdout); print_params();
  fputs(",\"ports\":", stdout); print_ports();
  fputs(",\"extensions\":", stdout); print_extensions();
  printf(",\"latency\":%u,\"maxFrames\":%u,\"minFrames\":1}\n",
         H.last_latency, H.max_frames ? H.max_frames : 0);
  fflush(stdout);
  return 0;
}

static int op_activate(const JVal *req) {
  if (!H.plugin) { write_err("NOT_LOADED", "no plugin loaded"); return 0; }
  char layout_err[256] = {0};
  if (check_layout(layout_err, sizeof(layout_err)) != 0) {
    write_err("UNSUPPORTED", layout_err);
    return 0;
  }
  double sr = jnum(req, "sampleRate", 48000);
  uint32_t maxFrames = (uint32_t)jnum(req, "maxFrames", 256);
  if (!(sr > 0) || sr > 768000) { write_err("BAD_REQUEST", "invalid sample rate"); return 0; }
  if (maxFrames < 1) maxFrames = 1;
  if (maxFrames > MAX_FRAMES_CAP) maxFrames = MAX_FRAMES_CAP;
  if (H.active) {
    if (H.processing) { H.plugin->stop_processing(H.plugin); H.processing = 0; }
    H.plugin->deactivate(H.plugin);
    H.active = 0;
  }
  if (ensure_buffers(maxFrames) != 0) { write_err("OOM", "buffer allocation failed"); return 0; }
  H.sample_rate = sr;
  if (!H.plugin->activate(H.plugin, sr, 1, maxFrames)) {
    write_err("ACTIVATE_FAILED", "plugin activate failed");
    return 0;
  }
  H.active = 1;
  if (H.plugin->start_processing && !H.plugin->start_processing(H.plugin)) {
    H.plugin->deactivate(H.plugin);
    H.active = 0;
    write_err("ACTIVATE_FAILED", "start_processing failed");
    return 0;
  }
  H.processing = 1;
  H.last_latency = H.latency ? H.latency->get(H.plugin) : 0;
  printf("{\"ok\":true,\"latency\":%u,\"maxFrames\":%u}\n", H.last_latency, maxFrames);
  fflush(stdout);
  return 0;
}

static int op_deactivate(void) {
  if (H.plugin && H.active) {
    if (H.processing) { H.plugin->stop_processing(H.plugin); H.processing = 0; }
    H.plugin->deactivate(H.plugin);
    H.active = 0;
  }
  write_json("{\"ok\":true}");
  return 0;
}

static int op_reset(void) {
  if (H.plugin && H.active && H.plugin->reset) H.plugin->reset(H.plugin);
  H.noffs = 0;
  for (int i = 0; i < 128; i++) H.last_note_id[i] = -1;
  write_json("{\"ok\":true}");
  return 0;
}

static int read_exact(void *buf, size_t n) {
  size_t got = 0;
  while (got < n) {
    size_t r = fread((char *)buf + got, 1, n - got, stdin);
    if (r == 0) return -1;
    got += r;
  }
  return 0;
}

static int apply_param(clap_id id, double value) {
  if (!H.plugin || !H.params || !H.params->flush) return -1;
  union Ev ev;
  memset(&ev, 0, sizeof(ev));
  ev.param.header.size = sizeof(clap_event_param_value_t);
  ev.param.header.time = 0;
  ev.param.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
  ev.param.header.type = CLAP_EVENT_PARAM_VALUE;
  ev.param.param_id = id;
  ev.param.cookie = NULL;
  ev.param.note_id = -1; ev.param.port_index = -1; ev.param.channel = -1; ev.param.key = -1;
  ev.param.value = value;
  union Ev *evp = &ev;
  EvList in; memset(&in, 0, sizeof(in));
  in.iface.ctx = &in; in.iface.size = evlist_size; in.iface.get = evlist_get;
  in.evs = evp; in.count = 1;
  OutList out; memset(&out, 0, sizeof(out));
  out.iface.ctx = &out; out.iface.try_push = outlist_push;
  H.params->flush(H.plugin, &in.iface, &out.iface);
  return 0;
}

static void queue_off(int64_t time, int16_t key, double velocity, int32_t note_id) {
  H.offs[H.noffs].time = time;
  H.offs[H.noffs].key = key;
  H.offs[H.noffs].velocity = velocity;
  H.offs[H.noffs].note_id = note_id;
  H.noffs++;
}

/* Discard one length-prefixed audio frame so the stream stays in sync. */
static void drain_audio(void) {
  uint32_t len = 0;
  if (read_exact(&len, 4) == 0 && len <= (size_t)MAX_FRAMES_CAP * 8 * MAX_IN_BUSES) {
    char *tmp = malloc(len ? len : 1);
    if (tmp) { read_exact(tmp, len); free(tmp); }
  }
}

/* Request audio frame: u32 byte count, then main L,R [+ sidechain L,R when
 * "sc":1]. Response frame: u32 byte count, then L,R for each of the first
 * "outBuses" (default 1) output buses. One bus in, one bus out is the legacy
 * framing, byte for byte. */
static int op_process(const JVal *req) {
  if (!H.plugin || !H.active) { write_err("NOT_ACTIVE", "plugin not active"); return 0; }
  uint32_t frames = (uint32_t)jnum(req, "frames", 0);
  if (frames < 1 || frames > H.max_frames || frames > MAX_FRAMES_CAP) {
    drain_audio();
    write_err("BAD_REQUEST", "invalid frame count");
    return 0;
  }
  const int sc = jnum(req, "sc", 0) != 0;
  const double nout_d = jnum(req, "outBuses", 1);
  if ((sc && H.audio_in_ports < 2) || !(nout_d >= 1 && nout_d <= (double)H.audio_out_ports)) {
    drain_audio();
    write_err("BAD_REQUEST", "invalid audio bus request");
    return 0;
  }
  const uint32_t nout = (uint32_t)nout_d;
  const uint32_t mf = H.max_frames;
  for (uint32_t b = 0; b < MAX_IN_BUSES; b++) {
    H.in_ptrs[b][0] = H.pool + (size_t)(2 * b) * mf;
    H.in_ptrs[b][1] = H.pool + (size_t)(2 * b + 1) * mf;
  }
  for (uint32_t b = 0; b < MAX_OUT_BUSES; b++) {
    H.out_ptrs[b][0] = H.pool + (size_t)(2 * MAX_IN_BUSES + 2 * b) * mf;
    H.out_ptrs[b][1] = H.pool + (size_t)(2 * MAX_IN_BUSES + 2 * b + 1) * mf;
  }
  uint32_t len = 0;
  if (read_exact(&len, 4) != 0) return -1;
  if (len != frames * 8 * (sc ? 2u : 1u)) {
    /* drain to resync */
    if (len <= (size_t)MAX_FRAMES_CAP * 8 * MAX_IN_BUSES) {
      char *tmp = malloc(len ? len : 1);
      if (tmp) { read_exact(tmp, len); free(tmp); }
    }
    write_err("BAD_REQUEST", "bad audio frame length");
    return 0;
  }
  if (read_exact(H.in_ptrs[0][0], (size_t)frames * 4) != 0) return -1;
  if (read_exact(H.in_ptrs[0][1], (size_t)frames * 4) != 0) return -1;
  if (sc) {
    if (read_exact(H.in_ptrs[1][0], (size_t)frames * 4) != 0) return -1;
    if (read_exact(H.in_ptrs[1][1], (size_t)frames * 4) != 0) return -1;
  } else if (H.audio_in_ports >= 2) {
    memset(H.in_ptrs[1][0], 0, (size_t)frames * 4);
    memset(H.in_ptrs[1][1], 0, (size_t)frames * 4);
  }

  /* pending param changes in request */
  JVal *params = jget(req, "params");
  JVal *evs = jget(req, "events");
  JVal *param_events = jget(req, "paramEvents");
  int incoming = (evs ? evs->n : 0) + (params ? params->n : 0) + (param_events ? param_events->n : 0);
  if (incoming > MAX_REQUEST_EVENTS) {
    write_err("PLUGIN_EVENT_LIMIT", "too many input events in process request");
    return 0;
  }
  if (params && params->type == J_ARR) {
    for (int i = 0; i < params->n; i++) {
      JVal *p = params->items[i];
      if (!p || p->type != J_OBJ) continue;
      double pid = jnum(p, "id", -1);
      double val = jnum(p, "value", 0);
      if (pid >= 0) apply_param((clap_id)pid, val);
    }
  }

  uint32_t nev = 0;
  int64_t block_start = H.clock;
  int64_t block_end = block_start + frames;
  /* First schedule pending note offs due in this block. */
  int keep = 0;
  for (int i = 0; i < H.noffs; i++) {
    PendingOff *po = &H.offs[i];
    if (po->time < block_end) {
      union Ev *ev;
      if (nev < MAX_EVENTS) {
        ev = &H.events[nev++];
        memset(ev, 0, sizeof(*ev));
        ev->note.header.size = sizeof(clap_event_note_t);
        ev->note.header.type = CLAP_EVENT_NOTE_OFF;
        int64_t t = po->time - block_start;
        if (t < 0) t = 0;
        ev->note.header.time = (uint32_t)t;
        ev->note.note_id = po->note_id;
        ev->note.port_index = 0;
        ev->note.channel = 0;
        ev->note.key = po->key;
        ev->note.velocity = po->velocity;
      }
    } else {
      H.offs[keep++] = *po;
    }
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
      /* Raw MIDI 1.0 3-byte events: control change and pitch bend. Recognized
       * by "type" or by the presence of the cc/pitchBend field (the device
       * path sends the bare field). Channel is fixed to 0 (ponytail: scores
       * carry no channel; add one when scores do). */
      const int isCc = (type && strcmp(type, "cc") == 0) || jget(e, "cc") != NULL;
      const int isBend = (type && strcmp(type, "pitch_bend") == 0) || jget(e, "pitchBend") != NULL;
      if (isCc) {
        double cc = jnum(e, "cc", 0);
        double val = jnum(e, "value", 0);
        if (cc < 0) cc = 0;
        if (cc > 127) cc = 127;
        if (val < 0) val = 0;
        if (val > 127) val = 127;
        if (nev < MAX_EVENTS) {
          union Ev *ev = &H.events[nev++];
          memset(ev, 0, sizeof(*ev));
          ev->midi.header.size = sizeof(clap_event_midi_t);
          ev->midi.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
          ev->midi.header.type = CLAP_EVENT_MIDI;
          ev->midi.header.time = (uint32_t)off;
          ev->midi.port_index = 0;
          ev->midi.data[0] = 0xB0;
          ev->midi.data[1] = (uint8_t)cc;
          ev->midi.data[2] = (uint8_t)val;
        }
        continue;
      }
      if (isBend) {
        /* Wire pitch bend is semitones in [-12, 12]; encoded as 14-bit MIDI. */
        double semis = jnum(e, "pitchBend", 0);
        if (semis < -12) semis = -12;
        if (semis > 12) semis = 12;
        int v14 = (int)llround((semis + 12.0) * 16383.0 / 24.0);
        if (nev < MAX_EVENTS) {
          union Ev *ev = &H.events[nev++];
          memset(ev, 0, sizeof(*ev));
          ev->midi.header.size = sizeof(clap_event_midi_t);
          ev->midi.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
          ev->midi.header.type = CLAP_EVENT_MIDI;
          ev->midi.header.time = (uint32_t)off;
          ev->midi.port_index = 0;
          ev->midi.data[0] = 0xE0;
          ev->midi.data[1] = (uint8_t)(v14 & 0x7F);
          ev->midi.data[2] = (uint8_t)((v14 >> 7) & 0x7F);
        }
        continue;
      }
      /* Per-note expression: {"noteExpr":"tuning|pan|pressure|brightness|volume","pitch":key,"value":v}.
       * Addressed to the most recent note on that key. tuning = semitones, pan = -1..1 (CLAP 0..1),
       * pressure/brightness = 0..1, volume = linear gain 0..4. */
      const char *xname = jstr(e, "noteExpr");
      if (xname) {
        int xkey = (int)jnum(e, "pitch", 60);
        if (xkey < 0) xkey = 0;
        if (xkey > 127) xkey = 127;
        double xv = jnum(e, "value", 0);
        int32_t xid;
        if (strcmp(xname, "tuning") == 0) { xid = CLAP_NOTE_EXPRESSION_TUNING; if (xv < -120) xv = -120; if (xv > 120) xv = 120; }
        else if (strcmp(xname, "pan") == 0) { xid = CLAP_NOTE_EXPRESSION_PAN; if (xv < -1) xv = -1; if (xv > 1) xv = 1; xv = (xv + 1.0) * 0.5; }
        else if (strcmp(xname, "pressure") == 0) { xid = CLAP_NOTE_EXPRESSION_PRESSURE; if (xv < 0) xv = 0; if (xv > 1) xv = 1; }
        else if (strcmp(xname, "brightness") == 0) { xid = CLAP_NOTE_EXPRESSION_BRIGHTNESS; if (xv < 0) xv = 0; if (xv > 1) xv = 1; }
        else if (strcmp(xname, "volume") == 0) { xid = CLAP_NOTE_EXPRESSION_VOLUME; if (xv < 0) xv = 0; if (xv > 4) xv = 4; }
        else { write_err("BAD_REQUEST", "unknown note expression"); return 0; }
        if (nev < MAX_EVENTS) {
          union Ev *ev = &H.events[nev++];
          memset(ev, 0, sizeof(*ev));
          ev->expr.header.size = sizeof(clap_event_note_expression_t);
          ev->expr.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
          ev->expr.header.type = CLAP_EVENT_NOTE_EXPRESSION;
          ev->expr.header.time = (uint32_t)off;
          ev->expr.expression_id = xid;
          ev->expr.note_id = H.last_note_id[xkey];
          ev->expr.port_index = 0;
          ev->expr.channel = 0;
          ev->expr.key = (int16_t)xkey;
          ev->expr.value = xv;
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
      if (is_off) {
        note_id = H.last_note_id[key] >= 0 ? H.last_note_id[key] : H.next_note_id++;
      } else {
        note_id = H.next_note_id++;
        H.last_note_id[key] = note_id;
      }
      if (nev < MAX_EVENTS) {
        union Ev *ev = &H.events[nev++];
        memset(ev, 0, sizeof(*ev));
        ev->note.header.size = sizeof(clap_event_note_t);
        ev->note.header.type = is_off ? CLAP_EVENT_NOTE_OFF : CLAP_EVENT_NOTE_ON;
        ev->note.header.time = (uint32_t)off;
        ev->note.note_id = note_id;
        ev->note.port_index = 0;
        ev->note.channel = 0;
        ev->note.key = (int16_t)key;
        ev->note.velocity = vel;
        if (!is_off) {
          double dur = jnum(e, "durationFrames", -1);
          if (dur >= 0) {
            /* Bound note duration by render time (sample-rate scaled), never by
             * the block size cap: notes of many seconds must not be truncated. */
            double max_dur = (H.sample_rate > 0 ? H.sample_rate : 48000.0) * MAX_NOTE_DURATION_SECONDS;
            if (!isfinite(dur) || dur > max_dur) {
              write_err("BAD_REQUEST", "note duration exceeds render limit");
              return 0;
            }
            double abs = (double)block_start + off + dur;
            int64_t abs_time = (int64_t)llround(abs);
            if (abs_time < block_end) {
              /* Same-block note-off: emit it in this event list, not next block. */
              if (nev < MAX_EVENTS) {
                union Ev *offev = &H.events[nev++];
                memset(offev, 0, sizeof(*offev));
                offev->note.header.size = sizeof(clap_event_note_t);
                offev->note.header.type = CLAP_EVENT_NOTE_OFF;
                int64_t t = abs_time - block_start;
                if (t < 0) t = 0;
                if (t >= (int64_t)frames) t = (int64_t)frames - 1;
                offev->note.header.time = (uint32_t)t;
                offev->note.note_id = ev->note.note_id;
                offev->note.port_index = 0;
                offev->note.channel = 0;
                offev->note.key = ev->note.key;
                offev->note.velocity = 0.0;
              }
            } else {
              if (H.noffs >= MAX_PENDING_OFFS) {
                write_err("PLUGIN_EVENT_LIMIT", "too many outstanding note-offs");
                return 0;
              }
              queue_off(abs_time, (int16_t)key, 0.0, ev->note.note_id);
            }
          }
        }
      }
    }
  }
  if (param_events && param_events->type == J_ARR) {
    for (int i = 0; i < param_events->n; i++) {
      JVal *p = param_events->items[i];
      if (!p || p->type != J_OBJ) continue;
      double pid = jnum(p, "id", -1);
      double val = jnum(p, "value", 0);
      double off = jnum(p, "offset", 0);
      if (pid < 0) continue;
      if (!(off >= 0)) off = 0;
      if (off >= (double)frames) off = (double)frames - 1.0;
      uint32_t t = (uint32_t)llround(off);
      if (t >= frames) t = frames - 1;
      if (nev >= MAX_EVENTS) {
        write_err("BAD_REQUEST", "too many events in block");
        return 0;
      }
      union Ev *ev = &H.events[nev++];
      memset(ev, 0, sizeof(*ev));
      ev->param.header.size = sizeof(clap_event_param_value_t);
      ev->param.header.time = t;
      ev->param.header.space_id = CLAP_CORE_EVENT_SPACE_ID;
      ev->param.header.type = CLAP_EVENT_PARAM_VALUE;
      ev->param.param_id = (clap_id)pid;
      ev->param.cookie = NULL;
      ev->param.note_id = -1;
      ev->param.port_index = -1;
      ev->param.channel = -1;
      ev->param.key = -1;
      ev->param.value = val;
    }
  }
  if (nev > 1) qsort(H.events, nev, sizeof(union Ev), ev_cmp);

  EvList in;
  memset(&in, 0, sizeof(in));
  in.iface.ctx = &in;
  in.iface.size = evlist_size;
  in.iface.get = evlist_get;
  in.evs = H.events;
  in.count = nev;
  OutList out;
  memset(&out, 0, sizeof(out));
  out.iface.ctx = &out;
  out.iface.try_push = outlist_push;

  clap_audio_buffer_t abuf_in[MAX_IN_BUSES], abuf_out[MAX_OUT_BUSES];
  memset(abuf_in, 0, sizeof(abuf_in));
  memset(abuf_out, 0, sizeof(abuf_out));
  const uint32_t n_in = H.audio_in_ports < MAX_IN_BUSES ? H.audio_in_ports : MAX_IN_BUSES;
  const uint32_t n_out = H.audio_out_ports < MAX_OUT_BUSES ? H.audio_out_ports : MAX_OUT_BUSES;
  for (uint32_t b = 0; b < n_in; b++) {
    abuf_in[b].data32 = H.in_ptrs[b];
    abuf_in[b].channel_count = H.in_ch[b];
  }
  for (uint32_t b = 0; b < n_out; b++) {
    abuf_out[b].data32 = H.out_ptrs[b];
    abuf_out[b].channel_count = H.out_ch[b];
    memset(H.out_ptrs[b][0], 0, (size_t)frames * 4);
    memset(H.out_ptrs[b][1], 0, (size_t)frames * 4);
  }

  /* Musical transport: merge the request's transport object into the sticky
   * host transport, then hand it to the plugin on every process() call. */
  JVal *trReq = jget(req, "transport");
  if (trReq && trReq->type == J_OBJ) {
    double bpmVal = jnum(trReq, "bpm", 0);
    if (bpmVal > 0) H.tr.tempo = bpmVal;
    H.tr.song_pos_beats = (clap_beattime)llround(jnum(trReq, "songPosBeats", 0) * (double)CLAP_BEATTIME_FACTOR);
    H.tr.song_pos_seconds = (clap_sectime)llround(jnum(trReq, "songPosSeconds", 0) * (double)CLAP_SECTIME_FACTOR);
    H.tr.bar_start = (clap_beattime)llround(jnum(trReq, "barStartBeats", 0) * (double)CLAP_BEATTIME_FACTOR);
    H.tr.bar_number = (int32_t)llround(jnum(trReq, "barNumber", 0));
    double tsigN = jnum(trReq, "tsigNum", 0), tsigD = jnum(trReq, "tsigDenom", 0);
    if (tsigN > 0 && tsigD > 0) {
      H.tr.tsig_num = (uint16_t)tsigN;
      H.tr.tsig_denom = (uint16_t)tsigD;
    }
    H.trPlaying = jbool(trReq, "playing", 0);
  }
  H.tr.flags = CLAP_TRANSPORT_HAS_TEMPO | CLAP_TRANSPORT_HAS_BEATS_TIMELINE |
               CLAP_TRANSPORT_HAS_SECONDS_TIMELINE | CLAP_TRANSPORT_HAS_TIME_SIGNATURE;
  if (H.trPlaying) H.tr.flags |= CLAP_TRANSPORT_IS_PLAYING;

  clap_process_t proc;
  memset(&proc, 0, sizeof(proc));
  proc.steady_time = block_start;
  proc.frames_count = frames;
  proc.transport = &H.tr;
  proc.audio_inputs = n_in > 0 ? abuf_in : NULL;
  proc.audio_inputs_count = n_in;
  proc.audio_outputs = n_out > 0 ? abuf_out : NULL;
  proc.audio_outputs_count = n_out;
  proc.in_events = &in.iface;
  proc.out_events = &out.iface;

  clap_process_status st = H.plugin->process(H.plugin, &proc);
  H.clock += frames;
  if (st == CLAP_PROCESS_ERROR) {
    write_err("PROCESS_FAILED", "plugin process returned error");
    return 0;
  }
  fputs("{\"ok\":true}\n", stdout);
  uint32_t olen = frames * 8 * nout;
  fwrite(&olen, 4, 1, stdout);
  for (uint32_t b = 0; b < nout; b++) {
    if (H.out_ch[b] == 1) memcpy(H.out_ptrs[b][1], H.out_ptrs[b][0], (size_t)frames * 4);
    fwrite(H.out_ptrs[b][0], 4, frames, stdout);
    fwrite(H.out_ptrs[b][1], 4, frames, stdout);
  }
  fflush(stdout);
  return 0;
}

static int op_params(void) {
  if (!H.plugin) { write_err("NOT_LOADED", "no plugin loaded"); return 0; }
  fputs("{\"ok\":true,\"params\":", stdout);
  print_params();
  fputs(",\"latency\":", stdout);
  printf("%u,\"extensions\":", H.latency && H.active ? H.latency->get(H.plugin) : H.last_latency);
  print_extensions();
  fputs("}\n", stdout);
  fflush(stdout);
  return 0;
}

static int op_get_param(const JVal *req) {
  if (!H.plugin || !H.params) { write_err("UNSUPPORTED", "no params extension"); return 0; }
  double pid = jnum(req, "id", -1);
  double val = 0;
  if (pid < 0 || !H.params->get_value || !H.params->get_value(H.plugin, (clap_id)pid, &val)) {
    write_err("NOT_FOUND", "unknown param id");
    return 0;
  }
  printf("{\"ok\":true,\"value\":%.17g}\n", val);
  fflush(stdout);
  return 0;
}

static int op_set_param(const JVal *req) {
  if (!H.plugin || !H.params) { write_err("UNSUPPORTED", "no params extension"); return 0; }
  double pid = jnum(req, "id", -1);
  double val = jnum(req, "value", 0);
  if (pid < 0 || apply_param((clap_id)pid, val) != 0) {
    write_err("NOT_FOUND", "unknown param id or set failed");
    return 0;
  }
  double cur = val;
  if (H.params->get_value) H.params->get_value(H.plugin, (clap_id)pid, &cur);
  printf("{\"ok\":true,\"value\":%.17g}\n", cur);
  fflush(stdout);
  return 0;
}

/* ---- preset discovery + load --------------------------------------------- */

typedef struct PresetItem {
  char *name;
  char *loadKey;
  char *plugin;
  uint32_t flags;
} PresetItem;

typedef struct PresetReceiver {
  clap_preset_discovery_metadata_receiver_t iface;
  PresetItem *items;
  int n, cap;
} PresetReceiver;

static void CLAP_ABI rec_on_error(const clap_preset_discovery_metadata_receiver_t *r, int32_t e, const char *m) {
  (void)r; (void)e; (void)m;
}
static bool CLAP_ABI rec_begin_preset(const clap_preset_discovery_metadata_receiver_t *r,
                                      const char *name, const char *load_key) {
  PresetReceiver *rc = (PresetReceiver *)r;
  if (rc->n >= rc->cap) {
    if (rc->cap >= 256) return false;
    int nc = rc->cap ? rc->cap * 2 : 16;
    PresetItem *ni = realloc(rc->items, sizeof(PresetItem) * (size_t)nc);
    if (!ni) return false;
    rc->items = ni;
    rc->cap = nc;
  }
  PresetItem *it = &rc->items[rc->n++];
  it->name = name ? xstrdup(name) : NULL;
  it->loadKey = load_key ? xstrdup(load_key) : NULL;
  it->plugin = NULL;
  it->flags = 0;
  return true;
}
static void CLAP_ABI rec_add_plugin_id(const clap_preset_discovery_metadata_receiver_t *r,
                                       const clap_universal_plugin_id_t *pid) {
  PresetReceiver *rc = (PresetReceiver *)r;
  if (rc->n > 0 && pid && pid->id) rc->items[rc->n - 1].plugin = xstrdup(pid->id);
}
static void CLAP_ABI rec_set_soundpack_id(const clap_preset_discovery_metadata_receiver_t *r, const char *s) {
  (void)r; (void)s;
}
static void CLAP_ABI rec_set_flags(const clap_preset_discovery_metadata_receiver_t *r, uint32_t flags) {
  PresetReceiver *rc = (PresetReceiver *)r;
  if (rc->n > 0) rc->items[rc->n - 1].flags = flags;
}
static void CLAP_ABI rec_add_creator(const clap_preset_discovery_metadata_receiver_t *r, const char *s) {
  (void)r; (void)s;
}
static void CLAP_ABI rec_set_description(const clap_preset_discovery_metadata_receiver_t *r, const char *s) {
  (void)r; (void)s;
}
static void CLAP_ABI rec_set_timestamps(const clap_preset_discovery_metadata_receiver_t *r,
                                        clap_timestamp c, clap_timestamp m) {
  (void)r; (void)c; (void)m;
}
static void CLAP_ABI rec_add_feature(const clap_preset_discovery_metadata_receiver_t *r, const char *s) {
  (void)r; (void)s;
}
static void CLAP_ABI rec_add_extra_info(const clap_preset_discovery_metadata_receiver_t *r,
                                       const char *k, const char *v) {
  (void)r; (void)k; (void)v;
}

#define MAX_DISCOVERY_LOCS 8
typedef struct HostIndexer {
  clap_preset_discovery_indexer_t iface;
  struct { uint32_t kind; char *location; } locs[MAX_DISCOVERY_LOCS];
  int nlocs;
} HostIndexer;

static bool CLAP_ABI ix_declare_filetype(const clap_preset_discovery_indexer_t *i,
                                         const clap_preset_discovery_filetype_t *f) {
  (void)i; (void)f;
  return true;
}
static bool CLAP_ABI ix_declare_location(const clap_preset_discovery_indexer_t *i,
                                         const clap_preset_discovery_location_t *loc) {
  HostIndexer *ix = (HostIndexer *)i;
  if (!loc || ix->nlocs >= MAX_DISCOVERY_LOCS) return false;
  ix->locs[ix->nlocs].kind = loc->kind;
  ix->locs[ix->nlocs].location = loc->location ? xstrdup(loc->location) : NULL;
  ix->nlocs++;
  return true;
}
static bool CLAP_ABI ix_declare_soundpack(const clap_preset_discovery_indexer_t *i,
                                          const clap_preset_discovery_soundpack_t *s) {
  (void)i; (void)s;
  return true;
}
static const void *CLAP_ABI ix_get_extension(const clap_preset_discovery_indexer_t *i, const char *id) {
  (void)i; (void)id;
  return NULL;
}

static void init_receiver(PresetReceiver *rc) {
  memset(rc, 0, sizeof(*rc));
  rc->iface.receiver_data = rc;
  rc->iface.on_error = rec_on_error;
  rc->iface.begin_preset = rec_begin_preset;
  rc->iface.add_plugin_id = rec_add_plugin_id;
  rc->iface.set_soundpack_id = rec_set_soundpack_id;
  rc->iface.set_flags = rec_set_flags;
  rc->iface.add_creator = rec_add_creator;
  rc->iface.set_description = rec_set_description;
  rc->iface.set_timestamps = rec_set_timestamps;
  rc->iface.add_feature = rec_add_feature;
  rc->iface.add_extra_info = rec_add_extra_info;
}

static int op_list_presets(const JVal *req) {
  const char *want = jstr(req, "plugin");
  if (!H.entry) { write_err("NOT_LOADED", "no plugin binary loaded"); return 0; }
  const clap_preset_discovery_factory_t *f =
      (const clap_preset_discovery_factory_t *)H.entry->get_factory(CLAP_PRESET_DISCOVERY_FACTORY_ID);
  if (!f || !f->count || f->count(f) == 0) {
    write_json("{\"ok\":true,\"supported\":false,\"presets\":[]}");
    return 0;
  }
  HostIndexer ix;
  memset(&ix, 0, sizeof(ix));
  ix.iface.clap_version = (clap_version_t)CLAP_VERSION_INIT;
  ix.iface.name = "Soundloop";
  ix.iface.vendor = "Soundloop";
  ix.iface.declare_filetype = ix_declare_filetype;
  ix.iface.declare_location = ix_declare_location;
  ix.iface.declare_soundpack = ix_declare_soundpack;
  ix.iface.get_extension = ix_get_extension;

  PresetReceiver rc;
  init_receiver(&rc);

  uint32_t np = f->count(f);
  for (uint32_t pi = 0; pi < np; pi++) {
    const clap_preset_discovery_provider_descriptor_t *d = f->get_descriptor(f, pi);
    if (!d || !d->id) continue;
    const clap_preset_discovery_provider_t *prov = f->create(f, &ix.iface, d->id);
    if (!prov) continue;
    if (prov->init(prov))
      for (int li = 0; li < ix.nlocs; li++)
        prov->get_metadata(prov, ix.locs[li].kind, ix.locs[li].location, &rc.iface);
    prov->destroy(prov);
  }

  fputs("{\"ok\":true,\"supported\":true,\"presets\":[", stdout);
  int first = 1;
  for (int i = 0; i < rc.n; i++) {
    PresetItem *it = &rc.items[i];
    if (want && *want && it->plugin && strcmp(it->plugin, want) != 0) continue;
    if (!first) putchar(',');
    first = 0;
    putchar('{'); print_key("name"); print_json_str(it->name ? it->name : "");
    putchar(','); print_key("loadKey"); print_json_str(it->loadKey ? it->loadKey : "");
    printf(",\"flags\":%u", it->flags);
    putchar(','); print_key("plugin"); print_json_str(it->plugin ? it->plugin : "");
    putchar('}');
  }
  fputs("]}\n", stdout);
  fflush(stdout);
  for (int i = 0; i < rc.n; i++) {
    free(rc.items[i].name); free(rc.items[i].loadKey); free(rc.items[i].plugin);
  }
  free(rc.items);
  for (int i = 0; i < ix.nlocs; i++) free(ix.locs[i].location);
  return 0;
}

static int op_load_preset(const JVal *req) {
  if (!H.plugin) { write_err("NOT_LOADED", "no plugin loaded"); return 0; }
  const clap_plugin_preset_load_t *pl =
      (const clap_plugin_preset_load_t *)H.plugin->get_extension(H.plugin, CLAP_EXT_PRESET_LOAD);
  if (!pl || !pl->from_location) { write_err("UNSUPPORTED", "no preset-load extension"); return 0; }
  const char *key = jstr(req, "loadKey");
  if (!key) { write_err("BAD_REQUEST", "missing loadKey"); return 0; }
  double kind = jnum(req, "kind", 1); /* CLAP_PRESET_DISCOVERY_LOCATION_PLUGIN */
  const char *loc = jstr(req, "location");
  if (!pl->from_location(H.plugin, (uint32_t)kind, loc, key)) {
    write_err("STATE_FAILED", "preset load failed");
    return 0;
  }
  write_json("{\"ok\":true}");
  return 0;
}

typedef struct MemStream { uint8_t *buf; size_t len; size_t cap; size_t pos; int err; int too_big; } MemStream;
static int64_t CLAP_ABI ostream_write(const clap_ostream_t *s, const void *buf, uint64_t size) {
  MemStream *m = (MemStream *)s->ctx;
  if (size > MAX_STATE || m->len + size > MAX_STATE) { m->err = 1; m->too_big = 1; return -1; }
  if (m->len + size > m->cap) {
    size_t cap = m->cap ? m->cap : 256;
    while (cap < m->len + size) cap *= 2;
    uint8_t *nb = realloc(m->buf, cap);
    if (!nb) { m->err = 1; return -1; }
    m->buf = nb; m->cap = cap;
  }
  memcpy(m->buf + m->len, buf, (size_t)size);
  m->len += (size_t)size;
  return (int64_t)size;
}
static int64_t CLAP_ABI istream_read(const clap_istream_t *s, void *buf, uint64_t size) {
  MemStream *m = (MemStream *)s->ctx;
  size_t avail = m->len - m->pos;
  if (size > avail) size = avail;
  memcpy(buf, m->buf + m->pos, (size_t)size);
  m->pos += (size_t)size;
  return (int64_t)size;
}

/* Large state moves as a binary file inside SOUNDLOOP_STATE_DIR (a private
 * per-worker temp dir). Requests name a bare file; anything with a path
 * separator, a leading dot or odd characters is refused. */
static char *state_dir;

static void init_state_dir(void) {
#ifdef _WIN32
  wchar_t w[1024];
  DWORD n = GetEnvironmentVariableW(L"SOUNDLOOP_STATE_DIR", w, 1024);
  if (n == 0 || n >= 1024) return;
  int u = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  if (u <= 0) return;
  state_dir = malloc((size_t)u);
  if (state_dir && WideCharToMultiByte(CP_UTF8, 0, w, -1, state_dir, u, NULL, NULL) <= 0) { free(state_dir); state_dir = NULL; }
#else
  const char *d = getenv("SOUNDLOOP_STATE_DIR");
  if (d && *d) state_dir = xstrdup(d);
#endif
}

static FILE *open_state_file(const char *name, const char *mode) {
  if (!state_dir || !name || !*name || strlen(name) > 64 || name[0] == '.') return NULL;
  for (const char *c = name; *c; c++)
    if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '-' || *c == '_' || *c == '.'))
      return NULL;
  size_t n = strlen(state_dir) + strlen(name) + 2;
  char *path = malloc(n);
  if (!path) return NULL;
  snprintf(path, n, "%s/%s", state_dir, name);
  FILE *f = NULL;
#ifdef _WIN32
  int wl = MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0);
  wchar_t *wp = wl > 0 ? (wchar_t *)malloc((size_t)wl * sizeof(wchar_t)) : NULL;
  if (wp && MultiByteToWideChar(CP_UTF8, 0, path, -1, wp, wl) > 0) {
    wchar_t wm[4] = {0};
    for (int i = 0; mode[i] && i < 3; i++) wm[i] = (wchar_t)mode[i];
    f = _wfopen(wp, wm);
  }
  free(wp);
#else
  f = fopen(path, mode);
#endif
  free(path);
  return f;
}

static int op_save_state(const JVal *req) {
  if (!H.plugin || !H.state) { write_err("UNSUPPORTED", "no state extension"); return 0; }
  const char *file = jstr(req, "file");
  MemStream m; memset(&m, 0, sizeof(m));
  clap_ostream_t os;
  os.ctx = &m;
  os.write = ostream_write;
  if (!H.state->save(H.plugin, &os) || m.err) {
    free(m.buf);
    if (m.too_big) write_err("STATE_TOO_LARGE", "plugin state exceeds 64 MiB");
    else write_err("STATE_FAILED", "plugin state save failed");
    return 0;
  }
  if (m.len <= STATE_INLINE_MAX) {
    size_t blen = 0;
    char *b64 = b64encode(m.buf, m.len, &blen);
    size_t bytes = m.len;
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
  int ok = fwrite(m.buf, 1, m.len, f) == m.len;
  ok = (fclose(f) == 0) && ok;
  size_t bytes = m.len;
  free(m.buf);
  if (!ok) { write_err("STATE_FAILED", "state file write failed"); return 0; }
  printf("{\"ok\":true,\"stateFile\":\"%s\",\"bytes\":%zu}\n", file, bytes);
  fflush(stdout);
  return 0;
}

static int op_load_state(const JVal *req) {
  if (!H.plugin || !H.state) { write_err("UNSUPPORTED", "no state extension"); return 0; }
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
    raw = malloc(rawlen ? rawlen : 1);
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
  MemStream m; memset(&m, 0, sizeof(m));
  m.buf = raw; m.len = rawlen;
  clap_istream_t is;
  is.ctx = &m;
  is.read = istream_read;
  int ok = H.state->load(H.plugin, &is) && m.pos == m.len;
  free(raw);
  if (!ok) { write_err("STATE_FAILED", "plugin state load failed"); return 0; }
  write_json("{\"ok\":true}");
  return 0;
}

/* Reads one bounded line from stdin; returns length or -1 on EOF/too long. */
static ssize_t read_line(char **buf, size_t *cap) {
  size_t n = 0;
  int c;
  for (;;) {
    c = getchar();
    if (c == EOF) {
      if (n == 0) return -1;
      break;
    }
    if (c == '\n') break;
    if (n >= MAX_LINE) {
      /* drain rest of oversized line */
      while ((c = getchar()) != EOF && c != '\n') {}
      errno = E2BIG;
      return -2;
    }
    if (n + 1 >= *cap) {
      size_t nc = *cap ? *cap * 2 : 4096;
      if (nc > MAX_LINE + 1) nc = MAX_LINE + 1;
      char *nb = realloc(*buf, nc);
      if (!nb) return -1;
      *buf = nb; *cap = nc;
    }
    (*buf)[n++] = (char)c;
  }
  if (n + 1 >= *cap) {
    size_t nc = *cap ? *cap * 2 : 4096;
    char *nb = realloc(*buf, nc);
    if (!nb) return -1;
    *buf = nb; *cap = nc;
  }
  if (n > 0 && (*buf)[n - 1] == '\r') n--;
  (*buf)[n] = 0;
  return (ssize_t)n;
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
  setvbuf(stdout, NULL, _IOFBF, 65536);
  init_host_struct();
  init_transport();
  init_state_dir();
  char *line = NULL;
  size_t cap = 0;
  for (;;) {
    errno = 0;
    ssize_t n = read_line(&line, &cap);
    if (n == -1) break;
    if (n == -2) { write_err("BAD_REQUEST", "line too long"); continue; }
    if (n == 0) continue;
    /* Shrink an oversized-line buffer back to 64 KiB so peak retention ends. */
    if (cap > 65536 && n <= 65536) {
      char *nb = realloc(line, 65536);
      if (nb) { line = nb; cap = 65536; }
    }
    arena_pos = 0;
    const char *p = line, *end = line + n;
    JVal *req = parse_value(&p, end, 0);
    skip_ws(&p, end);
    if (!req || req->type != J_OBJ || p != end) {
      jfree(req);
      write_err("BAD_REQUEST", "invalid JSON");
      continue;
    }
    const char *op = jstr(req, "op");
    if (!op) {
      jfree(req);
      write_err("BAD_REQUEST", "missing op");
      continue;
    }
    if (strcmp(op, "process") == 0) {
      /* Do not reset arena until after op_process used req. */
      int r = op_process(req);
      jfree(req);
      if (r != 0) break;
      continue;
    }
    if (strcmp(op, "list") == 0) op_list(req);
    else if (strcmp(op, "init") == 0) op_init(req, NULL, 0);
    else if (strcmp(op, "activate") == 0) op_activate(req);
    else if (strcmp(op, "deactivate") == 0) op_deactivate();
    else if (strcmp(op, "reset") == 0) op_reset();
    else if (strcmp(op, "params") == 0) op_params();
    else if (strcmp(op, "get_param") == 0) op_get_param(req);
    else if (strcmp(op, "set_param") == 0) op_set_param(req);
    else if (strcmp(op, "save_state") == 0) op_save_state(req);
    else if (strcmp(op, "load_state") == 0) op_load_state(req);
    else if (strcmp(op, "list_presets") == 0) op_list_presets(req);
    else if (strcmp(op, "load_preset") == 0) op_load_preset(req);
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
