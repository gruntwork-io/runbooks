import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import {
  clickMenuItem,
  expect,
  expectCleanRunbook,
  type LaunchOptions,
  type Launched,
  offItsPlace,
  sizeWindow,
  test,
  trust,
} from "./fixtures.ts"

const MOD = process.platform === "darwin" ? "Meta" : "Control"

const lines = (name: string, count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1} of ${name}.`).join("\n\n")

const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

const command = (id: string, title: string, script = "true") =>
  `<Command id="${id}" title="${title}" command='${script}' />`

const WRITES = 'echo made > "$GENERATED_FILES/late.txt"'

const LAUNCHING = [
  "# Launching",
  chapter("Look around", command("look", "Look at what runs")),
  chapter(
    "Build",
    "## Manifests",
    lines("building", 30),
    '<Template id="app" path="templates/app" />',
    command("late", "Write a file later", `sleep 3; ${WRITES}`),
    command("more", "Write another file", `echo more > "$GENERATED_FILES/more.txt"`),
    lines("after the manifests", 30),
  ),
  chapter(
    "Release",
    "## Rollback plan",
    "```bash\necho roll back\n```",
    lines("rolling back", 8),
    "## Change record",
    lines("the record", 8),
    "## Production policy",
    lines("the policy", 30),
  ),
  chapter("Hand over", "## Who to tell", lines("handing over", 30)),
].join("\n\n")

const SHORT = ["# Set up", "## Tools", "Read this.", command("tools", "Check the tools")].join(
  "\n\n",
)

const TEMPLATE = {
  "boilerplate.yml":
    "variables:\n  - name: Name\n    type: string\n    description: Service name\n    default: alpha\n",
  "README.md": "# {{ .Name }}\n",
  "app.yaml": "name: {{ .Name }}\n",
  "static.txt": "unchanged\n",
}

function written(testInfo: TestInfo, name: string, content: string): string {
  const folder = testInfo.outputPath(name)
  fs.mkdirSync(path.join(folder, "templates", "app"), { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), content)
  for (const [file, text] of Object.entries(TEMPLATE))
    fs.writeFileSync(path.join(folder, "templates", "app", file), text)
  return folder
}

async function opened(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  folder: string,
  { width = 1280, height = 900, trusted = true, settings = undefined as object | undefined } = {},
): Promise<Launched> {
  const launched = await launch({
    args: [folder],
    cwd: path.dirname(folder),
    ...(settings !== undefined && { settings: settings as Record<string, unknown> }),
  })
  await expectCleanRunbook(launched.page, { timeout: 60_000 })
  await sizeWindow(launched.app, launched.page, width, height)
  const prompt = launched.page.getByRole("region", { name: "Trust this runbook" })
  if (trusted && (await prompt.count()) > 0) await trust(launched.page)
  return launched
}

const panel = (page: Page) => page.getByRole("navigation", { name: "Contents", exact: true })
const row = (page: Page, name: string) =>
  panel(page).getByRole("button", { name: new RegExp(`^(Chapter \\d+: )?${name}`, "u") })
const hideIcon = (page: Page) => panel(page).getByRole("button", { name: "Hide contents" })
const bar = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const barButton = (page: Page) => bar(page).getByRole("button", { name: "Contents" })
const count = (page: Page) =>
  page.getByRole("banner").getByRole("button", { name: /steps? done.*contents$/u })
const menu = (page: Page) => page.getByRole("menu", { name: "Contents" })
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true })
const filesPanel = (page: Page) => page.getByRole("complementary", { name: "Files" })
const filesButton = (page: Page) => page.locator(".header-files")
const badge = (page: Page) => page.locator(".header-files-badge")
const stepTop = (page: Page, id: string) =>
  page.locator(`#runbook-block-${id}`).evaluate((each) => each.getBoundingClientRect().top)

const reload = async (app: ElectronApplication, page: Page) => {
  const loaded = page.waitForEvent("domcontentloaded")
  await clickMenuItem(app, ["View", "Reload"])
  await loaded
}

async function run(page: Page, id: string, button: string) {
  await page
    .locator(`#runbook-block-${id}`)
    .getByRole("button", { name: button, exact: true })
    .click()
}

