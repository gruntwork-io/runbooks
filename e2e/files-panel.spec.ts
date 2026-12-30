import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { resizeMainWindow, runInMain } from "./main-process.ts"
import {
  INSECURE_SESSION_KEY,
  dragBy,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  savedSetting,
  test,
  trust,
  WIDE_WINDOW,
  panelText,
  writtenNamed,
  zoomTo200,
  contentsPanel,
  sizeWindow,
} from "./fixtures.ts"

const TEMPLATE_FILES: Record<string, string> = {
  "boilerplate.yml": `variables:
  - name: Name
    type: string
    description: Service name
    default: alpha
`,
  "README.md": `# {{ .Name }}

This line stays the same.
`,
  "config/app.yaml": `name: {{ .Name }}
port: 8080
`,
  "config/static.txt": `unchanged
`,
}

const GENERATED_DEFAULT: Record<string, string> = {
  "README.md": "# alpha\n\nThis line stays the same.\n",
  "config/app.yaml": "name: alpha\nport: 8080\n",
  "config/static.txt": "unchanged\n",
}

const MAIN_TF = `terraform {
  required_version = ">= 1.6"
}

provider "aws" {
  region = "us-east-1"
}
`

const CAPTURE_SCRIPT = `#!/bin/bash
set -euo pipefail
mkdir -p "$GENERATED_FILES/logs"
echo captured > "$GENERATED_FILES/logs/run.log"
`

const linesOf = (line: string, size: number) =>
  `${line}\n`.repeat(Math.ceil(size / (line.length + 1))).slice(0, size)

const SLOW_FILE_CHARS = 8192

const DIVIDER_STRIPE_PX = 6

/** Prism takes seconds to colour these: its time on them grows with about the cube of their length. */
const SLOW_FILES: Record<string, string> = {
  "slow.md": linesOf("~*~", SLOW_FILE_CHARS),
  "slow.sh": linesOf("'`", SLOW_FILE_CHARS),
}

const slowScript = (slowDir: string) => `#!/bin/bash
set -euo pipefail
cp "${slowDir}"/* "$GENERATED_FILES/"
`

const checkoutScript = (bareDir: string) => `#!/bin/bash
set -euo pipefail
git clone -q "${bareDir}" checkout
`

const EDIT_REPO_SCRIPT = `#!/bin/bash
set -euo pipefail
cat > "$REPO_FILES/main.tf" <<'EOF'
${MAIN_TF.replace("us-east-1", "eu-west-1")}EOF
echo "new file" > "$REPO_FILES/added.txt"
rm "$REPO_FILES/old.txt"
`

function runbookMdx(): string {
  return `# Files panel

<Template id="app" path="templates/app" />

<Inputs id="note">
\`\`\`yaml
variables:
  - name: Note
    type: string
    description: Text for the inline file
\`\`\`
</Inputs>

<TemplateInline id="inline" inputsId="note" outputPath="notes/inline.txt" generateFile={true}>
\`\`\`txt
{{ .inputs.Note }}
\`\`\`
</TemplateInline>

<Command id="capture" title="Capture a file" path="capture.sh" successMessage="Captured" />

<Command id="slow" title="Write files slow to color" path="slow.sh" successMessage="Wrote them" />

<Command id="checkout" title="Check out the repository" path="checkout.sh" successMessage="Checked out" />

<GitClone id="repo" title="Use the checkout" source="local" prefilledRepoDir="checkout" />

<Command id="edit-repo" title="Edit the checkout" repository="repo" path="edit-repo.sh" successMessage="Edited" />
`
}

let tmpDir: string
let runbookDir: string
let env: Record<string, string>

function git(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, env, stdio: "pipe" })
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), content)
  }
}

function filesOnDisk(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort()
}

