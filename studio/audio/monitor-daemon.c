/* studio/audio/monitor-daemon.c — native playback daemon for live monitoring.
 *
 * Newline-JSON control on stdin, one JSON reply per command on stdout. Audio
 * comes from pre-rendered float32 buffers ("slots", loaded from a WAV or a raw
 * interleaved-float32 file); the audio callback only mixes them, so it never
 * allocates, locks or does I/O. Control -> audio traffic is a lock-free SPSC
 * command ring; audio -> control state is published through atomics.
 *
 * Devices: "default" (WASAPI / CoreAudio / PipeWire-Pulse-ALSA via miniaudio),
 * "null" (miniaudio's software device: real-time clocked, no hardware) and
 * "offline" (no device: the same mixer is driven by `pump`, deterministic CI).
 * `--null` forces the null device whatever init asks for.
 *
 * Commands: init load play pause seek loop swap gain mute status pump stall
 * stream_open stream_push stream_close quit
 * Click-free: swap/seek/pause/play crossfade through a short "ghost" voice.
 * Underrun = an audio callback that took longer than its own buffer duration,
 * or a streaming period that found the PCM ring dry (the playhead stalls).
 */
#define MA_NO_DECODING
#define MA_NO_ENCODING
#define MA_NO_GENERATION
#define MA_NO_RESOURCE_MANAGER
#define MA_NO_NODE_GRAPH
#define MA_NO_ENGINE
#define MINIAUDIO_IMPLEMENTATION
#include "vendor/miniaudio.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#else
#include <time.h>
#endif

#define MAX_SLOTS 8
#define MAX_CH 8
#define RING 256
#define FADE_FRAMES 128 /* declick / crossfade length (~2.7 ms @ 48 kHz) */
#define LINE_MAX_BYTES 16384
#define MAX_PUMP_FRAMES (48000 * 3600)
#define STREAM_CAP_DEFAULT 4096
#define STREAM_CAP_MIN 256
#define STREAM_CAP_MAX (1 << 19) /* power of two: head/cap stays aligned for 2^32 frames (minor #7) */

typedef long long i64;

/* ---- clock --------------------------------------------------------------- */
static double now_ns(void) {
#ifdef _WIN32
    static LARGE_INTEGER f;
    LARGE_INTEGER c;
    if (!f.QuadPart) QueryPerformanceFrequency(&f);
    QueryPerformanceCounter(&c);
    return (double)c.QuadPart * 1e9 / (double)f.QuadPart;
#else
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec * 1e9 + (double)t.tv_nsec;
#endif
}

/* ---- state ---------------------------------------------------------------- */
typedef struct { float *data; i64 frames; double barFrames; int bars; } Slot;
enum { C_PLAY = 1, C_PAUSE, C_SEEK, C_LOOP, C_SWAP, C_GAIN, C_MUTE, C_STALL, C_STREAM_OPEN, C_STREAM_CLOSE };
typedef struct { int type, slot, flag; i64 a, b; double d; } Cmd;

/* ---- streaming slot: continuous PCM feed (stream_open/push/close) ----------
 * The live monitor renders the graph block-by-block ahead of playback and
 * pushes raw interleaved float32 chunks into a bounded ring. The audio thread
 * only pulls from it (never allocates, locks or does I/O); a dry ring stalls
 * the playhead, outputs silence and counts one underrun per period. Loops and
 * seeks belong to the producer: it re-pushes from the loop start / seek point. */
typedef struct {
    float *ring;            /* cap * g_ch interleaved; published by C_STREAM_OPEN */
    ma_uint32 cap;
    ma_uint32 head, tail;   /* head: control producer; tail: audio consumer */
    int on;
} Stream;
static Stream S;
static float *g_str_ring;   /* ring staged by stream_open, taken by apply() */
static ma_uint32 g_str_cap;
static float *g_str_retired; /* previous ring retired by apply(); control thread frees it */
static float *g_str_pending_site; /* ring staged for a stream_open that has not applied yet */
static ma_uint64 P_str_underruns, P_str_pushed, P_str_consumed;

static ma_context g_ctx;
static ma_device g_dev;
static int g_ctx_ok, g_dev_ok, g_inited, g_offline;
static int g_sr, g_ch, g_buf;
static const char *g_backend = "none";
static int g_force_null;

static double g_gain_db_target; /* written by the audio thread; read for status only */
static Slot g_slot[MAX_SLOTS];
static Cmd g_ring[RING];
static ma_uint32 g_head, g_tail; /* head: producer, tail: consumer */
static ma_uint32 g_enq_seq, g_done_seq;

/* audio-thread-owned engine state */
static struct {
    int playing, active, pend, pend_armed, loop_on, muted;
    i64 frame, pend_at, loop_s, loop_e;
    double gain_t, gain_c; /* target / smoothed linear gain */
    int fade_n;            /* main voice fade-in progress */
    int g_on, g_slot, g_n; /* ghost voice (fading-out previous source) */
    i64 g_pos;
    double g_g0;
    i64 swaps, loops;
    ma_uint32 stall_us;
} E;

