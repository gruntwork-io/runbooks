import fs from "node:fs"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { call, saveSessions } from "./bridge.ts"
import {
  expect,
  expectFirstDraw,
  INSECURE_SESSION_KEY,
  type LaunchOptions,
  sizeWindow,
  test,
  zoomTo200,
} from "./fixtures.ts"
import { runInMain } from "./main-process.ts"

const LEAST_GAP = 12
const ROOM_UNDER_VERSION = 144
/** With no login shell to ask for PATH, the app says so above the start screen. */
const NO_SHELL = { env: { SHELL: "" } }
/** A scroll to a control stops at a whole pixel, and the control can end within one. */
const WHOLE_WHEN_ROUNDED = 0.98
const SHOWN = 5

async function saveAndShowSessions(page: Page, testInfo: TestInfo, count: number): Promise<void> {
  await saveSessions(page, testInfo, count)
  await page.reload()
  await expectFirstDraw(page)
  await expectSessions(page, count)
}

const recentRows = (page: Page) =>
  page.getByRole("region", { name: "Recent sessions" }).getByRole("button")

const expectSessions = (page: Page, count: number) =>
  expect(recentRows(page)).toHaveCount(Math.min(count, SHOWN))

const titled = (n: number) =>
  `---\ntitle: Launch service ${n}\n---\n\n# Steps\n\n<Command id="create" command="true" />\n\n<Command id="publish" command="true" />\n`

async function saveTitled(page: Page, testInfo: TestInfo, count: number): Promise<void> {
  for (let n = 1; n <= count; n++) {
    const folder = testInfo.outputPath(`titled-${n}`)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(`${folder}/runbook.mdx`, titled(n))
    const opened = (await call(page, `open-${n}`, "OpenSession", {
      path: `${folder}/runbook.mdx`,
    })) as { readonly value: { readonly session: { readonly session: string } } }
    await call(page, `close-${n}`, "CloseSession", { session: opened.value.session.session })
  }
  await page.reload()
  await expectFirstDraw(page)
  await expectSessions(page, count)
}

