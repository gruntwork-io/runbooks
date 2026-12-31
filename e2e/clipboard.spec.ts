import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readFromMain, resizeMainWindow, runInMain } from "./main-process.ts"
import { expect, type Launched, test, trust, WIDE_WINDOW } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const RUNBOOK = `# Copy

<Template id="hello" path="templates/hello" />

${"A line that makes the runbook scroll.\n\n".repeat(60)}
<TemplateInline outputPath="service.env">
\`\`\`text
SERVICE_NAME=api
\`\`\`
</TemplateInline>
`

let folder = ""

test.beforeEach(() => {
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-clipboard-e2e-")))
  fs.writeFileSync(path.join(folder, "runbook.mdx"), RUNBOOK)
  const template = path.join(folder, "templates", "hello")
  fs.mkdirSync(template, { recursive: true })
  fs.writeFileSync(
    path.join(template, "boilerplate.yml"),
    "variables:\n  - name: Name\n    type: string\n    default: alpha\n",
  )
  fs.writeFileSync(path.join(template, "hello.txt"), "hello {{ .Name }}\n")
})

test.afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true })
})

const shellWord = (written: string): string =>
  /^[\w@%+:,./-][\w@%+=:,./-]*$/.test(written) ? written : `'${written.replaceAll("'", `'\\''`)}'`

async function generatedHello(launch: (options: { args: string[] }) => Promise<Launched>) {
  const { app, page } = await launch({ args: [folder] })
  await resizeMainWindow(app, WIDE_WINDOW.width, WIDE_WINDOW.height)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(WIDE_WINDOW.width)
  await trust(page)

  const hello = page.locator("#runbook-block-hello")
  await hello.getByRole("button", seenAs("Generate")).click()
  await expect(hello).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
  await expect(hello).toHaveAttribute("data-outcome", "success")
  const panel = page.getByRole("complementary", { name: "Files" })
  await expect(panel.getByText("1 file generated", { exact: true })).toBeVisible({
    timeout: 20_000,
  })
  const folderCopy = panel.getByRole("button", { name: "Copy folder path", exact: true })
  const title = await folderCopy.getAttribute("title")
  const generated = title?.replace(/^Copy folder path: /, "") ?? ""
  expect(path.basename(generated)).toBe("generated")
  expect(fs.readdirSync(generated)).toEqual(["hello.txt"])
  const readClipboard = () => readFromMain(app, ({ clipboard }) => clipboard.readText(), undefined)
  // The OS clipboard outlives a run.
  await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
  return { page, panel, folderCopy, generated, readClipboard }
}

test.describe("the window's clipboard", () => {
  test("a click on the Files panel's Copy folder path puts the generated folder's path on the clipboard, and a copy button's menu in the scrolled text opens at the button", async ({
    launch,
  }) => {
    const { page, panel, folderCopy, generated, readClipboard } = await generatedHello(launch)
    await folderCopy.click()
    await expect(panel.getByRole("status")).toHaveText("Copied")
    await expect.poll(readClipboard).toBe(shellWord(generated))

    const full = path.join(generated, "hello.txt")
    await panel.getByRole("button", { name: "Copy full path", exact: true }).click({
      button: "right",
    })
    await page.getByRole("menuitem", { name: "Copy path", exact: true }).click()
    await expect.poll(readClipboard).toBe(full)
    expect(fs.readFileSync(await readClipboard(), "utf8")).toBe("hello alpha\n")

    const inText = page.getByRole("button", { name: "Copy local path", exact: true })
    await inText.scrollIntoViewIfNeeded()
    // A scroll closes the menu, and its event comes with the next frame.
    await page.evaluate(
      () =>
        new Promise((drawn) => {
          requestAnimationFrame(() => requestAnimationFrame(drawn))
        }),
    )
    const button = await inText.boundingBox()
    await inText.click({ button: "right" })
    const menu = page.getByRole("menu", { name: "Copy path" })
    await expect(menu).toBeVisible()
    const offered = await menu.boundingBox()
    expect(Math.abs(offered!.x - button!.x)).toBeLessThan(4)
    expect(Math.abs(offered!.y - (button!.y + button!.height + 4))).toBeLessThan(4)
  })
})
