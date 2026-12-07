import { describe, it, expect } from "bun:test"
import { Cause, Effect, Fiber, Result, Stream } from "effect"
import { OutputTooLarge } from "../errors/index.ts"
import {
  COLLECTED_OUTPUT_BOUNDS,
  ERROR_TEXT_BOUNDS,
  MAX_WHOLE_LINE_CHARS,
  characterCount,
  collectOutput,
  drainOutput,
  drainQuoted,
  linesCut,
  quoteLines,
  scopedSpawner,
  wholeLines,
} from "./ProcessSpawner.ts"
import type { OutputBounds, OutputLine, SpawnedProcess, TextBounds } from "./ProcessSpawner.ts"
import { cutText } from "../cut-text.ts"

/** A fake child whose output/exit are supplied by the test; counts kills. */
const fakeProcess = (output: Stream.Stream<OutputLine>, exitCode: Effect.Effect<number>) => {
  let kills = 0
  const proc: SpawnedProcess = {
    output,
    exitCode,
    overMemoryLimit: Effect.succeed(false),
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

  /** A stdout line of `length` characters, in pieces of 1,024 but the last. */
  const piecesOf = (length: number): OutputLine[] =>
    Array.from({ length: Math.ceil(length / 1_024) }, (_, i) => {
      const line = "x".repeat(Math.min(1_024, length - i * 1_024))
      return (i + 1) * 1_024 < length
        ? { line, source: "stdout" as const, continues: true as const }
        : { line, source: "stdout" as const }
    })
  /** The lines `wholeLines` gives of `pieces`, or its failure. */
  const joined = (pieces: OutputLine[]) =>
    Effect.runPromise(Effect.result(Stream.runCollect(wholeLines(Stream.fromIterable(pieces)))))

  it(`joins a line of ${MAX_WHOLE_LINE_CHARS} characters from its pieces, and fails one of more`, async () => {
    const whole = await joined(piecesOf(MAX_WHOLE_LINE_CHARS))
    expect(Result.map(whole, (lines) => [...lines].map(({ line }) => line.length))).toEqual(
      Result.succeed([MAX_WHOLE_LINE_CHARS]),
    )
    expect(await joined(piecesOf(MAX_WHOLE_LINE_CHARS + 1))).toEqual(
      Result.fail(
        new OutputTooLarge({ message: "it printed a line of more than 65,536 characters" }),
      ),
    )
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

describe("drainQuoted", () => {
  const { headLines, tailLines, lineChars } = ERROR_TEXT_BOUNDS
  const drain = (pieces: ReadonlyArray<OutputLine>) =>
    Effect.runPromise(drainQuoted(Stream.fromIterable(pieces)))
  const lines = (source: "stdout" | "stderr", count: number) =>
    Array.from({ length: count }, (_, i): OutputLine => ({ line: `${source}${i}`, source }))

  it("keeps of stdout, as of stderr, its first lines and its last, and says how many it left out", async () => {
    const drained = await drain([...lines("stdout", 400_000), ...lines("stderr", 3)])
    expect(drained.stdout).toHaveLength(headLines + 1 + tailLines)
    expect(drained.stdout[0]).toBe("stdout0")
    expect(drained.stdout[headLines]).toBe(`[${400_000 - headLines - tailLines} lines left out]`)
    expect(drained.stdout.at(-1)).toBe("stdout399999")
    expect(drained.stderr).toEqual(["stderr0", "stderr1", "stderr2"])
  })

  it("holds no more of a stdout line than it keeps, however many pieces it comes in", async () => {
    const whole = "a".repeat(lineChars)
    const drained = await drain([
      { line: whole, source: "stdout", continues: true },
      { line: whole, source: "stdout", continues: true },
      { line: "b", source: "stdout" },
      { line: "kept", source: "stdout" },
      { line: "from a log file", source: "file" },
    ])
    expect(drained.stdout).toEqual([`${whole} [${lineChars + 1} more characters]`, "kept"])
  })

  it("keeps a line left open when output ends mid-line", async () => {
    const drained = await drain([{ line: "out", source: "stdout", continues: true }])
    expect(drained).toEqual({ stdout: ["out"], stderr: [] })
  })
})

describe("characterCount", () => {
  it("counts each code point once: a character past U+FFFF is one, though it takes two UTF-16 units", () => {
    expect(characterCount("")).toBe(0)
    expect(characterCount("abc")).toBe(3)
    expect(characterCount("\u00e9\u4e2d")).toBe(2)
    expect(characterCount("a\u{1f600}b\u{1f600}\u{1f600}")).toBe(5)
  })

  it("counts a surrogate that is half of no pair as one, as it comes", () => {
    expect(characterCount("\ud83d")).toBe(1)
    expect(characterCount("\ude00")).toBe(1)
    expect(characterCount("\ude00\ud83d")).toBe(2)
    expect(characterCount("a\ud83d")).toBe(2)
    expect(characterCount("\ud83d\ud83d\ude00")).toBe(2)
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
const collectSpawned = (proc: SpawnedProcess, timeoutMs: number, bounds?: OutputBounds) =>
  scopedSpawner(() => Effect.succeed(proc))
    .spawn("cli", [])
    .pipe(
      Effect.flatMap((spawned) => collectOutput(spawned, timeoutMs, bounds)),
      Effect.scoped,
    )

describe("collectOutput, of a process from scopedSpawner", () => {
  it("returns stdout's lines and stderr's, each in order, plus the exit code", async () => {
    const lines: OutputLine[] = [
      { line: "one", source: "stdout" },
      { line: "warn", source: "stderr" },
      { line: "two", source: "stdout" },
    ]
    const { proc, kills } = fakeProcess(Stream.fromIterable(lines), Effect.succeed(3))
    const result = await Effect.runPromise(collectSpawned(proc, 1_000))
    expect(result).toEqual({ exitCode: 3, stdout: ["one", "two"], stderr: ["warn"] })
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

describe("collectOutput's bounds", () => {
  const { chars, lines } = COLLECTED_OUTPUT_BOUNDS
  /** `count` whole stdout lines of `length` characters each. */
  const linesOf = (count: number, length: number): OutputLine[] =>
    Array.from({ length: count }, () => ({ line: "x".repeat(length), source: "stdout" }))
  /** What collectOutput gives of a process that prints `output` and exits 0, within `bounds` when given, and its kills. */
  const collected = async (output: OutputLine[], bounds?: OutputBounds) => {
    const { proc, kills } = fakeProcess(Stream.fromIterable(output), Effect.succeed(0))
    const result = await Effect.runPromise(Effect.result(collectSpawned(proc, 1_000, bounds)))
    return { result, kills: kills() }
  }

  it(`holds ${chars} characters of stdout, a line's break counted as one, and fails at one more, stopping the process`, async () => {
    // Lines of 1,023 characters, 1,024 with their breaks.
    const fits = linesOf(chars / 1_024, 1_023)
    const held = await collected(fits)
    expect(Result.map(held.result, (out) => out.stdout.length)).toEqual(
      Result.succeed(chars / 1_024),
    )
    // A line of no characters is its break: one more.
    expect(await collected([...fits, { line: "", source: "stdout" }])).toEqual({
      result: Result.fail(
        new OutputTooLarge({ message: "it printed more than 4,194,304 characters" }),
      ),
      kills: 1,
    })
  })

  it(`holds ${lines} lines of stdout, and fails at one more`, async () => {
    const held = await collected(linesOf(lines, 0))
    expect(Result.map(held.result, (out) => out.stdout.length)).toEqual(Result.succeed(lines))
    expect((await collected(linesOf(lines + 1, 0))).result).toEqual(
      Result.fail(new OutputTooLarge({ message: "it printed more than 100,000 lines" })),
    )
  })

  it.each([
    ["a character of one byte", "x"],
    ["a character of two bytes", "\u00e9"],
    ["a character past U+FFFF, which JavaScript holds as two UTF-16 units", "\u{1f600}"],
  ])("counts %s as one character", async (_what, character) => {
    const bounds = { chars: 10, lines: 2 }
    const printed = (count: number): OutputLine[] => [
      { line: character.repeat(count), source: "stdout" },
    ]
    // Nine characters and the line's break make 10.
    expect(Result.isSuccess((await collected(printed(9), bounds)).result)).toBe(true)
    expect((await collected(printed(10), bounds)).result).toEqual(
      Result.fail(new OutputTooLarge({ message: "it printed more than 10 characters" })),
    )
  })

  it("counts a line that comes in pieces as it comes, and takes the bounds its caller gives", async () => {
    const bounds = { chars: 10, lines: 2 }
    const pieces: OutputLine[] = [
      { line: "abcd", source: "stdout" },
      { line: "ef", source: "stdout", continues: true },
      { line: "gh", source: "stdout" },
    ]
    expect((await collected(pieces, bounds)).result).toEqual(
      Result.succeed({ exitCode: 0, stdout: ["abcd", "efgh"], stderr: [] }),
    )
    expect(
      (await collected([...pieces.slice(0, 2), { line: "ghi", source: "stdout" }], bounds)).result,
    ).toEqual(Result.fail(new OutputTooLarge({ message: "it printed more than 10 characters" })))
    expect((await collected(linesOf(3, 0), bounds)).result).toEqual(
      Result.fail(new OutputTooLarge({ message: "it printed more than 2 lines" })),
    )
  })

  it("counts no stderr toward them, and keeps it as a failure quotes it", async () => {
    const { headLines, tailLines } = ERROR_TEXT_BOUNDS
    // Past both bounds: more lines than they hold, of more characters in all.
    const flood = Array.from({ length: lines + 1 }, (_, i) => `remote: ${i} `.padEnd(60, "x"))
    const { result } = await collected([
      ...flood.map((line): OutputLine => ({ line, source: "stderr" })),
      { line: "ok", source: "stdout" },
    ])
    expect(result).toEqual(
      Result.succeed({
        exitCode: 0,
        stdout: ["ok"],
        stderr: [
          ...flood.slice(0, headLines),
          `[${flood.length - headLines - tailLines} lines left out]`,
          ...flood.slice(-tailLines),
        ],
      }),
    )
  })
})

// A pipe's pieces of a line end where the reader's buffer did, so a piece may end between the two halves of a
// character past U+FFFF: a line read in pieces must come out as the line read whole is cut.
describe("a line read in pieces that may part a character", () => {
  const LINES = [
    "é\u{1f600}xyz",
    "\u{1f600}\u{1f600}",
    "ab\u{1f600}",
    "x\u{1f468}\u200d\u{1f469}y",
    // Half a character the line already holds, which is its own.
    "a\ud83d",
    "\ude00b",
  ]
  /** Each way to read `line` in pieces: each gap between two of its units cut, or not. */
  const readings = (line: string): ReadonlyArray<ReadonlyArray<string>> =>
    Array.from({ length: 2 ** (line.length - 1) }, (_, mask) => {
      const pieces: string[] = []
      let from = 0
      for (let at = 1; at < line.length; at++)
        if ((mask >> (at - 1)) & 1) {
          pieces.push(line.slice(from, at))
          from = at
        }
      return [...pieces, line.slice(from)]
    })
  const pieced = (
    pieces: ReadonlyArray<string>,
    source: OutputLine["source"],
  ): ReadonlyArray<OutputLine> =>
    pieces.map((line, at) => ({
      line,
      source,
      ...(at < pieces.length - 1 ? { continues: true } : {}),
    }))

  it("is cut by linesCut as the line read whole is: its start by cutText, and the units after it counted", () => {
    const wrong: unknown[] = []
    for (const line of LINES)
      for (const pieces of readings(line))
        for (let max = 1; max <= line.length + 1; max++) {
          const kept = cutText(line, max)
          const cut = Effect.runSync(
            Stream.runCollect(linesCut(Stream.fromIterable(pieced(pieces, "stdout")), max)),
          )
          const want = [{ line: kept, source: "stdout", cut: line.length - kept.length }]
          if (JSON.stringify([...cut]) !== JSON.stringify(want))
            wrong.push({ line, pieces, max, got: [...cut], want })
        }
    expect(wrong.slice(0, 3)).toEqual([])
    expect(wrong).toHaveLength(0)
  })

  it("is quoted by drainOutput as quoteLines quotes the line read whole", () => {
    const wrong: unknown[] = []
    for (const line of LINES)
      for (const pieces of readings(line))
        for (let max = 1; max <= line.length + 1; max++) {
          const bounds: TextBounds = { headLines: 5, tailLines: 5, lineChars: max }
          const got = Effect.runSync(
            drainOutput(Stream.fromIterable(pieced(pieces, "stderr")), bounds),
          ).stderr
          const want = quoteLines([line], bounds)
          if (JSON.stringify(got) !== JSON.stringify(want))
            wrong.push({ line, pieces, max, got, want })
        }
    expect(wrong.slice(0, 3)).toEqual([])
    expect(wrong).toHaveLength(0)
  })
})
