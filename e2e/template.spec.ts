import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  test,
  trust,
  INSECURE_SESSION_KEY,
  filesNamed,
  pageHolds,
  WIDE_WINDOW,
  writtenNamed,
} from "./fixtures.ts"
import { resizeMainWindow } from "./main-process.ts"

const GENERATE = path.join(import.meta.dirname, "..", "blocks", "template", "testdata", "generate")
const CLONED = path.join(import.meta.dirname, "..", "blocks", "template", "testdata", "cloned")
const SENSITIVE_NAMES = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "template",
  "testdata",
  "sensitive-names",
)
const SENSITIVE_OUTPUT_NAMES = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "template",
  "testdata",
  "sensitive-output-names",
)

test.describe("Template in the window", () => {
  test(
    "shows the template's variables as its form, and renders them into the generated folder on Generate, not before",
    { tag: "@packaged" },
    async ({ launch, userDataDir }) => {
      const { page } = await launch({ args: [GENERATE] })
      await expectCleanRunbook(page)
      const vpc = page.locator("#runbook-block-vpc")
      await trust(page)

      const name = vpc.getByRole("textbox", { name: "Vpc Name" })
      await expect(name).toHaveValue("main")
      await expect(vpc.getByRole("textbox", { name: "Cidr Block" })).toHaveValue("10.0.0.0/16")
      await name.fill("edge")
      await expect(vpc).toHaveAttribute("data-status", "Idle")
      expect(filesNamed(userDataDir, "main.tf")).toEqual([])

      await vpc.getByRole("button", { name: "Generate" }).click()
      await expect(vpc).toHaveAttribute("data-status", "Done")
      await expect(vpc).toHaveAttribute("data-outcome", "success")
      const written = writtenNamed(userDataDir, "main.tf")
      expect(written).toEqual([
        expect.stringMatching(/^v1\/sessions\/dirs\/[\w-]+\/generated\/main\.tf$/),
      ])
      const generated = path.join(userDataDir, path.dirname(written[0]!))
      expect(fs.readFileSync(path.join(generated, "main.tf"), "utf8")).toContain(
        'Name        = "edge"',
      )
      expect(fs.readFileSync(path.join(generated, "README.md"), "utf8")).toBe(
        "# edge\n\nA VPC for dev, on 10.0.0.0/16.\n",
      )
      expect(fs.readdirSync(generated).sort()).toEqual(["README.md", "main.tf"])
    },
  )

  test("once generated, a changed input writes its files at once, and removes a file the template no longer gives, as auto-accept is on by default", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const runbook = testInfo.outputPath("generate")
    fs.cpSync(GENERATE, runbook, { recursive: true })
    fs.writeFileSync(
      path.join(runbook, "templates", "vpc", "{{ .Environment }}.tfvars"),
      'environment = "{{ .Environment }}"\n',
    )
    const { page } = await launch({ args: [runbook] })
    await expectCleanRunbook(page)
    const vpc = page.locator("#runbook-block-vpc")
    await trust(page)
    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    const wrote = vpc.getByRole("region", { name: "What the block wrote" })
    await expect(wrote.getByRole("status")).toHaveText(["Wrote 3 filesChanged files"])
    await expect(vpc.getByRole("button", { name: "Update" })).toHaveCount(0)
    const [written] = writtenNamed(userDataDir, "main.tf")
    const main = path.join(userDataDir, written!)
    const generated = path.dirname(main)

    await vpc.getByRole("textbox", { name: "Vpc Name" }).fill("edge")
    await expect.poll(() => fs.readFileSync(main, "utf8")).toContain('Name        = "edge"')
    await expect(wrote.getByRole("status")).toHaveText(["Wrote 2 filesChanged files"])
    await expect(vpc.getByRole("button", { name: "Accept all" })).toHaveCount(0)

    await vpc.getByRole("combobox", { name: "Environment" }).selectOption("prod")
    await expect
      .poll(() => fs.readdirSync(generated).sort())
      .toEqual(["README.md", "main.tf", "prod.tfvars"])
    expect(fs.readFileSync(path.join(generated, "prod.tfvars"), "utf8")).toBe(
      'environment = "prod"\n',
    )
    await expect(wrote.getByRole("status")).toHaveText(["Wrote 3 files · removed 1Changed files"])
    await expect(vpc.getByRole("button", { name: "Accept all" })).toHaveCount(0)
  })

  test("takes every letter typed while it writes the changes by itself, and ends with the whole word written", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const runbook = testInfo.outputPath("many-files")
    fs.cpSync(GENERATE, runbook, { recursive: true })
    for (let file = 0; file < 150; file++)
      fs.writeFileSync(
        path.join(runbook, "templates", "vpc", `subnet-${file}.tf`),
        "# {{ .VpcName }}\n",
      )
    const { page } = await launch({ args: [runbook] })
    await expectCleanRunbook(page)
    const vpc = page.locator("#runbook-block-vpc")
    await trust(page)
    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-outcome", "success", { timeout: 20_000 })
    const name = vpc.getByRole("textbox", { name: "Vpc Name" })
    await name.fill("")
    await name.evaluate((box) => {
      const block = box.closest<HTMLElement>("[data-status]")!
      const seen: { status: string | undefined; letters: number }[] = []
      Object.assign(globalThis, { seen })
      new MutationObserver(() => {
        const letters = (box as HTMLInputElement).value.length
        seen.push({ status: block.dataset["status"], letters })
      }).observe(block, { attributeFilter: ["data-status"] })
    })

    const [start, rest] = ["production-network", "-of-the-platform-team"]
    const word = `${start}${rest}`
    await name.pressSequentially(start)
    await vpc.and(page.locator('[data-status="Running"]')).waitFor()
    await name.pressSequentially(rest, { delay: 40 })
    await expect(name).toHaveValue(word)
    const main = path.join(userDataDir, writtenNamed(userDataDir, "main.tf")[0]!)
    await expect
      .poll(() => fs.readFileSync(main, "utf8"), { timeout: 20_000 })
      .toContain(`Name        = "${word}"`)
    await expect(vpc).toHaveAttribute("data-outcome", "success", { timeout: 20_000 })
    await expect(name).toHaveValue(word)
    const seen = await page.evaluate(
      () => (globalThis as unknown as { seen: { status: string; letters: number }[] }).seen,
    )
    const typedAcross = seen.some(
      ({ status, letters }, at) => status === "Running" && (seen[at + 1]?.letters ?? 0) > letters,
    )
    expect(typedAcross, `letters typed across a run: ${JSON.stringify(seen)}`).toBe(true)
  })

  test("with auto-accept off, a changed input waits: the block says so, the Pending tab shows what it would write, and Accept all writes it", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [GENERATE] })
    await expectCleanRunbook(page)
    const vpc = page.locator("#runbook-block-vpc")
    await trust(page)
    await page.getByRole("button", { name: "Menu" }).click()
    const autoAccept = page.getByRole("menuitemcheckbox", { name: "Auto-accept" })
    await expect(autoAccept).toBeChecked()
    await autoAccept.click()
    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    const [written] = writtenNamed(userDataDir, "main.tf")
    const main = path.join(userDataDir, written!)

    await vpc.getByRole("textbox", { name: "Vpc Name" }).fill("edge")
    const waits = vpc.locator('.block-written-row[data-tone="waits"]')
    await expect(waits).toHaveText("2 changes wait: Auto-accept is off.Accept all")
    const files = page.getByRole("complementary", { name: "Files" })
    await files.getByRole("button", { name: /^Pending/ }).click()
    const pending = files.getByRole("region", { name: /^Pending in / })
    await expect(pending.locator(".pending-why")).toHaveText(
      "Auto-accept is off, so the template's changes wait for you.Accept all",
    )
    const mainTf = pending.getByTestId("pending-file-vpc-main.tf")
    await expect(mainTf.locator('tr[data-kind="addition"] .files-diff-text')).toHaveText([
      /^ *Name *= "edge"$/,
    ])
    await expect(mainTf.locator('tr[data-kind="deletion"] .files-diff-text')).toHaveText([
      /^ *Name *= "main"$/,
    ])
    expect(fs.readFileSync(main, "utf8")).toContain('Name        = "main"')

    await vpc.getByRole("button", { name: "Accept all" }).click()
    await expect(waits).toHaveCount(0)
    await expect(files.getByRole("status")).toHaveText(
      "Nothing waits. Changes a block has not written yet, and files held for you, appear here.",
    )
    await expect.poll(() => fs.readFileSync(main, "utf8")).toContain('Name        = "edge"')
  })

  test("writes nothing when a session it generated in comes back", async ({
    launch,
    userDataDir,
  }) => {
    const first = await launch({ args: [GENERATE], env: INSECURE_SESSION_KEY })
    const vpc = first.page.locator("#runbook-block-vpc")
    await trust(first.page)
    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-status", "Done")
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    const [written] = writtenNamed(userDataDir, "main.tf")
    const main = path.join(userDataDir, written!)
    fs.writeFileSync(main, "edited by hand\n")
    await first.app.close()

    const second = await launch({ args: [GENERATE], env: INSECURE_SESSION_KEY })
    await expect(second.page.locator("#runbook-block-vpc")).toHaveAttribute("data-status", "Done")
    await expect(second.page.locator("#runbook-block-vpc")).toHaveAttribute(
      "data-outcome",
      "success",
    )
    expect(fs.readFileSync(main, "utf8")).toBe("edited by hand\n")
  })

  test("shows a variable the form it reads has as that form's, read-only, and generates with the form's submitted value", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const runbook = testInfo.outputPath("inherited", "runbook.mdx")
    const template = path.join(path.dirname(runbook), "templates", "app")
    fs.mkdirSync(template, { recursive: true })
    fs.writeFileSync(
      runbook,
      [
        "# Inherited",
        "",
        '<Inputs id="env">',
        "```yaml",
        "variables:",
        "  - name: Environment",
        "    type: string",
        "    default: prod",
        "```",
        "</Inputs>",
        "",
        '<Template id="app" path="templates/app" inputsId="env" />',
        "",
      ].join("\n"),
    )
    fs.writeFileSync(
      path.join(template, "boilerplate.yml"),
      [
        "variables:",
        "  - name: Environment",
        "    type: string",
        "    default: dev",
        "  - name: Name",
        "    type: string",
        "    default: app",
        "",
      ].join("\n"),
    )
    fs.writeFileSync(path.join(template, "app.txt"), "{{ .Name }} in {{ .Environment }}\n")

    const { page } = await launch({ args: [runbook] })
    await trust(page)
    const app = page.locator("#runbook-block-app")
    const environment = app.getByRole("textbox", { name: "Environment (inherited)" })
    await expect(environment).toHaveValue("prod")
    await expect(environment).not.toBeEditable()
    await expect(app.getByRole("textbox", { name: "Name", exact: true })).toBeEditable()

    const env = page.locator("#runbook-block-env")
    await env.getByRole("textbox", { name: "Environment" }).fill("staging")
    await env.getByRole("button", { name: "Submit" }).click()
    await expect(environment).toHaveValue("staging")

    await app.getByRole("button", { name: "Generate" }).click()
    await expect(app).toHaveAttribute("data-status", "Done")
    await expect(app).toHaveAttribute("data-outcome", "success")
    const written = writtenNamed(userDataDir, "app.txt")
    expect(written).toEqual([
      expect.stringMatching(/^v1\/sessions\/dirs\/[\w-]+\/generated\/app\.txt$/),
    ])
    expect(fs.readFileSync(path.join(userDataDir, written[0]!), "utf8")).toBe("app in staging\n")
  })

  test("waits for the block whose output a file's name reads, then generates a file of that name", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const runbook = testInfo.outputPath("named", "runbook.mdx")
    const template = path.join(path.dirname(runbook), "templates", "app")
    fs.mkdirSync(template, { recursive: true })
    fs.writeFileSync(
      runbook,
      [
        "# Named",
        "",
        `<Command id="account" outputs={["region"]} command={\`echo "region=us-east-1" >> "$RUNBOOK_OUTPUT"\`} />`,
        "",
        '<Template id="app" path="templates/app" />',
        "",
      ].join("\n"),
    )
    fs.writeFileSync(path.join(template, "boilerplate.yml"), "variables: []\n")
    fs.writeFileSync(path.join(template, "{{ .outputs.account.region }}.tf"), "plain\n")

    const { page } = await launch({ args: [runbook] })
    await expectCleanRunbook(page)
    await trust(page)
    const account = page.locator("#runbook-block-account")
    const app = page.locator("#runbook-block-app")
    await expect(app.getByText("Waiting for:")).toBeVisible()
    await expect(app.getByRole("button", { name: "Generate" })).toBeDisabled()
    expect(writtenNamed(userDataDir, "us-east-1.tf")).toEqual([])

    await account.getByRole("button", { name: "Run" }).click()
    await expect(account).toHaveAttribute("data-status", "Done")
    await expect(app).toHaveAttribute("data-status", "Idle")
    await app.getByRole("button", { name: "Generate" }).click()
    await expect(app).toHaveAttribute("data-status", "Done")
    await expect(app).toHaveAttribute("data-outcome", "success")
    const written = writtenNamed(userDataDir, "us-east-1.tf")
    expect(written).toEqual([
      expect.stringMatching(/^v1\/sessions\/dirs\/[\w-]+\/generated\/us-east-1\.tf$/),
    ])
    expect(fs.readFileSync(path.join(userDataDir, written[0]!), "utf8")).toBe("plain\n")
  })
})

