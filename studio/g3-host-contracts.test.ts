import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Soundloop, tools } from "./host.ts"
import { dispatch } from "./mcp.ts"
import { buildPlugins, type BuildResult } from "./plugins/build.ts"
import { scanPlugins, type Inventory } from "./plugins/scan.ts"
import type { Score } from "./types.ts"

const noGcc = Bun.which("gcc") === null
const tempRoot = (tag: string) => mkdtempSync(join(tmpdir(), `soundloop-g3-${tag}-`))
const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex")
const clip = { pattern: "p", at: 0, repeats: 1, transpose: 0 }
const baseScore = (device: Score["devices"] = [], chain: Score["chains"] = []): Score => ({
  version: 1, bpm: 120,
  patterns: [{ id: "p", length: 960, notes: [{ id: "n", at: 0, duration: 240, pitch: 60, velocity: 100 }] }],
  tracks: [{ id: "lead", name: "Lead", clips: [clip] }],
  ...(device.length ? { devices: device } : {}),
  ...(chain.length ? { chains: chain } : {}),
})
const mcpCall = async (host: Soundloop, name: string, args: Record<string, unknown>) =>
  await dispatch(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }), tools, host.call.bind(host), host.redact.bind(host)) as any

describe("G3 host contracts", () => {
  const buildDir = tempRoot("build")
  let built: BuildResult
  beforeAll(() => { if (!noGcc) built = buildPlugins({ cacheDir: join(buildDir, "build") }) })
  afterAll(() => { rmSync(buildDir, { recursive: true, force: true }) })

  const makeHome = async (root: string, claps: { name: string; src: string }[] = []) => {
    mkdirSync(join(root, "plugins-build"), { recursive: true })
    const hostDest = join(root, "plugins-build", "clap-host")
    copyFileSync(built.host, hostDest)
    chmodSync(hostDest, 0o755)
    const clapDir = join(root, "claps")
    mkdirSync(clapDir, { recursive: true })
    const files = claps.length ? claps : [{ name: "testgain.clap", src: built.plugins.testgain }]
    for (const f of files) copyFileSync(f.src, join(clapDir, f.name))
    const host = new Soundloop(root)
    await host.scanPluginsLocal([clapDir])
    return { host, clapDir }
  }

  test("G-M1: MCP/CLI responses never leak absolute paths, including homes with spaces; bounce returns id + relative name (fails on old code: old bounce returned path, old sanitizer leaked spaced roots)", async () => {
    const base = tempRoot("mcp-space")
    const root = join(base, "My Studio", "private folder")
    try {
      mkdirSync(root, { recursive: true })
      const host = new Soundloop(root)
      const { session, revision } = await host.call("create", { source: `return ${JSON.stringify(baseScore())}` }) as any
      const res = await mcpCall(host, "bounce", { session, revision, maxSeconds: 0.05 })
      expect(res.result.isError).toBeUndefined()
      const structured = res.result.structuredContent
      expect(structured.id).toMatch(/^[0-9a-f]{64}$/)
      expect(structured.name).toBe(`exports/${structured.id}.wav`)
      expect(structured.path).toBeUndefined()
      expect(existsSync(join(root, "sessions", session, structured.name))).toBe(true)
      const all = JSON.stringify(res)
      for (const needle of [root, "My Studio", "private folder"]) expect(all).not.toContain(needle)
      expect(res.result.content[0].text).not.toMatch(/(^|[\s"'])\/[^\s]/)

      const missingInv = await mcpCall(host, "plugins.list", {})
      expect(missingInv.result.isError).toBe(true)
      expect(missingInv.result.content[0].text).toContain("no plugin inventory")
      for (const needle of [root, "My Studio", "private folder"]) {
        expect(JSON.stringify(missingInv)).not.toContain(needle)
      }
      const missingPlugin = await mcpCall(host, "plugins.describe", { id: "clap:nope" })
      expect(missingPlugin.result.isError).toBe(true)
      const badState = await mcpCall(host, "plugins.state", { session, device: "nope" })
      expect(badState.result.isError).toBe(true)
      for (const needle of [root, "My Studio", "private folder"]) {
        expect(JSON.stringify(missingPlugin)).not.toContain(needle)
        expect(JSON.stringify(badState)).not.toContain(needle)
      }

      // CLI JSON output uses the same projection; local-only artifact-path resolves the absolute path.
      const proc = Bun.spawn(["bun", "studio/cli.ts", "bounce", JSON.stringify({ session, revision, maxSeconds: 0.05 })], {
        cwd: join(import.meta.dir, ".."), env: { ...process.env, SOUNDLOOP_HOME: root }, stdout: "pipe", stderr: "pipe",
      })
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      expect(code, err).toBe(0)
      expect(out).not.toContain(root)
      expect(out).not.toContain("My Studio")
      expect(out).not.toContain("private folder")
      const cliBounce = JSON.parse(out)
      expect(cliBounce.name).toBe(`exports/${cliBounce.id}.wav`)
      const pathProc = Bun.spawn(["bun", "studio/cli.ts", "artifact-path", session, cliBounce.id], {
        cwd: join(import.meta.dir, ".."), env: { ...process.env, SOUNDLOOP_HOME: root }, stdout: "pipe", stderr: "pipe",
      })
      const [pathOut, , pathCode] = await Promise.all([new Response(pathProc.stdout).text(), new Response(pathProc.stderr).text(), pathProc.exited])
      expect(pathCode).toBe(0)
      expect(JSON.parse(pathOut)).toBe(join(root, "sessions", session, cliBounce.name))
      const pack = await host.call("pack", { session }) as { id: string; name: string }
      const bundle = Bun.spawnSync(["bun", "studio/cli.ts", "artifact-path", session, pack.id], {
        cwd: join(import.meta.dir, ".."), env: { ...process.env, SOUNDLOOP_HOME: root },
      })
      expect(bundle.exitCode).toBe(0)
      expect(JSON.parse(bundle.stdout.toString())).toBe(join(root, "sessions", session, pack.name))
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  test.skipIf(noGcc)("G-M5: unity-gain testgain at its metadata default is not authored; unresolved defaults report unknown (fails on old code: old host passed no pluginDefaults and counted param 1 as authored)", async () => {
    const root = tempRoot("critique")
    try {
      const { host } = await makeHome(root)
      const unity = baseScore(
        [{ id: "gain", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": 0 } }],
        [{ id: "c", owner: "lead", order: ["gain"] }],
      )
      const a = await host.call("create", { source: `return ${JSON.stringify(unity)}` }) as any
      const checks = await host.call("critique", { session: a.session }) as any[]
      const sig = checks.find((c) => c.id === "signatureSound")
      expect(sig.status).not.toBe("pass")
      expect(sig.status).toBe("fail")
      expect(sig.evidence).toContain("defaults")

      const changed = baseScore(
        [{ id: "gain", type: "plugin", plugin: "clap:soundloop.testgain", params: { "1": -6 } }],
        [{ id: "c", owner: "lead", order: ["gain"] }],
      )
      const b = await host.call("create", { source: `return ${JSON.stringify(changed)}` }) as any
      const sigB = ((await host.call("critique", { session: b.session })) as any[]).find((c) => c.id === "signatureSound")
      expect(sigB.status).toBe("pass")
      expect(sigB.evidence).toContain("gain")

      const missing = baseScore(
        [{ id: "gain", type: "plugin", plugin: "clap:does.not.exist", params: { "1": 0 } }],
        [{ id: "c", owner: "lead", order: ["gain"] }],
      )
      const c = await host.call("create", { source: `return ${JSON.stringify(missing)}` }) as any
      const sigC = ((await host.call("critique", { session: c.session })) as any[]).find((c) => c.id === "signatureSound")
      expect(sigC.status).toBe("unknown")
      expect(sigC.evidence).toContain("defaults unavailable")
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test.skipIf(noGcc)("G-M3: create/edit/script commits validate live plugin metadata (fails on old code: old create/edit/script accepted param 99 and returned no unresolved warnings)", async () => {
    const root = tempRoot("commit")
    try {
      const { host } = await makeHome(root)
      const build = (params: Record<string, number>) => `return ${JSON.stringify(baseScore(
        [{ id: "trim", type: "plugin", plugin: "clap:soundloop.testgain", params }],
        [{ id: "c", owner: "lead", order: ["trim"] }],
      ))}`
      await expect(host.call("create", { source: build({ "99": 1 }) })).rejects.toThrow(/device trim.*unknown param 99/)
      const ok = await host.call("create", { source: build({ "1": -6 }) }) as any
      await expect(host.call("edit", {
        session: ok.session, base: ok.revision, requestId: "bad-edit",
        replace: [{ kind: "device", id: "trim", type: "plugin", plugin: "clap:soundloop.testgain", params: { "99": 1 } }],
      })).rejects.toThrow(/device trim.*unknown param 99/)
      await expect(host.call("script", {
        session: ok.session, base: ok.revision, requestId: "bad-script",
        source: `return { replace: [{ kind: "device", id: "trim", type: "plugin", plugin: "clap:soundloop.testgain", params: { "99": 1 } }] }`,
      })).rejects.toThrow(/device trim.*unknown param 99/)

      // Unresolved live plugin is a warning in the commit result, not a silent success.
      const missing = await host.call("create", { source: `return ${JSON.stringify(baseScore(
        [{ id: "mystery", type: "plugin", plugin: "clap:does.not.exist", params: {} }],
        [{ id: "c", owner: "lead", order: ["mystery"] }],
      ))}` }) as any
      expect(missing.warnings.some((w: string) => /unresolved/.test(w))).toBe(true)
      const edited = await host.call("edit", {
        session: ok.session, base: ok.revision, requestId: "add-mystery",
        replace: [{ kind: "device", id: "mystery", type: "plugin", plugin: "clap:does.not.exist", params: {} }],
      }) as any
      expect(edited.warnings.some((w: string) => /unresolved/.test(w))).toBe(true)

      // Frozen dependencies are excluded from live validation (original device params can be invalid).
      const frozen = await host.call("freeze", { session: ok.session, base: edited.revision, requestId: "fz", track: "lead" }) as any
      const frozenEdit = await host.call("edit", {
        session: ok.session, base: frozen.revision, requestId: "frozen-param",
        replace: [{ kind: "device", id: "trim", type: "plugin", plugin: "clap:soundloop.testgain", params: { "99": 1 } }],
      }) as any
      expect(frozenEdit.revision).toMatch(/^[0-9a-f]{64}$/)
      const frozenBounce = await host.call("bounce", { session: ok.session, revision: frozenEdit.revision, maxSeconds: 0.1 }) as any
      expect(frozenBounce.id).toMatch(/^[0-9a-f]{64}$/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test.skipIf(noGcc)("G-H4: ensure reports pin mismatches; plan/plugins.state reject mismatch before any native open (fails on old code: old ensure.ok stayed true and plugins.state succeeded)", async () => {
    const root = tempRoot("pins")
    try {
      const { host, clapDir } = await makeHome(root)
      const inv = JSON.parse(readFileSync(join(root, "plugins", "inventory.json"), "utf8")) as Inventory
      const oldDigest = inv.plugins.find((p) => p.id === "clap:soundloop.testgain")!.binaryDigest!
      const score = baseScore(
        [{ id: "trim", type: "plugin", plugin: "clap:soundloop.testgain", binaryDigest: oldDigest, params: { "1": -6 } }],
        [{ id: "c", owner: "lead", order: ["trim"] }],
      )
      const created = await host.call("create", { source: `return ${JSON.stringify(score)}` }) as any
      const before = await host.call("ensure", { session: created.session, revision: created.revision }) as any
      expect(before.ok).toBe(true)
      expect(before.mismatched).toEqual([])

      const clapPath = join(clapDir, "testgain.clap")
      appendFileSync(clapPath, Buffer.from([0, 0, 0, 0]))
      const newDigest = sha256(readFileSync(clapPath))
      expect(newDigest).not.toBe(oldDigest)
      // A stale inventory and a warm metadata cache must not hide changed bytes.
      const stale = await host.call("ensure", { session: created.session }) as any
      expect(stale.ok).toBe(false)
      expect(stale.mismatched[0].actual).toBe(newDigest)
      for (const op of ["plan", "bounce", "plugins.state"]) {
        const args = op === "plugins.state" ? { session: created.session, device: "trim" } : { session: created.session }
        const err = await host.call(op, args).catch(e => e) as any
        expect(err.code).toBe("PLUGIN_MISMATCH")
      }
      const rescan = await host.scanPluginsLocal([clapDir]) as any
      expect(rescan.plugins.find((p: any) => p.id === "clap:soundloop.testgain")).toBeTruthy()

      const ensured = await host.call("ensure", { session: created.session, revision: created.revision }) as any
      expect(ensured.ok).toBe(false)
      expect(ensured.missing).toEqual([])
      expect(ensured.mismatched).toEqual([{
        device: "trim", plugin: "clap:soundloop.testgain", expected: oldDigest, actual: newDigest,
      }])
      const planErr = await host.call("plan", { session: created.session, revision: created.revision }).catch((e) => e) as any
      expect(planErr.code).toBe("PLUGIN_MISMATCH")
      expect(planErr.message).toContain("trim")
      expect(planErr.message).toContain(oldDigest)
      expect(planErr.message).toContain(newDigest)

      // Even with the host binary unavailable, pin validation fails before any native open.
      const hostBin = join(root, "plugins-build", "clap-host")
      renameSync(hostBin, `${hostBin}.off`)
      try {
        const stateErr = await host.call("plugins.state", { session: created.session, device: "trim" }).catch((e) => e) as any
        expect(stateErr.code).toBe("PLUGIN_MISMATCH")
        expect(stateErr.message).toContain(oldDigest)
        expect(stateErr.message).toContain(newDigest)
      } finally { renameSync(`${hostBin}.off`, hostBin) }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test.skipIf(noGcc)("G-H7: plugin validation pages through ALL params (>50), enforces readonly/stepped for static+automation, no partial cache (fails on old code: params >50 were rejected/unknown, readonly ignored)", async () => {
    const root = tempRoot("manyparams")
    try {
      const multiSrc = `
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "clap/clap.h"
#define PLUGIN_ID "soundloop.multiparams"
#define N_PARAMS 55
typedef struct { double v[N_PARAMS]; } P;
static const clap_plugin_descriptor_t desc = {
  .clap_version = CLAP_VERSION_INIT, .id = PLUGIN_ID, .name = "Multi Params",
  .vendor = "Soundloop", .url = "", .manual_url = "", .support_url = "",
  .version = "1.0.0", .description = "55 params",
  .features = (const char *const[]){ CLAP_PLUGIN_FEATURE_AUDIO_EFFECT, CLAP_PLUGIN_FEATURE_UTILITY, NULL },
};
static bool CLAP_ABI p_init(const clap_plugin_t *p) { (void)p; return true; }
static void CLAP_ABI p_destroy(const clap_plugin_t *p) { free(p->plugin_data); }
static bool CLAP_ABI p_activate(const clap_plugin_t *p, double sr, uint32_t a, uint32_t b) { (void)p; (void)sr; (void)a; (void)b; return true; }
static void CLAP_ABI p_deactivate(const clap_plugin_t *p) { (void)p; }
static bool CLAP_ABI p_start(const clap_plugin_t *p) { (void)p; return true; }
static void CLAP_ABI p_stop(const clap_plugin_t *p) { (void)p; }
static void CLAP_ABI p_reset(const clap_plugin_t *p) { (void)p; }
static clap_process_status CLAP_ABI p_process(const clap_plugin_t *p, const clap_process_t *proc) {
  (void)p;
  uint32_t n = proc->frames_count;
  if (proc->audio_outputs_count < 1 || !proc->audio_outputs[0].data32) return CLAP_PROCESS_ERROR;
  float *outL = proc->audio_outputs[0].data32[0];
  float *outR = proc->audio_outputs[0].channel_count > 1 ? proc->audio_outputs[0].data32[1] : outL;
  const float *inL = proc->audio_inputs_count > 0 && proc->audio_inputs[0].data32 ? proc->audio_inputs[0].data32[0] : NULL;
  const float *inR = proc->audio_inputs_count > 0 && proc->audio_inputs[0].data32 && proc->audio_inputs[0].channel_count > 1 ? proc->audio_inputs[0].data32[1] : inL;
  for (uint32_t i = 0; i < n; i++) { outL[i] = inL ? inL[i] : 0; outR[i] = inR ? inR[i] : 0; }
  return CLAP_PROCESS_CONTINUE;
}
static uint32_t CLAP_ABI params_count(const clap_plugin_t *p) { (void)p; return N_PARAMS; }
static bool CLAP_ABI params_info(const clap_plugin_t *p, uint32_t idx, clap_param_info_t *info) {
  (void)p;
  if (idx >= N_PARAMS) return false;
  memset(info, 0, sizeof(*info));
  info->id = idx + 1;
  info->flags = CLAP_PARAM_IS_AUTOMATABLE;
  snprintf(info->name, sizeof(info->name), "P%u", idx + 1);
  strcpy(info->module, "Main");
  info->min_value = 0; info->max_value = 1; info->default_value = 0;
  if (idx == 53) { info->flags |= CLAP_PARAM_IS_STEPPED; info->max_value = 10; }
  if (idx == 54) { info->flags = CLAP_PARAM_IS_AUTOMATABLE | CLAP_PARAM_IS_READONLY; }
  return true;
}
static bool CLAP_ABI params_get(const clap_plugin_t *p, clap_id id, double *out) {
  P *s = p->plugin_data;
  if (id < 1 || id > N_PARAMS) return false;
  *out = s->v[id - 1];
  return true;
}
static bool CLAP_ABI params_text(const clap_plugin_t *p, clap_id id, double v, char *buf, uint32_t cap) { (void)p; (void)id; (void)v; (void)buf; (void)cap; return false; }
static bool CLAP_ABI params_parse(const clap_plugin_t *p, clap_id id, const char *t, double *out) { (void)p; (void)id; (void)t; (void)out; return false; }
static void CLAP_ABI params_flush(const clap_plugin_t *p, const clap_input_events_t *in, const clap_output_events_t *out) { (void)p; (void)in; (void)out; }
static const clap_plugin_params_t ext_params = { params_count, params_info, params_get, params_text, params_parse, params_flush };
static uint32_t CLAP_ABI ap_count(const clap_plugin_t *p, bool is_in) { (void)p; (void)is_in; return 1; }
static bool CLAP_ABI ap_get(const clap_plugin_t *p, uint32_t idx, bool is_in, clap_audio_port_info_t *info) {
  (void)p;
  if (idx != 0) return false;
  memset(info, 0, sizeof(*info));
  info->id = is_in ? 1 : 2;
  strcpy(info->name, is_in ? "Input" : "Output");
  info->flags = CLAP_AUDIO_PORT_IS_MAIN;
  info->channel_count = 2;
  info->port_type = CLAP_PORT_STEREO;
  info->in_place_pair = CLAP_INVALID_ID;
  return true;
}
static const clap_plugin_audio_ports_t ext_audio_ports = { ap_count, ap_get };
static const void *CLAP_ABI p_get_ext(const clap_plugin_t *p, const char *id) {
  (void)p;
  if (strcmp(id, CLAP_EXT_PARAMS) == 0) return &ext_params;
  if (strcmp(id, CLAP_EXT_AUDIO_PORTS) == 0) return &ext_audio_ports;
  return NULL;
}
static const clap_plugin_t plugin_vtable;
static uint32_t CLAP_ABI factory_count(const clap_plugin_factory_t *f) { (void)f; return 1; }
static const clap_plugin_descriptor_t *CLAP_ABI factory_desc(const clap_plugin_factory_t *f, uint32_t i) { (void)f; return i == 0 ? &desc : NULL; }
static const clap_plugin_t *CLAP_ABI factory_create(const clap_plugin_factory_t *f, const clap_host_t *h, const char *pid) {
  (void)f; (void)h;
  if (!pid || strcmp(pid, PLUGIN_ID) != 0) return NULL;
  P *p = calloc(1, sizeof(P));
  if (!p) return NULL;
  clap_plugin_t *pl = malloc(sizeof(clap_plugin_t));
  if (!pl) { free(p); return NULL; }
  *pl = plugin_vtable;
  pl->plugin_data = p;
  return pl;
}
static const clap_plugin_t plugin_vtable = {
  .desc = &desc, .plugin_data = NULL, .init = p_init, .destroy = p_destroy,
  .activate = p_activate, .deactivate = p_deactivate, .start_processing = p_start,
  .stop_processing = p_stop, .reset = p_reset, .process = p_process, .get_extension = p_get_ext,
};
static const clap_plugin_factory_t factory = { factory_count, factory_desc, factory_create };
static bool CLAP_ABI entry_init(const char *path) { (void)path; return true; }
static void CLAP_ABI entry_deinit(void) {}
static const void *CLAP_ABI entry_factory(const char *id) { return strcmp(id, CLAP_PLUGIN_FACTORY_ID) == 0 ? &factory : NULL; }
CLAP_EXPORT const clap_plugin_entry_t clap_entry = {
  .clap_version = CLAP_VERSION_INIT, .init = entry_init, .deinit = entry_deinit, .get_factory = entry_factory,
};
`
      const srcFile = join(root, "multi.c")
      const outFile = join(root, "multi.clap")
      writeFileSync(srcFile, multiSrc)
      const vendor = join(import.meta.dir, "plugins", "vendor", "clap")
      const gcc = Bun.spawnSync(["gcc", "-O2", "-shared", "-fPIC", "-Wall", "-I", vendor, srcFile, "-lm", "-o", outFile], { stdout: "pipe", stderr: "pipe" })
      if (gcc.exitCode !== 0) throw new Error(`gcc failed: ${new TextDecoder().decode(gcc.stderr)}`)
      const { host } = await makeHome(root, [{ name: "multi.clap", src: outFile }])
      const inv = JSON.parse(readFileSync(join(root, "plugins", "inventory.json"), "utf8")) as Inventory
      const entry = inv.plugins.find((p) => p.id === "clap:soundloop.multiparams")
      expect(entry?.status).toBe("ok")
      expect(entry?.params?.count ?? 0).toBeGreaterThan(50)

      const scoreWith = (device: Record<string, unknown> = {}, automation?: Score["automation"]) => {
        const score: any = baseScore(
          [{ id: "m", type: "plugin", plugin: "clap:soundloop.multiparams", params: {}, ...device } as any],
          [{ id: "c", owner: "lead", order: ["m"] }],
        )
        if (automation) score.automation = automation
        return `return ${JSON.stringify(score)}`
      }
      // Param 51 is beyond the first 50: must be accepted, not rejected as unknown.
      const valid = await host.call("create", { source: scoreWith({ params: { "51": 0.5, "54": 2 } }) }) as any
      expect(valid.revision).toMatch(/^[0-9a-f]{64}$/)

      // Readonly param 55 (beyond page 1) is rejected for static assignment and automation.
      await expect(host.call("create", { source: scoreWith({ params: { "55": 0.2 } }) }))
        .rejects.toThrow(/device m: param 55 is readonly/)
      // Stepped param 54 must be an integer.
      await expect(host.call("create", { source: scoreWith({ params: { "54": 1.5 } }) }))
        .rejects.toThrow(/device m: 54 1\.5 must be an integer step/)
      // Automation on readonly param 55 rejected; fractional native value on stepped 54 rejected.
      await expect(host.call("create", { source: scoreWith({}, [{ id: "a", device: "m", parameter: "55", unit: "native", curve: "linear", points: [{ tick: 0, value: 0 }] }]) })).rejects.toThrow(/automation a: parameter 55 is readonly/)
      await expect(host.call("create", { source: scoreWith({}, [{ id: "a", device: "m", parameter: "54", unit: "native", curve: "step", points: [{ tick: 0, value: 1.5 }] }]) })).rejects.toThrow(/automation a: 54 1\.5 must be an integer step/)
      // Valid stepped automation with integer values passes.
      const autoOk = await host.call("create", { source: scoreWith({}, [{ id: "a", device: "m", parameter: "54", unit: "native", curve: "step", points: [{ tick: 0, value: 2 }] }]) }) as any
      expect(autoOk.revision).toMatch(/^[0-9a-f]{64}$/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
