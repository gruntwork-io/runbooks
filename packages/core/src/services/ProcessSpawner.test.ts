import { describe, it, expect } from "bun:test"
import { Cause, Effect, Fiber, Stream } from "effect"
import {
  ERROR_TEXT_BOUNDS,
  collectOutput,
  drainOutput,
  linesCut,
  quoteLines,
  scopedSpawner,
  wholeLines,
} from "./ProcessSpawner.ts"
import type { OutputLine, SpawnedProcess } from "./ProcessSpawner.ts"

/** A fake child whose output/exit are supplied by the test; counts kills. */
const fakeProcess = (output: Stream.Stream<OutputLine>, exitCode: Effect.Effect<number>) => {
  let kills = 0
  const proc: SpawnedProcess = {
    output,
    exitCode,
    kill: Effect.sync(() => {
      kills++
    }),
  }
  return { proc, kills: () => kills }
}

describe("wholeLines", () => {
  it("joins each line's pieces, per source, without a line break between them", async () => {
    const pieces: OutputLine[] = [
      { line: "ab", source: "stdout", continues: true },
      { line: "warn", source: "stderr", continues: true },
      { line: "cd", source: "stdout", continues: true },
      { line: "ing", source: "stderr" },
      { line: "ef", source: "stdout" },
      { line: "g", source: "stdout" },
    ]
    const lines = await Effect.runPromise(
      Stream.runCollect(wholeLines(Stream.fromIterable(pieces))),
    )
    expect([...lines]).toEqual([
      { line: "warning", source: "stderr" },
      { line: "abcdef", source: "stdout" },
      { line: "g", source: "stdout" },
    ])
  })
})

describe("linesCut", () => {
  it("joins each line's pieces per source, keeps no more of one than it may, and counts the rest", async () => {
    const pieces: OutputLine[] = [
      { line: "abc", source: "stdout", continues: true },
      { line: "short", source: "stderr" },
      { line: "defgh", source: "stdout", continues: true },
      { line: "ij", source: "stdout" },
      { line: "whole", source: "stdout" },
      { line: "toolong", source: "stderr" },
      { line: "half", source: "stdout", continues: true },
    ]
    const lines = await Effect.runPromise(
      Stream.runCollect(linesCut(Stream.fromIterable(pieces), 5)),
    )
    expect([...lines]).toEqual([
      { line: "short", source: "stderr", cut: 0 },
      { line: "abcde", source: "stdout", cut: 5 },
      { line: "whole", source: "stdout", cut: 0 },
      { line: "toolo", source: "stderr", cut: 2 },
      // Output that ended mid-line.
      { line: "half", source: "stdout", cut: 0 },
    ])
  })

  it("never keeps half a character: one past U+FFFF across the cut goes whole, and all after it", async () => {
    const pieces: OutputLine[] = [
      { line: "abcd", source: "stdout", continues: true },
      { line: "\u{1f600}ef", source: "stdout", continues: true },
      { line: "gh", source: "stdout" },
      { line: "abcd\u{1f600}", source: "stderr" },
    ]
    const lines = await Effect.runPromise(
      Stream.runCollect(linesCut(Stream.fromIterable(pieces), 5)),
    )
    expect([...lines]).toEqual([
      { line: "abcd", source: "stdout", cut: 6 },
      { line: "abcd", source: "stderr", cut: 2 },
    ])
  })
})

describe("drainOutput", () => {
  const { headLines, tailLines, lineChars } = ERROR_TEXT_BOUNDS
  const drain = (pieces: ReadonlyArray<OutputLine>) =>
    Effect.runPromise(drainOutput(Stream.fromIterable(pieces)))
  const errLines = (count: number) =>
    Array.from({ length: count }, (_, i): OutputLine => ({ line: `e${i}`, source: "stderr" }))

  it("keeps every stdout line whole, however long, joining its pieces", async () => {
    const long = "x".repeat(lineChars * 3)
    const drained = await drain([
      { line: long, source: "stdout", continues: true },
      { line: "y", source: "stdout" },
      { line: "z", source: "stdout" },
      { line: "from a log file", source: "file" },
    ])
    expect(drained.stdout).toEqual([`${long}y`, "z"])
    expect(drained.stderr).toEqual([])
  })

  it(`keeps all of a stderr of ${headLines + tailLines} lines, its first ${headLines} and last ${tailLines}`, async () => {
    const drained = await drain(errLines(headLines + tailLines))
    expect(drained.stderr).toEqual(errLines(headLines + tailLines).map(({ line }) => line))
  })

  it("leaves out the lines between the first and the last, and says how many", async () => {
    const one = await drain(errLines(headLines + tailLines + 1))
    expect(one.stderr).toHaveLength(headLines + tailLines + 1)
    expect(one.stderr[headLines]).toBe("[1 line left out]")
    expect(one.stderr.at(-1)).toBe(`e${headLines + tailLines}`)
    const many = await drain(errLines(400_000))
    expect(many.stderr[0]).toBe("e0")
    expect(many.stderr[headLines]).toBe(`[${400_000 - headLines - tailLines} lines left out]`)
    expect(many.stderr.at(-1)).toBe("e399999")
  })

  it(`keeps a stderr line of ${lineChars} characters whole, and cuts a longer one, across its pieces`, async () => {
    const whole = "a".repeat(lineChars)
    const drained = await drain([
      { line: whole, source: "stderr" },
      { line: whole, source: "stderr", continues: true },
      { line: "b", source: "stderr" },
      { line: "c".repeat(lineChars + 5_000_000), source: "stderr" },
    ])
    expect(drained.stderr).toEqual([
      whole,
      `${whole} [1 more character]`,
      `${"c".repeat(lineChars)} [5000000 more characters]`,
    ])
  })

  it("holds no more of a stderr line than it keeps, however many pieces it comes in", async () => {
    // 2,200,000 pieces of 1,000 characters: more than a string holds under
    // Bun (2^31 - 1), so a drain that held the line, or a part of each
    // piece, would fail.
    const PIECES = 2_200_000
    const piece = "c".repeat(1_000)
    function* line(): Generator<OutputLine> {
      for (let i = 0; i < PIECES; i++) yield { line: piece, source: "stderr", continues: true }
      yield { line: "", source: "stderr" }
    }
    const drained = await Effect.runPromise(drainOutput(Stream.fromIterable(line())))
    expect(drained.stderr).toEqual([
      `${"c".repeat(lineChars)} [${PIECES * 1_000 - lineChars} more characters]`,
    ])
  })

  it("keeps a line left open when output ends mid-line", async () => {
    const drained = await drain([
      { line: "out", source: "stdout", continues: true },
      { line: "err", source: "stderr", continues: true },
    ])
    expect(drained).toEqual({ stdout: ["out"], stderr: ["err"] })
  })
})

