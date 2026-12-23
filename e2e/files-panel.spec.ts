import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { readFromMain, resizeMainWindow, runInMain } from "./main-process.ts"
import {
  INSECURE_SESSION_KEY,
  dragBy,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
  WIDE_WINDOW,
  panelText,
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

function runbookMdx({ keptOut = false } = {}): string {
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

${
  keptOut
    ? `<GitClone id="kept" title="Use the checkout, kept out of the panel" source="local" prefilledRepoDir="checkout" showFileTree={false} />

`
    : ""
}<GitClone id="repo" title="Use the checkout" source="local" prefilledRepoDir="checkout" />

<Command id="edit-repo" title="Edit the checkout" repository="repo" path="edit-repo.sh" successMessage="Edited" />
${
  keptOut
    ? `
<Command id="edit-kept" title="Edit the kept-out checkout" repository="kept" path="edit-repo.sh" successMessage="Edited" />
`
    : ""
}`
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

async function open(launch: Launch, { resumed = false } = {}): Promise<Launched> {
  const launched = await launch({
    args: [runbookDir],
    env: { ...env, ...INSECURE_SESSION_KEY },
    cwd: tmpDir,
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

test("generated files appear in the tree as blocks write them, and match the folder on disk", async ({
  launch,
}) => {
  const { app, page } = await open(launch)
  await expect(page.getByRole("treeitem")).toHaveCount(0)

  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(treeItem(page, "README.md")).toBeVisible()
  await expect(treeItem(page, "config")).toBeVisible()
  await expect(treeItem(page, "app.yaml")).toHaveCount(0)

  await treeItem(page, "config").click()
  await expect(treeItem(page, "app.yaml")).toBeVisible()
  await expect(treeItem(page, "static.txt")).toBeVisible()
  await treeItem(page, "config").click()
  await expect(treeItem(page, "app.yaml")).toHaveCount(0)

  await expect(panelText(page, "Generated files folder")).toBeVisible()
  const readme = generatedFile(page, "README.md")
  const fold = readme.getByRole("button", { name: "README.md", exact: true })
  await expect(fold).toHaveAttribute("aria-expanded", "true")
  await fold.click()
  await expect(fold).toHaveAttribute("aria-expanded", "false")
  await expect(readme.locator("pre")).toHaveCount(0)
  await fold.click()
  await expect(readme.locator("pre")).toBeVisible()

  const yaml = generatedFile(page, "config/app.yaml").locator(".files-text")
  await expect(yaml.locator(".token.number")).toHaveText(["8080"])
  const [text, number] = await yaml.evaluate((shown) => [
    getComputedStyle(shown).color,
    getComputedStyle(shown.querySelector(".token.number") ?? shown).color,
  ])
  expect(number).not.toBe(text)
  await expect(generatedFile(page, "config/static.txt").locator(".files-text .token")).toHaveCount(
    0,
  )

  const note = block(page, "note")
  await note.getByRole("textbox", { name: "Note" }).fill("hello from inline")
  await note.getByRole("button", { name: "Submit" }).click()
  await expect(panelText(page, "3 files generated")).toBeVisible()
  await block(page, "inline").getByRole("button", { name: "Generate", exact: true }).click()
  await expect(panelText(page, "4 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(treeItem(page, "notes")).toBeVisible()

  await run(page, "capture", "Captured")
  await expect(panelText(page, "5 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(treeItem(page, "logs")).toBeVisible()

  const outputDir = await shownFolder(page)
  await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
  await folderButton(page).click()
  const readClipboard = () => readFromMain(app, ({ clipboard }) => clipboard.readText(), undefined)
  await expect.poll(readClipboard).toContain(outputDir)
  const expected: Record<string, string> = {
    ...GENERATED_DEFAULT,
    "notes/inline.txt": "hello from inline",
    "logs/run.log": "captured\n",
  }
  expect(filesOnDisk(outputDir)).toEqual(Object.keys(expected).sort())
  for (const [filePath, content] of Object.entries(expected)) {
    expect(fs.readFileSync(path.join(outputDir, filePath), "utf8").trim()).toBe(content.trim())
    const shown = generatedFile(page, filePath)
    for (const line of content.split("\n").filter(Boolean)) {
      await expect(shown).toContainText(line)
    }
  }
})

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

test("a changed repository file opens to its diff against the committed version", async ({
  launch,
}) => {
  const { app, page } = await open(launch)
  await useCheckout(page)
  await run(page, "edit-repo", "Edited")

  await page.getByRole("button", { name: /^Changed files/ }).click()
  await treeItem(page, "main.tf").click()
  const diff = fileDiff(page, "main.tf")
  await expect(diff).toBeVisible({ timeout: 20_000 })

  const copy = diff.getByRole("button", { name: "Copy path in the repository" })
  await expect(copy).toHaveAttribute("title", "Copy path in the repository: main.tf")
  await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
  await copy.click()
  await expect
    .poll(() => readFromMain(app, ({ clipboard }) => clipboard.readText(), undefined))
    .toBe("main.tf")
  await expect(diff.getByRole("row").filter({ hasText: "us-east-1" })).toHaveText(
    /-\s*region = "us-east-1"$/,
  )
  await expect(diff.getByRole("row").filter({ hasText: "eu-west-1" })).toHaveText(
    /\+\s*region = "eu-west-1"$/,
  )

  const header = diff.getByRole("button", { name: /^main\.tf/ })
  await header.click()
  await expect(diff.getByRole("row")).toHaveCount(0)
  await header.click()
  await expect(diff.getByRole("row").filter({ hasText: "eu-west-1" })).toBeVisible()
})

test("the changed files view lists each added, modified and deleted file, and nothing else", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await useCheckout(page)
  await expect(page.getByRole("button", { name: "Changed files", exact: true })).toBeVisible()

  await run(page, "edit-repo", "Edited")
  const changedTab = page.getByRole("button", { name: "Changed files 3" })
  await expect(changedTab).toBeVisible({ timeout: 20_000 })
  await changedTab.click()

  await expect(page.getByRole("treeitem")).toHaveText(["added.txt", "main.tf", "old.txt"])
  await expect(panelText(page, "3 changed files")).toBeVisible()
  await expect(panelText(page, "+2")).toBeVisible()
  await expect(panelText(page, "-2")).toBeVisible()

  await expect(fileDiff(page, "added.txt").getByRole("row")).toHaveText([/\+\s*new file$/])
  await expect(fileDiff(page, "old.txt").getByRole("row")).toHaveText([/-\s*remove me$/])
})

test("a registered repository shows in the panel, and the panel switches between it and the generated files", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole("button", { name: "Repository", exact: true })).toHaveCount(0)

  await useCheckout(page)
  const repository = page.getByRole("button", { name: "Repository", exact: true })
  const generated = page.getByRole("button", { name: "Generated files 3" })
  await expect(repository).toBeVisible({ timeout: 20_000 })
  await expect(generated).toBeVisible()
  await expect(page.getByRole("button", { name: "All files", exact: true })).toBeVisible()
  await expect(treeItem(page, "main.tf")).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole("treeitem")).toHaveText([
    "modules",
    "main.tf",
    "old.txt",
    "README.md",
  ])

  await treeItem(page, "main.tf").click()
  await expect(page.getByTestId("code-file-main.tf").filter({ visible: true })).toContainText(
    'region = "us-east-1"',
  )
  await treeItem(page, "modules").click()
  await expect(treeItem(page, "vpc")).toBeVisible({ timeout: 20_000 })

  await generated.click()
  await expect(panelText(page, "3 files generated")).toBeVisible()
  await expect(treeItem(page, "config")).toBeVisible()
  await expect(treeItem(page, "main.tf")).toHaveCount(0)

  await repository.click()
  await expect(treeItem(page, "main.tf")).toBeVisible()
  await expect(treeItem(page, "config")).toHaveCount(0)
})

test("a repository whose GitClone sets showFileTree={false} stays out of the panel's list, and a block that names it still starts in it", async ({
  launch,
}) => {
  fs.writeFileSync(path.join(runbookDir, "runbook.mdx"), runbookMdx({ keptOut: true }))
  const { page } = await open(launch)
  await run(page, "checkout", "Checked out")
  // The kept-out one is registered first, so the list the panel reads once `repo` is registered holds it if it ever would.
  await useRepo(page, "kept")
  await useRepo(page, "repo")
  await expect(treeItem(page, "main.tf")).toBeVisible({ timeout: 20_000 })
  await expect(page.getByLabel("Repository shown")).toHaveCount(0)

  await run(page, "edit-kept", "Edited")
})

const ADDED = "Added since you last reviewed it"
const MODIFIED = "Modified since you last reviewed it"
const HOLDS_CHANGES = "Holds files changed since you last reviewed them"

function borders(card: Locator): Promise<{ card: string; header: string; green: string }> {
  return card.evaluate((shown) => {
    const sample = shown.appendChild(document.createElement("i"))
    sample.style.color = "var(--success)"
    const green = getComputedStyle(sample).color
    sample.remove()
    return {
      card: getComputedStyle(shown).borderTopColor,
      header: getComputedStyle(shown.querySelector("header") ?? shown).borderBottomColor,
      green,
    }
  })
}
const CHANGED_COUNT = /^\d+ changed$/

test("generated files changed since the user reviewed them are marked until reviewed", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })

  await expect(panelText(page, "3 changed")).toBeVisible()
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription(ADDED)
  await expect(treeItem(page, "config")).toHaveAccessibleDescription(HOLDS_CHANGES)
  await expect(generatedFile(page, "README.md")).toContainText("Added")
  const added = await borders(generatedFile(page, "README.md"))
  expect(added.card).toBe(added.green)
  expect(added.card).not.toBe(added.header)

  await page.getByRole("button", { name: "Dismiss all" }).filter({ visible: true }).click()
  await expect(panelText(page, "3 changed")).toHaveCount(0)
  const reviewed = await borders(generatedFile(page, "README.md"))
  expect(reviewed.card).toBe(reviewed.header)
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription("")
  await expect(treeItem(page, "config")).toHaveAccessibleDescription("")

  await block(page, "app").getByRole("textbox", { name: "Name" }).fill("beta")
  await expect(panelText(page, "2 changed")).toBeVisible({ timeout: 20_000 })
  await treeItem(page, "config").click()
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription(MODIFIED)
  await expect(treeItem(page, "app.yaml")).toHaveAccessibleDescription(MODIFIED)
  await expect(treeItem(page, "static.txt")).toHaveAccessibleDescription("")
  await expect(treeItem(page, "config")).toHaveAccessibleDescription(HOLDS_CHANGES)
  await expect(generatedFile(page, "README.md")).toContainText("Modified +1 -1")

  await treeItem(page, "README.md").click()
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription(MODIFIED)
  await treeItem(page, "app.yaml").click()
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription("")
  await expect(treeItem(page, "app.yaml")).toHaveAccessibleDescription(MODIFIED)
  await expect(panelText(page, "1 changed")).toBeVisible()

  await generatedFile(page, "config/app.yaml")
    .getByRole("button", { name: "Dismiss config/app.yaml", exact: true })
    .click()
  await expect(treeItem(page, "app.yaml")).toHaveAccessibleDescription("")
  await expect(treeItem(page, "config")).toHaveAccessibleDescription("")
  await expect(panelText(page, CHANGED_COUNT)).toHaveCount(0)
})

test("scrolling down past a changed generated file reviews it", async ({ launch }) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 changed")).toBeVisible({ timeout: 20_000 })

  // The wheel, once the panel stopped sliding: a scroll the app or the test makes doesn't count, only the user's.
  await settled(page)
  const box = await generatedFile(page, "README.md").boundingBox()
  if (!box) throw new Error("README.md isn't on screen")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 3_000)
  await expect(panelText(page, CHANGED_COUNT)).toHaveCount(0, { timeout: 10_000 })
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

async function showFiles(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Show generated files" }).click()
  await settled(page)
}

test("the divider between the runbook and the panel drags, keeps its place across a relaunch, and resets on double-click", async ({
  launch,
}) => {
  let { app, page } = await open(launch)
  const card = await page.locator(".runbook").boundingBox()
  const show = await page.getByRole("button", { name: "Show generated files" }).boundingBox()
  if (!card || !show) throw new Error("The runbook's card or the show button isn't on screen")
  expect(show.x - (card.x + card.width)).toBeGreaterThan(4)
  expect(show.x - (card.x + card.width)).toBeLessThan(24)
  expect(Math.abs(show.y - card.y)).toBeLessThan(2)
  await showFiles(page)
  const defaultX = await dividerX(page)
  expect((await panelBox(page)).x - defaultX).toBeCloseTo(DIVIDER_STRIPE_PX, 1)

  await dragBy(page, divider(page), 120)
  await expect.poll(async () => Math.abs((await dividerX(page)) - (defaultX + 120))).toBeLessThan(1)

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
const codeButton = (page: Page) => page.getByRole("button", { name: "Code", exact: true })
const hideButton = (page: Page) => page.getByRole("button", { name: "Hide files workspace" })

test("in a narrow window, hiding Files brings the runbook back where it was, and leaves a wide window's Files open", async ({
  launch,
}) => {
  const launched = await open(launch)
  const { page } = launched
  await widthTo(launched, 1024, 600)
  await generate(page)
  await expect(block(page, "app")).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
  const runbook = page.locator(".app-main")
  const scrolled = () => runbook.evaluate((pane) => pane.scrollTop)
  await runbook.evaluate((pane) => {
    pane.scrollTop = 300
  })
  const before = await scrolled()
  expect(before).toBeGreaterThan(0)

  await codeButton(page).click()
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(runbook).toBeHidden()
  await hideButton(page).click()

  await expect(runbook).toBeVisible()
  await expect(filesPanel(page)).toBeHidden()
  await expect(codeButton(page)).toBeFocused()
  expect(await scrolled()).toBe(before)

  await widthTo(launched, WIDE_WINDOW.width, WIDE_WINDOW.height)
  await expect(filesPanel(page)).toBeVisible()
})

test("Files hidden in a wide window still shows from Code in a narrow one", async ({ launch }) => {
  const launched = await open(launch)
  const { page } = launched
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  await hideButton(page).click()
  await expect(filesPanel(page)).toBeHidden()

  await widthTo(launched, 1024, 600)
  await codeButton(page).click()

  await expect(filesPanel(page)).toBeVisible()
})

test("Files hidden with the keyboard leaves it on Show generated files, which shows Files again", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })

  await hideButton(page).focus()
  await page.keyboard.press("Enter")
  await expect(page.getByRole("button", { name: "Show generated files" })).toBeFocused()
  await page.keyboard.press("Enter")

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

const ON_DISK = { timeout: 5_000 }
const TWO_READS = 7_000

test("generated files follow changes made to the folder outside the app, and nothing moves while it holds still", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  await page.getByRole("button", { name: "Dismiss all" }).filter({ visible: true }).click()
  await expect(panelText(page, CHANGED_COUNT)).toHaveCount(0)
  const folder = await generatedFolder(page)

  fs.writeFileSync(path.join(folder, "README.md"), "# edited by hand\n")
  await expect(generatedFile(page, "README.md")).toContainText("edited by hand", ON_DISK)
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription(MODIFIED)

  fs.writeFileSync(path.join(folder, "long.txt"), linesOf("a line to scroll past", 4_000))
  await expect(panelText(page, "4 files generated")).toBeVisible(ON_DISK)
  await expect(treeItem(page, "long.txt")).toBeVisible()
  fs.rmSync(path.join(folder, "config", "static.txt"))
  await expect(panelText(page, "3 files generated")).toBeVisible(ON_DISK)

  await treeItem(page, "config").click()
  const panel = page.getByRole("complementary", { name: "Files" })
  await panel.evaluate((shown) => {
    const viewer = shown.querySelector(".files-viewer-scroll")
    if (viewer) viewer.scrollTop = 200
    const file = shown.querySelector('[data-testid="code-file-long.txt"] .files-text')
    if (file) getSelection()?.selectAllChildren(file)
  })
  const still = () =>
    panel.evaluate((shown) => ({
      scrolled: shown.querySelector(".files-viewer-scroll")?.scrollTop,
      selected: getSelection()?.toString().length,
      focused: document.activeElement?.getAttribute("aria-label"),
      open: Array.from(shown.querySelectorAll('[aria-expanded="true"][role="treeitem"]'), (item) =>
        item.getAttribute("aria-label"),
      ),
    }))
  const before = await still()
  expect(before.scrolled).toBeGreaterThan(0)
  expect(before.selected).toBeGreaterThan(1_000)
  expect(before).toMatchObject({ focused: "config", open: ["config"] })
  await page.waitForTimeout(TWO_READS)
  expect(await still()).toEqual(before)

  const locked = path.join(folder, "locked")
  fs.mkdirSync(locked)
  fs.writeFileSync(path.join(locked, "inside.txt"), "inside\n")
  try {
    fs.chmodSync(locked, 0o000)
    await expect(panel.getByRole("alert")).toContainText("could not be listed", ON_DISK)
  } finally {
    fs.chmodSync(locked, 0o755)
  }
  await expect(panelText(page, "4 files generated")).toBeVisible(ON_DISK)

  await page.getByRole("button", { name: "Hide files workspace" }).click()
  fs.writeFileSync(path.join(folder, "unseen.txt"), "unseen\n")
  await expect(page.getByTestId("filetree-generated").locator(".files-count-text")).toHaveText(
    "5 files generated",
    ON_DISK,
  )
  await showFiles(page)
  await expect(panelText(page, "5 files generated")).toBeVisible()

  for (const file of filesOnDisk(folder)) fs.rmSync(path.join(folder, file))
  await expect(
    panelText(page, "Files generated by blocks and cloned repositories will appear here."),
  ).toBeVisible(ON_DISK)
})

test("a generated file changed, or renamed, outside the app leaves what is selected in another, and the files come back once the folder can be read again", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  const folder = await generatedFolder(page)
  fs.writeFileSync(path.join(folder, "long.txt"), linesOf("a line to scroll past", 4_000))
  await expect(panelText(page, "4 files generated")).toBeVisible(ON_DISK)

  await treeItem(page, "config").click()
  const panel = page.getByRole("complementary", { name: "Files" })
  await panel.evaluate((shown) => {
    const file = shown.querySelector('[data-testid="code-file-long.txt"] .files-text')
    if (file) getSelection()?.selectAllChildren(file)
    const viewer = shown.querySelector(".files-viewer-scroll")
    if (viewer) viewer.scrollTop = 600
  })
  const still = () =>
    panel.evaluate((shown) => ({
      top: Math.round(
        shown.querySelector('[data-testid="code-file-long.txt"]')?.getBoundingClientRect().top ?? 0,
      ),
      selected: getSelection()?.toString(),
      focused: document.activeElement?.getAttribute("aria-label"),
    }))
  const before = await still()
  expect(before.selected).toContain("a line to scroll past")
  expect(before.focused).toBe("config")

  fs.writeFileSync(path.join(folder, "README.md"), "# edited by hand\n")
  await expect(generatedFile(page, "README.md")).toContainText("edited by hand", ON_DISK)
  expect(await still()).toEqual(before)
  fs.renameSync(path.join(folder, "README.md"), path.join(folder, "RENAMED.md"))
  await expect(generatedFile(page, "RENAMED.md")).toContainText("edited by hand", ON_DISK)
  await expect(treeItem(page, "README.md")).toHaveCount(0)
  expect(await still()).toMatchObject({ selected: before.selected, focused: "config" })
  await expect(treeItem(page, "config")).toHaveAttribute("aria-expanded", "true")

  try {
    fs.chmodSync(folder, 0o000)
    await expect(panel.getByRole("alert")).toContainText("could not be listed", ON_DISK)
  } finally {
    fs.chmodSync(folder, 0o755)
  }
  await expect(panelText(page, "4 files generated")).toBeVisible(ON_DISK)
  await expect(panel.getByRole("alert")).toHaveCount(0)
})

async function followChangedFiles(page: Page, id: string, wrote: string): Promise<void> {
  const row = block(page, id)
  await expect(row.getByText(wrote, { exact: true })).toBeVisible({ timeout: 30_000 })
  await row.getByRole("button", { name: "Changed files", exact: true }).click()
}

test("a step's Changed files link opens the generated files it wrote while a repository is open", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await useCheckout(page)
  const shown = page.getByRole("group", { name: "Files to show" })
  await generate(page)
  await expect(shown.getByRole("button", { name: "Repository" })).toHaveAttribute(
    "aria-pressed",
    "true",
  )

  await followChangedFiles(page, "app", "Wrote 3 files")
  await expect(generatedFile(page, "README.md")).toBeVisible()
  await followChangedFiles(page, "app", "Wrote 3 files")
  await expect(generatedFile(page, "README.md")).toBeVisible()
})

test("a step's Changed files link opens the second of two repositories, which it wrote into", async ({
  launch,
}) => {
  writeFiles(runbookDir, {
    "runbook.mdx": `# Files panel

<Command id="checkout" path="checkout.sh" successMessage="Checked out" />

<GitClone id="repo" title="Use the checkout" source="local" prefilledRepoDir="checkout" />

<Command id="checkout-second" path="checkout-second.sh" successMessage="Checked out" />

<GitClone id="second" title="Use the second" source="local" prefilledRepoDir="second" />

<Template id="app" path="templates/app" target="worktree" repository="second" />
`,
    "checkout-second.sh": checkoutScript(path.join(tmpDir, "infra.git")).replace(
      / checkout\n$/,
      " second\n",
    ),
  })
  const { page } = await open(launch)
  await useCheckout(page)
  await run(page, "checkout-second", "Checked out")
  await useRepo(page, "second")
  await generate(page)

  await followChangedFiles(page, "app", "Wrote 3 files")
  await expect(fileDiff(page, "config/app.yaml")).toBeVisible()
  await expect(
    page.getByRole("combobox", { name: "Repository shown" }).locator("option:checked"),
  ).toContainText("second")
})

function moveFiles(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true })
  for (const name of fs.readdirSync(from)) fs.renameSync(path.join(from, name), path.join(to, name))
}

test("generated files keep the open folders, the selected file and the scrolling through a failed read, and through being gone and back", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  const folder = await generatedFolder(page)
  writeFiles(
    path.join(folder, "many"),
    Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`${100 + at}.txt`, `file ${at}\n`])),
  )
  fs.writeFileSync(path.join(folder, "long.txt"), linesOf("a line to scroll past", 4_000))
  await expect(panelText(page, "64 files generated")).toBeVisible(ON_DISK)

  await treeItem(page, "many").click()
  await treeItem(page, "130.txt").click()
  const panel = page.getByRole("complementary", { name: "Files" })
  const place = () =>
    panel.evaluate((shown) => {
      const scrolled = (selector: string) =>
        Math.round(shown.querySelector(selector)?.scrollTop ?? -1)
      return {
        viewer: scrolled(".files-generated .files-viewer-scroll"),
        tree: scrolled(".files-generated .files-tree-scroll"),
        open: Array.from(
          shown.querySelectorAll('[aria-expanded="true"][role="treeitem"]'),
          (item) => item.getAttribute("aria-label"),
        ),
        selected: shown.querySelector('[aria-selected="true"]')?.getAttribute("aria-label"),
      }
    })
  await panel.evaluate((shown) => {
    for (const [selector, top] of [
      [".files-generated .files-viewer-scroll", 700],
      [".files-generated .files-tree-scroll", 500],
    ] as const) {
      const scroller = shown.querySelector(selector)
      if (scroller) scroller.scrollTop = top
    }
  })
  const before = await place()
  expect(before.viewer).toBeGreaterThan(0)
  expect(before.tree).toBeGreaterThan(0)
  expect(before).toMatchObject({ open: ["many"], selected: "130.txt" })

  const list = page.getByTestId("filetree-generated")
  try {
    fs.chmodSync(folder, 0o000)
    await expect(panel.getByRole("alert")).toContainText("could not be listed", ON_DISK)
    await expect(list).toBeHidden()
  } finally {
    fs.chmodSync(folder, 0o755)
  }
  await expect(panelText(page, "64 files generated")).toBeVisible(ON_DISK)
  expect(await place()).toEqual(before)

  const away = path.join(tmpDir, "away")
  moveFiles(folder, away)
  await expect(
    panel.getByText("Files generated by blocks and cloned repositories will appear here."),
  ).toBeVisible(ON_DISK)
  await expect(list).toBeHidden()
  moveFiles(away, folder)
  await expect(panelText(page, "64 files generated")).toBeVisible(ON_DISK)
  expect(await place()).toEqual(before)
})

test("a session opened again, which had generated files, goes on reading a folder that holds none", async ({
  launch,
}) => {
  let { app, page } = await open(launch)
  await run(page, "capture", "Captured")
  await expect(panelText(page, "1 file generated")).toBeVisible({ timeout: 20_000 })
  const folder = await shownFolder(page)
  expect(filesOnDisk(folder)).toEqual(["logs/run.log"])
  await app.close()
  const away = path.join(tmpDir, "away")
  moveFiles(folder, away)

  ;({ app, page } = await open(launch, { resumed: true }))
  await expect(
    page.getByText("Files generated by blocks and cloned repositories will appear here."),
  ).toBeAttached({ timeout: 20_000 })
  await expect(page.getByRole("treeitem")).toHaveCount(0)
  await page.waitForTimeout(TWO_READS)
  moveFiles(away, folder)
  await expect(panelText(page, "1 file generated")).toBeVisible(ON_DISK)
})
