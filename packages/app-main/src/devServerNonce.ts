/**
 * The nonce Vite's dev server tags its scripts and styles with, which the
 * window's CSP allows on the dev server (contentSecurityPolicy.ts). It
 * imports nothing, so the build's config can import it
 * (electron.vite.app.config.ts), which resolves no package name.
 */
export const DEV_SERVER_NONCE = "runbooksDevServer"
