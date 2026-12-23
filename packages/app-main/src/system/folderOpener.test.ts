import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { OpenFolderError, RunbookFileGone } from "@runbooks/core/errors"
import { shellFolderOpener } from "./folderOpener.ts"

const OVERRIDE = String.fromCodePoint(0x202e)

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-folder-opener-")))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const opens = (openPath: (folder: string) => Promise<string>, folder: string) =>
  Effect.runPromise(
    Effect.exit(shellFolderOpener(openPath, () => {}).open(folder)).pipe(
      Effect.provide(TestClock.layer()),
    ),
  )

const failureOf = <E>(exit: Exit.Exit<void, E>) => {
  if (!Exit.isFailure(exit)) throw new Error("It did not fail.")
  const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail")
  if (failed === undefined) throw new Error("It did not fail with an error.")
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
          Effect.exit(
            shellFolderOpener(
              () => new Promise<string>(() => {}),
              () => {},
            ).open(folder),
          ),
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

describe("the app's folder opener, showing a runbook's file", () => {
  const standIn = (
    showItem: (file: string) => void = () => {},
    platform?: NodeJS.Platform,
    answer: () => Promise<string> = () => Promise.resolve(""),
  ) => {
    const shown: string[] = []
    const opened: string[] = []
    const opener = shellFolderOpener(
      (folder) => {
        opened.push(folder)
        return answer()
      },
      (file) => {
        shown.push(file)
        showItem(file)
      },
      platform,
    )
    return { shown, opened, opener }
  }

  const asks = async (file: string, { shown, opened, opener } = standIn()) => {
    const exit = await Effect.runPromise(
      Effect.exit(opener.showFile(file)).pipe(Effect.provide(TestClock.layer())),
    )
    return { exit, shown, opened }
  }

  const shows = async (file: string, showItem?: (file: string) => void) => {
    const { exit, shown, opened } = await asks(file, standIn(showItem))
    expect(opened).toEqual([])
    return { exit, shown }
  }

  const written = (...names: ReadonlyArray<string>) => {
    const folder = path.join(root, ...names)
    mkdirSync(folder, { recursive: true })
    const file = path.join(folder, "runbook.mdx")
    writeFileSync(file, "# Deploy\n")
    return { folder, file }
  }

  const everything = () => readdirSync(root, { recursive: true }).map(String).sort()

  it("hands the file to the file manager, and makes and opens nothing", async () => {
    const { file } = written("deploy")
    const before = everything()
    const { exit, shown } = await shows(file)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(shown).toEqual([file])
    expect(everything()).toEqual(before)
  })

  it("shows the file in a folder named like an app, and never the folder", async () => {
    const { file } = written("Deploy.app")
    const { exit, shown } = await shows(file)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(shown).toEqual([file])
  })

  const linked = (target: string) => {
    const folder = path.join(root, "deploy")
    mkdirSync(folder)
    writeFileSync(path.join(written("reviewed").folder, target), "# Deploy\n")
    const link = path.join(folder, "runbook.mdx")
    symlinkSync(path.join("..", "reviewed", target), link)
    return { folder, link }
  }

  describe.skipIf(process.platform === "win32")("when the runbook's file is a link", () => {
    describe.each(["runbook.mdx", "steps (deleted)"])("to %s", (target) => {
      it("on Linux, opens the link's own folder and hands the file manager no file", async () => {
        const { folder, link } = linked(target)
        const { exit, shown, opened } = await asks(link, standIn(undefined, "linux"))
        expect(Exit.isSuccess(exit)).toBe(true)
        expect({ shown, opened }).toEqual({ shown: [], opened: [folder] })
      })

      it.each(["darwin", "win32"] as const)(
        "on %s, shows the link's own path and opens nothing",
        async (platform) => {
          const { link } = linked(target)
          const { shown, opened } = await asks(link, standIn(undefined, platform))
          expect({ shown, opened }).toEqual({ shown: [link], opened: [] })
        },
      )
    })

    it.each([
      ["says it failed", () => Promise.resolve("No application knows how to open it.")],
      ["throws", () => Promise.reject(new Error("No application knows how to open it."))],
    ])("on Linux, says why when the file manager %s", async (_, answer) => {
      const { exit } = await asks(linked("runbook.mdx").link, standIn(undefined, "linux", answer))
      expect(failureOf(exit)).toEqual(
        new OpenFolderError({
          message:
            "Runbooks could not open the runbook's folder: No application knows how to open it.",
        }),
      )
    })

    it("on Linux, gives up after ten seconds on a file manager that never answers", async () => {
      const { link } = linked("runbook.mdx")
      const asked = Promise.withResolvers<void>()
      const { opener } = standIn(undefined, "linux", () => {
        asked.resolve()
        return new Promise<string>(() => {})
      })
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.exit(opener.showFile(link)))
          yield* Effect.promise(() => asked.promise)
          yield* TestClock.adjust("9 seconds")
          const waiting = fiber.pollUnsafe()
          yield* TestClock.adjust("1 second")
          return { waiting, exit: yield* Fiber.join(fiber) }
        }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      )
      expect(seen.waiting).toBeUndefined()
      expect(failureOf(seen.exit)).toEqual(
        new OpenFolderError({
          message:
            "Runbooks could not open the runbook's folder: the file manager did not answer in time",
        }),
      )
    })
  })

  it.each(["linux", "darwin", "win32"] as const)(
    "on %s, shows a plain file and opens nothing",
    async (platform) => {
      const { file } = written("deploy")
      const { shown, opened } = await asks(file, standIn(undefined, platform))
      expect({ shown, opened }).toEqual({ shown: [file], opened: [] })
    },
  )

  it.each([
    ["the file is gone", () => path.join(written("deploy").folder, "other.mdx")],
    ["its folder is gone", () => path.join(root, "gone", "runbook.mdx")],
    ["a file stands where its folder was", () => path.join(written("deploy").file, "runbook.mdx")],
    ["a folder stands in its place", () => written("deploy").folder],
  ])("fails with RunbookFileGone and shows nothing when %s", async (_, at) => {
    const file = at()
    const before = everything()
    const { exit, shown } = await shows(file)
    expect(failureOf(exit)).toEqual(new RunbookFileGone({ path: file }))
    expect(shown).toEqual([])
    expect(everything()).toEqual(before)
  })

  it.skipIf(process.platform === "win32")(
    "fails with RunbookFileGone when the runbook's file is a link to nothing",
    async () => {
      const link = path.join(root, "runbook.mdx")
      symlinkSync(path.join(root, "nothing.mdx"), link)
      const { exit, shown } = await shows(link)
      expect(failureOf(exit)).toEqual(new RunbookFileGone({ path: link }))
      expect(shown).toEqual([])
    },
  )

  it("says why it could not look at the file, without its path, and shows nothing", async () => {
    const { file } = written("deploy")
    const stat = spyOn(fs, "stat").mockImplementation((() =>
      Promise.reject(
        Object.assign(new Error(`EACCES: stat '${file}'`), { code: "EACCES" }),
      )) as unknown as typeof fs.stat)
    try {
      const { exit, shown } = await shows(file)
      expect(failureOf(exit)).toEqual(
        new OpenFolderError({ message: "Runbooks could not open the runbook's folder: EACCES" }),
      )
      expect(shown).toEqual([])
    } finally {
      stat.mockRestore()
    }
  })

  it("fails with an OpenFolderError when the file manager's call throws", async () => {
    const { exit } = await shows(written("deploy").file, () => {
      throw new Error("The shell is gone.")
    })
    expect(failureOf(exit)).toEqual(
      new OpenFolderError({
        message: "Runbooks could not open the runbook's folder: The shell is gone.",
      }),
    )
  })

  it("gives up after ten seconds on a disk that doesn't answer, and shows nothing when it answers later", async () => {
    const { file } = written("deploy")
    const found = await fs.stat(file)
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof fs.stat>>>()
    const stat = spyOn(fs, "stat").mockImplementation((() => {
      asked.resolve()
      return answer.promise
    }) as unknown as typeof fs.stat)
    try {
      const { shown, opener } = standIn()
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.exit(opener.showFile(file)))
          yield* Effect.promise(() => asked.promise)
          yield* TestClock.adjust("9 seconds")
          const waiting = fiber.pollUnsafe()
          yield* TestClock.adjust("1 second")
          return { waiting, exit: yield* Fiber.join(fiber) }
        }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      )
      expect(seen.waiting).toBeUndefined()
      expect(failureOf(seen.exit)).toEqual(
        new OpenFolderError({
          message: "Runbooks could not open the runbook's folder: the disk did not answer in time",
        }),
      )
      answer.resolve(found)
      await Bun.sleep(5)
      expect(shown).toEqual([])
    } finally {
      stat.mockRestore()
    }
  })
})
