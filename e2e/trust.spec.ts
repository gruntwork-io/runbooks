/**
 * The trust prompt as the window shows it over the engine: what trusting
 * the runbook lets each block do, and trust taking effect through the
 * session's events, each block's frame then offering what it takes.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 * The engine's hash is always the one the window shows, so the changed
 * runbook case is the fake main's (packages/app-renderer/src/trust.test.ts).
 */
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { TestInfo } from "@playwright/test"
import { expect, expectCleanRunbook, type LaunchOptions, type Launched, test } from "./fixtures.ts"
import { runInMain } from "./main-process.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

/** File > Reset Session, the application menu's item: a new session, which no saved trust covers. */
async function resetFromMenu(launched: Launched) {
  await runInMain(
    launched.app,
    ({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById("reset-session")
      if (!item) throw new Error("no Reset Session menu item")
      item.click()
    },
    undefined,
  )
}

/**
 * The runbook's prompt once the person has chosen to trust it until it
 * changes and it has: the runbook opened and closed, a stored trust of
 * `paths` as the files it held (none of which the runbook names now, so
 * each shows as removed, beside the runbook's own file and its script,
 * which the stored trust did not hold), then opened again.
 */
async function reopenedOnStoredTrust(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  userDataDir: string,
  testInfo: TestInfo,
  paths: ReadonlyArray<string>,
) {
  const folder = testInfo.outputPath("runbook")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, "runbook.mdx"),
    '# Deploy\n\n<Command id="deploy" title="Deploy" path="deploy.sh" />\n',
  )
  fs.writeFileSync(path.join(folder, "deploy.sh"), "echo deploy\n")
  const first = await launch({ args: [folder] })
  await expectCleanRunbook(first.page)
  await first.app.close()

  const db = new DatabaseSync(path.join(userDataDir, "v1", "sessions", "db", "sessions.db"))
  try {
    const saved = db.prepare("SELECT runbook FROM sessions").get() as { runbook: string }
    const hash = (digit: string) => `sha256:${digit.repeat(64)}`
    const files = Object.fromEntries(paths.map((file) => [file, hash("1")]))
    db.prepare("INSERT INTO remembered_trust (runbook, hashes, at) VALUES (?, ?, ?)").run(
      saved.runbook,
      JSON.stringify({ runbook: hash("a"), files, combined: hash("c") }),
      Date.now(),
    )
  } finally {
    db.close()
  }
  return (await launch({ args: [folder] })).page
}

