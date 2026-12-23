import type { Page, TestInfo } from "@playwright/test"
import { saveSessions } from "./bridge.ts"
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
const MISSING = "/no-runbook-here"
/** A scroll to a control stops at a whole pixel, and the control can end within one. */
const WHOLE_WHEN_ROUNDED = 0.98

async function saveAndShowSessions(page: Page, testInfo: TestInfo, count: number): Promise<void> {
  await saveSessions(page, testInfo, count)
  await page.reload()
  await expectFirstDraw(page)
  await expectSessions(page, count)
}

const expectSessions = (page: Page, count: number) =>
  expect(page.getByRole("region", { name: "Recent sessions" }).getByRole("button")).toHaveCount(
    count,
  )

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
    await saveAndShowSessions(first.page, testInfo, 10)
    await first.app.close()

    const { app, page } = await launch({ ...options, args: [MISSING] })
    await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 })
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

  test("begins below the last of two notices, and neither covers the other", async ({ launch }) => {
    const { app, page } = await launch({
      args: [`/no-runbook-here${"/a-folder-with-a-long-name".repeat(12)}`],
      env: { SHELL: "" },
    })
    await runInMain(
      app,
      ({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]?.emit("focus"),
      undefined,
    )
    const notOpened = page.getByRole("alert")
    const pathNotRead = page.getByRole("status", { name: "Newly installed tools may not be found" })
    for (const [width, height] of [
      [1280, 900],
      [1024, 600],
    ] as const) {
      await sizeWindow(app, page, width, height)
      await expect(notOpened).toBeInViewport({ ratio: 1 })
      await expect(pathNotRead).toBeInViewport({ ratio: 1 })
      const above = await notOpened.boundingBox()
      const below = await pathNotRead.boundingBox()
      if (above === null || below === null) throw new Error("A notice isn't drawn.")
      expect(above.y + above.height).toBeLessThanOrEqual(below.y)
      await expectLogoClear(page)
    }
  })

  test("shows each control whole as Tab and Shift+Tab reach it", async ({ launch }, testInfo) => {
    const { app, page } = await launch(options)
    await saveAndShowSessions(page, testInfo, 10)
    await sizeWindow(app, page, 1024, 600)
    const controls = page.getByRole("main").getByRole("button")
    const count = 13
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
