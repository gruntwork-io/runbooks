/**
 * The window's Content-Security-Policy, which main sets as a response
 * header (main.ts), where the page can't loosen it.
 *
 * A build's page may run the bundle's scripts, load the bundle's
 * stylesheet, load images and media from the open runbooks' assets
 * (`runbook-asset:`, runbookAssets.ts), and load nothing else: no inline or
 * evaluated script, no inline style but Electron's `<webview>`'s own
 * (`WEBVIEW_STYLE`), no image or media from elsewhere, no font, frame,
 * plugin or network request, no `<base>`, and no form submission. 'self'
 * is the page's own origin, `runbooks-app://window` (pageScheme.ts), so no
 * file:// URL is 'self'.
 *
 * Without 'unsafe-inline', a `<style>` element or a `style` attribute in
 * markup is refused, but a style set through the CSSOM (`element.style`),
 * as React sets its `style` props, applies. A `url()` in such a style loads
 * no font, and an image only from a runbook's assets. The one `<style>`
 * that applies is one whose text is `WEBVIEW_STYLE` exactly, by its hash;
 * a hash allows no `style` attribute, which would need 'unsafe-hashes'.
 *
 * On electron-vite's dev server the policy is the same, plus what the dev
 * server needs. Vite tags each script and style it puts in the page, the
 * React refresh preamble among them, with `DEV_SERVER_NONCE`
 * (electron.vite.app.config.ts sets html.cspNonce in dev only), and its
 * client talks to the server over a WebSocket for hot updates. The nonce
 * is fixed, so it is no secret: in dev the policy catches what a build's
 * would refuse, and guards no more than that.
 */

import { ASSET_SCHEME } from "@runbooks/core/document/assetUrl"
import { DEV_SERVER_NONCE } from "./devServerNonce.ts"

/**
 * The `<style>` Electron's `<webview>` puts in its shadow root to lay
 * itself out as a flex box, as WebViewImpl's constructor does in Electron
 * `WEBVIEW_STYLE_CHECKED_ON` (lib/renderer/web-view/web-view-impl.ts, in
 * Electron Framework): `style.textContent = ':host { display: flex; }'`.
 * Laid out inline, a webview ignores its height. An Electron that changes
 * this text logs the style's refusal, with the new text's hash, in every
 * e2e spec that draws a webview.
 */
export const WEBVIEW_STYLE = ":host { display: flex; }"

/**
 * The Electron whose web-view-impl.ts `WEBVIEW_STYLE` was read from.
 * package.json takes any Electron 45 from 45.4.1 on (`^45.4.1`), so
 * contentSecurityPolicy.test.ts fails on any other installed version until
 * the style is rechecked there.
 */
export const WEBVIEW_STYLE_CHECKED_ON = "45.4.1"

/** `WEBVIEW_STYLE`'s hash source, the base64 of its SHA-256 (contentSecurityPolicy.test.ts computes it). */
export const WEBVIEW_STYLE_HASH = "'sha256-XNfYdUW7S7AWSxlvq47SGsGIxvvzKwvUGdsFQQ/zXf4='"

/** The policy for the build's page, or for the dev server's at `devServer`. */
export function contentSecurityPolicy(devServer: URL | undefined): string {
  const tagged = devServer === undefined ? "" : ` 'nonce-${DEV_SERVER_NONCE}'`
  const socket =
    devServer === undefined
      ? []
      : [`connect-src 'self' ${devServer.protocol === "https:" ? "wss" : "ws"}://${devServer.host}`]
  return [
    "default-src 'none'",
    `script-src 'self'${tagged}`,
    `style-src 'self' ${WEBVIEW_STYLE_HASH}${tagged}`,
    `img-src ${ASSET_SCHEME}:`,
    `media-src ${ASSET_SCHEME}:`,
    ...socket,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ")
}
