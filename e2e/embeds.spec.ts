/**
 * The pages a view embeds, as `<webview>` guests of the window, on the real
 * app: main vets each one before it attaches and hardens it once it exists
 * (packages/app-main/src/embeds.ts). Each check here fails the day its
 * piece of the hardening goes:
 *
 * - a site's page loads in the web partition, sandboxed, with no Node and
 *   no preload, and runs its script; one on localhost loads there too;
 * - a page in the runbook's assets/ folder loads in the local partition,
 *   its stylesheet and script with it, while the window's own session
 *   serves the same page only as bytes, and a site's page can't load its
 *   stylesheet;
 * - its relay passes the page's embed messages to the window and the
 *   window's to the page, none from a frame inside it, and none back; a
 *   site's page reaches the window with none;
 * - the relay is all a local page's guest gets: its page has neither the
 *   window's bridge nor Node, and its window.open opens nothing, in the app
 *   or the browser, even from a tag that allows popups;
 * - a local page's storage is its runbook's session's, whose id is the
 *   page's host: another runbook's page can't read it, and the runbook's
 *   next launch, which resumes that session, can;
 * - an attach whose src no guest may show makes no guest, and the tag
 *   can't choose its partition;
 * - a guest opens no window, and its main frame leaves its partition
 *   neither by its own navigation nor by the window's;
 * - a guest's permission requests are denied, and its dialogs return at
 *   once;
 * - the window's field gets what the person types while a guest tries to
 *   take the keyboard focus, and a click on a guest moves the focus into
 *   it.
 *
 * The site is a server of the test's own on 127.0.0.1, which records each
 * path it is asked for, and which a frame also reaches as localhost. The
 * local page is the runbook's own Iframe of a page in its assets/ folder.
 * The window's page makes the vetting's other attaches itself, as a page
 * with a bug, or one a script took over, could.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { readFromMain, runInMain } from "../electron/e2e/main-process.ts"
import { BRIDGE } from "./bridge.ts"
import {
  expect,
  type LaunchOptions,
  type Launched,
  recordBrowserOpens,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"

// A 1x1 PNG, whose URL in the window names the session's host.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
)

/** The local page: Iframe's testdata's, with its stylesheet and script. */
const SITE = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "iframe",
  "testdata",
  "pages",
  "assets",
  "site",
)

/**
 * The site's page: it runs, records each key it gets, and tries to take the
 * keyboard focus every 100 ms.
 */
const PAGE = `<!doctype html><title>site</title><input id="grab"><script>
  window.keys = ""
  document.addEventListener("keydown", (event) => { window.keys += event.key }, true)
  setInterval(() => { window.focus(); document.getElementById("grab").focus() }, 100)
  document.title = "ran"
</script>`

/** A local page that records what it gets from its own window, and posts what it is asked to. */
const RELAY_PAGE = `<!doctype html><title>relay</title><iframe src="./nested.html"></iframe><script>
  window.got = []
  window.addEventListener("message", (event) => { if (event.source === window) window.got.push(event.data) })
  window.post = (data) => parent.postMessage(data, "*")
</script>`

/** A frame inside the relay page, which posts to the page as itself. */
const NESTED_PAGE = `<!doctype html><script>window.post = (data) => parent.postMessage(data, "*")</script>`

/** A local page that shows what it found in its storage, then saves its runbook's name there. */
const STORAGE_PAGE = '<!doctype html><p id="seen"></p><script src="storage.js"></script>\n'
const storageScript = (runbook: string) =>
  `document.getElementById("seen").textContent = localStorage.getItem("token") ?? "nothing"\n` +
  `localStorage.setItem("token", "saved by ${runbook}")\n`

