import path from "node:path"
import type { Page } from "@playwright/test"
import { runInMain } from "./main-process.ts"
import { type Bridge, request } from "./bridge.ts"
import { expect, expectFirstDraw, FIRST_DRAW, PAGE, test } from "./fixtures.ts"

const PRELOAD = path.join(import.meta.dirname, "..", "app-out", "preload", "index.cjs")

const REFUSED = "The engine dropped a message that did not come from the app's page."

function exchange(
  page: Page,
  messages: ReadonlyArray<object>,
  options: { readonly waitMillis: number; readonly until?: ReadonlyArray<string> },
): Promise<
  ReadonlyArray<{
    readonly _tag: string
    readonly requestId: string
  }>
> {
  return page.evaluate(
    ({ outgoing, waitMillis, until }) =>
      new Promise((resolve) => {
        const bridge = Reflect.get(window, "engine") as Bridge
        const ids = new Set(
          outgoing.flatMap((message) => ("id" in message ? [String(message.id)] : [])),
        )
        const heard: Array<{ _tag: string; requestId: string }> = []
        const done = () => {
          stop()
          clearTimeout(timer)
          resolve(heard)
        }
        const stop = bridge.onMessage((text) => {
          const message = JSON.parse(text)
          if (!ids.has(String(message.requestId))) return
          heard.push(message)
          const answered = new Set(heard.filter((m) => m._tag === "Exit").map((m) => m.requestId))
          if (until !== undefined && until.every((id) => answered.has(id))) done()
        })
        const timer = setTimeout(done, waitMillis)
        for (const message of outgoing) bridge.send(JSON.stringify(message))
      }),
    { outgoing: [...messages], waitMillis: options.waitMillis, until: options.until },
  )
}

test.describe("the engine over IPC", () => {
  test("hears nothing from another page in the app's window, and the server sees nothing", async ({
    launch,
  }) => {
    const { app, page, output } = await launch()
    await runInMain(
      app,
      ({ BrowserWindow }) => {
        const [appWindow] = BrowserWindow.getAllWindows()
        void appWindow?.loadURL("data:text/html,<title>Elsewhere</title><p>Not the app</p>")
      },
      undefined,
    )
    await expect(page).toHaveTitle("Elsewhere")
    expect(await page.evaluate(() => typeof Reflect.get(window, "engine"))).toBe("object")
    const heard = await exchange(page, [request("elsewhere", "GetSettings")], { waitMillis: 1500 })
    expect(heard).toEqual([])
    await expect.poll(output).toContain(REFUSED)

    await runInMain(
      app,
      ({ BrowserWindow }, url) => {
        const [appWindow] = BrowserWindow.getAllWindows()
        void appWindow?.loadURL(url)
      },
      PAGE,
    )
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible(FIRST_DRAW)
    const answered = await exchange(page, [request("back", "GetSettings")], {
      waitMillis: 10_000,
      until: ["back"],
    })
    expect(answered.map((message) => message._tag)).toEqual(["Exit"])
    expect(output().split(REFUSED)).toHaveLength(2)
  })

  test("hears nothing from another window showing the app's page", async ({ launch }) => {
    const { app, page, output } = await launch()
    const opened = app.waitForEvent("window")
    await runInMain(
      app,
      ({ BrowserWindow }, { url, preload }) => {
        const [appWindow] = BrowserWindow.getAllWindows()
        if (!appWindow) throw new Error("the app has no window")
        const other = new BrowserWindow({
          show: false,
          webPreferences: {
            preload,
            session: appWindow.webContents.session,
            sandbox: true,
            contextIsolation: true,
          },
        })
        void other.loadURL(url)
      },
      { url: PAGE, preload: PRELOAD },
    )
    const other = await opened
    await expectFirstDraw(other)
    const heard = await exchange(other, [request("other", "GetSettings")], { waitMillis: 1500 })
    expect(heard).toEqual([])
    await expect(other.getByText("Opening…")).toBeVisible()

    const answered = await exchange(page, [request("app", "GetSettings")], {
      waitMillis: 10_000,
      until: ["app"],
    })
    expect(answered.map((message) => message._tag)).toEqual(["Exit"])
    expect(output()).not.toContain(REFUSED)
  })
})
