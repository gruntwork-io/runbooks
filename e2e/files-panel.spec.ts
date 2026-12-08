/**
 * The Files panel beside the runbook, end to end: the old app's
 * electron/e2e/files-panel.spec.ts as
 * baseline/behaviour-changes/e2e-files-panel.patch rewrites it for the
 * behaviour changes (a TemplateInline and a Template write on Generate, a
 * block that edits a repository names it, and GitClone's local checkout is a
 * folder in the session's working folder, which a Command makes).
 *
 * Launches the app on a runbook written at test time: a Template, a
 * TemplateInline and a Command generate files; a Command checks out a
 * local bare repository, a GitClone block takes it, and a Command edits it.
 * The tests pin what the panel shows the person: the generated file tree,
 * how it matches the folder on disk and its files' syntax colours, a
 * changed repository file's diff, the list of changed files, switching
 * between the repository and the generated files, the marks on generated
 * files changed since the person last reviewed them, and the divider
 * between the runbook and the panel.
 * No network, no credentials: git runs with a sandboxed HOME and
 * GIT_CONFIG_GLOBAL/SYSTEM=/dev/null.
 *
 * Differences from the patched baseline, for this app alone:
 * - each block is `#runbook-block-<id>`, the runbook is trusted through the
 *   trust prompt (`trust`), and a relaunch keeps the test's user data;
 * - a Command's run has ended well once it is Done with success (its
 *   `data-status` and `data-outcome`), its status line saying its
 *   successMessage in place of Done, as e2e/command.spec.ts checks it; and
 *   GitClone's local source has no "Git repository found" or "Using local
 *   checkout": it runs with Use This Repo, and says Done, as
 *   e2e/git-clone.spec.ts does.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { readFromMain, resizeMainWindow, runInMain } from "./main-process.ts"
import {
  dragBy,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"

// The app's default size, which shows the panel beside the runbook (from
// 1250px wide).
const WINDOW_WIDTH = 1280
const WINDOW_HEIGHT = 900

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

/** The files the Template generates with its default input, by path. */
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

/** `size` characters of `line` on each line. */
const linesOf = (line: string, size: number) =>
  `${line}\n`.repeat(Math.ceil(size / (line.length + 1))).slice(0, size)

/**
 * Files within a card's limits (8,192 characters, no line over 1,000) that
 * Prism takes seconds to colour: its time on them grows with about the cube
 * of their length.
 */
const SLOW_FILES: Record<string, string> = {
  "slow.md": linesOf("~*~", 8192),
  "slow.sh": linesOf("'`", 8192),
}

/** Copies the files in `slowDir` into the generated folder, as `slow`. */
const slowScript = (slowDir: string) => `#!/bin/bash
set -euo pipefail
cp "${slowDir}"/* "$GENERATED_FILES/"
`

/** Checks out the bare repository at `bareDir` into the working folder, as `checkout`. */
const checkoutScript = (bareDir: string) => `#!/bin/bash
set -euo pipefail
git clone -q "${bareDir}" checkout
`

// Modifies one tracked file, adds one and deletes one.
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

/** Every file under `dir`, as sorted paths relative to it. */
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

  // A bare repository with one commit, and a checkout of it.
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

/**
 * Launch on the runbook, wait for it to render, and trust it. A launch
 * after the first in a test keeps its user data, so it resumes the session,
 * and with it the session's trust (`resumed`): it asks for none.
 */
async function open(launch: Launch, { resumed = false } = {}): Promise<Launched> {
  const launched = await launch({ args: [runbookDir], env, cwd: tmpDir })
  const { app, page } = launched
  await resizeMainWindow(app, WINDOW_WIDTH, WINDOW_HEIGHT)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(WINDOW_WIDTH)
  await expect(runbookHeading(page, "Files panel")).toBeVisible({
    timeout: 60_000,
  })
  // The window draws the runbook before it reads the session, then the
  // session's trust prompt and each frame's status in one render.
  await expect(page.locator("[data-status]").first()).toBeAttached()
  if (resumed) await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
  else await trust(page)
  return launched
}

/**
 * A block's id as the app keeps it and names its frame: each `-` read as
 * `_`, as `BlockId` decodes one (blocks/core/contract.ts's `sameIdAs`). The
 * specs import nothing of the packages' (no-relative-import-across-packages),
 * so this is that rule's copy.
 */
const blockId = (written: string): string => written.replaceAll("-", "_")

