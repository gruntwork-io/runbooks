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
  savedSetting,
  sizeWindow,
  test,
  trust,
} from "./fixtures.ts"
import { resizeMainWindow } from "./main-process.ts"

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
const showIcon = (page: Page) => page.getByRole("button", { name: "Show contents", exact: true })
const over = (page: Page) => page.locator(".contents-panel[data-over]")
const rowFocused = (page: Page) => panel(page).locator("[data-key]:focus")
const bar = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const barButton = (page: Page) => bar(page).getByRole("button", { name: "Contents" })
const count = (page: Page) =>
  page.getByRole("banner").getByRole("button", { name: /steps? done.*contents$/u })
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

/** Holds the key down for a while, as its repeats come. */
async function hold(page: Page, key: string) {
  for (let repeat = 0; repeat < 8; repeat++) await page.keyboard.down(key)
  await page.keyboard.up(key)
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
  await expect(count(page)).toHaveAttribute("aria-label", /Go to contents$/u)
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
  await hold(page, "Enter")
  await expect(panel(page)).toHaveCount(0)
  await expect(showIcon(page)).toBeFocused()
  await hold(page, "Enter")
  await expect(panel(page)).toBeVisible()
  await expect(rowFocused(page)).toHaveCount(1)
  await count(page).focus()
  await hold(page, "Enter")
  await expect(rowFocused(page)).toHaveCount(1)
  await expect(bar(page)).toContainText("Chapter 3 of 4")
  await hideIcon(page).click()
  await expect(showIcon(page)).toBeFocused()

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

  await panel(again.page)
    .getByRole("list")
    .evaluate((each) => {
      each.scrollTop = 0
    })
  await expect(row(again.page, "Finish here")).not.toBeInViewport()
  await count(again.page).click()
  await expect(row(again.page, "Finish here")).toBeFocused()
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
      await expect(showIcon(page)).toBeVisible()
      await barButton(page).click()
      await expect(over(page)).toBeVisible()
      await expect(filesPanel(page)).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(panel(page)).toHaveCount(0)
      await expect(barButton(page)).toBeFocused()
      await showIcon(page).click()
      await expect(over(page)).toBeVisible()
      await filesButton(page).click()
      await expect(panel(page)).toBeVisible()
      await expect(over(page)).toHaveCount(0)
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
  await expect(showIcon(page)).toBeFocused()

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
  userDataDir,
}, testInfo) => {
  const short = written(testInfo, "short", SHORT)
  const long = written(testInfo, "long", LAUNCHING)

  const first = await opened(launch, short)
  await expect(count(first.page)).toBeVisible()
  await expect(panel(first.page)).toHaveCount(0)
  await showIcon(first.page).click()
  await expect(panel(first.page)).toBeVisible()
  await expect(over(first.page)).toHaveCount(0)
  await expect.poll(() => savedSetting(userDataDir, "contentsWithoutChapters")).toBe(true)
  await first.app.close()

  const second = await opened(launch, short)
  await expect(panel(second.page)).toBeVisible()
  await second.app.close()

  const third = await opened(launch, long)
  await hideIcon(third.page).click()
  await expect(panel(third.page)).toHaveCount(0)
  await expect.poll(() => savedSetting(userDataDir, "contentsWithChapters")).toBe(false)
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
  await expect(showIcon(fourth.page)).toHaveCount(0)
})

