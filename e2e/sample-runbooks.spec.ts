/**
 * testdata/sample-runbooks in the window, end to end: the old app's
 * web/e2e/test-sample-runbooks.spec.ts. Each sample opens clean, with no
 * console error (the fixture's teardown), and shows its title, its
 * sections and its blocks as written; each that generates files shows them
 * in the Files panel: demo2's mise config and large form, demo3's template,
 * my-first-runbook's project, and next-app's welcome card, in the
 * repository its GitClone clones.
 *
 * demo1, demo3, markdown-only-full and my-first-runbook open in place: the
 * app writes nothing in a runbook's folder. demo2, homepage-demo and
 * next-app open as copies with their baseline/behaviour-changes patches
 * applied (`patchedTestdata`): the runbooks as this app needs them, with
 * the behaviour changes since 0.35 and earlier.
 *
 * What needs a forge or a tool a machine may lack is shown, not run:
 * demo2's gh and mise, and its Commands that create the repository and the
 * pull request; next-app's bun check, create-repo, create-next-app and pull
 * request. next-app's sign-in and clone run in the app's dev mode
 * (RUNBOOKS_FAKE_CREDENTIALS=1), where the git provider takes GITHUB_TOKEN
 * at face value, with git's url.insteadOf sending the prefilled GitHub URL
 * to a local bare repository: no network, and git reads no config of the
 * person's.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import { resizeMainWindow } from "./main-process.ts"
import {
  expect,
  expectCleanRunbook,
  type Launched,
  patchedTestdata,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"

/** A sample, in place. */
const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "testdata", "sample-runbooks", name))

/** A sample with its patch applied, in the test's output folder. */
const patched = (testInfo: TestInfo, name: string) =>
  patchedTestdata(testInfo.outputPath("copy"), `sample-runbooks/${name}`, [`${name}.patch`])

/**
 * A block's id as the app keeps it and names its frame: each `-` read as
 * `_`, as `BlockId` decodes one (blocks/core/contract.ts's `sameIdAs`). The
 * specs import nothing of the packages' (no-relative-import-across-packages),
 * so this is that rule's copy.
 */
const blockId = (written: string): string => written.replaceAll("-", "_")

/** The frame of the block the runbook writes as `id`. */
const block = (page: Page, id: string) => page.locator(`#runbook-block-${blockId(id)}`)

/** Widens the window to the app's default size, which shows the Files panel beside the runbook (from 1250px wide). */
async function wide({ app, page }: Launched): Promise<void> {
  await resizeMainWindow(app, 1280, 900)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1280)
}

/**
 * Text in the Files panel. The narrow layout's copy of the panel stays in the
 * page, hidden, so text matches are limited to what is on screen.
 */
const panelText = (page: Page, text: string) =>
  page.getByText(text, { exact: true }).filter({ visible: true })

/** A generated file's card in the Files panel, by its path. */
const generatedFile = (page: Page, filePath: string) =>
  page
    .getByTestId("filetree-generated")
    .filter({ visible: true })
    .getByTestId(`code-file-${filePath}`)

/** The name of each item the Files panel's tree `tree` shows: its accessible name, its review mark aside. */
const shownIn = (page: Page, tree: string) =>
  page
    .getByRole("tree", { name: tree, exact: true })
    .getByRole("treeitem")
    .evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")))

/** Whether an image has loaded, by its width as loaded: 0 until it has. */
const loadedWidth = (image: Locator) =>
  image.evaluate((element: HTMLImageElement) => (element.complete ? element.naturalWidth : 0))

/**
 * Fills infra-live-elements' three fields that have no default, as the
 * old spec did: an AWS account, by Add, its name and fields, and Save
 * Entry; a tag, by Key and Value; and a catalog repository.
 */