/** A runbook in the test's output folder named `name`, whose one block is a frame of `STORAGE_PAGE`. */
function storageRunbook(testInfo: TestInfo, name: string): string {
  const runbook = testInfo.outputPath(name)
  const page = path.join(runbook, "assets", "storage")
  fs.mkdirSync(page, { recursive: true })
  fs.writeFileSync(path.join(page, "index.html"), STORAGE_PAGE)
  fs.writeFileSync(path.join(page, "storage.js"), storageScript(name))
  fs.writeFileSync(
    path.join(runbook, "runbook.mdx"),
    '# Pages that keep a token\n\n<Iframe id="storage" src="./assets/storage/index.html" title="A page" />\n',
  )
  return runbook
}

/** A server on 127.0.0.1 that answers every path with `PAGE`, and the paths it was asked for. */
async function startSite(): Promise<{ origin: string; asked: string[]; close: () => void }> {
  const asked: string[] = []
  const server = http.createServer((request, response) => {
    asked.push(request.url ?? "")
    response.writeHead(200, { "Content-Type": "text/html" })
    response.end(PAGE)
  })
  await new Promise<void>((listening) => {
    server.listen(0, "127.0.0.1", listening)
  })
  const { port } = server.address() as { port: number }
  return { origin: `http://127.0.0.1:${port}`, asked, close: () => server.close() }
}

/** The site's origin, `http://127.0.0.1:<port>`, by the name localhost. */
const onLocalhost = (origin: string) => origin.replace("127.0.0.1", "localhost")

/** A runbook in the test's output folder, with a form, a picture and frames of `origin`'s pages. */
function embedsRunbook(testInfo: TestInfo, origin: string): string {
  const runbook = testInfo.outputPath("embeds")
  fs.mkdirSync(path.join(runbook, "assets"), { recursive: true })
  fs.cpSync(SITE, path.join(runbook, "assets", "site"), { recursive: true })
  fs.writeFileSync(path.join(runbook, "assets", "pixel.png"), PNG)
  fs.mkdirSync(path.join(runbook, "assets", "relay"))
  fs.writeFileSync(path.join(runbook, "assets", "relay", "index.html"), RELAY_PAGE)
  fs.writeFileSync(path.join(runbook, "assets", "relay", "nested.html"), NESTED_PAGE)
  fs.writeFileSync(
    path.join(runbook, "runbook.mdx"),
    [
      "# Embeds",
      "",
      "![pixel](./assets/pixel.png)",
      "",
      '<Inputs id="form">',
      "```yaml",
      "variables:",
      "  - name: Secret",
      "    type: string",
      "```",
      "</Inputs>",
      "",
      `<Iframe id="site" src="${origin}/page" title="A site" />`,
      "",
      `<Iframe id="localhost" src="${onLocalhost(origin)}/on-localhost" title="A localhost page" />`,
      "",
      '<Iframe id="local" src="./assets/site/index.html" title="A local page" />',
      "",
      '<Iframe id="relay" src="./assets/relay/index.html" title="A relay page" />',
      "",
    ].join("\n"),
  )
  return runbook
}

/** What main has every guest run with, local or a site's, as getLastWebPreferences reads it. */
const HARDENED = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  webSecurity: true,
  webviewTag: false,
  disableDialogs: true,
} as const

interface Guest {
  readonly url: string
  /** The partition whose session the guest runs in, or "another". */
  readonly partition: string
  readonly preferences: Record<string, unknown> | null
}

/** The window's guests, with their sessions and preferences. */
const guestsOf = (app: ElectronApplication): Promise<Guest[]> =>
  readFromMain(
    app,
    ({ session, webContents }) =>
      webContents
        .getAllWebContents()
        .filter((contents) => contents.getType() === "webview")
        .map((contents) => ({
          url: contents.getURL(),
          partition:
            ["persist:embed-local", "persist:embed-web"].find(
              (partition) => contents.session === session.fromPartition(partition),
            ) ?? "another",
          preferences: contents.getLastWebPreferences() as Record<string, unknown> | null,
        })),
    undefined,
  )

