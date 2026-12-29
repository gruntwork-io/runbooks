import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { expect, pointAt, sizeWindow, test, topAbove, trust } from "./fixtures.ts"

const testdata = (block: string) =>
  path.join(import.meta.dirname, "..", "blocks", block, "testdata", "suggest-from")

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const fieldOf = (page: Page, name: string) => blockOf(page, "config").getByTestId(`field-${name}`)
const boxOf = (page: Page, name: string) => fieldOf(page, name).getByRole("combobox")
const listOf = (page: Page) => page.getByRole("listbox")
const rowsOf = (page: Page) => listOf(page).getByRole("option")

const signedInToGcloud = async (gcp: Locator) => {
  await gcp.getByRole("tab", { name: "gcloud Config" }).click()
  await gcp.getByRole("button", { name: "Continue" }).click()
  await expect(gcp.getByText("Signed in.")).toBeVisible()
}

const shadedRows = (page: Page) =>
  rowsOf(page).evaluateAll((rows) =>
    rows
      .filter((row) => getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)")
      .map((row) => row.id),
  )

test.describe("a form's suggestions in the window", () => {
  test("marks the row the wheel brings under a still pointer, and takes it on one click", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("inputs")], env: DEV_MODE })
    await trust(page)
    await signedInToGcloud(blockOf(page, "gcp"))
    const region = boxOf(page, "GoogleRegion")
    await region.click()
    await expect(rowsOf(page)).toHaveCount(4)
    // Low enough that the list has to scroll.
    await listOf(page).evaluate((list) => {
      list.style.maxHeight = "66px"
    })
    const first = rowsOf(page).first()
    await pointAt(first, async () =>
      expect.poll(() => shadedRows(page)).toEqual([await first.getAttribute("id")]),
    )

    await page.mouse.wheel(0, 40)
    const under = listOf(page).locator('[role="option"]:hover')
    await expect(under).not.toHaveAttribute("id", (await first.getAttribute("id")) ?? "none")
    await expect.poll(async () => shadedRows(page)).toEqual([await under.getAttribute("id")])
    const name = await under.locator("span.min-w-0").first().innerText()
    await page.mouse.down()
    await page.mouse.up()
    await expect(region).toHaveValue(name)
    await expect(listOf(page)).toHaveCount(0)
  })

  test("opens a list upwards from a field low in the smallest window, and keeps it there when a search leaves one row", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("inputs")], env: DEV_MODE })
    await trust(page)
    await sizeWindow(app, page, 1024, 600)
    await signedInToGcloud(blockOf(page, "gcp"))
    const region = boxOf(page, "GoogleRegion")
    // Room below for two rows and not for all four.
    await region.evaluate((box) => {
      box.scrollIntoView({ block: "end" })
      const main = box.closest("main")
      if (main !== null) main.scrollTop += box.getBoundingClientRect().bottom - 500
    })
    await region.click()
    await expect(rowsOf(page)).toHaveCount(4)
    const panel = page.locator('[data-slot="popover-content"]')
    await topAbove(panel, region)

    await region.pressSequentially("europe")
    await expect(rowsOf(page)).toHaveCount(2)
    await topAbove(panel, region)
  })
})
