/* protocol-test.c — drives clap-host over pipes with malformed JSON and bad
 * plugin entries; returns nonzero on crash, wrong replies, or sanitizer error. */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

static void append(char *buf, size_t cap, size_t *len, const char *s) {
  size_t n = strlen(s);
  if (*len + n >= cap) { fprintf(stderr, "input overflow\n"); exit(2); }
  memcpy(buf + *len, s, n);
  *len += n;
}

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s <clap-host> [badinit.clap] [badversion.clap]\n", argv[0]); return 2; }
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
    char line[2048];
    snprintf(line, sizeof(line), "{\"op\":\"init\",\"path\":\"%s\",\"plugin\":\"soundloop.badinit\"}\n", argv[2]);
    append(input, sizeof(input), &len, line);
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  }
  if (argc >= 4) {
    char line[2048];
    snprintf(line, sizeof(line), "{\"op\":\"init\",\"path\":\"%s\",\"plugin\":\"soundloop.badversion\"}\n", argv[3]);
    append(input, sizeof(input), &len, line);
    append(input, sizeof(input), &len, "{\"op\":\"ping\"}\n");
  }
  append(input, sizeof(input), &len, "{\"op\":\"quit\"}\n");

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
  char out[32768];
  size_t olen = 0;
  for (;;) {
    if (olen + 1 >= sizeof(out)) break;
    ssize_t r = read(sv[0], out + olen, sizeof(out) - 1 - olen);
    if (r <= 0) break;
    olen += (size_t)r;
  }
  out[olen] = 0;
  close(sv[0]);
  int status = 0;
  waitpid(pid, &status, 0);
  int ok = WIFEXITED(status) && WEXITSTATUS(status) == 0;
  int bad_replies = 0, pongs = 0, load_failed = 0;
  for (char *line = strtok(out, "\n"); line; line = strtok(NULL, "\n")) {
    if (strstr(line, "\"code\":\"BAD_REQUEST\"")) bad_replies++;
    if (strstr(line, "\"pong\":true")) pongs++;
    if (strstr(line, "\"code\":\"LOAD_FAILED\"")) load_failed++;
  }
  int expect_pings = 6 + (argc >= 3 ? 1 : 0) + (argc >= 4 ? 1 : 0);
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
  printf("protocol-test ok (pongs=%d bad_request=%d load_failed=%d)\n", pongs, bad_replies, load_failed);
  return 0;
}