test("the AI agent notice stands in the panel's foot, and where it was without the panel", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "agent", LAUNCHING)
  const { app, page } = await opened(launch, folder, { settings: { agentAccess: true } })
  const notice = page.getByTestId("agent-indicator")
  await expect(notice).toContainText("AI agent access is on")
  const box = async () => (await notice.boundingBox())!
  const standsInFoot = async () => {
    const nav = (await panel(page).boundingBox())!
    const list = (await panel(page).getByRole("list").boundingBox())!
    const inFoot = await box()
    expect(inFoot.y).toBeGreaterThanOrEqual(list.y + list.height - 1)
    expect(inFoot.x).toBeGreaterThanOrEqual(nav.x)
    expect(inFoot.x + inFoot.width).toBeLessThanOrEqual(nav.x + nav.width)
    expect(inFoot.y + inFoot.height).toBeLessThanOrEqual(nav.y + nav.height + 1)
  }
  await standsInFoot()

  await sizeWindow(app, page, 1200, 800)
  await expect(panel(page)).toHaveCount(0)
  await expect(notice).toBeVisible()
  expect((await box()).x).toBeLessThan(40)
  await count(page).click()
  await expect(over(page)).toBeVisible()
  await standsInFoot()
})

const FORM = [
  "# A form",
  chapter(
    "Fill in",
    '<Inputs id="named">\n```yaml\nvariables:\n  - name: Name\n    type: string\n```\n</Inputs>',
    command("use", "Use it"),
    lines("the form", 30),
  ),
  chapter("Release", "## Rollback plan", lines("rolling back", 40)),
].join("\n\n")

for (const { where, width, height, files } of [
  { where: "with Files open", width: 1440, height: 900, files: true },
  { where: "in a narrow window", width: 1152, height: 720, files: false },
])
  test(`${where} the contents lie over the page, move nothing in it, and go once you turn to something else`, async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo, "over", FORM)
    const { app, page } = await opened(launch, folder, { width, height })
    if (files) await filesButton(page).click()
    await expect(filesPanel(page)).toBeVisible({ visible: files })
    await expect(panel(page)).toHaveCount(0)
    await expect(showIcon(page)).toBeVisible()
    await expect(barButton(page)).toBeVisible()
    const field = page.getByRole("textbox", { name: "Name" })
    const places = () =>
      page.evaluate(() =>
        ["article.runbook", ".page-bar", "#runbook-block-named", ".files-panel"].map((each) =>
          JSON.stringify(document.querySelector(each)!.getBoundingClientRect()),
        ),
      )
    await field.fill("parcel")
    const before = await places()
    for (const close of [
      () => page.keyboard.press("Escape"),
      () => page.keyboard.press(`${MOD}+b`),
      () => hideIcon(page).click(),
    ]) {
      await field.focus()
      await page.keyboard.press(`${MOD}+b`)
      await expect(over(page).locator("[data-key]:focus")).toHaveCount(1)
      expect(await places()).toEqual(before)
      await close()
      await expect(panel(page)).toHaveCount(0)
      await expect(field).toBeFocused()
      await expect(field).toHaveValue("parcel")
      expect(await places()).toEqual(before)
    }

    await showIcon(page).click()
    await expect(over(page)).toBeVisible()
    await over(page).evaluate((nav) => void Object.assign(window, { nav }))
    for (const press of [
      () => count(page).click(),
      async () => {
        await count(page).focus()
        await expect(panel(page)).toHaveCount(0)
        await page.keyboard.press("Enter")
        await over(page).evaluate((nav) => void Object.assign(window, { nav }))
        await count(page).click()
      },
    ]) {
      await press()
      await expect(over(page).locator("[data-key]:focus")).toHaveCount(1)
      expect(await over(page).evaluate((nav) => nav === Reflect.get(window, "nav"))).toBe(true)
    }

    // Beside the panel, where it doesn't cover the field.
    const box = (await field.boundingBox())!
    await page.mouse.click(box.x + box.width - 10, box.y + box.height / 2)
    await expect(panel(page)).toHaveCount(0)
    await expect(field).toBeFocused()
    await page.keyboard.type("!")
    await expect(field).toHaveValue("parcel!")

    await page.keyboard.press(`${MOD}+b`)
    await expect(over(page).locator("[data-key]:focus")).toHaveCount(1)
    await page.keyboard.press("Tab")
    await expect(panel(page)).toHaveCount(0)
    await expect(barButton(page)).toBeFocused()

    await page.keyboard.press("Enter")
    await over(page).getByRole("button", { name: "Rollback plan" }).click()
    await expect(panel(page)).toHaveCount(0)
    await expect(heading(page, "Rollback plan")).toBeFocused()
    await expect(filesPanel(page)).toBeVisible({ visible: files })

    await count(page).click()
    await expect(over(page)).toBeVisible()
    await reload(app, page)
    await expect(showIcon(page)).toBeVisible({ timeout: 30_000 })
    await expect(panel(page)).toHaveCount(0)

    // Nothing of it was kept as a choice, so there it is as soon as there is room.
    await count(page).click()
    await rowFocused(page).press("End")
    await sizeWindow(app, page, 1700, 900)
    await expect(panel(page)).toBeVisible()
    await expect(over(page)).toHaveCount(0)
    await expect(rowFocused(page)).toHaveText("Rollback plan")
  })