/* published for the control thread */
static ma_uint64 P_frame, P_underruns, P_swaps, P_loops;
static ma_uint32 P_playing, P_busy, P_active, P_pend;

static double dbtolin(double db) { return pow(10.0, db / 20.0); }

/* ---- mixer ---------------------------------------------------------------- */
static float slot_at(const Slot *s, i64 pos, int ch) {
    return (s->data && pos >= 0 && pos < s->frames) ? s->data[pos * g_ch + ch] : 0.0f;
}
static double main_gain(void) { return E.fade_n >= FADE_FRAMES ? 1.0 : (double)E.fade_n / FADE_FRAMES; }
static void start_ghost(int slot, i64 pos) {
    if (slot < 0 || !E.playing) return;
    E.g_on = 1; E.g_slot = slot; E.g_pos = pos; E.g_n = 0; E.g_g0 = main_gain();
}
static void do_swap(void) {
    int old = E.active;
    if (old != E.pend) start_ghost(old, E.frame);
    E.active = E.pend; E.pend = -1; E.pend_armed = 0; E.fade_n = 0; E.swaps++;
}
static void publish(void) {
    unsigned busy = 0;
    if (E.active >= 0) busy |= 1u << E.active;
    if (E.pend >= 0) busy |= 1u << E.pend;
    if (E.g_on) busy |= 1u << E.g_slot;
    ma_atomic_exchange_32(&P_busy, busy);
    ma_atomic_exchange_32(&P_playing, (ma_uint32)E.playing);
    ma_atomic_exchange_32(&P_active, (ma_uint32)(E.active + 1));
    ma_atomic_exchange_32(&P_pend, (ma_uint32)(E.pend + 1));
    ma_atomic_exchange_64(&P_frame, (ma_uint64)E.frame);
    ma_atomic_exchange_64(&P_swaps, (ma_uint64)E.swaps);
    ma_atomic_exchange_64(&P_loops, (ma_uint64)E.loops);
}

static void apply(const Cmd *c) {
    switch (c->type) {
    case C_PLAY:
        if (!E.playing) { E.playing = 1; E.fade_n = 0; }
        break;
    case C_PAUSE:
        if (E.playing) { start_ghost(E.active, E.frame); E.playing = 0; }
        break;
    case C_SEEK:
        if (E.playing) { start_ghost(E.active, E.frame); E.fade_n = 0; }
        E.frame = c->a;
        break;
    case C_LOOP: E.loop_s = c->a; E.loop_e = c->b; E.loop_on = c->flag; break;
    case C_SWAP:
        if (c->slot == E.active) break;
        E.pend = c->slot;
        if (!(c->flag & 1) || !E.playing) { do_swap(); if (c->flag & 2) E.swaps--; break; }
        {
            double bf = g_slot[E.active >= 0 ? E.active : c->slot].barFrames;
            i64 at = bf > 0 ? (i64)ceil((double)E.frame / bf - 1e-9) : E.frame;
            E.pend_at = bf > 0 ? (i64)floor((double)at * bf + 0.5) : E.frame;
            if (E.pend_at <= E.frame) do_swap(); else E.pend_armed = 1;
        }
        break;
    case C_GAIN: g_gain_db_target = c->d; break;
    case C_MUTE: E.muted = c->flag; break;
    case C_STALL: E.stall_us = (ma_uint32)c->a; break;
    case C_STREAM_OPEN: {
        /* RT thread: swap pointers only. The retired ring is published for the
         * control thread to free (free() must never run on the audio thread). */
        g_str_retired = S.ring;
        S.ring = g_str_ring; S.cap = g_str_cap;
        g_str_ring = NULL;
        ma_atomic_exchange_32(&S.head, 0);
        ma_atomic_exchange_32(&S.tail, 0);
        S.on = 1;
        E.frame = 0; E.pend = -1; E.pend_armed = 0; E.g_on = 0;
        break;
    }
    case C_STREAM_CLOSE: {
        /* RT thread: swap pointers only (see C_STREAM_OPEN). */
        S.on = 0;
        g_str_retired = S.ring; S.ring = NULL; S.cap = 0;
        if (E.active < 0) E.playing = 0; /* no slot source left: playback ends */
        break;
    }
    }
}

static void drain(void) {
    for (;;) {
        ma_uint32 t = ma_atomic_load_32(&g_tail);
        if (t == ma_atomic_load_32(&g_head)) break;
        Cmd c = g_ring[t % RING];
        apply(&c);
        ma_atomic_exchange_32(&g_tail, t + 1);
        ma_atomic_fetch_add_32(&g_done_seq, 1);
    }
    E.gain_t = E.muted ? 0.0 : dbtolin(g_gain_db_target);
    publish();
}

/* Burst-pull up to n frames of the streaming ring into dst (interleaved).
 * Returns the frames pulled; the tail advances only for pulled frames, so a
 * dry ring stalls the playhead instead of skipping audio. */