test.beforeEach(() => {
  // realpath: macOS tmpdir is a /var symlink, and git reports /private/var.
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-files-panel-e2e-")))
  const home = path.join(tmpDir, "home")
  runbookDir = path.join(tmpDir, "runbook")
  const bareDir = path.join(tmpDir, "infra.git")
  for (const dir of [home, runbookDir]) fs.mkdirSync(dir)

  env = {
    ...(process.env as Record<string, string>),
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Runbooks E2E",
    GIT_AUTHOR_EMAIL: "e2e@example.com",
    GIT_COMMITTER_NAME: "Runbooks E2E",
    GIT_COMMITTER_EMAIL: "e2e@example.com",
    ELECTRON_NO_UPDATER: "1",
    // Skip populateShellEnv so the sandboxed HOME and git env survive.
    TERM_PROGRAM: "runbooks-e2e",
  }

  const seedDir = path.join(tmpDir, "seed")
  fs.mkdirSync(seedDir)
  git(["init", "-q", "-b", "main"], seedDir)
  writeFiles(seedDir, {
    "README.md": "# Infra\n",
    "main.tf": MAIN_TF,
    "old.txt": "remove me\n",
    "modules/vpc/vpc.tf": "# vpc\n",
  })
  git(["add", "."], seedDir)
  git(["commit", "-q", "-m", "init"], seedDir)
  git(["clone", "-q", "--bare", seedDir, bareDir], tmpDir)

  writeFiles(runbookDir, {
    "runbook.mdx": runbookMdx(),
    "checkout.sh": checkoutScript(bareDir),
    "capture.sh": CAPTURE_SCRIPT,
    "slow.sh": slowScript(path.join(tmpDir, "slow")),
    "edit-repo.sh": EDIT_REPO_SCRIPT,
  })
  writeFiles(path.join(runbookDir, "templates", "app"), TEMPLATE_FILES)
  writeFiles(path.join(tmpDir, "slow"), SLOW_FILES)
})

test.afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

type Launch = (options?: LaunchOptions) => Promise<Launched>

async function open(
  launch: Launch,
  { resumed = false, settings }: { resumed?: boolean; settings?: LaunchOptions["settings"] } = {},
): Promise<Launched> {
  const launched = await launch({
    args: [runbookDir],
    env: { ...env, ...INSECURE_SESSION_KEY },
    cwd: tmpDir,
    ...(settings !== undefined && { settings }),
  })
  const { app, page } = launched
  await resizeMainWindow(app, WIDE_WINDOW.width, WIDE_WINDOW.height)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(WIDE_WINDOW.width)
  await expect(runbookHeading(page, "Files panel")).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.locator("[data-status]").first()).toBeAttached()
  if (resumed) await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
  else await trust(page)
  return launched
}

const blockId = (written: string): string => written.replaceAll("-", "_")

function block(page: Page, id: string): Locator {
  return page.locator(`#runbook-block-${blockId(id)}`)
}

function treeItem(page: Page, name: string): Locator {
  return page.getByRole("treeitem", { name, exact: true })
}

function generatedFile(page: Page, filePath: string): Locator {
  return page
    .getByTestId("filetree-generated")
    .filter({ visible: true })
    .getByTestId(`code-file-${filePath}`)
}

function fileDiff(page: Page, filePath: string): Locator {
  return page.getByTestId(`diff-file-${filePath}`).filter({ visible: true })
}

/** A function, not a string: the window's CSP refuses the eval a string predicate needs. */
async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() => document.getAnimations().length === 0)
}

async function generate(page: Page): Promise<void> {
  await block(page, "app").getByRole("button", { name: "Generate", exact: true }).click()
}

async function run(page: Page, id: string, successMessage: string): Promise<void> {
  const ran = block(page, id)
  await ran.getByRole("button", { name: "Run" }).click()
  await expect(ran).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
  await expect(ran).toHaveAttribute("data-outcome", "success")
  await expect(ran.locator(".block-status")).toHaveText(successMessage)
  await expect(ran.getByText(successMessage, { exact: true })).toBeVisible()
}

async function useRepo(page: Page, id: string): Promise<void> {
  const repo = block(page, id)
  await repo.getByRole("button", { name: "Use This Repo", exact: true }).click()
  await expect(repo).toHaveAttribute("data-status", "Done", { timeout: 20_000 })
  await expect(repo).toHaveAttribute("data-outcome", "success")
}

async function useCheckout(page: Page): Promise<void> {
  await run(page, "checkout", "Checked out")
  await useRepo(page, "repo")
}