describe("quoteLines", () => {
  const { headLines, tailLines, lineChars } = ERROR_TEXT_BOUNDS

  it("never cuts a line inside a character past U+FFFF, read whole or in pieces", async () => {
    const line = `${"x".repeat(lineChars - 1)}\u{1f600}y`
    const quoted = `${"x".repeat(lineChars - 1)} [3 more characters]`
    expect(quoteLines([line])).toEqual([quoted])
    const drained = await Effect.runPromise(
      drainOutput(
        Stream.fromIterable<OutputLine>([
          { line: line.slice(0, lineChars - 1), source: "stderr", continues: true },
          { line: line.slice(lineChars - 1), source: "stderr" },
        ]),
      ),
    )
    expect(drained.stderr).toEqual([quoted])
  })

  it("keeps lines already read as drainOutput keeps stderr", () => {
    const lines = Array.from({ length: headLines + tailLines + 2 }, (_, i) => `l${i}`)
    lines[0] = "x".repeat(lineChars + 1)
    expect(quoteLines(lines)).toEqual([
      `${"x".repeat(lineChars)} [1 more character]`,
      ...lines.slice(1, headLines),
      "[2 lines left out]",
      ...lines.slice(-tailLines),
    ])
    expect(quoteLines(lines.slice(0, 2))).toEqual([
      `${"x".repeat(lineChars)} [1 more character]`,
      "l1",
    ])
  })
})

/** `proc` spawned through `scopedSpawner` and read with `collectOutput`, in a scope of its own. */
const collectSpawned = (proc: SpawnedProcess, timeoutMs: number) =>
  scopedSpawner(() => Effect.succeed(proc))
    .spawn("cli", [])
    .pipe(
      Effect.flatMap((spawned) => collectOutput(spawned, timeoutMs)),
      Effect.scoped,
    )

describe("collectOutput, of a process from scopedSpawner", () => {
  it("returns every line in arrival order with its source, plus the exit code", async () => {
    const lines: OutputLine[] = [
      { line: "one", source: "stdout" },
      { line: "warn", source: "stderr" },
      { line: "two", source: "stdout" },
    ]
    const { proc, kills } = fakeProcess(Stream.fromIterable(lines), Effect.succeed(3))
    const result = await Effect.runPromise(collectSpawned(proc, 1_000))
    expect(result).toEqual({ exitCode: 3, lines })
    // Killed as its scope closes, even on success. The real spawner's kill
    // does nothing to a process that has ended.
    expect(kills()).toBe(1)
  })

  it("times out and kills a process whose output never ends", async () => {
    const { proc, kills } = fakeProcess(Stream.never, Effect.succeed(0))
    const result = await Effect.runPromise(Effect.result(collectSpawned(proc, 20)))
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") expect(Cause.isTimeoutError(result.failure)).toBe(true)
    expect(kills()).toBe(1)
  })

  it("times out and kills a process that never exits after closing its output", async () => {
    const { proc, kills } = fakeProcess(
      Stream.fromIterable<OutputLine>([{ line: "done", source: "stdout" }]),
      Effect.never,
    )
    const result = await Effect.runPromise(Effect.result(collectSpawned(proc, 20)))
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") expect(Cause.isTimeoutError(result.failure)).toBe(true)
    expect(kills()).toBe(1)
  })

  it("kills the process when the reader is interrupted", async () => {
    const { proc, kills } = fakeProcess(Stream.never, Effect.never)
    const fiber = Effect.runFork(collectSpawned(proc, 60_000))
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(kills()).toBe(1)
  })
})
