import fs from "node:fs"
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { saveSessions } from "./bridge.ts"
import {
  clickMenuItem,
  dialogPicks,
  expect,
  expectFirstDraw,
  INSECURE_SESSION_KEY,
  type LaunchOptions,
  runbookHeading,
  test,
  sizeWindow,
  trust,
  zoomTo200,
} from "./fixtures.ts"

const TLS = path.resolve(import.meta.dirname, "..", "testdata/test-fixtures/tls")
const GAP = 16
const FOCUS_RING_PX = 4
const LEAST_LIST = 64

const AGENT_PORT = { RUNBOOKS_TEST_AGENT_PORT: "0" }

const ACCESS_ON: LaunchOptions = {
  env: AGENT_PORT,
  settings: { agentAccess: true },
}

const bodyOf = (dialog: Locator) => dialog.locator('[data-slot="dialog-body"]')

const closeOf = (dialog: Locator) => dialog.getByRole("button", { name: "Close", exact: true })

const menuItem = async (page: Page, name: string) => {
  await page.getByRole("button", { name: "Menu" }).click()
  await page.getByRole("menuitem", { name }).click()
}

const runFromPalette = async (page: Page, name: string) => {
  await page.keyboard.press("ControlOrMeta+k")
  const palette = page.getByRole("dialog", { name: "Command Palette" })
  await palette.getByRole("combobox").fill(name)
  await palette.getByRole("option", { name }).click()
}

const settled = (dialog: Locator) =>
  dialog.evaluate((element) => Promise.all(element.getAnimations().map((each) => each.finished)))

async function openAgentAccess(page: Page): Promise<Locator> {
  await menuItem(page, "AI Agent Access…")
  const dialog = page.getByRole("dialog", { name: "AI Agent Access" })
  await expect(dialog.getByRole("button", { name: "Copy HTTP configuration" })).toBeAttached()
  await settled(dialog)
  return dialog
}

const edges = (dialog: Locator) =>
  dialog.evaluate((element) => {
    const { top, bottom } = element.getBoundingClientRect()
    return { top: Math.round(top), bottom: Math.round(bottom) }
  })

async function expectToFill(page: Page, dialog: Locator) {
  const height = await page.evaluate(() => window.innerHeight)
  await settled(dialog)
  await expect.poll(() => edges(dialog)).toEqual({ top: GAP, bottom: height - GAP })
  await expect(closeOf(dialog)).toBeInViewport({ ratio: 1 })
}

async function expectToFit(page: Page, dialog: Locator) {
  const height = await page.evaluate(() => window.innerHeight)
  await expect.poll(async () => (await edges(dialog)).top).toBeGreaterThanOrEqual(GAP)
  await expect.poll(async () => (await edges(dialog)).bottom).toBeLessThanOrEqual(height - GAP)
  await expect(closeOf(dialog)).toBeInViewport({ ratio: 1 })
}

const scrolls = (box: Locator) =>
  box.evaluate((element) => element.scrollHeight > element.clientHeight)

async function scrollToItsEnd(dialog: Locator) {
  const close = closeOf(dialog)
  const before = await close.boundingBox()
  await bodyOf(dialog).evaluate((element) => (element.scrollTop = element.scrollHeight))
  await expect(dialog.getByRole("button", { name: "Copy HTTP configuration" })).toBeInViewport({
    ratio: 1,
  })
  await expect(close).toBeInViewport({ ratio: 1 })
  expect(await close.boundingBox()).toEqual(before)
  expect(
    await close.evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    }),
  ).toBe(true)
}

const sideways = (dialog: Locator) =>
  dialog.evaluate((element) => {
    const { left, right } = element.getBoundingClientRect()
    return {
      inWindow: left >= 0 && right <= window.innerWidth,
      scrolled: [element, ...element.querySelectorAll("*")]
        .filter(({ scrollWidth, clientWidth }) => scrollWidth > clientWidth)
        .filter((each) => /auto|scroll/.test(getComputedStyle(each).overflowX))
        .map((each) => each.className),
    }
  })

