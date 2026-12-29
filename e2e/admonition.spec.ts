import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, test } from "./fixtures.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "admonition", "testdata", name))

const noteOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`).getByRole("note")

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
})