test("the contents panel: there from the start, goes where a row says, follows the reader and takes the keys", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "first", LAUNCHING)
  const { page } = await opened(launch, folder, { trusted: false })

  await expect(panel(page)).toBeVisible()
  await expect(barButton(page)).toHaveCount(0)
  for (const each of await panel(page).getByRole("listitem").all())
    await expect(each).toBeInViewport({ ratio: 1 })
  expect((await panel(page).boundingBox())?.width).toBe(256)
  expect((await page.locator("article.runbook").boundingBox())?.width).toBe(880)
  await expect(count(page)).toHaveAttribute("aria-label", /Hide contents$/u)
  await expect(row(page, "Look around")).toHaveAttribute("aria-current", "location")
  await trust(page)

  await row(page, "Rollback plan").click()
  await expect(bar(page)).toContainText("Chapter 3 of 4")
  await expect(heading(page, "Rollback plan")).toBeFocused()
  await expect(row(page, "Rollback plan")).toHaveAttribute("aria-current", "location")

  await page.keyboard.press("Tab")
  const copy = page.getByRole("button", { name: /^Copy/u }).first()
  await expect(copy).toBeFocused()
  await page.keyboard.press(`${MOD}+b`)
  await expect(panel(page)).toHaveCount(0)
  await expect(copy).toBeFocused()
  await page.keyboard.press(`${MOD}+b`)
  await expect(row(page, "Rollback plan")).toBeFocused()
  await page.keyboard.press(`${MOD}+b`)
  await expect(panel(page)).toHaveCount(0)
  await expect(copy).toBeFocused()

  await page.keyboard.press(`${MOD}+b`)
  await expect(row(page, "Rollback plan")).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(row(page, "Change record")).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(row(page, "Production policy")).toBeFocused()
  await page.keyboard.type("hand")
  await expect(row(page, "Hand over")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(row(page, "Hand over")).toBeFocused()
  await page.keyboard.press("Home")
  await expect(row(page, "Look around")).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(hideIcon(page)).toBeFocused()

  // A held key does one thing.
  for (let repeat = 0; repeat < 8; repeat++) await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  await expect(panel(page)).toHaveCount(0)
  await expect(barButton(page)).toBeFocused()

  await page.keyboard.down(MOD)
  for (let repeat = 0; repeat < 8; repeat++) await page.keyboard.down("b")
  await page.keyboard.up("b")
  await page.keyboard.up(MOD)
  await expect(panel(page)).toBeVisible()
  await expect(barButton(page)).toHaveCount(0)

  await row(page, "Manifests").click()
  await expect(row(page, "Manifests")).toHaveAttribute("aria-current", "location")
  await page.locator(".app-main").hover()
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, 400)
      return panel(page).locator('[aria-current="location"]').innerText()
    })
    .toMatch(/^Write/u)

  const choose = async (named: string) => {
    await page.keyboard.press(`${MOD}+k`)
    await page.getByRole("dialog").getByRole("combobox").fill(named)
    await page.keyboard.press("Enter")
  }
  const next = bar(page).getByRole("button", { name: /^Next chapter/u })
  await next.focus()
  await choose("hide contents")
  await expect(panel(page)).toHaveCount(0)
  await expect(next).toBeFocused()
  await choose("show contents")
  await expect(panel(page).locator('[aria-current="location"]')).toBeFocused()
  await choose("hide contents")
  await expect(panel(page)).toHaveCount(0)
  await expect(next).toBeFocused()
})

test("the panel is in the first picture of the runbook, start after start", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "pictures", LAUNCHING)
  const { app, page } = await opened(launch, folder)
  await page.addInitScript(() => {
    const pictures: (string | undefined)[] = []
    Object.assign(window, { pictures })
    const look = () => {
      if (document.querySelector("article.runbook") !== null)
        pictures.push(document.querySelector<HTMLElement>(".app-columns")?.dataset.contents)
      requestAnimationFrame(look)
    }
    requestAnimationFrame(look)
  })
  for (let start = 0; start < 10; start++) {
    await reload(app, page)
    await expect(panel(page)).toBeVisible()
    const pictures = await page.evaluate(() => Reflect.get(window, "pictures") as string[])
    expect([...new Set(pictures)], `the pictures of start ${start}`).toEqual(["shown"])
  }
})