async function expectAllReachable(page: Page, dialog: Locator, controls: number) {
  const height = await page.evaluate(() => window.innerHeight)
  await settled(dialog)
  await expect.poll(async () => (await edges(dialog)).top).toBeGreaterThanOrEqual(GAP)
  await expect.poll(async () => (await edges(dialog)).bottom).toBeLessThanOrEqual(height - GAP)
  expect(await sideways(dialog)).toEqual({ inWindow: true, scrolled: [] })
  for (let n = 0; n < controls; n++) {
    await page.keyboard.press("Tab")
    await expect.poll(() => ringInView(page), `Tab ${n + 1}`).toBe(true)
  }
}

const focused = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement
    if (element === null) return ""
    const label = element.closest("label")?.querySelector("strong")?.textContent
    return element.getAttribute("aria-label") ?? label ?? element.textContent ?? ""
  })

const ringInView = (page: Page) =>
  page.evaluate((ring) => {
    const element = document.activeElement
    const dialog = element?.closest('[data-slot="dialog-content"]')
    if (!element || !dialog) return false
    const box = element.closest('[data-slot="dialog-body"]') ?? dialog
    const control = element.getBoundingClientRect()
    const within = box.getBoundingClientRect()
    return (
      control.top - ring >= within.top &&
      control.bottom + ring <= within.bottom &&
      control.left - ring >= within.left &&
      control.right + ring <= within.right
    )
  }, FOCUS_RING_PX)

async function expectTabOrder(page: Page, order: ReadonlyArray<string>) {
  for (const name of order) {
    await expect.poll(() => focused(page)).toBe(name)
    await expect.poll(() => ringInView(page), name).toBe(true)
    await page.keyboard.press("Tab")
  }
}

const AGENT_ORDER = [
  "Allow AI agents to connect",
  "Ask me before an agent runs a block, uses a login, or stops or resets what I started",
  "Copy Claude Code command",
  "Copy HTTP configuration",
  "Done",
  "Close",
]

/** Done stays where it is, in view, however far what is above it scrolls. */
async function expectDoneToStay(dialog: Locator) {
  const done = dialog.getByRole("button", { name: "Done", exact: true })
  await settled(dialog)
  await expect(done).toBeInViewport({ ratio: 1 })
  await expect(bodyOf(dialog).getByRole("button", { name: "Done", exact: true })).toHaveCount(0)
  const before = await done.boundingBox()
  await bodyOf(dialog).evaluate((element) => (element.scrollTop = element.scrollHeight))
  await expect(done).toBeInViewport({ ratio: 1 })
  expect(await done.boundingBox()).toEqual(before)
  await bodyOf(dialog).evaluate((element) => (element.scrollTop = 0))
}

test("Done stays in view in AI Agent Access and Custom CA Certificate at 1024x600 and at 200% zoom, with only what is above it scrolling", async ({
  launch,
  userDataDir,
}) => {
  const bundle = path.join(userDataDir, "two-certificates.pem")
  fs.writeFileSync(
    bundle,
    ["ca.pem", "localhost-cert.pem"]
      .map((file) => fs.readFileSync(path.join(TLS, file), "utf8"))
      .join(""),
  )
  const { app, page } = await launch(ACCESS_ON)
  await sizeWindow(app, page, 1024, 600)
  await dialogPicks(app, bundle)

  const access = await openAgentAccess(page)
  await expect.poll(() => scrolls(bodyOf(access))).toBe(true)
  await expectDoneToStay(access)
  await access.getByRole("button", { name: "Done", exact: true }).click()
  await expect(access).toBeHidden()

  await menuItem(page, "Custom CA Certificate…")
  const ca = page.getByRole("dialog", { name: "Custom CA Certificate" })
  await ca.getByRole("button", { name: "Choose File…" }).click()
  await expect(ca.getByRole("listitem")).toHaveCount(2)
  await expectDoneToStay(ca)

  await zoomTo200(app, page)
  await expect.poll(() => scrolls(bodyOf(ca))).toBe(true)
  await expectDoneToStay(ca)
  await ca.getByRole("button", { name: "Done", exact: true }).click()
  await expect(ca).toBeHidden()

  await runFromPalette(page, "AI Agent Access…")
  await expect(access.getByRole("button", { name: "Copy HTTP configuration" })).toBeAttached()
  await expect.poll(() => scrolls(bodyOf(access))).toBe(true)
  await expectDoneToStay(access)
})