test("Find Next closes the contents over the page and shows its match; a dialog that closes after the contents went leaves the focus in the header", async ({
  launch,
}, testInfo) => {
  const { app, page } = await opened(launch, written(testInfo, "found", FORM), { width: 1152 })
  await page.keyboard.press(`${MOD}+f`)
  const field = page.getByRole("textbox", { name: "Find in runbook" })
  await field.fill("rolling back")
  await expect(page.locator(".find-count")).toHaveText(/^1 of 40/u)
  await expect(heading(page, "Rollback plan")).toBeInViewport()
  await page.keyboard.press(`${MOD}+b`)
  await expect(over(page).locator("[data-key]:focus")).toHaveCount(1)
  await clickMenuItem(app, ["Edit", "Find Next"])
  await expect(panel(page)).toHaveCount(0)
  await expect(field).toBeFocused()
  await expect(page.locator(".find-count")).toHaveText(/^2 of 40/u)
  await field.press("Escape")

  await sizeWindow(app, page, 1300, 900)
  await expect(panel(page)).toBeVisible()
  await panel(page).getByRole("button", { name: "Rollback plan" }).focus()
  await page.keyboard.press(`${MOD}+k`)
  await expect(page.getByRole("dialog").getByRole("combobox")).toBeFocused()
  await sizeWindow(app, page, 1152, 900)
  await expect(panel(page)).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(count(page)).toBeFocused()
})

test("a window dragged across the widths where the panel comes and goes loses no focus and no letter, and saves no choice", async ({
  launch,
  userDataDir,
}, testInfo) => {
  const { app, page } = await opened(launch, written(testInfo, "dragged", FORM), { width: 1400 })
  const field = page.getByRole("textbox", { name: "Name" })
  const saved = () => {
    const file = path.join(userDataDir, "settings.json")
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined
  }
  const before = saved()
  for (const { roomy, tight, files } of [
    { roomy: 1250, tight: 1249, files: false },
    { roomy: 1600, tight: 1599, files: true },
  ]) {
    await sizeWindow(app, page, roomy, 900)
    if (files) await filesButton(page).click()
    await expect(filesPanel(page)).toBeVisible({ visible: files })
    await expect(panel(page)).toBeVisible()

    await row(page, "Rollback plan").focus()
    await sizeWindow(app, page, tight, 900)
    await expect(panel(page)).toHaveCount(0)
    await expect(showIcon(page)).toBeFocused()
    await sizeWindow(app, page, roomy, 900)
    await expect(panel(page)).toBeVisible()
    await expect(count(page)).toBeFocused()

    await field.fill("")
    await page.keyboard.type("par")
    await sizeWindow(app, page, tight, 900)
    await expect(panel(page)).toHaveCount(0)
    await page.keyboard.type("cel")
    await sizeWindow(app, page, roomy, 900)
    await expect(panel(page)).toBeVisible()
    await page.keyboard.type("-eta")
    await expect(field).toHaveValue("parcel-eta")
    await expect(field).toBeFocused()
  }
  expect(saved()).toBe(before)
})