static int stream_pull(float *dst, ma_uint32 n) {
    ma_uint32 q = ma_atomic_load_32(&S.head) - ma_atomic_load_32(&S.tail);
    ma_uint32 m = q < n ? q : n;
    if (!m) return 0;
    ma_uint32 t = ma_atomic_load_32(&S.tail);
    ma_uint32 off = t % S.cap;
    ma_uint32 n1 = S.cap - off;
    if (n1 > m) n1 = m;
    memcpy(dst, S.ring + (size_t)off * g_ch, (size_t)n1 * g_ch * sizeof(float));
    if (m > n1) memcpy(dst + (size_t)n1 * g_ch, S.ring, (size_t)(m - n1) * g_ch * sizeof(float));
    ma_atomic_exchange_32(&S.tail, t + m);
    ma_atomic_fetch_add_64(&P_str_consumed, (ma_uint64)m);
    return (int)m;
}

static void mix(float *out, ma_uint32 n) {
    const double coef = 1.0 - exp(-1.0 / (0.005 * g_sr));
    int stream_got = 0;
    if (E.playing && S.on) {
        stream_got = stream_pull(out, n);
        if ((ma_uint32)stream_got < n) ma_atomic_fetch_add_64(&P_str_underruns, 1);
    }
    for (ma_uint32 i = 0; i < n; i++) {
        float *o = out + (size_t)i * g_ch;
        double s[MAX_CH] = {0};
        E.gain_c += (E.gain_t - E.gain_c) * coef;
        if (E.playing) {
            if (S.on) {
                /* Streaming source: stream_pull already burst-filled `out` with
                 * this period's frames. A dry ring outputs silence and stalls
                 * the playhead; loop wraps are the producer's job (it re-pushes
                 * from the loop start), so no wrap happens here. */
                if ((ma_uint32)i < (ma_uint32)stream_got) {
                    if (E.pend_armed && E.frame >= E.pend_at) do_swap();
                    const double mg = main_gain();
                    for (int c = 0; c < g_ch; c++) s[c] += mg * (double)o[c];
                    if (E.fade_n < FADE_FRAMES) E.fade_n++;
                    E.frame++;
                }
            } else if (E.active >= 0) {
                if (E.pend_armed && E.frame >= E.pend_at) do_swap();
                const Slot *a = &g_slot[E.active];
                double mg = main_gain();
                for (int c = 0; c < g_ch; c++) s[c] += mg * slot_at(a, E.frame, c);
                if (E.fade_n < FADE_FRAMES) E.fade_n++;
                E.frame++;
                if (E.loop_on && (E.frame >= E.loop_e || E.frame >= a->frames)) { /* a loop end past the audio wraps at the audio end */
                    E.frame = E.loop_s; E.loops++;
                    if (E.pend_armed) do_swap();
                } else if (E.frame >= a->frames) {
                    E.frame = a->frames; E.playing = 0;
                }
            }
        }
        if (E.g_on) {
            double gg = E.g_g0 * (1.0 - (double)E.g_n / FADE_FRAMES);
            for (int c = 0; c < g_ch; c++) s[c] += gg * slot_at(&g_slot[E.g_slot], E.g_pos, c);
            E.g_pos++;
            if (++E.g_n >= FADE_FRAMES) E.g_on = 0;
        }
        for (int c = 0; c < g_ch; c++) {
            double v = s[c] * E.gain_c;
            o[c] = !(v == v) ? 0.0f : v > 1.0 ? 1.0f : v < -1.0 ? -1.0f : (float)v;
        }
    }
}

/* One audio period: apply commands, mix, account for deadline misses. */
static void period(float *out, ma_uint32 n) {
    double t0 = now_ns();
    drain();
    if (E.stall_us) {
        double until = now_ns() + (double)E.stall_us * 1e3;
        E.stall_us = 0;
        while (now_ns() < until) {}
    }
    mix(out, n);
    publish();
    if (now_ns() - t0 > (double)n * 1e9 / g_sr) ma_atomic_fetch_add_64(&P_underruns, 1);
}

static void data_cb(ma_device *dev, void *out, const void *in, ma_uint32 n) {
    (void)dev; (void)in;
    period((float *)out, n);
}

/* ---- control plane ---------------------------------------------------------- */
static int submit(Cmd c) {
    ma_uint32 h = ma_atomic_load_32(&g_head);
    for (int w = 0; ma_atomic_load_32(&g_tail) + RING == h; w++) {
        if (g_offline) drain(); else if (w > 2000) return 0; else ma_sleep(1);
    }
    g_ring[h % RING] = c;
    ma_atomic_exchange_32(&g_head, h + 1);
    ma_uint32 seq = ma_atomic_fetch_add_32(&g_enq_seq, 1) + 1;
    if (g_offline) { drain(); return 1; }
    for (int w = 0; w < 3000; w++) { /* wait until the audio thread applied it */
        if ((ma_int32)(ma_atomic_load_32(&g_done_seq) - seq) >= 0) return 1;
        ma_sleep(1);
    }
    return 0;
}

