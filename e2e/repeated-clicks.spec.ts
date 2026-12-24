import fs from "node:fs"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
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
  writtenNamed,
} from "./fixtures.ts"
import { runInMain } from "./main-process.ts"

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

/** Once what opens has come to a rest. */
const settled = (box: Locator) =>
  box.evaluate((element) => Promise.all(element.getAnimations().map(({ finished }) => finished)))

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
  await settled(menu)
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

interface Steps {
  readonly page: Page
  readonly ran: () => ReadonlyArray<string>
  readonly ask: (tool: string, args: Readonly<Record<string, string>>) => Promise<void>
}

const TEXT = Array.from({ length: 20 }, (_, at) => `Line ${at + 1}.`).join("\n\n")
/** Two lines and a half in the test's window, whatever the font. */
const DESCRIPTION = "Installs the tools that this runbook needs, and checks each of them. "
  .repeat(4)
  .trim()

const agentOf = async (userDataDir: string) => {
  const file = path.join(userDataDir, "agent-mcp.json")
  await expect.poll(() => fs.existsSync(file), { timeout: 10_000 }).toBe(true)
  const { url, headers } = JSON.parse(fs.readFileSync(file, "utf8"))
  const agent = new Client({ name: "e2e", version: "0" })
  await agent.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  return agent
}

const steps = test.extend<{
  readonly openedSteps: (...parts: ReadonlyArray<(log: string) => string>) => Promise<Steps>
}>({
  openedSteps: async ({ launch, userDataDir }, use, testInfo) => {
    const agents: Array<Client> = []
    await use(async (...parts) => {
      const folder = testInfo.outputPath("steps")
      const log = testInfo.outputPath("steps.log")
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(
        path.join(folder, "runbook.mdx"),
        ["# Steps", TEXT, ...parts.map((part) => part(log)), TEXT].join("\n\n"),
      )
      const { app, page } = await launch({
        args: [folder],
        cwd: path.dirname(folder),
        env: { RUNBOOKS_TEST_AGENT_PORT: "0" },
        settings: { agentAccess: true },
      })
      await expectCleanRunbook(page, { timeout: 60_000 })
      await sizeWindow(app, page, 1152, 720)
      await trust(page)
      const agent = await agentOf(userDataDir)
      agents.push(agent)
      const listed = await agent.callTool({ name: "list_sessions", arguments: {} })
      const { result } = listed.structuredContent as { result: [{ session: string }] }
      return {
        page,
        ran: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []),
        ask: async (tool, args) => {
          const answer = await agent.callTool({
            name: tool,
            arguments: { session: result[0].session, ...args },
          })
          expect(answer.isError ?? false, JSON.stringify(answer.content)).toBe(false)
        },
      }
    })
    for (const agent of agents) await agent.close()
  },
})

const stepOf =
  (id: string, more = "", tag = "Command", then = "") =>
  (log: string) =>
    `<${tag} id="${id}" title="Step ${id}" ${more} command='echo ${id} >> "${log}"${then}' />`

/** Scrolls so that the control's middle is this far down the window. */
async function atHeight(control: Locator, height: number): Promise<Point> {
  await control.evaluate((element, top) => {
    const { top: from, height: tall } = element.getBoundingClientRect()
    document.querySelector(".app-main")!.scrollTop += from + tall / 2 - top
  }, height)
  return middleOf(control)
}

const blockAt = (page: Page, { x, y }: Point) =>
  page.evaluate(
    ([left, top]) => {
      const button = document.elementFromPoint(left, top)?.closest("button")
      return `${button?.textContent} of ${button?.closest("[data-block-index]")?.id.replace("runbook-block-", "")}`
    },
    [x, y] as const,
  )

for (const { name, written: blocks, press: pressed, at: height, arrived, under, once, after } of [
  {
    name: "a step that folds once it is done",
    written: [stepOf("a", `autoCollapse description="${DESCRIPTION}"`), stepOf("b")],
    press: ["a", "Run"],
    at: 420,
    arrived: (page: Page) => expect(blockOf(page, "a")).toHaveAttribute("data-folded", "true"),
    under: "Run of b",
    once: ["a"],
    after: ["a", "b"],
  },
  {
    name: "a check whose failure shows another step above it",
    written: [
      stepOf("fix", 'showWhenBlock={{ id: "plan", status: "fail" }}'),
      stepOf("plan", "", "Check", "; exit 1"),
    ],
    press: ["plan", "Check"],
    at: 420,
    arrived: (page: Page) => expect(blockOf(page, "fix")).toBeVisible(),
    under: "Run of fix",
    once: ["plan"],
    after: ["plan", "fix"],
  },
] as const)
  steps(`a double click runs ${name} once, and no other`, async ({ openedSteps }) => {
    const { page, ran } = await openedSteps(...blocks)
    const [id, label] = pressed
    const button = blockOf(page, id).getByRole("button", { name: label, exact: true })
    const at = await atHeight(button, height)
    await page.mouse.move(at.x, at.y)
    await press(page, 1)
    await arrived(page)
    await expect.poll(() => blockAt(page, at)).toBe(under)
    await press(page, 2)
    await press(page, 3)
    await page.waitForTimeout(500)
    expect(ran()).toEqual(once)

    await press(page, 1)
    await expect.poll(ran).toEqual(after)
  })

