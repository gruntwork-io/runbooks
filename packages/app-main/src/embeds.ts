/**
 * The web pages a block's view embeds, as `<webview>` guests: each a web
 * contents of its own, in a session of its own, rather than a frame in the
 * window's page. A cross-origin frame can move keyboard focus into itself
 * without a click and read what the person types into the window's
 * fields; a guest can't take focus from the window.
 *
 * - Vetting (`vetAttach`, on the window's `will-attach-webview`): the tag
 *   only asks. The guest's session comes from its `src`, whatever
 *   partition the tag names, and a `src` no guest may show attaches
 *   nothing. Every guest is sandboxed and context-isolated, runs no Node
 *   anywhere, keeps web security on, nests no guest, and opens no dialog.
 *   Only a local guest gets a preload: the relay between its page and the
 *   view (`embedRelay.ts`). A site's gets none.
 * - Two partitions. A page in a runbook's assets/ folder
 *   (`runbook-asset://<session id>/`) is local, and only the local
 *   partition serves that scheme, so a site can't load a runbook's files.
 *   An https:// page, or an http:// one on localhost or 127.0.0.1, is web.
 *   Both are `persist:`, as today's app has them: a sign-in to a site
 *   lasts across restarts, apart from the window's, which keeps nothing.
 * - Each partition's session (`installEmbedSession`) denies every
 *   permission and permission check, every device, and every download,
 *   and loads a main frame only inside the partition, on the host a local
 *   guest first loaded. The check is the session's `onBeforeRequest`,
 *   which sees a navigation the page starts, one the window starts by
 *   setting the tag's `src`, and each redirect; a guest's `will-navigate`
 *   misses the window's.
 * - Each guest (`hardenEmbedGuest`) opens no window and can't hold its
 *   page open with a `beforeunload` prompt or pick a Bluetooth device.
 *
 * A runbook can't write a `<webview>` (the parser refuses it), so this
 * guards against a bug or a compromised renderer, not an author. Only
 * `import type` from electron, so the tests run without Electron; main.ts
 * wires it up.
 */
import type { WebPreferences } from "electron"
import { isSessionHost } from "./runbookAssets.ts"
import { ASSET_SCHEME } from "@runbooks/core/document/assetUrl"

/** The session of the guests that show a page in a runbook's assets/ folder. */
export const LOCAL_EMBED_PARTITION = "persist:embed-local"
/** The session of the guests that show a site. */
export const WEB_EMBED_PARTITION = "persist:embed-web"

export type EmbedPartition = typeof LOCAL_EMBED_PARTITION | typeof WEB_EMBED_PARTITION

/** The plain-http hosts a guest may show: their traffic never leaves the machine. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"])

/** The partition of a guest that shows `url`, or undefined when no guest may show it. */
export function embedPartitionFor(url: string): EmbedPartition | undefined {
  const parsed = URL.parse(url)
  if (parsed === null) return undefined
  if (parsed.protocol === `${ASSET_SCHEME}:`)
    return isSessionHost(parsed.hostname) ? LOCAL_EMBED_PARTITION : undefined
  return parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
    ? WEB_EMBED_PARTITION
    : undefined
}

/** What every guest runs with, whatever its tag asks for. */
const GUEST_PREFERENCES = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  enableBlinkFeatures: "",
  plugins: false,
  webviewTag: false,
  navigateOnDragDrop: false,
  // alert(), confirm() and prompt() would open native dialogs over the window.
  disableDialogs: true,
} as const satisfies WebPreferences

/**
 * Prepares a `<webview>` about to attach, from the window's
 * `will-attach-webview`, or returns false when it may not attach. The
 * partition is the one `params.src` belongs in, set on both the guest's
 * preferences and its parameters, and its preferences are
 * `GUEST_PREFERENCES`, with `relayPreload`, the path of the built relay
 * (`embedPreload.ts`), as a local guest's preload, and none for a site's.
 */
export function vetAttach(
  webPreferences: WebPreferences,
  params: Record<string, string>,
  relayPreload: string,
): boolean {
  const partition = embedPartitionFor(params.src ?? "")
  if (partition === undefined) return false
  delete webPreferences.preload
  Object.assign(webPreferences, GUEST_PREFERENCES, { partition })
  if (partition === LOCAL_EMBED_PARTITION) webPreferences.preload = relayPreload
  params.partition = partition
  return true
}

/** A request as a guest session's `onBeforeRequest` reads it. */
export interface GuestRequest {
  readonly url: string
  readonly resourceType: string
  /** The guest that asks, for a request a web contents makes. */
  readonly webContents?: object
}

/** An embed partition's session, as `installEmbedSession` uses it: `Session` in main. */
export interface EmbedSession {
  setPermissionRequestHandler(
    handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void,
  ): void
  setPermissionCheckHandler(handler: () => boolean): void
  setDevicePermissionHandler(handler: () => boolean): void
  on(event: "will-download", listener: (event: { preventDefault(): void }) => void): unknown
  readonly webRequest: {
    onBeforeRequest(
      listener: (details: GuestRequest, callback: (response: { cancel: boolean }) => void) => void,
    ): void
  }
}

/**
 * Whether a guest in `partition` may make `request`: anything but a main
 * frame, and a main frame inside the partition. A local guest's main frame
 * stays on the host it first loaded (`hosts`), its runbook's session's, so
 * its page can't open another runbook's assets.
 */
export function mayLoad(
  partition: EmbedPartition,
  request: GuestRequest,
  hosts: WeakMap<object, string>,
): boolean {
  if (request.resourceType !== "mainFrame") return true
  if (embedPartitionFor(request.url) !== partition) return false
  if (partition === WEB_EMBED_PARTITION) return true
  const host = URL.parse(request.url)?.hostname
  if (request.webContents === undefined || host === undefined) return false
  const first = hosts.get(request.webContents)
  if (first === undefined) hosts.set(request.webContents, host)
  return first === undefined || first === host
}

/** Has `session`, `partition`'s, deny what a guest asks for, and load main frames only inside it. */
export function installEmbedSession(session: EmbedSession, partition: EmbedPartition): void {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
  session.setDevicePermissionHandler(() => false)
  session.on("will-download", (event) => event.preventDefault())
  const hosts = new WeakMap<object, string>()
  session.webRequest.onBeforeRequest((request, callback) =>
    callback({ cancel: !mayLoad(partition, request, hosts) }),
  )
}

/** A guest's web contents, as `hardenEmbedGuest` uses them: `WebContents` in main. */
export interface EmbedGuest {
  setWindowOpenHandler(handler: () => { action: "deny" }): void
  on(event: "will-prevent-unload", listener: (event: { preventDefault(): void }) => void): unknown
  on(
    event: "select-bluetooth-device",
    listener: (
      event: { preventDefault(): void },
      devices: unknown,
      callback: (deviceId: string) => void,
    ) => void,
  ): unknown
}

/**
 * Keeps a guest in its lane once it exists: no new window (the handler
 * can't tell a click from a script), no `beforeunload` prompt holding its
 * page open, and no Bluetooth device, which Electron would otherwise pick
 * for the page without asking.
 */
export function hardenEmbedGuest(guest: EmbedGuest): void {
  guest.setWindowOpenHandler(() => ({ action: "deny" }))
  guest.on("will-prevent-unload", (event) => event.preventDefault())
  guest.on("select-bluetooth-device", (event, _devices, callback) => {
    event.preventDefault()
    callback("")
  })
}
