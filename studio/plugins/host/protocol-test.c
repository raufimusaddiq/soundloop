/* protocol-test.c — drives clap-host over pipes with malformed JSON and bad
 * plugin entries; returns nonzero on crash, wrong replies, or sanitizer error. */
#ifdef _WIN32
#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#define _GNU_SOURCE
#include <signal.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
#endif
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void append(char *buf, size_t cap, size_t *len, const char *s) {
  size_t n = strlen(s);
  if (*len + n >= cap) { fprintf(stderr, "input overflow\n"); exit(2); }
  memcpy(buf + *len, s, n);
  *len += n;
}

/* Binary-safe: strlen-based append() truncates at the first NUL. */
static void append_n(char *buf, size_t cap, size_t *len, const void *data, size_t n) {
  if (*len + n >= cap) { fprintf(stderr, "input overflow\n"); exit(2); }
  memcpy(buf + *len, data, n);
  *len += n;
}

/* strstr that crosses NULs (replies can follow a binary audio frame on the same "line"). */
static int mem_has(const char *hay, size_t n, const char *needle) {
  size_t m = strlen(needle);
  for (size_t i = 0; i + m <= n; i++) if (memcmp(hay + i, needle, m) == 0) return 1;
  return 0;
}

static void append_u32(char *buf, size_t cap, size_t *len, uint32_t v) {
  unsigned char b[4] = { (unsigned char)v, (unsigned char)(v >> 8), (unsigned char)(v >> 16), (unsigned char)(v >> 24) };
  append_n(buf, cap, len, b, 4);
}