steps("a double click on Run runs a quick step once again, not twice", async ({ openedSteps }) => {
  const { page, ran } = await openedSteps(stepOf("a"))
  await runOf(page, "a").click()
  await expect(blockOf(page, "a")).toHaveAttribute("data-status", "Done")
  const at = await atHeight(runOf(page, "a"), 420)
  await page.mouse.move(at.x, at.y)
  await press(page, 1)
  await expect.poll(ran).toEqual(["a", "a"])
  await expect(blockOf(page, "a")).toHaveAttribute("data-status", "Done")
  expect(await blockAt(page, at)).toBe("Run of a")
  await press(page, 2)
  await press(page, 3)
  await page.waitForTimeout(500)
  expect(ran()).toEqual(["a", "a"])

  await press(page, 1)
  await expect.poll(ran).toEqual(["a", "a", "a"])
})

steps("a click on Run and one on Stop right after it both count", async ({ openedSteps }) => {
  const { page } = await openedSteps(() => '<Command id="a" title="Step a" command="sleep 60" />')
  const stop = blockOf(page, "a").getByRole("button", { name: "Stop", exact: true })
  const from = await atHeight(runOf(page, "a"), 420)
  await page.mouse.move(from.x, from.y)
  await press(page, 1)
  await expect(stop).toBeEnabled()
  const to = await middleOf(stop)
  await page.mouse.move(to.x, to.y)
  await press(page, 1)
  await expect(blockOf(page, "a").locator(".block-status")).toHaveText("Cancelled")
})

/** A place in both, once the first is gone and the second there. */
async function inBoth(first: Locator, second: Locator, goes: () => Promise<void>): Promise<Point> {
  const one = (await first.boundingBox())!
  await goes()
  const other = (await second.boundingBox())!
  const left = Math.max(one.x, other.x)
  const top = Math.max(one.y, other.y)
  const right = Math.min(one.x + one.width, other.x + other.width)
  const bottom = Math.min(one.y + one.height, other.y + other.height)
  expect(Math.min(right - left, bottom - top), "they lie over each other").toBeGreaterThan(4)
  return { x: (left + right) / 2, y: (top + bottom) / 2 }
}

steps("a double click on Approve runs the step once", async ({ openedSteps }) => {
  const { page, ran, ask } = await openedSteps(stepOf("a", 'description="Installs the tools."'))
  const approve = blockOf(page, "a").getByRole("button", { name: "Approve" })
  const asked = async () => {
    await ask("run_block", { block: "a" })
    await atHeight(approve, 420)
  }
  await asked()
  const at = await inBoth(approve, runOf(page, "a"), async () => {
    await approve.click()
    await expect.poll(ran).toEqual(["a"])
    await expect(blockOf(page, "a")).toHaveAttribute("data-status", "Done")
  })
  await blockOf(page, "a").getByRole("button", { name: "Reset" }).click()
  await expect(blockOf(page, "a")).toHaveAttribute("data-status", "Idle")

  await asked()
  await page.mouse.move(at.x, at.y)
  expect(await blockAt(page, at)).toBe("Approve of a")
  await press(page, 1)
  await expect.poll(ran).toEqual(["a", "a"])
  await expect(blockOf(page, "a")).toHaveAttribute("data-status", "Done")
  expect(await blockAt(page, at)).toBe("Run of a")
  await press(page, 2)
  await press(page, 3)
  await page.waitForTimeout(500)
  expect(ran()).toEqual(["a", "a"])
})

