import { expect, test } from "bun:test"
import { TICKS_PER_BAR, Transport } from "./transport.ts"

test("state machine: play, pause, stop transitions", () => {
  const t = new Transport()
  expect(t.status().state).toBe("stopped")
  expect(t.play()).toBe(true)
  expect(t.status().state).toBe("playing")
  expect(t.play()).toBe(false) // already playing
  expect(t.pause()).toBe(true)
  expect(t.status().state).toBe("paused")
  expect(t.pause()).toBe(false)
  expect(t.play()).toBe(true)
  t.stop()
  expect(t.status().state).toBe("stopped")
  expect(t.status().playheadTick).toBe(0)
})

test("seek validates and reports position", () => {
  const t = new Transport()
  t.setDuration(1000)
  t.seek(500)
  expect(t.status().playheadTick).toBe(500)
  expect(() => t.seek(-1)).toThrow(RangeError)
  expect(() => t.seek(1.5)).toThrow(RangeError)
  expect(() => t.seek(1001)).toThrow(RangeError)
  expect(t.drain()).toContainEqual({ op: "seek", tick: 500 })
})

test("advance is inert unless playing", () => {
  const t = new Transport()
  t.seek(100)
  t.advance(50)
  expect(t.status().playheadTick).toBe(100)
  t.play()
  t.advance(50)
  expect(t.status().playheadTick).toBe(150)
})

test("loop wraps within the region and counts iterations", () => {
  const t = new Transport()
  t.setLoop(0, 100)
  expect(() => t.setLoop(100, 100)).toThrow(RangeError)
  expect(() => t.setLoop(-1, 100)).toThrow(RangeError)
  t.play()
  t.advance(150)
  expect(t.status().playheadTick).toBe(50)
  expect(t.status().loops).toBe(1)
  t.advance(250) // 300 ticks -> 3 more wraps
  expect(t.status().playheadTick).toBe(0)
  expect(t.status().loops).toBe(4)
})

test("setLoop snaps an outside playhead while running", () => {
  const t = new Transport()
  t.play()
  t.seek(90)
  t.setLoop(0, 50)
  expect(t.status().playheadTick).toBe(0)
  expect(t.status().loop).toEqual({ start: 0, end: 50 })
  t.clearLoop()
  expect(t.status().loop).toBeNull()
})

test("advance stops at the duration", () => {
  const t = new Transport()
  t.setDuration(1000)
  t.play()
  t.advance(999)
  expect(t.status().state).toBe("playing")
  t.advance(1)
  expect(t.status().state).toBe("stopped")
  expect(t.status().playheadTick).toBe(1000)
  expect(t.play()).toBe(true) // restarts from 0 at the end
  expect(t.status().playheadTick).toBe(0)
})

test("revision applies immediately when stopped, at the bar boundary when playing", () => {
  const t = new Transport()
  t.setRevision("r1")
  expect(t.status().revision).toBe("r1")
  expect(t.drain()).toContainEqual({ op: "revision", revision: "r1" })

  t.play()
  t.drain()
  t.setRevision("r2") // scheduled, not emitted
  expect(t.status().revision).toBe("r1")
  expect(t.status().pendingRevision).toBe("r2")
  t.advance(TICKS_PER_BAR - 1)
  expect(t.status().pendingRevision).toBe("r2")
  t.advance(1) // crosses the bar boundary
  expect(t.status().revision).toBe("r2")
  expect(t.status().pendingRevision).toBeNull()
  expect(t.drain()).toContainEqual({ op: "revision", revision: "r2" })
})

test("stop flushes a scheduled revision", () => {
  const t = new Transport()
  t.play()
  t.setRevision("r2")
  expect(t.status().pendingRevision).toBe("r2")
  t.stop()
  expect(t.status().revision).toBe("r2")
  expect(t.drain()).toContainEqual({ op: "revision", revision: "r2" })
})

test("IPC is bounded: one latest command per op, drain clears", () => {
  const t = new Transport()
  t.seek(100)
  t.seek(200) // coalesces: replaces the pending seek
  t.play()
  t.seek(300) // replaces again, ordered after play
  const batch = t.drain()
  expect(batch).toEqual([
    { op: "play", tick: 200 },
    { op: "seek", tick: 300 },
  ])
  expect(t.drain()).toEqual([])
  expect(t.status().pendingCommands).toBe(0)
})

test("status reports device metadata and underruns", () => {
  const t = new Transport({ sampleRate: 44100, bufferSize: 256 })
  const s = t.status()
  expect(s.sampleRate).toBe(44100)
  expect(s.bufferSize).toBe(256)
  expect(s.underruns).toBe(0)
  t.noteUnderrun(2)
  expect(t.status().underruns).toBe(2)
  const d = new Transport()
  expect(d.status().sampleRate).toBe(48000)
  expect(d.status().bufferSize).toBe(512)
})