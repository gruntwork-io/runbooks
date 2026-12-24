import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { FolderOpener } from "@runbooks/core/domain/system/folderOpener"
import { FileWriteError, OpenFolderError } from "@runbooks/core/errors"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import type { LaunchQuestion } from "../launch.ts"
import { keepEarlierSessions } from "./earlierSessions.ts"

let scratch = ""
let userData = ""
let log: string[] = []
let asked: LaunchQuestion[] = []
let opened: string[] = []

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-earlier-sessions-")))
  userData = path.join(scratch, "runbooks")
  mkdirSync(userData)
  log = []
  asked = []
  opened = []
})

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

const v0 = () => path.join(userData, "v0")
const dirs = () => path.join(v0(), "sessions", "dirs")
const credentials = () => path.join(v0(), "sessions", "credentials")
const record = () => path.join(userData, "v1", "earlier-sessions-shown")

function write(file: string, content: string | Uint8Array): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      // git's upkeep after a commit runs on behind the test, and its lock file comes and goes in .git.
      "-c",
      "maintenance.auto=false",
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: scratch,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  )
  if (run.exitCode !== 0) throw new Error(run.stderr.toString())
  return run.stdout.toString()
}

function writeSignIns(): void {
  write(path.join(credentials(), "s-1", "azure", "msal_token_cache.json"), "{}")
  write(path.join(credentials(), "s-2", "azure", "azureProfile.json"), "{}")
}

function writeSessions(): void {
  write(path.join(v0(), "sessions", "db", "sessions.db"), new Uint8Array([0, 1, 2, 255]))
  write(path.join(dirs(), "s-1", "terraform.tfvars"), "token = 1\n")
  const clone = path.join(dirs(), "s-2", "infra")
  write(path.join(clone, "main.tf"), "# unpushed\n")
  git(clone, "init", "--quiet")
  git(clone, "add", "main.tf")
  git(clone, "commit", "--quiet", "--no-gpg-sign", "-m", "Never pushed")
  write(path.join(v0(), "sessions", "something-else.bin"), "unknown")
}

function writeEarlier(): void {
  writeSessions()
  writeSignIns()
}

function contentsOf(folder: string): Record<string, string> {
  const found: Record<string, string> = {}
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const entry = path.join(at, name)
      const stat = lstatSync(entry)
      const key = path.relative(folder, entry)
      if (stat.isSymbolicLink()) found[key] = `link to ${readlinkSync(entry)}`
      else if (stat.isDirectory()) {
        found[key] = "folder"
        walk(entry)
      } else found[key] = readFileSync(entry).toString("base64")
    }
  }
  walk(folder)
  return found
}

const keptIn = () =>
  Object.fromEntries(
    Object.entries(contentsOf(v0())).filter(
      ([name]) => !name.startsWith(path.join("sessions", "credentials")),
    ),
  )

const PACKAGED_APP_PATH = path.join(
  "/Applications",
  "Runbooks.app",
  "Contents",
  "Resources",
  "app.asar",
)

interface Run {
  readonly isPackaged?: boolean
  readonly appPath?: string
  readonly userData?: string
  readonly loaded?: Effect.Effect<boolean>
  readonly answer?: () => Promise<number | undefined>
  readonly folderOpener?: FolderOpener["Service"]
}

const opener = FolderOpener.of({
  ...FolderOpener.none,
  open: (folder) => Effect.sync(() => void opened.push(folder)),
})

const keeping = (run: Run = {}) =>
  keepEarlierSessions({
    userData: run.userData ?? userData,
    isPackaged: run.isPackaged ?? true,
    appPath: run.appPath ?? PACKAGED_APP_PATH,
    loaded: run.loaded ?? Effect.succeed(true),
    ask: (question) => {
      asked.push(question)
      return run.answer === undefined ? Promise.resolve(1) : run.answer()
    },
    folderOpener: run.folderOpener ?? opener,
    log: (line) => void log.push(line),
  })