static void reply_status(const char *err, const char *extra) {
    if (err) { printf("{\"ok\":false,\"error\":\"%s\"}\n", err); fflush(stdout); return; }
    ma_uint32 active = ma_atomic_load_32(&P_active), pend = ma_atomic_load_32(&P_pend);
    printf("{\"ok\":true,\"frame\":%lld,\"playing\":%s,\"underruns\":%llu,\"activeSlot\":%d,\"pendingSlot\":%d,"
           "\"swapCount\":%llu,\"loops\":%llu,\"busyMask\":%u,\"gainDb\":%.3f,\"muted\":%s,"
           "\"loop\":{\"startFrame\":%lld,\"endFrame\":%lld,\"enabled\":%s},"
           "\"sampleRate\":%d,\"channels\":%d,\"bufferFrames\":%d,\"device\":\"%s\"",
           (i64)ma_atomic_load_64(&P_frame), ma_atomic_load_32(&P_playing) ? "true" : "false",
           (unsigned long long)ma_atomic_load_64(&P_underruns), (int)active - 1, (int)pend - 1,
           (unsigned long long)ma_atomic_load_64(&P_swaps), (unsigned long long)ma_atomic_load_64(&P_loops),
           ma_atomic_load_32(&P_busy), g_gain_db_target, E.muted ? "true" : "false",
           E.loop_s, E.loop_e, E.loop_on ? "true" : "false", g_sr, g_ch, g_buf, g_backend);
    printf(",\"stream\":{\"on\":%s,\"queued\":%u,\"capacity\":%u,\"underruns\":%llu,\"pushed\":%llu,\"consumed\":%llu}",
           S.on ? "true" : "false",
           ma_atomic_load_32(&S.head) - ma_atomic_load_32(&S.tail),
           S.cap,
           (unsigned long long)ma_atomic_load_64(&P_str_underruns),
           (unsigned long long)ma_atomic_load_64(&P_str_pushed),
           (unsigned long long)ma_atomic_load_64(&P_str_consumed));
    printf(",\"slots\":[");
    for (int i = 0; i < MAX_SLOTS; i++) printf("%s%lld", i ? "," : "", g_slot[i].data ? g_slot[i].frames : -1LL);
    printf("]%s}\n", extra ? extra : "");
    fflush(stdout);
}

/* --- minimal flat-object JSON parser: string / number / bool values only --- */
typedef struct { char key[24]; char str[LINE_MAX_BYTES]; double num; int type; /* 1 num, 2 str, 3 bool */ } KV;
static KV g_kv[12];
static int g_nkv;

static int utf8_put(char *d, unsigned cp) {
    if (cp < 0x80) { d[0] = (char)cp; return 1; }
    if (cp < 0x800) { d[0] = (char)(0xC0 | cp >> 6); d[1] = (char)(0x80 | (cp & 63)); return 2; }
    d[0] = (char)(0xE0 | cp >> 12); d[1] = (char)(0x80 | ((cp >> 6) & 63)); d[2] = (char)(0x80 | (cp & 63)); return 3;
}
static const char *pstr(const char *p, char *dst, size_t cap) {
    size_t n = 0;
    if (*p != '"') return NULL;
    for (p++; *p && *p != '"'; p++) {
        if (n + 4 >= cap) return NULL;
        if (*p == '\\') {
            p++;
            switch (*p) {
            case 'n': dst[n++] = '\n'; break; case 't': dst[n++] = '\t'; break; case 'r': dst[n++] = '\r'; break;
            case 'b': dst[n++] = '\b'; break; case 'f': dst[n++] = '\f'; break;
            case 'u': { char h[5] = {p[1], p[2], p[3], p[4], 0}; n += (size_t)utf8_put(dst + n, (unsigned)strtoul(h, NULL, 16)); p += 4; break; }
            case 0: return NULL;
            default: dst[n++] = *p;
            }
        } else dst[n++] = *p;
    }
    if (*p != '"') return NULL;
    dst[n] = 0;
    return p + 1;
}
#define WS(p) while (*(p) == ' ' || *(p) == '\t' || *(p) == '\r' || *(p) == '\n') (p)++
static int parse_msg(const char *p) {
    g_nkv = 0;
    WS(p);
    if (*p++ != '{') return 0;
    WS(p);
    if (*p == '}') return 1;
    for (;;) {
        if (g_nkv >= 12) return 0;
        KV *kv = &g_kv[g_nkv];
        char key[LINE_MAX_BYTES];
        WS(p);
        if (!(p = pstr(p, key, sizeof key)) || strlen(key) >= sizeof kv->key) return 0;
        strcpy(kv->key, key);
        WS(p);
        if (*p++ != ':') return 0;
        WS(p);
        if (*p == '"') { kv->type = 2; if (!(p = pstr(p, kv->str, sizeof kv->str))) return 0; }
        else if (!strncmp(p, "true", 4)) { kv->type = 3; kv->num = 1; p += 4; }
        else if (!strncmp(p, "false", 5)) { kv->type = 3; kv->num = 0; p += 5; }
        else { char *e; kv->type = 1; kv->num = strtod(p, &e); if (e == p) return 0; p = e; }
        g_nkv++;
        WS(p);
        if (*p == ',') { p++; continue; }
        return *p == '}';
    }
}
static const KV *get(const char *k, int type) {
    for (int i = 0; i < g_nkv; i++) if (!strcmp(g_kv[i].key, k) && g_kv[i].type == type) return &g_kv[i];
    return NULL;
}
static int need_int(const char *k, i64 lo, i64 hi, i64 *out) {
    const KV *v = get(k, 1);
    if (!v || v->num != floor(v->num) || v->num < (double)lo || v->num > (double)hi) return 0;
    *out = (i64)v->num;
    return 1;
}

