import { Context, Effect, Stream } from "effect"
import type { Cause, Scope } from "effect"
import { cutText } from "../cut-text.ts"
import { OutputTooLarge, type SpawnError } from "../errors/index.ts"

export interface SpawnOptions {
  readonly cwd?: string | undefined
  readonly env?: Record<string, string | undefined>
  readonly stdin?: string | undefined
  readonly windowsVerbatimArguments?: boolean | undefined
  /**
   * When set, combined stdout/stderr lines are appended to this file (in arrival
   * order) as the process runs, producing a durable, tailable log on disk. The
   * file is written in parallel with the `output` stream; both reflect the same
   * data, so it ends where `output` stops being read (SpawnedProcess.output).
   * The caller owns the file's lifecycle (creation and cleanup).
   */
  readonly logFilePath?: string
  /**
   * Files the child appends log lines to as it runs (a script's log files).
   * The spawner follows each one and adds its lines to `output` and
   * `logFilePath` as they are written, with source "file". Each file's lines
   * keep their order. Across files, and relative to stdout and stderr, the
   * order is best effort: lines that reach several files between two reads
   * come out grouped by file, in the order the files are given. Before
   * `output` ends, each file is read to the end, including a last line with
   * no newline. The caller owns the files' lifecycle (creation and cleanup).
   */
  readonly logChannels?: ReadonlyArray<SpawnLogChannel>
  /**
   * The most resident memory, in bytes, the process may hold, not counting
   * the processes it starts. The spawner reads it as the process runs, not
   * on every allocation: a process that passes the limit is stopped at the
   * next reading, with SIGKILL, so it may hold what it allocated since the
   * reading before as well. Where a reading fails, and on Windows, where
   * none is made, the process is not stopped. The stop shows as
   * `SpawnedProcess.overMemoryLimit`.
   */
  readonly maxMemoryBytes?: number
}

export interface SpawnLogChannel {
  readonly path: string
  /** Maps each line read from the file to the line to emit, e.g. to tag its level. */
  readonly formatLine?: ((line: string) => string) | undefined
}

export interface OutputLine {
  readonly line: string
  /** "file" lines come from one of SpawnOptions.logChannels. */
  readonly source: "stdout" | "stderr" | "file"
  /**
   * The line goes on in the next piece from the same source. A stdout or
   * stderr line longer than the spawner holds whole comes in pieces, each but
   * the last marked so. `wholeLines` and `collectOutput` join them, within
   * their bounds; a reader that shows lines may show each piece as one.
   */
  readonly continues?: true
}

export interface SpawnedProcess {
  /**
   * What the process says, as it says it, read once. Once its reader stops,
   * or `kill` starts, what the process says after is dropped unread, and
   * it is never left waiting on a full pipe.
   */
  readonly output: Stream.Stream<OutputLine>
  readonly exitCode: Effect.Effect<number>
  /**
   * Whether the process was stopped for passing `SpawnOptions.maxMemoryBytes`.
   * Read it once `exitCode` has settled: its answer is final then.
   */
  readonly overMemoryLimit: Effect.Effect<boolean>
  /**
   * Stops the process and every process it started, unless it has ended:
   * asks them to end, then kills what is left once a grace is over. Ends
   * when none is left or the grace is over, so what a caller releases next
   * (a folder the process writes to) outlasts them.
   */
  readonly kill: Effect.Effect<void>
}

export interface ProcessSpawnerShape {
  /**
   * Starts a process. It is killed (`kill`) when the scope it was spawned in
   * closes, so a caller that is interrupted, times out or fails while it
   * runs leaves none of its processes running. `kill` does nothing once the
   * process has ended, so a background job it started survives.
   */
  readonly spawn: (
    command: string,
    args: string[],
    options?: SpawnOptions,
  ) => Effect.Effect<SpawnedProcess, SpawnError, Scope.Scope>
}

export class ProcessSpawner extends Context.Service<ProcessSpawner, ProcessSpawnerShape>()(
  "ProcessSpawner",
) {}

/** Starts a process and hands it over, with nothing to kill it: what a spawner is made from. */
export type StartProcess = (
  command: string,
  args: string[],
  options?: SpawnOptions,
) => Effect.Effect<SpawnedProcess, SpawnError>

/**
 * The spawner over `start`, which kills each process it starts when the
 * scope it was spawned in closes. Starting a process and adding its kill to
 * the scope are one step an interrupt can't split, so an interrupt that
 * lands while the process starts still kills it.
 */
export const scopedSpawner = (start: StartProcess): ProcessSpawnerShape => ({
  spawn: (command, args, options) =>
    Effect.acquireRelease(start(command, args, options), (proc) => proc.kill),
})