test("AI agent access turned on in a 1024x600 window stays on when Done, in view without scrolling, closes the dialog", async ({
  launch,
}) => {
  const { app, page } = await launch({ env: AGENT_PORT })
  await sizeWindow(app, page, 1024, 600)
  await menuItem(page, "AI Agent Access…")
  const dialog = page.getByRole("dialog", { name: "AI Agent Access" })
  await dialog.getByTestId("agent-access-enabled").click()
  await expect(dialog.getByRole("button", { name: "Copy HTTP configuration" })).toBeAttached()
  await settled(dialog)
  const done = dialog.getByRole("button", { name: "Done", exact: true })
  await expect(done).toBeInViewport({ ratio: 1 })
  await done.click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId("agent-indicator")).toContainText("AI agent access is on")
})

test("a dialog you open to use closes on Escape and on its close button, a question has no close button and Escape changes nothing, and the focus goes back", async ({
  launch,
}, testInfo) => {
  const folder = testInfo.outputPath("running")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, "runbook.mdx"),
    '# Running\n\n<Command id="wait" command="sleep 60" />\n',
  )
  const { page } = await launch({ env: INSECURE_SESSION_KEY, args: [folder] })
  await expect(runbookHeading(page, "Running")).toBeVisible()
  await trust(page)
  await page.getByRole("button", { name: "Run", exact: true }).click()
  const status = page.locator("#runbook-block-wait .block-status")
  await expect(status).toHaveText(/Running/)

  const menu = page.getByRole("button", { name: "Menu" })
  const choose = async (name: string) => {
    await menu.focus()
    await page.keyboard.press("Enter")
    await page.getByRole("menuitem", { name }).focus()
    await page.keyboard.press("Enter")
  }

  for (const [item, title] of [
    ["AI Agent Access…", "AI Agent Access"],
    ["Custom CA Certificate…", "Custom CA Certificate"],
    ["Open from URL…", "Open from URL"],
    ["Switch Session…", "Sessions"],
  ] as const) {
    const dialog = page.getByRole("dialog", { name: title })
    for (const close of [() => page.keyboard.press("Escape"), () => closeOf(dialog).click()]) {
      await choose(item)
      await expect(closeOf(dialog)).toBeVisible()
      await close()
      await expect(dialog).toHaveCount(0)
      await expect(menu).toBeFocused()
    }
  }

  const question = page.getByRole("alertdialog", { name: "Stop the running script?" })
  for (const answer of [
    () => page.keyboard.press("Escape"),
    () => question.getByRole("button", { name: "Keep running" }).click(),
  ]) {
    await choose("Start New Session")
    await expect(question).toBeVisible()
    await expect(closeOf(question)).toHaveCount(0)
    await answer()
    await expect(question).toHaveCount(0)
    await expect(menu).toBeFocused()
    await expect(status).toHaveText(/Running/)
  }
})

