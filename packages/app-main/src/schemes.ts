/**
 * The scheme main serves the window's page from, the renderer's build
 * (pageScheme.ts), which main registers and the window's CSP takes as
 * 'self'. The open runbooks' assets/ folders are served at core's
 * ASSET_SCHEME (document/assetUrl.ts), the one the window makes their
 * URLs with.
 */
export const PAGE_SCHEME = "runbooks-app"
