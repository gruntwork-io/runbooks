import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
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

const until = (holds: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 200 && !holds(); i++) await Bun.sleep(10)
  })

const DARK = { shouldUseDarkColors: true }
const LIGHT = { shouldUseDarkColors: false }

const css = readFileSync(new URL("../../../ui/src/theme.css", import.meta.url), "utf8")

/** The page's token as a hex color. Bun reads an hsl() color, not an oklch() one: here each is a gray. */
const tokenOf = (selector: string, token: string) => {
  const rule = css.slice(css.indexOf(`${selector} {`)).split("}")[0]!
  const written = new RegExp(`--${token}: ([^;]+);`).exec(rule)?.[1] ?? ""
  const lightness = /^oklch\(([\d.]+) 0 0\)$/.exec(written)?.[1]
  if (lightness === undefined) return Bun.color(written, "HEX")
  const linear = Number(lightness) ** 3
  const encoded = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055
  const level = Math.round(encoded * 255)
  return Bun.color([level, level, level], "HEX")
}

describe("the window's frame", () => {
  it("has the page's background and its header's text color in light and dark, with a title bar 64 high", () => {
    for (const [colors, selector] of [
      [WINDOW_COLORS.light, ":root"],
      [WINDOW_COLORS.dark, ".dark"],
    ] as const) {
      expect<Record<string, string | null | undefined>>({ ...colors }).toEqual({
        color: tokenOf(selector, "bg-default"),
        symbolColor: tokenOf(selector, "muted-foreground"),
      })
    }
    expect(TITLE_BAR_HEIGHT).toBe(64)
  })

  it("is none on macOS, the traffic lights inset in the page's header, on the theme's background", () => {
    expect(windowFrame("darwin", DARK)).toEqual({
      titleBarStyle: "hiddenInset",
      backgroundColor: WINDOW_COLORS.dark.color,
    })
    expect(windowFrame("darwin", LIGHT)).toEqual({
      titleBarStyle: "hiddenInset",
      backgroundColor: WINDOW_COLORS.light.color,
    })
  })

  it("is none on Windows and Linux, the controls drawn over the header's right end in the theme's colors", () => {
    for (const platform of ["win32", "linux"] as const) {
      expect(windowFrame(platform, DARK)).toEqual({
        titleBarStyle: "hidden",
        titleBarOverlay: { ...WINDOW_COLORS.dark, height: 64 },
        backgroundColor: WINDOW_COLORS.dark.color,
      })
      expect(windowFrame(platform, LIGHT)).toEqual({
        titleBarStyle: "hidden",
        titleBarOverlay: { ...WINDOW_COLORS.light, height: 64 },
        backgroundColor: WINDOW_COLORS.light.color,
      })
    }
  })
})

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
        ["background", WINDOW_COLORS.dark.color],
        ["overlay", { ...WINDOW_COLORS.dark, height: 64 }],
        ["background", WINDOW_COLORS.light.color],
        ["overlay", { ...WINDOW_COLORS.light, height: 64 }],
      ])
    }
  })

  it("follow each change of the theme on macOS: the background, with no controls to recolor", () => {
    const { asked, nativeTheme, window, change } = standIns()
    followWindowColors(window, nativeTheme, "darwin")
    change(true)
    expect(asked).toEqual([["background", WINDOW_COLORS.dark.color]])
  })

  it("keep the controls as high as the header at a zoom below 100%, through a change of theme", () => {
    const { asked, nativeTheme, window, change } = standIns()
    const resized = followWindowColors(window, nativeTheme, "win32")
    resized(2)
    resized(1)
    expect(asked).toEqual([])
    const heights = () =>
      asked.flatMap(([what, options]) =>
        what === "overlay" ? [(options as { height: number }).height] : [],
      )
    resized(1.2 ** -3.5)
    change(true)
    resized(1)
    expect(heights()).toEqual([34, 34, 64])
  })

  it("leave macOS, which has no controls to size, alone at a zoom", () => {
    const { asked, nativeTheme, window } = standIns()
    followWindowColors(window, nativeTheme, "darwin")(0.5)
    expect(asked).toEqual([])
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
            watch: "off",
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