test("a file Prism takes seconds to color leaves the window answering, and shows plain past a card's time", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  const yaml = generatedFile(page, "config/app.yaml").locator(".files-text")
  await expect(yaml.locator(".token.number")).toHaveText(["8080"])
  await page.evaluate(() => {
    const probe = { longest: 0, clicks: [] as number[] }
    Object.assign(globalThis, { probe })
    new PerformanceObserver((list) => {
      for (const task of list.getEntries()) probe.longest = Math.max(probe.longest, task.duration)
    }).observe({ type: "longtask" })
    document.addEventListener(
      "click",
      (event) => probe.clicks.push(performance.now() - event.timeStamp),
      true,
    )
  })
  const probed = () =>
    page.evaluate(
      () => (globalThis as unknown as { probe: { longest: number; clicks: number[] } }).probe,
    )

  await run(page, "slow", "Wrote them")
  const md = generatedFile(page, "slow.md").locator(".files-text")
  await expect(md).toBeVisible()
  expect((await probed()).longest).toBeLessThan(100)
  await expect(md).toHaveAttribute("data-colour", "colouring")
  await treeItem(page, "README.md").click()
  await expect(treeItem(page, "README.md")).toHaveAttribute("aria-selected", "true")
  for (const file of Object.keys(SLOW_FILES)) {
    const shown = generatedFile(page, file).locator(".files-text")
    await expect(shown).toHaveAttribute("data-colour", "plain", { timeout: 10_000 })
    await expect(shown.locator(".token")).toHaveCount(0)
  }
  const { longest, clicks } = await probed()
  expect(longest).toBeLessThan(100)
  expect(clicks).toHaveLength(2)
  expect(Math.max(...clicks)).toBeLessThan(100)
  await expect(yaml.locator(".token.number")).toHaveText(["8080"])
})

const UNREVIEWED_COUNT = /^\d+ not reviewed$/

test("scrolling down past a changed generated file reviews it", async ({ launch }) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 not reviewed")).toBeVisible({ timeout: 20_000 })

  // The wheel, once the panel stopped sliding: a scroll the app or the test makes doesn't count, only the user's.
  await settled(page)
  const box = await generatedFile(page, "README.md").boundingBox()
  if (!box) throw new Error("README.md isn't on screen")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 3_000)
  await expect(panelText(page, UNREVIEWED_COUNT)).toHaveCount(0, { timeout: 10_000 })
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription("")
})

function divider(page: Page): Locator {
  return page.getByRole("separator", { name: "Resize the runbook" })
}

async function dividerBox(page: Page): Promise<{ x: number; width: number }> {
  const box = await divider(page).boundingBox()
  if (!box) throw new Error("The divider isn't on screen")
  return box
}

async function panelBox(page: Page): Promise<{ x: number; width: number }> {
  const box = await page.getByRole("complementary", { name: "Files" }).boundingBox()
  if (!box) throw new Error("The Files panel isn't on screen")
  return box
}

async function dividerX(page: Page): Promise<number> {
  return (await dividerBox(page)).x
}

const filesButton = (page: Page) => page.locator(".header-files")

async function showFiles(page: Page): Promise<void> {
  await filesButton(page).click()
  await settled(page)
}

test("the divider between the runbook and the panel drags, keeps its place across a relaunch, and resets on double-click", async ({
  launch,
  userDataDir,
}) => {
  let { app, page } = await open(launch)
  await showFiles(page)
  const defaultX = await dividerX(page)
  expect((await panelBox(page)).x - defaultX).toBeCloseTo(DIVIDER_STRIPE_PX, 1)

  await dragBy(page, divider(page), 120)
  await expect.poll(async () => Math.abs((await dividerX(page)) - (defaultX + 120))).toBeLessThan(1)
  await expect.poll(() => savedSetting(userDataDir, "runbookWidth")).toBe(await dividerX(page))

  await app.close()
  ;({ app, page } = await open(launch, { resumed: true }))
  await showFiles(page)
  await expect.poll(async () => Math.abs((await dividerX(page)) - (defaultX + 120))).toBeLessThan(1)

  await dragBy(page, divider(page), WIDE_WINDOW.width)
  const panel = await panelBox(page)
  expect(panel.width).toBeGreaterThanOrEqual(400)
  expect(panel.x - (await dividerX(page))).toBeCloseTo(DIVIDER_STRIPE_PX, 1)

  await divider(page).dblclick()
  await expect.poll(async () => Math.abs((await dividerX(page)) - defaultX)).toBeLessThan(1)
  await expect.poll(() => savedSetting(userDataDir, "runbookWidth")).toBeNull()

  await app.close()
  ;({ app, page } = await open(launch, { resumed: true }))
  await showFiles(page)
  await expect.poll(async () => Math.abs((await dividerX(page)) - defaultX)).toBeLessThan(1)
})

