import { spawn as cpSpawn } from "node:child_process"
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  createWriteStream,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
  type WriteStream,
} from "node:fs"
import { constants } from "node:os"
import { Cause, Effect, Latch, Layer, Predicate, Stream } from "effect"
import {
  ProcessSpawner,
  scopedSpawner,
  STOP_GRACE_MS,
} from "@runbooks/core/services/ProcessSpawner"
import type {
  SpawnedProcess,
  OutputLine,
  SpawnOptions,
  StartProcess,
} from "@runbooks/core/services/ProcessSpawner"
import { SpawnError, type StartFailure } from "@runbooks/core/errors"
import { neverRejects } from "@runbooks/core/errors/bug"
import { lineSplitter } from "./lineSplitter.ts"
import { childEnvironment } from "./ProcessEnvironment.ts"
import { watchMemory } from "./watchMemory.ts"
import { wslBash } from "./wslBash.ts"

const LOG_CHANNEL_POLL_MS = 100

export const PENDING_LIMIT = 8 * 1024 * 1024

export const RECORD_COST = 64

const exitCodeOfSignal = (signal: NodeJS.Signals | null): number =>
  signal === null ? 1 : 128 + (constants.signals[signal] ?? 0)

const STOPPED_GROUP_POLL_MS = 10

const unfinished = new Set<(signal: NodeJS.Signals) => void>()

export const killUnfinished = (): void => {
  for (const signalGroup of unfinished) signalGroup("SIGKILL")
}

let killsOnExit = false

const stopping = new Set<Promise<void>>()

/** Electron quits without waiting for Node's timers, so the app waits on this first. */
export const stopsEnded: Effect.Effect<void> = neverRejects(
  "the wait for a stopped process group",
  () => Promise.all(stopping),
).pipe(Effect.asVoid)

export const TAIL_CHUNK_BYTES = 64 * 1024

export interface FileTail {
  readonly read: () => void
  readonly finish: () => boolean
  readonly close: () => void
}

/** Synchronous reads, so a pipe's data handler records log lines written before its data first. */
export function openFileTail(
  path: string,
  onLine: (line: string) => void,
  more: () => boolean = () => true,
): FileTail {
  let fd: number | null = null
  let offset = 0
  let lines = lineSplitter(onLine)
  let finished = false
  const buffer = Buffer.alloc(TAIL_CHUNK_BYTES)

  const readOn = (): boolean => {
    try {
      fd ??= openSync(path, "r")
      const size = fstatSync(fd).size
      if (size < offset) {
        offset = 0
        lines = lineSplitter(onLine)
      }
      while (offset < size) {
        if (!more()) return false
        const n = readSync(fd, buffer, 0, buffer.length, offset)
        if (n === 0) break
        offset += n
        lines.write(buffer.subarray(0, n))
      }
    } catch {
      // Not created yet, or unreadable: try again on the next read.
    }
    return true
  }

  const read = () => {
    if (!finished) readOn()
  }

  const close = () => {
    finished = true
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* A failed close leaves nothing to undo. */
      }
      fd = null
    }
  }

  const finish = () => {
    if (finished) return true
    if (!readOn()) return false
    lines.end()
    close()
    return true
  }

  return { read, finish, close }
}

const isThere = (file: string): boolean => {
  try {
    // lstat: the alias in WindowsApps is no ordinary file, and stat can't open it.
    return !lstatSync(file).isDirectory()
  } catch {
    return false
  }
}

const errnoOf = (error: unknown) => (Predicate.hasProperty(error, "code") ? error.code : undefined)

const saysMissing = (errno: unknown): boolean => errno === "ENOENT" || errno === "ENOTDIR"

const folderFailureOf = (folder: string): StartFailure | undefined => {
  try {
    if (!statSync(folder).isDirectory())
      return { why: "folderMissing", folder, fileInItsPlace: true }
    accessSync(folder, fsConstants.X_OK)
    return undefined
  } catch (error) {
    return saysMissing(errnoOf(error))
      ? { why: "folderMissing", folder, fileInItsPlace: false }
      : { why: "notPermitted", folder }
  }
}

const startFailureOf = (cause: unknown, cwd: string | undefined): StartFailure => {
  const errno = errnoOf(cause)
  const missing = saysMissing(errno)
  if (!missing && errno !== "EACCES" && errno !== "EPERM") return { why: "other" }
  // The errno is the same for the folder and the program, and an empty cwd counts as none.
  const folderFailure = cwd ? folderFailureOf(cwd) : undefined
  return folderFailure ?? { why: missing ? "programMissing" : "notPermitted" }
}

