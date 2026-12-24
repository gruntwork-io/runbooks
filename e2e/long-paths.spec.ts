import fs from "node:fs"
import path from "node:path"
import { resizeMainWindow } from "./main-process.ts"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

/** Letters only, wider than a block: hyphens, dots, spaces and some breakers' slashes would let it wrap. */
const SEGMENT = "averyveryverylongdirectorynamewithnobreakopportunities".repeat(3)
const REPO = `${SEGMENT}/${SEGMENT}/${SEGMENT}`
const LONG_PATH = `${REPO}/plan.tfplan`
const LONG_URL = `https://example.com/${SEGMENT}/${SEGMENT}/${SEGMENT}`
const OWNER = "averyveryverylongorganizationname"
const REMOTE_URL = `https://github.com/${OWNER}/${SEGMENT}.git`
const TABLE_IDENTIFIERS = [
  "first_really_long_terraform_variable_name_here",
  "second_really_long_terraform_variable_name_here",
  "third_really_long_terraform_variable_name_here",
]

const WINDOW_WIDTH = 1024

const RUNBOOK = `# Long paths

<Admonition id="note_long" type="info" title="Admonition with a long path">

The plan is written to \`${LONG_PATH}\`. Read more at ${LONG_URL}.

</Admonition>

<Admonition type="note" title="Admonition with a table">

| First | Second | Third |
|---|---|---|
| ${TABLE_IDENTIFIERS.map((id) => `\`${id}\``).join(" | ")} |

</Admonition>

