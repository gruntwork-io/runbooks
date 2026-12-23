import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import {
  clickMenuItem,
  dialogPicks,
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

async function open(app: ElectronApplication, file: string): Promise<void> {
  await dialogPicks(app, file)
  await clickMenuItem(app, ["File", "Open Runbook…"])
}

async function drop(page: Page, files: ReadonlyArray<string>): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  const data = { items: [], files: [...files], dragOperationsMask: 1 }
  for (const type of ["dragEnter", "dragOver", "drop"] as const)
    await cdp.send("Input.dispatchDragEvent", { type, x: 400, y: 300, data })
}

test.describe("a runbook that can't be opened", () => {
  test("shows a dialog with its error, and Try again opens it once it is mended, also the runbook on screen", async ({
    launch,
  }, testInfo) => {
    const file = write(testInfo, "launch-me/runbook.mdx", BROKEN)
    const { app, page } = await launch({ env: INSECURE_SESSION_KEY })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()

    await open(app, file)

    const shown = dialog(page, "Can't open launch-me")
    await expect(shown).toContainText(
      "This runbook has 1 error. Fix it and save the file, then try again.",
    )
    await expect(shown.getByRole("list", { name: "Errors" }).getByRole("listitem")).toContainText(
      /^runbook\.mdx, line \d+/,
    )
    await expect(tryAgain(page)).toBeFocused()
    fs.writeFileSync(file, MENDED)
    await tryAgain(page).click()
    await expect(runbookHeading(page, "Mended")).toBeVisible()
    await expect(page.getByRole("dialog")).toHaveCount(0)

    fs.writeFileSync(file, BROKEN)
    await open(app, file)
    await expect(shown).toBeVisible()
    fs.writeFileSync(file, MENDED)
    await tryAgain(page).click()
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(runbookHeading(page, "Mended")).toBeVisible()
  })

  test("keeps the dialog over View > Reload", async ({ launch }, testInfo) => {
    const file = write(testInfo, "reloaded/runbook.mdx", BROKEN)
    const { app, page } = await launch({ args: [file], env: INSECURE_SESSION_KEY })
    const errors = page.getByRole("list", { name: "Errors" })
    await expect(dialog(page, "Can't open reloaded")).toBeVisible()
    const listed = await errors.textContent()

    await page.evaluate(() => Reflect.set(window, "beforeReload", true))
    await clickMenuItem(app, ["View", "Reload"])

    await expect
      .poll(() => page.evaluate(() => Reflect.has(window, "beforeReload")).catch(() => true))
      .toBe(false)
    await expect(dialog(page, "Can't open reloaded")).toBeVisible()
    await expect(errors).toHaveText(listed ?? "")
    await expect(tryAgain(page)).toBeFocused()
  })

  test("comes up over Open from URL, which keeps what was typed and has the focus again after", async ({
    launch,
    launchAgain,
  }, testInfo) => {
    const file = write(testInfo, "over/runbook.mdx", BROKEN)
    const { app, page } = await launch({ env: INSECURE_SESSION_KEY })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await clickMenuItem(app, ["File", "Open from URL…"])
    const url = page.getByRole("textbox", { name: "Runbook URL" })
    await url.fill("https://github.com/acme/runbooks/tree/main/walk")

    const second = await launchAgain([file])
    expect(second.code, second.output).toBe(0)

    await expect(dialog(page, "Can't open over")).toBeVisible()
    await expect(tryAgain(page)).toBeFocused()
    await expect(dialog(page, "Open from URL")).toHaveCount(1)
    await dialog(page, "Can't open over").getByRole("button", { name: "Close" }).click()

    await expect(dialog(page, "Can't open over")).toHaveCount(0)
    await expect(url).toHaveValue("https://github.com/acme/runbooks/tree/main/walk")
    await expect(url).toBeFocused()
  })

  test("is about the first runbook that failed until it is closed, then says how many more did", async ({
    launch,
    launchAgain,
  }, testInfo) => {
    const first = write(testInfo, "first/runbook.mdx", BROKEN)
    const later = write(testInfo, "later/runbook.mdx", BROKEN)
    const { page } = await launch({ args: [first], env: INSECURE_SESSION_KEY })
    const shown = dialog(page, "Can't open first")
    await expect(shown).toBeVisible()

    const second = await launchAgain([later])
    expect(second.code, second.output).toBe(0)
    await expect(shown).toBeVisible()
    fs.writeFileSync(first, MENDED.replace("Text.", "[x](javascript:alert(1))"))
    await tryAgain(page).click()
    await expect(shown.getByRole("list", { name: "Errors" })).toContainText("javascript:")
    await expect(tryAgain(page)).toBeFocused()

    await shown.getByRole("button", { name: "Close" }).click()

    const others = dialog(page, "1 more runbook couldn't be opened")
    await expect(others).toContainText("Open it again to see why.")
    await others.getByRole("button", { name: "Close" }).click()
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(page.getByRole("button", { name: /^Open Runbook/ })).toBeVisible()
  })

  test("goes once its runbook, mended, is opened from outside the dialog, and says nothing of the launches that failed under it", async ({
    launch,
    launchAgain,
  }, testInfo) => {
    const file = write(testInfo, "mended-outside/runbook.mdx", BROKEN)
    const { page } = await launch({ args: [file], env: INSECURE_SESSION_KEY })
    await expect(dialog(page, "Can't open mended-outside")).toBeVisible()
    const failing = await launchAgain([file])
    expect(failing.code, failing.output).toBe(0)
    await expect(dialog(page, "Can't open mended-outside")).toBeVisible()

    fs.writeFileSync(file, MENDED)
    const mended = await launchAgain([file])
    expect(mended.code, mended.output).toBe(0)

    await expect(runbookHeading(page, "Mended")).toBeVisible()
    await expect(page.getByRole("dialog")).toHaveCount(0)
  })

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

  test("shows for the last session at a start and for one under Open Recent, over the start screen", async ({
    launch,
  }, testInfo) => {
    const file = write(testInfo, "last/runbook.mdx", MENDED)
    const first = await launch({ args: [file] })
    await expect(runbookHeading(first.page, "Mended")).toBeVisible()
    await first.app.close()
    fs.writeFileSync(file, BROKEN)

    const { app, page } = await launch()
    const shown = dialog(page, "Can't open last")
    await expect(shown).toContainText("This runbook has 1 error.")
    await page.keyboard.press("Escape")
    await expect(shown).toHaveCount(0)
    const row = page.getByRole("region", { name: "Recent sessions" }).getByRole("button")
    const name = await row.locator(".welcome-recent-session").textContent()
    await clickMenuItem(app, ["File", "Open Recent", `last (${name})`])

    await expect(shown).toContainText("This runbook has 1 error.")
    fs.writeFileSync(file, MENDED)
    await tryAgain(page).click()
    await expect(runbookHeading(page, "Mended")).toBeVisible()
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

  test("says, of the first of several files dropped, that only it was tried", async ({
    launch,
  }, testInfo) => {
    const files = ["a", "b", "c"].map((name) => write(testInfo, `${name}/runbook.mdx`, BROKEN))
    const { page } = await launch({ env: INSECURE_SESSION_KEY })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await drop(page, files)

    await expect(dialog(page, "Can't open a")).toContainText(
      "You dropped 3 files. Runbooks opens one at a time, so it tried only the first.",
    )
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