async function widthTo(launched: Launched, width: number, height: number): Promise<void> {
  await resizeMainWindow(launched.app, width, height)
  await expect.poll(() => launched.page.evaluate(() => window.innerWidth)).toBe(width)
}

const filesPanel = (page: Page) => page.getByRole("complementary", { name: "Files" })
const hideButton = (page: Page) =>
  filesPanel(page).getByRole("button", { name: "Hide files", exact: true })
const backButton = (page: Page) => page.getByRole("button", { name: "Back to runbook" })

test("in a narrow window, hiding Files brings the runbook back where it was, and leaves a wide window's Files open", async ({
  launch,
}) => {
  const launched = await open(launch)
  const { page } = launched
  await widthTo(launched, 1024, 600)
  await generate(page)
  await expect(block(page, "app")).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
  await expect(block(page, "app")).toHaveAttribute("data-look", "done")
  const runbook = page.locator(".app-main")
  const scrolled = () => runbook.evaluate((pane) => pane.scrollTop)
  await runbook.evaluate((pane) => {
    pane.scrollTop = 300
  })
  const before = await scrolled()
  expect(before).toBeGreaterThan(0)

  await filesButton(page).click()
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(runbook).toBeHidden()
  await expect(hideButton(page)).toHaveCount(0)
  await backButton(page).click()

  await expect(runbook).toBeVisible()
  await expect(filesPanel(page)).toBeHidden()
  await expect(filesButton(page)).toBeFocused()
  expect(await scrolled()).toBe(before)

  await widthTo(launched, WIDE_WINDOW.width, WIDE_WINDOW.height)
  await expect(filesPanel(page)).toBeVisible()
})

test("Files hidden in a wide window still shows from the Files button in a narrow one", async ({
  launch,
}) => {
  const launched = await open(launch)
  const { page } = launched
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  await hideButton(page).click()
  await expect(filesPanel(page)).toBeHidden()

  await widthTo(launched, 1024, 600)
  await filesButton(page).click()

  await expect(filesPanel(page)).toBeVisible()
})

function folderButton(page: Page): Locator {
  return page
    .getByRole("button", { name: "Copy folder path", exact: true })
    .filter({ visible: true })
}

async function shownFolder(page: Page): Promise<string> {
  const title = await folderButton(page).getAttribute("title")
  return title?.replace(/^Copy folder path: /, "") ?? ""
}

async function generatedFolder(page: Page): Promise<string> {
  const folder = await shownFolder(page)
  expect(filesOnDisk(folder)).toEqual(Object.keys(GENERATED_DEFAULT).sort())
  return folder
}

test("in the narrowest panel a file's card shows its name whole, and cuts the folders before it at their start", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  const listed = "parcel-eta-routing-service/staging-environment/deployment.yaml"
  writeFiles(await generatedFolder(page), { [listed]: "kind: Deployment\n" })
  await expect(panelText(page, "4 files generated")).toBeVisible({ timeout: 5_000 })

  await dragBy(page, divider(page), WIDE_WINDOW.width)
  const drawn = generatedFile(page, listed).locator(".files-card-cut")
  await expect(drawn).toHaveAttribute("title", listed)
  await expect
    .poll(() =>
      drawn.evaluate((box) => {
        const text = box.querySelector("bdi")?.firstChild
        if (!text?.textContent) return undefined
        const whole = text.textContent
        const edges = box.getBoundingClientRect()
        const drawnAt = (from: number, to: number) => {
          const range = document.createRange()
          range.setStart(text, from)
          range.setEnd(text, to)
          return range.getBoundingClientRect()
        }
        const name = drawnAt(whole.lastIndexOf("/") + 1, whole.length)
        return {
          cut: box.scrollWidth > box.clientWidth,
          nameWhole: name.left >= edges.left - 1 && name.right <= edges.right + 1,
          startHidden: drawnAt(0, 1).left < edges.left,
        }
      }),
    )
    .toEqual({ cut: true, nameWhole: true, startHidden: true })
})