/* --- file loading -------------------------------------------------------------- */
static FILE *open_utf8(const char *path) {
#ifdef _WIN32
    wchar_t w[2048];
    if (!MultiByteToWideChar(CP_UTF8, 0, path, -1, w, 2048)) return NULL;
    return _wfopen(w, L"rb");
#else
    return fopen(path, "rb");
#endif
}
static unsigned char *read_file(const char *path, size_t *len) {
    FILE *f = open_utf8(path);
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    fseek(f, 0, SEEK_SET);
    unsigned char *b = sz >= 0 ? (unsigned char *)malloc((size_t)sz + 1) : NULL;
    if (b && fread(b, 1, (size_t)sz, f) != (size_t)sz) { free(b); b = NULL; }
    fclose(f);
    *len = (size_t)sz;
    return b;
}
static unsigned le(const unsigned char *p, int n) { unsigned v = 0; for (int i = n - 1; i >= 0; i--) v = v << 8 | p[i]; return v; }

/* Decode a RIFF WAV (PCM 8/16/24/32, float 32/64) to g_ch interleaved floats. */
static const char *decode_wav(const unsigned char *b, size_t len, float **out, i64 *frames) {
    unsigned fmt = 0, ch = 0, bits = 0, rate = 0;
    const unsigned char *data = NULL;
    size_t dlen = 0;
    if (len < 12 || memcmp(b, "RIFF", 4) || memcmp(b + 8, "WAVE", 4)) return "not a RIFF/WAVE file";
    for (size_t o = 12; o + 8 <= len;) {
        size_t sz = le(b + o + 4, 4);
        if (o + 8 + sz > len) sz = len - o - 8;
        if (!memcmp(b + o, "fmt ", 4) && sz >= 16) {
            fmt = le(b + o + 8, 2); ch = le(b + o + 10, 2); rate = le(b + o + 12, 4); bits = le(b + o + 22, 2);
            if (fmt == 0xFFFE && sz >= 26) fmt = le(b + o + 32, 2);
        } else if (!memcmp(b + o, "data", 4)) { data = b + o + 8; dlen = sz; break; }
        o += 8 + sz + (sz & 1);
    }
    if (!data || !ch) return "WAV has no fmt/data";
    if ((fmt != 1 && fmt != 3) || bits % 8 || bits < 8 || bits > 64 || (fmt == 3 && bits != 32 && bits != 64) || (fmt == 1 && bits > 32))
        return "unsupported WAV sample format";
    if ((int)rate != g_sr) return "WAV sampleRate differs from init sampleRate";
    if ((int)ch != g_ch && ch != 1 && g_ch != 1) return "WAV channel count incompatible with init channels";
    size_t bytes = bits / 8, nf = dlen / (bytes * ch);
    float *d = (float *)malloc((nf ? nf : 1) * (size_t)g_ch * sizeof(float));
    if (!d) return "out of memory";
    for (size_t f = 0; f < nf; f++) {
        float v[MAX_CH * 4];
        if (ch > MAX_CH * 4) { free(d); return "too many WAV channels"; }
        for (unsigned c = 0; c < ch; c++) {
            const unsigned char *p = data + (f * ch + c) * bytes;
            float x;
            if (fmt == 3) { if (bits == 32) { unsigned u = le(p, 4); memcpy(&x, &u, 4); } else { unsigned long long u = (unsigned long long)le(p + 4, 4) << 32 | le(p, 4); double dd; memcpy(&dd, &u, 8); x = (float)dd; } }
            else if (bits == 8) x = ((int)p[0] - 128) / 128.0f;
            else if (bits == 16) x = (short)le(p, 2) / 32768.0f;
            else if (bits == 24) { int s = (int)le(p, 3); if (s & 0x800000) s -= 0x1000000; x = s / 8388608.0f; }
            else x = (int)le(p, 4) / 2147483648.0f;
            v[c] = x;
        }
        for (int c = 0; c < g_ch; c++) {
            d[f * (size_t)g_ch + (size_t)c] = ch == 1 ? v[0] : (int)ch == g_ch ? v[c] : (g_ch == 1 ? (v[0] + v[1]) * 0.5f : v[c]);
        }
    }
    *out = d; *frames = (i64)nf;
    return NULL;
}