static void append_json_escaped(char *buf, size_t cap, size_t *len, const char *s) {
  for (const char *p = s; *p; p++) {
    if (*p == '\\' || *p == '"') {
      char esc[3] = { '\\', *p, 0 };
      append(buf, cap, len, esc);
    } else {
      char ch[2] = { *p, 0 };
      append(buf, cap, len, ch);
    }
  }
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s <clap-host> [badinit.clap] [badversion.clap] [testsynth.clap] [testgain.clap]\n", argv[0]);
    return 2;
  }
  char input[16384];
  size_t len = 0;
  const char *bad[] = {
    "{\"op\":\"ping\"\n",
    "[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[\n",
    "{\"op\":\"ping\"} trailing\n",
    "{\"op\":\"x\",\"n\":1e999}\n",
    "{\"op\":\"x\",\"n\":1234567890123456789012345678901234567890123456789012345678901234567890}\n",
  };
  for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
    append(input, sizeof(input), &len, bad[i]);
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  }
  append(input, sizeof(input), &len, "{\"op\":\"x\",\"s\":\"\xff\xfe\"}\n");
  append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  if (argc >= 3) {
    append(input, sizeof(input), &len, "{\"op\":\"init\",\"path\":\"");
    append_json_escaped(input, sizeof(input), &len, argv[2]);
    append(input, sizeof(input), &len, "\",\"plugin\":\"soundloop.badinit\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  }
  if (argc >= 4) {
    append(input, sizeof(input), &len, "{\"op\":\"init\",\"path\":\"");
    append_json_escaped(input, sizeof(input), &len, argv[3]);
    append(input, sizeof(input), &len, "\",\"plugin\":\"soundloop.badversion\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  }
  if (argc >= 5) {
    /* testsynth: transport + MIDI CC/bend process, preset discovery + load. */
    append(input, sizeof(input), &len, "{\"op\":\"init\",\"path\":\"");
    append_json_escaped(input, sizeof(input), &len, argv[4]);
    append(input, sizeof(input), &len, "\",\"plugin\":\"soundloop.testsynth\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"activate\",\"sampleRate\":48000,\"maxFrames\":64}\n");
    append(input, sizeof(input), &len, "{\"op\":\"list_presets\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"load_preset\",\"kind\":1,\"loadKey\":\"bright-lead\"}\n");
    append(input, sizeof(input), &len,
      "{\"op\":\"process\",\"frames\":4,"
      "\"transport\":{\"bpm\":140,\"songPosBeats\":8.5,\"songPosSeconds\":3.642857142857,"
      "\"barStartBeats\":8,\"barNumber\":2,\"tsigNum\":4,\"tsigDenom\":4,\"playing\":true},"
      "\"events\":[{\"offset\":0,\"pitch\":60,\"velocity\":100,\"durationFrames\":2},"
      "{\"offset\":1,\"cc\":64,\"value\":127},"
      "{\"offset\":2,\"type\":\"pitch_bend\",\"pitchBend\":12},"
      "{\"offset\":0,\"noteExpr\":\"tuning\",\"pitch\":60,\"value\":-0.5},"
      "{\"offset\":1,\"noteExpr\":\"pan\",\"pitch\":60,\"value\":0.25},"
      "{\"offset\":2,\"noteExpr\":\"pressure\",\"pitch\":60,\"value\":0.7}],"
      "\"params\":[],\"paramEvents\":[]}\n");
    append_u32(input, sizeof(input), &len, 32); /* 4-byte LE length: 32 */
    for (int i = 0; i < 32; i++) append_n(input, sizeof(input), &len, "\x00", 1);
    append(input, sizeof(input), &len, "{\"op\":\"save_state\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"deactivate\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  }
  if (argc >= 6) {
    /* testgain: no preset discovery factory -> supported:false empty list. */
    append(input, sizeof(input), &len, "{\"op\":\"init\",\"path\":\"");
    append_json_escaped(input, sizeof(input), &len, argv[5]);
    append(input, sizeof(input), &len, "\",\"plugin\":\"soundloop.testgain\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"list_presets\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  }
  if (argc >= 7) {
    /* testmulti: 2 stereo inputs (main + sidechain), 3 stereo outputs. */
    append(input, sizeof(input), &len, "{\"op\":\"init\",\"path\":\"");
    append_json_escaped(input, sizeof(input), &len, argv[6]);
    append(input, sizeof(input), &len, "\",\"plugin\":\"soundloop.testmulti\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"activate\",\"sampleRate\":48000,\"maxFrames\":64}\n");
    /* 4 frames, sidechain + 3 output buses: in = 4*8*2 = 64 bytes, out = 4*8*3 = 96 bytes */
    append(input, sizeof(input), &len, "{\"op\":\"process\",\"frames\":4,\"sc\":1,\"outBuses\":3,\"events\":[],\"params\":[],\"paramEvents\":[]}\n");
    append_u32(input, sizeof(input), &len, 64);
    for (int i = 0; i < 64; i++) append_n(input, sizeof(input), &len, "\x01", 1);
    /* more buses than the plugin's 3 outputs: rejected, audio frame drained to stay in sync */
    append(input, sizeof(input), &len, "{\"op\":\"process\",\"frames\":4,\"outBuses\":4,\"events\":[],\"params\":[],\"paramEvents\":[]}\n");
    append_u32(input, sizeof(input), &len, 32);
    for (int i = 0; i < 32; i++) append_n(input, sizeof(input), &len, "\x01", 1);
    append(input, sizeof(input), &len, "{\"op\":\"deactivate\"}\n");
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  }
  append(input, sizeof(input), &len, "{\"op\":\"quit\"}\n");

  char out[131072];
  size_t olen = 0;
  int status = 0;
  int ok = 0;
#ifdef _WIN32
  SECURITY_ATTRIBUTES sa;
  memset(&sa, 0, sizeof(sa));
  sa.nLength = sizeof(sa);
  sa.bInheritHandle = TRUE;
  HANDLE in_r = NULL, in_w = NULL, out_r = NULL, out_w = NULL;
  if (!CreatePipe(&in_r, &in_w, &sa, 0) || !CreatePipe(&out_r, &out_w, &sa, 0)) {
    fprintf(stderr, "CreatePipe failed\n"); return 2;
  }
  SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOA si;
  PROCESS_INFORMATION pi;
  memset(&si, 0, sizeof(si));
  memset(&pi, 0, sizeof(pi));
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = in_r;
  si.hStdOutput = out_w;
  si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  char cmd[4096];
  snprintf(cmd, sizeof(cmd), "\"%s\"", argv[1]);
  if (!CreateProcessA(argv[1], cmd, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi)) {
    fprintf(stderr, "CreateProcessA failed (%lu)\n", (unsigned long)GetLastError());
    CloseHandle(in_r); CloseHandle(in_w); CloseHandle(out_r); CloseHandle(out_w);
    return 2;
  }
  CloseHandle(in_r);
  CloseHandle(out_w);
  size_t off = 0;
  while (off < len) {
    DWORD w = 0;
    if (!WriteFile(in_w, input + off, (DWORD)(len - off), &w, NULL) || w == 0) break;
    off += (size_t)w;
  }
  CloseHandle(in_w);
  for (;;) {
    if (olen + 1 >= sizeof(out)) break;
    DWORD r = 0;
    if (!ReadFile(out_r, out + olen, (DWORD)(sizeof(out) - 1 - olen), &r, NULL) || r == 0) break;
    olen += (size_t)r;
  }
  out[olen] = 0;
  CloseHandle(out_r);
  WaitForSingleObject(pi.hProcess, 10000);
  DWORD exit_code = 1;
  GetExitCodeProcess(pi.hProcess, &exit_code);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  status = (int)exit_code;
  ok = (exit_code == 0);
#else
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { perror("socketpair"); return 2; }
  if (!getenv("ASAN_OPTIONS")) setenv("ASAN_OPTIONS", "detect_leaks=1:halt_on_error=1", 1);
  pid_t pid = fork();
  if (pid < 0) { perror("fork"); return 2; }
  if (pid == 0) {
    dup2(sv[1], 0); dup2(sv[1], 1);
    close(sv[0]); close(sv[1]);
    execl(argv[1], argv[1], (char *)NULL);
    perror("execl"); _exit(127);
  }
  close(sv[1]);
  signal(SIGPIPE, SIG_IGN);
  size_t off = 0;
  while (off < len) {
    ssize_t w = write(sv[0], input + off, len - off);
    if (w < 0) break;
    off += (size_t)w;
  }
  shutdown(sv[0], SHUT_WR);
  for (;;) {
    if (olen + 1 >= sizeof(out)) break;
    ssize_t r = read(sv[0], out + olen, sizeof(out) - 1 - olen);
    if (r <= 0) break;
    olen += (size_t)r;
  }
  out[olen] = 0;
  close(sv[0]);
  waitpid(pid, &status, 0);
  ok = WIFEXITED(status) && WEXITSTATUS(status) == 0;
#endif
  int bad_replies = 0, pongs = 0, load_failed = 0;
  int supported_true = 0, supported_false = 0, bright = 0;
  int multi_buses = mem_has(out, olen, "\"audioOutBuses\":{\"count\":3") && mem_has(out, olen, "\"hasSidechain\":true");
  int multi_bad_bus = mem_has(out, olen, "invalid audio bus request");
  for (size_t ls = 0, i = 0; i <= olen; i++) {
    if (i < olen && out[i] != '\n') continue;
    out[i] = 0;
    char *line = out + ls;
    ls = i + 1;
    if (strstr(line, "\"code\":\"BAD_REQUEST\"")) bad_replies++;
    if (strstr(line, "\"pong\":true")) pongs++;
    if (strstr(line, "\"code\":\"LOAD_FAILED\"")) load_failed++;
    if (strstr(line, "\"supported\":true")) supported_true++;
    if (strstr(line, "\"supported\":false")) supported_false++;
    if (strstr(line, "bright-lead")) bright++;
  }
  int expect_pings = 6 + (argc >= 3 ? 1 : 0) + (argc >= 4 ? 1 : 0) +
                    (argc >= 5 ? 2 : 0) + (argc >= 6 ? 1 : 0) + (argc >= 7 ? 1 : 0);
  int expect_failed = 6;
  if (!ok || bad_replies < 6 || pongs < expect_pings || load_failed < (argc >= 3 ? 1 : 0) + (argc >= 4 ? 1 : 0)) {
    fprintf(stderr, "protocol test failed: status=%d bad=%d pongs=%d/%d load_failed=%d/%d\n%s\n",
            status, bad_replies, pongs, expect_pings, load_failed,
            (argc >= 3 ? 1 : 0) + (argc >= 4 ? 1 : 0), out);
    return 1;
  }
  if (bad_replies < expect_failed) {
    fprintf(stderr, "protocol test: expected %d BAD_REQUEST, got %d\n", expect_failed, bad_replies);
    return 1;
  }
  if (argc >= 5 && (supported_true < 1 || bright < 1)) {
    fprintf(stderr, "protocol test: preset discovery/load missing (supported_true=%d bright=%d)\n%s\n",
            supported_true, bright, out);
    return 1;
  }
  if (argc >= 6 && supported_false < 1) {
    fprintf(stderr, "protocol test: expected supported:false for testgain (got %d)\n%s\n",
            supported_false, out);
    return 1;
  }
  if (argc >= 7 && (multi_buses < 1 || multi_bad_bus < 1)) {
    fprintf(stderr, "protocol test: testmulti bus layout/validation missing (buses=%d bad_bus=%d)\n", multi_buses, multi_bad_bus);
    return 1;
  }
  printf("protocol-test ok (pongs=%d bad_request=%d load_failed=%d supported=%d/%d bright=%d)\n",
         pongs, bad_replies, load_failed, supported_true, supported_false, bright);
  return 0;
}
