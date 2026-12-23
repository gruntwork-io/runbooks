import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import {
  clickMenuItem,
  dialogPicks,
  expect,
  expectCleanRunbook,
  type LaunchOptions,
  type Launched,
  sizeWindow,
  test,
  trust,
} from "./fixtures.ts"

const MOD = process.platform === "darwin" ? "Meta" : "Control"

interface Written {
  readonly folder: string
  /** The steps that ran, in turn. */
  readonly ran: () => ReadonlyArray<string>
}

function written(testInfo: TestInfo, name = "clicks"): Written {
  const folder = testInfo.outputPath(name)
  const log = testInfo.outputPath(`${name}.log`)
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

async function opened(launch: Launch, { folder }: Written, trusted = true): Promise<Launched> {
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
const bar = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const nextArrow = (page: Page) => bar(page).getByRole("button", { name: /^Next chapter/u })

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

const onChapter = (page: Page, title: string) => () =>
  expect(bar(page).locator(".page-position-name")).toHaveText(title)

for (const [link, id, title] of [
  ["Previous", "one", "One"],
  ["Next", "three", "Three"],
] as const)
  test(`a double click on ${link} at a chapter's foot presses nothing in the chapter it goes to`, async ({
    launch,
  }, testInfo) => {
    const runbook = written(testInfo)
    const { page } = await opened(launch, runbook)
    await nextArrow(page).click()
    const at = await middleOf(
      page.locator(".page-link").filter({ has: page.getByText(link, { exact: true }) }),
    )
    await pressesNothing(page, runbook, at, id, onChapter(page, title))
  })

for (const { name, linkOf } of [
  {
    name: "a link in the text",
    linkOf: (page: Page) => page.getByRole("link", { name: "back to the first part" }),
  },
  {
    name: "a step's link to the step it waits for",
    linkOf: (page: Page) => blockOf(page, "two").locator("a.block-link").first(),
  },
])
  test(`a double click on ${name} presses nothing where it goes`, async ({ launch }, testInfo) => {
    const runbook = written(testInfo)
    const { page } = await opened(launch, runbook)
    await nextArrow(page).click()
    await pressesNothing(page, runbook, await middleOf(linkOf(page)), "one", onChapter(page, "One"))
  })

test("a double click on a place in the palette presses nothing there", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { page } = await opened(launch, runbook)
  const palette = page.getByRole("dialog")
  await page.keyboard.press(`${MOD}+k`)
  await palette.getByRole("combobox").fill("step three")
  const at = await middleOf(palette.getByRole("option", { name: /Step three/u }))
  await pressesNothing(page, runbook, at, "three", async () => {
    await expect(palette).toHaveCount(0)
    await onChapter(page, "Three")()
  })
})

test("a double click on Back to runbook presses nothing in the runbook", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { page } = await opened(launch, runbook)
  await page.locator(".header-files").click()
  const back = page.getByRole("button", { name: "Back to runbook" })
  await pressesNothing(page, runbook, await middleOf(back), "one", () => expect(back).toBeHidden())
})

test("a double click on the trust button presses nothing in the runbook it trusts", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { page } = await opened(launch, runbook, false)
  const yes = page.getByRole("button", { name: "I trust this runbook" })
  await pressesNothing(page, runbook, await middleOf(yes), "one", () => expect(yes).toHaveCount(0))
})

test("a double click on Go to the trust notice presses nothing in the notice", async ({
  launch,
}, testInfo) => {
  const { page } = await opened(launch, written(testInfo), false)
  const go = blockOf(page, "one").getByRole("button", { name: "Go to the trust notice" })
  const { x, y } = await middleOf(go)
  await page.mouse.move(x, y)
  await press(page, 1)
  const kept = page.getByRole("checkbox", { name: /^Trust this runbook until it changes/u })
  await expect(page.getByRole("region", { name: "Trust this runbook" })).toBeFocused()
  await kept.evaluate(
    (box, at) => {
      const { left, top } = box.getBoundingClientRect()
      box.style.position = "fixed"
      box.style.zIndex = "60"
      box.style.translate = `${at.x - left - 5}px ${at.y - top - 5}px`
    },
    { x, y },
  )
  await press(page, 2)
  await expect(kept).not.toBeChecked()
  await press(page, 1)
  await expect(kept).toBeChecked()
})

for (const button of ["Dismiss", "Turn off"] as const)
  test(`a double click on ${button} in a notice above the page presses nothing in the page`, async ({
    launch,
  }, testInfo) => {
    const runbook = written(testInfo)
    const { page } = await opened(launch, runbook)
    if (button === "Dismiss")
      fs.appendFileSync(path.join(runbook.folder, "runbook.mdx"), "\n\nOne more line.\n")
    else {
      await page.keyboard.press(`${MOD}+k`)
      await page.getByRole("dialog").getByRole("combobox").fill("turn on instruction mode")
      await page.keyboard.press("Enter")
    }
    const pressed = page
      .locator(button === "Dismiss" ? ".session-notice" : ".instruction-mode")
      .getByRole("button", { name: button })
    await expect(pressed).toBeVisible({ timeout: 30_000 })
    await pressesNothing(page, runbook, await middleOf(pressed), "one", () =>
      expect(pressed).toHaveCount(0),
    )
  })