/** What of the page, the notice and Find's row is drawn as far left as the icon, at any height. */
const besideIcon = (page: Page) =>
  page.evaluate(() => {
    const column = document.querySelector(".runbook-column")!
    const icon = column.querySelector(".contents-show")!.getBoundingClientRect()
    const left = column.getBoundingClientRect().left
    const under = [
      ...column.querySelectorAll(":is(article, .session-notice, .find-bar), article *"),
    ]
      .filter((each) => {
        const box = each.getBoundingClientRect()
        return box.width > 0 && box.height > 0 && box.left < (icon.width > 0 ? icon.right : left)
      })
      .map((each) => `${each.tagName}.${each.className}`)
    return { icon: [icon.left - left, icon.width, icon.height], under }
  })

test("the icon has room of its own beside the page, a notice and Find's row, at every width", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "room", LAUNCHING)
  const { app, page } = await opened(launch, folder, { width: 1440 })
  await filesButton(page).click()
  await expect(showIcon(page)).toBeVisible()
  fs.appendFileSync(path.join(folder, "runbook.mdx"), "\n\nOne more line.\n")
  await expect(page.locator(".runbook-column .session-notice")).toBeVisible({ timeout: 30_000 })
  await page.keyboard.press(`${MOD}+f`)
  await expect(page.getByRole("search")).toBeVisible()

  const widths = await page.evaluate(() => {
    const split = document.querySelector<HTMLElement>(".files-split")!
    const column = document.querySelector<HTMLElement>(".runbook-column")!
    const icon = document.querySelector(".contents-show")!
    split.dataset.sized = ""
    const measured: { width: number; icon: boolean; gaps: number[] }[] = []
    for (let width = 340; width <= 1008; width++) {
      split.style.setProperty("--runbook-width", `${width}px`)
      const at = column.getBoundingClientRect()
      const edge = icon.getBoundingClientRect()
      measured.push({
        width: at.width,
        icon: edge.width > 0,
        gaps: ["article.runbook", ".session-notice", ".find-bar"].map(
          (each) => column.querySelector(each)!.getBoundingClientRect().left - at.left,
        ),
      })
    }
    return measured
  })
  expect(widths[0]!.width).toBe(340)
  expect(widths.at(-1)!.width).toBe(1008)
  for (const [at, { width, icon, gaps }] of widths.entries()) {
    expect(icon, `an icon at ${width}`).toBe(width >= 400)
    for (const [of, gap] of gaps.entries()) {
      expect(gap, `room at ${width}`).toBeGreaterThanOrEqual(icon ? 40 : 16)
      if (width > 400)
        expect(Math.abs(gap - widths[at - 1]!.gaps[of]!), `a jump at ${width}`).toBeLessThanOrEqual(
          1,
        )
    }
  }

  await filesButton(page).click()
  await hideIcon(page).click()
  for (const [width, height] of [
    [1440, 900],
    [1152, 720],
    [1024, 600],
  ] as const) {
    await sizeWindow(app, page, width, height)
    expect(await besideIcon(page)).toEqual({ icon: [8, 28, 28], under: [] })
    // As it was before there was an icon.
    await expect(page.locator(".app-main")).toHaveCSS("padding-left", "16px")
  }
})

test("a zoomed window has the icon as long as there is room for it, and some of the page beside the contents", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "zoomed", LAUNCHING)
  for (const { zoom, icon } of [
    { zoom: 3.8, icon: true },
    { zoom: 6, icon: true },
    { zoom: 8, icon: false },
  ]) {
    const { app, page } = await launch({
      args: [folder],
      cwd: path.dirname(folder),
      settings: { zoom },
    })
    await expect(page.locator("article.runbook")).toBeVisible({ timeout: 60_000 })
    await resizeMainWindow(app, 1280, 900)
    await expect
      .poll(() => page.evaluate(() => window.innerWidth))
      .toBe(Math.floor(1280 / 1.2 ** zoom))
    await expect(showIcon(page)).toBeVisible({ visible: icon })
    if (icon) expect((await besideIcon(page)).under).toEqual([])
    await page.keyboard.press(`${MOD}+b`)
    await expect(over(page)).toBeVisible()
    await expect(rowFocused(page)).toBeInViewport()
    expect(
      await over(page).evaluate(
        (nav) => document.body.getBoundingClientRect().right - nav.getBoundingClientRect().right,
      ),
    ).toBeGreaterThanOrEqual(48)
    await app.close()
  }
})