/**
 * The longest line, in characters, `wholeLines` joins from its pieces:
 * 65,536. Its readers take each line for a path git lists, at most
 * PATH_MAX (4,096 bytes on Linux, 1,024 on macOS) and at most four times
 * that where git quotes a byte (`\\303`). It is also the longest line
 * ChildProcessSpawner gives in one piece (MAX_LINE_LENGTH), so a line it
 * had to split is no such path.
 */
export const MAX_WHOLE_LINE_CHARS = 64 * 1024

/** `count` as a failure says it: 4,194,304. */
const counted = (count: number) => count.toLocaleString("en-US")

/**
 * `output` with each line that came in pieces joined, for a reader that
 * parses what the process wrote. A whole line comes when its last piece
 * does, so it may follow lines from the other source that came between its
 * pieces. A line longer than MAX_WHOLE_LINE_CHARS fails it with
 * OutputTooLarge, once its pieces pass that and before they are joined.
 */
export const wholeLines = <E, R>(
  output: Stream.Stream<OutputLine, E, R>,
): Stream.Stream<OutputLine, E | OutputTooLarge, R> =>
  output.pipe(
    Stream.mapAccumEffect(
      (): ReadonlyMap<OutputLine["source"], string> => new Map(),
      (started, piece) => {
        const before = started.get(piece.source) ?? ""
        if (before.length + piece.line.length > MAX_WHOLE_LINE_CHARS)
          return Effect.fail(
            new OutputTooLarge({
              message: `it printed a line of more than ${counted(MAX_WHOLE_LINE_CHARS)} characters`,
            }),
          )
        const next = new Map(started)
        if (piece.continues) {
          next.set(piece.source, before + piece.line)
          return Effect.succeed([next, []] as const)
        }
        next.delete(piece.source)
        return Effect.succeed([
          next,
          [{ line: before + piece.line, source: piece.source }],
        ] as const)
      },
      {
        // A process that ends mid-line: its last piece is not marked, so
        // nothing is left here unless output was cut short.
        onHalt: (started) => [...started].map(([source, line]) => ({ line, source })),
      },
    ),
  )

/** A line as `linesCut` gives it: its start, and how many characters after that it left out. */
export interface CutLine {
  readonly line: string
  readonly source: OutputLine["source"]
  /** 0 for a line `linesCut` kept whole. */
  readonly cut: number
}

/**
 * `output` with each line that came in pieces joined, as `wholeLines` joins
 * them, but no more than `maxLength` characters of a line kept: the rest is
 * counted, not held. For a reader that shows lines, so a line of any length
 * costs it no more than `maxLength`. The line is cut as `cutText` cuts it
 * whole, whatever the pieces: one unit more than it keeps is held until the
 * line ends, which says whether the cut parts a pair, as a piece may end
 * between its two halves.
 */
export const linesCut = <E, R>(
  output: Stream.Stream<OutputLine, E, R>,
  maxLength: number,
): Stream.Stream<CutLine, E, R> => {
  /** A line held, with its one extra unit, as its readers get it. */
  const finished = (held: CutLine): CutLine => {
    const kept = cutText(held.line, maxLength)
    return { ...held, line: kept, cut: held.cut + held.line.length - kept.length }
  }
  return output.pipe(
    Stream.mapAccum(
      (): ReadonlyMap<OutputLine["source"], CutLine> => new Map(),
      (started, piece) => {
        const before = started.get(piece.source) ?? { line: "", source: piece.source, cut: 0 }
        const held = piece.line.slice(0, Math.max(0, maxLength + 1 - before.line.length))
        const line: CutLine = {
          line: before.line + held,
          source: piece.source,
          cut: before.cut + piece.line.length - held.length,
        }
        const next = new Map(started)
        if (piece.continues) {
          next.set(piece.source, line)
          return [next, []] as const
        }
        next.delete(piece.source)
        return [next, [finished(line)]] as const
      },
      // As `wholeLines`: a line is left here only if output was cut short.
      { onHalt: (started) => [...started.values()].map(finished) },
    ),
  )
}

/**
 * The characters in `text` as a person counts them: Unicode code points, so
 * an emoji is one, where `text.length` counts it as two UTF-16 units. A
 * lone surrogate counts one. A bound that an error or a page states in
 * characters counts with this, so a line of emoji is held to the number the
 * reader was told.
 */
export const characterCount = (text: string): number => {
  let count = text.length
  for (let at = 0; at < text.length - 1; at += 1) {
    const unit = text.charCodeAt(at)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(at + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        count -= 1
        at += 1
      }
    }
  }
  return count
}

/**
 * How much of a process's stdout a reader holds (`stdoutWithin`): `chars`
 * characters (`characterCount`), each line counting one more for its
 * break, and `lines` lines.
 */
export interface OutputBounds {
  readonly chars: number
  readonly lines: number
}

