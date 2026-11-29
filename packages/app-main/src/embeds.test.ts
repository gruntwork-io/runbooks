import { describe, expect, it } from "bun:test"
import type { WebPreferences } from "electron"
import {
  type EmbedGuest,
  embedPartitionFor,
  type EmbedSession,
  type GuestRequest,
  hardenEmbedGuest,
  installEmbedSession,
  LOCAL_EMBED_PARTITION,
  mayLoad,
  vetAttach,
  WEB_EMBED_PARTITION,
} from "./embeds.ts"

// The vetting, the partitions and the hardening, on stand-ins for
// Electron's session and web contents. e2e/embeds.spec.ts checks them in
// the app, on real guests.

const HOST = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
const OTHER = "6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b"
const LOCAL_PAGE = `runbook-asset://${HOST}/site/index.html`

describe("embedPartitionFor", () => {
  it("puts a page in a runbook's assets in the local partition, and a site in the web one", () => {
    expect(embedPartitionFor(LOCAL_PAGE)).toBe(LOCAL_EMBED_PARTITION)
    for (const url of [
      "https://example.com/",
      "https://localhost:8443/a",
      "http://localhost:5173/",
      "http://127.0.0.1:8080/app?x=1",
    ])
      expect([url, embedPartitionFor(url)]).toEqual([url, WEB_EMBED_PARTITION])
  })

  it("puts nothing else in either", () => {
    for (const url of [
      "http://example.com/",
      "http://[::1]/",
      "http://127.0.0.2/",
      "http://localhost.example.com/",
      "file:///etc/hosts",
      "data:text/html,<p>hi</p>",
      "javascript:alert(1)",
      "blob:https://example.com/0e5e7c8f",
      "about:blank",
      "chrome://gpu",
      "devtools://devtools/bundled/inspector.html",
      "runbooks-app://window/index.html",
      "runbook-asset://not-a-session/index.html",
      `runbook-asset://${HOST.toUpperCase()}/index.html`,
      "ftp://example.com/",
      "ws://localhost/",
      "",
      "not a url",
    ])
      expect([url, embedPartitionFor(url)]).toEqual([url, undefined])
  })
})

describe("vetAttach", () => {
  /** The built relay's path, as main gives it. */
  const RELAY = "/app/preload/embed.cjs"

  /** What a tag asks for, as the window's will-attach-webview gets it. */
  const asked = (): { prefs: WebPreferences; params: Record<string, string> } => ({
    prefs: {
      preload: "/tmp/evil.js",
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true,
      sandbox: false,
      contextIsolation: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
      experimentalFeatures: true,
      enableBlinkFeatures: "CSSPseudoHas",
      plugins: true,
      webviewTag: true,
      navigateOnDragDrop: true,
      disableDialogs: false,
      partition: "window",
    },
    params: { partition: "window", nodeintegration: "on", preload: "file:///tmp/evil.js" },
  })

  it("refuses each src no guest may show, and changes nothing of it", () => {
    for (const src of [
      "file:///etc/hosts",
      "http://example.com/",
      "data:text/html,<p>hi</p>",
      "javascript:alert(1)",
      "runbooks-app://window/index.html",
      "runbook-asset://not-a-session/index.html",
      "about:blank",
    ]) {
      const { prefs, params } = asked()
      expect([src, vetAttach(prefs, { ...params, src }, RELAY)]).toEqual([src, false])
      expect(prefs.nodeIntegration).toBe(true)
    }
    const { prefs, params } = asked()
    expect(vetAttach(prefs, params, RELAY)).toBe(false)
  })

  it("puts the guest in the partition its src belongs in, whatever the tag names", () => {
    for (const [src, partition] of [
      [LOCAL_PAGE, LOCAL_EMBED_PARTITION],
      ["https://example.com/", WEB_EMBED_PARTITION],
      ["http://127.0.0.1:3000/", WEB_EMBED_PARTITION],
    ] as const) {
      const { prefs, params } = asked()
      const vetted: Record<string, string> = { ...params, src }
      expect(vetAttach(prefs, vetted, RELAY)).toBe(true)
      expect([src, prefs.partition, vetted.partition]).toEqual([src, partition, partition])
    }
  })

  it("runs every guest sandboxed and isolated, with no Node, nested guest or dialog, and a site's with no preload, whatever the tag asks", () => {
    const { prefs, params } = asked()
    expect(vetAttach(prefs, { ...params, src: "https://example.com/" }, RELAY)).toBe(true)
    expect(prefs).toEqual({
      partition: WEB_EMBED_PARTITION,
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
    })
    const plain: WebPreferences = {}
    expect(vetAttach(plain, { src: LOCAL_PAGE }, RELAY)).toBe(true)
    expect(plain).toMatchObject({
      partition: LOCAL_EMBED_PARTITION,
      sandbox: true,
      nodeIntegration: false,
    })
  })

  it("gives a local guest the relay as its preload, in place of the one its tag asks for, and a site's none", () => {
    const local = asked()
    expect(vetAttach(local.prefs, { ...local.params, src: LOCAL_PAGE }, RELAY)).toBe(true)
    expect([local.prefs.preload, local.prefs.contextIsolation, local.prefs.sandbox]).toEqual([
      RELAY,
      true,
      true,
    ])
    for (const src of ["https://example.com/", "http://localhost:3000/"]) {
      const site = asked()
      expect(vetAttach(site.prefs, { ...site.params, src }, RELAY)).toBe(true)
      expect([src, "preload" in site.prefs]).toEqual([src, false])
    }
  })
})