test("its list scrolls with the reader, not under the pointer, and shows the next step on coming back; Find leaves it out", async ({
  launch,
}, testInfo) => {
  const parts = Array.from({ length: 40 }, (_, at) =>
    [`## Part ${at + 1}`, lines(`part ${at + 1}`, 6)].join("\n\n"),
  )
  const long = [
    "# Long",
    chapter("First", command("start", "Start here"), ...parts, command("finish", "Finish here")),
    chapter("Second", "Nothing to do."),
  ].join("\n\n")
  const folder = written(testInfo, "long-list", long)
  const first = await opened(launch, folder)
  const { page } = first
  const list = panel(page).getByRole("list")
  const marked = panel(page).locator('[aria-current="location"]')
  const scrolled = () => list.evaluate((each) => each.scrollTop)
  const wheelTo = async (name: RegExp) => {
    await page.locator(".app-main").hover()
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, 3000)
        return marked.innerText()
      })
      .toMatch(name)
  }
  await expect(row(page, "Finish here")).not.toBeInViewport()
  await wheelTo(/^Part (3\d|40)$/u)
  await expect(marked).toBeInViewport({ ratio: 0.98 })
  expect(await scrolled()).toBeGreaterThan(0)

  // Under X another worker's window can take the pointer.
  await expect(async () => {
    const was = await marked.innerText()
    await list.evaluate((each) => {
      each.scrollTop = 0
    })
    await list.hover()
    await page.locator(".app-main").evaluate((each) => {
      each.dispatchEvent(new WheelEvent("wheel", { deltaY: -900, bubbles: true }))
      each.scrollTop -= 900
    })
    await expect(marked).not.toHaveText(was, { timeout: 2000 })
    expect(await scrolled()).toBe(0)
  }).toPass({ timeout: 30_000 })

  await page.keyboard.press(`${MOD}+f`)
  await page.getByRole("textbox", { name: "Find in runbook" }).fill("Part 7")
  // The heading and its six lines, and not its row.
  await expect(page.getByRole("search").locator(".find-status")).toContainText(/ of 7\b/u)
  await page.keyboard.press("Escape")

  await page.keyboard.press(`${MOD}+j`)
  await run(page, "start", "Run")
  await expect(count(page)).toContainText("1 of 2")
  await first.app.close()
  const again = await opened(launch, folder)
  await expect(row(again.page, "Finish here")).toHaveAttribute("aria-current", "location")
  await expect(row(again.page, "Finish here")).toBeInViewport({ ratio: 0.98 })
})

for (const change of ["opens", "closes"] as const)
  test(`Next step ends at the step when the panel ${change} on the way`, async ({
    launch,
  }, testInfo) => {
    const parts = Array.from({ length: 12 }, (_, at) => lines(`part ${at + 1}`, 6))
    const far = [
      "# Far",
      chapter(
        "First",
        command("start", "Start here"),
        ...parts,
        command("far", "Far off"),
        ...parts,
      ),
      chapter("Second", "Nothing to do."),
    ].join("\n\n")
    const { page } = await opened(launch, written(testInfo, change, far))
    await run(page, "start", "Run")
    await expect(count(page)).toContainText("1 of 2")
    if (change === "opens") await hideIcon(page).click()
    await expect(panel(page)).toHaveCount(change === "opens" ? 0 : 1)
    await page.locator(".app-main").evaluate((pane) => (pane.scrollTop = 0))

    const next = page.getByRole("banner").getByRole("button", { name: /next step/i })
    await next.evaluate((button, mac) => {
      const keys = { key: "b", code: "KeyB", metaKey: mac, ctrlKey: !mac, bubbles: true }
      const onItsWay = () => {
        Object.assign(window, { from: document.querySelector(".app-main")!.scrollTop })
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", keys))
      }
      button.addEventListener("click", () => setTimeout(onItsWay, 150), { once: true })
    }, MOD === "Meta")
    await next.click()
    await expect(panel(page)).toHaveCount(change === "opens" ? 1 : 0)
    const step = page.locator("#runbook-block-far")
    expect(await offItsPlace(step)).toBeLessThanOrEqual(2)
    await expect(change === "opens" ? panel(page).locator("[data-key]:focus") : step).toBeFocused()
    const [from, to] = await page.evaluate(() => [
      Reflect.get(window, "from") as number,
      document.querySelector(".app-main")!.scrollTop,
    ])
    expect(from, "the page was on its way").toBeGreaterThan(0)
    expect(from).toBeLessThan(to! - 50)
  })

test("Files takes the panel's room under 1600 px, gives it back, and the step stays at its height", async ({
  launch,
}, testInfo) => {
  for (const width of [1280, 1440, 1728]) {
    const folder = written(testInfo, `files-${width}`, LAUNCHING)
    const { app, page } = await opened(launch, folder, { width })
    await row(page, "Manifests").click()
    await page.locator("#runbook-block-app").scrollIntoViewIfNeeded()
    const button = page.locator("#runbook-block-app").getByRole("button", { name: "Generate" })
    await button.scrollIntoViewIfNeeded()
    const before = await stepTop(page, "app")

    await button.click()
    await expect(badge(page)).toHaveText("3", { timeout: 30_000 })
    await expect(filesPanel(page)).toBeVisible()
    if (width >= 1600) {
      await expect(panel(page)).toBeVisible()
      await expect(page.locator(".app-main")).toBeVisible()
    } else {
      await expect(panel(page)).toHaveCount(0)
      await expect.poll(async () => Math.abs((await stepTop(page, "app")) - before)).toBeLessThan(2)
      await barButton(page).click()
      await expect(menu(page)).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(menu(page)).toHaveCount(0)
      await filesButton(page).click()
      await expect(panel(page)).toBeVisible()
      await expect.poll(async () => Math.abs((await stepTop(page, "app")) - before)).toBeLessThan(2)
    }
    await app.close()
  }
})