async function fillAccountsTagsAndCatalog(form: Locator): Promise<void> {
  const accounts = form.getByTestId("field-AWSAccounts")
  await accounts.getByRole("button", { name: "Add", exact: true }).click()
  await accounts.getByRole("textbox", { name: "AWS Account Name" }).fill("dev-account")
  await accounts.getByRole("textbox", { name: "email (string)" }).fill("dev@example.com")
  await accounts.getByRole("textbox", { name: "environment (string)" }).fill("development")
  await accounts.getByRole("textbox", { name: "id (string)" }).fill("111222333444")
  await accounts.getByRole("button", { name: "Save Entry", exact: true }).click()
  const tags = form.getByTestId("field-DefaultTags")
  await tags.getByPlaceholder("Key", { exact: true }).fill("Owner")
  await tags.getByPlaceholder("Value", { exact: true }).fill("platform-team")
  await tags.getByRole("button", { name: "Add", exact: true }).click()
  const catalog = form.getByTestId("field-CatalogRepositories")
  await catalog
    .getByPlaceholder("Type an entry and press Enter...")
    .fill("gruntwork-io/terraform-aws-service-catalog")
  await catalog.getByRole("button", { name: "Add", exact: true }).click()
}

/** The app's dev mode: credential blocks sign in against fake providers (packages/app-main/src/engine.ts). */
const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1", GITHUB_TOKEN: "fake-github-token-0001" }

/** What the window warns of next-app's create-repo, which names its credentials by gitAuthId. */
const GIT_AUTH_ID_WARNING =
  /^Line \d+: `gitAuthId` still works, and `envFrom` replaces it: envFrom=\{\["gh-auth"\]\} passes the same variables\.$/

/** The URL next-app's GitClone holds, which the clone test sends to a local repository. */
const EMPTY_REPO = "https://github.com/gruntwork-test/empty-repo"

