import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import { expect, type Launched, runbookHeading, test, trust } from "./fixtures.ts"
import { resizeMainWindow } from "./main-process.ts"

const filler = Array.from({ length: 30 }, (_, line) => `Line ${line + 1}.\n\n`).join("")

const RUNBOOK = `# Rotate a key

<Inputs id="target" title="Target">

\`\`\`yaml
variables:
  - name: Environment
    type: string
    default: staging
\`\`\`

</Inputs>

${filler}
<Command id="create-key" title="Create a new signing key" command="true" />

${filler}
<Command id="publish-key" title="Publish the new key" dependsOn="create-keys" command="true" />

${filler}
<Check id="test-delivery" title="Send a test webhook" path="checks/missing.sh" />

${filler}
<Command id="publish-key" title="Schedule the old key to expire" command="true" />

${filler}
<Finish id="finish">

Add the new key to the log.

</Finish>
`

async function opened(
  launch: (options: { args: ReadonlyArray<string> }) => Promise<Launched>,
  testInfo: TestInfo,
  width: number,
  height: number,
) {
  const folder = testInfo.outputPath("broken-steps")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), RUNBOOK)
  const { app, page } = await launch({ args: [folder] })
  await expect(runbookHeading(page, "Rotate a key")).toBeVisible()
  await resizeMainWindow(app, width, height)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
  return page
}

const cantRun = (page: Page) =>
  page.getByRole("banner").getByRole("button", { name: "4 can't run. Go to the first one." })

const heard = (page: Page) =>
  page.getByRole("banner").getByRole("status").filter({ hasText: "step" })

const frame = (page: Page, title: string) => page.locator("section.block", { hasText: title })

test.describe("the steps that can't run", () => {
  test("are counted beside the steps done, and the button goes to the first", async ({
    launch,
  }, testInfo) => {
    const page = await opened(launch, testInfo, 1280, 900)
    const banner = page.getByRole("banner")
    await expect(banner.getByTestId("runbook-progress-count").locator(".sr-only")).toHaveText(
      "0 of 6 steps done",
    )
    await expect(cantRun(page)).toHaveText("4 can't run")
    await expect(banner.getByRole("progressbar", { name: "Runbook progress" })).toHaveAttribute(
      "aria-valuenow",
      "0",
    )
    const first = frame(page, "Publish the new key")
    await expect(first).not.toBeInViewport()

    await cantRun(page).click()
    await expect.poll(() => first.evaluate((each) => each.getAnimations().length)).toBe(1)
    await expect(first).toBeInViewport()
    await expect(heard(page)).toHaveText("At step 3 of 6: Publish the new key")
    await expect(first).toBeFocused()
    await page.keyboard.press("Tab")
    expect(
      await first.evaluate((each) => {
        const at = document.activeElement
        if (at === null || at === each) return false
        return (
          each.contains(at) ||
          (each.compareDocumentPosition(at) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        )
      }),
    ).toBe(true)
  })

  test("are passed over by Next step, which goes to the first that can run, and the same one again", async ({
    launch,
  }, testInfo) => {
    const page = await opened(launch, testInfo, 1280, 900)
    const next = page.getByRole("banner").getByRole("button", { name: /next step/i })
    await trust(page)
    for (let press = 0; press < 2; press++) {
      await next.click()
      await expect(frame(page, "Target")).toBeFocused()
      await expect(heard(page)).toHaveText("At step 1 of 6: Target")
    }
  })

  test("are still counted, with the button to them, in the smallest window", async ({
    launch,
  }, testInfo) => {
    const page = await opened(launch, testInfo, 1024, 600)
    await expect(page.getByRole("banner").getByTestId("runbook-progress-count")).toBeInViewport({
      ratio: 1,
    })
    await expect(cantRun(page)).toBeInViewport({ ratio: 1 })
    await cantRun(page).click()
    await expect(frame(page, "Publish the new key")).toBeInViewport()
  })
})