/** Runs `code` in the guest whose URL starts with `prefix`, and returns what it gives. */
const inGuest = (app: ElectronApplication, prefix: string, code: string): Promise<unknown> =>
  readFromMain(
    app,
    ({ webContents }, [shown, script]) => {
      const guest = webContents
        .getAllWebContents()
        .find((contents) => contents.getType() === "webview" && contents.getURL().startsWith(shown))
      if (guest === undefined) throw new Error(`no guest shows ${shown}`)
      return guest.executeJavaScript(script, true) as Promise<unknown>
    },
    [prefix, code] as const,
  )

/** Whether the guest whose URL starts with `prefix` loads the stylesheet at `href`, added to its page. */
const stylesheetLoads = (app: ElectronApplication, prefix: string, href: string) =>
  inGuest(
    app,
    prefix,
    `new Promise((loaded) => {
      const link = Object.assign(document.createElement("link"), { rel: "stylesheet", href: ${JSON.stringify(href)} })
      link.onload = () => loaded(true)
      link.onerror = () => loaded(false)
      document.head.append(link)
    })`,
  )

/** Has the window's page add a `<webview>` with these attributes, as a page with a bug could. */
const addWebview = (page: Page, attributes: Record<string, string>) =>
  page.evaluate((asked) => {
    const webview = document.createElement("webview")
    for (const [name, value] of Object.entries(asked)) webview.setAttribute(name, value)
    document.body.append(webview)
  }, attributes)

/** The host of the window's asset URLs: the session's id. */
const sessionHost = async (page: Page) =>
  new URL((await page.locator('img[alt="pixel"]').getAttribute("src")) ?? "").host

/** Opens the runbook on a fresh site, and closes the site after `use`. */
async function withSite(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  testInfo: TestInfo,
  use: (opened: Launched & { origin: string; asked: string[] }) => Promise<void>,
): Promise<void> {
  const site = await startSite()
  try {
    const opened = await launch({ args: [embedsRunbook(testInfo, site.origin)] })
    await expect(opened.page.getByRole("heading", { name: "Embeds", exact: true })).toBeVisible()
    await use({ ...opened, origin: site.origin, asked: site.asked })
  } finally {
    site.close()
  }
}

/** Clicks the site frame's Load page and waits for its page to run. */
async function loadSite(app: ElectronApplication, page: Page, origin: string): Promise<void> {
  await page.locator("#runbook-block-site").getByRole("button", { name: "Load page" }).click()
  await expect.poll(() => inGuest(app, origin, "document.title").catch(() => "")).toBe("ran")
}

/** What a file the window sends a guest to holds. */
const SECRET = "SECRET-CONTENT-e2e"

/** The text each guest shows, together, or "" for one that shows none. */
const shownByGuests = (app: ElectronApplication): Promise<string> =>
  readFromMain(
    app,
    async ({ webContents }) => {
      const guests = webContents.getAllWebContents().filter((c) => c.getType() === "webview")
      const shown = await Promise.all(
        guests.map((guest) =>
          (guest.executeJavaScript('document.body?.innerText ?? ""') as Promise<string>).catch(
            () => "",
          ),
        ),
      )
      return shown.join("\n")
    },
    undefined,
  )

/** Has the window record each message a block's guest sends it, as a view's listener gets them. */
const recordRelayed = (page: Page, block: string) =>
  page.locator(`#runbook-block-${block} webview`).evaluate((webview) => {
    const relayed: unknown[] = []
    Object.assign(webview, { relayed })
    webview.addEventListener("ipc-message", (event) => {
      const { channel, args } = event as Event & { channel: string; args: unknown[] }
      relayed.push([channel, args])
    })
  })

/** What the window has recorded of a block's guest's messages (`recordRelayed`). */
const relayedFrom = (page: Page, block: string) =>
  page
    .locator(`#runbook-block-${block} webview`)
    .evaluate((webview) => (webview as HTMLElement & { relayed: unknown[] }).relayed)

/** How long a test waits for a request that must not come. */
const NOT_ASKED_WITHIN = 1_000

