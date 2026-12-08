import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { appEngine } from "../engine.ts"
import {
  followWindowColors,
  serveTheme,
  TITLE_BAR_HEIGHT,
  WINDOW_COLORS,
  windowFrame,
} from "./theme.ts"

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

const DARK = { shouldUseDarkColors: true }
const LIGHT = { shouldUseDarkColors: false }

describe("the window's frame", () => {
  it("is today's colors: the background before the page paints, and the controls' on Windows and Linux", () => {
    expect(WINDOW_COLORS).toEqual({
      light: { color: "#FAF9F5", symbolColor: "#6B7280" },
      dark: { color: "#1F1F1F", symbolColor: "#9CA3AF" },
    })
    expect(TITLE_BAR_HEIGHT).toBe(64)
  })

  it("is none on macOS, the traffic lights inset in the page's header, on the theme's background", () => {
    expect(windowFrame("darwin", DARK)).toEqual({
      titleBarStyle: "hiddenInset",
      backgroundColor: "#1F1F1F",
    })
    expect(windowFrame("darwin", LIGHT)).toEqual({
      titleBarStyle: "hiddenInset",
      backgroundColor: "#FAF9F5",
    })
  })

  it("is none on Windows and Linux, the controls drawn over the header's right end in the theme's colors", () => {
    for (const platform of ["win32", "linux"] as const) {
      expect(windowFrame(platform, DARK)).toEqual({
        titleBarStyle: "hidden",
        titleBarOverlay: { color: "#1F1F1F", symbolColor: "#9CA3AF", height: 64 },
        backgroundColor: "#1F1F1F",
      })
      expect(windowFrame(platform, LIGHT)).toEqual({
        titleBarStyle: "hidden",
        titleBarOverlay: { color: "#FAF9F5", symbolColor: "#6B7280", height: 64 },
        backgroundColor: "#FAF9F5",
      })
    }
  })
})

/** A window and a native theme that record what is asked of them, as Electron's would do it. */
function standIns() {
  const asked: Array<readonly [string, unknown]> = []
  const updated = new Set<() => void>()
  const closed: Array<() => void> = []
  const nativeTheme = {
    shouldUseDarkColors: false,
    on: (_event: "updated", listener: () => void) => {
      updated.add(listener)
      return nativeTheme
    },
    off: (_event: "updated", listener: () => void) => {
      updated.delete(listener)
      return nativeTheme
    },
  }
  const window = {
    setBackgroundColor: (color: string) => void asked.push(["background", color]),
    setTitleBarOverlay: (options: unknown) => void asked.push(["overlay", options]),
    once: (_event: "closed", listener: () => void) => {
      closed.push(listener)
      return window
    },
  }
  const change = (dark: boolean) => {
    nativeTheme.shouldUseDarkColors = dark
    for (const listener of updated) listener()
  }
  const close = () => {
    for (const listener of closed.splice(0)) listener()
  }
  return { asked, nativeTheme, window, change, close, listening: () => updated.size }
}

describe("the window's colors", () => {
  it("follow each change of the theme on Windows and Linux: the background and the controls", () => {
    for (const platform of ["win32", "linux"] as const) {
      const { asked, nativeTheme, window, change } = standIns()
      followWindowColors(window, nativeTheme, platform)
      change(true)
      change(false)
      expect(asked).toEqual([
        ["background", "#1F1F1F"],
        ["overlay", { color: "#1F1F1F", symbolColor: "#9CA3AF", height: 64 }],
        ["background", "#FAF9F5"],
        ["overlay", { color: "#FAF9F5", symbolColor: "#6B7280", height: 64 }],
      ])
    }
  })

  it("follow each change of the theme on macOS: the background, with no controls to recolor", () => {
    const { asked, nativeTheme, window, change } = standIns()
    followWindowColors(window, nativeTheme, "darwin")
    change(true)
    expect(asked).toEqual([["background", "#1F1F1F"]])
  })

  it("stop following once the window closes", () => {
    const { asked, nativeTheme, window, change, close, listening } = standIns()
    followWindowColors(window, nativeTheme, "linux")
    expect(listening()).toBe(1)
    close()
    expect(listening()).toBe(0)
    change(true)
    expect(asked).toEqual([])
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
            previewParserWorker: "/app/main/previewParserWorker.js",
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
