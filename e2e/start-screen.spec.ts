import fs from "node:fs"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { call } from "./bridge.ts"
import {
  expect,
  expectFirstDraw,
  INSECURE_SESSION_KEY,
  type LaunchOptions,
  test,
} from "./fixtures.ts"
import { resizeMainWindow, runInMain } from "./main-process.ts"

const LEAST_GAP = 12
const MISSING = "/no-runbook-here"

async function saveSessions(page: Page, testInfo: TestInfo, count: number): Promise<void> {
  for (let n = 0; n < count; n++) {
    const folder = testInfo.outputPath(`saved-${n}`)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(`${folder}/runbook.mdx`, `# Saved ${n}\n`)
    const opened = (await call(page, `open-${n}`, "OpenSession", {
      path: `${folder}/runbook.mdx`,
    })) as { readonly value: { readonly session: { readonly session: string } } }
    await call(page, `close-${n}`, "CloseSession", { session: opened.value.session.session })
  }
  await page.reload()
  await expectFirstDraw(page)
  await expectSessions(page, count)
}

const expectSessions = (page: Page, count: number) =>
  expect(page.getByRole("region", { name: "Recent sessions" }).getByRole("button")).toHaveCount(
    count,
  )

async function sizeWindow(app: ElectronApplication, page: Page, width: number, height: number) {
  await resizeMainWindow(app, width, height)
  await expect
    .poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]), {
      message: `This test needs a ${width}x${height} window, which this screen may be too small for.`,
    })
    .toEqual([width, height])
}

async function zoomTo200(app: ElectronApplication, page: Page) {
  const width = await page.evaluate(() => window.innerWidth)
  await runInMain(
    app,
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(2),
    undefined,
  )
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width / 2)
}

const layoutInCssPixels = (page: Page) =>
  page.evaluate(() => {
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
    const bottomPadding = parseFloat(getComputedStyle(one(".welcome")).paddingBottom)
    return {
      gap:
        logo -
        Math.max(
          one(".app-header").getBoundingClientRect().bottom,
          notice?.getBoundingClientRect().bottom ?? 0,
        ),
      spaceAbove: logo - above,
      spaceBelow: below - bottomPadding - one(".welcome-version").getBoundingClientRect().bottom,
      overflow: main.scrollHeight - main.clientHeight,
    }
  })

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
  await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeInViewport({ ratio: 1 })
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

  test("begins below the title bar with 3 saved sessions, at 100% and 200% zoom", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch(options)
    await saveSessions(page, testInfo, 3)
    await sizeWindow(app, page, 1280, 900)
    await expectLogoClear(page)
    await zoomTo200(app, page)
    await expectAllReachable(page)
  })

  test("can all be reached with 10 saved sessions, at 1024x600 and at 200% zoom", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch(options)
    await saveSessions(page, testInfo, 10)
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
    const { app, page } = await launch({ args: [MISSING] })
    await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 })
    await sizeWindow(app, page, 1440, 900)
    await expectCentred(page)
    await expectLogoClear(page)
  })

  test("begins below a notice in a smaller window", async ({ launch }) => {
    const { app, page } = await launch({ args: [MISSING] })
    await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 })
    await sizeWindow(app, page, 1280, 900)
    await expectLogoClear(page)
    await sizeWindow(app, page, 1024, 600)
    await expectLogoClear(page)
  })

  test("begins below a notice with 10 saved sessions", async ({ launch }, testInfo) => {
    const first = await launch(options)
    await saveSessions(first.page, testInfo, 10)
    await first.app.close()

    const { app, page } = await launch({ ...options, args: [MISSING] })
    await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 })
    await expectSessions(page, 10)
    await sizeWindow(app, page, 1280, 900)
    await expectLogoClear(page)
    await sizeWindow(app, page, 1024, 600)
    await expectAllReachable(page)
  })
})
