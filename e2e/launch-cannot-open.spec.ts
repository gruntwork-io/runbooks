import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import {
  expect,
  INSECURE_SESSION_KEY,
  openFileEvent,
  runbookHeading,
  sizeWindow,
  test,
} from "./fixtures.ts"
import { githubOnDisk } from "./github-on-disk.ts"
import { saveSessions } from "./bridge.ts"

const MENDED = '# Mended\n\n<Chapter title="One">\n\nText.\n\n</Chapter>\n'
const BROKEN = '# Mended\n\n<Chapter title="One">\n\nText.\n'

function write(testInfo: TestInfo, file: string, text: string): string {
  const at = testInfo.outputPath(file)
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.writeFileSync(at, text)
  return at
}

const dialog = (page: Page, name: string | RegExp = /open/) => page.getByRole("dialog", { name })
const tryAgain = (page: Page) => page.getByRole("button", { name: "Try again" })

async function drop(page: Page, files: ReadonlyArray<string>): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  const data = { items: [], files: [...files], dragOperationsMask: 1 }
  for (const type of ["dragEnter", "dragOver", "drop"] as const)
    await cdp.send("Input.dispatchDragEvent", { type, x: 400, y: 300, data })
}

test.describe("a runbook that can't be opened", () => {
  test("scrolls its errors alone in a small window, and tries once for a held Enter", async ({
    launch,
  }, testInfo) => {
    const links = Array.from({ length: 120 }, (_, i) => `[l${i}](javascript:alert(${i}))`)
    const file = write(testInfo, "many/runbook.mdx", `# Many\n\n${links.join("\n\n")}\n`)
    const { app, page } = await launch({ args: [file], env: INSECURE_SESSION_KEY })
    await sizeWindow(app, page, 1024, 600)
    const shown = dialog(page, "Can't open many")
    await expect(shown).toContainText("This runbook has 120 errors.")
    await expect(shown).toContainText("And 20 more.")
    const errors = shown.getByRole("list", { name: "Errors" })
    await expect(errors.getByRole("listitem")).toHaveCount(100)
    // At least 32px from the window's edges, once the dialog has eased into its new size.
    await expect.poll(async () => (await shown.boundingBox())!.y).toBeGreaterThanOrEqual(31)
    const box = (await shown.boundingBox())!
    expect(box.y + box.height).toBeLessThanOrEqual(600 - 31)
    expect(await errors.evaluate((list) => list.scrollHeight > list.clientHeight)).toBe(true)
    await expect(tryAgain(page)).toBeInViewport({ ratio: 1 })

    await expect(tryAgain(page)).toBeFocused()
    fs.writeFileSync(file, MENDED)
    await page.keyboard.down("Enter")
    await page.keyboard.down("Enter")
    await expect(runbookHeading(page, "Mended")).toBeVisible()
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await page.keyboard.up("Enter")
  })

  test("leaves the runbook on screen as it was, and the focus where it was once closed with Esc", async ({
    launch,
    launchAgain,
  }, testInfo) => {
    const shownFile = write(testInfo, "stays/runbook.mdx", MENDED)
    const broken = write(testInfo, "other/runbook.mdx", BROKEN)
    const { page } = await launch({ args: [shownFile], env: INSECURE_SESSION_KEY })
    await expect(runbookHeading(page, "Mended")).toBeVisible()
    const menu = page.getByRole("button", { name: "Menu" })
    await menu.focus()

    await launchAgain([broken])
    await expect(dialog(page, "Can't open other")).toBeVisible()
    await page.keyboard.press("Escape")

    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(menu).toBeFocused()
    await expect(runbookHeading(page, "Mended")).toBeVisible()
  })

  test("comes up over the one of a session chosen on the start screen, each with its own Try again", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch({ env: INSECURE_SESSION_KEY })
    await saveSessions(page, testInfo, 1)
    await page.reload()
    const saved = write(testInfo, "saved-0/runbook.mdx", BROKEN)
    await page.getByRole("region", { name: "Recent sessions" }).getByRole("button").click()
    const session = dialog(page, "Can't open saved-0")
    await expect(session).toBeVisible()

    await drop(page, [write(testInfo, "dropped/runbook.mdx", BROKEN)])
    const dropped = dialog(page, "Can't open dropped")
    await expect(dropped.getByRole("button", { name: "Try again" })).toBeFocused()
    await dropped.getByRole("button", { name: "Close" }).click()

    await expect(dropped).toHaveCount(0)
    await expect(session.getByRole("button", { name: "Try again" })).toBeFocused()
    fs.writeFileSync(saved, MENDED)
    await tryAgain(page).click()
    await expect(runbookHeading(page, "Mended")).toBeVisible()
    await expect(page.getByRole("dialog")).toHaveCount(0)
  })

  test("takes the focus nowhere once closed when nothing in the runbook had it", async ({
    launch,
  }, testInfo) => {
    const steps = `# Steps\n\n<Command id="a" command="true" />\n`
    const { app, page } = await launch({ args: [write(testInfo, "steps/runbook.mdx", steps)] })
    await expect(runbookHeading(page, "Steps")).toBeVisible()
    await runbookHeading(page, "Steps").click()
    await expect(page.locator("body")).toBeFocused()

    await openFileEvent(app, write(testInfo, "other/runbook.mdx", BROKEN))
    await expect(tryAgain(page)).toBeFocused()
    await page.keyboard.press("Escape")

    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(page.locator("body")).toBeFocused()
  })

  test("downloads a URL's runbook again on Try again, asks for no file to be saved, and keeps the URL's password out", async ({
    launch,
  }, testInfo) => {
    const { env } = githubOnDisk(testInfo, { "walk/broken.mdx": BROKEN })
    const url = "https://github.com/acme/runbooks/blob/main/walk/broken.mdx"
    const password = ["e2e", "pass", "word"].join("-")
    const { page, output } = await launch({
      env: { ...env, ...INSECURE_SESSION_KEY },
      args: [url.replace("//", `//someone:${password}@`)],
    })
    const shown = dialog(page, "Can't open broken.mdx")
    await expect(shown).toContainText(
      "The runbook at this URL has 1 error. Once it is fixed there, try again.",
    )
    await expect(shown).not.toContainText("save the file")
    await expect(shown).toContainText(url)
    expect(await page.content()).not.toContain(password)
    expect(output()).not.toContain(password)

    const repo = path.join(testInfo.outputPath("github"), "remotes", "acme", "runbooks.git")
    fs.writeFileSync(path.join(repo, "walk", "broken.mdx"), MENDED)
    execFileSync(
      "git",
      [
        ..."-c user.email=e2e@example.com -c user.name=E2E -c commit.gpgsign=false".split(" "),
        ..."commit -a -m Mended".split(" "),
      ],
      {
        cwd: repo,
        stdio: "pipe",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    )
    await tryAgain(page).click()

    await expect(runbookHeading(page, "Mended")).toBeVisible()
    await expect(page.getByRole("dialog")).toHaveCount(0)
  })
})
