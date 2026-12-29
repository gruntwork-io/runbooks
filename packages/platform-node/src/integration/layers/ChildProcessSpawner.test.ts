import { heapStats } from "bun:jsc"
import { afterAll, beforeAll, describe, expect, it, jest } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Fiber, Option, Stream } from "effect"
import { MixedScheduler } from "effect/Scheduler"
import { TestClock } from "effect/testing"
import {
  collectOutput,
  MAX_WHOLE_LINE_CHARS,
  ProcessSpawner,
} from "@runbooks/core/services/ProcessSpawner"
import {
  ChildProcessSpawnerLive,
  PENDING_LIMIT,
  RECORD_COST,
  stopsEnded,
} from "../../layers/ChildProcessSpawner.ts"
import { MAX_LINE_LENGTH } from "../../layers/lineSplitter.ts"
import { STOP_WAIT_MS, stopsWithin } from "../../test-utils/stuckCommand.ts"

function run(
  script: string,
  each: (line: string) => Effect.Effect<void> = () => Effect.void,
  scheduler = new MixedScheduler(),
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      const proc = yield* spawner.spawn("/bin/sh", ["-c", script])
      yield* Stream.runForEach(proc.output, (line) => each(line.line))
      return yield* proc.exitCode
    }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
    { scheduler },
  )
}

/** A fiber's operation count is 1 in the first operation after it is started or resumed. */
class CountsWakes extends MixedScheduler {
  wakes = 0
  override shouldYield(...[fiber]: Parameters<MixedScheduler["shouldYield"]>) {
    if (fiber.currentOpCount === 1) this.wakes++
    return super.shouldYield(fiber)
  }
}

const GRACE_MILLIS = 5_000
const STEP_MILLIS = 100
const MOST_CPU_MICROS = 10_000_000

const turnOfTheLoop = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve)
  })

/** Waits for what a child does while this process's timers are fake, which leaves it no real time but the processor's. */
async function untilWithinCpuTime(holds: () => boolean) {
  const began = process.cpuUsage()
  while (!holds()) {
    const { user, system } = process.cpuUsage(began)
    if (user + system > MOST_CPU_MICROS) throw new Error("It did not happen.")
    await turnOfTheLoop()
  }
}

/** Runs `program`, which stops a process, on a clock that goes on by STEP_MILLIS a turn of the event loop from the stop's first signal, once `flooding`, to its second. */
async function stopping<A>(program: Effect.Effect<A>, flooding: () => boolean) {
  const kill = process.kill
  const signals: Array<{ readonly signal: string | number | undefined; readonly at: number }> = []
  jest.useFakeTimers()
  process.kill = (pid, signal) => {
    if (signal !== 0) signals.push({ signal, at: Date.now() })
    return kill.call(process, pid, signal)
  }
  try {
    let ended = 0
    const running = Effect.runPromise(program).finally(() => {
      ended = Date.now()
    })
    await untilWithinCpuTime(() => signals.length > 0 && flooding())
    const stopped = Date.now()
    while (signals.length < 2) {
      if (Date.now() - stopped > 2 * GRACE_MILLIS) throw new Error("It was never killed.")
      jest.advanceTimersByTime(STEP_MILLIS)
      await turnOfTheLoop()
    }
    const result = await running
    return {
      result,
      signals: signals.map(({ signal, at }) => ({ signal, after: at - stopped })),
      endedAfter: ended - stopped,
    }
  } finally {
    process.kill = kill
    jest.useRealTimers()
  }
}

function firstNumber(script: string, wait: "exit" | "first line") {
  return Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      const proc = yield* spawner.spawn("/bin/sh", ["-c", script])
      const first = yield* Stream.runHead(proc.output)
      if (wait === "exit") yield* proc.exitCode
      return Number(Option.getOrThrow(first).line)
    }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
  )
}

