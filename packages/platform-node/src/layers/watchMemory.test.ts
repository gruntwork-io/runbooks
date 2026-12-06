import { describe, expect, it } from "bun:test"
import { MEMORY_POLL_MS, type WatchedProcess, watchMemory } from "./watchMemory.ts"

/** A timer a test fires by hand: each `tick` runs the watches not ended. */
function manualTimer() {
  const watches: Array<{ tick: () => void; ended: boolean; millis: number }> = []
  return {
    every: (tick: () => void, millis: number) => {
      const watch = { tick, ended: false, millis }
      watches.push(watch)
      return () => {
        watch.ended = true
      }
    },
    tick: () => {
      for (const watch of watches) if (!watch.ended) watch.tick()
    },
    started: () => watches.length,
    endedCount: () => watches.filter((watch) => watch.ended).length,
    millis: () => watches.map((watch) => watch.millis),
  }
}

/** A reader whose answers a test gives, one for each reading, when it likes. */
function manualReader() {
  const pids: number[] = []
  const answers: Array<(bytes: number | undefined) => void> = []
  return {
    read: (pid: number) =>
      new Promise<number | undefined>((resolve) => {
        pids.push(pid)
        answers.push(resolve)
      }),
    readings: () => pids.length,
    pids: () => pids,
    /** Gives the answer to the reading that has waited longest for one, and lets it settle. */
    answer: async (bytes: number | undefined) => {
      answers.shift()?.(bytes)
      await Promise.resolve()
      await Promise.resolve()
    },
  }
}

const LIMIT = 1000

/** A running process: a test ends it by setting `exitCode` or `signalCode`. */
const running = (): { -readonly [K in keyof WatchedProcess]: WatchedProcess[K] } => ({
  pid: 4242,
  exitCode: null,
  signalCode: null,
})

function watched(proc: WatchedProcess = running()) {
  const timer = manualTimer()
  const reader = manualReader()
  const exceeded: number[] = []
  const end = watchMemory(proc, LIMIT, () => exceeded.push(1), {
    read: reader.read,
    every: timer.every,
  })
  return { timer, reader, exceeded: () => exceeded.length, end }
}

describe("watchMemory", () => {
  it("calls exceeded once at the first reading past the limit, and reads no more", async () => {
    const { timer, reader, exceeded } = watched()
    timer.tick()
    expect(reader.pids()).toEqual([4242])
    await reader.answer(LIMIT + 1)
    expect(exceeded()).toBe(1)
    expect(timer.endedCount()).toBe(1)
    timer.tick()
    expect(reader.readings()).toBe(1)
  })

  it("reads every MEMORY_POLL_MS, and leaves a process at or under its limit alone", async () => {
    const { timer, reader, exceeded } = watched()
    expect(timer.millis()).toEqual([MEMORY_POLL_MS])
    for (const bytes of [10, LIMIT]) {
      timer.tick()
      await reader.answer(bytes)
    }
    timer.tick()
    expect(reader.readings()).toBe(3)
    expect(exceeded()).toBe(0)
    expect(timer.endedCount()).toBe(0)
  })

  it("leaves a process alone when it can't be read", async () => {
    const { timer, reader, exceeded } = watched()
    timer.tick()
    await reader.answer(undefined)
    timer.tick()
    expect(reader.readings()).toBe(2)
    expect(exceeded()).toBe(0)
  })

  // A pid is another process's once the process is reaped, and a reading
  // that began before it ended may answer after.
  it("does not stop a process that ended while it was read, by a code or a signal", async () => {
    for (const ending of [{ exitCode: 0 }, { signalCode: "SIGKILL" as const }]) {
      const proc = running()
      const { timer, reader, exceeded } = watched(proc)
      timer.tick()
      Object.assign(proc, ending)
      await reader.answer(LIMIT * 100)
      expect(exceeded()).toBe(0)
    }
  })

  it("reads nothing of a process that has ended, and ends the watch", () => {
    const proc = running()
    const { timer, reader } = watched(proc)
    proc.exitCode = 0
    timer.tick()
    expect(reader.readings()).toBe(0)
    expect(timer.endedCount()).toBe(1)
  })

  it("reads one process at a time: no reading starts while one is under way", async () => {
    const { timer, reader } = watched()
    for (let tick = 0; tick < 138; tick++) timer.tick()
    expect(reader.readings()).toBe(1)
    await reader.answer(1)
    timer.tick()
    expect(reader.readings()).toBe(2)
  })

  it("starts no watch for a process with no pid, which did not start", () => {
    const { timer, reader, end } = watched({ pid: undefined, exitCode: null, signalCode: null })
    timer.tick()
    expect(timer.started()).toBe(0)
    expect(reader.readings()).toBe(0)
    end()
  })

  it("starts no timer on Windows, where no memory is read", () => {
    const timer = manualTimer()
    const reader = manualReader()
    watchMemory(running(), LIMIT, () => {}, {
      read: reader.read,
      every: timer.every,
      platform: "win32",
    })
    timer.tick()
    expect(timer.started()).toBe(0)
    expect(reader.readings()).toBe(0)
  })

  it("ends when the function it returns is called", () => {
    const { timer, reader, end } = watched()
    end()
    timer.tick()
    expect(reader.readings()).toBe(0)
  })
})
