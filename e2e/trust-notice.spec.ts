import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import {
  clickMenuItem,
  expect,
  expectCleanRunbook,
  type Launched,
  type LaunchOptions,
  sizeWindow,
  test,
  trust,
} from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"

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

function written(testInfo: TestInfo, files: Readonly<Record<string, string>>): string {
  const folder = testInfo.outputPath("runbook")
  fs.mkdirSync(folder, { recursive: true })
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text)
  return folder
}

async function open(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  folder: string,
  { args = [] as ReadonlyArray<string> } = {},
): Promise<Launched> {
  const launched = await launch({ args: [...args, folder] })
  await sizeWindow(launched.app, launched.page, 1024, 600)
  await expectCleanRunbook(launched.page)
  return launched
}

const noticeOf = (page: Page) => page.getByRole("region", { name: "Trust this runbook" })
const boxOf = (page: Page) => noticeOf(page).getByRole("checkbox")

/** Stands in for the file manager, before the window can be pressed: the real one takes the focus. */
async function standInFileManager(app: ElectronApplication): Promise<void> {
  await runInMain(
    app,
    ({ shell }) => {
      const showItem = () => {}
      const openPath = async () => ""
      shell.showItemInFolder = showItem
      shell.openPath = openPath
      if (shell.showItemInFolder !== showItem || shell.openPath !== openPath)
        throw new Error("The file manager has no stand-in.")
    },
    undefined,
  )
}

const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const paneOf = (page: Page) => page.locator(".app-main")
const scrolled = (page: Page) => paneOf(page).evaluate((pane) => pane.scrollTop)

async function reload(app: ElectronApplication, page: Page): Promise<void> {
  const loaded = page.waitForEvent("domcontentloaded")
  await clickMenuItem(app, ["View", "Reload"])
  await loaded
}

test.describe("the trust notice", () => {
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
})
