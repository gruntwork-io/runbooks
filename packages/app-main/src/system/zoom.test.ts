import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { appEngine } from "../engine.ts"
import { makeZoom, MAX_ZOOM, MIN_ZOOM, type Zoom, type ZoomedWindow } from "./zoom.ts"

let folder: string
let settingsFile: string
beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), "runbooks-zoom-"))
  mkdirSync(path.join(folder, "user data"))
  settingsFile = path.join(folder, "user data", "settings.json")
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

const engine = () =>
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
  })

const saveSettings = (zoom: unknown) =>
  writeFileSync(settingsFile, JSON.stringify({ version: 1, settings: { zoom } }))

const savedZoom = (): unknown =>
  existsSync(settingsFile)
    ? (JSON.parse(readFileSync(settingsFile, "utf8")) as { settings: { zoom?: unknown } }).settings
        .zoom
    : undefined

function standIn() {
  let level = 0
  let loaded = false
  let destroyed = false
  const set: number[] = []
  const factors: number[] = []
  const navigated: Array<() => void> = []
  const attached: Array<Parameters<ZoomedWindow["webContents"]["on"]>[1]> = []
  const throwOnceDestroyed = () => {
    if (destroyed) throw new TypeError("Object has been destroyed")
  }
  const window: ZoomedWindow = {
    isDestroyed: () => destroyed,
    webContents: {
      getZoomLevel: () => {
        throwOnceDestroyed()
        return level
      },
      setZoomLevel: (next) => {
        throwOnceDestroyed()
        set.push(next)
        if (loaded) level = next
      },
      once: (_event, listener) => navigated.push(listener),
      on: (_event, listener) => attached.push(listener),
    },
  }
  return {
    window,
    set,
    factors,
    level: () => level,
    load: () => {
      loaded = true
      for (const listener of navigated.splice(0)) listener()
    },
    attach: () => {
      const guestLevels: number[] = []
      const moved: Array<() => void> = []
      let gone = false
      for (const listener of attached)
        listener(undefined, {
          isDestroyed: () => gone,
          setZoomLevel: (next) => void guestLevels.push(next),
          on: (_event, navigatedTo) => moved.push(navigatedTo),
        })
      return {
        levels: guestLevels,
        navigate: () => moved.forEach((listener) => listener()),
        destroy: () => void (gone = true),
      }
    },
    destroy: () => void (destroyed = true),
    make: (): Zoom => makeZoom(window, (factor) => factors.push(factor)),
  }
}

const serving = (zoom: Zoom, use: Effect.Effect<void>) =>
  Effect.runPromise(Effect.andThen(zoom.serve, use).pipe(Effect.scoped, Effect.provide(engine())))

const until = (holds: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 200 && !holds(); i++) await Bun.sleep(10)
    if (!holds()) throw new Error("It did not happen within two seconds.")
  })

const settled = Effect.promise(() => Bun.sleep(100))