test("a file written while the focus is in the panel folds it, and a reload leaves Files and the panel as they were", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "late", LAUNCHING)
  const { app, page } = await opened(launch, folder)
  await row(page, "Manifests").click()
  await run(page, "late", "Run")
  await row(page, "Change record").focus()
  await expect(filesPanel(page)).toBeVisible({ timeout: 30_000 })
  await expect(panel(page)).toHaveCount(0)
  await expect(barButton(page)).toBeFocused()

  await reload(app, page)
  await expect(filesPanel(page)).toBeVisible({ timeout: 30_000 })
  await expect(panel(page)).toHaveCount(0)
  await filesButton(page).click()
  await expect(panel(page)).toBeVisible()
  await reload(app, page)
  await expect(panel(page).getByRole("listitem").first()).toBeVisible({ timeout: 30_000 })
  await expect(filesPanel(page)).toBeHidden()
})

test("a session opened again with files shows the panel, and Files never opens by itself", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "again", LAUNCHING)
  const first = await opened(launch, folder)
  await row(first.page, "Manifests").click()
  await run(first.page, "app", "Generate")
  await expect(badge(first.page)).toHaveText("3", { timeout: 30_000 })
  await first.app.close()

  const { app, page } = await opened(launch, folder)
  await expect(panel(page)).toBeVisible()
  await expect(badge(page)).toHaveText("3")
  await expect(filesPanel(page)).toBeHidden()
  await row(page, "Manifests").click()
  await run(page, "more", "Run")
  await expect(badge(page)).toHaveText("4", { timeout: 30_000 })
  await expect(filesPanel(page)).toBeHidden()
  await sizeWindow(app, page, 1700, 900)
  await expect(panel(page)).toBeVisible()
  await expect(filesPanel(page)).toBeHidden()
  await sizeWindow(app, page, 1280, 900)
  await hideIcon(page).click()
  await expect(panel(page)).toHaveCount(0)
  await expect(filesPanel(page)).toBeHidden()
})

test("the choice is kept for each kind of runbook, and there is no panel on the start screen", async ({
  launch,
}, testInfo) => {
  const short = written(testInfo, "short", SHORT)
  const long = written(testInfo, "long", LAUNCHING)

  const first = await opened(launch, short)
  await expect(count(first.page)).toBeVisible()
  await expect(panel(first.page)).toHaveCount(0)
  await first.page.keyboard.press(`${MOD}+b`)
  await expect(panel(first.page)).toBeVisible()
  await first.app.close()

  const second = await opened(launch, short)
  await expect(panel(second.page)).toBeVisible()
  await second.app.close()

  const third = await opened(launch, long)
  await hideIcon(third.page).click()
  await expect(panel(third.page)).toHaveCount(0)
  await third.app.close()

  const again = await opened(launch, short)
  await expect(panel(again.page)).toBeVisible()
  await again.app.close()

  const fourth = await opened(launch, short, {
    settings: { instructionMode: true, contentsWithoutChapters: true },
  })
  await expect(panel(fourth.page)).toBeVisible()
  await clickMenuItem(fourth.app, ["File", "Close Runbook"])
  await expect(fourth.page.getByRole("region", { name: "Recent sessions" })).toBeVisible()
  await expect(panel(fourth.page)).toHaveCount(0)
})

test("the AI agent notice stands in the panel's foot, and where it was without the panel", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "agent", LAUNCHING)
  const { app, page } = await opened(launch, folder, { settings: { agentAccess: true } })
  const notice = page.getByTestId("agent-indicator")
  await expect(notice).toContainText("AI agent access is on")
  const box = async () => (await notice.boundingBox())!
  const nav = (await panel(page).boundingBox())!
  const list = (await panel(page).getByRole("list").boundingBox())!
  const inFoot = await box()
  expect(inFoot.y).toBeGreaterThanOrEqual(list.y + list.height - 1)
  expect(inFoot.x).toBeGreaterThanOrEqual(nav.x)
  expect(inFoot.x + inFoot.width).toBeLessThanOrEqual(nav.x + nav.width)
  expect(inFoot.y + inFoot.height).toBeLessThanOrEqual(nav.y + nav.height + 1)

  await sizeWindow(app, page, 1200, 800)
  await expect(panel(page)).toHaveCount(0)
  await expect(notice).toBeVisible()
  expect((await box()).x).toBeLessThan(40)
})
