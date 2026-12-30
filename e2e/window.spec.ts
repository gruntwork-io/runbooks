import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { ElectronApplication, Page } from "@playwright/test"
import { readFromMain } from "./main-process.ts"
import {
  clickMenuItem,
  expect,
  expectFirstDraw,
  PAGE,
  recordBrowserOpens,
  runAsPage,
  test,
} from "./fixtures.ts"

/** On Linux the sandbox shows only as seccomp mode: 2 under Chromium's sandbox, 0 without. */
async function rendererConfinement(
  app: ElectronApplication,
): Promise<{ readonly confinement: object; readonly seen: string }> {
  const { pid, sandboxed } = await readFromMain(
    app,
    ({ app: electronApp, BrowserWindow }) => {
      const [appWindow] = BrowserWindow.getAllWindows()
      if (!appWindow) throw new Error("the app has no window")
      const rendererPid = appWindow.webContents.getOSProcessId()
      const metric = electronApp.getAppMetrics().find((m) => m.pid === rendererPid)
      return { pid: rendererPid, sandboxed: metric?.sandboxed }
    },
    undefined,
  )
  if (process.platform !== "linux") return { confinement: { sandboxed }, seen: `pid ${pid}` }
  const status = fs.readFileSync(`/proc/${pid}/status`, "utf8")
  // Chromium rewrites a child's title over its arguments, as one line split by spaces.
  const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split(/[\0 ]/)
  const type = args.find((arg) => arg.startsWith("--type="))?.slice("--type=".length)
  const seccomp = /^Seccomp:\s+(\d+)$/m.exec(status)?.[1]
  const seen = [
    `pid ${pid}`,
    ...status.split("\n").filter((line) => /^(Name|Seccomp|NoNewPrivs|NSpid):/.test(line)),
    ...args.filter((arg) =>
      /^--(type|no-sandbox|no-zygote|enable-sandbox|disable-seccomp)/.test(arg),
    ),
  ].join("; ")
  return { confinement: { type, seccomp }, seen }
}

interface Answer {
  readonly status?: number
  readonly type: string
  readonly body: string | Buffer
}

