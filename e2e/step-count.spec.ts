import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import {
  chooseInSessionMenu,
  expect,
  type Launched,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"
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

const COUNTED = [
  "# Counted",
  '<Chapter title="Prepare">',
  '<Inputs id="pick" title="Pick">\n\n```yaml\nvariables:\n  - name: Side\n    type: enum\n    options: [left, right]\n    default: left\n```\n\n</Inputs>',
  `<Command id="choose" title="Choose" inputsId="pick" outputs={["SIDE"]} env={{ SIDE: "{{ .inputs.Side }}" }} command='echo "SIDE=$SIDE" >> "$RUNBOOK_OUTPUT"' />`,
  '<ShowWhen output="choose.SIDE" equals="left" whenUnknown="hide">',
  '<Command id="one" title="Left one" command="true" />',
  '<Command id="two" title="Left two" command="true" />',
  "</ShowWhen>",
  "</Chapter>",
  '<Chapter title="Build">',
  '<Command id="fails" title="Fails" command="exit 1" />',
  '<Check id="broken" title="Broken" path="checks/missing.sh" />',
  "</Chapter>",
].join("\n\n")

test("the header, Contents and the Sessions dialog give one count as steps show, fail, hide and start over", async ({
  launch,
}, testInfo) => {
  const folder = testInfo.outputPath("counted")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), COUNTED)
  const { app, page } = await launch({ args: [folder] })
  await expect(runbookHeading(page, "Counted")).toBeVisible()
  await resizeMainWindow(app, 1240, 900)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1240)
  const banner = page.getByRole("banner")
  const step = (id: string) => page.locator(`#runbook-block-${id}`)
  const chapterNamed = (name: string) =>
    page.getByRole("navigation", { name: "Chapters", exact: true }).getByRole("button", { name })

  const counts = async (done: number, total: number, chapters: ReadonlyArray<string>) => {
    await expect(banner.getByTestId("runbook-progress-count").locator(".sr-only")).toHaveText(
      `${done} of ${total} steps done`,
    )
    await page.keyboard.press("ControlOrMeta+b")
    const contents = page.getByRole("navigation", { name: "Contents", exact: true })
    await expect(contents.locator('[data-kind="chapter"]')).toHaveText(
      chapters.map((tally) => new RegExp(`${tally}$`)),
    )
    await page.keyboard.press("Escape")
    await expect(contents).toHaveCount(0)
    await banner.getByRole("button", { name: "Menu", exact: true }).click()
    await page.getByRole("menuitem", { name: "Switch Session…" }).click()
    const dialog = page.getByRole("dialog", { name: "Sessions" })
    await expect(dialog).toContainText(`${done} of ${total} steps done · 1 can't run`)
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  }
  const run = async (id: string, status: string) => {
    await step(id).getByRole("button", { name: "Run", exact: true }).click()
    await expect(step(id)).toHaveAttribute("data-status", status)
  }
  const pick = async (button: string) => {
    await step("pick").getByRole("button", { name: button, exact: true }).click()
  }

  await counts(0, 4, ["0/2", "0/2"])
  await trust(page)
  await pick("Submit")
  await run("choose", "Done")
  await expect(step("one")).toBeVisible()
  await run("one", "Done")
  await counts(3, 6, ["3/4", "0/2"])

  await chapterNamed("Next chapter").click()
  await run("fails", "Failed")
  await counts(3, 6, ["3/4", "0/2"])

  await chapterNamed("Previous chapter").click()
  await step("pick").getByRole("combobox").selectOption("right")
  await pick("Submit")
  await step("choose")
    .getByRole("button", { name: /^(Run|Run again)$/ })
    .click()
  await expect(step("one")).toBeHidden()
  await counts(2, 4, ["2/2", "0/2"])

  await chooseInSessionMenu(page, "Start New Session")
  await expect(page.getByRole("region", { name: "Trust this runbook" })).toBeVisible()
  await counts(0, 4, ["0/2", "0/2"])
})
