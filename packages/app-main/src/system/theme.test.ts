import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { appEngine } from "../engine.ts"
import { serveTheme, WINDOW_BACKGROUND, windowBackground } from "./theme.ts"

let folder: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-theme-")))
  mkdirSync(path.join(folder, "user data"))
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

/** Waits until `holds`, or fails after two seconds. */
const until = (holds: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 200 && !holds(); i++) await Bun.sleep(10)
  })

describe("the window's background before its page paints", () => {
  it("is today's dark or light, as the OS's colors are", () => {
    expect(windowBackground({ shouldUseDarkColors: true })).toBe(WINDOW_BACKGROUND.dark)
    expect(windowBackground({ shouldUseDarkColors: false })).toBe(WINDOW_BACKGROUND.light)
    expect(WINDOW_BACKGROUND).toEqual({ light: "#FAF9F5", dark: "#1F1F1F" })
  })
})

describe("the app's theme", () => {
  it("makes the theme setting Electron's themeSource, and follows each change", async () => {
    const nativeTheme: { themeSource: "light" | "dark" | "system" } = { themeSource: "light" }
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        yield* serveTheme(nativeTheme)
        // The default is the OS's own.
        yield* until(() => nativeTheme.themeSource === "system")
        const first = nativeTheme.themeSource
        yield* person.ChangeSettings({ changes: { theme: "dark" } })
        yield* until(() => nativeTheme.themeSource === "dark")
        const second = nativeTheme.themeSource
        yield* person.ChangeSettings({ changes: { theme: "light" } })
        yield* until(() => nativeTheme.themeSource === "light")
        return [first, second, nativeTheme.themeSource]
      }).pipe(
        Effect.scoped,
        Effect.provide(
          appEngine({
            systemTrust: unchangedSystemTrust,
            boilerplate: { path: "/app/resources/bin/boilerplate", whenMissing: "Reinstall." },
            boilerplateWasm: {
              folder: "/app/resources/wasm",
              whenMissing: "Reinstall.",
              worker: "/app/main/wasmWorker.js",
            },
            userData: path.join(folder, "user data"),
            legacySettings: path.join(folder, "user data"),
            appVersion: "0.31.0",
            processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
            packaged: true,
            plugins: {
              binDir: "/app/resources/bin",
              lockFile: "/app/resources/plugins.lock",
              whenMissing: "Reinstall.",
            },
            sessionCipher: testSessionCipher({ key: 1 }),
          }),
        ),
      ),
    )
    expect(seen).toEqual(["system", "dark", "light"])
  })
})