/**
 * What `collectOutput` holds of a process's stdout unless its caller gives
 * other bounds: 4,194,304 characters (4 MiB) and 100,000 lines.
 *
 *  - 4 MiB: the longest stdout its callers collect is git's config list,
 *    which gitSpawnEnvIn reads before each git in a repository. It grows
 *    with the branches that track a remote: this checkout's lists 536
 *    entries, 520 of them for its 260 tracking branches, in 35,830
 *    characters; this is 117 times that. gh's and glab's answers and a
 *    version are under 2 KiB.
 *  - 100,000 lines: a line of no characters still costs its record, so
 *    lines have a bound of their own. That config list is a line an entry.
 */
export const COLLECTED_OUTPUT_BOUNDS: OutputBounds = { chars: 4 * 1024 ** 2, lines: 100_000 }

/**
 * `output`, failing with OutputTooLarge once its stdout passes `bounds`,
 * counted as its pieces come, so no more of it is held. stderr and log
 * lines pass uncounted: with `drainOutput`, for a caller that reads stdout
 * as data and only quotes stderr, a flood of stderr costs a bounded amount
 * and fails nothing.
 */
export const stdoutWithin = <E, R>(
  output: Stream.Stream<OutputLine, E, R>,
  bounds: OutputBounds,
): Stream.Stream<OutputLine, E | OutputTooLarge, R> =>
  output.pipe(
    Stream.mapAccumEffect(
      () => ({ chars: 0, lines: 0 }),
      (held, piece) => {
        if (piece.source !== "stdout") return Effect.succeed([held, [piece]] as const)
        const chars = held.chars + characterCount(piece.line) + (piece.continues ? 0 : 1)
        const lines = held.lines + (piece.continues ? 0 : 1)
        return chars > bounds.chars
          ? Effect.fail(
              new OutputTooLarge({
                message: `it printed more than ${counted(bounds.chars)} characters`,
              }),
            )
          : lines > bounds.lines
            ? Effect.fail(
                new OutputTooLarge({
                  message: `it printed more than ${counted(bounds.lines)} lines`,
                }),
              )
            : Effect.succeed([{ chars, lines }, [piece]] as const)
      },
    ),
  )

/** What `collectOutput` gives: what `drainOutput` keeps of a short-lived process, and its exit code. */
export interface CollectedOutput extends DrainedOutput {
  readonly exitCode: number
}

/**
 * Drains a spawned process's output, then awaits its exit code, each
 * bounded by `timeoutMs`: its stdout whole, within `bounds`, and its
 * stderr as a failure quotes it (`drainOutput`), which no amount of stderr
 * can make fail. stdout is counted as it comes, so stdout past `bounds`
 * fails it with OutputTooLarge before more is held, and a reader takes
 * none of it for an answer. A process that runs past `timeoutMs` or prints
 * past `bounds` is killed as its scope closes, as every spawned process
 * is. Callers keep their own spawn (argv, env) and error mapping.
 */
export const collectOutput = (
  proc: SpawnedProcess,
  timeoutMs: number,
  bounds: OutputBounds = COLLECTED_OUTPUT_BOUNDS,
): Effect.Effect<CollectedOutput, Cause.TimeoutError | OutputTooLarge> =>
  Effect.gen(function* () {
    const drained = yield* drainOutput(stdoutWithin(proc.output, bounds)).pipe(
      Effect.timeout(timeoutMs),
    )
    const exitCode = yield* proc.exitCode.pipe(Effect.timeout(timeoutMs))
    return { ...drained, exitCode }
  })

/**
 * How much of a process's error text Runbooks holds: its first `headLines`
 * lines and its last `tailLines`, each cut at `lineChars`.
 */
export interface TextBounds {
  readonly headLines: number
  readonly tailLines: number
  readonly lineChars: number
}

/**
 * The bounds of the stderr a failure quotes (in its message, the log and
 * the window): at most 80,000 characters, however much a process writes.
 * A remote's own text reaches it through git (`remote:` lines), so its
 * size is the remote's to choose.
 *
 *  - 40 first lines: what the process set out to do, and the first error.
 *    git prints a failure's cause in its first few lines.
 *  - 40 last lines: git and boilerplate end with the error that stopped
 *    them (`fatal: ...`), which the clone hints read.
 *  - 1,000 characters a line: a URL, a path and a message fit; git's
 *    progress, which redraws one line with carriage returns, does not.
 */
export const ERROR_TEXT_BOUNDS: TextBounds = { headLines: 40, tailLines: 40, lineChars: 1_000 }

/**
 * A collector of lines that holds no more than `bounds` keeps: the first
 * `headLines`, the last `tailLines`, and a count of the lines between them,
 * each line cut at `lineChars`. `cut` counts what was cut from a line before
 * it came, for a line read in pieces.
 */
