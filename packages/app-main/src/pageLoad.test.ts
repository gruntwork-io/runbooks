import { describe, expect, it } from "bun:test"
import { type LoadingContents, loadPage } from "./pageLoad.ts"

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
