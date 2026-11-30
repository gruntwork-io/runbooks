import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Fiber } from "effect"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

const restore = installDom()
afterAll(restore)
const { applyTheme, followTheme } = await import("./colorScheme.ts")

/** A media query whose match the test sets, as the OS's color scheme changes it. */
function query(matches: boolean) {
  // The window's own EventTarget, whose events are the window's Event.
  const target = document.createElement("div")
  const media = {
    matches,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    set(next: boolean) {
      media.matches = next
      target.dispatchEvent(new Event("change"))
    },
  }
  return media
}

const isDark = (root: Element) => root.classList.contains("dark")

describe("a theme", () => {
  it("dark draws dark, and light draws light, whatever the OS's color scheme", () => {
    const root = document.createElement("html")
    const os = query(false)
    applyTheme(root, "dark", os)
    expect(isDark(root)).toBe(true)
    os.set(true)
    applyTheme(root, "light", os)
    expect(isDark(root)).toBe(false)
    os.set(false)
    os.set(true)
    expect(isDark(root)).toBe(false)
  })

  it("system follows the OS's color scheme as it changes, until stopped", () => {
    const root = document.createElement("html")
    const os = query(true)
    const stop = applyTheme(root, "system", os)
    expect(isDark(root)).toBe(true)
    os.set(false)
    expect(isDark(root)).toBe(false)
    os.set(true)
    expect(isDark(root)).toBe(true)
    stop()
    os.set(false)
    expect(isDark(root)).toBe(true)
  })
})

/** The settings view main streams, with `theme`, as the engine encodes it. */
const view = (theme: string) => ({
  settings: {
    theme,
    instructionMode: false,
    runbookWidth: null,
    askAboutGeneratedFiles: true,
    caBundleFile: null,
    proxy: null,
    agentAccess: false,
    confirmAgentRuns: true,
    recentGitHubHosts: [],
    lastSelectedGitHubHost: null,
    recentGitLabHosts: [],
    lastSelectedGitLabHost: null,
    hiddenInRunbooks: [],
  },
  file: "/data/settings.json",
  problems: [],
})

/** Waits a turn at a time until `done`, as main's chunks arrive on later turns. */
const until = (done: () => boolean) =>
  Effect.gen(function* () {
    while (!done()) yield* Effect.sleep(1)
  })

describe("following the theme setting", () => {
  it("draws the system theme as it starts, before the settings answer, so the first paint is in the OS's colors", async () => {
    const root = document.createElement("html")
    const os = query(true)
    const main = fakeMain(() => undefined)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeEngineClient(main.bridge)
          const drawn: string[] = []
          // As main.tsx starts it: run at once, with nothing awaited first.
          const fiber = Effect.runFork(followTheme(client, root, os, () => drawn.push("drawn")))
          expect(isDark(root)).toBe(true)
          // It follows the OS until the settings name a theme, and has said nothing yet.
          os.set(false)
          expect(isDark(root)).toBe(false)
          os.set(true)
          expect(isDark(root)).toBe(true)
          expect(drawn).toEqual([])
          yield* Fiber.interrupt(fiber)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("draws the system theme until the settings arrive, then each theme they name, and says when the first is drawn", async () => {
    const root = document.createElement("html")
    const os = query(true)
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const main = fakeMain(() => undefined)
          const client = yield* makeEngineClient(main.bridge)
          const drawn: Array<boolean | string> = []
          const fiber = yield* Effect.forkScoped(
            followTheme(client, root, os, () => drawn.push(`drawn ${isDark(root)}`)),
          )
          yield* until(() => main.asked.some(({ tag }) => tag === "WatchSettings"))
          // The OS is dark, and the system theme is drawn before the settings name one.
          drawn.push(isDark(root))
          main.stream("WatchSettings", [view("light")])
          yield* until(() => drawn.length === 2)
          // Light stays light while the OS goes light and dark again.
          os.set(false)
          os.set(true)
          drawn.push(isDark(root))
          main.stream("WatchSettings", [view("dark")])
          yield* until(() => isDark(root))
          main.stream("WatchSettings", [view("system")])
          os.set(false)
          yield* until(() => !isDark(root))
          os.set(true)
          drawn.push(isDark(root))
          yield* Fiber.interrupt(fiber)
          // Stopped: the OS's changes no longer reach it.
          os.set(false)
          drawn.push(isDark(root))
          return drawn
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(seen).toEqual([true, "drawn false", false, true, true])
  })

  it("keeps the theme drawn last when the watch fails", async () => {
    const root = document.createElement("html")
    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const main = fakeMain(() => undefined)
          const client = yield* makeEngineClient(main.bridge)
          const fiber = yield* Effect.forkScoped(followTheme(client, root, query(false)))
          yield* until(() => main.asked.some(({ tag }) => tag === "WatchSettings"))
          main.stream("WatchSettings", [view("dark")])
          yield* until(() => isDark(root))
          main.end(
            "WatchSettings",
            fails({
              _tag: "Forbidden",
              command: "WatchSettings",
              origin: "agent",
              reason: "personOnly",
            }),
          )
          return yield* Fiber.await(fiber)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(exit._tag).toBe("Success")
    expect(isDark(root)).toBe(true)
  })

  it("draws the system theme, and says it is drawn, when the watch ends before naming one", async () => {
    const root = document.createElement("html")
    const drawn: boolean[] = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const main = fakeMain(() => undefined)
          const client = yield* makeEngineClient(main.bridge)
          const fiber = yield* Effect.forkScoped(
            followTheme(client, root, query(true), () => drawn.push(isDark(root))),
          )
          yield* until(() => main.asked.some(({ tag }) => tag === "WatchSettings"))
          main.end("WatchSettings")
          yield* Fiber.await(fiber)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(drawn).toEqual([true])
  })
})