const PLAIN = [
  "# Plain",
  "## First part",
  lines("one", 30),
  "## Second part",
  lines("two", 30),
].join("\n\n")

/** What a press leaves behind, with every place the focus went to and every click the page heard. */
const leaves = async (page: Page, press: () => Promise<void>) => {
  await page.evaluate(() => {
    const went: string[] = []
    const nameOf = (target: EventTarget | null) => {
      const { className, dataset, textContent } = target as HTMLElement
      return dataset.key ?? `${className}: ${textContent}`
    }
    const listening = new AbortController()
    const { signal } = listening
    window.addEventListener("focusin", ({ target }) => went.push(nameOf(target)), { signal })
    document
      .querySelector(".app-main")!
      .addEventListener("click", ({ target }) => went.push(`click on ${nameOf(target)}`), {
        signal,
      })
    Object.assign(window, { went, listening })
  })
  await press()
  let [top, still] = [-1, 0]
  await expect
    .poll(
      async () => {
        const was = top
        top = await page.locator(".app-main").evaluate((pane) => pane.scrollTop)
        still = top === was ? still + 1 : 0
        return still
      },
      { message: "the page at rest", intervals: [100] },
    )
    .toBeGreaterThanOrEqual(3)
  return page.evaluate(() => {
    ;(Reflect.get(window, "listening") as AbortController).abort()
    const list = document.querySelector<HTMLElement>(".contents-panel")
    const active = document.activeElement as HTMLElement
    return {
      list: list === null ? "away" : list.dataset.over === undefined ? "beside" : "over",
      row: active.closest<HTMLElement>(".contents-panel [data-key]")?.dataset.text,
      focused: active.getAttribute("aria-label") ?? active.textContent,
      selected: getSelection()!.toString(),
      chapter: document.querySelector(".page-position")?.textContent,
      top: Math.round(document.querySelector(".app-main")!.scrollTop),
      went: Reflect.get(window, "went") as string[],
    }
  })
}