describe("the window's zoom", () => {
  it("goes up in half levels to 500% and down to 53%, and never to 50%", () => {
    const at = standIn()
    const { actions } = at.make()
    at.load()
    for (let i = 0; i < 30; i++) actions.zoomIn()
    expect(at.level()).toBe(MAX_ZOOM)
    expect(Math.round(1.2 ** at.level() * 100)).toBe(500)
    actions.actualSize()
    expect(at.level()).toBe(0)
    const down: number[] = []
    for (let i = 0; i < 10; i++) {
      actions.zoomOut()
      down.push(at.level())
    }
    expect(down).toEqual([-0.5, -1, -1.5, -2, -2.5, -3, -3.5, -3.5, -3.5, -3.5])
    expect(down.every((level) => level > MIN_ZOOM)).toBe(true)
    expect(Math.round(1.2 ** at.level() * 100)).toBe(53)
    expect(at.factors.at(-1)).toBeCloseTo(0.528, 3)
  })

  it("steps from the zoom the window has, not the one it last set", () => {
    const at = standIn()
    const { actions } = at.make()
    at.load()
    at.window.webContents.setZoomLevel(2)
    actions.zoomIn()
    expect(at.level()).toBe(2.5)
  })

  it("starts at the saved zoom, set once the window has loaded its page", async () => {
    saveSettings(2)
    const at = standIn()
    const zoom = at.make()
    await serving(
      zoom,
      Effect.gen(function* () {
        yield* settled
        expect(at.set).toEqual([])
        at.load()
        expect(at.level()).toBe(2)
      }),
    )
  })

  it("sets a setting that arrives after the page has loaded", async () => {
    saveSettings(2)
    const at = standIn()
    const zoom = at.make()
    at.load()
    await serving(
      zoom,
      until(() => at.level() === 2),
    )
  })

  it.each([
    [40, MAX_ZOOM],
    [-40, MIN_ZOOM],
  ])("brings a saved level of %d to the nearest limit", async (saved, level) => {
    saveSettings(saved)
    const at = standIn()
    const zoom = at.make()
    at.load()
    await serving(
      zoom,
      until(() => at.level() === level),
    )
  })

  it.each([
    ["a zoom that is no number", JSON.stringify({ version: 1, settings: { zoom: "big" } })],
    ["a file that is no JSON", "{oops"],
  ])("is 100% with %s, and zooms", async (_what, text) => {
    writeFileSync(settingsFile, text)
    const at = standIn()
    const zoom = at.make()
    at.load()
    await serving(
      zoom,
      Effect.gen(function* () {
        yield* settled
        expect(at.level()).toBe(0)
        zoom.actions.zoomIn()
        expect(at.level()).toBe(0.5)
      }),
    )
  })

  it.each([
    ["zoomIn", 0.5],
    ["zoomOut", -0.5],
    ["actualSize", 0],
  ] as const)(
    "keeps a %s made before the saved zoom arrives, and saves it",
    async (action, level) => {
      saveSettings(3)
      const at = standIn()
      const zoom = at.make()
      at.load()
      zoom.actions[action]()
      await serving(
        zoom,
        Effect.gen(function* () {
          yield* until(() => savedZoom() === level)
          yield* settled
          expect(at.level()).toBe(level)
        }),
      )
    },
  )

  it("sets a zoom made before the page loaded once it has", () => {
    const at = standIn()
    at.make().actions.zoomIn()
    at.load()
    expect(at.level()).toBe(0.5)
  })

  it("saves the last of several changes", async () => {
    const at = standIn()
    const zoom = at.make()
    at.load()
    await serving(
      zoom,
      Effect.gen(function* () {
        for (let i = 0; i < 4; i++) zoom.actions.zoomIn()
        yield* until(() => savedZoom() === 2)
        for (let i = 0; i < 11; i++) zoom.actions.zoomOut()
        yield* until(() => savedZoom() === -3.5)
        zoom.actions.actualSize()
        yield* until(() => savedZoom() === 0)
      }),
    )
  })

  it("changes all the same when the settings file can't be written, and saves the next change once it can", async () => {
    const at = standIn()
    const zoom = at.make()
    at.load()
    const data = path.dirname(settingsFile)
    await serving(
      zoom,
      Effect.gen(function* () {
        yield* settled
        chmodSync(data, 0o500)
        zoom.actions.zoomIn()
        yield* settled
        expect(at.level()).toBe(0.5)
        chmodSync(data, 0o700)
        expect(savedZoom()).toBeUndefined()
        zoom.actions.zoomIn()
        yield* until(() => savedZoom() === 1)
      }),
    )
  })

  it("gives an embedded page its zoom when it attaches and at each of its navigations", () => {
    const at = standIn()
    const { actions } = at.make()
    at.load()
    actions.zoomIn()
    const guest = at.attach()
    actions.zoomIn()
    guest.navigate()
    expect(guest.levels).toEqual([0.5, 1])
    guest.destroy()
    guest.navigate()
    expect(guest.levels).toEqual([0.5, 1])
  })

  it("touches nothing once the window is destroyed", () => {
    const at = standIn()
    const { actions } = at.make()
    at.load()
    const guest = at.attach()
    at.destroy()
    actions.zoomIn()
    actions.zoomOut()
    actions.actualSize()
    guest.navigate()
    expect(at.set).toEqual([])
    expect(guest.levels).toEqual([0])
  })
})
