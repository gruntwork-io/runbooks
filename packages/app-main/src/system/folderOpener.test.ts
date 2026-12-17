import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { OpenFolderError } from "@runbooks/core/errors"
import { shellFolderOpener } from "./folderOpener.ts"

const OVERRIDE = String.fromCodePoint(0x202e)

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-folder-opener-")))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const opens = (openPath: (folder: string) => Promise<string>, folder: string) =>
  Effect.runPromise(
    Effect.exit(shellFolderOpener(openPath).open(folder)).pipe(Effect.provide(TestClock.layer())),
  )

const failureOf = (exit: Exit.Exit<void, OpenFolderError>) => {
  if (!Exit.isFailure(exit)) throw new Error("The folder opened.")
  const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail")
  if (failed === undefined) throw new Error("It did not fail with an OpenFolderError.")
  return failed.error
}

describe("the app's folder opener", () => {
  it("makes the session's folder when its first block has not run yet, and hands it to the file manager", async () => {
    const folder = path.join(root, "sessions", "s1")
    const handed: string[] = []
    const exit = await opens((target) => {
      handed.push(target)
      return Promise.resolve("")
    }, folder)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(handed).toEqual([folder])
    expect(existsSync(folder)).toBe(true)
  })

  it("says why the file manager did not open the folder, with the folder's name", async () => {
    const folder = path.join(root, "s1")
    const error = failureOf(
      await opens(() => Promise.resolve("No application knows how to open it."), folder),
    )
    expect(error).toBeInstanceOf(OpenFolderError)
    expect(error.message).toBe(
      `Runbooks could not open ${folder}: No application knows how to open it.`,
    )
  })

  it("fails with an OpenFolderError when the file manager's call throws", async () => {
    const error = failureOf(
      await opens(() => Promise.reject(new Error("The shell is gone.")), path.join(root, "s1")),
    )
    expect(error).toBeInstanceOf(OpenFolderError)
    expect(error.message).toContain("The shell is gone.")
  })

  it("fails with an OpenFolderError when the folder can't be made", async () => {
    const file = path.join(root, "file")
    writeFileSync(file, "")
    const handed: string[] = []
    const error = failureOf(
      await opens(
        (target) => {
          handed.push(target)
          return Promise.resolve("")
        },
        path.join(file, "s1"),
      ),
    )
    expect(error).toBeInstanceOf(OpenFolderError)
    expect(error.message).toContain("Runbooks could not open")
    expect(handed).toEqual([])
  })

  it("marks an invisible character in the folder's name, in what it says", async () => {
    const folder = path.join(root, `in${OVERRIDE}fra`)
    const error = failureOf(await opens(() => Promise.resolve("Nope."), folder))
    expect(error.message).not.toContain(OVERRIDE)
    expect(error.message).toContain("[U+202E]")
  })

  it("gives up on a file manager that never answers after ten seconds, on the test's clock", async () => {
    const folder = path.join(root, "s1")
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.exit(shellFolderOpener(() => new Promise<string>(() => {})).open(folder)),
        )
        while (!existsSync(folder)) yield* Effect.promise(() => Bun.sleep(1))
        yield* TestClock.adjust("9 seconds")
        const waiting = fiber.pollUnsafe()
        yield* TestClock.adjust("1 second")
        return { waiting, exit: yield* Fiber.join(fiber) }
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    )
    expect(exit.waiting).toBeUndefined()
    expect(failureOf(exit.exit).message).toBe(
      `Runbooks could not open ${folder}: the file manager did not answer in time`,
    )
  })
})