test.describe("a dialog taller than the window", () => {
  test("leaves 16px above and below it, keeps its close button while it scrolls, at 100% and 200% zoom", async ({
    launch,
  }) => {
    const { app, page } = await launch(ACCESS_ON)
    await sizeWindow(app, page, 1024, 600)
    const dialog = await openAgentAccess(page)
    await expectToFill(page, dialog)
    await expect(dialog.getByRole("heading", { name: "AI Agent Access" })).toBeInViewport({
      ratio: 1,
    })
    await expect(closeOf(dialog)).toHaveCSS("opacity", "1")
    await expect(closeOf(dialog)).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
    await scrollToItsEnd(dialog)

    await sizeWindow(app, page, 1280, 900)
    await zoomTo200(app, page)
    await expectToFill(page, dialog)
    await bodyOf(dialog).evaluate((element) => (element.scrollTop = 0))
    await expect(dialog.getByRole("heading", { name: "AI Agent Access" })).toBeInViewport({
      ratio: 1,
    })
    await scrollToItsEnd(dialog)
  })

  test("takes the focus and Tab as before, scrolls from the keyboard, and clips neither a focus ring nor what floats over it", async ({
    launch,
  }) => {
    const { app, page } = await launch(ACCESS_ON)
    await sizeWindow(app, page, 1280, 900)
    const dialog = await openAgentAccess(page)
    await expectTabOrder(page, [...AGENT_ORDER, AGENT_ORDER[0] as string])

    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await openAgentAccess(page)
    await zoomTo200(app, page)
    await expectToFill(page, dialog)
    const box = bodyOf(dialog)
    await expect.poll(() => scrolls(box)).toBe(true)
    await expectTabOrder(page, [...AGENT_ORDER, ...AGENT_ORDER])
    for (const name of [...AGENT_ORDER].reverse()) {
      await page.keyboard.press("Shift+Tab")
      await expect.poll(() => focused(page)).toBe(name)
      await expect.poll(() => ringInView(page), name).toBe(true)
    }

    for (const key of ["PageDown", "ArrowDown"]) {
      await box.evaluate((element) => (element.scrollTop = 0))
      await dialog.getByTestId("agent-access-enabled").focus()
      await page.keyboard.press(key)
      await expect.poll(() => box.evaluate((element) => element.scrollTop), key).toBeGreaterThan(0)
    }

    expect(
      await box.evaluate((element) => {
        const floating = document.createElement("div")
        floating.style.cssText = "position: fixed; top: -12px; left: 0; width: 8px; height: 8px"
        element.append(floating)
        const { x, y } = floating.getBoundingClientRect()
        const seen = document.elementFromPoint(x + 4, y + 4) === floating
        floating.remove()
        return seen
      }),
    ).toBe(true)
  })

  test("Sessions with 20 sessions shrinks its list, and nothing else of it scrolls", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({ env: INSECURE_SESSION_KEY })
    await saveSessions(page, testInfo, 20)
    await page.reload()
    await expectFirstDraw(page)
    await sizeWindow(app, page, 1024, 600)
    await clickMenuItem(app, ["File", "Switch Session…"])
    const dialog = page.getByRole("dialog", { name: "Sessions" })
    const list = dialog.locator(".sessions-groups")
    await expect(list.getByRole("listitem")).toHaveCount(20)

    const expectOnlyTheListToScroll = async () => {
      await expectToFit(page, dialog)
      await expect(dialog.getByRole("heading", { name: "Sessions" })).toBeInViewport({ ratio: 1 })
      await expect(dialog.getByRole("searchbox")).toBeInViewport({ ratio: 1 })
      await expect.poll(() => scrolls(list)).toBe(true)
      await expect.poll(() => scrolls(bodyOf(dialog))).toBe(false)
    }
    await expectOnlyTheListToScroll()
    await sizeWindow(app, page, 1280, 900)
    await zoomTo200(app, page)
    await expectOnlyTheListToScroll()
  })

  test("Open from URL with an error and Custom CA Certificate fit, the certificates alone scrolling", async ({
    launch,
    userDataDir,
  }) => {
    const { app, page } = await launch()
    await sizeWindow(app, page, 1024, 600)
    await clickMenuItem(app, ["File", "Open from URL…"])
    const url = page.getByRole("dialog", { name: "Open from URL" })
    await url.getByRole("textbox", { name: "Runbook URL" }).fill("not-a-link")
    await page.keyboard.press("Enter")
    await expect(url.getByRole("alert")).toBeVisible()
    await expectToFit(page, url)
    await page.keyboard.press("Escape")

    const bundle = path.join(userDataDir, "two-certificates.pem")
    fs.writeFileSync(
      bundle,
      ["ca.pem", "localhost-cert.pem"]
        .map((file) => fs.readFileSync(path.join(TLS, file), "utf8"))
        .join(""),
    )
    await dialogPicks(app, bundle)
    await menuItem(page, "Custom CA Certificate…")
    const ca = page.getByRole("dialog", { name: "Custom CA Certificate" })
    await ca.getByRole("button", { name: "Choose File…" }).click()
    await expect(ca.getByRole("listitem")).toHaveCount(2)
    await expectToFit(page, ca)

    await sizeWindow(app, page, 1280, 900)
    await zoomTo200(app, page)
    await expectToFit(page, ca)
    await expect.poll(() => scrolls(ca.getByRole("list"))).toBe(true)
    await expect.poll(() => scrolls(bodyOf(ca))).toBe(false)
    await expect(ca.getByRole("button", { name: "Done" })).toBeInViewport({ ratio: 1 })
  })
})

const UNBROKEN = "a".repeat(200)

