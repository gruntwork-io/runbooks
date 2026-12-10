/** Only `import type` from electron, so the tests run without Electron. */
import type { WebPreferences } from "electron"
import { isSessionHost } from "./runbookAssets.ts"
import { ASSET_SCHEME } from "@runbooks/core/document/assetUrl"

export const LOCAL_EMBED_PARTITION = "persist:embed-local"
export const WEB_EMBED_PARTITION = "persist:embed-web"

export type EmbedPartition = typeof LOCAL_EMBED_PARTITION | typeof WEB_EMBED_PARTITION

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"])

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
  disableDialogs: true,
} as const satisfies WebPreferences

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

export interface GuestRequest {
  readonly url: string
  readonly resourceType: string
  readonly webContents?: object
}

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

/** onBeforeRequest sees each main-frame load; will-navigate misses one the window's src starts. */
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

/** Electron picks a page the first Bluetooth device unless select-bluetooth-device is handled. */
export function hardenEmbedGuest(guest: EmbedGuest): void {
  guest.setWindowOpenHandler(() => ({ action: "deny" }))
  guest.on("will-prevent-unload", (event) => event.preventDefault())
  guest.on("select-bluetooth-device", (event, _devices, callback) => {
    event.preventDefault()
    callback("")
  })
}