const NARROW = { width: 1024, height: 600 }
const badgeOf = (page: Page) => page.locator(".header-files-badge")
const headingOf = (page: Page) => filesPanel(page).getByRole("heading", { name: "Files" })
const pendingTab = (page: Page) => filesPanel(page).getByRole("button", { name: /^Pending/ })
const runbookPane = (page: Page) => page.locator(".app-main")
const scrolledTop = (page: Page) => runbookPane(page).evaluate((pane) => pane.scrollTop)

/** What Chromium's accessibility tree, which a screen reader reads, holds for the Files button. */
async function spoken(page: Page): Promise<string> {
  const cdp = await page.context().newCDPSession(page)
  const { root } = await cdp.send("DOM.getDocument")
  const { nodeId } = await cdp.send("DOM.querySelector", {
    nodeId: root.nodeId,
    selector: ".header-files",
  })
  const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
    nodeId,
    fetchRelatives: false,
  })
  await cdp.detach()
  return String(nodes[0]?.name?.value)
}

async function says(page: Page, words: string): Promise<void> {
  await expect(filesButton(page)).toHaveAttribute("aria-label", words, { timeout: 20_000 })
  expect(await spoken(page)).toBe(words)
}

async function generateUntilDone(page: Page): Promise<void> {
  await generate(page)
  await expect(block(page, "app")).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
}

/** Changes a generated file by hand, then the value the template writes into it. */
async function holdOne(page: Page, userDataDir: string): Promise<void> {
  await generateUntilDone(page)
  const [readme] = writtenNamed(userDataDir, "README.md")
  fs.writeFileSync(path.join(userDataDir, readme!), "# mine\n")
  await block(page, "app").getByRole("textbox", { name: "Name" }).fill("beta")
  await expect(badgeOf(page)).toHaveAttribute("data-tone", "held", { timeout: 20_000 })
}

test("in a narrow window, new files put a blue number on the Files button, which covers the runbook and gives it back where it was", async ({
  launch,
}) => {
  const filler = Array.from({ length: 25 }, (_, at) => `Line ${at + 1} of the build.`).join("\n\n")
  fs.writeFileSync(
    path.join(runbookDir, "runbook.mdx"),
    [
      "# Files panel",
      '<Chapter title="Plan">',
      "Read this first.",
      "</Chapter>",
      '<Chapter title="Build">',
      filler,
      '<Template id="app" path="templates/app" />',
      filler,
      "</Chapter>",
      "",
    ].join("\n\n"),
  )
  const launched = await open(launch)
  const { page } = launched
  await sizeWindow(launched.app, page, NARROW.width, NARROW.height)
  await says(page, "Show files")
  await expect(badgeOf(page)).toHaveCount(0)
  const chapters = (await contentsPanel(page)).locator('[data-kind="chapter"]')
  await chapters.filter({ hasText: "Build" }).click()
  const button = block(page, "app").getByRole("button", { name: "Generate", exact: true })
  await button.scrollIntoViewIfNeeded()

  await button.click()
  await expect(badgeOf(page)).toHaveText("3", { timeout: 30_000 })
  await expect(badgeOf(page)).toHaveAttribute("data-tone", "unreviewed")
  await says(page, "Show files. 3 of 3 not reviewed")
  // Under X another worker's window can take the pointer, and the tooltip with it.
  await expect(async () => {
    await filesButton(page).hover()
    await expect(page.getByRole("tooltip")).toHaveText("Show files. 3 of 3 not reviewed", {
      timeout: 2000,
    })
  }).toPass({ timeout: 30_000 })
  await expect(runbookPane(page)).toBeVisible()
  await expect(filesPanel(page)).toBeHidden()
  const before = await scrolledTop(page)
  expect(before).toBeGreaterThan(200)

  await filesButton(page).focus()
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  await expect(headingOf(page)).toBeFocused()
  await expect(runbookPane(page)).toBeHidden()
  await says(page, "Hide files. 3 of 3 not reviewed")
  await page.keyboard.press("Shift+Tab")
  await expect(filesPanel(page).getByRole("button", { name: "Contents" })).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(backButton(page)).toBeFocused()
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")

  await expect(runbookPane(page)).toBeVisible()
  await expect(filesPanel(page)).toBeHidden()
  await expect(filesButton(page)).toBeFocused()
  await expect.poll(() => scrolledTop(page)).toBe(before)

  await filesButton(page).click()
  await filesPanel(page).getByRole("button", { name: "Mark all as reviewed" }).click()
  await expect(badgeOf(page)).toHaveAttribute("data-tone", "reviewed")
  await expect(badgeOf(page)).toHaveText("3")
  await says(page, "Hide files. 3 files")
})

