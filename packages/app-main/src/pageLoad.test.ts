import { describe, expect, it } from "bun:test"
import {
  type LoadingContents,
  loadedAndShown,
  loadPage,
  type ShownWindow,
  showWhenReady,
} from "./pageLoad.ts"

const PAGE = "app://runbooks/index.html"

function contents(load: (navigate: (code: number, status: string) => void) => Promise<void>) {
  const logged: Array<ReadonlyArray<unknown>> = []
  const loaded: string[] = []
  let heard: Parameters<LoadingContents["once"]>[1] | undefined
  const answer = loadPage(
    {
      once: (_event, listener) => {
        heard = listener
      },
      loadURL: (url) => {
        loaded.push(url)
        return load((code, status) => heard?.({}, url, code, status))
      },
    },
    PAGE,
    (...line) => void logged.push(line),
  )
  return { answer, loaded, logged }
}

describe("loadPage", () => {
  it.each([
    ["a page served with 200", 200],
    ["a navigation that isn't HTTP", -1],
    ["a redirect's code", 304],
  ])("answers true for %s", async (_name, code) => {
    const { answer, loaded, logged } = contents(async (navigate) => navigate(code, ""))
    expect(await answer).toBe(true)
    expect(loaded).toEqual([PAGE])
    expect(logged).toEqual([])
  })

  it.each([
    [404, "Not Found"],
    [400, "Bad Request"],
    [500, "Internal Server Error"],
  ])("answers false for a page served with %d, and logs it", async (code, status) => {
    const { answer, logged } = contents(async (navigate) => navigate(code, status))
    expect(await answer).toBe(false)
    expect(logged).toEqual([[`The window could not load its page: it answered ${code} ${status}`]])
  })

  it("answers false when the load is rejected, and logs why", async () => {
    const refused = new Error("ERR_CONNECTION_REFUSED")
    const { answer, logged } = contents(() => Promise.reject(refused))
    expect(await answer).toBe(false)
    expect(logged).toEqual([["The window could not load its page:", refused]])
  })
})

function watched<A>(promise: Promise<A>) {
  const seen: { settled: boolean; value?: A } = { settled: false }
  void promise.then((value) => {
    seen.settled = true
    seen.value = value
  })
  return seen
}

const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve)
  })

function hiddenWindow() {
  const calls: string[] = []
  let heard: Parameters<ShownWindow["once"]>[1] | undefined
  const shown = showWhenReady({
    once: (event, listener) => {
      calls.push(`once ${event}`)
      heard = listener
    },
    show: () => void calls.push("show"),
  })
  return { shown, calls, ready: () => heard?.() }
}

describe("showWhenReady", () => {
  it("neither shows the window nor settles before ready-to-show", async () => {
    const { shown, calls } = hiddenWindow()
    const seen = watched(shown)
    await turn()
    expect(calls).toEqual(["once ready-to-show"])
    expect(seen.settled).toBe(false)
  })

  it("resolves once it has shown the window", async () => {
    const { shown, calls, ready } = hiddenWindow()
    const resolved = shown.then(() => void calls.push("resolved"))
    ready()
    await resolved
    expect(calls).toEqual(["once ready-to-show", "show", "resolved"])
  })
})

describe("loadedAndShown", () => {
  it.each([
    ["loads and then is shown", ["load", "show"] as const],
    ["is shown and then loads", ["show", "load"] as const],
  ])("answers true for a page that %s, only after both", async (_name, order) => {
    const load = Promise.withResolvers<boolean>()
    const show = Promise.withResolvers<void>()
    const happen = { load: () => load.resolve(true), show: () => show.resolve() }
    const seen = watched(loadedAndShown(load.promise, show.promise))
    happen[order[0]]()
    await turn()
    expect(seen.settled).toBe(false)
    happen[order[1]]()
    await turn()
    expect(seen).toEqual({ settled: true, value: true })
  })

  it("answers false for a failed load, without waiting for the window", async () => {
    const seen = watched(loadedAndShown(Promise.resolve(false), new Promise<void>(() => {})))
    await turn()
    expect(seen).toEqual({ settled: true, value: false })
  })

  it("never settles for a loaded page whose window is never shown", async () => {
    const seen = watched(loadedAndShown(Promise.resolve(true), new Promise<void>(() => {})))
    await turn()
    expect(seen.settled).toBe(false)
  })
})
