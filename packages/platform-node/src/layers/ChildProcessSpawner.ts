/**
 * Live implementation of the ProcessSpawner service using child_process.spawn.
 */
import { spawn as cpSpawn } from "node:child_process"
import {
  closeSync,
  createWriteStream,
  fstatSync,
  openSync,
  readSync,
  type WriteStream,
} from "node:fs"
import { constants } from "node:os"
import { Cause, Effect, Layer, Stream } from "effect"
import { ProcessSpawner, scopedSpawner } from "@runbooks/core/services/ProcessSpawner"
import type {
  SpawnedProcess,
  OutputLine,
  SpawnOptions,
  StartProcess,
} from "@runbooks/core/services/ProcessSpawner"
import { SpawnError } from "@runbooks/core/errors"
import { neverRejects } from "@runbooks/core/errors/bug"
import { lineSplitter } from "./lineSplitter.ts"
import { residentBytes } from "./residentMemory.ts"

/** How often the spawner checks a run's log channel files for new lines. */
const LOG_CHANNEL_POLL_MS = 100

/**
 * How often the spawner reads the memory of a process that has a limit
 * (`SpawnOptions.maxMemoryBytes`). A reading by `ps` takes 1 to 2 ms. The
 * boilerplate CLI grows by about 3.5 GB a second, and one with a limit of
 * 1 GiB peaked at 1.12 to 1.20 GiB before it was stopped: the limit, and
 * what it takes between two readings.
 */
const MEMORY_POLL_MS = 20

/**
 * Past this much of lines the reader has yet to take, each counted as its
 * characters plus RECORD_COST, the child's pipes pause, and its log files
 * go unread, after it ends too, until the reader takes half. A child that
 * writes faster than it is read then waits on a full pipe, as it would
 * writing to a terminal, so memory stays bounded however much it says,
 * and in however many lines: at most 131,072 empty ones are held. Only
 * while `output` is being read: a caller that waits on `exitCode` without
 * reading never leaves the child waiting, and once its reader stops, what
 * the child says is dropped unread (see `discarding`).
 */
export const PENDING_LIMIT = 8 * 1024 * 1024

/**
 * What a held line costs beyond its characters, counted as characters: its
 * record, its slot and its string's header. Measured in Bun 1.4, an empty
 * line's record and slot took 44 bytes, and a 10-character line's 87.
 */
export const RECORD_COST = 64

/**
 * A child killed by a signal exits as a shell reports it: 128 plus the
 * signal's number, so SIGKILL is 137. An unknown signal reads as 128.
 */
const exitCodeOfSignal = (signal: NodeJS.Signals | null): number =>
  signal === null ? 1 : 128 + (constants.signals[signal] ?? 0)

/** How long a killed child's process group has, after SIGTERM, to end before SIGKILL. */
export const STOP_GRACE_MS = 5000

/** How often, during its grace, a killed child's group is checked for processes left. */
const STOPPED_GROUP_POLL_MS = 100

/**
 * The process groups this process must not leave behind, each as the
 * function that signals it: every running child's, and every killed one's
 * until its grace is over. If this process exits first (on a second Ctrl-C,
 * say), they are sent SIGKILL as it does. A child that ends by itself leaves
 * the set, so a background job it left running survives, as `kill` lets it.
 */
const unfinished = new Set<(signal: NodeJS.Signals) => void>()

const killUnfinished = (): void => {
  for (const signalGroup of unfinished) signalGroup("SIGKILL")
}

/** Whether `killUnfinished` listens for this process's exit: from the first spawn on. */
let killsOnExit = false

/** Each killed group's grace while it lasts, done when the group is empty or SIGKILLed. */
const stopping = new Set<Promise<void>>()

/**
 * Waits until every group killed so far has ended or had its grace: then
 * none is left for `killUnfinished`. Node waits for the grace's timer by
 * itself; Electron quits without it, so the app waits on this first.
 */
