import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page, TestInfo } from "@playwright/test"
import {
  clickMenuItem,
  expect,
  expectCleanRunbook,
  filesNamed,
  type Launched,
  type LaunchOptions,
  sizeWindow,
  test,
  trust,
} from "./fixtures.ts"
import { githubOnDisk } from "./github-on-disk.ts"
import { readFromMain, runInMain } from "./main-process.ts"

const NEXT = process.platform === "darwin" ? "Meta+j" : "Control+j"

const filler = (lines: number) =>
  Array.from({ length: lines }, (_, line) => `Line ${line + 1}.`).join("\n\n")

const command = (id: string, script = `touch ran-${id}`) =>
  `<Command id="${id}" title="The ${id} step" command="${script}" />`

const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

const chaptered = (note = "first") =>
  [
    "# Ship the service",
    chapter("Plan", filler(20), command("outline")),
    chapter(
      "Operate",
      `The ${note} draft.`,
      filler(12),
      "## Rollback plan",
      filler(20),
      command("last"),
      filler(20),
    ),
    chapter("Retire", filler(10)),
    "",
  ].join("\n\n")

const DEPLOY = `# Deploy\n\n${command("deploy")}\n`

function written(testInfo: TestInfo, files: Readonly<Record<string, string>>): string {
  const folder = testInfo.outputPath("runbook")
  fs.mkdirSync(folder, { recursive: true })
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text)
  return folder
}

async function open(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  folder: string,
  { width = 1024, height = 600, args = [] as ReadonlyArray<string> } = {},
): Promise<Launched> {
  const launched = await launch({ args: [...args, folder] })
  await sizeWindow(launched.app, launched.page, width, height)
  await expectCleanRunbook(launched.page)
  return launched
}

const noticeOf = (page: Page) => page.getByRole("region", { name: "Trust this runbook" })
const buttonOf = (page: Page) =>
  noticeOf(page).getByRole("button", { name: "I trust this runbook" })
const boxOf = (page: Page) => noticeOf(page).getByRole("checkbox")
const folderLinkOf = (page: Page) =>
  noticeOf(page).getByRole("button", { name: "Open runbook folder" })

/** Stands in for the file manager, before the window can be pressed: the real one takes the focus. */
async function standInFileManager(app: ElectronApplication): Promise<void> {
  await runInMain(
    app,
    ({ shell }) => {
      const shown: string[] = []
      const opened: string[] = []
      const showItem = (file: string) => void shown.push(file)
      const openPath = async (folder: string) => {
        opened.push(folder)
        return ""
      }
      Object.assign(globalThis, { shownFiles: shown, openedPaths: opened })
      shell.showItemInFolder = showItem
      shell.openPath = openPath
      if (shell.showItemInFolder !== showItem || shell.openPath !== openPath)
        throw new Error("The file manager has no stand-in.")
    },
    undefined,
  )
}

const askedOfFileManager = (app: ElectronApplication) =>
  readFromMain(
    app,
    () => ({
      shown: Reflect.get(globalThis, "shownFiles") as string[],
      opened: Reflect.get(globalThis, "openedPaths") as string[],
    }),
    undefined,
  )
const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const linkIn = (page: Page, id: string) =>
  frameOf(page, id).getByRole("button", { name: "Go to the trust notice" })
const paneOf = (page: Page) => page.locator(".app-main")
const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const headingOf = (page: Page, name: string) =>
  page.locator(".runbook-body").getByRole("heading", { name, exact: true }).filter({
    visible: true,
  })
const said = (page: Page, words: string | RegExp) =>
  page.getByRole("status").filter({ hasText: words })
const scrolled = (page: Page) => paneOf(page).evaluate((pane) => pane.scrollTop)

async function goToChapter(page: Page, title: string): Promise<void> {
  await barOf(page).getByRole("button", { name: "Contents" }).click()
  await page.getByRole("menuitem", { name: new RegExp(title) }).click()
  await expect(barOf(page)).toContainText(title)
  // The menu gives its focus back as it goes, and the keys here are for what comes after.
  await expect(page.getByRole("menu")).toHaveCount(0)
  await expect(page.locator(".runbook-page:not([hidden])")).toBeFocused()
}

async function underTheBar(page: Page, target: Locator): Promise<number> {
  const top = await target.boundingBox()
  const pane = await paneOf(page).boundingBox()
  const bar = await barOf(page).boundingBox()
  if (top === null || pane === null || bar === null) throw new Error("not on screen")
  return Math.round(top.y - pane.y - bar.height)
}

const expectJustUnderTheBar = (page: Page, target: Locator) =>
  expect
    .poll(async () => {
      const gap = await underTheBar(page, target)
      return gap >= 0 && gap <= 24 ? "just under" : gap
    })
    .toBe("just under")

