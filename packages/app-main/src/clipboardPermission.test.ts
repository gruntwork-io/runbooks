import { describe, expect, it } from "bun:test"
import { APP_PAGE } from "./pageScheme.ts"
import { CLIPBOARD_WRITE, grants } from "./clipboardPermission.ts"

describe("the window's permissions", () => {
  it("lets the window's own page write to the clipboard", () => {
    expect(grants(CLIPBOARD_WRITE, "runbooks-app://window/index.html", APP_PAGE)).toBe(true)
    // Electron gives a check its origin, a request its URL.
    expect(grants(CLIPBOARD_WRITE, "runbooks-app://window", APP_PAGE)).toBe(true)
    const dev = new URL("http://localhost:5173/")
    expect(grants(CLIPBOARD_WRITE, "http://localhost:5173/index.html", dev)).toBe(true)
  })

  it("refuses it to any other page, and any other permission to every page", () => {
    for (const from of [
      "runbooks-app://embed/index.html",
      "runbooks-asset://window/x.html",
      "https://example.com/",
      "http://localhost:5174/",
      "file:///etc/passwd",
      "",
      undefined,
    ])
      expect(grants(CLIPBOARD_WRITE, from, APP_PAGE), String(from)).toBe(false)
    expect(grants(CLIPBOARD_WRITE, "http://localhost:5173/", APP_PAGE)).toBe(false)
    // The host whole, not a prefix of it, and with its port.
    for (const from of ["runbooks-app://window.evil/index.html", "runbooks-app://windo/index.html"])
      expect(grants(CLIPBOARD_WRITE, from, APP_PAGE), from).toBe(false)
    const dev = new URL("http://localhost:5173/")
    for (const from of ["http://localhost:5174/index.html", "http://localhost/index.html"])
      expect(grants(CLIPBOARD_WRITE, from, dev), from).toBe(false)
    for (const permission of [
      "clipboard-read",
      "media",
      "notifications",
      "geolocation",
      "openExternal",
    ])
      expect(grants(permission, "runbooks-app://window/index.html", APP_PAGE), permission).toBe(
        false,
      )
  })
})