static void shutdown_audio(void) {
    if (g_dev_ok) { ma_device_uninit(&g_dev); g_dev_ok = 0; }
    if (g_ctx_ok) { ma_context_uninit(&g_ctx); g_ctx_ok = 0; }
}

/* ---- command handlers ------------------------------------------------------- */
#define FAIL(m) do { reply_status(m, NULL); return; } while (0)
static void do_init(void) {
    i64 sr, ch, buf;
    const KV *dev = get("device", 2);
    const char *want = g_force_null ? "null" : dev ? dev->str : "default";
    if (g_inited) FAIL("already initialized");
    if (!need_int("sampleRate", 8000, 384000, &sr) || !need_int("channels", 1, 2, &ch) || !need_int("bufferFrames", 16, 8192, &buf))
        FAIL("init needs sampleRate 8000..384000, channels 1..2, bufferFrames 16..8192");
    if (strcmp(want, "default") && strcmp(want, "null") && strcmp(want, "offline"))
        FAIL("device must be default, null or offline");
    g_sr = (int)sr; g_ch = (int)ch; g_buf = (int)buf;
    E.active = E.pend = -1; E.gain_c = E.gain_t = 1.0;
    if (!strcmp(want, "offline")) { g_offline = 1; g_backend = "offline"; }
    else {
        ma_backend nb[1] = {ma_backend_null};
        int isnull = !strcmp(want, "null");
        if (ma_context_init(isnull ? nb : NULL, isnull ? 1 : 0, NULL, &g_ctx) != MA_SUCCESS)
            FAIL("no audio backend available");
        g_ctx_ok = 1;
        ma_device_config cfg = ma_device_config_init(ma_device_type_playback);
        cfg.playback.format = ma_format_f32; cfg.playback.channels = (ma_uint32)g_ch;
        cfg.sampleRate = (ma_uint32)g_sr; cfg.periodSizeInFrames = (ma_uint32)g_buf;
        cfg.performanceProfile = ma_performance_profile_low_latency;
        cfg.dataCallback = data_cb;
        if (ma_device_init(&g_ctx, &cfg, &g_dev) != MA_SUCCESS) { ma_context_uninit(&g_ctx); g_ctx_ok = 0; FAIL("cannot open playback device"); }
        g_dev_ok = 1;
        g_backend = ma_get_backend_name(g_ctx.backend);
        g_buf = (int)g_dev.playback.internalPeriodSizeInFrames;
        g_inited = 1; /* callback may start reading state now */
        publish();
        if (ma_device_start(&g_dev) != MA_SUCCESS) { g_inited = 0; shutdown_audio(); FAIL("cannot start playback device"); }
        { reply_status(NULL, NULL); return; }
    }
    g_inited = 1;
    publish();
    reply_status(NULL, NULL);
}

static void do_load(void) {
    i64 slot, bars = 0;
    const KV *wav = get("wavPath", 2), *shm = get("shmPath", 2), *bf = get("barFrames", 1);
    if (!need_int("slot", 0, MAX_SLOTS - 1, &slot) || (!wav && !shm) || !bf || bf->num <= 0) FAIL("load needs slot, wavPath|shmPath, barFrames > 0");
    need_int("bars", 1, 1 << 20, &bars);
    if (ma_atomic_load_32(&P_busy) & (1u << slot)) FAIL("slot busy (active, fading or pending): load into another slot");
    size_t len;
    unsigned char *raw = read_file(wav ? wav->str : shm->str, &len);
    if (!raw) FAIL("cannot read file");
    float *d = NULL;
    i64 frames = 0;
    if (wav) {
        const char *err = decode_wav(raw, len, &d, &frames);
        free(raw);
        if (err) FAIL(err);
    } else {
        frames = (i64)(len / sizeof(float) / (size_t)g_ch);
        d = (float *)realloc(raw, ((size_t)frames ? (size_t)frames : 1) * (size_t)g_ch * sizeof(float));
        if (!d) { free(raw); FAIL("out of memory"); }
    }
    float *old = g_slot[slot].data;
    g_slot[slot].frames = frames; g_slot[slot].barFrames = bf->num; g_slot[slot].bars = (int)bars;
    g_slot[slot].data = d; /* audio only reads it after a later (atomically ordered) swap command */
    free(old);
    if (ma_atomic_load_32(&P_active) == 0) { Cmd c = {C_SWAP, (int)slot, 2}; submit(c); }
    reply_status(NULL, NULL);
}

/* Control thread only: free the ring the audio thread retired in apply().
 * Called after submit() confirms (return 1) that apply() already ran, so the
 * RT thread no longer references the retired buffer. */
static void free_retired(void) {
    float *r = g_str_retired;
    g_str_retired = NULL;
    free(r);
}