export const stopsEnded: Effect.Effect<void> = neverRejects(
  "the wait for a stopped process group",
  () => Promise.all(stopping),
).pipe(Effect.asVoid)

/** The most of a log file one read takes. */
export const TAIL_CHUNK_BYTES = 64 * 1024

export interface FileTail {
  /** Emit the complete lines appended since the last call, a chunk at a time while `more()` holds. */
  readonly read: () => void
  /**
   * Read on, as `read` does, and once at the end emit a last line that has no
   * newline and close the file: true. False when `more()` stopped it first:
   * call it again once `more()` holds.
   */
  readonly finish: () => boolean
}

/**
 * Follow a file that another process appends to, calling `onLine` with each
 * line as `lineSplitter` splits it. Nothing happens until `read` is called:
 * the spawner calls it on a timer and whenever the child writes to a pipe.
 * Before each chunk of `TAIL_CHUNK_BYTES` it asks `more()`, so a reader that
 * has fallen behind leaves the rest in the file, on `finish` too.
 *
 * Polling, not fs.watch: the file is on a local disk and read with plain
 * syscalls that behave the same on macOS, Linux and Windows, and fs.watch can
 * drop or merge events, so it would need a polling fallback anyway.
 *
 * The reads are synchronous so that a pipe's data handler can pick up log
 * lines written before that data and record them first. Each read only
 * fetches what was appended since the last one.
 *
 * Best effort: a file that doesn't exist yet is opened on a later read, and
 * a read error is ignored. A file that shrinks was overwritten (`>` instead
 * of `>>`), so reading starts again from the top.
 */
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

  /** Reads chunks while `more()` holds: false when it stopped with more in the file. */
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

  const finish = () => {
    if (finished) return true
    if (!readOn()) return false
    finished = true
    lines.end()
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* already closed */
      }
      fd = null
    }
    return true
  }

  return { read, finish }
}

