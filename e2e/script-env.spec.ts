/**
 * A block's `env` in the window, end to end: the old app's
 * web/e2e/script-env.spec.ts on this app's window, on the same feature
 * demo (testdata/feature-demos/script-env). print-title's env reads
 * fetch-title's title: print-title waits for fetch-title, then gets the
 * title as data, shell syntax and all, and nothing in it runs. The next
 * block doesn't see it.
 *
 * The chip for the output print-title waits for takes a value typed in
 * its place, as the old one did: print-title then runs with it, without
 * fetch-title, and Reset goes back to the output. The engine keeps the
 * value (`EnterOutputs`), so the frame draws what the engine holds.
 *
 * What differs from the old spec: the frame also says in words which
 * block a value waits for, a link to it, and what a value typed in place
 * of an output stands in for. A value typed in place of an output its
 * block hasn't given goes in a password box and stays hidden, as a form's
 * does, since the output may be a secret, where the old one showed it.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const DEMO = path.join(import.meta.dirname, "..", "testdata", "feature-demos", "script-env")

/** The title fetch-title publishes: a run of it as code would make a file named pwned. */
const TITLE =
  'Fix typo $(touch "$GENERATED_FILES/pwned") `touch "$GENERATED_FILES/pwned"` "; touch "$GENERATED_FILES/pwned"; echo "'

/** Each file named `name` below `folder`, by its path from there. */
const filesNamed = (folder: string, name: string) =>
  fs
    .readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => path.basename(file) === name)

test.describe("A block's env in the window", () => {
  test("runs with an output entered by hand, then goes back to the output", async ({ launch }) => {
    const { page } = await launch({ args: [DEMO] })
    await expectCleanRunbook(page)
    await trust(page)
    const fetch = page.locator("#runbook-block-fetch_title")
    const print = page.locator("#runbook-block-print_title")
    const env = print.getByRole("region", { name: "Environment variables" })
    const check = print.getByRole("button", { name: "Check", exact: true })
    const field = env.getByLabel("Value for fetch_title.title")

    // Before fetch-title runs, the chip names the output the block waits for.
    const waiting = env.getByRole("button", {
      name: "fetch_title.title: Waiting for fetch_title to run.",
    })
    await expect(waiting).toHaveText("fetch_title.title")
    await expect(check).toBeDisabled()

    // Clicking it puts a box in its place; Enter keeps what is typed, and the block runs with it.
    // Until fetch-title gives its title, which may be a secret, the box hides what was typed.
    await waiting.click()
    await expect(field).toBeFocused()
    await expect(field).toHaveAttribute("type", "password")
    await field.fill("Typed by hand")
    await field.press("Enter")
    await expect(field).toHaveAttribute("data-state", "entered")
    await expect(field).toHaveValue("")
    await expect(env.locator("dd")).toHaveText([
      // The box is in the chip's place, so the words follow it.
      "hidden: it may be sensitive; typed in place of the output of fetch_title",
    ])
    await expect(print.locator(".block-blockers")).toHaveCount(0)
    await expect(check).toBeEnabled()
    await check.click()
    await expect(print.locator(".block-status")).toHaveText("Done")
    await expect(print.getByLabel("Log output", { exact: true })).toContainText(
      "Title: Typed by hand",
    )

    // Reset goes back to the output: it waits for fetch-title, then shows its title.
    await env.getByRole("button", { name: "Reset fetch_title.title" }).click()
    await expect(env.locator("dd")).toHaveText(["fetch_title.title waits for fetch_title"])
    await fetch.getByRole("button", { name: "Run", exact: true }).click()
    await expect(fetch.locator(".block-status")).toHaveText("Done")
    const linked = env.getByRole("button", { name: /^fetch_title\.title: Fix typo/ })
    await expect(linked).toBeVisible()
    await expect(env.locator("dd")).toHaveText([TITLE])

    // The box for that long title stays inside the block; Escape drops it and brings the chip back.
    await linked.click()
    await expect(field).toBeFocused()
    const [fieldBox, printBox] = await Promise.all([field.boundingBox(), print.boundingBox()])
    if (fieldBox === null || printBox === null) throw new Error("the box or the block has no box")
    expect(fieldBox.x + fieldBox.width).toBeLessThanOrEqual(printBox.x + printBox.width)
    await field.press("Escape")
    await expect(linked).toBeVisible()
    await expect(field).toHaveCount(0)
  })

  test("waits for the output it reads, then gets it as data, and only that block does", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [DEMO] })
    await expectCleanRunbook(page)
    await trust(page)
    const fetch = page.locator("#runbook-block-fetch_title")
    const print = page.locator("#runbook-block-print_title")
    const gone = page.locator("#runbook-block-title_is_gone")
    const check = print.getByRole("button", { name: "Check", exact: true })

    // Before fetch-title runs, print-title says it waits for it, and can't run. Its env names
    // the output it waits for, and links to fetch-title.
    await expect(print.locator(".block-blockers").getByRole("listitem")).toHaveText([
      "fetch_title to run successfully",
    ])
    await expect(check).toBeDisabled()
    const env = print.getByRole("region", { name: "Environment variables" })
    await expect(env.locator("dd")).toHaveText(["fetch_title.title waits for fetch_title"])
    await expect(env.getByRole("link", { name: "fetch_title" })).toHaveAttribute(
      "href",
      "#runbook-block-fetch_title",
    )

    await fetch.getByRole("button", { name: "Run", exact: true }).click()
    await expect(fetch.locator(".block-status")).toHaveText("Done")
    await expect(print.locator(".block-blockers")).toHaveCount(0)
    // Its env shows the title as data before the run.
    await expect(env.locator("dd")).toHaveText([TITLE])

    // print-title prints the title as it got it, and gives it back as its output.
    await check.click()
    await expect(print.locator(".block-status")).toHaveText("Done")
    await expect(print.getByLabel("Log output", { exact: true })).toContainText(`Title: ${TITLE}`)
    const outputs = print.getByLabel("Outputs", { exact: true })
    await expect(outputs.locator("dt")).toHaveText(["title"])
    await expect(outputs.locator("dd")).toHaveText([TITLE])

    // The long title wraps inside the block, not past it.
    const [outputsBox, printBox] = await Promise.all([outputs.boundingBox(), print.boundingBox()])
    if (outputsBox === null || printBox === null)
      throw new Error("the outputs or the block has no box")
    expect(outputsBox.x + outputsBox.width).toBeLessThanOrEqual(printBox.x + printBox.width)

    // The next block doesn't see TITLE, and nothing in the title ran.
    await gone.getByRole("button", { name: "Check", exact: true }).click()
    await expect(gone.locator(".block-status")).toHaveText("Done")
    expect(filesNamed(userDataDir, "pwned")).toEqual([])
  })
})
