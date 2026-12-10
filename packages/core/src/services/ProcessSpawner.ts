import { Context, Effect, Stream } from "effect"
import type { Cause, Scope } from "effect"
import { cutText } from "../cut-text.ts"
import { OutputTooLarge, type SpawnError } from "../errors/index.ts"

export interface SpawnOptions {
  readonly cwd?: string | undefined
  readonly env?: Record<string, string | undefined>
  readonly stdin?: string | undefined
  readonly windowsVerbatimArguments?: boolean | undefined
  readonly logFilePath?: string
  readonly logChannels?: ReadonlyArray<SpawnLogChannel>
  readonly maxMemoryBytes?: number
}

export interface SpawnLogChannel {
  readonly path: string
  readonly formatLine?: ((line: string) => string) | undefined
}

export interface OutputLine {
  readonly line: string
  readonly source: "stdout" | "stderr" | "file"
  readonly continues?: true
}

export interface SpawnedProcess {
  readonly output: Stream.Stream<OutputLine>
  readonly exitCode: Effect.Effect<number>
  readonly overMemoryLimit: Effect.Effect<boolean>
  readonly kill: Effect.Effect<void>
}

export interface ProcessSpawnerShape {
  readonly spawn: (
    command: string,
    args: string[],
    options?: SpawnOptions,
  ) => Effect.Effect<SpawnedProcess, SpawnError, Scope.Scope>
}

export class ProcessSpawner extends Context.Service<ProcessSpawner, ProcessSpawnerShape>()(
  "ProcessSpawner",
) {}

export type StartProcess = (
  command: string,
  args: string[],
  options?: SpawnOptions,
) => Effect.Effect<SpawnedProcess, SpawnError>

export const scopedSpawner = (start: StartProcess): ProcessSpawnerShape => ({
  spawn: (command, args, options) =>
    Effect.acquireRelease(start(command, args, options), (proc) => proc.kill),
})

/** Equals MAX_LINE_LENGTH, the longest line ChildProcessSpawner gives in one piece. */
export const MAX_WHOLE_LINE_CHARS = 64 * 1024

const counted = (count: number) => count.toLocaleString("en-US")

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
        onHalt: (started) => [...started].map(([source, line]) => ({ line, source })),
      },
    ),
  )

export interface CutLine {
  readonly line: string
  readonly source: OutputLine["source"]
  readonly cut: number
}

export const linesCut = <E, R>(
  output: Stream.Stream<OutputLine, E, R>,
  maxLength: number,
): Stream.Stream<CutLine, E, R> => {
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
      { onHalt: (started) => [...started.values()].map(finished) },
    ),
  )
}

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

export interface OutputBounds {
  readonly chars: number
  readonly lines: number
}

export const COLLECTED_OUTPUT_BOUNDS: OutputBounds = { chars: 4 * 1024 ** 2, lines: 100_000 }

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

export interface CollectedOutput extends DrainedOutput {
  readonly exitCode: number
}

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

export interface TextBounds {
  readonly headLines: number
  readonly tailLines: number
  readonly lineChars: number
}

export const ERROR_TEXT_BOUNDS: TextBounds = { headLines: 40, tailLines: 40, lineChars: 1_000 }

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
    lines: (): string[] => [
      ...head,
      ...(left === 0 ? [] : [`[${left} ${left === 1 ? "line" : "lines"} left out]`]),
      ...tail,
    ],
  }
}

export const quoteLines = (
  lines: ReadonlyArray<string>,
  bounds: TextBounds = ERROR_TEXT_BOUNDS,
): string[] => {
  const kept = keepHeadAndTail(bounds)
  for (const line of lines) kept.add(line)
  return kept.lines()
}

export interface DrainedOutput {
  readonly stdout: string[]
  readonly stderr: string[]
}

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
    lines: (): string[] => {
      if (open !== undefined) kept.add(open.line, open.cut)
      open = undefined
      return kept.lines()
    },
  }
}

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
    if (out !== undefined) stdout.push(out)
    return { stdout, stderr: stderr.lines() }
  })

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
