import { Effect, Queue, type Scope } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"

const BASE = 1.2
const STEP = 0.5
const levelOf = (factor: number): number => Math.log(factor) / Math.log(BASE)
export const MIN_ZOOM = levelOf(0.5)
export const MAX_ZOOM = levelOf(5)

interface ZoomedGuest {
  isDestroyed(): boolean
  setZoomLevel(level: number): void
  on(event: "did-navigate", listener: () => void): unknown
}

export interface ZoomedWindow {
  isDestroyed(): boolean
  readonly webContents: {
    getZoomLevel(): number
    setZoomLevel(level: number): void
    once(event: "did-navigate", listener: () => void): unknown
    on(event: "did-attach-webview", listener: (event: unknown, guest: ZoomedGuest) => void): unknown
  }
}

export interface ZoomActions {
  readonly zoomIn: () => void
  readonly zoomOut: () => void
  readonly actualSize: () => void
}

export interface Zoom {
  readonly actions: ZoomActions
  readonly serve: Effect.Effect<void, never, Scope.Scope | EngineServed>
}

/** Before the window loads: Electron drops a zoom set ahead of the first navigation. */
export function makeZoom(window: ZoomedWindow, resized: (zoomFactor: number) => void): Zoom {
  let loaded = false
  let zoomed = false
  let atLoad: number | undefined
  let unsaved: number | undefined
  let save: ((level: number) => void) | undefined

  const apply = (level: number) => {
    if (window.isDestroyed()) return
    window.webContents.setZoomLevel(level)
    resized(BASE ** level)
  }
  window.webContents.once("did-navigate", () => {
    loaded = true
    if (atLoad !== undefined) apply(atLoad)
  })
  window.webContents.on("did-attach-webview", (_event, guest) => {
    const match = () => {
      if (window.isDestroyed() || guest.isDestroyed()) return
      guest.setZoomLevel(window.webContents.getZoomLevel())
    }
    match()
    guest.on("did-navigate", match)
  })

  const change = (next: (level: number) => number) => {
    if (window.isDestroyed()) return
    const now = window.webContents.getZoomLevel()
    const level = next(now)
    if (level === now && level !== 0) return
    zoomed = true
    atLoad = loaded ? undefined : level
    apply(level)
    if (save === undefined) unsaved = level
    else save(level)
  }

  const serve = Effect.gen(function* () {
    const client = yield* makeInProcessClient("person")
    const latest = yield* Queue.sliding<number>(1)
    save = (level) => void Queue.offerUnsafe(latest, level)
    if (unsaved !== undefined) save(unsaved)
    yield* Queue.take(latest).pipe(
      Effect.flatMap((zoom) => Effect.ignore(client.ChangeSettings({ changes: { zoom } }))),
      Effect.forever,
      Effect.forkScoped,
    )
    yield* client.GetSettings().pipe(
      Effect.flatMap(({ settings }) =>
        Effect.sync(() => {
          if (zoomed) return
          const level = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, settings.zoom))
          if (loaded) apply(level)
          else atLoad = level
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    )
  })

  return {
    serve,
    actions: {
      zoomIn: () => change((level) => Math.min(MAX_ZOOM, level + STEP)),
      zoomOut: () => change((level) => (level - STEP < MIN_ZOOM ? level : level - STEP)),
      actualSize: () => change(() => 0),
    },
  }
}
