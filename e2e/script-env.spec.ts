import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const DEMO = path.join(import.meta.dirname, "..", "testdata", "feature-demos", "script-env")

const TITLE =
  'Fix typo $(touch "$GENERATED_FILES/pwned") `touch "$GENERATED_FILES/pwned"` "; touch "$GENERATED_FILES/pwned"; echo "'

test.describe("A block's env in the window", () => {
  test("runs with an output entered by hand, then goes back to the output", async ({ launch }) => {
    const { page } = await launch({ args: [DEMO] })
    await expectCleanRunbook(page)
    await trust(page)
    const fetch = page.locator("#runbook-block-fetch_title")
    const print = page.locator("#runbook-block-print_title")
    const env = print.getByRole("region", { name: "Environment variables" })
    const check = print.getByRole("button", seenAs("Check"))
    const field = env.getByLabel("Value for fetch_title.title")

    const waiting = env.getByRole("button", {
      name: "fetch_title.title: Waiting for Fetch a pull request title to be done.",
    })
    await expect(waiting).toHaveText("fetch_title.title")
    await expect(check).toBeDisabled()

    await waiting.click()
    await expect(field).toBeFocused()
    await expect(field).toHaveAttribute("type", "password")
    await field.fill("Typed by hand")
    await field.press("Enter")
    await expect(field).toHaveAttribute("data-state", "entered")
    await expect(field).toHaveValue("")
    await expect(env.locator("dd")).toHaveText([
      "hidden: it may be sensitive; typed in place of the output of Fetch a pull request title",
    ])
    await expect(print.locator(".block-blockers")).toHaveCount(0)
    await expect(check).toBeEnabled()
    await check.click()
    await expect(print.locator(".block-status")).toHaveText("Done")
    await expect(print.getByLabel("Log output", { exact: true })).toContainText(
      "Title: Typed by hand",
    )

    await env.getByRole("button", { name: "Reset fetch_title.title" }).click()
    await expect(env.locator("dd")).toHaveText([
      "fetch_title.title waits for Fetch a pull request title",
    ])
    await fetch.getByRole("button", seenAs("Run")).click()
    await expect(fetch.locator(".block-status")).toHaveText("Done")
    const linked = env.getByRole("button", { name: /^fetch_title\.title: Fix typo/ })
    await expect(linked).toBeVisible()
    await expect(env.locator("dd")).toHaveText([TITLE])

    await linked.click()
    await expect(field).toBeFocused()
    const [fieldBox, printBox] = await Promise.all([field.boundingBox(), print.boundingBox()])
    if (fieldBox === null || printBox === null) throw new Error("the box or the block has no box")
    expect(fieldBox.x + fieldBox.width).toBeLessThanOrEqual(printBox.x + printBox.width)
    await field.press("Escape")
    await expect(linked).toBeVisible()
    await expect(field).toHaveCount(0)
  })
})