describe("mayLoad", () => {
  const guest = {}
  const main = (url: string, webContents: object = guest): GuestRequest => ({
    url,
    resourceType: "mainFrame",
    webContents,
  })

  it("loads a web guest's main frame only inside the web partition, the start and each redirect alike", () => {
    const hosts = new WeakMap<object, string>()
    for (const url of [
      "https://example.com/",
      "http://localhost:3000/next",
      "https://other.example/",
    ])
      expect([url, mayLoad(WEB_EMBED_PARTITION, main(url), hosts)]).toEqual([url, true])
    for (const url of [
      LOCAL_PAGE,
      "file:///etc/hosts",
      "http://example.com/",
      "runbooks-app://window/",
    ])
      expect([url, mayLoad(WEB_EMBED_PARTITION, main(url), hosts)]).toEqual([url, false])
  })

  it("keeps a local guest's main frame on the session host it first loaded", () => {
    const hosts = new WeakMap<object, string>()
    expect(mayLoad(LOCAL_EMBED_PARTITION, main(LOCAL_PAGE), hosts)).toBe(true)
    expect(mayLoad(LOCAL_EMBED_PARTITION, main(`runbook-asset://${HOST}/other.html`), hosts)).toBe(
      true,
    )
    expect(mayLoad(LOCAL_EMBED_PARTITION, main(`runbook-asset://${OTHER}/index.html`), hosts)).toBe(
      false,
    )
    for (const url of ["https://example.com/", "http://127.0.0.1/", "file:///etc/hosts"])
      expect([url, mayLoad(LOCAL_EMBED_PARTITION, main(url), hosts)]).toEqual([url, false])
    // Another guest starts on its own host.
    expect(
      mayLoad(LOCAL_EMBED_PARTITION, main(`runbook-asset://${OTHER}/index.html`, {}), hosts),
    ).toBe(true)
  })

  it("loads no local main frame for a request no guest makes", () => {
    expect(
      mayLoad(LOCAL_EMBED_PARTITION, { url: LOCAL_PAGE, resourceType: "mainFrame" }, new WeakMap()),
    ).toBe(false)
  })

  it("leaves everything but a main frame to the page's own rules, even outside the partition", () => {
    const hosts = new WeakMap<object, string>()
    for (const resourceType of [
      "subFrame",
      "script",
      "stylesheet",
      "image",
      "xhr",
      "media",
      "other",
    ])
      expect(
        mayLoad(
          WEB_EMBED_PARTITION,
          { url: "http://cdn.example/x", resourceType, webContents: guest },
          hosts,
        ),
      ).toBe(true)
  })
})