test("a held file puts the Pending tab's amber number on the Files button, which opens Files there", async ({
  launch,
  userDataDir,
}) => {
  const launched = await open(launch, { settings: { editedFiles: "ask" } })
  const { page } = launched
  await widthTo(launched, NARROW.width, NARROW.height)
  await holdOne(page, userDataDir)
  await expect(badgeOf(page)).toHaveText("1")
  await says(page, "Show files. 1 change waits, 1 held")

  await filesButton(page).click()
  await expect(pendingTab(page)).toHaveAttribute("aria-pressed", "true")
  await expect(pendingTab(page).locator(".files-badge")).toHaveText("1")
  await expect(pendingTab(page).locator(".files-badge")).toHaveAttribute("data-tone", "held")
  await backButton(page).click()

  const link = block(page, "app").getByRole("button", { name: "Review in Pending" })
  await link.click()
  await expect(headingOf(page)).toBeFocused()
  await expect(pendingTab(page)).toHaveAttribute("aria-pressed", "true")
  await backButton(page).click()
  await expect(link).toBeFocused()

  await page.keyboard.press("ControlOrMeta+k")
  const palette = page.getByRole("dialog", { name: "Command Palette" })
  await palette.getByRole("combobox").fill("show files")
  await page.keyboard.press("Enter")
  await expect(palette).toHaveCount(0)
  await expect(headingOf(page)).toBeFocused()
  await expect(pendingTab(page)).toHaveAttribute("aria-pressed", "true")
  await backButton(page).click()
  await expect(filesButton(page)).toBeFocused()

  await badgeOf(page).evaluate((badge) => {
    const button = badge.parentElement!
    const seen: string[] = []
    Object.assign(globalThis, { seen })
    new MutationObserver(() => {
      seen.push(button.querySelector<HTMLElement>(".header-files-badge")?.dataset["tone"] ?? "none")
    }).observe(button, { subtree: true, childList: true, characterData: true, attributes: true })
  })
  const name = block(page, "app").getByRole("textbox", { name: "Name" })
  await name.pressSequentially("-quickly", { delay: 80 })
  const [yaml] = writtenNamed(userDataDir, "app.yaml")
  await expect
    .poll(() => fs.readFileSync(path.join(userDataDir, yaml!), "utf8"))
    .toContain("-quickly")
  const seen = await page.evaluate(() => (globalThis as unknown as { seen: string[] }).seen)
  expect(seen.filter((tone) => tone !== "held")).toEqual([])
})

