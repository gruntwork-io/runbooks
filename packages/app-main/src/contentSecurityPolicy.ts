/** Without 'unsafe-inline' a style attribute is refused, but one set through the CSSOM applies. */

import { ASSET_SCHEME } from "@runbooks/core/document/assetUrl"
import { DEV_SERVER_NONCE } from "./devServerNonce.ts"

export const WEBVIEW_STYLE = ":host { display: flex; }"

export const WEBVIEW_STYLE_CHECKED_ON = "45.4.1"

export const WEBVIEW_STYLE_HASH = "'sha256-XNfYdUW7S7AWSxlvq47SGsGIxvvzKwvUGdsFQQ/zXf4='"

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
