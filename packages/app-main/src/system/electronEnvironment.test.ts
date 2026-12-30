import { afterEach, describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import { Environment } from "@runbooks/core/services/Environment"
import { collectOutput, ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import {
  handChildren,
  ProcessEnvironmentLive,
} from "@runbooks/platform-node/layers/ProcessEnvironment"
import { splitEnvironment } from "./electronEnvironment.ts"
import { makeLivePath } from "./shellEnvironment.ts"

afterEach(() => handChildren(undefined))

const LISTS = ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS"]

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin"

const cleaned = (name: string, value: string | undefined) => {
  const env: NodeJS.ProcessEnv = value === undefined ? {} : { [name]: value }
  const own = splitEnvironment("linux", env)
  expect(own).toEqual(value === undefined ? {} : { [name]: value })
  return env[name]
}

const whenNone = (name: string) => (name === "PATH" ? DEFAULT_PATH : undefined)

describe("the environment Electron's own children inherit", () => {
  describe.each(LISTS)("%s", (name) => {
    it.each([
      ["an empty entry at the start", ":/a:/b"],
      ["an empty entry in the middle", "/a::/b"],
      ["an empty entry at the end", "/a:/b:"],
      ["the current folder", "/a:.:/b"],
      ["a folder under the current one", "./x:/a:/b"],
      ["a folder written with a tilde", "/a:~/bin:/b"],
      ["a relative folder", "/a:/b:x/y"],
    ])("on Linux, loses %s", (_, value) => {
      expect(cleaned(name, value)).toBe("/a:/b")
    })

    it.each([
      ["only relative entries", ".:./x:~/bin:x/y"],
      ["an empty value", ""],
      ["no value", undefined],
    ])("on Linux, with %s", (_, value) => {
      expect(cleaned(name, value)).toBe(whenNone(name))
    })

    it("on Linux, keeps its text when there is nothing to take out", () => {
      expect(cleaned(name, "/c:/a:/c")).toBe("/c:/a:/c")
    })
  })

  describe.each(["XDG_DATA_HOME", "XDG_CONFIG_HOME"])("%s", (name) => {
    it.each([
      ["loses a relative folder", "share", undefined],
      ["loses a folder written with a tilde", "~/x", undefined],
      ["loses an empty value", "", undefined],
      ["keeps an absolute folder", "/home/dev/a:b", "/home/dev/a:b"],
      ["stays not set", undefined, undefined],
    ])("on Linux, %s", (_, value, left) => {
      expect(cleaned(name, value)).toBe(left)
    })
  })

  it("splits LD_LIBRARY_PATH on a semicolon too, as the loader does, and no other list", () => {
    expect(cleaned("LD_LIBRARY_PATH", "/a;.:/b;")).toBe("/a:/b")
    expect(cleaned("PATH", "/a;.:/b")).toBe("/a;.:/b")
    expect(cleaned("LD_LIBRARY_PATH", "/a;/b")).toBe("/a;/b")
  })

  it.each(["darwin", "win32"] as const)(
    "on %s, is the environment itself, unchanged",
    (platform) => {
      const env = { PATH: ".:/a:", LD_LIBRARY_PATH: "", XDG_DATA_HOME: "x" }
      expect(splitEnvironment(platform, env)).toBe(env)
      expect(env).toEqual({ PATH: ".:/a:", LD_LIBRARY_PATH: "", XDG_DATA_HOME: "x" })
    },
  )

  it("stays clean when PATH is read again from a login shell that has a relative entry", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:./tools" }
    const own = splitEnvironment("linux", env)
    const livePath = makeLivePath({
      platform: "linux",
      env: own,
      launched: { ...own },
      log: () => {},
      read: () => Promise.resolve({ shell: "/bin/sh", path: "/opt/new:.:bin" }),
    })
    await Effect.runPromise(livePath.freshPath)
    expect(env.PATH).toBe("/usr/bin")
    expect(own.PATH).toBe("/opt/new:.:bin:/usr/bin:./tools")
  })

  it("leaves the user's own with git, the plugins and every child started without an environment", async () => {
    splitEnvironment("linux", { PATH: "/usr/bin:./tools" })
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const environment = yield* Environment
        const spawner = yield* ProcessSpawner
        const child = yield* spawner.spawn(process.execPath, [
          "-e",
          "console.log(process.env.PATH)",
        ])
        const { stdout } = yield* collectOutput(child, 30_000)
        return {
          all: (yield* environment.getAll()).PATH,
          one: yield* environment.get("PATH"),
          child: stdout,
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(ProcessEnvironmentLive, ChildProcessSpawnerLive)),
      ),
    )
    expect(seen).toEqual({
      all: "/usr/bin:./tools",
      one: "/usr/bin:./tools",
      child: ["/usr/bin:./tools"],
    })
  })
})