test.describe("the trust prompt", () => {
  test("lists a Command's effects, and once trusted the Command is Ready and offers Run, having run nothing", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [runbook("walk")] })
    await expectCleanRunbook(page)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    const block = page.getByRole("region", { name: "<Command> block" })
    await expect(prompt.getByRole("listitem")).toHaveText([
      // The title is quoted (<q>): its quote marks are the page's, not text.
      "<Command> setup Literal title may run commands and scripts on this computer.",
    ])
    await expect(block.getByText("Waiting for you to trust this runbook.")).toBeVisible()

    await prompt.getByRole("button", { name: "I trust this runbook" }).click()
    await expect(prompt).toHaveCount(0)
    await expect(block).toHaveAttribute("data-status", "Idle")
    await expect(block.getByRole("button", { name: "Run" })).toBeVisible()
    await expect(block.getByText("Waiting for you to trust this runbook.")).toHaveCount(0)

    // Trusting runs no block: the script would leave this file in the session's working folder.
    const ran = fs
      .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
      .filter((file) => path.basename(file) === "ran-on-open")
    expect(ran).toEqual([])
  })

  // The engine renders a template's file only once trusted: a runbook whose
  // only block previews one still asks, or its file would never show.
  test("is shown for a runbook whose only block previews a file, and once trusted the file renders, written nowhere", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [runbook("previews")] })
    await expectCleanRunbook(page)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    const block = page.locator(".template-inline")
    await expect(prompt).toContainText(
      "No block in it declares that it does anything to this computer or over the network. Once you do:",
    )
    await expect(prompt.getByRole("listitem")).toHaveText([
      "<TemplateInline> may render the file its template shows.",
    ])
    await expect(block).toHaveText("Trust this runbook to see this file rendered.")

    await prompt.getByRole("button", { name: "I trust this runbook" }).click()
    await expect(prompt).toHaveCount(0)
    await expect(block.getByLabel("File text", { exact: true })).toContainText("SERVICE_NAME=api")
    const written = fs
      .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
      .filter((file) => path.basename(file) === "service.env")
    expect(written).toEqual([])
  })

  test("trusts a runbook until it changes when asked: a new session opens trusted, and once its script changed the next launch asks again, naming it", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("runbook")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      '# Deploy\n\n<Command id="deploy" title="Deploy" path="deploy.sh" />\n',
    )
    fs.writeFileSync(path.join(folder, "deploy.sh"), "echo deploy\n")

    const first = await launch({ args: [folder] })
    await expectCleanRunbook(first.page)
    const prompt = first.page.getByRole("region", { name: "Trust this runbook" })
    const box = prompt.getByRole("checkbox", { name: "Trust this runbook until it changes" })
    await expect(box).not.toBeChecked()
    await box.check()
    await prompt.getByRole("button", { name: "I trust this runbook" }).click()
    await expect(prompt).toHaveCount(0)

    // A new session of the runbook as it is: trusted at once, with no prompt.
    await resetFromMenu(first)
    const block = first.page.getByRole("region", { name: "<Command> block" })
    await expect(block.getByRole("button", { name: "Run" })).toBeVisible()
    await expect(prompt).toHaveCount(0)
    await first.app.close()

    fs.writeFileSync(path.join(folder, "deploy.sh"), "echo deploy to production\n")
    const { page } = await launch({ args: [folder] })
    const asked = page.getByRole("region", { name: "Trust this runbook" })
    await expect(asked).toContainText(
      "You chose to trust this runbook until it changed, and it has:",
    )
    await expect(
      asked.getByRole("list", { name: "What changed since you trusted it" }).getByRole("listitem"),
    ).toHaveText(["deploy.sh changed"])
    await expect(
      asked.getByRole("checkbox", { name: "Trust this runbook until it changes" }),
    ).not.toBeChecked()
  })

  test("forgets a runbook trusted until it changes from the command palette: the open session stays trusted, and the next launch asks", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("runbook")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      '# Deploy\n\n<Command id="deploy" title="Deploy" path="deploy.sh" />\n',
    )
    fs.writeFileSync(path.join(folder, "deploy.sh"), "echo deploy\n")

    const first = await launch({ args: [folder] })
    await expectCleanRunbook(first.page)
    const prompt = first.page.getByRole("region", { name: "Trust this runbook" })
    await prompt.getByRole("checkbox", { name: "Trust this runbook until it changes" }).check()
    await prompt.getByRole("button", { name: "I trust this runbook" }).click()
    await expect(prompt).toHaveCount(0)

    const palette = first.page.getByRole("dialog", { name: "Command Palette" })
    const forget = palette.getByRole("option", {
      name: /Forget trust in this runbook and its saved sessions/,
    })
    await first.page.keyboard.press("ControlOrMeta+k")
    await expect(palette.getByRole("combobox")).toBeFocused()
    await forget.click()
    await expect(palette).toHaveCount(0)
    // The open session stays trusted, its trust no longer remembered: the palette no longer offers to forget it.
    const block = first.page.getByRole("region", { name: "<Command> block" })
    await expect(block.getByRole("button", { name: "Run" })).toBeVisible()
    await first.page.keyboard.press("ControlOrMeta+k")
    await expect(palette.getByRole("combobox")).toBeFocused()
    await first.page.keyboard.type("Forget trust")
    await expect(forget).toHaveCount(0)
    await first.app.close()

    const { page } = await launch({ args: [folder] })
    const asked = page.getByRole("region", { name: "Trust this runbook" })
    await expect(asked.getByRole("button", { name: "I trust this runbook" })).toBeVisible()
    await expect(asked).not.toContainText("You chose to trust this runbook")
  })

  test("keeps its button in view when a stored trust names long paths as changed, listing them in a box that scrolls", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    // A stored trust as long as one may be: 25 files of 1,024 characters, none of which the runbook names now.
    const paths = Array.from(
      { length: 25 },
      (_, n) => `${"x".repeat(1_020)}${String(n).padStart(4, "0")}`,
    )
    const page = await reopenedOnStoredTrust(launch, userDataDir, testInfo, paths)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    const changed = prompt.getByRole("list", { name: "What changed since you trusted it" })
    await expect(changed.getByRole("listitem")).toHaveCount(21)
    await expect(changed.getByRole("listitem").last()).toHaveText("and 7 more files")
    await expect(prompt.getByRole("button", { name: "I trust this runbook" })).toBeInViewport()
    // The list scrolls within its box, wide paths wrapped, not past it.
    const box = await changed.evaluate((list) => ({
      scrolls: list.scrollHeight > list.clientHeight,
      wide: list.scrollWidth > list.clientWidth,
    }))
    expect(box).toEqual({ scrolls: true, wide: false })
    // A list that scrolls is a tab stop, and takes the keyboard to scroll.
    await changed.focus()
    await expect(changed).toBeFocused()
    expect(await changed.evaluate((list) => list.tabIndex)).toBe(0)
  })

  for (const paths of [["a.sh"], ["a.sh", "b.sh", "c.sh"]]) {
    test(`lists ${paths.length} changed path${paths.length === 1 ? "" : "s"} with nothing to scroll`, async ({
      launch,
      userDataDir,
    }, testInfo) => {
      const page = await reopenedOnStoredTrust(launch, userDataDir, testInfo, paths)
      const prompt = page.getByRole("region", { name: "Trust this runbook" })
      const changed = prompt.getByRole("list", { name: "What changed since you trusted it" })
      await expect(changed.getByRole("listitem")).toHaveCount(paths.length + 2)
      // Nothing to scroll to: not a fraction of a pixel, and no scrollbar taking the list's width.
      const box = await changed.evaluate((list: HTMLElement) => {
        list.scrollTop = list.scrollHeight
        return { scrolled: list.scrollTop, scrollbar: list.offsetWidth - list.clientWidth }
      })
      expect(box).toEqual({ scrolled: 0, scrollbar: 0 })
      // And no tab stop: a keyboard has nothing to scroll there.
      expect(await changed.evaluate((list) => list.tabIndex)).toBe(-1)
    })
  }

  test("is not shown in instruction mode, where nothing runs", async ({ launch }) => {
    const { page } = await launch({ args: [runbook("walk")], settings: { instructionMode: true } })
    // The instruction comes with the block's first read, and the session's trust with it.
    await expect(page.getByText("Run this command:")).toBeVisible()
    await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
  })

  test("stays on top of a fixed element the runbook styles to cover the window", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("trust-overlay")] })
    await expectCleanRunbook(page)
    await expect(page.getByText("An overlay that would cover the trust prompt.")).toBeVisible()
    const button = page
      .getByRole("region", { name: "Trust this runbook" })
      .getByRole("button", { name: "I trust this runbook" })
    await expect(button).toBeVisible()
    const hit = await button.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect()
      const under = document.elementFromPoint(x + width / 2, y + height / 2)
      return element === under ? "the button" : (under?.textContent ?? "nothing")
    })
    expect(hit).toBe("the button")
  })
})