async function serving(
  respond: (asked: string) => Answer,
  use: (origin: string, asked: readonly string[]) => Promise<void>,
): Promise<void> {
  const asked: string[] = []
  const server = http.createServer((request, response) => {
    const { status = 200, type, body } = respond(request.url ?? "")
    asked.push(request.url ?? "")
    response.writeHead(status, { "Content-Type": type }).end(body)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  try {
    const { port } = server.address() as AddressInfo
    await use(`http://127.0.0.1:${port}`, asked)
  } finally {
    server.close()
  }
}

const RENDERER = path.join(import.meta.dirname, "..", "app-out", "renderer")
const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
}

function fromTheBuild(asked: string): Answer {
  const { pathname } = new URL(asked, "http://127.0.0.1")
  const file = path.join(RENDERER, pathname === "/" ? "index.html" : decodeURIComponent(pathname))
  if (
    !file.startsWith(RENDERER + path.sep) ||
    !fs.statSync(file, { throwIfNoEntry: false })?.isFile()
  )
    return { status: 404, type: "text/plain", body: "" }
  return {
    type: TYPES[path.extname(file)] ?? "application/octet-stream",
    body: fs.readFileSync(file),
  }
}

/** Main refuses a navigation it doesn't allow, and the page never loads again. */
async function reloadsItself(page: Page): Promise<boolean> {
  await page.evaluate(() => Reflect.set(window, "beforeReload", true))
  const loaded = page.waitForEvent("load", { timeout: 15_000 }).then(
    () => true,
    () => false,
  )
  // On a later turn, so this evaluate returns before its page goes.
  await page.evaluate(() => void setTimeout(() => location.reload()))
  return loaded
}

const shownAfterReload = (page: Page) =>
  page.evaluate(() => [location.href, Reflect.get(window, "beforeReload")])

test.describe("the app's window", { tag: "@packaged" }, () => {
  test("shows the renderer's page", async ({ launch }) => {
    const { page } = await launch()
    expect(page.url()).toBe(PAGE)
    await expect(page).toHaveTitle("Gruntwork Runbooks")
  })

  test.describe("logging the inline script it refuses", () => {
    // Through `runAsPage` a caught eval logs no refusal; from a page's own script it does (headless Chromium 143).
    test.use({ consoleErrors: { named: [/^Executing inline script violates /] } })

    test("refuses to run a string as code: eval, Function and an inline script, under the one policy main sends, which has no 'unsafe-eval'", async ({
      launch,
    }) => {
      const { app } = await launch()
      const refused = await runAsPage(
        app,
        `(() => {
            // Each refusal, as the page is told of it: what was refused, and under which policy, as the page got it.
            window.violations = []
            document.addEventListener("securitypolicyviolation", (event) =>
              window.violations.push({
                blocked: event.blockedURI,
                directive: event.effectiveDirective,
                disposition: event.disposition,
                policy: event.originalPolicy,
              }),
            )
            const run = (code) => { try { code(); return "ran" } catch (error) { return error.constructor.name } }
            const inline = document.createElement("script")
            inline.textContent = "window.inlineRan = true"
            document.head.append(inline)
            return {
              eval: run(() => eval("1")),
              Function: run(() => new Function("return 1")),
              inlineScript: window.inlineRan === true ? "ran" : "refused",
              policiesInMarkup: document.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]').length,
            }
          })()`,
      )
      expect(refused).toEqual({
        eval: "EvalError",
        Function: "EvalError",
        inlineScript: "refused",
        policiesInMarkup: 0,
      })
      await expect.poll(() => runAsPage(app, "window.violations.length")).toBe(3)
      const violations = (await runAsPage(app, "window.violations")) as ReadonlyArray<{
        readonly blocked: string
        readonly directive: string
        readonly disposition: string
        readonly policy: string
      }>
      expect(
        violations
          .map(({ blocked, directive, disposition }) => ({ blocked, directive, disposition }))
          .sort((a, b) => a.blocked.localeCompare(b.blocked)),
      ).toEqual([
        { blocked: "eval", directive: "script-src", disposition: "enforce" },
        { blocked: "eval", directive: "script-src", disposition: "enforce" },
        { blocked: "inline", directive: "script-src-elem", disposition: "enforce" },
      ])
      const [policy, ...others] = new Set(violations.map((violation) => violation.policy))
      expect({ others }).toEqual({ others: [] })
      expect(policy).toMatch(/(^|; )script-src 'self'(;|$)/)
      expect(policy).not.toContain("'unsafe-eval'")
      expect(policy).not.toContain("worker-src")
      expect(policy).not.toContain("blob:")
    })
  })

  test.describe("logging the inline styles it refuses", () => {
    // Chromium logs each inline style it refuses, with the hash of what it refused.
    test.use({
      consoleErrors: {
        named: [
          /^Applying inline style violates .* a hash \('sha256-\+mw7CTteeObBJF2rSQuKcFn\+7I4OJiLiT0uDGMphX0A='\)/,
          /^Applying inline style violates .* a hash \('sha256-nqpU83G0JfNbJzddglm8nTwRceVhIB3b1iQelD9f27A='\).* Note that hashes do not apply to event handlers, style attributes /,
        ],
      },
    })

    test("styles its page from its own stylesheet, and refuses an inline one", async ({
      launch,
    }) => {
      const { app, page } = await launch()
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.body).margin))
        .toBe("0px")
      const inline = await runAsPage(
        app,
        `(() => {
            const style = document.createElement("style")
            style.textContent = "body { margin: 77px }"
            document.head.append(style)
            const attribute = document.createElement("p")
            attribute.setAttribute("style", "margin: 77px")
            document.body.append(attribute)
            return [getComputedStyle(document.body).margin, getComputedStyle(attribute).margin]
          })()`,
      )
      expect(inline).toEqual(["0px", "0px"])
    })
  })

  test.describe("logging the files it refuses", () => {
    test.use({
      consoleErrors: { named: [/file:\/\/\S*\/planted\.js/, /file:\/\/\S*\/planted\.css/] },
    })

    test("refuses a script and a stylesheet from a file:// path", async ({ launch }, testInfo) => {
      const script = testInfo.outputPath("planted.js")
      const stylesheet = testInfo.outputPath("planted.css")
      fs.writeFileSync(script, "window.plantedRan = true")
      fs.writeFileSync(stylesheet, "body { margin: 77px }")
      const { app } = await launch()
      const loaded = await runAsPage(
        app,
        `new Promise((resolve) => {
            const settled = (element) => new Promise((done) => {
              element.addEventListener("load", () => done("loaded"))
              element.addEventListener("error", () => done("refused"))
            })
            const script = document.createElement("script")
            script.src = ${JSON.stringify(pathToFileURL(script).href)}
            const stylesheet = document.createElement("link")
            stylesheet.rel = "stylesheet"
            stylesheet.href = ${JSON.stringify(pathToFileURL(stylesheet).href)}
            const both = Promise.all([settled(script), settled(stylesheet)])
            document.head.append(script, stylesheet)
            both.then(([scriptLoad, stylesheetLoad]) => resolve({
              script: scriptLoad,
              ran: window.plantedRan === true,
              stylesheet: stylesheetLoad,
              margin: getComputedStyle(document.body).margin,
            }))
          })`,
      )
      expect(loaded).toEqual({
        script: "refused",
        ran: false,
        stylesheet: "refused",
        margin: "0px",
      })
    })
  })

  test(
    "loads its own page, never the dev server ELECTRON_RENDERER_URL names, once packaged",
    { tag: "@packaged-only" },
    async ({ launch }) => {
      const notTheApp = (): Answer => ({ type: "text/html", body: "<title>Not the app</title>" })
      await serving(notTheApp, async (devServer, asked) => {
        const { page } = await launch({ env: { ELECTRON_RENDERER_URL: devServer } })
        await expect(page).toHaveTitle("Gruntwork Runbooks")
        expect({ url: page.url(), asked }).toEqual({ url: PAGE, asked: [] })
      })
    },
  )

  test("has no require or process", async ({ launch }) => {
    const { page } = await launch()
    expect(await page.evaluate(() => [typeof require, typeof process])).toEqual([
      "undefined",
      "undefined",
    ])
  })

  test("runs its renderer in the OS sandbox", async ({ launch }) => {
    const { app } = await launch()
    const { confinement, seen } = await rendererConfinement(app)
    expect(confinement, seen).toEqual(
      process.platform === "linux" ? { type: "renderer", seccomp: "2" } : { sandboxed: true },
    )
  })

  test("stays on its page, and opens an https link in the browser instead", async ({ launch }) => {
    const { app, page } = await launch()
    const opened = await recordBrowserOpens(app)
    await page.evaluate(() => {
      location.href = "https://example.invalid/away"
    })
    await expect.poll(opened).toEqual(["https://example.invalid/away"])
    await clickMenuItem(app, ["Help", "Documentation"])
    await clickMenuItem(app, ["Help", "Report an Issue"])
    await expect
      .poll(opened)
      .toEqual([
        "https://example.invalid/away",
        "https://runbooks.gruntwork.io/",
        "https://github.com/gruntwork-io/runbooks/issues",
      ])
    // Locators would wait for the refused navigation to finish, and it never does.
    const shown = await page.evaluate(() => [
      location.href,
      document.querySelector("header [role=img]")?.getAttribute("aria-label"),
    ])
    expect(shown).toEqual([PAGE, "Gruntwork Runbooks"])
  })

  test("loads its page again when the page reloads itself", async ({ launch }) => {
    const { page } = await launch()
    expect(await reloadsItself(page)).toBe(true)
    await expectFirstDraw(page)
    expect(await shownAfterReload(page)).toEqual([PAGE, undefined])
  })

  test.describe("logging the local file it may not open", () => {
    test.use({
      consoleErrors: { named: [/^Not allowed to load local resource: file:\/\/\/etc\/hosts$/] },
    })

    test("opens no other window, and opens only an http, https or mailto URL outside the app", async ({
      launch,
    }) => {
      const { app, page } = await launch()
      const opened = await recordBrowserOpens(app)
      const windows = await page.evaluate(() =>
        ["file:///etc/hosts", "https://example.invalid/new", "mailto:ops@example.invalid"].map(
          (url) => window.open(url),
        ),
      )
      expect(windows).toEqual([null, null, null])
      await expect
        .poll(opened)
        .toEqual(["https://example.invalid/new", "mailto:ops@example.invalid"])
      expect(app.windows()).toHaveLength(1)
    })
  })

  test("opens a mailto link it follows in the mail app, and stays on its page", async ({
    launch,
  }) => {
    const { app, page } = await launch()
    const opened = await recordBrowserOpens(app)
    await page.evaluate(() => {
      location.href = "mailto:ops@example.invalid?subject=Runbook"
    })
    await expect.poll(opened).toEqual(["mailto:ops@example.invalid?subject=Runbook"])
    expect(await page.evaluate(() => location.href)).toBe(PAGE)
  })

  test("denies the page every permission it asks for", async ({ launch }) => {
    const { page } = await launch()
    const answers = await page.evaluate(async () => ({
      request: await Notification.requestPermission(),
      check: (await navigator.permissions.query({ name: "geolocation" })).state,
    }))
    expect(answers).toEqual({ request: "denied", check: "denied" })
    // Microphone and camera checks reach the session's handler as "media", which Electron's default grants.
    const devices = await page.evaluate(async () => ({
      microphone: (await navigator.permissions.query({ name: "microphone" })).state,
      camera: (await navigator.permissions.query({ name: "camera" })).state,
    }))
    expect(devices).toEqual({ microphone: "denied", camera: "denied" })
  })

  test("keeps nothing in localStorage across a restart", async ({ launch }) => {
    const first = await launch()
    await first.page.evaluate(() => localStorage.setItem("probe", "kept"))
    expect(await first.page.evaluate(() => localStorage.getItem("probe"))).toBe("kept")
    await first.app.close()

    const second = await launch()
    expect(await second.page.evaluate(() => localStorage.getItem("probe"))).toBeNull()
  })

  test("keeps its user data in a folder named runbooks in the app data folder, when no folder is named", async ({
    launch,
    userDataDir,
  }) => {
    // Electron's app data folder is $XDG_CONFIG_HOME on Linux; on macOS and Windows nothing in the environment does.
    test.skip(process.platform !== "linux", "only Linux's environment can move the app data folder")
    const { app } = await launch({ defaultUserData: { env: { XDG_CONFIG_HOME: userDataDir } } })
    const folders = await readFromMain(
      app,
      ({ app: electronApp }) => ({
        appData: electronApp.getPath("appData"),
        userData: electronApp.getPath("userData"),
      }),
      undefined,
    )
    expect(folders).toEqual({
      appData: userDataDir,
      userData: path.join(userDataDir, "runbooks"),
    })
  })

  test("opens its window when XDG_CONFIG_HOME is relative, and keeps its user data under HOME", async ({
    launch,
  }, testInfo) => {
    test.skip(process.platform !== "linux", "only Linux's environment can move the app data folder")
    const home = testInfo.outputPath("home")
    const cwd = testInfo.outputPath("cwd")
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(cwd, { recursive: true })
    const { app } = await launch({
      cwd,
      defaultUserData: {
        env: { HOME: home, XDG_CONFIG_HOME: "relative", TERM_PROGRAM: "runbooks-e2e" },
      },
    })
    const userData = await readFromMain(
      app,
      ({ app: electronApp }) => electronApp.getPath("userData"),
      undefined,
    )
    expect(userData).toBe(path.join(home, ".config", "runbooks"))
    expect(fs.existsSync(userData)).toBe(true)
    expect(fs.readdirSync(cwd)).toEqual([])
  })
})

test("loads the dev server's page again when the page reloads itself, and opens nothing in the browser", async ({
  launch,
}) => {
  await serving(fromTheBuild, async (devServer, asked) => {
    const { app, page } = await launch({ env: { ELECTRON_RENDERER_URL: devServer } })
    expect(page.url()).toBe(`${devServer}/`)
    const opened = await recordBrowserOpens(app)
    const reloaded = await reloadsItself(page)
    expect(await opened()).toEqual([])
    expect(reloaded).toBe(true)
    await expectFirstDraw(page)
    await expect(page.locator("#root").getByRole("banner")).toBeVisible()
    expect(await shownAfterReload(page)).toEqual([`${devServer}/`, undefined])
    expect(asked.filter((url) => url === "/")).toEqual(["/", "/"])
  })
})