for (const way of ["Recent sessions", "Open Runbook…"] as const)
  test(`a double click on the start screen, in ${way}, presses nothing in the session it opens`, async ({
    launch,
  }, testInfo) => {
    const runbook = written(testInfo)
    const { app, page } = await opened(launch, runbook)
    await dialogPicks(app, runbook.folder)
    await clickMenuItem(app, ["File", "Close Runbook"])
    const recent = page.getByRole("region", { name: "Recent sessions" }).getByRole("button")
    await expect(recent).toHaveCount(1)
    const pressed =
      way === "Recent sessions" ? recent : page.getByRole("button", { name: /^Open Runbook…/u })
    await pressesNothing(page, runbook, await middleOf(pressed), "one", () =>
      expect(blockOf(page, "one")).toBeVisible({ timeout: 30_000 }),
    )
  })

test("a double click on a session in the Sessions dialog presses nothing in that session", async ({
  launch,
}, testInfo) => {
  const [first, second] = [written(testInfo, "first"), written(testInfo, "second")]
  const { app, page } = await opened(launch, first)
  const session = await page.getByTestId("session-name").innerText()
  await dialogPicks(app, second.folder)
  await clickMenuItem(app, ["File", "Open Runbook…"])
  const name = page.getByRole("banner").getByTestId("runbook-name")
  await expect(name).toHaveText("second", { timeout: 30_000 })
  await clickMenuItem(app, ["File", "Switch Session…"])
  const dialog = page.getByRole("dialog", { name: "Sessions" })
  const row = dialog.locator(".sessions-row-open", { hasText: session })
  await pressesNothing(page, first, await middleOf(row), "one", async () => {
    await expect(name).toHaveText("first", { timeout: 30_000 })
    await expect(dialog).toHaveCount(0)
  })
})

test("a double click on a row of Menu presses nothing behind the menu", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { page } = await opened(launch, runbook)
  await page.getByRole("button", { name: "Menu", exact: true }).click()
  const menu = page.getByRole("menu")
  const row = menu.getByRole("menuitem", { name: /^Find in Runbook…/u })
  await pressesNothing(page, runbook, await middleOf(row), "one", () => expect(menu).toHaveCount(0))
})

test("a double click on a dialog's × presses nothing behind the dialog", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { app, page } = await opened(launch, runbook)
  await clickMenuItem(app, ["File", "Switch Session…"])
  const dialog = page.getByRole("dialog", { name: "Sessions" })
  const close = dialog.getByRole("button", { name: "Close" })
  await pressesNothing(page, runbook, await middleOf(close), "one", () =>
    expect(dialog).toHaveCount(0),
  )
})

const testdata = (block: string, folder: string) =>
  path.join(import.meta.dirname, "..", "blocks", block, "testdata", folder)

async function openedFixture(launch: Launch, folder: string): Promise<Page> {
  const { app, page } = await launch({ args: [folder], env: DEV_MODE })
  await expectCleanRunbook(page, { timeout: 60_000 })
  await sizeWindow(app, page, 1152, 760)
  await trust(page)
  return page
}

/** What gets a click from now on, by its words. One that is held back reaches nothing. */
async function clicksFrom(page: Page): Promise<() => Promise<ReadonlyArray<string>>> {
  await page.evaluate(() => {
    const clicked: Array<string> = []
    Object.assign(window, { clicked })
    const hear = ({ target }: Event) =>
      clicked.push((target as Element).closest("button, [role=option]")?.textContent ?? "")
    document.addEventListener("click", hear, true)
  })
  return () => page.evaluate(() => Reflect.get(window, "clicked") as Array<string>)
}

const wordsAt = (page: Page, { x, y }: Point) =>
  page.evaluate(
    ([left, top]) =>
      document.elementFromPoint(left, top)?.closest("button, [role=option]")?.textContent,
    [x, y] as const,
  )

const rows = (page: Page) => page.getByRole("option")

test("a double click on a region in a sign-in block's list doesn't sign in with the button the list covered", async ({
  launch,
}, testInfo) => {
  const { page } = await opened(launch, written(testInfo))
  const block = blockOf(page, "sign_in_one")
  const picker = block.getByRole("combobox", { name: /^Default Region/u })
  // High in the window, so that its list has the room to open downwards.
  await picker.evaluate((element) => {
    document.querySelector(".app-main")!.scrollTop += element.getBoundingClientRect().top - 200
  })
  await picker.click()
  await expect(rows(page).first()).toBeVisible()
  const at = await middleOf(signInOf(page, "one"))
  const region = await wordsAt(page, at)
  expect(region).toMatch(/^[a-z]+-[a-z]+\d/u)
  const clicked = await clicksFrom(page)
  await page.mouse.move(at.x, at.y)
  await press(page, 1)
  await expect(rows(page)).toHaveCount(0)
  expect(await wordsAt(page, at)).toBe("Continue")
  await press(page, 2)
  await press(page, 3)
  expect(await clicked()).toEqual([region])
  await expect(signInOf(page, "one")).not.toBeFocused()

  await press(page, 1)
  await expect(block.getByText("Signed in.")).toBeVisible()
})