describe("the spawner, on real processes", () => {
  it("kills a process still running when the scope it was spawned in closes", async () => {
    const pid = await firstNumber("echo $$; exec sleep 60", "first line")
    expect(await stopsWithin([pid], STOP_WAIT_MS)).toBe(true)
  })

  it("leaves another process of the same spawner running when one is killed", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "spawner-kills-one-"))
    try {
      const file = path.join(dir, "go-on")
      const code = await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ProcessSpawner
          const killed = yield* spawner.spawn("/bin/sh", ["-c", "exec sleep 60"])
          const other = yield* spawner.spawn("/bin/sh", [
            "-c",
            `until [ -e "${file}" ]; do sleep 0.01; done; exit 7`,
          ])
          yield* killed.kill
          writeFileSync(file, "")
          return yield* other.exitCode
        }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
      )
      expect(code).toBe(7)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("leaves running a background job that a process which has ended started", async () => {
    const job = await firstNumber("sleep 60 </dev/null >/dev/null 2>&1 & echo $!", "exit")
    const stopped = await stopsWithin([job], 300)
    expect(stopped).toBe(false)
  })

  it("has kill end once a killed script has used its grace to clean up, and stopsEnded wait for it too", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "spawner-stops-"))
    try {
      const done = path.join(dir, "cleaned-up")
      const waited = await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ProcessSpawner
          const proc = yield* spawner.spawn("/bin/bash", [
            "-c",
            `trap 'sleep 0.5; touch "${done}"; exit 0' TERM; echo ready; while :; do sleep 0.1; done`,
          ])
          yield* Stream.runHead(proc.output)
          const first = yield* Effect.forkChild(proc.kill, { startImmediately: true })
          yield* proc.kill
          const killed = existsSync(done)
          yield* Fiber.join(first)
          yield* stopsEnded
          return { killed, after: existsSync(done) }
        }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
      )
      expect(waited).toEqual({ killed: true, after: true })
      expect(await Effect.runPromise(stopsEnded.pipe(Effect.timeoutOption("50 millis")))).toEqual(
        expect.objectContaining({ _tag: "Some" }),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("gives a child killed by a signal 128 plus the signal's number, as a shell does", async () => {
    expect(await run("kill -KILL $$")).toBe(137)
    expect(await run("kill -TERM $$")).toBe(143)
    expect(await run("exit 3")).toBe(3)
  })

  it("gives a reader slower than its child every line, in order", async () => {
    // 40,000 lines of 1,000 characters, read with pauses: the reader falls five times behind what the spawner holds.
    const lengths: number[] = []
    const firsts: string[] = []
    const code = await run(
      'for d in 0 1 2 3 4 5 6 7 8 9; do yes "$(printf "%01000d" 0 | tr 0 $d)" | head -n 4000; done',
      (line) =>
        Effect.gen(function* () {
          lengths.push(line.length)
          if (lengths.length % 4000 === 1) firsts.push(line[0] ?? "")
          if (lengths.length % 500 === 0) yield* Effect.sleep("5 millis")
        }),
    )
    expect(code).toBe(0)
    expect(lengths).toHaveLength(40_000)
    expect(lengths.every((n) => n === 1000)).toBe(true)
    expect(firsts.join("")).toBe("0123456789")
  }, 30_000)

  it("hands a waiting reader each line as it comes, with the clock stopped", async () => {
    const read = Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      const proc = yield* spawner.spawn("/bin/sh", ["-c", "echo one; sleep 0.2; echo two"])
      return yield* Stream.runCollect(proc.output)
    }).pipe(
      Effect.scoped,
      Effect.provide(TestClock.layer()),
      Effect.provide(ChildProcessSpawnerLive),
    )
    expect(Array.from(await Effect.runPromise(read), ({ line }) => line)).toEqual(["one", "two"])
  }, 3_000)

  it("ends each reader waiting on a silent process that is stopped, and gives each line to one of two readers, with the clock stopped", async () => {
    const both = (script: string, stop: boolean) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ProcessSpawner
          const proc = yield* spawner.spawn("/bin/sh", ["-c", script])
          const readers = yield* Effect.forEach([1, 2], () =>
            Effect.forkChild(Stream.runCollect(proc.output), { startImmediately: true }),
          )
          if (stop) yield* proc.kill
          const read = yield* Effect.forEach(readers, (reader) => Fiber.join(reader))
          return read.flatMap((lines) => Array.from(lines, ({ line }) => line)).sort()
        }).pipe(
          Effect.scoped,
          Effect.provide(TestClock.layer()),
          Effect.provide(ChildProcessSpawnerLive),
        ),
      )
    expect(await both("exec sleep 60", true)).toEqual([])
    expect(await both("sleep 0.2; echo a; sleep 0.1; echo b; echo c", false)).toEqual([
      "a",
      "b",
      "c",
    ])
  }, 5_000)

  it("does not wake while it waits on a process that prints nothing after its first line", async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-spawn-silent-"))
    const counting = new CountsWakes()
    let atFirstLine = 0
    jest.useFakeTimers()
    try {
      const running = run(
        `echo started; while [ ! -e '${folder}/end' ]; do sleep 0.01; done`,
        () => Effect.sync(() => void (atFirstLine = counting.wakes)),
        counting,
      )
      await untilWithinCpuTime(() => atFirstLine > 0)
      for (let millis = 0; millis < 1_500; millis += 10) {
        jest.advanceTimersByTime(10)
        await turnOfTheLoop()
      }
      const wakes = counting.wakes - atFirstLine
      writeFileSync(path.join(folder, "end"), "")
      expect(await running).toBe(0)
      expect(wakes).toBeLessThan(10)
    } finally {
      jest.useRealTimers()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it("gives a line longer than the limit whole to collectOutput, so JSON on one line parses", async () => {
    // The child builds the line, since Linux caps one argument at 128K characters.
    const build = (length: number) => ({
      certificates: Array.from({ length }, (_, i) => `cert-${i}-${"x".repeat(50)}`),
    })
    const value = build(3000)
    expect(JSON.stringify(value).length).toBeGreaterThan(2 * MAX_LINE_LENGTH)
    const { exitCode, stdout } = await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ProcessSpawner
        const proc = yield* spawner.spawn(process.execPath, [
          "-e",
          `process.stdout.write(JSON.stringify((${build.toString()})(3000)))`,
        ])
        return yield* collectOutput(proc, 30_000)
      }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
    )
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout.join("\n"))).toEqual(value)
  })

  it("gives the exit code to a caller that never reads output, however much the child writes", async () => {
    const code = await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ProcessSpawner
        const proc = yield* spawner.spawn("/bin/sh", ["-c", "yes 0123456789 | head -c 40000000"])
        return yield* proc.exitCode
      }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
    )
    expect(code).toBe(0)
  }, 30_000)

  const appears = async (file: string, ms: number) => {
    const until = Date.now() + ms
    while (!existsSync(file) && Date.now() < until)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      })
    return existsSync(file)
  }

  const holding = async <A>(
    script: string,
    look: (mark: (name: string) => string) => Promise<A>,
  ) => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-spawn-pause-"))
    const mark = (name: string) => path.join(folder, name)
    try {
      const [seen, code] = await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ProcessSpawner
          const proc = yield* spawner.spawn("/bin/sh", ["-c", `set -- '${folder}'; ${script}`])
          const looked = yield* Stream.runHead(
            Stream.mapEffect(proc.output, () => Effect.promise(() => look(mark))),
          )
          return [Option.getOrThrow(looked), yield* proc.exitCode] as const
        }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
      )
      return { seen, code, end: existsSync(mark("end")) }
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }

  it.concurrent(`makes a child wait once its reader has ${PENDING_LIMIT} characters of lines yet to take, each line counting ${RECORD_COST} more, and not before`, async () => {
    // Each 1,000-character line counts 1,064: the pipes pause past 7,884 lines, and the OS's pipe and Bun's read hold about 1 MB more.
    const lines = (count: number) => `yes "$(printf "%01000d" 0)" | head -n ${count}`
    const held = await holding(
      [
        `${lines(7_000)}; touch "$1/below"`,
        `${lines(2_500)}; touch "$1/past"`,
        `${lines(10_000)}; touch "$1/end"`,
      ].join("; "),
      async (mark) => ({
        below: await appears(mark("below"), 10_000),
        past: await appears(mark("past"), 1_000),
      }),
    )
    expect(held).toEqual({ seen: { below: true, past: false }, code: 0, end: true })
  }, 30_000)

  it.concurrent(`holds no more than ${PENDING_LIMIT / RECORD_COST} empty lines its reader has yet to take, so a child that prints 4 million waits for it`, async () => {
    // Past 131,072 empty lines the pipes pause, and the OS's pipe and Bun's read hold about a million more: 4 MB.
    const held = await holding(`yes '' | head -n 4000000; touch "$1/end"`, (mark) =>
      appears(mark("end"), 2_000),
    )
    expect(held).toEqual({ seen: false, code: 0, end: true })
  }, 30_000)

  it("holds nothing a child says after its reader stops, on its pipes or in its log files, and gives the exit code", async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-spawn-unread-"))
    const log = path.join(folder, "log")
    try {
      const { first, code, grew } = await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ProcessSpawner
          const proc = yield* spawner.spawn(
            "/bin/sh",
            ["-c", `echo first; yes '' | head -n 4000000; yes '' | head -n 4000000 >> '${log}'`],
            { logChannels: [{ path: log }] },
          )
          const taken = yield* Stream.runHead(proc.output)
          Bun.gc(true)
          const before = heapStats().heapSize
          const exited = yield* proc.exitCode
          Bun.gc(true)
          return {
            first: Option.getOrThrow(taken).line,
            code: exited,
            grew: heapStats().heapSize - before,
          }
        }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
      )
      expect(first).toBe("first")
      expect(code).toBe(0)
      // Held, its 8 million lines would take more than 350 MB, 44 bytes each.
      expect(grew).toBeLessThan(32 * 1024 ** 2)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([
    [
      "it is read to a bound",
      `trap '' TERM; echo $$ > "$1/pid"; touch "$1/flooding"; exec yes ''`,
      true,
    ],
    [
      "it is never read",
      `trap 'trap "" TERM; yes "" | head -n 4000000; touch "$1/flooding"; exec sleep 60' TERM; echo $$ > "$1/pid"; while :; do sleep 0.1; done`,
      false,
    ],
  ] as const)(
    "SIGKILLs a child that floods its pipes, ignoring SIGTERM, once its grace is over, and its scope closes then, when %s",
    async (_case, flood, read) => {
      const folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-spawn-flood-"))
      const pidFile = path.join(folder, "pid")
      const heapSize = () => {
        Bun.gc(true)
        return heapStats().heapSize
      }
      const before = heapSize()
      let held = 0
      try {
        const { result, signals, endedAfter } = await stopping(
          Effect.gen(function* () {
            const spawner = yield* ProcessSpawner
            const proc = yield* spawner.spawn("/bin/bash", ["-c", flood, "bash", folder])
            if (read)
              return yield* Effect.flip(collectOutput(proc, 30_000, { chars: 1e9, lines: 10_000 }))
            yield* Effect.promise(() => untilWithinCpuTime(() => existsSync(pidFile)))
            return undefined
          }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive), Effect.orDie),
          () => {
            if (!existsSync(path.join(folder, "flooding"))) return false
            held = heapSize() - before
            return true
          },
        )
        expect(result?._tag).toBe(read ? "OutputTooLarge" : undefined)
        expect(signals).toEqual([
          { signal: "SIGTERM", after: 0 },
          { signal: "SIGKILL", after: GRACE_MILLIS },
        ])
        expect(endedAfter).toBe(GRACE_MILLIS)
        // Held, 4 million lines take 168 MB.
        expect(held).toBeLessThan(32 * 1024 ** 2)
        expect(await stopsWithin([Number(readFileSync(pidFile, "utf8"))], STOP_WAIT_MS)).toBe(true)
      } finally {
        rmSync(folder, { recursive: true, force: true })
      }
    },
    30_000,
  )

  it("reads a log file the child filled before it ended no further ahead of its reader than the pause allows, and gives the exit code once it is all in output", async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-spawn-log-"))
    const log = path.join(folder, "log")
    const done = path.join(folder, "done")
    const script = [
      "echo start",
      `awk 'BEGIN { for (i = 1; i <= 20000; i++) printf "%01000d\\n", i }' >> "${log}"`,
      `touch "${done}"`,
    ].join("; ")
    let read = 0
    let taken = 0
    let ahead = 0
    let readAtExit = 0
    const numbers: number[] = []
    try {
      const code = await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ProcessSpawner
          const proc = yield* spawner.spawn("/bin/sh", ["-c", script], {
            env: { PATH: process.env.PATH ?? "" },
            logChannels: [
              {
                path: log,
                formatLine: (line) => {
                  read++
                  ahead = Math.max(ahead, read - taken)
                  return line
                },
              },
            ],
          })
          const exited = yield* Effect.forkChild(
            Effect.tap(proc.exitCode, () =>
              Effect.sync(() => {
                readAtExit = read
              }),
            ),
          )
          yield* Stream.runForEach(proc.output, (line) =>
            Effect.gen(function* () {
              taken++
              if (line.source === "file") numbers.push(Number(line.line))
              if (line.line === "start")
                yield* Effect.promise(async () => {
                  while (!existsSync(done)) await Bun.sleep(20)
                  await Bun.sleep(300)
                })
              if (taken % 500 === 0) yield* Effect.sleep("5 millis")
            }),
          )
          return yield* Fiber.join(exited)
        }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
      )
      expect(code).toBe(0)
      expect(readAtExit).toBe(20_000)
      expect(numbers).toEqual(Array.from({ length: 20_000 }, (_, i) => i + 1))
      // 8M characters, where the pipes pause, are 8,389 of these lines; a read stops at most 66 lines past them.
      expect(ahead).toBeLessThan(9_000)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }, 30_000)

  it("gives the exit code to a reader that stops after the first line", async () => {
    const [first, code] = await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ProcessSpawner
        const proc = yield* spawner.spawn("/bin/sh", ["-c", "yes 0123456789 | head -c 40000000"])
        const taken = yield* Stream.runCollect(Stream.take(proc.output, 1))
        return [[...taken][0]?.line, yield* proc.exitCode] as const
      }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
    )
    expect(first).toBe("0123456789")
    expect(code).toBe(0)
  }, 30_000)

  it("gives a line longer than the limit in pieces", async () => {
    const lengths: number[] = []
    const length = 2 * MAX_LINE_LENGTH + 10
    await run(`head -c ${length} /dev/zero | tr '\\0' a`, (line) =>
      Effect.sync(() => lengths.push(line.length)),
    )
    expect(lengths).toEqual([MAX_LINE_LENGTH, MAX_LINE_LENGTH, 10])
  })

  it("gives a line one character over the longest `wholeLines` joins in two pieces, the first as long as that", async () => {
    const lengths: number[] = []
    await run(`head -c ${MAX_WHOLE_LINE_CHARS + 1} /dev/zero | tr '\\0' a`, (line) =>
      Effect.sync(() => lengths.push(line.length)),
    )
    expect(lengths).toEqual([MAX_WHOLE_LINE_CHARS, 1])
  })
})

