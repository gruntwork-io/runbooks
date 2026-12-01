/**
 * The Effect runtime the CLI's I/O runs on: the app's file system and process
 * spawner, as electron/main/ipc/runtime.ts provides them to the app.
 */
import { Effect, Layer, ManagedRuntime } from "effect"
import { NodeFileSystemLive } from "../src/layers/NodeFileSystem.ts"
import { ChildProcessSpawnerLive } from "../src/layers/ChildProcessSpawner.ts"
import type { FileSystem } from "../src/services/FileSystem.ts"
import type { ProcessSpawner } from "../src/services/ProcessSpawner.ts"
import {
  FileNotFoundError,
  FileReadError,
  FileWriteError,
  SpawnError,
} from "../src/errors/index.ts"
import { errorMessage } from "../src/errors/message.ts"

/** The services an effect given to `run` may require. */
export type CliServices = FileSystem | ProcessSpawner

const runtime = ManagedRuntime.make(Layer.mergeAll(NodeFileSystemLive, ChildProcessSpawnerLive))

const interrupt = new AbortController()
const pending = new Set<Promise<unknown>>()

/**
 * Run `effect` on the CLI's runtime. A failure rejects with an Error that has
 * a message (ioErrorMessage), so callers can show it with errorMessage.
 */
export function run<A, E>(effect: Effect.Effect<A, E, CliServices>): Promise<A> {
  const promise = runtime.runPromise(
    effect.pipe(
      Effect.mapError((err) =>
        err instanceof Error && err.message !== ""
          ? err
          : new Error(ioErrorMessage(err), { cause: err }),
      ),
    ),
    { signal: interrupt.signal },
  )
  pending.add(promise)
  const settle = () => pending.delete(promise)
  promise.then(settle, settle)
  return promise
}

/**
 * Interrupt every effect `run` started, and wait for them to stop. Their
 * finalizers run, so each process still running is killed with its process
 * group. A `run` started afterwards is interrupted at once.
 */
export async function interruptAll(): Promise<void> {
  interrupt.abort()
  await Promise.allSettled(pending)
}

/**
 * The text to show for a FileSystem or ProcessSpawner failure. Their tagged
 * errors have no message, so this is the message of the Node error that
 * caused one, or for a missing file, the message Node gives for one.
 */
export function ioErrorMessage(err: unknown): string {
  if (err instanceof FileNotFoundError) return `ENOENT: no such file or directory, '${err.path}'`
  if (err instanceof FileReadError || err instanceof FileWriteError) return errorMessage(err.cause)
  if (err instanceof SpawnError) return `Failed to start ${err.command}: ${errorMessage(err.cause)}`
  return errorMessage(err)
}