test("a long name without a space wraps inside Open from URL, Custom CA Certificate and Sessions", async ({
  launch,
  userDataDir,
}, testInfo) => {
  const { app, page } = await launch({ env: INSECURE_SESSION_KEY })
  await saveSessions(page, testInfo, 1)
  await page.reload()
  await expectFirstDraw(page)
  await sizeWindow(app, page, 1024, 600)

  await clickMenuItem(app, ["File", "Open from URL…"])
  const url = page.getByRole("dialog", { name: "Open from URL" })
  await url.getByRole("textbox", { name: "Runbook URL" }).fill(`github.com/${UNBROKEN}`)
  await page.keyboard.press("Enter")
  await expect(url.getByRole("alert")).toContainText(UNBROKEN)
  await settled(url)
  expect.soft(await sideways(url)).toEqual({ inWindow: true, scrolled: [] })
  await page.keyboard.press("Escape")

  const bundle = path.join(userDataDir, `${UNBROKEN}.pem`)
  fs.copyFileSync(path.join(TLS, "ca.pem"), bundle)
  await dialogPicks(app, bundle)
  await menuItem(page, "Custom CA Certificate…")
  const ca = page.getByRole("dialog", { name: "Custom CA Certificate" })
  await ca.getByRole("button", { name: "Choose File…" }).click()
  await expect(ca.getByRole("listitem")).toHaveCount(1)
  await page.keyboard.press("Escape")
  await expect(ca).toBeHidden()
  await app.close()
  fs.chmodSync(bundle, 0o000)
  const again = await launch({ env: INSECURE_SESSION_KEY })
  await sizeWindow(again.app, again.page, 1024, 600)
  await menuItem(again.page, "Custom CA Certificate…")
  const broken = again.page.getByRole("dialog", { name: "Custom CA Certificate" })
  await expect(broken.getByText("Not trusted:")).toContainText(UNBROKEN)
  await settled(broken)
  expect.soft(await sideways(broken)).toEqual({ inWindow: true, scrolled: [] })
  await again.page.keyboard.press("Escape")

  await clickMenuItem(again.app, ["File", "Switch Session…"])
  const sessions = again.page.getByRole("dialog", { name: "Sessions" })
  await sessions.getByRole("searchbox").fill(UNBROKEN)
  await expect(sessions.getByText("No sessions match")).toContainText(UNBROKEN)
  await settled(sessions)
  expect.soft(await sideways(sessions)).toEqual({ inWindow: true, scrolled: [] })
})

test.describe("in a 1024x600 window at 200% zoom", () => {
  test("AI Agent Access, Open from URL with an error and Custom CA Certificate fit, and Tab brings each control into view", async ({
    launch,
    userDataDir,
  }) => {
    const { app, page } = await launch(ACCESS_ON)
    await sizeWindow(app, page, 1024, 600)
    const access = await openAgentAccess(page)
    await zoomTo200(app, page)
    await expect(closeOf(access)).toBeInViewport({ ratio: 1 })
    await expectAllReachable(page, access, AGENT_ORDER.length * 2)
    await page.keyboard.press("Escape")
    await expect(access).toBeHidden()

    await runFromPalette(page, "Open from URL…")
    const url = page.getByRole("dialog", { name: "Open from URL" })
    await url.getByRole("textbox", { name: "Runbook URL" }).fill("not-a-link")
    await page.keyboard.press("Enter")
    await expect(url.getByRole("alert")).toBeVisible()
    await expect(closeOf(url)).toBeInViewport({ ratio: 1 })
    await url.getByRole("textbox", { name: "Runbook URL" }).focus()
    await expectAllReachable(page, url, 8)
    await page.keyboard.press("Escape")
    await expect(url).toBeHidden()

    const bundle = path.join(userDataDir, `${"a-long-name-".repeat(15)}.pem`)
    fs.copyFileSync(path.join(TLS, "ca.pem"), bundle)
    await dialogPicks(app, bundle)
    await runFromPalette(page, "Custom CA Certificate…")
    const ca = page.getByRole("dialog", { name: "Custom CA Certificate" })
    await ca.getByRole("button", { name: "Choose File…" }).click()
    await expect(ca.getByRole("listitem")).toHaveCount(1)
    await expect
      .poll(() => ca.getByRole("list").evaluate((element) => element.clientHeight))
      .toBeGreaterThanOrEqual(LEAST_LIST)
    await expect(closeOf(ca)).toBeInViewport({ ratio: 1 })
    await expectAllReachable(page, ca, 8)
  })

  test("Sessions and the question before a running script is stopped fit, and Tab brings each control into view", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("running")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      '# Running\n\n<Command id="wait" command="sleep 60" />\n',
    )
    const { app, page } = await launch({ env: INSECURE_SESSION_KEY, args: [folder] })
    await expect(runbookHeading(page, "Running")).toBeVisible()
    await saveSessions(page, testInfo, 4)
    await trust(page)
    await page.getByRole("button", { name: "Run", exact: true }).click()
    await expect(page.locator("#runbook-block-wait .block-status")).toHaveText(/Running/)

    await sizeWindow(app, page, 1024, 600)
    await menuItem(page, "Switch Session…")
    const sessions = page.getByRole("dialog", { name: "Sessions" })
    await expect(sessions.getByRole("listitem")).toHaveCount(5)
    await zoomTo200(app, page)
    await expect(closeOf(sessions)).toBeInViewport({ ratio: 1 })
    await sessions.getByRole("searchbox").focus()
    await expectAllReachable(page, sessions, 10)

    await sessions.getByRole("button", { name: /Used/, disabled: false }).first().click()
    const question = page.getByRole("alertdialog")
    await expect(question).toContainText("Stop the running script?")
    await expectAllReachable(page, question, 4)
  })
})

