/**
 * A block's `env` in the window, end to end: the old app's
 * web/e2e/script-env.spec.ts on the rebuilt window, on the same feature
 * demo (testdata/feature-demos/script-env). print-title's env reads
 * fetch-title's title: print-title waits for fetch-title, then gets the
 * title as data, shell syntax and all, and nothing in it runs. The next
 * block doesn't see it.
 *
 * What differs from the old spec: the rebuilt frame lists a block's
 * environment variables with a chip for the output print-title waits for,
 * but there is nothing to type in its place, and no Reset. The frame says
 * which block it waits for, and offers no Check until that block has run,
 * where the old frame showed Check disabled.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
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
    await expect(check).toHaveCount(0)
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