test.describe("Template's names that read a sensitive value, in the window", () => {
  const generatedFiles = (userDataDir: string, one: string) => {
    const [written] = writtenNamed(userDataDir, one)
    if (written === undefined) return []
    const folder = path.join(userDataDir, path.dirname(written))
    return fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)))
      .sort()
  }

  const generate = async (page: Page, id: string, outcome: "Done" | "Failed") => {
    const block = page.locator(`#runbook-block-${id}`)
    await block.getByRole("button", { name: "Generate" }).click()
    await expect(block).toHaveAttribute("data-status", outcome)
    return block
  }

  test("shows a configuration error on each Template whose name reads a sensitive field, naming the name, its template and the field, and generates each plain name", async ({
    launch,
    userDataDir,
  }) => {
    const TOKEN = "Field-s3cr3t-2"
    const { app, page } = await launch({ args: [SENSITIVE_NAMES] })
    await resizeMainWindow(app, WIDE_WINDOW.width, WIDE_WINDOW.height)
    await expect(page.locator("article.runbook")).toBeVisible()
    const misconfigured = {
      own_file: ["{{ .Token }}.txt", ".Token", "templates/own_file"],
      field_folder: ["{{ .Token }}/inner.txt", ".Token", "templates/field_folder"],
      derived_part: ["app-{{ .Shout }}.txt", ".Shout", "templates/derived_part"],
      field_nested: ["keys/deep/{{ .Token }}/a.txt", ".Token", "templates/field_nested"],
      own_output_folder: ["{{ .Token }}", ".Token", "templates/own_output_folder"],
      own_each: ["{{ .__each__ }}", "Keys", "templates/own_each"],
      dyn_url: ["{{ .Token }}.txt", ".Token", "shared", "{{ templateFolder }}/../../{{ .Kind }}"],
    }
    for (const [id, parts] of Object.entries(misconfigured)) {
      const errors = page
        .locator(`#runbook-block-${id}`)
        .getByRole("list", { name: "Configuration errors" })
        .getByRole("listitem")
      await expect(errors).toHaveCount(1)
      for (const part of [...parts, "sensitive"]) await expect(errors).toContainText(part)
    }
    await expect(page.locator(".issues-errors")).toHaveText("7 errors")

    await trust(page)
    const cfg = page.locator("#runbook-block-cfg")
    await cfg.getByTestId("field-Token").locator("input").fill(TOKEN)
    await cfg.getByTestId("field-Plain").locator("input").fill("plain-value")
    await cfg.getByRole("button", { name: "Submit" }).click()
    await expect(cfg).toHaveAttribute("data-status", "Done")
    await page
      .locator("#runbook-block-plain_own")
      .getByTestId("field-Name")
      .locator("input")
      .fill("own-plain")
    for (const id of [
      "plain_file",
      "plain_part",
      "plain_folder",
      "plain_nested",
      "plain_output_folder",
      "plain_derived",
      "plain_own",
      "dyn_open",
    ])
      await expect(await generate(page, id, "Done")).toHaveAttribute("data-outcome", "success")

    expect(generatedFiles(userDataDir, "a-plain_file.txt")).toEqual(
      [
        "a-dyn_open.txt",
        "open-dyn/open-name.txt",
        "open-lit/open-name.txt",
        "a-plain_derived.txt",
        "a-plain_file.txt",
        "a-plain_folder.txt",
        "a-plain_nested.txt",
        "a-plain_output_folder.txt",
        "a-plain_own.txt",
        "a-plain_part.txt",
        "app-plain-value.txt",
        "keys/deep/plain-value/a.txt",
        "loud-PLAIN-VALUE.txt",
        "out-plain-value/d.txt",
        "own-own-plain.txt",
        "plain-value.txt",
        "plain-value/inner.txt",
      ].sort(),
    )
    expect(await pageHolds(page, TOKEN, "#runbook-block-cfg")).toBe(false)
  })

  test("fails Generate on each Template whose name reads an output a script marked sensitive, naming the name, its template and the output, and writes nothing, the value nowhere in the window", async ({
    launch,
    userDataDir,
  }) => {
    const VALUE = "Run-s3cr3t-4"
    const { app, page } = await launch({ args: [SENSITIVE_OUTPUT_NAMES] })
    await resizeMainWindow(app, WIDE_WINDOW.width, WIDE_WINDOW.height)
    await expectCleanRunbook(page)
    await trust(page)
    const mint = page.locator("#runbook-block-mint")
    await mint.getByRole("button", { name: "Run" }).click()
    await expect(mint).toHaveAttribute("data-status", "Done")

    const READ = "{{ .outputs.mint.key }}"
    const refused = {
      run_file: `${READ}.txt`,
      run_part: `app-${READ}.txt`,
      run_folder: `${READ}/inner.txt`,
      run_nested: `keys/deep/${READ}/a.txt`,
      run_output_folder: READ,
    }
    for (const [id, written] of Object.entries(refused)) {
      const block = await generate(page, id, "Failed")
      for (const part of [written, `templates/${id}`, ".outputs.mint.key", "sensitive"])
        await expect(block).toContainText(part)
    }
    await expect(page.getByRole("treeitem")).toHaveCount(0)
    expect(writtenNamed(userDataDir, "a-run_file.txt")).toEqual([])
    expect(await pageHolds(page, VALUE)).toBe(false)

    await expect(await generate(page, "plain_output", "Done")).toHaveAttribute(
      "data-outcome",
      "success",
    )
    await expect(page.getByRole("treeitem", { name: "open-value.txt", exact: true })).toBeVisible()
    expect(generatedFiles(userDataDir, "a-plain_output.txt")).toEqual([
      "a-plain_output.txt",
      "open-value.txt",
    ])
    expect(await pageHolds(page, VALUE)).toBe(false)
  })

  test("shows a configuration error on a Template whose dependency is in a repository the page clones", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [CLONED] })
    const errors = page
      .locator("#runbook-block-live")
      .getByRole("list", { name: "Configuration errors" })
      .getByRole("listitem")
    await expect(errors).toHaveCount(1)
    await expect(errors).toContainText(
      'which is in the repository <GitClone id="clone-catalog"> makes',
    )
  })
})