async function scrollTo(page: Page, target: Locator): Promise<void> {
  const by = (await underTheBar(page, target)) - 8
  await paneOf(page).evaluate((pane, delta) => {
    pane.scrollTop += delta
  }, by)
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      }),
  )
}

const flashOf = (locator: Locator) =>
  locator.evaluate((element) =>
    JSON.stringify(
      element.getAnimations().flatMap((each) => (each.effect as KeyframeEffect).getKeyframes()),
    ),
  )

async function reload(app: ElectronApplication, page: Page): Promise<void> {
  const loaded = page.waitForEvent("domcontentloaded")
  await clickMenuItem(app, ["View", "Reload"])
  await loaded
}

async function atLastStep(page: Page): Promise<void> {
  await goToChapter(page, "Operate")
  await linkIn(page, "last").scrollIntoViewIfNeeded()
}

test.describe("the trust notice and the line on each step", () => {
  test("a step's link goes to the notice under the chapter bar, Tab reaches the button and the box, and trusting from there comes back to the step", async ({
    launch,
  }, testInfo) => {
    const { page } = await open(launch, written(testInfo, { "runbook.mdx": chaptered() }))
    await atLastStep(page)

    await linkIn(page, "last").click()
    await expect(noticeOf(page)).toBeFocused()
    await expect(noticeOf(page)).toBeInViewport()
    expect(await flashOf(noticeOf(page))).toContain("--color-warning")
    await expect
      .poll(async () => {
        const gap = await underTheBar(page, noticeOf(page))
        return gap >= 0 && gap <= 80 ? "under the bar" : gap
      })
      .toBe("under the bar")
    await page.keyboard.press("Tab")
    await expect(folderLinkOf(page)).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(buttonOf(page)).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(boxOf(page)).toBeFocused()

    await page.keyboard.press("Shift+Tab")
    await page.keyboard.press("Enter")
    await expect(noticeOf(page)).toHaveCount(0)
    const step = frameOf(page, "last")
    await expect(step).toBeFocused()
    await expect(step).toBeInViewport()
    expect(await flashOf(step)).toContain("--color-info")
    await expect(said(page, "Runbook trusted. At step")).toHaveCount(1)
  })

  test("a held Enter on a step's link trusts nothing, and on the button trusts the runbook and runs nothing", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await open(launch, written(testInfo, { "runbook.mdx": chaptered() }))
    await atLastStep(page)

    await linkIn(page, "last").focus()
    await page.keyboard.down("Enter")
    await expect(noticeOf(page)).toBeFocused()
    for (let repeat = 0; repeat < 10; repeat++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expect(noticeOf(page)).toBeVisible()

    await page.keyboard.press("Tab")
    await expect(folderLinkOf(page)).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(buttonOf(page)).toBeFocused()
    await page.keyboard.down("Enter")
    await expect(noticeOf(page)).toHaveCount(0)
    const step = frameOf(page, "last")
    await expect(step).toBeFocused()
    for (let repeat = 0; repeat < 10; repeat++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expect(step).toHaveAttribute("data-status", "Idle")
    expect(filesNamed(userDataDir, "ran-last")).toEqual([])
  })

  test("trusting from the notice by keyboard says so, leaves the page where it is, and the next Tab reaches the first control under it", async ({
    launch,
  }, testInfo) => {
    const { page } = await open(launch, written(testInfo, { "runbook.mdx": DEPLOY }))
    await buttonOf(page).focus()
    const before = await scrolled(page)

    await page.keyboard.press("Enter")
    await expect(noticeOf(page)).toHaveCount(0)
    await expect(said(page, "Runbook trusted")).toHaveText("Runbook trusted")
    expect(await scrolled(page)).toBe(before)
    await page.keyboard.press("Tab")
    await expect(frameOf(page, "deploy").locator("button:focus")).toHaveCount(1)
  })

  test("Open runbook folder shows the runbook's file, once for a held Enter, and says when the file is gone", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo, { "runbook.mdx": DEPLOY })
    const file = path.join(folder, "runbook.mdx")
    const { app, page } = await launch({ args: [folder], beforeStart: standInFileManager })
    await expectCleanRunbook(page)
    const link = folderLinkOf(page)

    await link.click()
    await expect.poll(() => askedOfFileManager(app)).toEqual({ shown: [file], opened: [] })

    await expect(link).toBeFocused()
    await page.keyboard.down("Enter")
    for (let repeat = 0; repeat < 10; repeat++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expect.poll(async () => (await askedOfFileManager(app)).shown.length).toBe(2)
    await page.waitForTimeout(500)
    expect(await askedOfFileManager(app)).toEqual({ shown: [file, file], opened: [] })
    await expect(noticeOf(page)).toBeVisible()

    fs.renameSync(file, path.join(folder, "renamed.mdx"))
    await page.keyboard.press("Enter")
    await expect(noticeOf(page).getByRole("alert")).toHaveText(
      `Runbooks can't find runbook.mdx in ${folder}. It may have been moved or deleted.`,
    )
    await expect(link).toBeFocused()
    await expect(link).toBeEnabled()
    expect(await askedOfFileManager(app)).toEqual({ shown: [file, file], opened: [] })
  })

  test("on Linux, a relative entry of PATH stays with the steps, and Electron's own children don't get it", async ({
    launch,
  }, testInfo) => {
    test.skip(process.platform !== "linux", "only on Linux does Electron start xdg-open")
    const relative = "./relative-tools"
    const printed = `# Where\n\n<Command id="where" command='echo "PATH=$PATH"' />\n`
    const { app, page } = await launch({
      // TERM makes it a launch from a terminal, which reads no login shell.
      env: { PATH: `${process.env.PATH}:${relative}`, TERM: "xterm" },
      args: [written(testInfo, { "runbook.mdx": printed })],
      beforeStart: standInFileManager,
    })
    await expectCleanRunbook(page)
    const inherited = await readFromMain(app, () => process.env.PATH ?? "", undefined)
    expect(inherited.split(":").filter((entry) => !entry.startsWith("/"))).toEqual([])

    await trust(page)
    const step = frameOf(page, "where")
    await step.getByRole("button", { name: "Run", exact: true }).click()
    await expect(step.getByLabel("Log output", { exact: true })).toContainText(`:${relative}`)
  })

  test("Open runbook folder shows the file of a runbook from a URL", async ({
    launch,
  }, testInfo) => {
    const { env } = githubOnDisk(testInfo)
    const { app, page } = await launch({
      env,
      args: ["https://github.com/acme/runbooks/tree/main/walk"],
      beforeStart: standInFileManager,
    })
    await expectCleanRunbook(page)
    await folderLinkOf(page).click()
    await expect.poll(async () => (await askedOfFileManager(app)).shown.length).toBe(1)
    const { shown, opened } = await askedOfFileManager(app)
    expect(shown[0]?.endsWith(path.join("walk", "runbook.mdx"))).toBe(true)
    expect(fs.statSync(shown[0]!).isFile()).toBe(true)
    expect(opened).toEqual([])
    await expect(noticeOf(page)).toBeVisible()
  })

  test("a runbook from a URL has no box, and says it is a downloaded copy", async ({
    launch,
  }, testInfo) => {
    const { env } = githubOnDisk(testInfo)
    const { page } = await launch({
      env,
      args: ["https://github.com/acme/runbooks/tree/main/walk"],
    })
    await expectCleanRunbook(page)
    await expect(buttonOf(page)).toBeVisible()
    await expect(boxOf(page)).toHaveCount(0)
    await expect(noticeOf(page)).toContainText(
      "This is a downloaded copy. Runbooks deletes it when it quits.",
    )
  })

  test("after View > Reload of a changed script, names the file and has an empty box", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo, {
      "runbook.mdx": '# Deploy\n\n<Command id="deploy" path="deploy.sh" />\n',
      "deploy.sh": "echo deploy\n",
    })
    const { app, page } = await open(launch, folder)
    await boxOf(page).check()
    await trust(page)

    fs.writeFileSync(path.join(folder, "deploy.sh"), "echo deploy to production\n")
    await reload(app, page)
    await expect(noticeOf(page)).toContainText(
      "You chose to trust this runbook until it changed, and it has:",
    )
    await expect(
      noticeOf(page)
        .getByRole("list", { name: "What changed since you trusted it" })
        .getByRole("listitem"),
    ).toHaveText(["deploy.sh changed"])
    await expect(boxOf(page)).not.toBeChecked()
  })

  test("a runbook with only a form says that no step says it changes anything, and lists nothing", async ({
    launch,
  }, testInfo) => {
    const form = [
      "# Name it",
      "",
      '<Inputs id="name" title="Name">',
      "```yaml",
      "variables:",
      "  - name: Name",
      "    type: string",
      "```",
      "</Inputs>",
      "",
    ].join("\n")
    const { page } = await open(launch, written(testInfo, { "runbook.mdx": form }))
    await expect(noticeOf(page)).toContainText(
      "None of its steps says that it changes this computer or uses the network.",
    )
    await expect(noticeOf(page).getByRole("listitem")).toHaveCount(0)
    await expect(noticeOf(page)).not.toContainText("If you trust it")
  })

  test("with --watch, the notice that comes back after a broken and mended runbook has an empty box and doesn't move the page", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo, { "runbook.mdx": chaptered() })
    const { app, page } = await open(launch, folder, { args: ["--watch"] })
    await boxOf(page).check()
    await trust(page)

    const held = page.getByRole("region", { name: "This runbook changed on disk" })
    fs.writeFileSync(path.join(folder, "runbook.mdx"), '<Command id="x"\n')
    await expect(held).toBeVisible()
    await reload(app, page)
    await expect(held).toBeVisible()
    fs.writeFileSync(path.join(folder, "runbook.mdx"), chaptered("second"))
    await expect(noticeOf(page)).toBeVisible()
    await expect(boxOf(page)).not.toBeChecked()
    expect(await scrolled(page)).toBe(0)
  })

  test("the notice that comes as instruction mode is turned off is heard, and leaves the scrolled page where it is", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({
      args: [written(testInfo, { "runbook.mdx": chaptered() })],
      settings: { instructionMode: true },
    })
    await sizeWindow(app, page, 1024, 600)
    await goToChapter(page, "Operate")
    const heading = headingOf(page, "Rollback plan")
    await scrollTo(page, heading)
    const before = await underTheBar(page, heading)
    await expect(noticeOf(page)).toHaveCount(0)

    await page.getByRole("button", { name: "Menu" }).click()
    await page.getByRole("menuitemcheckbox", { name: "Instruction mode" }).click()
    await expect(noticeOf(page)).toHaveCount(1)
    await expect(said(page, "Make sure you trust this runbook")).toHaveCount(1)
    await expect
      .poll(async () => Math.abs((await underTheBar(page, heading)) - before))
      .toBeLessThanOrEqual(1)
  })

  test("in chapter 4's place after View > Reload, Next step goes to the notice, and trusting brings Rollback plan back to the top", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo, { "runbook.mdx": chaptered() })
    const { app, page } = await open(launch, folder)
    await trust(page)
    await goToChapter(page, "Operate")
    const heading = headingOf(page, "Rollback plan")
    await scrollTo(page, heading)

    fs.writeFileSync(path.join(folder, "runbook.mdx"), chaptered("second"))
    await reload(app, page)
    await expect(buttonOf(page)).toBeVisible()
    await page.keyboard.press(NEXT)
    await expect(noticeOf(page)).toBeFocused()
    await buttonOf(page).click()

    await expect(noticeOf(page)).toHaveCount(0)
    await expectJustUnderTheBar(page, heading)
    await expect(said(page, "Runbook trusted")).toHaveCount(1)
  })

  test("with the Files panel open in a 1280px window, puts the box under the button", async ({
    launch,
  }, testInfo) => {
    const { page } = await open(launch, written(testInfo, { "runbook.mdx": DEPLOY }), {
      width: 1280,
      height: 900,
    })
    await page.locator(".header-files").click()
    await expect(page.getByRole("complementary", { name: "Files" })).toBeVisible()
    const button = await buttonOf(page).boundingBox()
    const box = await boxOf(page).boundingBox()
    if (button === null || box === null) throw new Error("not on screen")
    expect(box.y).toBeGreaterThanOrEqual(button.y + button.height)
  })

  for (const factor of [2, 3, 5]) {
    test(`at ${factor * 100}% zoom in the smallest window, dark, keeps every word inside the notice`, async ({
      launch,
    }, testInfo) => {
      const { app, page } = await open(launch, written(testInfo, { "runbook.mdx": DEPLOY }))
      await page.emulateMedia({ colorScheme: "dark" })
      await runInMain(
        app,
        ({ BrowserWindow }, by) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(by),
        factor,
      )
      await expect
        .poll(() => page.evaluate(() => window.innerWidth))
        .toBeLessThanOrEqual(Math.ceil(1024 / factor))

      const outside = await noticeOf(page).evaluate((notice) => {
        const edge = notice.getBoundingClientRect()
        const cut: string[] = []
        const walker = document.createTreeWalker(notice, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const range = document.createRange()
          range.selectNodeContents(node)
          for (const rect of range.getClientRects())
            if (rect.left < edge.left - 1 || rect.right > edge.right + 1)
              cut.push(node.textContent ?? "")
        }
        for (const element of notice.querySelectorAll("button, input"))
          if (element.getBoundingClientRect().right > edge.right + 1)
            cut.push(element.outerHTML.slice(0, 80))
        return { cut, sideways: edge.right > window.innerWidth + 1 }
      })
      expect(outside).toEqual({ cut: [], sideways: false })
      await expect(noticeOf(page).locator(":scope > svg")).toBeVisible({ visible: factor < 5 })
    })
  }
})