test("a click on a dialog's text lets the keyboard scroll it, and Escape still closes it", async ({
  launch,
}) => {
  const { app, page } = await launch(ACCESS_ON)
  await sizeWindow(app, page, 1024, 600)
  const dialog = await openAgentAccess(page)
  await dialog.getByRole("heading", { name: "AI Agent Access" }).click()
  const scrolled = () => bodyOf(dialog).evaluate((element) => element.scrollTop)
  await page.keyboard.press("PageDown")
  await expect.poll(scrolled).toBeGreaterThan(0)
  await page.keyboard.press("Home")
  await expect.poll(scrolled).toBe(0)
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
})

test("the palette is the size and in the place it was, with no scroll box of a dialog's", async ({
  launch,
}) => {
  const { app, page } = await launch()
  const palette = page.getByRole("dialog", { name: "Command Palette" })
  for (const { width, height, at } of [
    { width: 1024, height: 600, at: { x: 256, y: 107.5, width: 512, height: 385 } },
    { width: 1280, height: 900, at: { x: 384, y: 257.5, width: 512, height: 385 } },
  ]) {
    await sizeWindow(app, page, width, height)
    await page.keyboard.press("ControlOrMeta+k")
    await expect.poll(() => palette.boundingBox()).toEqual(at)
    await expect(bodyOf(palette)).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(palette).toBeHidden()
  }
})

for (const { system, chosen } of [
  { system: "dark", chosen: "light" },
  { system: "light", chosen: "dark" },
] as const)
  test(`the page, menus, dialogs and lists take the ${chosen} theme's color scheme on a ${system} system`, async ({
    launch,
  }) => {
    const { page } = await launch()
    await page.emulateMedia({ colorScheme: system })
    await page.getByRole("button", { name: "Menu" }).click()
    await page.getByRole("menuitemradio", { name: chosen === "dark" ? "Dark" : "Light" }).click()
    await expect(page.locator("html")).toHaveCSS("color-scheme", chosen)
    await page.getByRole("button", { name: "Menu" }).click()
    await expect(page.getByRole("menu")).toHaveCSS("color-scheme", chosen)
    await page.keyboard.press("Escape")
    await expect(page.getByRole("menu")).toBeHidden()
    await page.keyboard.press("ControlOrMeta+k")
    const palette = page.getByRole("dialog", { name: "Command Palette" })
    await expect(palette.locator("[cmdk-list]")).toHaveCSS("color-scheme", chosen)
    await settled(palette)
    await page.keyboard.press("Escape")
    await expect(palette).toBeHidden()
    await menuItem(page, "Custom CA Certificate…")
    await expect(page.getByRole("dialog", { name: "Custom CA Certificate" })).toHaveCSS(
      "color-scheme",
      chosen,
    )
  })

test("in the System theme, an open dialog's color scheme follows the system's as it changes", async ({
  launch,
}) => {
  const { page } = await launch()
  await page.emulateMedia({ colorScheme: "light" })
  await menuItem(page, "Custom CA Certificate…")
  const dialog = page.getByRole("dialog", { name: "Custom CA Certificate" })
  for (const scheme of ["light", "dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await expect(dialog).toHaveCSS("color-scheme", scheme)
  }
})