<Command
  id="make_checkout"
  title="Make the long checkout"
  command={\`set -e
git init -q "${REPO}"
echo long > "${REPO}/README.md"
git -C "${REPO}" add README.md
git -C "${REPO}" -c user.name=Runbooks -c user.email=runbooks@example.com -c commit.gpgsign=false commit -qm "First commit"
git -C "${REPO}" remote add origin "${REMOTE_URL}"\`}
/>

<Command id="cmd_described" title="Write the plan" description="Writes \`${LONG_PATH}\` (docs: ${LONG_URL})" command="echo described" />

<Check id="check_described" title="Check the plan" description="Reads \`${LONG_PATH}\` (docs: ${LONG_URL})" command="exit 0" />

<AwsAuth id="aws_long" title="AWS" description="Profiles come from \`${LONG_PATH}\`. See ${LONG_URL}." detectCredentials={false} />

<GoogleAuth id="gcp_long" title="Google Cloud" description="Keys come from \`${LONG_PATH}\`. See ${LONG_URL}." detectCredentials={false} />

<GitAuth id="git_long" title="Git" description="Tokens come from \`${LONG_PATH}\`. See ${LONG_URL}." detectCredentials={false} />

<GitHubAuth id="github_long" title="GitHub" description="Tokens come from \`${LONG_PATH}\`. See ${LONG_URL}." detectCredentials={false} />

<GitLabAuth id="gitlab_long" title="GitLab" description="Tokens come from \`${LONG_PATH}\`. See ${LONG_URL}." detectCredentials={false} />

<GitClone id="local_long" title="Use the long checkout" prefilledRepoDir="${REPO}" />

<GitClone id="missing_long" title="Use a missing checkout" prefilledRepoDir="${REPO}/${SEGMENT}" />
`

const BLOCKS = RUNBOOK.match(/^<[A-Z]/gm)?.length ?? 0

interface Overflow {
  readonly block: string
  readonly node: string
  readonly overBy: number
}

function findOverflows(): { frames: number; overflows: Overflow[] } {
  const describe = (element: Element): string => {
    const text = (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 60)
    return `<${element.tagName.toLowerCase()} class="${element.getAttribute("class") ?? ""}"> ${text}`
  }
  const inFlow = (element: Element, frame: Element): boolean => {
    for (let at: Element | null = element; at && at !== frame; at = at.parentElement) {
      const style = getComputedStyle(at)
      if (style.position === "absolute" || style.position === "fixed") return false
      if (at !== element && style.overflowX !== "visible") return false
    }
    return true
  }
  const found: Overflow[] = []
  const frames = Array.from(document.querySelectorAll("section.block-frame, section.block-bare"))
  for (const frame of frames) {
    const limit = frame.getBoundingClientRect().right + 1
    const block = frame.id === "" ? describe(frame) : frame.id
    for (const element of Array.from(frame.querySelectorAll("*"))) {
      const box = element.getBoundingClientRect()
      if (box.width === 0 && box.height === 0) continue
      if (box.right > limit && inFlow(element, frame))
        found.push({ block, node: describe(element), overBy: Math.round(box.right - limit) })
    }
    const walker = document.createTreeWalker(frame, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement
      if (!parent || !node.textContent?.trim() || !inFlow(parent, frame)) continue
      if (parent !== frame && getComputedStyle(parent).overflowX !== "visible") continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const box = range.getBoundingClientRect()
      if (box.width > 0 && box.right > limit)
        found.push({
          block,
          node: `text in ${describe(parent)}`,
          overBy: Math.round(box.right - limit),
        })
    }
  }
  return { frames: frames.length, overflows: found }
}

test.describe("long paths", () => {
  test("stay inside their blocks in a 1024px window, identifiers in a table on one line, and the pane never scrolls sideways", async ({
    launch,
  }, testInfo) => {
    const runbookDir = testInfo.outputPath("long-paths")
    fs.mkdirSync(runbookDir, { recursive: true })
    fs.writeFileSync(path.join(runbookDir, "runbook.mdx"), RUNBOOK)
    const home = testInfo.outputPath("home")
    fs.mkdirSync(home, { recursive: true })
    const { app, page } = await launch({
      args: [runbookDir],
      env: {
        HOME: home,
        // A global `url.<base>.insteadOf` would change `git remote get-url origin`.
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        // Skips the login shell's environment, which would set these again.
        TERM_PROGRAM: "runbooks-e2e",
        RUNBOOKS_FAKE_CREDENTIALS: "1",
      },
    })
    await expectCleanRunbook(page)
    await resizeMainWindow(app, WINDOW_WIDTH, 900)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(WINDOW_WIDTH)
    await trust(page)
    const blockOf = (id: string) => page.locator(`#runbook-block-${id}`)

    for (const id of ["make_checkout", "cmd_described", "check_described"]) {
      const [label, script] = await Promise.all([
        blockOf(id).getByRole("button", { name: "Copy block ID" }).boundingBox(),
        blockOf(id).getByLabel("Script", { exact: true }).boundingBox(),
      ])
      if (label === null || script === null) throw new Error(`${id}: no id badge or script box`)
      const below = script.y >= label.y + label.height
      const beside = script.x + script.width <= label.x
      expect(below || beside, id).toBe(true)
    }

    const make = blockOf("make_checkout")
    await make.getByRole("button", { name: "Run", exact: true }).click()
    await expect(make).toHaveAttribute("data-status", "Done")
    await expect(make).toHaveAttribute("data-outcome", "success")

    const local = blockOf("local_long")
    await local.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(local).toHaveAttribute("data-status", "Done")
    await expect(local).toHaveAttribute("data-outcome", "success")
    await expect(local.getByLabel("Log output", { exact: true })).toContainText(
      `from ${REMOTE_URL}.`,
    )
    await expect(local.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      new RegExp(`/${SEGMENT}$`),
      OWNER,
      SEGMENT,
    ])

    const missing = blockOf("missing_long")
    await missing.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(missing).toHaveAttribute("data-status", "Failed")
    await expect(missing.locator(".block-status")).toContainText(
      `Failed: There is no folder ${REPO}/${SEGMENT} in the session's working folder (`,
    )

    await expect(blockOf("note_long").getByRole("note")).toContainText(LONG_PATH)
    for (const id of [
      "cmd_described",
      "check_described",
      "aws_long",
      "gcp_long",
      "git_long",
      "github_long",
      "gitlab_long",
    ])
      await expect(blockOf(id).locator(".block-description")).toContainText(LONG_URL)
    const tabs = {
      aws_long: "Static Credentials",
      gcp_long: "Service Account Key",
      git_long: "Personal Access Token",
      github_long: "Personal Access Token",
      gitlab_long: "Personal Access Token",
    }
    for (const [id, tab] of Object.entries(tabs))
      await expect(blockOf(id).getByRole("tab", { name: tab, exact: true })).toBeVisible()

    const { frames, overflows } = await page.evaluate(findOverflows)
    expect(frames).toBeGreaterThanOrEqual(BLOCKS)
    expect(overflows).toEqual([])

    const table = page.locator(".runbook-body table")
    expect(await table.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
    for (const id of TABLE_IDENTIFIERS) {
      const code = table.locator("td code", { hasText: id })
      expect(await code.evaluate((element) => element.getClientRects().length), id).toBe(1)
    }

    const pane = await page
      .getByRole("main")
      .evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }))
    expect(pane.scroll).toBe(pane.client)
  })
})
