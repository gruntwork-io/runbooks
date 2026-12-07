import { describe, expect, it } from "bun:test"
import { allowLogDownloads, type Download, type DownloadSession, pageOrigin } from "./downloads.ts"

// The guard on a stand-in for Electron's session. e2e/logs.spec.ts saves a
// log in the app.

const PAGE = "runbooks-app://window"

/** A session that keeps its will-download listener, and whether a download was cancelled. */
function session() {
  let listener: ((event: { preventDefault(): void }, item: Download) => void) | undefined
  const fake: DownloadSession = {
    on: (_event, next) => {
      listener = next
    },
  }
  const cancelled = (url: string) => {
    let prevented = false
    listener?.({ preventDefault: () => (prevented = true) }, { getURL: () => url })
    return prevented
  }
  return { fake, cancelled }
}

describe("allowLogDownloads", () => {
  it("lets the page download a blob it made, and cancels every other download", () => {
    const { fake, cancelled } = session()
    allowLogDownloads(fake, PAGE)
    expect(cancelled(`blob:${PAGE}/6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b`)).toBe(false)
    for (const url of [
      `${PAGE}/index.html`,
      "blob:https://example.com/6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b",
      "blob:runbooks-app://windows/6ec0bd7f",
      "https://example.com/setup.sh",
      "data:text/plain,hello",
      "file:///etc/passwd",
    ])
      expect(cancelled(url)).toBe(true)
  })

  it("takes the dev server's page as the page in dev mode", () => {
    const { fake, cancelled } = session()
    allowLogDownloads(fake, "http://localhost:5173")
    expect(cancelled("blob:http://localhost:5173/6ec0bd7f")).toBe(false)
    expect(cancelled(`blob:${PAGE}/6ec0bd7f`)).toBe(true)
  })
})

describe("pageOrigin", () => {
  it("is the scheme and host the page's blobs carry, for the app's scheme and the dev server's", () => {
    expect(pageOrigin(new URL("runbooks-app://window/index.html"))).toBe(PAGE)
    expect(pageOrigin(new URL("http://localhost:5173/"))).toBe("http://localhost:5173")
  })
})
