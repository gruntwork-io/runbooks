/**
 * Core's own git runs, interrupted, against a git that never ends: none is
 * left running.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { countFiles } from "@runbooks/core/domain/git/operations"
import { GitError } from "@runbooks/core/errors"
import { REF_LIST_DEADLINE_MS, resolveRef } from "@runbooks/core/remote-source"
import type { Environment } from "@runbooks/core/services/Environment"
import { GitClient, PUSH_DEADLINE_MS } from "@runbooks/core/services/GitClient"
import type { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"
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
    expect(
      await interruptOnceStarted(countFiles(tmp).pipe(Effect.provide(NodeFileSystemLive))),
    ).toBe(true)
  }, 30_000)
})

// Review of #864 (T1-g): a remote that never answers.
describe("a ref lookup against a remote that never answers (real git)", () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-stalled-remote-"))
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it(`gives up after ${REF_LIST_DEADLINE_MS / 1000} seconds, and not before, stopping its git`, async () => {
    // Real git, whose ssh connects and then sends nothing.
    const ssh = writeStuckCommand(tmp, "ssh")
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: tmp,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_SSH_COMMAND: ssh.command,
    }
    const layer = Layer.merge(ChildProcessSpawnerLive, makeTestEnvironment(env))
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const lookup = yield* Effect.forkChild(
          resolveRef("ssh://runbooks.test/o/r.git", "main/runbook", env),
        )
        const { pid } = yield* Effect.promise(() => ssh.started())
        /** Whether the lookup ends within `ms`, in real time: stopping git takes some. */
        const endsWithin = (ms: number) =>
          Effect.promise(async () => {
            const deadline = Date.now() + ms
            while (lookup.pollUnsafe() === undefined && Date.now() < deadline)
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 20)
              })
            return lookup.pollUnsafe() !== undefined
          })
        yield* TestClock.adjust(REF_LIST_DEADLINE_MS - 1)
        const before = (yield* endsWithin(1_000)) ? "ended" : undefined
        yield* TestClock.adjust(1)
        const error = (yield* endsWithin(5_000))
          ? yield* Effect.flip(Fiber.join(lookup))
          : "still running"
        return { before, error, pid }
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
    )
    expect(outcome.before).toBeUndefined()
    expect(outcome.error).toEqual(
      new GitError({
        command: "git ls-remote",
        stderr: `the remote did not list its branches and tags within ${REF_LIST_DEADLINE_MS / 1000} seconds`,
        exitCode: 1,
      }),
    )
    expect(await stopsWithin([outcome.pid], STOP_WAIT_MS)).toBe(true)
  }, 30_000)
})

// #927's index row: a push had only the http stall bound.
describe("a push to a remote that never answers (real git)", () => {
  /** How far the test's clock moves at a time while the push starts. */
  const STEP_MS = 50
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms)
    })
  let tmp: string
  // GitCliClient runs git with this process's environment.
  const SANDBOX_VARS = ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_SSH_COMMAND"]
  const originalEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-stalled-push-"))
    for (const name of SANDBOX_VARS) originalEnv[name] = process.env[name]
  })
  afterEach(() => {
    for (const name of SANDBOX_VARS) {
      if (originalEnv[name] === undefined) delete process.env[name]
      else process.env[name] = originalEnv[name]
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it(`gives up after ${PUSH_DEADLINE_MS / 60_000} minutes, and not before, stopping its git`, async () => {
    // Real git, whose ssh connects and then sends nothing.
    const ssh = writeStuckCommand(tmp, "ssh")
    process.env.HOME = tmp
    process.env.GIT_CONFIG_GLOBAL = "/dev/null"
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"
    process.env.GIT_SSH_COMMAND = ssh.command
    const work = path.join(tmp, "work")
    fs.mkdirSync(work)
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: work, env: { ...process.env }, stdio: "pipe" })
    git("init", "-b", "main")
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    )
    git("remote", "add", "origin", "ssh://runbooks.test/o/r.git")

    const layer = GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive))
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const gitClient = yield* GitClient
        const push = yield* Effect.forkChild(gitClient.push(work, "origin", "main"))
        // The push reads git's config before it pushes, and a spawned
        // process's output is read on the clock: the test's clock moves in
        // small steps until the ssh starts, and counts them.
        let started: { readonly pid: number } | undefined
        let failed = false
        ssh.started().then(
          (pids) => {
            started = pids
          },
          () => {
            failed = true
          },
        )
        let moved = 0
        while (started === undefined && !failed) {
          yield* TestClock.adjust(STEP_MS)
          moved += STEP_MS
          yield* Effect.promise(() => pause(20))
        }
        if (started === undefined) return yield* Effect.die("the stand-in ssh did not start")
        const { pid } = started
        /** Whether the push ends within `ms`, in real time: stopping git takes some. */
        const endsWithin = (ms: number) =>
          Effect.promise(async () => {
            const deadline = Date.now() + ms
            while (push.pollUnsafe() === undefined && Date.now() < deadline) await pause(20)
            return push.pollUnsafe() !== undefined
          })
        yield* TestClock.adjust(PUSH_DEADLINE_MS - 1 - moved)
        const before = (yield* endsWithin(1_000)) ? "ended" : undefined
        yield* TestClock.adjust(1)
        const error = (yield* endsWithin(5_000))
          ? yield* Effect.flip(Fiber.join(push))
          : "still running"
        return { before, error, pid }
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
    )
    expect(outcome.before).toBeUndefined()
    expect(outcome.error).toEqual(
      new GitError({
        command: "git push",
        stderr: `Runbooks stopped the push: it was still running after ${PUSH_DEADLINE_MS / 60_000} minutes`,
        exitCode: 1,
      }),
    )
    expect(await stopsWithin([outcome.pid], STOP_WAIT_MS)).toBe(true)
  }, 30_000)
})
