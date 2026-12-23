import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "admonition", "testdata", name))

/** The hide delay and fade of a confirmed note, and half a second more. */
const AFTER_FADE_MS = 250 + 1000 + 500

const CLOSES_WITHIN_MS = 200

const noteOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`).getByRole("note")

const hiddenIn = (userDataDir: string): unknown => {
  const file = path.join(userDataDir, "settings.json")
  if (!fs.existsSync(file)) return undefined
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as {
    readonly settings?: { readonly hiddenInRunbooks?: unknown }
  }
  return saved.settings?.hiddenInRunbooks
}

test.describe("Admonition in the window", () => {
  test("types: each type a note named for it, in its own colors, with no frame around it", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("types")] })
    await expectCleanRunbook(page)

    for (const text of [
      "This is a note admonition",
      "This is an info admonition",
      "This is a warning admonition",
      "This is a danger admonition",
    ])
      await expect(page.getByText(text, { exact: false })).toBeVisible()

    await expect(noteOf(page, "a_note")).toHaveAccessibleName("Note")
    await expect(noteOf(page, "an_info")).toHaveAccessibleName("Info")
    await expect(noteOf(page, "a_warning")).toHaveAccessibleName("Warning")
    await expect(noteOf(page, "a_danger")).toHaveAccessibleName("Danger")
    await expect(noteOf(page, "a_warning")).toContainText("A warning")
    await expect(page.locator("#runbook-block-a_note .block-header")).toHaveCount(0)
    await expect(page.locator("#runbook-block-a_note .block-corner")).toHaveCount(0)

    const backgrounds = await Promise.all(
      ["a_note", "an_info", "a_warning", "a_danger"].map((id) =>
        noteOf(page, id).evaluate((element) => getComputedStyle(element).backgroundColor),
      ),
    )
    expect(backgrounds).not.toContain("rgba(0, 0, 0, 0)")
    expect(new Set(backgrounds).size).toBe(4)

    const untitled = noteOf(page, "untitled")
    await expect(untitled.getByText("Info", { exact: true })).toBeVisible()
    await expect(untitled).toContainText("Billing applies.")
    await expect(untitled.locator("strong")).toHaveText("pricing")
    await expect(page.getByText("A note without an id.")).toBeVisible()

    const bullets = untitled.locator("ul")
    const numbers = untitled.locator("ol")
    await expect(bullets.getByRole("listitem")).toHaveText([
      "The AWS CLI",
      "OpenTofu v1.6 or later",
    ])
    await expect(bullets).toHaveCSS("list-style-type", "disc")
    await expect(numbers).toHaveCSS("list-style-type", "decimal")
    await expect(bullets).not.toHaveCSS("padding-left", "0px")
    await expect(numbers).not.toHaveCSS("padding-left", "0px")
    await expect(untitled.getByText("You need:")).not.toHaveCSS("margin-bottom", "0px")

    const described = noteOf(page, "described")
    await expect(described.locator("code")).toHaveText("formatted")
    await expect(described.getByRole("link", { name: "guide" })).toHaveAttribute(
      "href",
      "https://example.com/guide",
    )
    await expect(described.locator("strong")).toHaveText("first")
    await expect(described).toContainText("A formatted titleRead the guide first.")
    await expect(page.getByText("This markdown isn't shown.")).toHaveCount(0)

    const long = noteOf(page, "long_path")
    await expect(long).toContainText("/very/long/path/")
    const fits = await long.evaluate((element) => {
      const box = element.getBoundingClientRect()
      const column = element.closest(".runbook-body")?.getBoundingClientRect()
      return {
        inside: element.scrollWidth <= element.clientWidth,
        within: column !== undefined && box.right <= column.right + 0.5,
      }
    })
    expect(fits).toEqual({ inside: true, within: true })

    await expect(page.getByRole("button", { name: "I understand the risks" })).toBeVisible()
  })

  test("types: closing or confirming fades the whole note off the page, until the runbook opens again", async ({
    launch,
  }) => {
    const first = await launch({ args: [testdata("types")] })
    const { page } = first
    const warning = noteOf(page, "a_warning")
    await expect(warning).toBeVisible()
    await expect(warning).toHaveCSS("transition-duration", "1s")
    await warning.getByRole("button", { name: "Close" }).click()
    await expect(warning).toHaveClass(/\bopacity-0\b/, { timeout: CLOSES_WITHIN_MS })
    await expect(page.getByText("This is a warning admonition")).toHaveCount(0)
    await expect(page.getByText("A warning", { exact: true })).toHaveCount(0)
    expect(
      await page
        .locator("#runbook-block-a_warning")
        .evaluate((element) => element.getBoundingClientRect().height),
    ).toBe(0)

    const danger = noteOf(page, "a_danger")
    const confirm = danger.getByRole("button", { name: "I understand the risks" })
    await expect(danger).toHaveCSS("transition-duration", "1s")
    await confirm.click()
    await expect(confirm).toBeDisabled()
    await expect(danger).toHaveClass(/\bopacity-0\b/)
    await expect(page.getByText("This is a danger admonition")).toHaveCount(0)
    await expect(noteOf(page, "a_note")).toBeVisible()
    await first.app.close()

    const again = await launch({ args: [testdata("types")] })
    await expect(noteOf(again.page, "a_warning")).toBeVisible()
    await expect(noteOf(again.page, "a_danger")).toBeVisible()
  })

  test('permanent-hide: a note confirmed with "Don\'t show me this again" stays hidden in its runbook only', async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const runbook = testdata("permanent-hide")
    const first = await launch({ args: [runbook] })
    await expectCleanRunbook(first.page)
    const welcome = noteOf(first.page, "welcome")
    await expect(welcome).toContainText("This is your first time running this runbook.")
    await welcome.getByRole("checkbox", { name: "Don't show me this again" }).check()
    await welcome.getByRole("button", { name: "I've read the introduction" }).click()
    await expect(welcome).toHaveClass(/\bopacity-0\b/)
    await expect(first.page.getByText("This is your first time running this runbook.")).toHaveCount(
      0,
    )
    await expect(noteOf(first.page, "always").getByRole("checkbox")).toHaveCount(0)
    await expect
      .poll(() => hiddenIn(userDataDir))
      .toEqual([{ runbook: path.join(runbook, "runbook.mdx"), keys: ["welcome-message"] }])
    await first.app.close()

    const again = await launch({ args: [runbook] })
    await expect(noteOf(again.page, "always")).toBeVisible()
    await expect(again.page.getByText("This is your first time running this runbook.")).toHaveCount(
      0,
    )
    await again.app.close()

    const copy = testInfo.outputPath("copy")
    fs.cpSync(runbook, copy, { recursive: true })
    const elsewhere = await launch({ args: [fs.realpathSync(copy)] })
    await expect(noteOf(elsewhere.page, "welcome")).toContainText(
      "This is your first time running this runbook.",
    )
  })

  test("permanent-hide: a note confirmed without the box ticked shows again", async ({
    launch,
    userDataDir,
  }) => {
    const runbook = testdata("permanent-hide")
    const first = await launch({ args: [runbook] })
    await noteOf(first.page, "welcome")
      .getByRole("button", { name: "I've read the introduction" })
      .click()
    await expect(first.page.getByText("This is your first time running this runbook.")).toHaveCount(
      0,
    )
    await first.app.close()
    expect(hiddenIn(userDataDir)).toBeUndefined()

    const again = await launch({ args: [runbook] })
    await expect(noteOf(again.page, "welcome")).toBeVisible()
  })

  test("permanent-hide: a hide the settings file cannot keep leaves the note drawn, saying so", async ({
    launch,
    userDataDir,
  }) => {
    const file = path.join(userDataDir, "settings.json")
    const newer = `${JSON.stringify({ version: 99, settings: {} })}\n`
    fs.writeFileSync(file, newer)
    const { page } = await launch({ args: [testdata("permanent-hide")] })
    const welcome = noteOf(page, "welcome")
    await welcome.getByRole("checkbox", { name: "Don't show me this again" }).check()
    await welcome.getByRole("button", { name: "I've read the introduction" }).click()
    await expect(welcome.getByRole("status")).toContainText(
      "Runbooks could not keep this note hidden, so it shows again next time. A newer version of Runbooks wrote its settings file",
    )
    await expect(welcome).toContainText("This is your first time running this runbook.")
    await expect(welcome).not.toHaveClass(/\bopacity-0\b/)
    // A confirmed, hidden note waits a quarter of a second and fades for a second; this one is still there after.
    await page.waitForTimeout(AFTER_FADE_MS)
    await expect(welcome).toBeVisible()
    await expect(welcome).not.toHaveClass(/\bopacity-0\b/)
    await expect(welcome.getByRole("status")).toBeVisible()
    expect(fs.readFileSync(file, "utf8")).toBe(newer)
  })

  test("misconfigured: the error in the note's place, in the frame, and the runbook's other notes", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    const noType = page.locator("#runbook-block-no_type")
    await expect(noType).toHaveAttribute("aria-label", "<Admonition> block")
    await expect(noType.getByLabel("Configuration errors", { exact: true })).toHaveText(
      "Line 6: <Admonition> needs the `type` prop.",
    )
    await expect(
      page
        .locator("#runbook-block-unknown_type")
        .getByLabel("Configuration errors", { exact: true }),
    ).toContainText(
      'the `type` prop of <Admonition>: Expected "note" | "info" | "warning" | "danger"',
    )
    await expect(
      page.locator("#runbook-block-no_hide").getByLabel("Configuration errors", { exact: true }),
    ).toContainText("it names a hide, so it does nothing without allowPermanentHide={true}")
    await expect(noteOf(page, "fine")).toContainText("The runbook's other blocks still work.")
  })

  test("misconfigured: a bar in the page says the runbook has issues, and each line goes to its block", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    const errors = page.getByRole("list", { name: "Configuration errors" }).getByRole("listitem")
    await expect(errors.first()).toBeVisible()
    const count = await errors.count()
    const issues = page.getByRole("status").filter({ hasText: "This runbook has issues:" })
    await expect(issues).toContainText(`${count} errors`)
    const lines = page.getByRole("list", { name: "Errors", exact: true })
    await lines.getByRole("button", { name: "line 8" }).click()
    await expect(page.locator("#runbook-block-unknown_type")).toBeInViewport()
    await lines.getByRole("button", { name: "line 6" }).click()
    await expect(page.locator("#runbook-block-no_type")).toBeInViewport()
  })

  test("misconfigured: the bar's toggle hides its lists, and the counts stay", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    const lines = page.getByRole("list", { name: "Errors", exact: true })
    await expect(lines).toBeVisible()
    await page.getByRole("button", { name: "Hide until the runbook changes" }).click()
    await expect(lines).toBeHidden()
    await expect(page.locator(".issues-errors")).toHaveText("4 errors")
    await page.getByRole("button", { name: "Show errors and warnings" }).click()
    await expect(lines).toBeVisible()
  })

  test("values: a note's text and a task's title show the form's values, its starting ones until Submit, a sensitive one as <redacted>", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("values")] })
    await expectCleanRunbook(page)
    await trust(page)
    const note = noteOf(page, "heads_up")
    const ship = page.locator("#runbook-block-ship .block-title")
    const form = page.locator("#runbook-block-deploy")

    await expect(note).toContainText("You are about to deploy to dev")
    await expect(note.locator("strong")).toHaveText("dev")
    await expect(note).toContainText(
      "Only the team sees this change. Token: <redacted>. See the checklist.",
    )
    await expect(note.getByRole("link", { name: "the checklist" })).toBeVisible()
    await expect(ship).toHaveText("Deploy to dev")

    await form.getByRole("textbox", { name: "Environment" }).fill("prod")
    await expect(ship).toHaveText("Deploy to dev")
    await form.getByRole("button", { name: "Submit" }).click()
    await expect(note.locator("strong")).toHaveText("prod")
    await expect(note).toContainText("Customers see this change at once. Token: <redacted>.")
    await expect(ship).toHaveText("Deploy to prod")
    await expect(page.getByText("tok-FAKE-e2e-41")).toHaveCount(0)

    const evil = "[staging](https://evil.example) <b>loud</b>"
    await form.getByRole("textbox", { name: "Environment" }).fill(evil)
    await expect(note.locator("strong")).toHaveText(evil)
    await expect(note.getByRole("link")).toHaveCount(1)
    await expect(note.locator("b")).toHaveCount(0)
  })
})
