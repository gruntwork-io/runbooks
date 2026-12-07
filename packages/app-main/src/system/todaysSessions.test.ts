import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { FileWriteError } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { removeTodaysSessions } from "./todaysSessions.ts"

// What the app does with the folder the earlier version kept its saved
// sessions in, `v0` in the user data folder, on a packaged app's launch. Each
// test works in a scratch folder of its own, which holds the user data
// folder and a stand-in for the person's home folder, and sets HOME there
// for its length: nothing it removes, or must not, is a real folder's.

let scratch = ""
let userData = ""
let home = ""
let log: string[] = []
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-todays-sessions-1-")))
  userData = path.join(scratch, "runbooks")
  home = path.join(scratch, "home")
  mkdirSync(userData)
  mkdirSync(path.join(home, "Documents"), { recursive: true })
  writeFileSync(path.join(home, "Documents", "notes.txt"), "mine\n")
  for (const name of ["HOME", "USERPROFILE"]) {
    saved[name] = process.env[name]
    process.env[name] = home
  }
  log = []
})

afterEach(() => {
  for (const name of ["HOME", "USERPROFILE"]) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  rmSync(scratch, { recursive: true, force: true })
})

const v0 = () => path.join(userData, "v0")

/** The start of a path below v0. The scratch folder's own name, which holds `s-1`, never has it. */
const inside = () => `${v0()}${path.sep}`

/** What today's app keeps: a database, a folder of files for each session, and its sign-ins' folders. */
function writeTodaysSessions(): void {
  const sessions = path.join(v0(), "sessions")
  mkdirSync(path.join(sessions, "db"), { recursive: true })
  writeFileSync(path.join(sessions, "db", "sessions.db"), "sqlite")
  mkdirSync(path.join(sessions, "dirs", "s-1"), { recursive: true })
  writeFileSync(path.join(sessions, "dirs", "s-1", "terraform.tfvars"), "token = 1\n")
  mkdirSync(path.join(sessions, "credentials", "s-1", "azure"), { recursive: true })
  writeFileSync(path.join(sessions, "credentials", "s-1", "azure", "msal_token_cache.json"), "{}")
}

/** The files and folders under `folder`, relative, links not followed. */
function listing(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).sort()
}

const record = (line: string) => void log.push(line)

/** Where a packaged app's code is: the `app.asar` electron-builder makes, which `app.getAppPath()` names. */
const PACKAGED_APP_PATH = path.join(
  "/Applications",
  "Runbooks.app",
  "Contents",
  "Resources",
  "app.asar",
)

const removeIn = (options: {
  readonly isPackaged: boolean
  readonly appPath?: string
  readonly userData?: string
  readonly loaded?: Effect.Effect<void>
}) =>
  Effect.runPromise(
    removeTodaysSessions({
      userData,
      appPath: PACKAGED_APP_PATH,
      loaded: Effect.void,
      log: record,
      ...options,
    }).pipe(Effect.provide(NodeFileSystemLive)),
  )

