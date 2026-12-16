import { afterEach, describe, expect, it } from "bun:test"
import { hostPlatform, pathCopying } from "./pathCopying.ts"

const original = Object.getOwnPropertyDescriptor(globalThis, "navigator")

const asUserAgent = (userAgent: string) =>
  Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true })

afterEach(() => {
  if (original !== undefined) Object.defineProperty(globalThis, "navigator", original)
})

describe("the shell the window copies paths for", () => {
  it("is the platform its user agent names: Windows, macOS, or any other as Linux", () => {
    asUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Electron/33",
    )
    expect(hostPlatform()).toBe("win32")
    asUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130 Electron/33",
    )
    expect(hostPlatform()).toBe("darwin")
    asUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130 Electron/33")
    expect(hostPlatform()).toBe("linux")
  })

  it("gives a path the form its platform's shell reads", () => {
    expect(pathCopying("linux")("/work/my dir")).toEqual({ _tag: "Word", word: "'/work/my dir'" })
    expect(pathCopying("win32")("C:\\Program Files\\x")).toEqual({
      _tag: "Word",
      word: '"C:\\Program Files\\x"',
    })
    expect(pathCopying("win32")("C:\\a%PATH%")._tag).toBe("Unsafe")
  })
})