const start: StartProcess = (command: string, args: string[], options?: SpawnOptions) =>
  // Node reports a missing binary (ENOENT) by the child's error event, not by a throw from spawn.
  Effect.callback<SpawnedProcess, SpawnError>((resume) => {
    const refused = (cause: unknown, reason?: string) =>
      new SpawnError({
        command,
        cause,
        failure: startFailureOf(cause, options?.cwd),
        ...(reason === undefined ? {} : { reason }),
      })
    try {
      const env = (options?.env as NodeJS.ProcessEnv | undefined) ?? childEnvironment()
      if (process.platform === "win32" && /^bash(?:\.exe)?$/i.test(command)) {
        const wsl = wslBash(env, isThere)
        if (wsl !== undefined) {
          const reason = `the bash on PATH is WSL's (${wsl}), which can't read the scripts that Runbooks writes. Put Git's or MSYS2's bash before it on PATH, then restart Runbooks`
          resume(Effect.fail(refused(new Error(reason), reason)))
          return
        }
      }
      const needsStdin = Boolean(options?.stdin)
      const proc = cpSpawn(command, args, {
        cwd: options?.cwd,
        env,
        stdio: [needsStdin ? "pipe" : "ignore", "pipe", "pipe"],
        windowsVerbatimArguments: options?.windowsVerbatimArguments,
        // On POSIX, detached makes the child a process-group leader: kill(-pid) reaches its tree.
        detached: process.platform !== "win32",
        windowsHide: true,
      })

      // A write to a child that exited early fails (EPIPE): unhandled, it is an uncaught error.
      if (needsStdin && proc.stdin) {
        proc.stdin.on("error", () => {})
        proc.stdin.write(options!.stdin)
        proc.stdin.end()
      }

      let logFile: WriteStream | null = null
      if (options?.logFilePath) {
        try {
          logFile = createWriteStream(options.logFilePath, { flags: "a" })
          logFile.on("error", () => {
            logFile = null
          })
        } catch {
          logFile = null
        }
      }

      const killGroup = (signal: NodeJS.Signals): void => {
        const pid = proc.pid
        if (pid === undefined) return
        try {
          process.kill(-pid, signal)
        } catch {
          // Windows has no process groups, and the group may be gone: signal the direct child.
          proc.kill(signal)
        }
      }

      const collectedLines: Array<OutputLine | undefined> = []
      let cursor = 0
      let streamClosed = false
      const readable = Latch.makeUnsafe(false)
      let exited = false
      let killed = false
      const groupLeft = (): boolean => {
        if (!exited) return true
        const pid = proc.pid
        if (pid === undefined) return false
        try {
          process.kill(-pid, 0)
          return true
        } catch {
          return false
        }
      }

      let overMemory = false
      if (options?.maxMemoryBytes !== undefined)
        watchMemory(proc, options.maxMemoryBytes, () => {
          overMemory = true
          killGroup("SIGKILL")
        })

      const pipes = [proc.stdout, proc.stderr].filter((pipe) => pipe !== null)
      let pending = 0
      let paused = false
      let reading = false
      let discarding = false
      const unpause = () => {
        if (!paused) return
        paused = false
        for (const pipe of pipes) pipe.resume()
        drain()
      }
      const record = (line: string, source: OutputLine["source"], continues = false) => {
        if (discarding) return
        collectedLines.push(continues ? { line, source, continues } : { line, source })
        logFile?.write(continues ? line : line + "\n")
        pending += line.length + RECORD_COST
        if (reading && !paused && pending > PENDING_LIMIT) {
          paused = true
          for (const pipe of pipes) pipe.pause()
        }
        readable.openUnsafe()
      }
      const taken = (line: OutputLine) => {
        pending -= line.line.length + RECORD_COST
        if (pending <= PENDING_LIMIT / 2) unpause()
      }
      const discard = () => {
        discarding = true
        collectedLines.length = 0
        cursor = 0
        pending = 0
        unpause()
      }

      const tails = (options?.logChannels ?? []).map((channel) =>
        openFileTail(
          channel.path,
          (line) => record(channel.formatLine ? channel.formatLine(line) : line, "file"),
          () => !paused,
        ),
      )
      const readTails = () => {
        if (!discarding) for (const tail of tails) tail.read()
      }
      const tailTimer = tails.length > 0 ? setInterval(readTails, LOG_CHANNEL_POLL_MS) : null
      tailTimer?.unref?.()

      if (proc.stdout) {
        if (tails.length > 0) proc.stdout.on("data", readTails)
        const stdoutLines = lineSplitter((line, continues) => record(line, "stdout", continues))
        proc.stdout.on("data", (chunk: Buffer) => {
          if (!discarding) stdoutLines.write(chunk)
        })
        proc.stdout.on("end", stdoutLines.end)
      }

      if (proc.stderr) {
        if (tails.length > 0) proc.stderr.on("data", readTails)
        const stderrLines = lineSplitter((line, continues) => record(line, "stderr", continues))
        proc.stderr.on("data", (chunk: Buffer) => {
          if (!discarding) stderrLines.write(chunk)
        })
        proc.stderr.on("end", stderrLines.end)
      }

      // Node fires close after the child's stdio streams end: every pipe line is in by then.
      let closedWith: number | undefined
      let resolveExit: (code: number) => void = () => {}
      const exitPromise = new Promise<number>((resolve) => {
        resolveExit = resolve
      })
      const drain = () => {
        if (closedWith === undefined || streamClosed) return
        for (const tail of tails) {
          // A stopped script's log may hold far more than the loop can read in one go.
          if (discarding) tail.close()
          else if (!tail.finish()) return
        }
        streamClosed = true
        logFile?.end()
        resolveExit(closedWith)
        readable.openUnsafe()
      }
      const closed = (code: number) => {
        if (closedWith !== undefined) return
        closedWith = code
        if (tailTimer) clearInterval(tailTimer)
        drain()
      }
      proc.on("close", (code, signal) => {
        exited = true
        if (!killed) unfinished.delete(killGroup)
        closed(code ?? exitCodeOfSignal(signal))
      })
      proc.on("error", () => closed(1))

      const pullLine: Effect.Effect<OutputLine, Cause.Done> = Effect.gen(function* () {
        reading = true
        while (true) {
          if (cursor < collectedLines.length) {
            const next = collectedLines[cursor]!
            collectedLines[cursor++] = undefined
            taken(next)
            if (cursor >= 1024 && cursor * 2 >= collectedLines.length) {
              collectedLines.splice(0, cursor)
              cursor = 0
            }
            return next
          }
          if (streamClosed) {
            return yield* Cause.done()
          }
          readable.closeUnsafe()
          yield* readable.await
          // The latch opens inside a data handler, which this resumes in: without a turn of the
          // event loop, output that never pauses starves timers, signals and backpressure.
          yield* Effect.yieldNow
        }
      })
      const output: Stream.Stream<OutputLine> = Stream.fromEffectRepeat(pullLine).pipe(
        Stream.ensuring(
          Effect.sync(() => {
            reading = false
            discard()
          }),
        ),
      )

      const exitCode = neverRejects("the wait for a process to exit", () => exitPromise)

      let stop: Promise<void> | undefined
      const startStop = (): Promise<void> => {
        killed = true
        discard()
        killGroup("SIGTERM")
        const graceEnds = Date.now() + STOP_GRACE_MS
        let ended = () => {}
        const stopped = new Promise<void>((resolve) => {
          ended = resolve
        })
        stopping.add(stopped)
        const watch = setInterval(() => {
          const left = groupLeft()
          if (left && Date.now() < graceEnds) return
          clearInterval(watch)
          if (left) killGroup("SIGKILL")
          // A process outside the group can hold them open, and Node goes on while one is.
          for (const pipe of pipes) pipe.destroy()
          unfinished.delete(killGroup)
          stopping.delete(stopped)
          ended()
        }, STOPPED_GROUP_POLL_MS)
        return stopped
      }
      const kill: Effect.Effect<void> = Effect.suspend(() => {
        if (stop === undefined && exited) return Effect.void
        const started = (stop ??= startStop())
        return neverRejects("the stop of a process group", () => started)
      })

      const spawned: SpawnedProcess = {
        output,
        exitCode,
        overMemoryLimit: Effect.sync(() => overMemory),
        kill,
      }
      // Effect.callback takes only its first resume: a later error event reaches exitPromise.
      proc.once("spawn", () => {
        if (!killsOnExit) {
          process.on("exit", killUnfinished)
          killsOnExit = true
        }
        unfinished.add(killGroup)
        resume(Effect.succeed(spawned))
      })
      proc.once("error", (err) => resume(Effect.fail(refused(err))))
    } catch (err) {
      resume(Effect.fail(refused(err)))
    }
  })

export const ChildProcessSpawnerLive = Layer.succeed(ProcessSpawner, scopedSpawner(start))
