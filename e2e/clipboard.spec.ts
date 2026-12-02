/**
 * The window's clipboard, end to end: its page writes to the clipboard on
 * a click, through the one permission main grants it
 * (packages/app-main/src/clipboardPermission.ts), which takes Electron's
 * own word for the page's origin. The Files panel's Copy full path is one
 * copy button here: once a Template has generated a file, a click on it
 * puts the generated folder's path on the clipboard, as main reads it.
 * TemplateInline's two, today's, are the others: Copy raw file and Copy
 * local path put the file it shows, and its name, there.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readFromMain, resizeMainWindow, runInMain } from "../electron/e2e/main-process.ts"
import { expect, test, trust } from "./fixtures.ts"

/** TemplateInline's test runbook: a file it shows, `api.env`, once trusted. */
const PREVIEW = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "template-inline",
  "testdata",
  "preview",
)

const RUNBOOK = `# Copy

<Template id="hello" path="templates/hello" />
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

test.describe("the window's clipboard", () => {
  test("a click on the Files panel's Copy full path puts the generated folder's path on the clipboard", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [folder] })
    // Wide enough for the panel beside the runbook (from 1250px).
    await resizeMainWindow(app, 1280, 900)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1280)
    await trust(page)

    const hello = page.locator("#runbook-block-hello")
    await hello.getByRole("button", { name: "Generate", exact: true }).click()
    await expect(hello).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
    await expect(hello).toHaveAttribute("data-outcome", "success")
    const panel = page.getByRole("complementary", { name: "Files" })
    await expect(panel.getByText("1 file generated", { exact: true })).toBeVisible({
      timeout: 20_000,
    })

    // Nothing on the clipboard before the click, so only the click can put the path there.
    await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
    await panel.getByRole("button", { name: /^Copy full path: / }).click()
    await expect(panel.getByRole("status")).toHaveText("Copied")
    const readClipboard = () =>
      readFromMain(app, ({ clipboard }) => clipboard.readText(), undefined)
    await expect.poll(readClipboard).not.toBe("")
    const copied = await readClipboard()
    expect(path.basename(copied)).toBe("generated")
    expect(fs.readFileSync(path.join(copied, "hello.txt"), "utf8")).toBe("hello alpha\n")
  })

  // The human's ruling of 2026-12-02 (5): "Bring back today's two buttons now."
  test("a click on TemplateInline's Copy raw file puts the file it shows on the clipboard, and Copy local path its name", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [PREVIEW] })
    await trust(page)
    const shown = page.locator(".template-inline").first()
    await expect(shown.locator(".truncate")).toHaveText("api.env")
    const readClipboard = () =>
      readFromMain(app, ({ clipboard }) => clipboard.readText(), undefined)

    // Nothing on the clipboard before each click, so only the click can put the text there.
    await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
    const raw = shown.getByRole("button", { name: "Copy raw file" })
    await raw.click()
    await expect(raw).toHaveAttribute("title", "Copied!")
    await expect.poll(readClipboard).toBe("SERVICE_NAME=api\nPORT=8080\n")

    await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
    const local = shown.getByRole("button", { name: "Copy local path" })
    await local.click()
    await expect(local).toHaveAttribute("title", "Copied!")
    await expect.poll(readClipboard).toBe("api.env")
  })
})