/** A block in the runbook, by its id as the runbook writes it. */
function block(page: Page, id: string): Locator {
  return page.locator(`#runbook-block-${blockId(id)}`)
}

/**
 * Text in the Files panel. The narrow layout's copy of the panel stays in the
 * page, hidden, so text matches are limited to what is on screen.
 */
function panelText(page: Page, text: string | RegExp): Locator {
  return page.getByText(text, { exact: true }).filter({ visible: true })
}

/** A file or folder in the panel's file tree, by its name. */
function treeItem(page: Page, name: string): Locator {
  return page.getByRole("treeitem", { name, exact: true })
}

/**
 * A generated file's code in the panel, by its path. A TemplateInline shows
 * its file in the runbook too.
 */
function generatedFile(page: Page, filePath: string): Locator {
  return page
    .getByTestId("filetree-generated")
    .filter({ visible: true })
    .getByTestId(`code-file-${filePath}`)
}

/** A changed repository file's diff, by its path. */
function fileDiff(page: Page, filePath: string): Locator {
  return page.getByTestId(`diff-file-${filePath}`).filter({ visible: true })
}

/**
 * Wait for the panel to finish sliding in. A function, not a string: the
 * window's CSP refuses the eval a string predicate needs.
 */
async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() => document.getAnimations().length === 0)
}

async function generate(page: Page): Promise<void> {
  await block(page, "app").getByRole("button", { name: "Generate", exact: true }).click()
}

/** Clicks the Template's Update, which it offers once it has generated and shows what a value changed. */
async function update(page: Page): Promise<void> {
  await block(page, "app").getByRole("button", { name: "Update", exact: true }).click()
}

/** Runs the Command `id`, and waits for it to end well, saying `successMessage`. */
async function run(page: Page, id: string, successMessage: string): Promise<void> {
  const ran = block(page, id)
  await ran.getByRole("button", { name: "Run" }).click()
  await expect(ran).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
  await expect(ran).toHaveAttribute("data-outcome", "success")
  // In place of "Done": the block's own words.
  await expect(ran.locator(".block-status")).toHaveText(successMessage)
  await expect(ran.getByText(successMessage, { exact: true })).toBeVisible()
}

/** Register the checkout in the working folder through the local source of the GitClone block `id`. */
async function useRepo(page: Page, id: string): Promise<void> {
  const repo = block(page, id)
  await repo.getByRole("button", { name: "Use This Repo", exact: true }).click()
  // The run's state, as `run` waits on it: the status line says a block's
  // own words when it has a success message.
  await expect(repo).toHaveAttribute("data-status", "Done", { timeout: 20_000 })
  await expect(repo).toHaveAttribute("data-outcome", "success")
}

/** Check out the repository in the working folder, and register it through the GitClone block's local source. */
async function useCheckout(page: Page): Promise<void> {
  await run(page, "checkout", "Checked out")
  await useRepo(page, "repo")
}