static void do_stream_open(void) {
    i64 cap = STREAM_CAP_DEFAULT;
    if (!need_int("capacity", STREAM_CAP_MIN, STREAM_CAP_MAX, &cap)) {
        if (get("capacity", 1)) FAIL("stream capacity must be 256..524288");
    }
    if (cap & (cap - 1)) FAIL("stream capacity must be a power of two");
    if (g_str_pending_site) FAIL("previous stream_open still in flight");
    float *ring = (float *)malloc((size_t)cap * (size_t)g_ch * sizeof(float));
    if (!ring) FAIL("out of memory");
    /* Zero it: the ring is consumed via head/tail counts, but do_stream_push
     * indexes it by head % cap, so a fresh ring must not alias stale samples. */
    memset(ring, 0, (size_t)cap * (size_t)g_ch * sizeof(float));
    g_str_ring = ring; /* apply() publishes it to the audio thread */
    g_str_cap = (ma_uint32)cap;
    g_str_pending_site = ring;
    Cmd k = {C_STREAM_OPEN};
    if (!submit(k)) {
        /* apply() has not run: the audio thread still owns the previous state.
         * Retract the staged ring; do NOT free it while an in-flight command
         * may still reference it, and do NOT touch S.ring. */
        if (g_str_ring == ring) { g_str_ring = NULL; g_str_cap = 0; g_str_pending_site = NULL; }
        FAIL("stream_open was not applied by the audio thread");
    }
    g_str_pending_site = NULL;
    free_retired(); /* previous ring: apply() swapped it out, RT no longer references it */
    reply_status(NULL, NULL);
}

static void do_stream_push(void) {
    const KV *p = get("path", 2);
    if (!p) FAIL("stream_push needs path");
    if (!S.on) FAIL("stream not open");
    size_t len;
    unsigned char *raw = read_file(p->str, &len);
    if (!raw) FAIL("cannot read file");
    const size_t stride = sizeof(float) * (size_t)g_ch;
    i64 frames = (i64)(len / stride);
    if (frames <= 0 || (size_t)frames * stride != len) { free(raw); FAIL("stream_push needs whole interleaved float32 frames"); }
    if (frames > (i64)S.cap) { free(raw); FAIL("stream_push larger than the stream capacity"); }
    /* Bounded backpressure: wait for the audio thread to drain room. */
    for (int w = 0; !g_offline && w < 3000; w++) {
        if (S.cap - (ma_atomic_load_32(&S.head) - ma_atomic_load_32(&S.tail)) >= (ma_uint32)frames) break;
        ma_sleep(1);
    }
    ma_uint32 freef = S.cap - (ma_atomic_load_32(&S.head) - ma_atomic_load_32(&S.tail));
    if (freef < (ma_uint32)frames) { free(raw); FAIL("stream ring full"); }
    ma_uint32 h = ma_atomic_load_32(&S.head);
    ma_uint32 off = h % S.cap;
    ma_uint32 n1 = S.cap - off;
    if (n1 > (ma_uint32)frames) n1 = (ma_uint32)frames;
    memcpy(S.ring + (size_t)off * g_ch, raw, (size_t)n1 * stride);
    if ((ma_uint32)frames > n1) memcpy(S.ring, raw + (size_t)n1 * stride, ((size_t)frames - n1) * stride);
    ma_atomic_exchange_32(&S.head, h + (ma_uint32)frames);
    ma_atomic_fetch_add_64(&P_str_pushed, (ma_uint64)frames);
    free(raw);
    reply_status(NULL, NULL);
}

static void do_stream_close(void) {
    Cmd k = {C_STREAM_CLOSE};
    if (!submit(k)) FAIL("stream_close was not applied by the audio thread");
    free_retired(); /* ring was swapped out by apply(); safe to free here */
    reply_status(NULL, NULL);
}

static void do_pump(void) {
    i64 frames;
    const KV *out = get("out", 2);
    if (!g_offline) FAIL("pump needs device offline");
    if (!need_int("frames", 1, MAX_PUMP_FRAMES, &frames)) FAIL("pump needs frames 1..172800000");
    FILE *f = out ? fopen(out->str, "wb") : NULL;
    if (out && !f) FAIL("cannot open out file");
    float *buf = (float *)malloc((size_t)g_buf * (size_t)g_ch * sizeof(float));
    double peak = 0, step = 0, prev[MAX_CH] = {0};
    int have = 0;
    for (i64 done = 0; done < frames;) {
        ma_uint32 n = (ma_uint32)((frames - done) < g_buf ? (frames - done) : g_buf);
        period(buf, n);
        for (ma_uint32 i = 0; i < n; i++) for (int c = 0; c < g_ch; c++) {
            double v = buf[i * (ma_uint32)g_ch + (ma_uint32)c];
            if (fabs(v) > peak) peak = fabs(v);
            if (have && fabs(v - prev[c]) > step) step = fabs(v - prev[c]);
            prev[c] = v;
        }
        have = 1;
        if (f) fwrite(buf, sizeof(float) * (size_t)g_ch, n, f);
        done += n;
    }
    free(buf);
    if (f) fclose(f);
    char extra[96];
    snprintf(extra, sizeof extra, ",\"peak\":%.6f,\"maxStep\":%.6f", peak, step);
    reply_status(NULL, extra);
}