test.describe("embedded pages", () => {
  test("a site's page loads in the web partition, sandboxed, with no Node or preload, and runs", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page, origin, asked }) => {
      await loadSite(app, page, origin)
      const [guest, ...others] = await guestsOf(app)
      expect(others).toEqual([])
      expect(guest).toMatchObject({ url: `${origin}/page`, partition: "persist:embed-web" })
      expect(guest?.preferences).toMatchObject(HARDENED)
      expect(guest?.preferences?.preload).toBeUndefined()
      expect(asked).toEqual(["/page"])
    })
  })

  test("a webview is a flex box, by the <style> Electron puts in its shadow root, which the window's policy allows by its hash", async ({
    launch,
  }) => {
    const { page } = await launch()
    // No src, so no guest: the element alone, which no class of the app's styles.
    await addWebview(page, {})
    const webview = page.locator("body > webview")
    await expect(
      webview,
      "a webview lays itself out with `:host { display: flex; }` in its shadow root; the window's CSP must allow that style by its hash (WEBVIEW_STYLE in app-main's contentSecurityPolicy.ts)",
    ).toHaveCSS("display", "flex")
    expect(
      await webview.evaluate((element) => element.shadowRoot?.querySelector("style")?.textContent),
      "Electron's webview puts another style in its shadow root; recheck WEBVIEW_STYLE, its hash and WEBVIEW_STYLE_CHECKED_ON in app-main's contentSecurityPolicy.ts",
    ).toBe(":host { display: flex; }")
  })

  test("a page in the assets folder loads in the local partition with its stylesheet and script; the window's session serves it as bytes", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page }) => {
      // The block's view loads it at the URL the frame makes for the session.
      const local = `runbook-asset://${await sessionHost(page)}/site/index.html`
      const block = page.locator("#runbook-block-local")
      await block.getByRole("button", { name: "Load page" }).click()
      await expect(block.locator("webview")).toHaveAttribute("src", local)
      await expect
        .poll(() =>
          inGuest(app, local, 'document.getElementById("status").textContent').catch(() => ""),
        )
        .toBe("The script ran.")
      expect(
        await inGuest(app, local, 'getComputedStyle(document.querySelector("h1")).color'),
      ).toBe("rgb(37, 99, 235)")
      expect((await guestsOf(app)).map((guest) => guest.partition)).toEqual(["persist:embed-local"])

      const typeOn = (partition: string | undefined) =>
        readFromMain(
          app,
          async ({ BrowserWindow, session }, [named, url]) => {
            const [appWindow] = BrowserWindow.getAllWindows()
            const served =
              named === undefined ? appWindow?.webContents.session : session.fromPartition(named)
            const response = await served?.fetch(url)
            return response?.headers.get("content-type")
          },
          [partition, local] as const,
        )
      expect(await typeOn("persist:embed-local")).toBe("text/html")
      expect(await typeOn(undefined)).toBe("application/octet-stream")
    })
  })

  test("a page on localhost loads in the web partition, which can't load a stylesheet of the runbook's that the local partition loads", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page, origin }) => {
      const localhost = onLocalhost(origin)
      const block = page.locator("#runbook-block-localhost")
      await expect(block.getByTestId("iframe-location")).toHaveText(new URL(localhost).host)
      await block.getByRole("button", { name: "Load page" }).click()
      await expect.poll(() => inGuest(app, localhost, "document.title").catch(() => "")).toBe("ran")
      expect(await guestsOf(app)).toMatchObject([
        { url: `${localhost}/on-localhost`, partition: "persist:embed-web" },
      ])

      // Only the local partition's session serves runbook-asset://.
      const local = `runbook-asset://${await sessionHost(page)}/site/index.html`
      await page.locator("#runbook-block-local").getByRole("button", { name: "Load page" }).click()
      await expect
        .poll(() => inGuest(app, local, "document.readyState").catch(() => ""))
        .toBe("complete")
      const stylesheet = new URL("style.css", local).href
      expect(await stylesheetLoads(app, local, stylesheet)).toBe(true)
      expect(await stylesheetLoads(app, localhost, stylesheet)).toBe(false)
    })
  })

  test("a local page's relay passes its embed messages to the window and the window's to it, none from a frame inside it and none back; a site's page has none", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page, origin }) => {
      const local = `runbook-asset://${await sessionHost(page)}/relay/index.html`
      await page.locator("#runbook-block-relay").getByRole("button", { name: "Load page" }).click()
      const nestedReady =
        'typeof document.querySelector("iframe").contentWindow.post === "function"'
      await expect.poll(() => inGuest(app, local, nestedReady).catch(() => false)).toBe(true)
      // getLastWebPreferences leaves out `preload`: what the relay does is the check.
      await recordRelayed(page, "relay")

      // The nested frame's goes first, so had it got through it would be there before the page's.
      await inGuest(
        app,
        local,
        [
          'document.querySelector("iframe").contentWindow.post({ type: "runbooks:nested" })',
          'post({ type: "resize" })',
          'post({ type: "runbooks:hello", n: 1 })',
        ].join(";"),
      )
      const hello = ["embed:page-message", [{ type: "runbooks:hello", n: 1 }]]
      await expect.poll(() => relayedFrom(page, "relay")).toEqual([hello])

      await page.locator("#runbook-block-relay webview").evaluate(async (webview) => {
        const send = (webview as HTMLElement & { send(c: string, m: unknown): Promise<void> }).send
        await send.call(webview, "embed:view-message", { type: "plain" })
        await send.call(webview, "embed:view-message", {
          type: "runbooks:inputs",
          inputs: { greeting: "hi" },
        })
      })
      const inputs = { type: "runbooks:inputs", inputs: { greeting: "hi" } }
      await expect
        .poll(() =>
          inGuest(
            app,
            local,
            'got.filter((d) => d.type === "runbooks:inputs" || d.type === "plain")',
          ),
        )
        .toEqual([inputs])
      // What the relay posted reached the page's window, and went no further.
      expect(await relayedFrom(page, "relay")).toEqual([hello])

      // A site's page posts the same, and the window gets nothing of it.
      await loadSite(app, page, origin)
      await recordRelayed(page, "site")
      await inGuest(app, origin, 'parent.postMessage({ type: "runbooks:hello", n: 2 }, "*")')
      await page.waitForTimeout(NOT_ASKED_WITHIN)
      expect(await relayedFrom(page, "site")).toEqual([])
    })
  })

  test("a local page's guest gets its relay and nothing else: no bridge and no Node, and a window.open opens nothing, in the app or the browser", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page, origin }) => {
      const host = await sessionHost(page)
      const relay = `runbook-asset://${host}/relay/index.html`
      await page.locator("#runbook-block-relay").getByRole("button", { name: "Load page" }).click()
      await expect
        .poll(() => inGuest(app, relay, 'typeof post === "function"').catch(() => false))
        .toBe(true)
      // The relay runs in this guest: its page's message reaches the window.
      await recordRelayed(page, "relay")
      await inGuest(app, relay, 'post({ type: "runbooks:hello" })')
      await expect
        .poll(() => relayedFrom(page, "relay"))
        .toEqual([["embed:page-message", [{ type: "runbooks:hello" }]]])
      // The page's own world has neither the window's bridge nor Node.
      const globals = `[typeof window[${JSON.stringify(BRIDGE)}], typeof window.api, typeof require, typeof process]`
      expect(await inGuest(app, relay, globals)).toEqual([
        "undefined",
        "undefined",
        "undefined",
        "undefined",
      ])
      // Nor any other name: next to a frame of its own origin, where no
      // preload runs, its window has only the names RELAY_PAGE's script
      // sets. A frame's index names (its frames, "0" on) are left out.
      const added = `(() => {
        const frame = document.body.appendChild(document.createElement("iframe"))
        const plain = new Set(Object.getOwnPropertyNames(frame.contentWindow))
        frame.remove()
        return Object.getOwnPropertyNames(window)
          .filter((name) => !plain.has(name) && !/^\\d+$/.test(name))
          .sort()
      })()`
      expect(await inGuest(app, relay, added)).toEqual(["got", "post"])

      // A local guest whose tag allows popups, so main's handler is what refuses one.
      const opened = await recordBrowserOpens(app)
      const local = `runbook-asset://${host}/site/index.html`
      await addWebview(page, { src: local, allowpopups: "on" })
      await expect
        .poll(() => inGuest(app, local, "document.readyState").catch(() => ""))
        .toBe("complete")
      // The relay's guest and this one, in either order.
      const localGuest = { partition: "persist:embed-local", preferences: HARDENED }
      expect(await guestsOf(app)).toMatchObject([localGuest, localGuest])
      expect(await inGuest(app, local, `String(window.open("${origin}/popup"))`)).toBe("null")
      expect(await opened()).toEqual([])
      // Playwright counts each guest as a page too, so ask main for its windows.
      expect(
        await readFromMain(
          app,
          ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
          undefined,
        ),
      ).toBe(1)
    })
  })

  test("each runbook's local pages keep their storage apart from another runbook's, and across a relaunch", async ({
    launch,
  }, testInfo) => {
    const runbooks = {
      runbook: storageRunbook(testInfo, "runbook"),
      other: storageRunbook(testInfo, "other"),
    }
    /** Opens runbook `name`, loads its page, and gives what the page found in its storage. */
    const seen = async (name: keyof typeof runbooks): Promise<unknown> => {
      const { app, page } = await launch({ args: [runbooks[name]] })
      await expect(runbookHeading(page, "Pages that keep a token")).toBeVisible()
      await page
        .locator("#runbook-block-storage")
        .getByRole("button", { name: "Load page" })
        .click()
      const found = () =>
        inGuest(app, "runbook-asset://", 'document.getElementById("seen").textContent').catch(
          () => "",
        )
      await expect.poll(found).not.toBe("")
      const text = await found()
      // The next launch reads the storage on disk, where Chromium writes the
      // page's on a schedule of its own.
      await runInMain(
        app,
        ({ session }) => session.fromPartition("persist:embed-local").flushStorageData(),
        undefined,
      )
      await app.close()
      return text
    }

    expect(await seen("runbook")).toBe("nothing")
    expect(await seen("other")).toBe("nothing")
    // The page's storage outlives the app, so "nothing" above means the
    // other runbook's page couldn't see it.
    expect(await seen("runbook")).toBe("saved by runbook")
  })

  test("an attach whose src no guest may show makes no guest, and the tag can't choose the partition", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page, origin }) => {
      for (const src of [
        "file:///etc/hosts",
        "http://example.com/",
        "runbook-asset://not-a-session/index.html",
        "runbooks-app://window/index.html",
        "data:text/html,<p>hi</p>",
      ])
        await addWebview(page, { src })
      // The window's own partition, with Node and a preload: the vetting decides.
      await addWebview(page, {
        src: `${origin}/tagged`,
        partition: "window",
        nodeintegration: "on",
        preload: "file:///tmp/preload.js",
        webpreferences: "contextIsolation=no, sandbox=no",
      })
      await expect
        .poll(async () => (await guestsOf(app)).map((guest) => guest.url))
        .toEqual([`${origin}/tagged`])
      const [guest] = await guestsOf(app)
      expect(guest).toMatchObject({ partition: "persist:embed-web" })
      expect(guest?.preferences).toMatchObject({
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      })
      expect(guest?.preferences?.preload).toBeUndefined()
    })
  })

  test.describe("logging each src main refuses to load", () => {
    // Electron's <webview> logs each src the window sets that main refuses to
    // load (packages/app-main/src/embeds.ts:154): the local guest's site URL
    // and the site guest's file.
    test.use({ consoleErrors: { named: [/^Unexpected error while loading URL\b/] } })

    test("a guest opens no window, and its main frame leaves its partition neither by its own navigation nor the window's", async ({
      launch,
    }, testInfo) => {
      await withSite(launch, testInfo, async ({ app, page, origin, asked }) => {
        await loadSite(app, page, origin)
        expect(await inGuest(app, origin, `String(window.open("${origin}/popup"))`)).toBe("null")
        // A tag can ask for popups; main still opens no window for its guest.
        await addWebview(page, { src: `${origin}/allows-popups`, allowpopups: "on" })
        await expect
          .poll(() => inGuest(app, `${origin}/allows-popups`, "document.title").catch(() => ""))
          .toBe("ran")
        expect(
          await inGuest(app, `${origin}/allows-popups`, `String(window.open("${origin}/popup"))`),
        ).toBe("null")

        const local = `runbook-asset://${await sessionHost(page)}/site/index.html`
        await addWebview(page, { src: local, id: "local" })
        await expect
          .poll(() => inGuest(app, local, "document.readyState").catch(() => ""))
          .toBe("complete")
        await inGuest(app, local, `location.href = "${origin}/from-the-page"; true`)
        await page.evaluate(
          (url) => document.getElementById("local")?.setAttribute("src", url),
          `${origin}/from-the-window`,
        )
        // The window sets the site guest's src to a file: no will-navigate sees
        // that, and a browser loads a file it is sent to.
        const secret = testInfo.outputPath("secret.txt")
        fs.writeFileSync(secret, SECRET)
        await page.evaluate(
          (url) => document.querySelector("#runbook-block-site webview")?.setAttribute("src", url),
          pathToFileURL(secret).href,
        )
        await page.waitForTimeout(NOT_ASKED_WITHIN)
        expect(await shownByGuests(app)).not.toContain(SECRET)

        expect(asked).toEqual(["/page", "/allows-popups"])
        // Playwright counts each guest as a page too, so ask main for its windows.
        expect(
          await readFromMain(
            app,
            ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
            undefined,
          ),
        ).toBe(1)
        expect((await guestsOf(app)).map((guest) => guest.partition).sort()).toEqual([
          "persist:embed-local",
          "persist:embed-web",
          "persist:embed-web",
        ])
      })
    })
  })

  test("a guest's permission requests are denied, and its dialogs return at once", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page, origin }) => {
      await loadSite(app, page, origin)
      expect(await inGuest(app, origin, "Notification.requestPermission()")).toBe("denied")
      expect(
        await inGuest(
          app,
          origin,
          'navigator.permissions.query({ name: "geolocation" }).then((s) => s.state)',
        ),
      ).toBe("denied")
      expect(await inGuest(app, origin, 'alert("a"); confirm("b")')).toBe(false)
    })
  })

  test("the window's field gets what the person types while a guest tries to take the focus", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page, origin }) => {
      await trust(page)
      await loadSite(app, page, origin)
      // Long enough for the page to try to take the focus a few times.
      await page.waitForTimeout(500)
      const field = page.locator("#runbook-block-form").getByRole("textbox").first()
      await field.click()
      await page.keyboard.type("hunter2", { delay: 50 })
      await expect(field).toHaveValue("hunter2")
      expect(await inGuest(app, origin, "window.keys")).toBe("")
    })
  })

  test("a click on a guest moves the keyboard focus out of the window and into it", async ({
    launch,
  }, testInfo) => {
    await withSite(launch, testInfo, async ({ app, page, origin }) => {
      // Playwright emulates focus for its pages, which also keeps a click
      // from moving the keyboard focus into a guest. The app doesn't.
      const cdp = await page.context().newCDPSession(page)
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false })
      await loadSite(app, page, origin)
      const focus = () =>
        page.evaluate(() => ({
          focused: document.activeElement?.getAttribute("title"),
          inWindow: document.hasFocus(),
        }))
      // Typing can't show where the focus went: keys Playwright types after
      // its click reaches the guest arrive nowhere. Its click doesn't always
      // take either, so it clicks until one does.
      const guest = page.locator("#runbook-block-site webview")
      await expect(async () => {
        await guest.click()
        await expect.poll(focus, { timeout: 1_000 }).toEqual({ focused: "A site", inWindow: false })
      }).toPass({ timeout: 30_000 })
    })
  })
})
