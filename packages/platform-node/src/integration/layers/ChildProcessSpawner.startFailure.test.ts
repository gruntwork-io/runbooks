import { describe, expect, it } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { neverStartedOf, SpawnError, startFailureCode } from "@runbooks/core/errors"
import { ProcessSpawner, type SpawnOptions } from "@runbooks/core/services/ProcessSpawner"
import { ChildProcessSpawnerLive } from "../../layers/ChildProcessSpawner.ts"

const refused = (command: string, options?: SpawnOptions) =>
  Effect.runPromise(
    Effect.flatMap(ProcessSpawner, (spawner) => spawner.spawn(command, [], options)).pipe(
      Effect.flip,
      Effect.scoped,
      Effect.provide(ChildProcessSpawnerLive),
    ),
  )

async function inFolder(body: (folder: string) => Promise<void>) {
  const folder = mkdtempSync(path.join(os.tmpdir(), "spawner-start-failure-"))
  try {
    await body(folder)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const MISSING = "runbooks-no-such-program"

const opensModeZero = process.platform === "win32" || process.getuid?.() === 0

describe("why a program did not start, on this machine", () => {
  it("is a missing program, by name or by path, in a folder that is there or with none given", () =>
    inFolder(async (cwd) => {
      const file = path.join(cwd, "file")
      writeFileSync(file, "")
      for (const program of [MISSING, path.join(cwd, MISSING), path.join(file, MISSING)])
        for (const options of [undefined, { cwd }, { cwd: "" }]) {
          const error = await refused(program, options)
          expect(error.failure).toEqual({ why: "programMissing" })
          expect(neverStartedOf(error)).toEqual({ why: "programMissing", program })
        }
      expect(startFailureCode(await refused(MISSING, { cwd }))).toBe("ENOENT")
    }))

  it("is a missing folder, whether or not the program is there", () =>
    inFolder(async (root) => {
      const file = path.join(root, "file")
      writeFileSync(file, "")
      for (const folder of [path.join(root, "gone"), path.join(file, "under")])
        for (const program of ["sh", MISSING]) {
          const error = await refused(program, { cwd: folder })
          expect(error.failure).toEqual({ why: "folderMissing", folder, fileInItsPlace: false })
          expect(neverStartedOf(error)).toEqual({ why: "folderMissing", program, folder })
        }
    }))

  it("is a missing folder when a file is in its place", () =>
    inFolder(async (root) => {
      const folder = path.join(root, "file")
      writeFileSync(folder, "")
      for (const program of ["sh", MISSING]) {
        const error = await refused(program, { cwd: folder })
        expect(error.failure).toEqual({ why: "folderMissing", folder, fileInItsPlace: true })
        expect(neverStartedOf(error)).toEqual({ why: "folderMissing", program, folder })
      }
    }))

  it.skipIf(opensModeZero)("is no permission for a folder that can't be entered or looked at", () =>
    inFolder(async (root) => {
      const locked = path.join(root, "locked")
      mkdirSync(path.join(locked, "inside"), { recursive: true })
      chmodSync(locked, 0o000)
      try {
        for (const folder of [locked, path.join(locked, "inside")]) {
          const error = await refused("sh", { cwd: folder })
          expect(error.failure).toEqual({ why: "notPermitted", folder })
          expect(neverStartedOf(error)).toEqual({ why: "notPermitted", program: "sh", folder })
        }
      } finally {
        chmodSync(locked, 0o700)
      }
    }),
  )

  it("is no permission, and names no folder, for a program with no execute bit", () =>
    inFolder(async (cwd) => {
      const program = path.join(cwd, "program")
      writeFileSync(program, "#!/bin/sh\n", { mode: 0o600 })
      const error = await refused(program, { cwd })
      expect(error.failure).toEqual({ why: "notPermitted" })
      expect(neverStartedOf(error)).toEqual({ why: "notPermitted", program })
      expect(startFailureCode(error)).toBe("EACCES")
    }))

  it("is another reason for a name the system can't take, even in a folder that is gone", () =>
    inFolder(async (root) => {
      const program = "a\0b"
      const error = await refused(program, { cwd: path.join(root, "gone") })
      expect(error.failure).toEqual({ why: "other" })
      expect(neverStartedOf(error)).toEqual({ why: "other", program })
      expect(startFailureCode(error)).toBe("ERR_INVALID_ARG_VALUE")
    }))
})

describe("startFailureCode", () => {
  it("is the error's own name for a cause with no code in words", () => {
    for (const cause of [new Error("refused"), { code: 2 }, "refused", undefined])
      expect(
        startFailureCode(new SpawnError({ command: "sh", cause, failure: { why: "other" } })),
      ).toBe("SpawnError")
  })
})