const MIB = 1024 * 1024

const GROWS = (ceiling: number) => `
const held = []
const timer = setInterval(() => {
  held.push(Buffer.alloc(32 * 1024 * 1024, 1))
  console.log(Math.round(process.memoryUsage.rss() / 1048576))
  if (held.length * 32 >= ${ceiling}) clearInterval(timer)
}, 25)
`

function grown(ceiling: number, maxMemoryBytes: number) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      const proc = yield* spawner.spawn(process.execPath, ["-e", GROWS(ceiling)], {
        maxMemoryBytes,
      })
      const printed: number[] = []
      yield* Stream.runForEach(proc.output, (line) =>
        Effect.sync(() => printed.push(Number(line.line))),
      )
      const exitCode = yield* proc.exitCode
      return {
        exitCode,
        overMemoryLimit: yield* proc.overMemoryLimit,
        mostMiB: Math.max(...printed),
      }
    }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
  )
}

describe("the spawner's memory limit, on real processes", () => {
  it("stops a process that holds more than its limit, saying so, before it holds much more", async () => {
    const ended = await grown(1536, 256 * MIB)
    expect(ended.exitCode).toBe(137)
    expect(ended.overMemoryLimit).toBe(true)
    // It grows 32 MiB a step, 1.3 GB a second: the limit is checked more often than it grows by much.
    expect(ended.mostMiB).toBeLessThan(512)
  }, 30_000)

  it("leaves a process that stays within its limit alone", async () => {
    const ended = await grown(160, 1024 * MIB)
    expect(ended.exitCode).toBe(0)
    expect(ended.overMemoryLimit).toBe(false)
    expect(ended.mostMiB).toBeGreaterThanOrEqual(160)
  }, 30_000)
})