const start: StartProcess = (command: string, args: string[], options?: SpawnOptions) =>
  // Effect.callback, not Effect.try: Node reports a missing binary (ENOENT)
  // asynchronously via the child's "error" event — cpSpawn itself returns
  // normally. The effect resolves only on the "spawn"/"error" race, so a
  // missing binary FAILS the spawn effect (as every test spawner already
  // simulates) instead of masquerading as a successful spawn that exited 1.
  Effect.callback<SpawnedProcess, SpawnError>((resume) => {
    try {
      const needsStdin = Boolean(options?.stdin)
      const proc = cpSpawn(command, args, {
        cwd: options?.cwd,
        env: options?.env as NodeJS.ProcessEnv | undefined,
        stdio: [needsStdin ? "pipe" : "ignore", "pipe", "pipe"],
        windowsVerbatimArguments: options?.windowsVerbatimArguments,
        // Run the child as its own process-group leader (POSIX: pid === pgid).
        // Scripts here spawn a tree — bash → terragrunt → tofu → providers —
        // and `kill` below signals the whole group via the negative pid. Without
        // this, terminating only the direct child would orphan the grandchildren
        // (terraform/tofu would keep running and hold state locks).
        detached: true,
      })

      // Write stdin if provided, then close. The no-op error handler keeps a
      // failed spawn (or an early-exiting child) from surfacing the buffered
      // write as an uncaught stream error.
      if (needsStdin && proc.stdin) {
        proc.stdin.on("error", () => {})
        proc.stdin.write(options!.stdin)
        proc.stdin.end()
      }

      // Optional durable log file. When a path is given, every line is appended
      // (in arrival order, both streams interleaved) as it arrives, so the file
      // can be tailed externally and inspected after the run. Writing is
      // best-effort: a file error must never break execution or streaming.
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

      // Kill the entire process group, not just the direct child. `detached`
      // above makes `proc` a group leader, so a negative pid signals every
      // descendant that hasn't started its own group (bash, terragrunt, tofu,
      // providers all stay in this group).
      const killGroup = (signal: NodeJS.Signals): void => {
        const pid = proc.pid
        if (pid === undefined) return
        try {
          process.kill(-pid, signal)
        } catch {
          // Group already gone, or the platform lacks group signals (Windows):
          // fall back to the direct child. A second failure means it's dead.
          try {
            proc.kill(signal)
          } catch {
            /* already exited: nothing to do */
          }
        }
      }

      // Lines are collected into an array and the `output` stream tails that
      // array live (see below), dropping the lines it has handed on. We
      // deliberately avoid Stream.callback: under Effect 3, ending the stream
      // from a Node.js event callback did not reliably terminate it after
      // multiple sequential invocations. Polling a plain array with a
      // controlled "closed" flag sidesteps that entirely.
      const collectedLines: Array<OutputLine | undefined> = []
      /** The next of `collectedLines` the reader takes. */
      let cursor = 0
      let streamClosed = false
      // Set when the direct child has closed (exited and its stdio ended).
      // Gates `kill` below; deliberately not set on "error".
      let exited = false
      // Set when `kill` has sent SIGTERM: the group then stays in
      // `unfinished` until its grace is over, however the child closes.
      let killed = false
      // Whether any process of the group is left: the direct child until it
      // has closed, then any other member. Where a group can't be signalled
      // (Windows), only the direct child counts.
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

      // The process's memory, read as it runs when it has a limit. A process
      // past it is killed at once: one that grows that fast has no grace to
      // spend, and what it holds is not worth cleaning up.
      let overMemory = false
      /** Whether a reading of its memory is under way: one at a time. */
      let measuring = false
      const maxMemory = options?.maxMemoryBytes
      const memoryTimer =
        maxMemory === undefined
          ? undefined
          : setInterval(() => {
              const pid = proc.pid
              if (measuring || pid === undefined || exited) return
              measuring = true
              void residentBytes(pid).then((bytes) => {
                measuring = false
                // The process may have ended while it was read, and its pid gone to
                // another: only one that has not been reaped is stopped.
                if (bytes === undefined || bytes <= maxMemory) return
                if (proc.exitCode !== null || proc.signalCode !== null) return
                overMemory = true
                clearInterval(memoryTimer)
                killGroup("SIGKILL")
              })
            }, MEMORY_POLL_MS)
      memoryTimer?.unref?.()

      const pipes = [proc.stdout, proc.stderr].filter((pipe) => pipe !== null)
      let pending = 0
      let paused = false
      /** Whether a reader is taking `output`: it has started and not stopped. */
      let reading = false
      /**
       * Set once nobody takes `output` again: its reader has stopped (each
       * caller reads it once), or the scope it was spawned in is closing,
       * killing the child. From then on what the child says is dropped as
       * it comes, unsplit and unlogged, and the pipes flow, so a child that
       * floods its pipes through its grace, ignoring SIGTERM, holds no
       * memory, and costs so little time that the grace's timer still
       * fires on time to SIGKILL it.
       */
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
      }
      const taken = (line: OutputLine) => {
        pending -= line.line.length + RECORD_COST
        if (pending <= PENDING_LIMIT / 2) unpause()
      }
      /** Starts `discarding`: lets go of what is held and lets the pipes flow. */
      const discard = () => {
        discarding = true
        collectedLines.length = 0
        cursor = 0
        pending = 0
        unpause()
      }

      // Log channel files (e.g. RUNBOOK_LOG): followed on a timer, and also
      // read whenever a pipe delivers data, before it is split, so a
      // log line written before an `echo` is recorded before it. Each read
      // goes through the files in the order given, so lines that reach two
      // files between reads come out grouped by file. Paused, they go unread.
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

      // Single exit promise, eagerly registered to never miss the event.
      // The process "close" event fires after all stdio streams have ended, so
      // by the time it runs every line has already been delivered into
      // collectedLines. The log channel files are then read to the end, in
      // turn, before the stream is marked closed, so `output` carries every
      // line the script wrote to them. They are read as the pipes were: a
      // chunk at a time while the reader keeps up, going on from `unpause`.
      // A background job that writes to them after this point isn't
      // followed. The "error" branch only matters for a post-spawn error
      // (e.g. a failed kill): a PRE-spawn error fails the whole effect below
      // and nobody ever consumes this promise.
      /** The child's exit code, once it has closed. */
      let closedWith: number | undefined
      let resolveExit: (code: number) => void = () => {}
      const exitPromise = new Promise<number>((resolve) => {
        resolveExit = resolve
      })
      const drain = () => {
        if (closedWith === undefined || streamClosed) return
        for (const tail of tails) if (!tail.finish()) return
        streamClosed = true
        logFile?.end()
        resolveExit(closedWith)
      }
      const closed = (code: number) => {
        if (closedWith !== undefined) return
        closedWith = code
        if (tailTimer) clearInterval(tailTimer)
        clearInterval(memoryTimer)
        drain()
      }
      proc.on("close", (code, signal) => {
        exited = true
        if (!killed) unfinished.delete(killGroup)
        closed(code ?? exitCodeOfSignal(signal))
      })
      proc.on("error", () => closed(1))

      // Output: tail collectedLines live. Each pull emits the next buffered
      // line; when none are pending it polls until more arrive, and once the
      // process has closed it drains any remaining lines and then ends.
      const pullLine: Effect.Effect<OutputLine, Cause.Done> = Effect.gen(function* () {
        reading = true
        while (true) {
          if (cursor < collectedLines.length) {
            // A line handed on is let go at once; its slot goes once the
            // slots handed on are half the array.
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
          yield* Effect.sleep("50 millis")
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

      const exitCode: Effect.Effect<number> = Effect.tryPromise({
        try: () => exitPromise,
        catch: () => new SpawnError({ command, cause: new Error("Process failed") }),
      }) as unknown as Effect.Effect<number>

      /** The stop the first `kill` started: done once the group is empty or SIGKILLed. */
      let stop: Promise<void> | undefined
      const startStop = (): Promise<void> => {
        // Ask politely first so the tree can clean up (e.g. tofu releases its
        // state lock), then force-kill whatever is still alive when the
        // grace is over. The watch keeps this process alive until the group
        // is empty or the grace is over, so a CLI that has finished still
        // gives a stopped script's processes their grace, including those
        // that outlive the direct child. If this process exits first,
        // `killUnfinished` sends the SIGKILL then.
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
          unfinished.delete(killGroup)
          stopping.delete(stopped)
          ended()
        }, STOPPED_GROUP_POLL_MS)
        return stopped
      }
      // Ends when the stop does, so what the caller releases after it (a
      // script's folder) outlasts every process the stop is for.
      const kill: Effect.Effect<void> = Effect.suspend(() => {
        // Only a live run is killed (cancel or timeout). Once the direct child
        // has closed, anything left in the group is a background job the
        // script deliberately left running with its stdio redirected (a
        // port-forward, a dev server), and it must survive. A grandchild that
        // still holds stdout keeps "close" from firing, so cancel and timeout
        // still reap it.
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
      // Whichever fires first wins; Effect.callback ignores later resumes, so a
      // post-spawn "error" event is handled by exitPromise above instead.
      proc.once("spawn", () => {
        if (!killsOnExit) {
          process.on("exit", killUnfinished)
          killsOnExit = true
        }
        unfinished.add(killGroup)
        resume(Effect.succeed(spawned))
      })
      proc.once("error", (err) => resume(Effect.fail(new SpawnError({ command, cause: err }))))
    } catch (err) {
      resume(Effect.fail(new SpawnError({ command, cause: err })))
    }
  })

export const ChildProcessSpawnerLive = Layer.succeed(ProcessSpawner, scopedSpawner(start))