test("a template that writes each letter you type by itself keeps its look, its count of files and your place in the form", async ({
  launch,
  userDataDir,
}) => {
  const { page } = await open(launch)
  await generateUntilDone(page)
  const app = block(page, "app")
  await expect(app).toHaveAttribute("data-look", "done")
  await expect(app.locator(".block-written")).toContainText("Wrote 3 files")
  const name = app.getByRole("textbox", { name: "Name" })
  await name.focus()
  const seen = await app.evaluateHandle((frame) => {
    const field = document.activeElement
    const states: string[] = []
    let began: number | undefined
    const watch = new MutationObserver(() => {
      const { status, look } = frame.dataset
      began = status === "Running" ? (began ?? performance.now()) : undefined
      // On a slow machine a write may take the half second after which it shows.
      if (began !== undefined && performance.now() - began > 400) return watch.disconnect()
      const wrote = /Wrote \d/.test(frame.querySelector(".block-written")?.textContent ?? "")
      const stop = [...frame.querySelectorAll("button")].some((one) => one.textContent === "Stop")
      states.push(
        `${status}: ${look}${wrote ? ", count" : ""}${stop ? ", Stop" : ""}${document.activeElement === field ? ", focus" : ""}`,
      )
    })
    watch.observe(frame, { subtree: true, childList: true, characterData: true, attributes: true })
    return states
  })

  await name.pressSequentially("-in-berlin", { delay: 80 })

  const [yaml] = writtenNamed(userDataDir, "app.yaml")
  await expect
    .poll(() => fs.readFileSync(path.join(userDataDir, yaml!), "utf8"))
    .toContain("-in-berlin")
  await expect(name).toBeFocused()
  await expect(name).toHaveValue(/-in-berlin/)
  const states = await seen.jsonValue()
  expect(states).toContain("Done: done, count, focus")
  // A quick run can be drawn in one go with its end, so "Running" may never be seen.
  const quiet = ["Done: done, count, focus", "Running: done, count, focus"]
  expect(states.filter((state) => !quiet.includes(state))).toEqual([])
})

test("a step's Changed files link covers a narrow window with the repository, and Back to runbook returns to the link", async ({
  launch,
}) => {
  writeFiles(runbookDir, {
    "runbook.mdx": `# Files panel

<Command id="checkout" path="checkout.sh" successMessage="Checked out" />

<GitClone id="repo" title="Use the checkout" source="local" prefilledRepoDir="checkout" />

<Template id="app" path="templates/app" target="worktree" repository="repo" />
`,
  })
  const launched = await open(launch)
  const { page } = launched
  await widthTo(launched, NARROW.width, NARROW.height)
  await useCheckout(page)
  await generateUntilDone(page)
  await expect(badgeOf(page)).toHaveCount(0)
  const link = block(page, "app").getByRole("button", { name: "Changed files" })

  await link.click()
  await expect(headingOf(page)).toBeFocused()
  await expect(fileDiff(page, "config/app.yaml")).toBeVisible({ timeout: 20_000 })
  await backButton(page).click()

  await expect(link).toBeFocused()
})

test("in the smallest window, the header of Files is whole at 200% and doesn't scroll sideways at 500%", async ({
  launch,
}) => {
  const launched = await open(launch)
  const { app, page } = launched
  await widthTo(launched, NARROW.width, NARROW.height)
  await generateUntilDone(page)
  await zoomTo200(app, page)
  const sideways = () =>
    page.evaluate(() =>
      [document.documentElement, ...document.querySelectorAll(".app-main, .files-panel")]
        .filter((pane) => pane.clientWidth > 0 && pane.scrollWidth > pane.clientWidth)
        .map((pane) => pane.className),
    )
  const whole = async (part: Locator) => {
    const box = (await part.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(NARROW.width / 2)
    expect(await part.evaluate((shown) => shown.scrollWidth - shown.clientWidth)).toBeLessThan(1)
  }
  expect(await sideways()).toEqual([])
  await whole(badgeOf(page))

  await filesButton(page).click()

  await expect(headingOf(page)).toBeVisible()
  const contents = filesPanel(page).getByRole("button", { name: "Contents", exact: true })
  await expect(contents).toBeVisible()
  expect(await sideways()).toEqual([])
  for (const part of [backButton(page), contents, headingOf(page), badgeOf(page)]) await whole(part)

  await runInMain(
    app,
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(5),
    undefined,
  )
  await expect
    .poll(() => page.evaluate(() => window.innerWidth))
    .toBeLessThanOrEqual(Math.ceil(NARROW.width / 5))

  const panel = filesPanel(page)
  const header = panel.locator(".files-panel-header")
  expect(await header.evaluate((shown) => shown.scrollWidth - shown.clientWidth)).toBe(0)
  const within = (await panel.boundingBox())!
  for (const part of [backButton(page), contents, headingOf(page)]) {
    const box = (await part.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(within.x)
    expect(box.x + box.width).toBeLessThanOrEqual(within.x + within.width)
  }
})