const FLOODED = path.resolve(import.meta.dir, "../../test-utils/floodedSpawner.ts")
const LOGGED_LINES = 200_000

describe("the spawner, on output that never pauses", () => {
  let folder = ""
  let built = ""
  let channel = ""
  beforeAll(async () => {
    folder = mkdtempSync(path.join(os.tmpdir(), "spawner-flood-"))
    channel = path.join(folder, "channel.log")
    writeFileSync(channel, `${"x".repeat(100)}\n`.repeat(LOGGED_LINES))
    // Built once, so that Node runs it too: its pipes and its event loop are not Bun's.
    const output = await Bun.build({ entrypoints: [FLOODED], outdir: folder, target: "node" })
    if (!output.success) throw new AggregateError(output.logs, "The harness did not build.")
    built = output.outputs[0]!.path
  })
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true })
  })

  const flooded = async (runtime: "bun" | "node") => {
    const executable = runtime === "bun" ? process.execPath : Bun.which("node")
    if (executable === null) throw new Error("node is not on PATH, which the test needs.")
    const child = Bun.spawn([executable, built], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
      killSignal: "SIGKILL",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    return JSON.parse(stdout) as { timedOut: boolean; printed: boolean; timerFires: number }
  }

  for (const runtime of ["bun", "node"] as const) {
    it.concurrent(`lets timers fire and ends a process that never stops printing, under ${runtime}`, async () => {
      const report = await flooded(runtime)
      expect(report).toMatchObject({ timedOut: true, printed: true })
      expect(report.timerFires).toBeGreaterThan(5)
    }, 30_000)
  }

  it("reads no more of a log channel once its script is stopped", async () => {
    let read = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ProcessSpawner
        const proc = yield* spawner.spawn("/bin/sh", ["-c", "echo ready; exec sleep 60"], {
          logChannels: [{ path: channel, formatLine: (line) => (read++, line) }],
        })
        yield* Stream.runHead(proc.output)
        yield* proc.kill
        yield* proc.exitCode
      }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
    )
    expect(read).toBeGreaterThan(0)
    // Its reader paused the log here: what it had not read by then is left unread.
    expect(read).toBeLessThan(LOGGED_LINES / 2)
  })
})
