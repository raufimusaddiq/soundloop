/* host-common.h — protocol plumbing shared by clap-host.c and vst3-host.cpp:
 * bounded arena JSON parser, base64, JSON output helpers, stdin line/frame
 * readers. Header-only, `static`, valid as both C11 and C++17 (explicit casts). */
#ifndef SOUNDLOOP_HOST_COMMON_H
#define SOUNDLOOP_HOST_COMMON_H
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

static char *xstrdup(const char *s) {
  if (!s) return NULL;
  size_t n = strlen(s) + 1;
  char *p = (char *)malloc(n);
  if (p) memcpy(p, s, n);
  return p;
}

/* State: up to 64 MiB raw. States <= STATE_INLINE_MAX travel base64 inside the
 * JSON control line (so MAX_LINE stays small and read_line never balloons);
 * larger ones move as binary files in SOUNDLOOP_STATE_DIR (see op_*_state).
 * A host may predefine these before including this header (vst3-host: inline only). */
#ifndef MAX_STATE
#define MAX_STATE (64u * 1024u * 1024u)
#define STATE_INLINE_MAX (256u * 1024u)
#endif
#define MAX_STATE_B64 (4u * ((STATE_INLINE_MAX + 2u) / 3u))
#define MAX_LINE (MAX_STATE_B64 + 64u * 1024u)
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
  char *s = (char *)malloc(cap);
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
      char *ns = (char *)realloc(s, nc);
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
  JVal *j = (JVal *)aalloc(sizeof(JVal));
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
    JVal *j = (JVal *)aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_OBJ;
    int cap = 8;
    j->keys = (char **)malloc(sizeof(char *) * (size_t)cap);
    j->vals = (JVal **)malloc(sizeof(JVal *) * (size_t)cap);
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
        char **nk = (char **)realloc(j->keys, sizeof(char *) * (size_t)cap);
        if (!nk) { free(key); jfree(v); goto fail_obj; }
        j->keys = nk;
        JVal **nv = (JVal **)realloc(j->vals, sizeof(JVal *) * (size_t)cap);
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
    JVal *j = (JVal *)aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_ARR;
    int cap = 8;
    j->items = (JVal **)malloc(sizeof(JVal *) * (size_t)cap);
    if (!j->items) return NULL;
    skip_ws(p, end);
    if (*p < end && **p == ']') { (*p)++; return j; }
    for (;;) {
      JVal *v = parse_value(p, end, depth + 1);
      if (!v) goto fail_arr;
      if (j->n == cap) {
        if (cap >= 4096) { jfree(v); goto fail_arr; }
        cap *= 2;
        JVal **ni = (JVal **)realloc(j->items, sizeof(JVal *) * (size_t)cap);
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
    JVal *j = (JVal *)aalloc(sizeof(JVal));
    if (!j) { free(s); return NULL; }
    j->type = J_STR;
    j->str = s;
    j->len = len;
    return j;
  }
  if (end - *p >= 4 && memcmp(*p, "true", 4) == 0) {
    *p += 4;
    JVal *j = (JVal *)aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_BOOL; j->b = 1;
    return j;
  }
  if (end - *p >= 5 && memcmp(*p, "false", 5) == 0) {
    *p += 5;
    JVal *j = (JVal *)aalloc(sizeof(JVal));
    if (!j) return NULL;
    j->type = J_BOOL; j->b = 0;
    return j;
  }
  if (end - *p >= 4 && memcmp(*p, "null", 4) == 0) {
    *p += 4;
    JVal *j = (JVal *)aalloc(sizeof(JVal));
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
  char *out = (char *)malloc(olen + 1);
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
  uint8_t *out = (uint8_t *)malloc(olen + 1);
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

static int read_exact(void *buf, size_t n) {
  size_t got = 0;
  while (got < n) {
    size_t r = fread((char *)buf + got, 1, n - got, stdin);
    if (r == 0) return -1;
    got += r;
  }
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
      char *nb = (char *)realloc(*buf, nc);
      if (!nb) return -1;
      *buf = nb; *cap = nc;
    }
    (*buf)[n++] = (char)c;
  }
  if (n + 1 >= *cap) {
    size_t nc = *cap ? *cap * 2 : 4096;
    char *nb = (char *)realloc(*buf, nc);
    if (!nb) return -1;
    *buf = nb; *cap = nc;
  }
  if (n > 0 && (*buf)[n - 1] == '\r') n--;
  (*buf)[n] = 0;
  return (ssize_t)n;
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
  state_dir = (char *)malloc((size_t)u);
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
  char *path = (char *)malloc(n);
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

#endif /* SOUNDLOOP_HOST_COMMON_H */