const start = (run: Run = {}, fileSystem = NodeFileSystemLive) =>
  Effect.runPromise(keeping(run).pipe(Effect.provide(fileSystem)))

const fileSystemWith = (change: (real: FileSystemShape) => Partial<FileSystemShape>) =>
  Layer.effect(
    FileSystem,
    Effect.gen(function* () {
      const real = yield* FileSystem
      return FileSystem.of({ ...real, ...change(real) })
    }),
  ).pipe(Layer.provide(NodeFileSystemLive))

const press = (button: number) => ({ answer: () => Promise.resolve(button) })

describe("the sessions an earlier version saved", () => {
  it("keeps every path in v0 with its bytes, and deletes only the sign-ins", async () => {
    writeEarlier()
    const before = keptIn()
    const commit = git(path.join(dirs(), "s-2", "infra"), "rev-parse", "HEAD")

    await start()

    expect(keptIn()).toEqual(before)
    expect(existsSync(credentials())).toBe(false)
    expect(git(path.join(dirs(), "s-2", "infra"), "rev-parse", "HEAD")).toBe(commit)
    expect(log).toEqual([
      `Runbooks deleted the sign-in files an earlier version saved in ${credentials()}.`,
    ])
  })

  it("names no file in the log, since a session's folder may hold secrets", async () => {
    writeEarlier()

    await start(press(0))

    expect(log.join("\n")).not.toMatch(/sessions\.db|terraform|msal_token|azureProfile|main\.tf/u)
  })

  it("leaves what is beside v0 as it is", async () => {
    writeEarlier()
    write(path.join(userData, "v1", "sessions", "sessions.db"), "new")
    write(path.join(userData, "settings.json"), "{}")
    for (const sibling of ["v0-backup", "v01", "xv0"])
      write(path.join(userData, sibling, "sessions", "credentials", "kept.txt"), sibling)
    const beside = () =>
      Object.entries(contentsOf(userData)).filter(
        ([name]) => name !== "v0" && !name.startsWith(`v0${path.sep}`) && !name.startsWith("v1"),
      )
    const before = beside()

    await start()

    expect(beside()).toEqual(before)
    expect(readFileSync(path.join(userData, "v1", "sessions", "sessions.db"), "utf8")).toBe("new")
  })

  describe("behind a link", () => {
    const levels = [
      ["the user data folder", []],
      ["v0", ["v0"]],
      ["v0/sessions", ["v0", "sessions"]],
      ["sessions/credentials", ["v0", "sessions", "credentials"]],
    ] as const

    it.each(levels)("deletes nothing when %s is a link", async (_name, parts) => {
      writeEarlier()
      const level = path.join(userData, ...parts)
      const moved = path.join(scratch, "moved")
      renameSync(level, moved)
      symlinkSync(moved, level, "dir")
      const before = contentsOf(moved)

      await start()

      expect(contentsOf(moved)).toEqual(expect.objectContaining(before))
      expect(lstatSync(level).isSymbolicLink()).toBe(true)
      expect(log).toEqual([
        `Runbooks left an earlier version's sign-in files alone: ${level} is a link.`,
      ])
    })

    it("deletes nothing when the user data folder is a link and its path ends in a slash", async () => {
      writeEarlier()
      const moved = path.join(scratch, "moved")
      renameSync(userData, moved)
      symlinkSync(moved, userData, "dir")
      const before = contentsOf(moved)

      await start({ userData: `${userData}${path.sep}` })

      expect(contentsOf(moved)).toEqual(expect.objectContaining(before))
      expect(lstatSync(userData).isSymbolicLink()).toBe(true)
      expect(log).toEqual([
        `Runbooks left an earlier version's sign-in files alone: ${userData} is a link.`,
      ])
    })

    it("removes a link inside a sign-in folder, not what it leads to", async () => {
      writeEarlier()
      const outside = path.join(scratch, "outside")
      write(path.join(outside, "kept.txt"), "kept")
      symlinkSync(outside, path.join(credentials(), "s-1", "outside"), "dir")
      symlinkSync(path.join(outside, "kept.txt"), path.join(credentials(), "s-2", "file"), "file")

      await start()

      expect(existsSync(credentials())).toBe(false)
      expect(readFileSync(path.join(outside, "kept.txt"), "utf8")).toBe("kept")
    })
  })

  it.each([
    ["v0", ["v0"]],
    ["v0/sessions", ["v0", "sessions"]],
    ["sessions/credentials", ["v0", "sessions", "credentials"]],
  ])("leaves %s when it is a file", async (_name, parts) => {
    const level = path.join(userData, ...parts)
    write(level, "not a folder")

    await start()

    expect(readFileSync(level, "utf8")).toBe("not a folder")
    expect(asked).toEqual([])
    expect(log).toEqual([
      `Runbooks left an earlier version's sign-in files alone: ${level} is not a folder.`,
    ])
  })

  describe("in an app that isn't packaged", () => {
    it.each([
      ["Electron says so", { isPackaged: false }],
      // Electron answers isPackaged true for an app started from a file when ELECTRON_FORCE_IS_PACKAGED is set.
      ["it runs from a folder", { appPath: path.join("/work", "runbooks") }],
      ["it runs from its build", { appPath: path.join("/work", "runbooks", "app-out", "main") }],
      ["it runs from the unpacked archive", { appPath: `${PACKAGED_APP_PATH}.unpacked` }],
      ["it names no path", { appPath: "" }],
    ])("does nothing, and waits for no load, when %s", async (_name, run) => {
      writeEarlier()
      const before = contentsOf(userData)

      await start({ ...run, loaded: Effect.never })

      expect(contentsOf(userData)).toEqual(before)
      expect(asked).toEqual([])
      expect(log).toEqual([])
    })
  })

  it("names the archive electron-builder makes: its config in package.json doesn't turn asar off", () => {
    const Config = Schema.Struct({
      build: Schema.Struct({ asar: Schema.optionalKey(Schema.Unknown) }),
    })
    const { build } = Schema.decodeUnknownSync(Config)(
      JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../../../../package.json"), "utf8"),
      ),
    )

    expect(build.asar).not.toBe(false)
  })

  it("does nothing until the page's first load has finished", async () => {
    writeEarlier()

    const during = await Effect.runPromise(
      Effect.gen(function* () {
        const loaded = yield* Deferred.make<boolean>()
        const running = yield* Effect.forkChild(keeping({ loaded: Deferred.await(loaded) }))
        yield* Effect.sleep("100 millis")
        const seen = { signIns: existsSync(credentials()), asked: asked.length, log: [...log] }
        yield* Deferred.succeed(loaded, true)
        yield* Fiber.join(running)
        return seen
      }).pipe(Effect.provide(NodeFileSystemLive)),
    )

    expect(during).toEqual({ signIns: true, asked: 0, log: [] })
    expect(existsSync(credentials())).toBe(false)
    expect(asked).toHaveLength(1)
  })

  it("does nothing when the page didn't load, and does both at the next start", async () => {
    writeEarlier()
    const before = contentsOf(userData)

    await start({ loaded: Effect.succeed(false) })

    expect(contentsOf(userData)).toEqual(before)
    expect(asked).toEqual([])
    expect(log).toEqual([])

    await start()

    expect(existsSync(credentials())).toBe(false)
    expect(asked).toHaveLength(1)
  })

  it("leaves the sessions, logs one line and tries again when the sign-ins can't be deleted", async () => {
    writeEarlier()
    const before = contentsOf(v0())
    const refusing = fileSystemWith(() => ({
      rm: (target) =>
        Effect.fail(
          new FileWriteError({
            path: target,
            cause: Object.assign(new Error(`unlink '${target}/s-1/azure/msal_token_cache.json'`), {
              code: "EACCES",
            }),
          }),
        ),
    }))

    await start({}, refusing)

    expect(contentsOf(v0())).toEqual(before)
    expect(log).toEqual([
      `Runbooks could not delete the sign-in files an earlier version saved in ${credentials()} (EACCES). It tries again at the next start.`,
    ])

    await start()

    expect(existsSync(credentials())).toBe(false)
    expect(asked).toHaveLength(1)
  })

  it.skipIf(process.getuid?.() === 0)(
    "keeps the sessions and says once where they are while a sign-in folder can't be emptied",
    async () => {
      writeEarlier()
      const before = keptIn()
      const locked = path.join(credentials(), "s-1", "azure")
      chmodSync(locked, 0o500)

      try {
        await start()

        expect(existsSync(path.join(locked, "msal_token_cache.json"))).toBe(true)
        expect(keptIn()).toEqual(before)
        expect(asked).toHaveLength(1)
        expect(log).toHaveLength(1)
        expect(log[0]).toContain("could not delete the sign-in files")
      } finally {
        chmodSync(locked, 0o700)
      }
      await start()

      expect(existsSync(credentials())).toBe(false)
      expect(keptIn()).toEqual(before)
      expect(asked).toHaveLength(1)
    },
  )

  describe("the message that says where they are", () => {
    it("names the full path of the sessions' folder, with a button that opens it", async () => {
      writeEarlier()

      await start(press(0))

      expect(asked).toEqual([
        {
          type: "info",
          message: "Sessions saved by an earlier version don't open in this one",
          detail: `Their folders are kept, with any repositories cloned into them, in this folder:\n${dirs()}\n\nYou can delete the v0 folder that holds them when you no longer need it.`,
          buttons: ["Open Folder", "Close"],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        },
      ])
      expect(opened).toEqual([dirs()])
    })

    it("writes a character a reader doesn't see in the path as its code point", async () => {
      userData = path.join(scratch, "run\u202ebooks")
      writeSessions()

      await start(press(0))

      expect(asked[0]?.detail).toContain(path.join(scratch, "run[U+202E]books", "v0"))
      expect(opened).toEqual([dirs()])
    })

    it("opens nothing when it is closed", async () => {
      writeEarlier()

      await start(press(1))

      expect(opened).toEqual([])
      expect(existsSync(record())).toBe(true)
    })

    it("shows once, and writes nothing in v0", async () => {
      writeSessions()
      const before = contentsOf(v0())

      await start(press(0))
      await start(press(0))

      expect(asked).toHaveLength(1)
      expect(opened).toEqual([dirs()])
      expect(contentsOf(v0())).toEqual(before)
    })

    it("shows on a v0 that never had sign-ins", async () => {
      writeSessions()

      await start()

      expect(asked).toHaveLength(1)
      expect(log).toEqual([])
    })

    it.each([
      ["there is no v0", () => {}],
      ["there is no folder of sessions", () => mkdirSync(v0())],
      ["the folder of sessions is empty", () => mkdirSync(dirs(), { recursive: true })],
      ["it holds only a file", () => write(path.join(dirs(), "stray"), "x")],
    ])(
      "shows nothing and records nothing when %s, and shows once a session is there",
      async (_name, arrange) => {
        arrange()

        await start()

        expect(asked).toEqual([])
        expect(existsSync(record())).toBe(false)
        expect(log).toEqual([])

        mkdirSync(path.join(dirs(), "s-1"), { recursive: true })
        await start()

        expect(asked).toHaveLength(1)
      },
    )

    it.skipIf(process.getuid?.() === 0)(
      "logs a folder of sessions it can't read, and records nothing",
      async () => {
        writeSessions()
        chmodSync(dirs(), 0o000)

        try {
          await start()
        } finally {
          chmodSync(dirs(), 0o700)
        }

        expect(asked).toEqual([])
        expect(existsSync(record())).toBe(false)
        expect(log).toEqual([`Runbooks could not read ${dirs()} (EACCES).`])
      },
    )

    it.each([
      ["the window is gone", () => Promise.resolve(undefined), 0],
      ["the box is rejected", () => Promise.reject(new Error("no window")), 1],
    ])("records nothing when %s, and shows at the next start", async (_name, answer, lines) => {
      writeSessions()

      await start({ answer })

      expect(existsSync(record())).toBe(false)
      expect(opened).toEqual([])
      expect(log).toHaveLength(lines)

      await start()

      expect(asked).toHaveLength(2)
      expect(existsSync(record())).toBe(true)
    })

    it("records nothing when the app quits while it is up, and shows at the next start", async () => {
      writeSessions()

      await Effect.runPromise(
        Effect.gen(function* () {
          const up = yield* Deferred.make<void>()
          const running = yield* Effect.forkChild(
            keeping({
              answer: () => {
                Deferred.doneUnsafe(up, Effect.void)
                return new Promise(() => {})
              },
            }),
          )
          yield* Deferred.await(up)
          yield* Fiber.interrupt(running)
        }).pipe(Effect.provide(NodeFileSystemLive)),
      )

      expect(existsSync(record())).toBe(false)
      await start()
      expect(asked).toHaveLength(2)
    })

    it("still records it when the app quits just after the answer", async () => {
      writeSessions()
      let writing = () => {}
      const started = new Promise<void>((resolve) => {
        writing = resolve
      })
      const slow = fileSystemWith((real) => ({
        writeFile: (file, content, options) =>
          Effect.sync(writing).pipe(
            Effect.andThen(Effect.sleep("100 millis")),
            Effect.andThen(real.writeFile(file, content, options)),
          ),
      }))

      await Effect.runPromise(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(keeping())
          yield* Effect.promise(() => started)
          yield* Fiber.interrupt(running)
        }).pipe(Effect.provide(slow)),
      )

      expect(existsSync(record())).toBe(true)
    })

    it("still opens the folder when it can't be recorded", async () => {
      writeSessions()
      write(path.join(userData, "v1"), "not a folder")

      await start(press(0))

      expect(opened).toEqual([dirs()])
      expect(log).toHaveLength(1)
      expect(log[0]).toContain(`could not record in ${path.join(userData, "v1")}`)
    })

    it("shows only once the sign-ins are deleted, so quitting while it is up keeps none", async () => {
      writeEarlier()
      const signIns: boolean[] = []

      await start({
        answer: () => {
          signIns.push(existsSync(credentials()))
          return Promise.resolve(1)
        },
      })

      expect(signIns).toEqual([false])
    })

    it("is recorded by the time the folder opens, in a folder only the person can read", async () => {
      writeSessions()
      const modes: number[] = []
      const looking = FolderOpener.of({
        ...FolderOpener.none,
        open: () =>
          Effect.sync(() => {
            if (existsSync(record())) modes.push(statSync(path.dirname(record())).mode & 0o777)
          }),
      })

      await start({ ...press(0), folderOpener: looking })

      expect(modes).toEqual([0o700])
    })

    it("logs why the folder could not be opened", async () => {
      writeSessions()
      const failing = FolderOpener.of({
        ...FolderOpener.none,
        open: () => Effect.fail(new OpenFolderError({ message: "No file manager." })),
      })

      await start({ ...press(0), folderOpener: failing })

      expect(log).toEqual(["No file manager."])
    })

    it("doesn't make the folder again when it is gone by the time of the click", async () => {
      writeSessions()

      await start({
        answer: () => {
          renameSync(v0(), path.join(scratch, "moved"))
          return Promise.resolve(0)
        },
      })

      expect(opened).toEqual([])
      expect(existsSync(v0())).toBe(false)
      expect(log).toEqual([`Runbooks did not open ${dirs()}: it is no longer there.`])
    })
  })
})
