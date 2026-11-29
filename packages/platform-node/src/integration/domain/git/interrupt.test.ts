/**
 * Core's own git runs, interrupted, against a git that never ends: none is
 * left running.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { countFiles } from "@runbooks/core/domain/git/operations"
import { resolveRef } from "@runbooks/core/remote-source"
import type { Environment } from "@runbooks/core/services/Environment"
import type { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import {
  STOP_WAIT_MS,
  stopsWithin,
  writeStuckCommand,
  type StuckCommand,
} from "../../../test-utils/stuckCommand.ts"

describe("core's git runs, interrupted (real processes)", () => {
  let tmp: string
  let git: StuckCommand
  let layer: Layer.Layer<ProcessSpawner | Environment>

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-gitstop-"))
    const bin = path.join(tmp, "bin")
    fs.mkdirSync(bin)
    git = writeStuckCommand(bin, "git")
    layer = Layer.merge(
      ChildProcessSpawnerLive,
      makeTestEnvironment({
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        HOME: tmp,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      }),
    )
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const interruptOnceStarted = async (
    op: Effect.Effect<unknown, unknown, ProcessSpawner | Environment>,
  ) => {
    const fiber = Effect.runFork(op.pipe(Effect.provide(layer)))
    // Its parent is this test, so only its own pid is checked.
    const { pid } = await git.started()
    await Effect.runPromise(Fiber.interrupt(fiber))
    return stopsWithin([pid], STOP_WAIT_MS)
  }

  it("stops the git of a ref lookup (ls-remote)", async () => {
    // An env of its own, so the lookup spawns ls-remote first.
    const env = { PATH: `${path.join(tmp, "bin")}${path.delimiter}${process.env.PATH ?? ""}` }
    expect(await interruptOnceStarted(resolveRef("https://example.invalid/o/r", "main", env))).toBe(
      true,
    )
  }, 30_000)

  it("stops the git of a file count (ls-files)", async () => {
    expect(await interruptOnceStarted(countFiles(tmp))).toBe(true)
  }, 30_000)
})
