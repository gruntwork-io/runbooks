import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  type LaunchOptions,
  type Launched,
  sizeWindow,
  test,
  trust,
} from "./fixtures.ts"
import { runInMain } from "./main-process.ts"

interface Written {
  readonly folder: string
  /** The steps that ran, in turn. */
  readonly ran: () => ReadonlyArray<string>
}

function written(testInfo: TestInfo): Written {
  const folder = testInfo.outputPath("clicks")
  const log = testInfo.outputPath("clicks.log")
  const step = (id: string, more = "") =>
    `<Command id="${id}" title="Step ${id}" ${more} command='echo ${id} >> "${log}"' />`
  const signIn = (id: string) =>
    `<GoogleAuth id="${id}" title="Sign in ${id}" defaultTab="gcloud" gcloudConfiguration="dev" detectCredentials={false} />`
  const uses = (id: string) =>
    `<Command id="uses-${id}" envFrom={["sign_in_${id}"]} command="true" />`
  const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
    [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, "runbook.mdx"),
    [
      "# Clicks",
      chapter("One", "## First part", step("one"), signIn("sign_in_one"), uses("one")),
      chapter(
        "Two",
        "Go [back to the first part](#first-part).",
        step("two", 'dependsOn="one"'),
        "The end of two.",
      ),
      chapter("Three", step("three"), signIn("sign_in_three"), uses("three")),
    ].join("\n\n"),
  )
  return {
    folder,
    ran: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []),
  }
}

type Launch = (options?: LaunchOptions) => Promise<Launched>

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

async function opened(launch: Launch, { folder }: Written, trusted: boolean): Promise<Launched> {
  const launched = await launch({ args: [folder], cwd: path.dirname(folder), env: DEV_MODE })
  await expectCleanRunbook(launched.page, { timeout: 60_000 })
  await sizeWindow(launched.app, launched.page, 1152, 720)
  if (trusted) await trust(launched.page)
  return launched
}

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const runOf = (page: Page, id: string) =>
  blockOf(page, id).getByRole("button", { name: "Run", exact: true })
const signInOf = (page: Page, id: string) =>
  blockOf(page, `sign_in_${id}`).getByRole("button", { name: "Continue" })

interface Point {
  readonly x: number
  readonly y: number
}

const middleOf = async (target: Locator): Promise<Point> => {
  await expect(target).toBeVisible()
  const { x, y, width, height } = (await target.boundingBox())!
  return { x: x + width / 2, y: y + height / 2 }
}

/** The browser gives the count, so the test does too: `count` is 1 for a click of its own. */
async function press(page: Page, count: number): Promise<void> {
  await page.mouse.down({ clickCount: count })
  await page.mouse.up({ clickCount: count })
}

/** Puts it where the pointer is, as a page of another length would, above all that may be there. */
async function bringUnder(target: Locator, at: Point): Promise<void> {
  await expect(target).toBeEnabled()
  const under = await target.evaluate((element, { x, y }) => {
    for (const each of document.querySelectorAll("[data-block-index][popover]"))
      each.removeAttribute("popover")
    const block = element.closest<HTMLElement>("[data-block-index]")!
    block.popover = "manual"
    block.showPopover()
    Object.assign(block.style, { position: "fixed", inset: "0 auto auto 0", translate: "none" })
    const box = element.getBoundingClientRect()
    block.style.translate = `${x - box.left - box.width / 2}px ${y - box.top - box.height / 2}px`
    return element.contains(document.elementFromPoint(x, y))
  }, at)
  expect(under, "it is under the pointer").toBe(true)
}

/** The first press of the control, and then more on what stands there afterwards. */
async function pressesNothing(
  page: Page,
  { ran }: Written,
  at: Point,
  id: string,
  arrived: () => Promise<void>,
): Promise<void> {
  await page.mouse.move(at.x, at.y)
  await press(page, 1)
  await arrived()
  const run = runOf(page, id)
  await bringUnder(run, at)
  await press(page, 2)
  await expect(run).not.toBeFocused()
  const signIn = signInOf(page, id)
  await bringUnder(signIn, at)
  await press(page, 3)
  await expect(signIn).not.toBeFocused()
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("")
  expect(ran(), "the steps that ran").toEqual([])

  await bringUnder(run, at)
  await press(page, 1)
  await expect.poll(ran).toEqual([id])
  await expect(blockOf(page, id).locator(".block-status")).toHaveText("Done")
  expect(ran()).toEqual([id])
  await expect(signIn).toBeEnabled()
  await bringUnder(signIn, at)
  await press(page, 1)
  await expect(blockOf(page, `sign_in_${id}`).getByText("Signed in.")).toBeVisible()
}

test("a double click on the trust button presses nothing in the runbook it trusts", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { page } = await opened(launch, runbook, false)
  const yes = page.getByRole("button", { name: "I trust this runbook" })
  await pressesNothing(page, runbook, await middleOf(yes), "one", () => expect(yes).toHaveCount(0))
})

test("a double click on Find's close presses nothing in the page that moves up", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { app, page } = await opened(launch, runbook, true)
  await runInMain(
    app,
    ({ Menu }, id) => Menu.getApplicationMenu()!.getMenuItemById(id)!.click(),
    "find",
  )
  const close = page.getByRole("button", { name: "Close find bar" })
  await pressesNothing(page, runbook, await middleOf(close), "one", () =>
    expect(close).toHaveCount(0),
  )
})

test("a double click on Hide files presses nothing in the runbook that widens", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { app, page } = await opened(launch, runbook, true)
  await sizeWindow(app, page, 1300, 720)
  await page.getByRole("button", { name: "Show files" }).click()
  const files = page.getByRole("complementary", { name: "Files" })
  const hide = files.getByRole("button", { name: "Hide files" })
  await pressesNothing(page, runbook, await middleOf(hide), "one", () => expect(hide).toBeHidden())
})
