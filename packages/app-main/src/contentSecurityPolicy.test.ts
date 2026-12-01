import { describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import {
  contentSecurityPolicy,
  WEBVIEW_STYLE,
  WEBVIEW_STYLE_CHECKED_ON,
  WEBVIEW_STYLE_HASH,
} from "./contentSecurityPolicy.ts"
import { DEV_SERVER_NONCE } from "./devServerNonce.ts"

const directives = (policy: string) =>
  new Map(
    policy.split("; ").map((directive) => {
      const [name = "", ...sources] = directive.split(" ")
      return [name, sources]
    }),
  )

describe("the window's CSP", () => {
  it("lets a build's page run its scripts, load its stylesheet and a runbook's images and media, apply the webview's style, and nothing else", () => {
    expect(contentSecurityPolicy(undefined)).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'sha256-XNfYdUW7S7AWSxlvq47SGsGIxvvzKwvUGdsFQQ/zXf4='; img-src runbook-asset:; media-src runbook-asset:; base-uri 'none'; form-action 'none'",
    )
  })

  it("is the build's on the dev server, plus Vite's tagged scripts and styles and its socket", () => {
    const build = directives(contentSecurityPolicy(undefined))
    const dev = directives(contentSecurityPolicy(new URL("http://localhost:5173/")))
    const nonce = `'nonce-${DEV_SERVER_NONCE}'`
    expect(dev).toEqual(
      new Map([
        ...build,
        ["script-src", ["'self'", nonce]],
        ["style-src", ["'self'", WEBVIEW_STYLE_HASH, nonce]],
        ["connect-src", ["'self'", "ws://localhost:5173"]],
      ]),
    )
  })

  it("allows one inline style, Electron's webview's, by its hash: no 'unsafe-inline', no other hash, and no hash for a script", () => {
    for (const devServer of [undefined, new URL("http://localhost:5173/")]) {
      const policy = directives(contentSecurityPolicy(devServer))
      const hashes = (directive: string) =>
        (policy.get(directive) ?? []).filter((source) => /^'sha(256|384|512)-/.test(source))
      expect(policy.get("style-src")).not.toContain("'unsafe-inline'")
      expect(hashes("style-src")).toEqual([WEBVIEW_STYLE_HASH])
      expect(hashes("script-src")).toEqual([])
    }
  })

  it("was read from the Electron installed: another may write another style", () => {
    const { version }: { readonly version: string } = createRequire(import.meta.url)(
      "electron/package.json",
    )
    expect(
      version,
      `Electron is ${version}; recheck WEBVIEW_STYLE against web-view-impl.ts in that version, then update WEBVIEW_STYLE_CHECKED_ON`,
    ).toBe(WEBVIEW_STYLE_CHECKED_ON)
  })

  it("hashes the webview's style as Chromium does: the base64 of the SHA-256 of its text", () => {
    // The <style> Electron's <webview> appends to its shadow root, in
    // WEBVIEW_STYLE_CHECKED_ON (WebViewImpl's constructor,
    // lib/renderer/web-view/web-view-impl.ts).
    expect(WEBVIEW_STYLE).toBe(":host { display: flex; }")
    const digest = createHash("sha256").update(WEBVIEW_STYLE, "utf8").digest("base64")
    expect(WEBVIEW_STYLE_HASH).toBe(`'sha256-${digest}'`)
  })

  it("has no 'unsafe-' keyword or wildcard: inline code runs only by a nonce or the webview style's hash", () => {
    for (const devServer of [undefined, new URL("http://localhost:5173/")]) {
      const policy = contentSecurityPolicy(devServer)
      expect(policy).not.toContain("unsafe-")
      expect(policy).not.toContain("*")
    }
  })
})
