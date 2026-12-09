import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { APP_PAGE, isPageUrl, pageFile } from "./pageScheme.ts"

// Layout, under a realpath'd temp folder (macOS' /var is a symlink):
//   outside/secret.txt
//   renderer/index.html            <- the build's root
//   renderer/assets/index.js
//   renderer/leak.js -> ../outside/secret.txt
let folder = ""
let root = ""

beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-page-scheme-")))
  root = path.join(folder, "renderer")
  mkdirSync(path.join(folder, "outside"))
  writeFileSync(path.join(folder, "outside", "secret.txt"), "secret")
  mkdirSync(path.join(root, "assets"), { recursive: true })
  writeFileSync(path.join(root, "index.html"), "<!doctype html>")
  writeFileSync(path.join(root, "assets", "index.js"), "")
  symlinkSync("../outside/secret.txt", path.join(root, "leak.js"))
})

afterEach(() => rmSync(folder, { recursive: true, force: true }))

const find = (url: string) =>
  Effect.runPromise(pageFile(url, root).pipe(Effect.provide(NodeFileSystemLive)))

describe("the page's scheme", () => {
  it("serves the page the window loads, and the files of the build by their path", async () => {
    expect(await find(APP_PAGE.href)).toBe(path.join(root, "index.html"))
    expect(await find("runbooks-app://window/assets/index.js")).toBe(
      path.join(root, "assets", "index.js"),
    )
  })

  it("refuses another scheme or host", async () => {
    expect(await find("runbooks-app://other/index.html")).toBeUndefined()
    expect(await find("runbook-asset://window/index.html")).toBeUndefined()
    expect(await find(`file://${path.join(root, "index.html")}`)).toBeUndefined()
  })

  it("refuses traversal, including percent-encoded separators", async () => {
    expect(await find("runbooks-app://window/..%2Foutside%2Fsecret.txt")).toBeUndefined()
    expect(
      await find("runbooks-app://window/assets/..%2F..%2Foutside%2Fsecret.txt"),
    ).toBeUndefined()
  })

  it("refuses a symlink that points outside the build", async () => {
    expect(await find("runbooks-app://window/leak.js")).toBeUndefined()
  })

  it("refuses malformed percent-encoding", async () => {
    expect(await find("runbooks-app://window/%E0%A4%A.js")).toBeUndefined()
  })

  it("serves no folder", async () => {
    expect(await find("runbooks-app://window/")).toBeUndefined()
    expect(await find("runbooks-app://window/assets")).toBeUndefined()
  })
})

describe("isPageUrl", () => {
  // As main.ts makes it from ELECTRON_RENDERER_URL, which electron-vite sets with no path.
  const DEV_PAGE = new URL("http://localhost:5173")

  it("is the dev server's page, as Vite's client reloads it, fragment aside", () => {
    expect(isPageUrl("http://localhost:5173/", DEV_PAGE)).toBe(true)
    expect(isPageUrl("http://localhost:5173", DEV_PAGE)).toBe(true)
    expect(isPageUrl("http://localhost:5173/#top", DEV_PAGE)).toBe(true)
  })

  it("is the build's page, fragment aside", () => {
    expect(isPageUrl("runbooks-app://window/index.html", APP_PAGE)).toBe(true)
    expect(isPageUrl("runbooks-app://window/index.html#top", APP_PAGE)).toBe(true)
  })

  it("is no other path or query of the page's origin", () => {
    for (const url of [
      "http://localhost:5173/index.html",
      "http://localhost:5173/src/main.tsx",
      "http://localhost:5173/?reload=1",
    ])
      expect(isPageUrl(url, DEV_PAGE)).toBe(false)
    for (const url of [
      "runbooks-app://window/",
      "runbooks-app://window/assets/index.js",
      "runbooks-app://window/index.html?reload=1",
    ])
      expect(isPageUrl(url, APP_PAGE)).toBe(false)
  })

  it("is no page of another origin", () => {
    for (const url of [
      "http://localhost:5174/",
      "http://127.0.0.1:5173/",
      "https://localhost:5173/",
      "http://user@localhost:5173/",
      "https://example.invalid/",
      "runbooks-app://other/index.html",
    ])
      expect(isPageUrl(url, DEV_PAGE)).toBe(false)
  })

  it("is no file, javascript or data URL", () => {
    for (const page of [DEV_PAGE, APP_PAGE])
      for (const url of [
        "file:///etc/hosts",
        "file:///Applications/Runbooks.app/Contents/Resources/app.asar/app-out/renderer/index.html",
        "javascript:location.reload()",
        "data:text/html,<title>Elsewhere</title>",
      ])
        expect(isPageUrl(url, page)).toBe(false)
  })

  it("is not the dev server's page in a build", () => {
    expect(isPageUrl("http://localhost:5173/", APP_PAGE)).toBe(false)
  })

  it("is no URL that doesn't parse", () => {
    expect(isPageUrl("not a url", APP_PAGE)).toBe(false)
    expect(isPageUrl("", DEV_PAGE)).toBe(false)
  })
})