static int handle(const char *line) {
    if (!parse_msg(line)) { reply_status("invalid JSON command", NULL); return 1; }
    const KV *cmd = get("cmd", 2);
    if (!cmd) { reply_status("missing cmd", NULL); return 1; }
    const char *c = cmd->str;
    i64 a, b;
    if (!strcmp(c, "quit")) { printf("{\"ok\":true,\"quit\":true}\n"); fflush(stdout); return 0; }
    if (!strcmp(c, "init")) { do_init(); return 1; }
    if (!g_inited) { reply_status("not initialized", NULL); return 1; }
    if (!strcmp(c, "status")) reply_status(NULL, NULL);
    else if (!strcmp(c, "load")) do_load();
    else if (!strcmp(c, "pump")) do_pump();
    else if (!strcmp(c, "play")) {
        if (ma_atomic_load_32(&P_active) == 0 && !S.on) reply_status("no audio loaded", NULL);
        else { Cmd k = {C_PLAY}; submit(k); reply_status(NULL, NULL); }
    } else if (!strcmp(c, "pause")) { Cmd k = {C_PAUSE}; submit(k); reply_status(NULL, NULL); }
    else if (!strcmp(c, "seek")) {
        if (!need_int("frame", 0, (i64)1 << 50, &a)) reply_status("seek needs integer frame >= 0", NULL);
        else { Cmd k = {C_SEEK, 0, 0, a}; submit(k); reply_status(NULL, NULL); }
    } else if (!strcmp(c, "loop")) {
        const KV *en = get("enabled", 3);
        if (!need_int("startFrame", 0, (i64)1 << 50, &a) || !need_int("endFrame", 1, (i64)1 << 50, &b) || b <= a || !en)
            reply_status("loop needs startFrame < endFrame and enabled", NULL);
        else { Cmd k = {C_LOOP, 0, (int)en->num, a, b}; submit(k); reply_status(NULL, NULL); }
    } else if (!strcmp(c, "swap")) {
        const KV *q = get("atBar", 3);
        if (!need_int("slot", 0, MAX_SLOTS - 1, &a) || !g_slot[a].data) reply_status("swap needs a loaded slot", NULL);
        else { Cmd k = {C_SWAP, (int)a, q ? (int)q->num : 0}; submit(k); reply_status(NULL, NULL); }
    } else if (!strcmp(c, "stream_open")) do_stream_open();
    else if (!strcmp(c, "stream_push")) do_stream_push();
    else if (!strcmp(c, "stream_close")) do_stream_close();
    else if (!strcmp(c, "gain")) {
        const KV *db = get("db", 1);
        if (!db || db->num < -120 || db->num > 12) reply_status("gain needs db in -120..12", NULL);
        else { Cmd k = {C_GAIN}; k.d = db->num; submit(k); reply_status(NULL, NULL); }
    } else if (!strcmp(c, "mute")) {
        const KV *on = get("on", 3);
        if (!on) reply_status("mute needs on", NULL);
        else { Cmd k = {C_MUTE, 0, (int)on->num}; submit(k); reply_status(NULL, NULL); }
    } else if (!strcmp(c, "stall")) { /* test hook: busy-wait inside the next audio period */
        if (!need_int("us", 0, 1000000, &a)) reply_status("stall needs us", NULL);
        else { Cmd k = {C_STALL, 0, 0, a}; submit(k); reply_status(NULL, NULL); }
    } else reply_status("unknown cmd", NULL);
    return 1;
}

int main(int argc, char **argv) {
#ifdef _WIN32
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--null")) g_force_null = 1;
        else { fprintf(stderr, "usage: monitor-daemon [--null]  (JSON commands on stdin)\n"); return 2; }
    }
    static char line[LINE_MAX_BYTES];
    while (fgets(line, sizeof line, stdin)) {
        size_t n = strlen(line);
        if (n == sizeof line - 1 && line[n - 1] != '\n') { /* oversized line: discard the rest */
            int ch;
            while ((ch = getchar()) != EOF && ch != '\n') {}
            reply_status("command line too long", NULL);
            continue;
        }
        if (n && (line[n - 1] == '\n' || line[n - 1] == '\r')) {
            while (n && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = 0;
        }
        if (!n) continue;
        if (!handle(line)) break;
    }
    shutdown_audio(); /* EOF on stdin (parent gone) lands here too: no stray daemon */
    for (int i = 0; i < MAX_SLOTS; i++) free(g_slot[i].data);
    free(S.ring);
    free(g_str_ring);     /* staged but never applied */
    free(g_str_retired);  /* retired but not yet reaped by the control thread */
    return 0;
}
