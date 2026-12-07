/**
 * Template in the window, end to end: its test runbook
 * (blocks/template/testdata/generate) opened in place and trusted through
 * the trust prompt, its form filled in, and Generate clicked, with the
 * vendored boilerplate CLI rendering the files into the session's generated
 * folder. Nothing is written before the click, or when the session comes
 * back in a second start of the app. Once generated, a changed input shows
 * what Update would change, and only Update writes it. A variable the form
 * it reads (`inputsId`) has is that form's, read-only. A file named for a
 * block's output waits for that block to run.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const GENERATE = path.join(import.meta.dirname, "..", "blocks", "template", "testdata", "generate")

/**
 * Lets Linux's hardcoded key encrypt, where there is no secret service, as
 * saved-sessions.spec.ts does: without it the app saves no run there, so
 * none comes back. Other platforms ignore it.
 */
const INSECURE_KEY = { RUNBOOKS_TEST_INSECURE_SESSION_KEY: "1" }

/** Each file named `name` under the app's session folders, by its path from `userData`. */
const filesNamed = (userData: string, name: string) =>
  fs
    .readdirSync(userData, { recursive: true, encoding: "utf8" })
    .filter((file) => path.basename(file) === name)

/**
 * Each file named `name` in the sessions' own folders (`v1/sessions/dirs`),
 * by its path from `userData`: not in the renders of what Update would
 * write, which the engine keeps in the sessions' state folders once a
 * block has generated.
 */
const writtenNamed = (userData: string, name: string) =>
  filesNamed(userData, name).filter((file) =>
    file.startsWith(path.join("v1", "sessions", "dirs") + path.sep),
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

  test("once generated, a changed input shows what Update would change, writes nothing, and Update writes it", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [GENERATE] })
    await expectCleanRunbook(page)
    const vpc = page.locator("#runbook-block-vpc")
    await trust(page)
    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    const note = vpc.locator(".next-files-note")
    await expect(note).toHaveText(
      /^Nothing to update: the files in .+ are as it would write them\.$/,
    )
    await expect(vpc.getByRole("button", { name: "Update" })).toHaveCount(0)
    const [written] = writtenNamed(userDataDir, "main.tf")
    const main = path.join(userDataDir, written!)

    await vpc.getByRole("textbox", { name: "Vpc Name" }).fill("edge")
    const changes = vpc.getByRole("region", { name: "What Update would change" })
    await expect(changes.locator(".next-files-summary")).toHaveText(
      /^Update would change 2 files in .+:$/,
    )
    const mainTf = changes.getByTestId("next-file-main.tf")
    await expect(mainTf.locator('tr[data-kind="addition"] .files-diff-text')).toHaveText([
      /^ *Name *= "edge"$/,
    ])
    await expect(mainTf.locator('tr[data-kind="deletion"] .files-diff-text')).toHaveText([
      /^ *Name *= "main"$/,
    ])
    expect(fs.readFileSync(main, "utf8")).toContain('Name        = "main"')

    await vpc.getByRole("button", { name: "Update" }).click()
    await expect(note).toHaveText(/^Nothing to update: /)
    expect(fs.readFileSync(main, "utf8")).toContain('Name        = "edge"')
  })

  test("writes nothing when a session it generated in comes back", async ({
    launch,
    userDataDir,
  }) => {
    const first = await launch({ args: [GENERATE], env: INSECURE_KEY })
    const vpc = first.page.locator("#runbook-block-vpc")
    await trust(first.page)
    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-status", "Done")
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    const [written] = writtenNamed(userDataDir, "main.tf")
    const main = path.join(userDataDir, written!)
    fs.writeFileSync(main, "edited by hand\n")
    await first.app.close()

    const second = await launch({ args: [GENERATE], env: INSECURE_KEY })
    // The session comes back with its run, and the file as the person left it.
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
    // The form's default, not the template's, and no typing in it.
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
