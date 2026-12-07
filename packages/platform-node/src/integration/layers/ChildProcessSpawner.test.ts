/**
 * The spawner against real processes: how a signal reads as an exit code,
 * that a reader slower than its child gets every line, how much it holds
 * for a reader, and that a stopped script's grace can be waited for and
 * ends in time.
 */
import { heapStats } from "bun:jsc"
import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Fiber, Option, Stream } from "effect"
import { collectOutput, ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import {
  ChildProcessSpawnerLive,
  PENDING_LIMIT,
  RECORD_COST,
  STOP_GRACE_MS,
  stopsEnded,
} from "../../layers/ChildProcessSpawner.ts"
import { MAX_LINE_LENGTH } from "../../layers/lineSplitter.ts"
import { STOP_WAIT_MS, stopsWithin } from "../../test-utils/stuckCommand.ts"

/** Runs `script` under /bin/sh, reading its output with `each`, and gives its exit code. */
function run(script: string, each: (line: string) => Effect.Effect<void> = () => Effect.void) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      const proc = yield* spawner.spawn("/bin/sh", ["-c", script])
      yield* Stream.runForEach(proc.output, (line) => each(line.line))
      return yield* proc.exitCode
    }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
  )
}

/** Runs `script` under /bin/sh in a scope of its own, and gives the number it prints first. */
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

  it("leaves running a background job that a process which has ended started", async () => {
    // A port-forward or dev server a script starts and leaves: its scope
    // closing after the script ends must not stop it.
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
          // A second caller's kill, while the first's is under way.
          yield* proc.kill
          const killed = existsSync(done)
          yield* Fiber.join(first)
          yield* stopsEnded
          return { killed, after: existsSync(done) }
        }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
      )
      expect(waited).toEqual({ killed: true, after: true })
      // Nothing is stopping now, so it waits for nothing.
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
    // 40,000 lines of 1,000 characters, 4,000 of each digit, written at once
    // by `yes`, read with a pause every 500 lines: the reader falls five
    // times further behind than the spawner holds before it pauses the child.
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

  it("gives a line longer than the limit whole to collectOutput, so JSON on one line parses", async () => {
    // As system-ca.ts reads the CA store: one JSON line, longer than the limit.
    // The child builds it: Linux caps one argument at 128K characters.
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

  /** Waits until `file` exists, or `ms` pass, and gives whether it does. */
  const appears = async (file: string, ms: number) => {
    const until = Date.now() + ms
    while (!existsSync(file) && Date.now() < until)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      })
    return existsSync(file)
  }

  /**
   * Runs `script` under /bin/sh in a fresh folder, given as `$1`: the
   * reader holds its first line, still reading, while `look` looks at the
   * folder, then stops reading. Gives what `look` saw, the exit code, and
   * whether the script got to its end, `$1/end`, with nobody reading.
   */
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

  it(`makes a child wait once its reader has ${PENDING_LIMIT} characters of lines yet to take, each line counting ${RECORD_COST} more, and not before`, async () => {
    // Lines of 1,000 characters, so 1,064 each: the pipes pause past 7,884
    // of them. The OS's pipe and Bun's read hold up to about 1 MB more.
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

  it(`holds no more than ${PENDING_LIMIT / RECORD_COST} empty lines its reader has yet to take, so a child that prints 4 million waits for it`, async () => {
    // Past 131,072 empty lines the pipes pause, and the OS's pipe and
    // Bun's read hold up to about a million more: 4 MB.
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
          // 4 million empty lines on stdout and 4 million in its log file, after its first line.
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

  // A child that ignores SIGTERM and floods its pipes: its reader has
  // stopped at a bound, or there is none and the flood starts as it is
  // stopped. What it prints in its grace is dropped, so it costs nothing
  // to hold and no time that would keep the SIGKILL from coming on time.
  it.each([
    ["it is read to a bound", "exec yes ''", true],
    [
      "it is never read",
      'trap \'trap "" TERM; exec yes ""\' TERM; while :; do sleep 0.1; done',
      false,
    ],
  ] as const)(
    "SIGKILLs a child that floods its pipes, ignoring SIGTERM, once its grace is over, and its scope closes then, when %s",
    async (_case, flood, read) => {
      const folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-spawn-flood-"))
      const pidFile = path.join(folder, "pid")
      try {
        const started = Date.now()
        const failure = await Effect.runPromise(
          Effect.gen(function* () {
            const spawner = yield* ProcessSpawner
            const proc = yield* spawner.spawn("/bin/bash", [
              "-c",
              `echo $$ > '${pidFile}'; trap '' TERM; ${flood}`,
            ])
            if (read)
              return yield* Effect.flip(collectOutput(proc, 30_000, { chars: 1e9, lines: 10_000 }))
            yield* Effect.promise(() => appears(pidFile, 10_000))
            return undefined
          }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
        )
        const took = Date.now() - started
        expect(failure?._tag).toBe(read ? "OutputTooLarge" : undefined)
        expect(took).toBeGreaterThanOrEqual(STOP_GRACE_MS)
        expect(took).toBeLessThan(STOP_GRACE_MS + 2_500)
        expect(await stopsWithin([Number(readFileSync(pidFile, "utf8"))], STOP_WAIT_MS)).toBe(true)
      } finally {
        rmSync(folder, { recursive: true, force: true })
      }
    },
    30_000,
  )

  // #594: once the child ended, what was left of a log file was read in one go.
  // Nothing held exitCode to every line being in output.
  it("reads a log file the child filled before it ended no further ahead of its reader than the pause allows, and gives the exit code once it is all in output", async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-spawn-log-"))
    const log = path.join(folder, "log")
    const done = path.join(folder, "done")
    // 20,000 numbered lines of 1,000 characters, 20 MB, written to the log
    // after one line on stdout, then the child ends.
    const script = [
      "echo start",
      `awk 'BEGIN { for (i = 1; i <= 20000; i++) printf "%01000d\\n", i }' >> "${log}"`,
      `touch "${done}"`,
    ].join("; ")
    let read = 0
    let taken = 0
    let ahead = 0
    /** How many lines were in output when exitCode resolved. */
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
          // Waiting while the reader holds `start`, when the pause has stopped the reading.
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
              // It holds `start` until the log is written and the spawner
              // has had time to read it, then reads with a pause every 500.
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
      // 8M characters, where the pipes pause, are 8,389 of these lines; a
      // read stops at most one 64 KiB chunk, 66 lines, past them.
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
})

const MIB = 1024 * 1024

/**
 * A program that holds 32 MiB more every 25 ms until it holds `ceiling` MiB,
 * as a Go render that builds a large text does, and prints the MiB it holds
 * after each step.
 */
const GROWS = (ceiling: number) => `
const held = []
const timer = setInterval(() => {
  held.push(Buffer.alloc(32 * 1024 * 1024, 1))
  console.log(Math.round(process.memoryUsage.rss() / 1048576))
  if (held.length * 32 >= ${ceiling}) clearInterval(timer)
}, 25)
`

/** Runs `GROWS(ceiling)` with `maxMemoryBytes`, and gives how it ended and the most it held when it printed. */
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
