import { assert, g, generated, host, test, type Choice } from "@anomaly/tear/mbt"
import { Transport, type TransportStatus, type WorkerCommand } from "./transport.ts"

const DURATION = 12

type Act =
  | { op: "control"; cmd: "play" | "pause" | "stop" | "drain" }
  | { op: "seek"; tick: number }
  | { op: "loop"; region: { start: number; length: number } | null }
  | { op: "advance"; ticks: number }

interface Reply {
  before: TransportStatus
  after: TransportStatus
  result?: boolean
  commands?: WorkerCommand[]
}

const transport = host<Transport, Act, Reply, TransportStatus>({
  open() {
    const t = new Transport()
    t.setDuration(DURATION)
    return t
  },
  act(t, a) {
    const before = t.status()
    let result: boolean | undefined
    let commands: WorkerCommand[] | undefined
    if (a.op === "control") {
      if (a.cmd === "play") result = t.play()
      else if (a.cmd === "pause") result = t.pause()
      else if (a.cmd === "stop") t.stop()
      else commands = t.drain()
    } else if (a.op === "seek") {
      t.seek(a.tick)
    } else if (a.op === "loop") {
      if (a.region) t.setLoop(a.region.start, a.region.start + a.region.length)
      else t.clearLoop()
    } else {
      t.advance(a.ticks)
    }
    return { before, after: t.status(), result, commands }
  },
  observe: (t) => t.status(),
})

export default test<Act, undefined, { transport: typeof transport }>({
  id: "transport-loop",
  description: "Transport seek, loop boundaries, advance, play/pause/stop and command draining",
  maxSteps: 10,
  hosts: { transport },
  choices(): Choice<Act>[] {
    return [
      generated<Act>(
        "control",
        g.object({
          op: g.constant("control"),
          cmd: g.element(["play", "pause", "stop", "drain"] as const),
        }),
      ),
      generated<Act>(
        "seek",
        g.object({ op: g.constant("seek"), tick: g.int(0, DURATION) }),
      ),
      generated<Act>(
        "loop",
        g.object({
          op: g.constant("loop"),
          region: g.option(g.object({ start: g.int(0, 5), length: g.int(1, 6) })),
        }),
      ),
      generated<Act>(
        "advance",
        g.object({ op: g.constant("advance"), ticks: g.int(0, 10) }),
      ),
    ]
  },
  act(w, a) {
    w.hosts.transport.send(a)
  },
  reply(_w, sent, raw) {
    const { before, after, result, commands } = raw as Reply
    const a = sent.action
    if (a.op === "control") {
      if (a.cmd === "play") {
        assert(result === (before.state !== "playing"), "play-return-reflects-state", `play returned ${result} from ${before.state}`)
        assert(after.state === "playing", "play-enters-playing", `state is ${after.state} after play`)
        if (before.state !== "playing" && before.durationTicks !== null && before.playheadTick >= before.durationTicks) {
          assert(after.playheadTick === 0, "play-restarts-at-duration", `playhead ${after.playheadTick} did not restart at duration`)
        }
      } else if (a.cmd === "pause") {
        assert(result === (before.state === "playing"), "pause-return-reflects-state", `pause returned ${result} from ${before.state}`)
        if (before.state === "playing") {
          assert(after.state === "paused", "pause-enters-paused", `state is ${after.state} after pause`)
        } else {
          assert(after.state === before.state, "pause-ignored-when-not-playing", `state changed ${before.state} -> ${after.state}`)
        }
      } else if (a.cmd === "stop") {
        assert(after.state === "stopped", "stop-enters-stopped", `state is ${after.state} after stop`)
        const expected = before.loop ? before.loop.start : 0
        assert(after.playheadTick === expected, "stop-resets-playhead", `stop landed at ${after.playheadTick}, expected ${expected}`)
      } else {
        assert(after.pendingCommands === 0, "drain-clears-pending", `pendingCommands is ${after.pendingCommands} after drain`)
        const ops = (commands ?? []).map((c) => c.op)
        assert(new Set(ops).size === ops.length, "drain-at-most-one-per-op", `duplicate ops drained: ${ops.join(",")}`)
      }
    } else if (a.op === "seek") {
      assert(after.playheadTick === a.tick, "seek-sets-playhead", `seek ${a.tick} landed at ${after.playheadTick}`)
      assert(after.state === before.state, "seek-keeps-state", `seek changed state ${before.state} -> ${after.state}`)
    } else if (a.op === "loop") {
      if (a.region) {
        const start = a.region.start
        const end = start + a.region.length
        assert(after.loop !== null && after.loop.start === start && after.loop.end === end, "loop-stores-region", `loop is ${JSON.stringify(after.loop)}, expected ${start}..${end}`)
        if (before.state !== "stopped" && (before.playheadTick < start || before.playheadTick >= end)) {
          assert(after.playheadTick === start, "loop-snaps-outside-playhead", `playhead ${after.playheadTick} did not snap to ${start} from ${before.playheadTick}`)
        }
      } else {
        assert(after.loop === null, "clear-loop-clears-region", `loop is ${JSON.stringify(after.loop)} after clearLoop`)
      }
    } else {
      if (before.state !== "playing" || a.ticks === 0) {
        assert(
          after.playheadTick === before.playheadTick && after.state === before.state && after.loops === before.loops,
          "advance-frozen-when-idle-or-zero",
          `advance ${a.ticks} in ${before.state} moved playhead ${before.playheadTick} -> ${after.playheadTick}, state ${before.state} -> ${after.state}, loops ${before.loops} -> ${after.loops}`,
        )
      } else {
        if (before.loop && before.playheadTick >= before.loop.start && before.playheadTick < before.loop.end) {
          assert(after.state === "playing", "advance-loop-stays-playing", `state is ${after.state} after looped advance`)
          assert(
            after.playheadTick >= before.loop.start && after.playheadTick < before.loop.end,
            "advance-loop-stays-in-region",
            `playhead ${after.playheadTick} left loop ${before.loop.start}..${before.loop.end}`,
          )
          assert(after.loops >= before.loops, "advance-loops-monotonic", `loops decreased ${before.loops} -> ${after.loops}`)
        }
        if (!before.loop && before.durationTicks !== null && before.playheadTick + a.ticks >= before.durationTicks) {
          assert(after.state === "stopped", "advance-duration-stops", `state is ${after.state} after passing duration`)
          assert(after.playheadTick === before.durationTicks, "advance-stops-at-duration", `playhead ${after.playheadTick} is not duration ${before.durationTicks}`)
        }
      }
    }
  },
  check(w) {
    const s = w.snapshots.transport
    assert(s.state === "stopped" || s.state === "playing" || s.state === "paused", "valid-state", `invalid state ${s.state}`)
    assert(Number.isInteger(s.playheadTick) && s.playheadTick >= 0, "playhead-nonnegative-integer", `playhead is ${s.playheadTick}`)
    if (s.durationTicks !== null) {
      assert(s.playheadTick <= s.durationTicks, "duration-bound", `playhead ${s.playheadTick} exceeds duration ${s.durationTicks}`)
    }
    if (s.loop !== null) {
      assert(s.loop.end > s.loop.start && s.loop.start >= 0, "loop-region-valid", `invalid loop ${JSON.stringify(s.loop)}`)
    }
    assert(s.pendingCommands <= 6, "pending-bounded", `${s.pendingCommands} pending commands exceed op cardinality`)
    assert(Number.isInteger(s.loops) && s.loops >= 0, "loops-nonnegative-integer", `loops is ${s.loops}`)
  },
})