describe("removing the earlier version's saved sessions", () => {
  it("removes v0 and everything in it from a packaged app's user data folder, and logs its path once", async () => {
    writeTodaysSessions()

    const outcome = await removeIn({ isPackaged: true })

    expect(outcome).toEqual({ _tag: "Removed", folder: v0() })
    expect(existsSync(v0())).toBe(false)
    expect(log).toHaveLength(1)
    expect(log[0]).toContain(v0())
  })

  it("names no file in the log, since a session's folder may hold secrets", async () => {
    writeTodaysSessions()

    await removeIn({ isPackaged: true })

    expect(log.join("\n")).not.toContain(inside())
    expect(log.join("\n")).not.toMatch(/sessions\.db|terraform|msal_token/u)
  })

  it("leaves what is beside it: v1, a sibling that only starts with v0, and the settings", async () => {
    writeTodaysSessions()
    mkdirSync(path.join(userData, "v1", "sessions"), { recursive: true })
    writeFileSync(path.join(userData, "v1", "sessions", "sessions.db"), "new")
    for (const sibling of ["v0-backup", "v01", "xv0"]) {
      mkdirSync(path.join(userData, sibling))
      writeFileSync(path.join(userData, sibling, "kept.txt"), sibling)
    }
    writeFileSync(path.join(userData, "settings.json"), "{}")
    const besideV0 = () =>
      listing(userData).filter((entry) => entry !== "v0" && !entry.startsWith(`v0${path.sep}`))
    const before = besideV0()
    expect(before).toContain("v0-backup")

    await removeIn({ isPackaged: true })

    expect(existsSync(v0())).toBe(false)
    expect(besideV0()).toEqual(before)
    expect(readFileSync(path.join(userData, "v0-backup", "kept.txt"), "utf8")).toBe("v0-backup")
  })

  it("keeps v0 as it is when the app is not packaged, and logs nothing", async () => {
    writeTodaysSessions()
    const before = listing(v0())

    const outcome = await removeIn({ isPackaged: false })

    expect(outcome).toEqual({ _tag: "NotPackaged" })
    expect(listing(v0())).toEqual(before)
    expect(readFileSync(path.join(v0(), "sessions", "db", "sessions.db"), "utf8")).toBe("sqlite")
    expect(log).toEqual([])
  })

  // Electron answers isPackaged true for an app started from a file when
  // ELECTRON_FORCE_IS_PACKAGED is set. That app runs from a folder, or from an
  // archive that isn't the one electron-builder makes.
  it("keeps v0 as it is when Electron says the app is packaged but it doesn't run from an app.asar", async () => {
    writeTodaysSessions()
    const before = listing(v0())

    for (const appPath of [
      path.join("/work", "runbooks"),
      path.join("/work", "runbooks", "app-out", "main"),
      path.join("/Applications", "Runbooks.app", "Contents", "Resources", "app.asar.unpacked"),
      "",
    ]) {
      const outcome = await removeIn({ isPackaged: true, appPath })

      expect(outcome).toEqual({ _tag: "NotPackaged" })
      expect(listing(v0())).toEqual(before)
    }
    expect(log).toEqual([])
  })

  it("keeps v0 as it is when the app runs from an app.asar but Electron says it isn't packaged", async () => {
    writeTodaysSessions()
    const before = listing(v0())

    const outcome = await removeIn({ isPackaged: false, appPath: PACKAGED_APP_PATH })

    expect(outcome).toEqual({ _tag: "NotPackaged" })
    expect(listing(v0())).toEqual(before)
    expect(log).toEqual([])
  })

  // The removal fills the pool the other async file reads of main wait in, so
  // it starts once the window's first page has loaded, not as the engine starts.
  it("leaves v0 until the window's first load has finished, then removes it", async () => {
    writeTodaysSessions()

    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const loaded = yield* Deferred.make<void>()
        const removing = yield* Effect.forkChild(
          removeTodaysSessions({
            userData,
            isPackaged: true,
            appPath: PACKAGED_APP_PATH,
            loaded: Deferred.await(loaded),
            log: record,
          }),
        )
        yield* Effect.sleep("100 millis")
        const during = { there: existsSync(v0()), logged: [...log] }
        yield* Deferred.succeed(loaded, undefined)
        const done = yield* Fiber.join(removing)
        return { during, after: existsSync(v0()), outcome: done }
      }).pipe(Effect.provide(NodeFileSystemLive)),
    )

    expect(seen.during).toEqual({ there: true, logged: [] })
    expect(seen.after).toBe(false)
    expect(seen.outcome).toEqual({ _tag: "Removed", folder: v0() })
  })

  it("leaves v0, and holds up nothing, while the first load never finishes", async () => {
    writeTodaysSessions()
    const before = listing(v0())

    const waiting = await Effect.runPromise(
      Effect.gen(function* () {
        const removing = yield* Effect.forkChild(
          removeTodaysSessions({
            userData,
            isPackaged: true,
            appPath: PACKAGED_APP_PATH,
            loaded: Effect.never,
            log: record,
          }),
        )
        // The fork returned, so what starts the launch's next step goes on while it waits.
        yield* Effect.sleep("100 millis")
        const poll = yield* Fiber.await(removing).pipe(Effect.timeoutOption("1 millis"))
        yield* Fiber.interrupt(removing)
        return poll._tag === "None"
      }).pipe(Effect.provide(NodeFileSystemLive)),
    )

    expect(waiting).toBe(true)
    expect(listing(v0())).toEqual(before)
    expect(log).toEqual([])
  })

  it("doesn't wait for the load when the app isn't packaged", async () => {
    writeTodaysSessions()

    const outcome = await removeIn({ isPackaged: false, loaded: Effect.never })

    expect(outcome).toEqual({ _tag: "NotPackaged" })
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

    // electron-builder packs the app's code into app.asar unless `asar` is false.
    expect(build.asar).not.toBe(false)
  })

  it("does nothing, and logs nothing, when there is no v0, and again on the launch after one that removed it", async () => {
    expect(await removeIn({ isPackaged: true })).toEqual({ _tag: "Absent" })

    writeTodaysSessions()
    await removeIn({ isPackaged: true })
    log = []

    expect(await removeIn({ isPackaged: true })).toEqual({ _tag: "Absent" })
    expect(log).toEqual([])
  })

  it("does nothing when there is no user data folder yet", async () => {
    const outcome = await removeIn({ isPackaged: true, userData: path.join(scratch, "not-made") })

    expect(outcome).toEqual({ _tag: "Absent" })
    expect(log).toEqual([])
  })

  it("removes a link inside v0 and not what it leads to", async () => {
    writeTodaysSessions()
    symlinkSync(home, path.join(v0(), "sessions", "dirs", "s-1", "home"), "dir")
    symlinkSync(
      path.join(home, "Documents", "notes.txt"),
      path.join(v0(), "sessions", "dirs", "s-1", "notes"),
      "file",
    )

    await removeIn({ isPackaged: true })

    expect(existsSync(v0())).toBe(false)
    expect(readFileSync(path.join(home, "Documents", "notes.txt"), "utf8")).toBe("mine\n")
  })

  it("removes v0 when it is a link to a home folder, the link only", async () => {
    symlinkSync(home, v0(), "dir")

    const outcome = await removeIn({ isPackaged: true })

    expect(outcome).toEqual({ _tag: "Removed", folder: v0() })
    expect(() => lstatSync(v0())).toThrow()
    expect(readFileSync(path.join(home, "Documents", "notes.txt"), "utf8")).toBe("mine\n")
  })

  it("removes v0 when it is a link to nothing", async () => {
    symlinkSync(path.join(scratch, "gone"), v0(), "dir")

    const outcome = await removeIn({ isPackaged: true })

    expect(outcome).toEqual({ _tag: "Removed", folder: v0() })
    expect(() => lstatSync(v0())).toThrow()
  })

  it("leaves v0 alone when it leads to the user data folder itself, and says so", async () => {
    writeFileSync(path.join(userData, "settings.json"), "{}")
    symlinkSync(userData, v0(), "dir")

    const outcome = await removeIn({ isPackaged: true })

    expect(outcome).toMatchObject({ _tag: "Refused", why: "LeadsToUserData" })
    expect(lstatSync(v0()).isSymbolicLink()).toBe(true)
    expect(readFileSync(path.join(userData, "settings.json"), "utf8")).toBe("{}")
    expect(log).toHaveLength(1)
    expect(log[0]).toContain(v0())
  })

  it("leaves everything alone when the user data folder is itself a link, and says so", async () => {
    const real = path.join(home, "Library")
    mkdirSync(path.join(real, "v0", "sessions"), { recursive: true })
    writeFileSync(path.join(real, "v0", "sessions", "kept.txt"), "kept")
    const linked = path.join(scratch, "linked")
    symlinkSync(real, linked, "dir")

    const outcome = await removeIn({ isPackaged: true, userData: linked })

    expect(outcome).toMatchObject({ _tag: "Refused", why: "UserDataIsALink" })
    expect(readFileSync(path.join(real, "v0", "sessions", "kept.txt"), "utf8")).toBe("kept")
    expect(log).toHaveLength(1)
    expect(log[0]).toContain(linked)
  })

  it("leaves a v0 that is a file", async () => {
    writeFileSync(v0(), "not a folder")

    const outcome = await removeIn({ isPackaged: true })

    expect(outcome).toMatchObject({ _tag: "Refused", why: "NotAFolder" })
    expect(readFileSync(v0(), "utf8")).toBe("not a folder")
  })

  it("logs the path and the error's code, no file name, and goes on when the removal fails", async () => {
    writeTodaysSessions()
    // A removal the OS refuses, as a read-only folder does, with the file in its message.
    const refusing = Layer.effect(
      FileSystem,
      Effect.gen(function* () {
        const real = yield* FileSystem
        return FileSystem.of({
          ...real,
          rm: (target) =>
            Effect.fail(
              new FileWriteError({
                path: target,
                cause: Object.assign(
                  new Error(
                    `EACCES: permission denied, unlink '${v0()}/sessions/dirs/s-1/terraform.tfvars'`,
                  ),
                  { code: "EACCES" },
                ),
              }),
            ),
        })
      }),
    ).pipe(Layer.provide(NodeFileSystemLive))

    const outcome = await Effect.runPromise(
      removeTodaysSessions({
        userData,
        isPackaged: true,
        appPath: PACKAGED_APP_PATH,
        loaded: Effect.void,
        log: record,
      }).pipe(Effect.provide(refusing)),
    )

    expect(outcome).toEqual({ _tag: "Failed", folder: v0(), code: "EACCES" })
    expect(log).toHaveLength(1)
    expect(log[0]).toContain(v0())
    expect(log[0]).toContain("EACCES")
    expect(log[0]).not.toContain(inside())
    expect(log[0]).not.toMatch(/terraform/u)
    // What it could not remove is still there, for the next launch.
    expect(existsSync(path.join(v0(), "sessions", "dirs", "s-1", "terraform.tfvars"))).toBe(true)
  })
})