async function showPathNotice(app: ElectronApplication, page: Page): Promise<void> {
  const notice = page.getByRole("status", { name: "Newly installed tools may not be found" })
  await expect(page.locator(".welcome")).toBeVisible()
  await runInMain(
    app,
    ({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]?.emit("focus"),
    undefined,
  )
  await expect(notice).toBeInViewport({ ratio: 1 })
}

const layoutInCssPixels = (page: Page) =>
  page.evaluate((roomUnderVersion) => {
    const one = (selector: string) => {
      const element = document.querySelector(selector)
      if (element === null) throw new Error(`Nothing matches ${selector}.`)
      return element
    }
    const main = one(".app-main")
    const notice = [...document.querySelectorAll(".session-notice")].at(-1)
    const logo = one(".welcome-logo").getBoundingClientRect().top
    const above =
      notice === undefined
        ? main.getBoundingClientRect().top + parseFloat(getComputedStyle(main).paddingTop)
        : notice.getBoundingClientRect().bottom + parseFloat(getComputedStyle(notice).marginBottom)
    const below =
      main.getBoundingClientRect().bottom - parseFloat(getComputedStyle(main).paddingBottom)
    return {
      gap:
        logo -
        Math.max(
          one(".app-header").getBoundingClientRect().bottom,
          notice?.getBoundingClientRect().bottom ?? 0,
        ),
      spaceAbove: logo - above,
      spaceBelow: below - roomUnderVersion - one(".welcome-version").getBoundingClientRect().bottom,
      overflow: main.scrollHeight - main.clientHeight,
    }
  }, ROOM_UNDER_VERSION)

async function expectLogoClear(page: Page) {
  await expect
    .poll(async () => (await layoutInCssPixels(page)).gap, {
      message: "the gap above the logo, in CSS pixels, which zoom scales, so one least holds",
    })
    .toBeGreaterThanOrEqual(LEAST_GAP)
}

async function expectAllReachable(page: Page) {
  await expectLogoClear(page)
  await expect(page.locator(".welcome-logo")).toBeInViewport({ ratio: 1 })
  const topHeading = page.getByRole("heading", {
    name: /^(Recent sessions|Open a runbook to get started\.)$/,
  })
  await expect(topHeading).toBeInViewport({ ratio: 1 })
  const version = page.getByText(/^Runbooks v/)
  await expect(version).not.toBeInViewport()
  await page.locator(".app-main").hover()
  await page.mouse.wheel(0, 4000)
  await expect(version).toBeInViewport({ ratio: 1 })
  await page.mouse.wheel(0, -4000)
  await expect(page.locator(".welcome-logo")).toBeInViewport({ ratio: 1 })
}

async function expectCentred(page: Page) {
  await expect
    .poll(async () => {
      const { overflow, spaceAbove, spaceBelow } = await layoutInCssPixels(page)
      return { overflow, offCentre: Math.round(Math.abs(spaceAbove - spaceBelow)) }
    })
    .toEqual({ overflow: 0, offCentre: 0 })
}

test.describe("the start screen", () => {
  const options: LaunchOptions = { env: INSECURE_SESSION_KEY }

  test("lists the five sessions used last with their titles and progress, and opens one at its next step", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch(options)
    await sizeWindow(app, page, 1280, 900)
    await saveTitled(page, testInfo, 7)
    const rows = recentRows(page)
    await expect(rows).toHaveText(
      [7, 6, 5, 4, 3].map((n) => new RegExp(`^Launch service ${n}.*0 of 2 steps done · [a-z-]+$`)),
    )
    await expect(rows.first()).toHaveAccessibleName(
      /^Launch service 7 .+ 0 of 2 steps done · [a-z]+-[a-z]+$/,
    )
    await expect(page.getByRole("heading", { level: 2 })).toHaveText([
      "Recent sessions",
      "Open a runbook",
    ])
    const open = await page.getByRole("button", { name: /^Open Runbook…/ }).boundingBox()
    const url = await page.getByRole("button", { name: /^Open from URL…/ }).boundingBox()
    if (open === null || url === null) throw new Error("A button isn't drawn.")
    expect(url.y).toBe(open.y)
    const column = await page.locator(".welcome-recent").boundingBox()
    expect(column?.width).toBe(496)

    await page.getByRole("button", { name: "All sessions…" }).click()
    const dialog = page.getByRole("dialog", { name: "Sessions" })
    const first = (await rows.first().locator(".welcome-recent-session").textContent())!
    await dialog.getByRole("button", { name: `Delete ${first}` }).click()
    await dialog.getByRole("button", { name: "Delete", exact: true }).click()
    await expect(dialog.getByRole("button", { name: `Delete ${first}` })).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    await expect(rows).toHaveText([6, 5, 4, 3, 2].map((n) => new RegExp(`^Launch service ${n}`)))
    await expect(page.getByRole("button", { name: "All sessions…" })).toBeFocused()

    await rows.first().click()
    await expect(page.getByTestId("runbook-name")).toHaveText("Launch service 6")
  })

  test("draws its buttons where they stay, start after start", async ({ launch }, testInfo) => {
    const { app, page } = await launch(options)
    await sizeWindow(app, page, 1280, 900)
    await saveTitled(page, testInfo, 7)
    await page.addInitScript(() => {
      const places: string[] = []
      Object.assign(window, { buttonPlaces: places })
      const look = () => {
        const buttons = [...document.querySelectorAll(".welcome button")]
        if (buttons.length > 0)
          places.push(
            buttons
              .map((button) => {
                const { x, y, width, height } = button.getBoundingClientRect()
                return [x, y, width, height].join()
              })
              .join(" "),
          )
        requestAnimationFrame(look)
      }
      requestAnimationFrame(look)
    })
    for (let start = 0; start < 10; start++) {
      await page.reload()
      await expect(recentRows(page).first()).toContainText("steps done")
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(resolve))
          }),
      )
      const places = await page.evaluate(() => Reflect.get(window, "buttonPlaces") as string[])
      expect(new Set(places).size, `the places of the buttons in start ${start}`).toBe(1)
    }
  })

  test("says under the list that an agent has a session, and leaves the focus on its row", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const folder = testInfo.outputPath("agent-demo")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(`${folder}/runbook.mdx`, titled(1))
    const { page } = await launch({
      env: { ...INSECURE_SESSION_KEY, RUNBOOKS_TEST_AGENT_PORT: "0" },
      settings: { agentAccess: true },
    })
    const endpointFile = `${userDataDir}/agent-mcp.json`
    await expect.poll(() => fs.existsSync(endpointFile)).toBe(true)
    const { url, headers } = JSON.parse(fs.readFileSync(endpointFile, "utf8")) as {
      url: string
      headers: Record<string, string>
    }
    const agent = new Client({ name: "e2e", version: "0" })
    await agent.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
    )
    try {
      const opened = await agent.callTool({
        name: "open_session",
        arguments: { path: `${folder}/runbook.mdx` },
      })
      expect(opened.isError ?? false, JSON.stringify(opened.content)).toBe(false)
      await page.reload()
      const row = recentRows(page)
      await expect(row).toHaveCount(1)
      await row.focus()
      await page.keyboard.down("Enter")
      const said = page.getByRole("alert")
      await expect(said).toContainText("open, so it can't be opened here.")
      await expect(row).toBeFocused()
      await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await expect(row).toBeFocused()
      const list = await row.boundingBox()
      const under = await said.boundingBox()
      if (list === null || under === null) throw new Error("The message isn't drawn.")
      expect(under.y).toBeGreaterThanOrEqual(list.y + list.height)
    } finally {
      await agent.close()
    }
  })

  test("begins below the title bar with 3 saved sessions, at 100% and 200% zoom", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch(options)
    await saveAndShowSessions(page, testInfo, 3)
    await sizeWindow(app, page, 1280, 900)
    await expectLogoClear(page)
    await zoomTo200(app, page)
    await expectAllReachable(page)
  })

  test("can all be reached with 10 saved sessions, at 1024x600 and at 200% zoom", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch(options)
    await saveAndShowSessions(page, testInfo, 10)
    await sizeWindow(app, page, 1024, 600)
    await expectAllReachable(page)
    await sizeWindow(app, page, 1280, 900)
    await zoomTo200(app, page)
    await expectAllReachable(page)
  })

  test("is centred with no saved sessions, and nothing scrolls", async ({ launch }) => {
    const { app, page } = await launch()
    await sizeWindow(app, page, 1440, 900)
    await expectCentred(page)
    await expectLogoClear(page)
  })

  test("is centred in the space under a notice, and nothing scrolls", async ({ launch }) => {
    const { app, page } = await launch(NO_SHELL)
    await showPathNotice(app, page)
    await sizeWindow(app, page, 1440, 1000)
    await expectCentred(page)
    await expectLogoClear(page)
  })

  test("begins below a notice in a smaller window", async ({ launch }) => {
    const { app, page } = await launch(NO_SHELL)
    await showPathNotice(app, page)
    await sizeWindow(app, page, 1280, 900)
    await expectLogoClear(page)
    await sizeWindow(app, page, 1024, 600)
    await expectLogoClear(page)
  })

  test("begins below a notice with 10 saved sessions", async ({ launch }, testInfo) => {
    const first = await launch(options)
    await saveAndShowSessions(first.page, testInfo, 10)
    await first.app.close()

    const { app, page } = await launch({ env: { ...INSECURE_SESSION_KEY, ...NO_SHELL.env } })
    await showPathNotice(app, page)
    await expectSessions(page, 10)
    await sizeWindow(app, page, 1280, 900)
    await expectLogoClear(page)
    await sizeWindow(app, page, 1024, 600)
    await expectAllReachable(page)
  })

  test("can all be reached with no saved sessions in the smallest window", async ({ launch }) => {
    const { app, page } = await launch()
    await sizeWindow(app, page, 1024, 600)
    await expectAllReachable(page)
  })

  test("shows a chosen session's errors in a dialog, and Try again opens it once it is mended", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch(options)
    await saveTitled(page, testInfo, 2)
    const file = testInfo.outputPath("titled-1", "runbook.mdx")
    fs.writeFileSync(file, `${titled(1)}\n<Chapter title="Open">\n`)
    const row = recentRows(page).nth(1)
    await row.click()
    const dialog = page.getByRole("dialog", { name: "Can't open titled-1" })
    await expect(dialog).toContainText("This runbook has 1 error.")
    await expect(dialog).toContainText(file)
    await expect(page.getByRole("alert")).toHaveCount(0)
    await dialog.getByRole("button", { name: "Close" }).click()
    await expect(dialog).toHaveCount(0)
    await expect(row).toBeFocused()

    await row.press("Enter")
    await expect(dialog.getByRole("button", { name: "Try again" })).toBeFocused()
    fs.writeFileSync(file, titled(1))
    await page.keyboard.press("Enter")
    await expect(page.getByTestId("runbook-name")).toHaveText("Launch service 1")
    await expect(page.getByRole("dialog")).toHaveCount(0)
  })

  test("shows each control whole as Tab and Shift+Tab reach it", async ({ launch }, testInfo) => {
    const { app, page } = await launch(options)
    await saveAndShowSessions(page, testInfo, 10)
    await sizeWindow(app, page, 1024, 600)
    const controls = page.getByRole("main").getByRole("button")
    // All sessions…, five sessions, the two ways and the install link.
    const count = 9
    await expect(controls).toHaveCount(count)
    await page.getByRole("banner").getByRole("button", { name: "Menu" }).focus()
    const forward = Array.from({ length: count }, (_, place) => place)
    for (const [key, places] of [
      ["Tab", forward],
      ["Shift+Tab", forward.toReversed().slice(1)],
    ] as const)
      for (const place of places) {
        await page.keyboard.press(key)
        await expect(controls.nth(place)).toBeFocused()
        await expect(controls.nth(place)).toBeInViewport({ ratio: WHOLE_WHEN_ROUNDED })
      }
  })
})