for (const { where, width, height, files } of [
  { where: "over the page at 1152", width: 1152, height: 720, files: false },
  { where: "beside the page at 1440", width: 1440, height: 900, files: false },
  { where: "over the page at 1440 with Files", width: 1440, height: 900, files: true },
  { where: "over Files at 1152", width: 1152, height: 720, files: true },
]) {
  test(`${where}, a double or triple click that opens or closes the contents, or goes to a row, does what one click does`, async ({
    launch,
  }, testInfo) => {
    const onlyFiles = files && width < 1250
    const stands = width === 1440 && !files ? "beside" : "over"
    const { page } = await opened(launch, written(testInfo, "double", LAUNCHING), { width, height })
    // Far down the page, the bar stands where the panel's own icon does.
    await count(page).click()
    await row(page, "Production policy").click()
    await expect(heading(page, "Production policy")).toBeFocused()
    if (stands === "beside") await hideIcon(page).click()
    if (files) await filesButton(page).click()
    await expect(filesPanel(page)).toBeVisible({ visible: files })
    await expect(panel(page)).toHaveCount(0)

    // With the page out of sight, the list knows the chapter only.
    const at = onlyFiles ? "Release" : "Production policy"
    const openers = onlyFiles ? { count } : { showIcon, barButton, count }
    for (const [name, opener] of Object.entries(openers)) {
      const press = async (clickCount: number) => {
        await opener(page).focus()
        return leaves(page, () => opener(page).click({ clickCount }))
      }
      const close = async () => {
        await page.keyboard.press(`${MOD}+b`)
        await expect(panel(page)).toHaveCount(0)
      }
      const once = await press(1)
      expect(once, name).toMatchObject({ list: stands, row: at, selected: "" })
      expect(
        once.went.filter((each) => !each.startsWith("click on ")),
        name,
      ).toHaveLength(1)
      await close()
      for (const clicks of [2, 3]) {
        expect(await press(clicks), `${name}, ${clicks} clicks`).toEqual(once)
        await close()
      }
    }

    const from = onlyFiles ? count : barButton
    const hides = async (clickCount: number) => {
      await from(page).click()
      return leaves(page, () => hideIcon(page).click({ clickCount }))
    }
    const hidden = await hides(1)
    expect(hidden).toMatchObject({ list: "away", selected: "" })
    for (const clicks of [2, 3]) expect(await hides(clicks), `${clicks} clicks`).toEqual(hidden)

    if (stands === "over" && !files) {
      await from(page).click()
      const { x, y, width: wide, height: high } = (await hideIcon(page).boundingBox())!
      const twice = async () => {
        await page.mouse.click(x + wide / 2, y + high / 2)
        await expect(panel(page)).toHaveCount(0)
        await page.mouse.click(x + wide / 2, y + high / 2)
      }
      await twice()
      await expect(rowFocused(page)).toHaveText("Production policy")
      await hideIcon(page).click()
    }

    const goes = async (clickCount: number) => {
      if (files && !(await filesPanel(page).isVisible())) await filesButton(page).click()
      if ((await panel(page).count()) === 0) await count(page).click()
      await row(page, "Look around").click()
      if (files && !(await filesPanel(page).isVisible())) await filesButton(page).click()
      if ((await panel(page).count()) === 0) await count(page).click()
      return leaves(page, () => row(page, "Change record").click({ clickCount }))
    }
    const gone = await goes(1)
    expect(gone).toMatchObject({
      list: stands === "beside" ? "beside" : "away",
      focused: "Change record",
      selected: "",
    })
    for (const clicks of [2, 3]) expect(await goes(clicks), `${clicks} clicks`).toEqual(gone)
  })
}

test("a double click on Show Contents in the palette opens the list, wherever the second press lands", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "palette", LAUNCHING)
  const { page } = await opened(launch, folder, { width: 1152, height: 720 })
  const dialog = page.getByRole("dialog")
  await page.keyboard.press(`${MOD}+k`)
  await dialog.getByRole("combobox").fill("show contents")
  await dialog.getByRole("option", { name: /Show Contents/u }).click()
  await expect(dialog).toHaveCount(0)
  await expect(over(page)).toBeVisible()
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await expect(rowFocused(page)).toHaveText(/^Look at what runs/u)
  await expect(over(page)).toBeVisible()
  await page.mouse.down()
  await page.mouse.up()
  await expect(panel(page)).toHaveCount(0)
})

test("a double click on the header's Contents opens it once, and a click after it presses a row", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo, "plain", PLAIN)
  for (const [width, height] of [
    [1152, 720],
    [1440, 900],
  ] as const) {
    const { app, page } = await opened(launch, folder, { width, height })
    const button = page.locator(".header-contents")
    if ((await panel(page).count()) > 0) await page.keyboard.press(`${MOD}+b`)
    await expect(panel(page)).toHaveCount(0)
    await button.focus()
    const once = await leaves(page, () => button.click())
    expect(once).toMatchObject({
      list: width === 1440 ? "beside" : "over",
      row: "First part",
      selected: "",
    })
    for (const clickCount of [2, 3]) {
      await page.keyboard.press(`${MOD}+b`)
      await expect(panel(page)).toHaveCount(0)
      await button.focus()
      expect(await leaves(page, () => button.click({ clickCount }))).toEqual(once)
    }
    await row(page, "Second part").click()
    await expect(heading(page, "Second part")).toBeFocused()
    await app.close()
  }
})