test("generated files appear in the tree as blocks write them, and match the folder on disk", async ({
  launch,
}) => {
  const { app, page } = await open(launch)
  await expect(page.getByRole("treeitem")).toHaveCount(0)

  // A Template's files. Folders start collapsed.
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(treeItem(page, "README.md")).toBeVisible()
  await expect(treeItem(page, "config")).toBeVisible()
  await expect(treeItem(page, "app.yaml")).toHaveCount(0)

  // A folder expands to its files and collapses again.
  await treeItem(page, "config").click()
  await expect(treeItem(page, "app.yaml")).toBeVisible()
  await expect(treeItem(page, "static.txt")).toBeVisible()
  await treeItem(page, "config").click()
  await expect(treeItem(page, "app.yaml")).toHaveCount(0)

  // As today's: the folder in the session's own, and a card that folds by
  // its header.
  await expect(panelText(page, "session/generated")).toBeVisible()
  const readme = generatedFile(page, "README.md")
  const fold = readme.getByRole("button", { name: "README.md", exact: true })
  await expect(fold).toHaveAttribute("aria-expanded", "true")
  await fold.click()
  await expect(fold).toHaveAttribute("aria-expanded", "false")
  await expect(readme.locator("pre")).toHaveCount(0)
  await fold.click()
  await expect(readme.locator("pre")).toBeVisible()

  // As today's, coloured by its language: YAML's tokens in colours of their
  // own, and a .txt file plain.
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

  // TemplateInline: writes its file on Generate, once its input has a value.
  const note = block(page, "note")
  await note.getByRole("textbox", { name: "Note" }).fill("hello from inline")
  await note.getByRole("button", { name: "Submit" }).click()
  await expect(panelText(page, "3 files generated")).toBeVisible()
  await block(page, "inline").getByRole("button", { name: "Generate", exact: true }).click()
  await expect(panelText(page, "4 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(treeItem(page, "notes")).toBeVisible()

  // A Command's $GENERATED_FILES.
  await run(page, "capture", "Captured")
  await expect(panelText(page, "5 files generated")).toBeVisible({ timeout: 20_000 })
  await expect(treeItem(page, "logs")).toBeVisible()

  // The panel's copy button gives the folder on disk, and the panel shows
  // each file in it with its content.
  await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
  await page
    .getByRole("button", { name: /^Copy full path/ })
    .filter({ visible: true })
    .click()
  const readClipboard = () => readFromMain(app, ({ clipboard }) => clipboard.readText(), undefined)
  await expect.poll(readClipboard).not.toBe("")
  const outputDir = await readClipboard()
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
  // From here, the window's thread's longest task, and how long each click
  // waits to be handled: a long task blocks both.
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
  // Shown plain at once; while a worker colours it, the window answers.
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
  // A file colours as before.
  await expect(yaml.locator(".token.number")).toHaveText(["8080"])
})

test("a changed repository file opens to its diff against the committed version", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await useCheckout(page)
  await run(page, "edit-repo", "Edited")

  await page.getByRole("button", { name: /^Changed files/ }).click()
  await treeItem(page, "main.tf").click()
  const diff = fileDiff(page, "main.tf")
  await expect(diff).toBeVisible({ timeout: 20_000 })
  // The committed line, removed, and the line that replaced it, added.
  await expect(diff.getByRole("row").filter({ hasText: "us-east-1" })).toHaveText(
    /-\s*region = "us-east-1"$/,
  )
  await expect(diff.getByRole("row").filter({ hasText: "eu-west-1" })).toHaveText(
    /\+\s*region = "eu-west-1"$/,
  )

  // Its header folds the diff away and opens it again.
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

  // An added file is all additions, a deleted one all deletions.
  await expect(fileDiff(page, "added.txt").getByRole("row")).toHaveText([/\+\s*new file$/])
  await expect(fileDiff(page, "old.txt").getByRole("row")).toHaveText([/-\s*remove me$/])
})

test("a registered repository shows in the panel, and the panel switches between it and the generated files", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })
  // With only generated files there is nothing to switch to.
  await expect(page.getByRole("button", { name: "Repository", exact: true })).toHaveCount(0)

  // Registering the checkout switches the panel to it.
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

  // Its files open to their content, and its folders expand.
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
  // With two repositories listed, the panel would offer which to show.
  await expect(page.getByLabel("Repository shown")).toHaveCount(0)

  // A block that names the kept-out one is still given it, and starts in it.
  await run(page, "edit-kept", "Edited")
})

const ADDED = "Added since you last reviewed it"
const MODIFIED = "Modified since you last reviewed it"
const HOLDS_CHANGES = "Holds files changed since you last reviewed them"

/**
 * A card's border colour, its header's, and the colour of what its header
 * says of a change, when it says one.
 */
function borders(card: Locator): Promise<{ card: string; header: string; summary: string }> {
  return card.evaluate((shown) => ({
    card: getComputedStyle(shown).borderTopColor,
    header: getComputedStyle(shown.querySelector("header") ?? shown).borderBottomColor,
    summary: getComputedStyle(shown.querySelector(".files-card-summary") ?? shown).color,
  }))
}
/** The header's count of files changed: not "unchanged", which static.txt's text is. */
const CHANGED_COUNT = /^\d+ changed$/