steps("a double click on Deny doesn't stop what it refused to stop", async ({ openedSteps }) => {
  const { page, ask } = await openedSteps(
    () => '<Command id="a" title="Step a" command="sleep 60" />',
  )
  const block = blockOf(page, "a")
  await runOf(page, "a").click()
  await expect(block).toHaveAttribute("data-status", "Running")
  await ask("cancel_block", { block: "a" })
  const deny = block.getByRole("button", { name: "Deny" })
  const at = await atHeight(deny, 420)
  await page.mouse.move(at.x, at.y)
  await press(page, 1)
  await expect(deny).toHaveCount(0)
  const stop = block.getByRole("button", { name: "Stop", exact: true })
  await bringUnder(stop, at)
  await press(page, 2)
  await press(page, 3)
  await page.waitForTimeout(500)
  await expect(block).toHaveAttribute("data-status", "Running")

  await press(page, 1)
  await expect(block.locator(".block-status")).toHaveText("Cancelled")
})

/** A runbook whose template would write both files, each of them changed since if `mine`. */
async function pendingFiles(launch: Launch, folder: string, userDataDir: string, mine: boolean) {
  const template = path.join(folder, "templates", "vpc")
  fs.mkdirSync(template, { recursive: true })
  const files = {
    [path.join(folder, "runbook.mdx")]: [
      "# Pending",
      TEXT,
      '<Template id="vpc" path="templates/vpc" />',
      TEXT,
    ].join("\n\n"),
    [path.join(template, "boilerplate.yml")]: "variables:\n  - name: Name\n    default: main\n",
    [path.join(template, "main.tf")]: 'name = "{{ .Name }}"\n',
    [path.join(template, "README.md")]: "# {{ .Name }}\n",
  }
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(file, text)
  const settings = mine ? { editedFiles: "ask" } : { autoAccept: false }
  const { app, page } = await launch({ args: [folder], settings })
  await expectCleanRunbook(page, { timeout: 60_000 })
  await sizeWindow(app, page, 1024, 700)
  await trust(page)
  const vpc = blockOf(page, "vpc")
  await vpc.getByRole("button", { name: "Generate" }).click()
  await expect(vpc).toHaveAttribute("data-outcome", "success")
  const [main] = writtenNamed(userDataDir, "main.tf")
  const at = (file: string) => path.join(userDataDir, path.dirname(main!), file)
  if (mine) {
    fs.writeFileSync(at("main.tf"), 'name = "mine"\n')
    fs.writeFileSync(at("README.md"), "# mine\n")
  }
  await vpc.getByRole("textbox", { name: "Name" }).fill("edge")
  return {
    page,
    review: vpc.getByRole("button", { name: "Review in Pending" }),
    entries: page.locator('[data-testid^="pending-file-vpc-"]'),
    read: () => ["main.tf", "README.md"].map((file) => fs.readFileSync(at(file), "utf8")),
  }
}

for (const { name, mine, left } of [
  { name: "Use the template's file", mine: true, left: ['name = "edge"\n', "# mine\n"] },
  { name: "Keep my file", mine: true, left: ['name = "mine"\n', "# mine\n"] },
  { name: "Accept", mine: false, left: ['name = "edge"\n', "# main\n"] },
])
  test(`a double click on ${name} is for one file, and leaves the next as it is`, async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page, review, entries, read } = await pendingFiles(
      launch,
      testInfo.outputPath("pending"),
      userDataDir,
      mine,
    )
    if (mine) await review.click()
    else {
      await page.locator(".header-files").click()
      await page.getByRole("button", { name: /^Pending/u }).click()
    }
    const buttons = entries.getByRole("button", { name, exact: true })
    await expect(buttons).toHaveCount(2)
    const at = await middleOf(buttons.first())
    await page.mouse.move(at.x, at.y)
    await press(page, 1)
    await expect(entries).toHaveCount(1)
    expect(await wordsAt(page, at)).toBe(name)
    await press(page, 2)
    await press(page, 3)
    await page.waitForTimeout(500)
    await expect(entries).toHaveCount(1)
    expect(read()).toEqual(left)

    await press(page, 1)
    await expect(entries).toHaveCount(0)
  })

test("a double click on Review in Pending decides nothing about the file it brings", async ({
  launch,
  userDataDir,
}, testInfo) => {
  const { page, review, entries } = await pendingFiles(
    launch,
    testInfo.outputPath("pending"),
    userDataDir,
    true,
  )
  const keep = entries.getByRole("button", { name: "Keep my file" })
  const back = page.getByRole("button", { name: "Back to runbook" })
  await review.click()
  await expect(keep).toHaveCount(2)
  const { y } = await middleOf(keep.last())
  await back.click()
  await atHeight(review, y)
  const at = await inBoth(review, keep.last(), () => review.click())
  await back.click()
  await page.mouse.move(at.x, at.y)
  await expect.poll(() => wordsAt(page, at)).toBe("Review in Pending")
  await press(page, 1)
  await expect.poll(() => wordsAt(page, at)).toBe("Keep my file")
  await press(page, 2)
  await press(page, 3)
  await page.waitForTimeout(500)
  await expect(entries).toHaveCount(2)
})