test.describe("the sample runbooks in the window", () => {
  test("demo1: opens clean, with its title, its sections and its architecture image loaded", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("demo1")] })
    await expectCleanRunbook(page)
    await expect(page.locator(".runbook-body h1")).toHaveText(
      "Welcome to the Gruntwork AWS Accelerator!",
    )
    await expect(runbookHeading(page, "Three foundational git repos")).toBeVisible()
    await expect(runbookHeading(page, "Individual team repos")).toBeVisible()
    await expect(runbookHeading(page, "Next steps")).toBeVisible()
    const image = page.getByRole("img", { name: "AWS infrastructure preview" })
    await expect(image).toBeVisible()
    await expect.poll(() => loadedWidth(image)).toBeGreaterThan(0)
  })

  test("demo2: opens clean, with its tools before they are checked, and its forms; Generate on mise-config-inputs shows .mise.toml in the Files panel", async ({
    launch,
  }, testInfo) => {
    const launched = await launch({ args: [patched(testInfo, "demo2")] })
    const { page } = launched
    await wide(launched)
    await expectCleanRunbook(page)
    await expect(page.locator(".runbook-body h1")).toHaveText(
      "Create the infrastructure-live-root repo",
    )
    await trust(page)

    // gh and mise are listed, not checked: a machine may lack either.
    const tools = block(page, "check-tools")
    await expect(tools.locator('[data-testid="tool-gh"]')).toHaveAttribute(
      "data-status",
      "unchecked",
    )
    await expect(tools.locator('[data-testid="tool-mise"]')).toHaveAttribute(
      "data-status",
      "unchecked",
    )
    await expect(tools.getByRole("button", { name: "Check the tools", exact: true })).toBeVisible()

    // The repo Command's own form: once it has an org, the Command can run, and the CI preview renders it.
    const repo = block(page, "create-infrastructure-live-root-repo")
    // It names the empty field by its label, at its buttons.
    await expect(repo.locator(".block-blockers")).toContainText("Waiting for input values:")
    await expect(repo.locator(".block-blockers")).toContainText("GitHub Org Name in")
    await expect(repo.getByRole("textbox", { name: "GitHub Repo Name" })).toHaveValue(
      "infrastructure-live-root",
    )
    await repo.getByRole("textbox", { name: "GitHub Org Name" }).fill("gruntwork-io")
    await expect(repo.getByRole("button", { name: "Run", exact: true })).toBeVisible()
    const ci = block(page, "ci-workflow-preview")
    await expect(ci.locator(".truncate")).toHaveText("ci.yml")
    await expect(ci.getByLabel("File text", { exact: true })).toContainText(
      "repository: gruntwork-io/infrastructure-live-root",
    )

    const mise = block(page, "mise-config-inputs")
    await mise.getByRole("textbox", { name: "OpenTofu Version" }).fill("1")
    await mise.getByRole("textbox", { name: "Terragrunt Version" }).fill("2")
    await expect(mise).toHaveAttribute("data-status", "Idle")
    await mise.getByRole("button", { name: "Generate", exact: true }).click()
    await expect(mise).toHaveAttribute("data-status", "Done")
    await expect(mise).toHaveAttribute("data-outcome", "success")
    // The CI preview writes no file: generateFile={false}.
    await expect(panelText(page, "1 file generated")).toBeVisible()
    await expect(generatedFile(page, ".mise.toml")).toContainText('opentofu = "1"')
    await expect(generatedFile(page, ".mise.toml")).toContainText('terragrunt = "2"')
  })

  test("demo2: the large form takes each type of value, and Generate shows its files in the Files panel", async ({
    launch,
  }, testInfo) => {
    const launched = await launch({ args: [patched(testInfo, "demo2")] })
    const { page } = launched
    await wide(launched)
    await trust(page)
    const form = block(page, "infra-live-elements-inputs")
    await expect(form).toHaveAttribute("data-status", "NeedsInput")
    await expect(form.getByRole("combobox", { name: "Default Region" })).toHaveValue("us-east-1")
    await expect(form.getByRole("textbox", { name: "Root Terragrunt File Name" })).toHaveValue(
      "root.hcl",
    )
    await expect(
      form.getByRole("checkbox", { name: "Add Additional Common Variables" }),
    ).toBeChecked()
    await expect(form.getByRole("textbox", { name: "Catalog Tags" })).toHaveValue("")

    await form.getByRole("combobox", { name: "Default Region" }).selectOption("eu-west-1")
    await form.getByRole("textbox", { name: "Root Terragrunt File Name" }).fill("terragrunt2.hcl")
    await form.getByRole("textbox", { name: "Org Name Prefix" }).fill("acme")
    await fillAccountsTagsAndCatalog(form)
    await expect(form).toHaveAttribute("data-status", "Idle")
    await form.getByRole("button", { name: "Generate", exact: true }).click()
    await expect(form).toHaveAttribute("data-status", "Done")
    await expect(form).toHaveAttribute("data-outcome", "success")

    await expect(panelText(page, "8 files generated")).toBeVisible()
    await expect
      .poll(() => shownIn(page, "Generated files"))
      .toEqual([
        "subfolder",
        ".gitignore",
        "accounts.yml",
        "common.hcl",
        "multi_region_common.hcl",
        "README.md",
        "tags.yml",
        "terragrunt2.hcl",
      ])
    await expect(generatedFile(page, "common.hcl")).toContainText('name_prefix    = "acme"')
    await expect(generatedFile(page, "common.hcl")).toContainText('default_region = "eu-west-1"')
    await expect(generatedFile(page, "accounts.yml")).toContainText("dev-account:")
    await expect(generatedFile(page, "accounts.yml")).toContainText('id: "111222333444"')
    await expect(generatedFile(page, "subfolder/sample.hcl")).toContainText(
      'name_prefix    = "acme"',
    )
  })

  test("demo3: opens clean, with test2's defaults, the TemplateInlines rendered, and test6's own form, which test6 runs with", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("demo3")] })
    await expectCleanRunbook(page)
    await expect(page.locator(".runbook-body h1")).toHaveText("Demo Runbook 3")
    await trust(page)
    const test2 = block(page, "test2")
    await expect(test2.getByRole("textbox", { name: "GitHub Org Name" })).toHaveValue(
      "gruntwork-io",
    )
    await expect(test2.getByRole("textbox", { name: "GitHub Repo Name" })).toHaveValue(
      "runbooks-infrastructure-live-example",
    )
    await expect(
      block(page, "test3-template").getByLabel("File text", { exact: true }),
    ).toContainText("repoName: runbooks-infrastructure-live-example")
    await expect(
      block(page, "test7-template").getByLabel("File text", { exact: true }),
    ).toContainText("Author: Developer")

    const test6 = block(page, "test6-command")
    await expect(test6.locator(".block-title")).toHaveText("Test embedded inputs")
    await expect(test6.getByRole("textbox", { name: "Project Name" })).toHaveValue(
      "my-awesome-project",
    )
    await expect(test6.getByRole("textbox", { name: "Author Name" })).toHaveValue("Developer")
    await test6.getByRole("button", { name: "Run", exact: true }).click()
    await expect(test6).toHaveAttribute("data-status", "Done")
    await expect(test6).toHaveAttribute("data-outcome", "success")
    await expect(test6.getByLabel("Log output", { exact: true })).toContainText(
      "Project: my-awesome-project by Developer",
    )
  })

  test("demo3: Generate on test1 shows its template's files, with the form's values, in the Files panel", async ({
    launch,
  }) => {
    const launched = await launch({ args: [testdata("demo3")] })
    const { page } = launched
    await wide(launched)
    await trust(page)
    const test1 = block(page, "test1")
    await test1.getByRole("textbox", { name: "Org Name Prefix" }).fill("demo3_prefix")
    await fillAccountsTagsAndCatalog(test1)
    await expect(test1).toHaveAttribute("data-status", "Idle")
    await test1.getByRole("button", { name: "Generate", exact: true }).click()
    await expect(test1).toHaveAttribute("data-status", "Done")
    await expect(test1).toHaveAttribute("data-outcome", "success")

    await expect(panelText(page, "8 files generated")).toBeVisible()
    await expect
      .poll(() => shownIn(page, "Generated files"))
      .toEqual([
        "subfolder",
        ".gitignore",
        "accounts.yml",
        "common.hcl",
        "multi_region_common.hcl",
        "README.md",
        "root.hcl",
        "tags.yml",
      ])
    await expect(generatedFile(page, "common.hcl")).toContainText('name_prefix    = "demo3_prefix"')
    await expect(generatedFile(page, "accounts.yml")).toContainText('email: "dev@example.com"')
  })

  test("markdown-only-full: opens clean and draws each markdown element", async ({ launch }) => {
    const { page } = await launch({ args: [testdata("markdown-only-full")] })
    await expectCleanRunbook(page)
    const body = page.locator(".runbook-body")
    await expect(body.locator("h1")).toHaveText("Markdown Examples")
    await expect(body.getByRole("heading", { level: 2, name: "Headers" })).toBeVisible()
    await expect(body.getByRole("heading", { level: 3, name: "Level 3 Header" })).toBeVisible()
    await expect(body.getByRole("heading", { level: 4, name: "Level 4 Header" })).toBeVisible()
    await expect(body.getByRole("heading", { level: 5, name: "Level 5 Header" })).toBeVisible()
    await expect(body.getByRole("heading", { level: 6, name: "Level 6 Header" })).toBeVisible()

    await expect(body.locator("em")).toHaveText([
      "italic text",
      "bold italic text",
      "italic",
      "Italic with bold inside",
      "Bold italic text",
    ])
    await expect(body.locator("del")).toHaveText(["Strikethrough text"])
    await expect(body.locator("strong").filter({ hasText: /^Bold text$/ })).toBeVisible()
    await expect(body.locator("code").filter({ hasText: /^Inline code$/ })).toBeVisible()
    await expect(body.locator("pre code")).toHaveText([
      /fmt\.Println\("Hello, World!"\)/,
      /print\("Hello, World!"\)/,
    ])

    const table = body.locator("table")
    await expect(table.getByRole("columnheader")).toHaveText(["Column 1", "Column 2", "Column 3"])
    await expect(table.getByRole("cell")).toHaveText([
      "Row 1",
      "Data 1",
      "Data 2",
      "Row 2",
      "Data 3",
      "Data 4",
      "Row 3",
      "Data 5",
      "Data 6",
    ])

    const image = body.getByRole("img", { name: "Alt text for image" })
    await expect(image).toBeVisible()
    await expect.poll(() => loadedWidth(image)).toBeGreaterThan(0)
    await expect(body.getByRole("link", { name: "Link to Google" })).toHaveAttribute(
      "href",
      "https://www.google.com/",
    )
    await expect(body.locator("blockquote blockquote")).toHaveText("And can be nested!")
    await expect
      .poll(() =>
        body
          .getByRole("checkbox")
          .evaluateAll((boxes) => boxes.map((box) => (box as HTMLInputElement).checked)),
      )
      .toEqual([true, false, true, false])
    await expect(body.locator("hr")).toHaveCount(1)
  })

  test("my-first-runbook: opens clean, with its title, sections, table and blocks, and check-git runs", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("my-first-runbook")] })
    await expectCleanRunbook(page)
    await expect(page.locator(".runbook-body h1")).toHaveText("My First Runbook")
    for (const name of [
      "Full markdown support",
      "Admonitions",
      "Checks",
      "Generate files",
      "Run commands",
      "Congratulations!",
    ])
      await expect(runbookHeading(page, name)).toBeVisible()
    await expect(page.locator(".runbook-body table").getByRole("columnheader")).toHaveText([
      "Element",
      "Syntax",
      "Description",
    ])
    await expect(page.getByRole("cell", { name: "Headings", exact: true })).toBeVisible()
    await trust(page)

    const checkGit = block(page, "check-git")
    await expect(checkGit.locator(".block-title")).toHaveText("Check if Git is installed")
    const checkVersion = block(page, "check-git-version")
    await expect(checkVersion.locator(".block-title")).toHaveText("Check Git Version")
    await expect(checkVersion.getByRole("textbox", { name: "Git Version" })).toHaveValue("2.39.0")
    const project = block(page, "project")
    await expect(project.getByRole("textbox", { name: "Project Name" })).toHaveValue(
      "my-awesome-project",
    )
    await expect(project.getByRole("combobox", { name: "Language" })).toHaveValue("Go")
    await expect(project.getByRole("button", { name: "Generate", exact: true })).toBeVisible()
    await expect(block(page, "run-setup").locator(".block-title")).toHaveText("Run Project Setup")
    await expect(block(page, "final-message").locator(".block-title")).toHaveText(
      "Show Success Message",
    )

    await checkGit.getByRole("button", { name: "Check", exact: true }).click()
    await expect(checkGit).toHaveAttribute("data-status", "Done")
    await expect(checkGit).toHaveAttribute("data-outcome", "success")
    await expect(checkGit.locator(".block-status")).toHaveText("Git is installed!")
    await expect(checkGit.getByLabel("Log output", { exact: true })).toContainText("git version")
  })

  test("my-first-runbook: Generate on project shows its README.md, with the form's values, and its .gitignore in the Files panel", async ({
    launch,
  }) => {
    const launched = await launch({ args: [testdata("my-first-runbook")] })
    const { page } = launched
    await wide(launched)
    await trust(page)
    const project = block(page, "project")
    await project.getByRole("textbox", { name: "Project Name" }).fill("test-project")
    await project.getByRole("textbox", { name: "Author" }).fill("Alice")
    // run-setup waits for the project's Author: it is Ready once the engine has it.
    await expect(block(page, "run-setup")).toHaveAttribute("data-status", "Idle")
    await project.getByRole("button", { name: "Generate", exact: true }).click()
    await expect(project).toHaveAttribute("data-status", "Done")
    await expect(project).toHaveAttribute("data-outcome", "success")

    await expect(panelText(page, "2 files generated")).toBeVisible()
    await expect.poll(() => shownIn(page, "Generated files")).toEqual([".gitignore", "README.md"])
    await expect(generatedFile(page, "README.md")).toContainText("# test-project")
    await expect(generatedFile(page, "README.md")).toContainText("Created by **Alice**")
    await expect(generatedFile(page, "README.md")).toContainText("This project is built with Go.")
  })

  test("homepage-demo: opens clean, with its tools, its form's defaults and deploy; Check the tools finds git, and deploy runs with the Environment submitted", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch({ args: [patched(testInfo, "homepage-demo")] })
    await expectCleanRunbook(page)
    await expect(page.locator(".runbook-body h1")).toHaveText("Deploy a New Service")
    await expect(runbookHeading(page, "Pre-flight checks")).toBeVisible()
    await expect(runbookHeading(page, "Configure your service")).toBeVisible()
    await expect(
      page.locator(".runbook-body").getByRole("heading", { name: "Deploy", exact: true }),
    ).toBeVisible()
    await trust(page)

    const tools = block(page, "check-prereqs")
    const git = tools.locator('[data-testid="tool-git"]')
    await expect(git).toHaveAttribute("data-status", "unchecked")
    const config = block(page, "service-config")
    await expect(config.getByRole("textbox", { name: "Service Name" })).toHaveValue("my-service")
    await expect(config.getByRole("combobox", { name: "Environment" })).toHaveValue("dev")
    await expect(config.getByRole("checkbox", { name: "Enable Monitoring" })).toBeChecked()
    const deploy = block(page, "deploy")
    await expect(deploy.locator(".block-title")).toHaveText("Deploy the service")

    await tools.getByRole("button", { name: "Check the tools", exact: true }).click()
    await expect(tools).toHaveAttribute("data-status", "Done")
    await expect(tools).toHaveAttribute("data-outcome", "success")
    await expect(git).toHaveAttribute("data-status", "found")

    await config.getByRole("combobox", { name: "Environment" }).selectOption("staging")
    await config.getByRole("button", { name: "Submit", exact: true }).click()
    await expect(config).toHaveAttribute("data-status", "Done")
    await deploy.getByRole("button", { name: "Run", exact: true }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")
    await expect(deploy.locator(".block-status")).toHaveText("Service deployed successfully!")
    await expect(deploy.getByLabel("Log output", { exact: true })).toContainText(
      "Deploying my-service to staging...",
    )
  })

  test("next-app: opens clean but for gitAuthId's warning, with its title, sections, blocks and each form's defaults", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch({ args: [patched(testInfo, "next-app")], env: DEV_MODE })
    await expectCleanRunbook(page, { warnings: [GIT_AUTH_ID_WARNING] })
    await expect(page.locator(".runbook-body h1")).toHaveText("Create a Next.js App")
    for (const name of [
      "Pre-flight Checks",
      "Authenticate to GitHub",
      "Create a Repository",
      "Clone the Repository",
      "Scaffold the Next.js App",
      "Add a Custom Component",
      "Create a Pull Request",
    ])
      await expect(runbookHeading(page, name)).toBeVisible()
    await trust(page)

    const bun = block(page, "check-bun")
    await expect(bun.locator(".block-title")).toHaveText("Check if Bun is installed")
    await expect(bun.getByRole("button", { name: "Check", exact: true })).toBeVisible()
    await expect(block(page, "gh-auth").locator(".block-title")).toHaveText("Connect to GitHub")
    const createRepo = block(page, "create-repo")
    await expect(createRepo.getByRole("textbox", { name: "GitHub Org Name" })).toHaveValue("")
    await expect(createRepo.getByRole("textbox", { name: "Repo Name" })).toHaveValue("my-next-app")
    const clone = block(page, "clone-repo")
    await expect(
      clone
        .getByRole("tablist", { name: "Repository source" })
        .getByRole("tab", { name: "Clone from remote" }),
    ).toHaveAttribute("aria-selected", "true")
    await expect(clone.getByRole("textbox", { name: "Git URL" })).toHaveValue(EMPTY_REPO)
    const scaffold = block(page, "create-next-app")
    await expect(scaffold.getByRole("combobox", { name: "Language" })).toHaveValue("TypeScript")
    await expect(scaffold.getByRole("combobox", { name: "Use Tailwind" })).toHaveValue("Yes")
    await expect(scaffold.getByRole("combobox", { name: "Bundler" })).toHaveValue("Turbopack")
    await expect(scaffold.getByRole("textbox", { name: "Import Alias" })).toHaveValue("@/*")
    const card = block(page, "welcome-card")
    await expect(card.getByRole("textbox", { name: "Title" })).toHaveValue(
      "Welcome to your new app",
    )
    await expect(card.getByText("Waiting for:")).toBeVisible()
    await expect(block(page, "create-pr").locator(".block-title")).toHaveText("Open a Pull Request")
  })

  test("next-app: signed in by GITHUB_TOKEN, it clones the prefilled URL from a local repository, and welcome-card's Generate shows WelcomeCard.tsx, with its Title, in the repository's Changed files", async ({
    launch,
  }, testInfo) => {
    // A bare repository with one commit, which git clones in place of the prefilled URL.
    const work = testInfo.outputPath("work")
    const home = path.join(work, "home")
    const seed = path.join(work, "seed")
    for (const dir of [home, seed]) fs.mkdirSync(dir, { recursive: true })
    const bare = path.join(fs.realpathSync(work), "empty-repo.git")
    const gitEnv = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Runbooks E2E",
      GIT_AUTHOR_EMAIL: "e2e@example.com",
      GIT_COMMITTER_NAME: "Runbooks E2E",
      GIT_COMMITTER_EMAIL: "e2e@example.com",
    }
    const git = (args: ReadonlyArray<string>, cwd: string) =>
      execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" })
    git(["init", "-q", "-b", "main"], seed)
    fs.writeFileSync(path.join(seed, "README.md"), "# empty\n")
    git(["add", "."], seed)
    git(["commit", "-q", "-m", "init"], seed)
    git(["clone", "-q", "--bare", seed, bare], work)

    const launched = await launch({
      args: [patched(testInfo, "next-app")],
      env: {
        ...DEV_MODE,
        HOME: home,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.file://${bare}.insteadOf`,
        GIT_CONFIG_VALUE_0: EMPTY_REPO,
        // Skips the login shell's environment, which would set these again (shellEnvironment.ts).
        TERM_PROGRAM: "runbooks-e2e",
      },
    })
    const { page } = launched
    await wide(launched)
    await trust(page)
    await expect(block(page, "gh-auth").getByText("Signed in.")).toBeVisible()

    const clone = block(page, "clone-repo")
    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(clone).toHaveAttribute("data-status", "Done")
    await expect(clone).toHaveAttribute("data-outcome", "success")
    await expect(clone.getByLabel("Log output", { exact: true })).toContainText(
      "Clone complete: 1 file.",
    )

    const card = block(page, "welcome-card")
    await card.getByRole("textbox", { name: "Title" }).fill("Hello Next.js")
    await card.getByRole("button", { name: "Generate", exact: true }).click()
    await expect(card).toHaveAttribute("data-status", "Done")
    await expect(card).toHaveAttribute("data-outcome", "success")

    // target="worktree": the file goes into the clone, so the panel shows it among the repository's changes.
    await page.getByRole("button", { name: "Changed files 1" }).click()
    await expect(
      page.getByRole("tree", { name: "Changed files", exact: true }).getByRole("treeitem"),
    ).toHaveText(["src", "components", "WelcomeCard.tsx"])
    const diff = page
      .getByTestId("diff-file-src/components/WelcomeCard.tsx")
      .filter({ visible: true })
    await expect(diff.getByRole("row").filter({ hasText: "title =" })).toHaveText(
      /\+\s*title = "Hello Next\.js",$/,
    )
  })
})