const keepHeadAndTail = (bounds: TextBounds) => {
  const head: string[] = []
  const tail: string[] = []
  let left = 0
  return {
    add: (line: string, cutBefore = 0): void => {
      const kept = cutText(line, bounds.lineChars)
      const cut = cutBefore + line.length - kept.length
      const shown =
        cut === 0 ? kept : `${kept} [${cut} more ${cut === 1 ? "character" : "characters"}]`
      if (head.length < bounds.headLines) {
        head.push(shown)
        return
      }
      tail.push(shown)
      if (tail.length > bounds.tailLines) {
        tail.shift()
        left += 1
      }
    },
    /** The lines kept, with one between head and tail saying how many were left out, if any. */
    lines: (): string[] => [
      ...head,
      ...(left === 0 ? [] : [`[${left} ${left === 1 ? "line" : "lines"} left out]`]),
      ...tail,
    ],
  }
}

/** `lines` as a failure quotes them: what keepHeadAndTail(bounds) keeps of them. */
export const quoteLines = (
  lines: ReadonlyArray<string>,
  bounds: TextBounds = ERROR_TEXT_BOUNDS,
): string[] => {
  const kept = keepHeadAndTail(bounds)
  for (const line of lines) kept.add(line)
  return kept.lines()
}

/** What `drainOutput` gives: every stdout line, and stderr as `bounds` keeps it. */
export interface DrainedOutput {
  readonly stdout: string[]
  readonly stderr: string[]
}

/**
 * A collector of one source's lines as its pieces come, that holds what
 * `quoteLines(bounds)` keeps of them: each line cut at `bounds.lineChars`
 * as its pieces come, so a line of any length costs a bounded amount. One
 * unit more than the line keeps is held until it ends, so `kept.add` cuts
 * the line as it cuts it whole, whatever the pieces: a piece may end between
 * the two halves of a pair, and the unit after the cut says whether it does.
 */
const quotedSource = (bounds: TextBounds) => {
  const kept = keepHeadAndTail(bounds)
  let open: { line: string; cut: number } | undefined
  return {
    add: (piece: OutputLine): void => {
      const before = open ?? { line: "", cut: 0 }
      const text = piece.line.slice(0, Math.max(0, bounds.lineChars + 1 - before.line.length))
      open = { line: before.line + text, cut: before.cut + piece.line.length - text.length }
      if (piece.continues) return
      kept.add(open.line, open.cut)
      open = undefined
    },
    /** The lines kept. A line left open (output was cut short) ends here. */
    lines: (): string[] => {
      if (open !== undefined) kept.add(open.line, open.cut)
      open = undefined
      return kept.lines()
    },
  }
}

/**
 * Drains `output`: every stdout line, whole, as `wholeLines` joins them,
 * and of stderr only what a failure quotes (quoteLines), each line cut at
 * `bounds.lineChars` as its pieces come, so stderr of any size costs a
 * bounded amount. Lines from a log channel are dropped. For a caller whose
 * stdout is the data it asked for and whose stderr is text a failure
 * quotes. It holds all of stdout: `stdoutWithin` bounds it, as
 * `collectOutput` does.
 */
export const drainOutput = <E, R>(
  output: Stream.Stream<OutputLine, E, R>,
  bounds: TextBounds = ERROR_TEXT_BOUNDS,
): Effect.Effect<DrainedOutput, E, R> =>
  Effect.gen(function* () {
    const stdout: string[] = []
    const stderr = quotedSource(bounds)
    let out: string | undefined
    yield* Stream.runForEach(output, (piece) =>
      Effect.sync(() => {
        if (piece.source === "stdout") {
          out = (out ?? "") + piece.line
          if (piece.continues) return
          stdout.push(out)
          out = undefined
        } else if (piece.source === "stderr") {
          stderr.add(piece)
        }
      }),
    )
    // As `wholeLines`: a line is left open only if output was cut short.
    if (out !== undefined) stdout.push(out)
    return { stdout, stderr: stderr.lines() }
  })

/**
 * Drains `output` as `drainOutput` does, but keeps of stdout only what a
 * failure quotes too (quoteLines), as it does of stderr. For a caller that
 * takes none of stdout for an answer, such as a git that writes: no amount
 * of it costs more than a bounded amount, or fails anything. The lines it
 * gives are already quoted, so a failure shows them as they are.
 */
export const drainQuoted = <E, R>(
  output: Stream.Stream<OutputLine, E, R>,
  bounds: TextBounds = ERROR_TEXT_BOUNDS,
): Effect.Effect<DrainedOutput, E, R> =>
  Effect.gen(function* () {
    const stdout = quotedSource(bounds)
    const stderr = quotedSource(bounds)
    yield* Stream.runForEach(output, (piece) =>
      Effect.sync(() => {
        if (piece.source === "stdout") stdout.add(piece)
        else if (piece.source === "stderr") stderr.add(piece)
      }),
    )
    return { stdout: stdout.lines(), stderr: stderr.lines() }
  })