test("a double click on a saved session asks before it stops the running script, and stops nothing", async ({
  launch,
}, testInfo) => {
  const folder = testInfo.outputPath("waits")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, "runbook.mdx"),
    '# Waits\n\n<Command id="a" title="Step a" command="sleep 60" />\n',
  )
  const { app, page } = await launch({ args: [folder], cwd: path.dirname(folder) })
  await expectCleanRunbook(page, { timeout: 60_000 })
  await sizeWindow(app, page, 1152, 720)
  await trust(page)
  const name = page.getByTestId("session-name")
  const saved = (await name.textContent())!
  await runInMain(
    app,
    ({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById("reset-session")!.click(),
    undefined,
  )
  await expect(name).not.toHaveText(saved)
  await expectCleanRunbook(page)
  await trust(page)
  const running = (await name.textContent())!
  await runOf(page, "a").click()
  await expect(blockOf(page, "a")).toHaveAttribute("data-status", "Running")

  await clickMenuItem(app, ["File", "Switch Session…"])
  const row = page
    .getByRole("dialog", { name: "Sessions" })
    .locator(".sessions-row-open", { hasText: saved })
  await expect(row).toBeEnabled()
  const question = page.getByRole("alertdialog")
  const stop = question.getByRole("button", { name: "Stop and switch" })
  const at = await inBoth(row, stop, async () => {
    await row.click()
    await expect(stop).toBeVisible()
    await settled(question)
  })
  await question.getByRole("button", { name: "Keep running" }).click()
  await expect(question).toHaveCount(0)

  await page.mouse.move(at.x, at.y)
  await press(page, 1)
  await expect.poll(() => wordsAt(page, at)).toBe("Stop and switch")
  await press(page, 2)
  await press(page, 3)
  await page.waitForTimeout(500)
  await expect(question).toBeVisible()
  await expect(name).toHaveText(running)

  await question.getByRole("button", { name: "Keep running" }).click()
  await page.keyboard.press("Escape")
  await expect(blockOf(page, "a")).toHaveAttribute("data-status", "Running")
})

test("a press beside a dialog closes it, and its second click presses nothing behind it", async ({
  launch,
}, testInfo) => {
  const runbook = written(testInfo)
  const { app, page } = await opened(launch, runbook)
  await clickMenuItem(app, ["File", "Switch Session…"])
  const dialog = page.getByRole("dialog", { name: "Sessions" })
  await expect(dialog).toBeVisible()
  await pressesNothing(page, runbook, { x: 160, y: 600 }, "one", () =>
    expect(dialog).toHaveCount(0),
  )
})

const isOutside = (box: Locator, { x, y }: Point) =>
  box.evaluate((element, at) => !element.contains(document.elementFromPoint(at.x, at.y)), { x, y })

test("a dialog that a double click opened stays through the next key that presses a button in it", async ({
  launch,
}, testInfo) => {
  const { folder } = written(testInfo)
  const { app, page } = await launch({ args: [folder], env: { RUNBOOKS_TEST_AGENT_PORT: "0" } })
  await expectCleanRunbook(page, { timeout: 60_000 })
  await sizeWindow(app, page, 1152, 900)
  await page.getByRole("button", { name: "Menu", exact: true }).click()
  await settled(page.getByRole("menu"))
  const at = await middleOf(page.getByRole("menuitem", { name: "AI Agent Access…" }))
  await page.mouse.move(at.x, at.y)
  await press(page, 1)
  const dialog = page.getByRole("dialog", { name: "AI Agent Access" })
  await expect(dialog).toBeVisible()
  expect(await isOutside(dialog, at)).toBe(true)
  await press(page, 2)
  const enabled = dialog.getByTestId("agent-access-enabled")
  await enabled.focus()
  await page.keyboard.press("Space")
  await expect(enabled).toBeChecked()
  await page.waitForTimeout(300)
  await expect(dialog).toBeVisible()
  const { x, y, height } = (await dialog.boundingBox())!
  const beside = { x: x / 2, y: y + height / 2 }
  expect(await isOutside(dialog, beside)).toBe(true)
  await page.mouse.move(beside.x, beside.y)
  await press(page, 1)
  await expect(dialog).toHaveCount(0)
})

test("two quick clicks on the chapter bar's arrow go two chapters on", async ({
  launch,
}, testInfo) => {
  const { page } = await opened(launch, written(testInfo))
  await nextArrow(page).dblclick()
  await onChapter(page, "Three")()
})