test("generated files changed since the user reviewed them are marked until reviewed", async ({
  launch,
}) => {
  const { page } = await open(launch)
  await generate(page)
  await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })

  // Every new file is unreviewed.
  await expect(panelText(page, "3 changed")).toBeVisible()
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription(ADDED)
  await expect(treeItem(page, "config")).toHaveAccessibleDescription(HOLDS_CHANGES)
  await expect(generatedFile(page, "README.md")).toContainText("Added")
  // As today's, an added file's card has a green border, the colour its
  // "Added" is, not the grey its header's is.
  const added = await borders(generatedFile(page, "README.md"))
  expect(added.card).toBe(added.summary)
  expect(added.card).not.toBe(added.header)

  await page.getByRole("button", { name: "Dismiss all" }).filter({ visible: true }).click()
  await expect(panelText(page, "3 changed")).toHaveCount(0)
  const reviewed = await borders(generatedFile(page, "README.md"))
  expect(reviewed.card).toBe(reviewed.header)
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription("")
  await expect(treeItem(page, "config")).toHaveAccessibleDescription("")

  // A new input value, once Update writes the Template again: only the
  // files it changed are marked, with their line counts.
  await block(page, "app").getByRole("textbox", { name: "Name" }).fill("beta")
  await update(page)
  await expect(panelText(page, "2 changed")).toBeVisible({ timeout: 20_000 })
  await treeItem(page, "config").click()
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription(MODIFIED)
  await expect(treeItem(page, "app.yaml")).toHaveAccessibleDescription(MODIFIED)
  await expect(treeItem(page, "static.txt")).toHaveAccessibleDescription("")
  await expect(treeItem(page, "config")).toHaveAccessibleDescription(HOLDS_CHANGES)
  await expect(generatedFile(page, "README.md")).toContainText("Modified +1 -1")

  // A selected file stays marked; it counts as reviewed once the user
  // selects another.
  await treeItem(page, "README.md").click()
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription(MODIFIED)
  await treeItem(page, "app.yaml").click()
  await expect(treeItem(page, "README.md")).toHaveAccessibleDescription("")
  await expect(treeItem(page, "app.yaml")).toHaveAccessibleDescription(MODIFIED)
  await expect(panelText(page, "1 changed")).toBeVisible()

  // Dismiss on the file reviews it.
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

  // The wheel over the files, once the panel has stopped sliding in: a
  // scroll the app or the test makes doesn't count, only the user's.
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

/** The Files panel's own box, which the divider's 16px reach into past its 6px stripe. */
async function panelBox(page: Page): Promise<{ x: number; width: number }> {
  const box = await page.getByRole("complementary", { name: "Files" }).boundingBox()
  if (!box) throw new Error("The Files panel isn't on screen")
  return box
}

/** Where the divider is across the window, in pixels. */
async function dividerX(page: Page): Promise<number> {
  return (await dividerBox(page)).x
}

/** Show the Files panel beside the runbook, once it has finished sliding in. */
async function showFiles(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Show generated files" }).click()
  await settled(page)
}

test("the divider between the runbook and the panel drags, keeps its place across a relaunch, and resets on double-click", async ({
  launch,
}) => {
  let { app, page } = await open(launch)
  // Hidden, the panel's show button stands beside the runbook's card, at
  // its top, as today's did, not at the window's edge.
  const card = await page.locator(".runbook").boundingBox()
  const show = await page.getByRole("button", { name: "Show generated files" }).boundingBox()
  if (!card || !show) throw new Error("The runbook's card or the show button isn't on screen")
  expect(show.x - (card.x + card.width)).toBeGreaterThan(4)
  expect(show.x - (card.x + card.width)).toBeLessThan(24)
  expect(Math.abs(show.y - card.y)).toBeLessThan(2)
  await showFiles(page)
  const defaultX = await dividerX(page)
  // The divider takes the layout its stripe's 6px: the panel starts there.
  expect((await panelBox(page)).x - defaultX).toBeCloseTo(6, 1)

  await dragBy(page, divider(page), 120)
  await expect.poll(async () => Math.abs((await dividerX(page)) - (defaultX + 120))).toBeLessThan(1)

  await app.close()
  ;({ app, page } = await open(launch, { resumed: true }))
  await showFiles(page)
  // The saved width comes from the engine's settings after the page draws.
  await expect.poll(async () => Math.abs((await dividerX(page)) - (defaultX + 120))).toBeLessThan(1)

  // The panel keeps at least 25rem (400px): the divider stops short of it.
  await dragBy(page, divider(page), WINDOW_WIDTH)
  const panel = await panelBox(page)
  expect(panel.width).toBeGreaterThanOrEqual(400)
  expect(panel.x - (await dividerX(page))).toBeCloseTo(6, 1)

  await divider(page).dblclick()
  await expect.poll(async () => Math.abs((await dividerX(page)) - defaultX)).toBeLessThan(1)

  await app.close()
  ;({ app, page } = await open(launch, { resumed: true }))
  await showFiles(page)
  await expect.poll(async () => Math.abs((await dividerX(page)) - defaultX)).toBeLessThan(1)
})