/** A stand-in session that keeps the handlers it is given. */
function fakeSession() {
  const got: {
    request?: Parameters<EmbedSession["setPermissionRequestHandler"]>[0]
    check?: () => boolean
    device?: () => boolean
    download?: (event: { preventDefault(): void }) => void
    beforeRequest?: Parameters<EmbedSession["webRequest"]["onBeforeRequest"]>[0]
  } = {}
  const embedSession: EmbedSession = {
    setPermissionRequestHandler: (handler) => void (got.request = handler),
    setPermissionCheckHandler: (handler) => void (got.check = handler),
    setDevicePermissionHandler: (handler) => void (got.device = handler),
    on: (_event, listener) => void (got.download = listener),
    webRequest: { onBeforeRequest: (listener) => void (got.beforeRequest = listener) },
  }
  return { embedSession, got }
}

describe("installEmbedSession", () => {
  it("denies every permission, permission check, device and download", () => {
    const { embedSession, got } = fakeSession()
    installEmbedSession(embedSession, WEB_EMBED_PARTITION)
    const answers: boolean[] = []
    for (const permission of [
      "media",
      "geolocation",
      "notifications",
      "fullscreen",
      "clipboard-read",
    ])
      got.request?.(undefined, permission, (granted) => answers.push(granted))
    expect(answers).toEqual([false, false, false, false, false])
    expect(got.check?.()).toBe(false)
    expect(got.device?.()).toBe(false)
    let prevented = false
    got.download?.({ preventDefault: () => (prevented = true) })
    expect(prevented).toBe(true)
  })

  it("cancels each main frame outside its partition, through mayLoad", () => {
    const answers: Record<string, boolean> = {}
    for (const partition of [LOCAL_EMBED_PARTITION, WEB_EMBED_PARTITION] as const) {
      const { embedSession, got } = fakeSession()
      installEmbedSession(embedSession, partition)
      const guest = {}
      for (const url of [LOCAL_PAGE, "https://example.com/"])
        got.beforeRequest?.(
          { url, resourceType: "mainFrame", webContents: guest },
          ({ cancel }) => (answers[`${partition} ${url}`] = cancel),
        )
    }
    expect(answers).toEqual({
      [`${LOCAL_EMBED_PARTITION} ${LOCAL_PAGE}`]: false,
      [`${LOCAL_EMBED_PARTITION} https://example.com/`]: true,
      [`${WEB_EMBED_PARTITION} ${LOCAL_PAGE}`]: true,
      [`${WEB_EMBED_PARTITION} https://example.com/`]: false,
    })
  })
})

describe("hardenEmbedGuest", () => {
  it("opens no window, holds no page open, and picks no Bluetooth device", () => {
    let opens: (() => { action: "deny" }) | undefined
    const listeners = new Map<string, (...args: never[]) => void>()
    const guest: EmbedGuest = {
      setWindowOpenHandler: (handler) => void (opens = handler),
      on: (event: string, listener: (...args: never[]) => void) =>
        void listeners.set(event, listener),
    }
    hardenEmbedGuest(guest)
    expect(opens?.()).toEqual({ action: "deny" })

    let unloadPrevented = false
    const unload = listeners.get("will-prevent-unload") as (event: {
      preventDefault(): void
    }) => void
    unload({ preventDefault: () => (unloadPrevented = true) })
    expect(unloadPrevented).toBe(true)

    let picked: string | undefined
    let pickPrevented = false
    const pick = listeners.get("select-bluetooth-device") as (
      event: { preventDefault(): void },
      devices: unknown,
      callback: (deviceId: string) => void,
    ) => void
    pick(
      { preventDefault: () => (pickPrevented = true) },
      [{ deviceId: "a" }],
      (id) => (picked = id),
    )
    expect([pickPrevented, picked]).toEqual([true, ""])
  })
})