for (const { list, folder, open, signIn } of [
  {
    list: "a region in an AWS sign-in block",
    folder: testdata("aws-auth", "sign-in"),
    open: (page: Page) =>
      blockOf(page, "sso")
        .getByRole("combobox", { name: /^Default Region/u })
        .click(),
    signIn: (page: Page) => blockOf(page, "sso").getByRole("button", { name: "Sign in with SSO" }),
  },
  {
    list: "a suggestion in a form",
    folder: testdata("inputs", "suggest-from"),
    open: async (page: Page) => {
      const google = blockOf(page, "gcp")
      await google.getByRole("tab", { name: "gcloud Config" }).click()
      await google.getByRole("button", { name: "Continue" }).click()
      await expect(google.getByText("Signed in.")).toBeVisible()
      await blockOf(page, "config").getByTestId("field-GoogleRegion").getByRole("combobox").click()
    },
    signIn: (page: Page) =>
      blockOf(page, "azure").getByRole("button", { name: "Sign in with browser" }),
  },
])
  test(`a double click on ${list} doesn't sign in with a button behind the list`, async ({
    launch,
  }) => {
    const page = await openedFixture(launch, folder)
    await open(page)
    const at = await middleOf(rows(page).first())
    const row = await wordsAt(page, at)
    const clicked = await clicksFrom(page)
    await page.mouse.move(at.x, at.y)
    await press(page, 1)
    await expect(rows(page)).toHaveCount(0)
    await bringUnder(signIn(page), at)
    await press(page, 2)
    await press(page, 3)
    expect(await clicked()).toEqual([row])
    await expect(signIn(page)).not.toBeFocused()

    await press(page, 1)
    await expect(signIn(page)).toHaveCount(0)
  })

for (const { block, id, signIn, first, second } of [
  {
    block: "aws-auth",
    id: "sso",
    signIn: "Sign in with SSO",
    first: "AWS account",
    second: "Role",
  },
  {
    block: "azure-auth",
    id: "cli",
    signIn: "Sign in with browser",
    first: "Tenant",
    second: "Subscription",
  },
])
  test(`a double click on the first ${first} doesn't choose the ${second} that takes its place`, async ({
    launch,
  }) => {
    const page = await openedFixture(launch, testdata(block, "sign-in"))
    const auth = blockOf(page, id)
    await auth.getByRole("button", { name: signIn }).click()
    const choices = (of: string) =>
      auth.getByRole("group", { name: `Choose the ${of}` }).getByRole("button")
    await expect(choices(first).first()).toBeVisible()
    const { x, y, height } = (await choices(first).first().boundingBox())!
    const at = { x: x + 24, y: y + height / 2 }
    const chosen = await wordsAt(page, at)
    const clicked = await clicksFrom(page)
    await page.mouse.move(at.x, at.y)
    await press(page, 1)
    await expect(choices(second).first()).toBeVisible()
    const next = await wordsAt(page, at)
    expect(next).toBe(await choices(second).first().textContent())
    await press(page, 2)
    await press(page, 3)
    expect(await clicked()).toEqual([chosen])

    await press(page, 1)
    await expect(auth.getByText("Signed in.")).toBeVisible()
    expect(await clicked()).toEqual([chosen, next])
  })

test("a list where several can be chosen stays open, and takes both clicks of a double click", async ({
  launch,
}, testInfo) => {
  const folder = testInfo.outputPath("several")
  fs.mkdirSync(folder, { recursive: true })
  const form = ["variables:", "  - name: Regions", "    type: list", "    x-options: [east, west]"]
  fs.writeFileSync(
    path.join(folder, "runbook.mdx"),
    ["# Several", "", '<Inputs id="form">', "```yaml", ...form, "```", "</Inputs>", ""].join("\n"),
  )
  const page = await openedFixture(launch, folder)
  await blockOf(page, "form")
    .getByRole("combobox", { name: /Regions/u })
    .click()
  const east = page.getByRole("option", { name: "east" })
  const { x, y } = await middleOf(east)
  await page.mouse.move(x, y)
  await press(page, 1)
  await expect(east).toHaveAttribute("aria-checked", "true")
  await press(page, 2)
  await expect(east).toHaveAttribute("aria-checked", "false")
})

test("two quick clicks on the chapter bar's arrow go two chapters on", async ({
  launch,
}, testInfo) => {
  const { page } = await opened(launch, written(testInfo))
  await nextArrow(page).dblclick()
  await onChapter(page, "Three")()
})
