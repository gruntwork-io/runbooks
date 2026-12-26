import fs from "node:fs"
import path from "node:path"
import {
  expect,
  expectCleanRunbook,
  test,
  trust,
  INSECURE_SESSION_KEY,
  filesNamed,
  writtenNamed,
} from "./fixtures.ts"

const PREVIEW = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "template-inline",
  "testdata",
  "preview",
)

const TEMPLATES = path.join(PREVIEW, "../../../template/testdata/generate/templates")

const OTHER_BLOCKS = `
<Template id="vpc" path="templates/vpc" />

<DirPicker id="folder" title="Pick a folder" rootDir="." dirLabels={["Folder"]} />

<Command id="pick" outputs={["SIDE"]} command='echo "SIDE=left" >> "$RUNBOOK_OUTPUT"' />

<ShowWhen output="pick.SIDE" equals="left">

Shown until the side is another one.

</ShowWhen>

<GitClone id="infra" title="Use the checkout" prefilledRepoDir="infra" />

<GitPullRequest id="pr" title="Open a pull request" repository="infra" />

<GitLabMergeRequest id="mr" title="Open a merge request" repository="infra" />
`

test.describe("TemplateInline in the window", () => {
  test(
    "renders each file once trusted, again as the form's values change, and writes one only on Generate",
    { tag: "@packaged" },
    async ({ launch, userDataDir }, testInfo) => {
      const copy = testInfo.outputPath("preview")
      fs.cpSync(PREVIEW, copy, { recursive: true })
      fs.cpSync(TEMPLATES, path.join(copy, "templates"), { recursive: true })
      fs.appendFileSync(path.join(copy, "runbook.mdx"), OTHER_BLOCKS)
      const { page } = await launch({ args: [copy] })
      await expectCleanRunbook(page)
      const drawn = (id: string) => page.locator(`#runbook-block-${id}`)
      await expect(
        drawn("folder").getByText("Lists folders to pick from once you trust this runbook."),
      ).toBeVisible()
      await expect(drawn("pr").getByRole("textbox", { name: "PR Title" })).toBeVisible()
      await expect(drawn("mr").getByRole("textbox", { name: "MR Title" })).toBeVisible()
      await expect(page.getByText("Shown until the side is another one.")).toBeVisible()
      const [shown, generated] = [
        page.locator(".template-inline").first(),
        page.locator("#runbook-block-config"),
      ]
      await expect(shown).toHaveText("Trust this runbook to see this file rendered.")
      await expect(generated.locator(".template-inline")).toHaveText(
        "Trust this runbook to see this file rendered.",
      )
      await trust(page)

      await expect(shown.locator(".truncate")).toHaveText("api.env")
      await expect(shown.getByLabel("File text", { exact: true })).toContainText("SERVICE_NAME=api")
      await expect(generated.locator(".truncate")).toHaveText("config/api.yaml")
      await expect(generated.getByLabel("File text", { exact: true })).toContainText("public: true")

      const service = page.locator("#runbook-block-service")
      await service.getByRole("textbox", { name: "Service Name" }).fill("web")
      await service.getByRole("button", { name: "Submit" }).click()
      await expect(shown.locator(".truncate")).toHaveText("web.env")
      await expect(shown.getByLabel("File text", { exact: true })).toContainText("SERVICE_NAME=web")
      await expect(generated.locator(".truncate")).toHaveText("config/web.yaml")
      await expect(generated.getByLabel("File text", { exact: true })).not.toContainText(
        "public: true",
      )
      expect(filesNamed(userDataDir, "web.yaml")).toEqual([])
      expect(filesNamed(userDataDir, "web.env")).toEqual([])

      await generated.getByRole("button", { name: "Generate" }).click()
      await expect(generated).toHaveAttribute("data-status", "Done")
      await expect(generated).toHaveAttribute("data-outcome", "success")
      const written = writtenNamed(userDataDir, "web.yaml")
      expect(written).toEqual([
        expect.stringMatching(
          /^v1[\\/]sessions[\\/]dirs[\\/][\w-]+[\\/]generated[\\/]config[\\/]web\.yaml$/,
        ),
      ])
      expect(fs.readFileSync(path.join(userDataDir, written[0]!), "utf8")).toBe(
        "service:\n  name: web\n  port: 8080\n",
      )
      expect(filesNamed(userDataDir, "web.env")).toEqual([])

      const vpc = page.locator("#runbook-block-vpc")
      await expect(vpc.getByRole("button", { name: "Generate" })).toHaveCount(1)
      await vpc.getByRole("button", { name: "Generate" }).click()
      await expect(vpc).toHaveAttribute("data-status", "Done")
      await expect(vpc).toHaveAttribute("data-outcome", "success")
      const module = writtenNamed(userDataDir, "main.tf")[0]!
      expect(fs.readFileSync(path.join(userDataDir, module), "utf8")).toContain(
        'Name        = "main"',
      )
    },
  )

  test(
    "says a template that never ends took too long, and renders the file queued behind it",
    { tag: "@packaged" },
    async ({ launch }, testInfo) => {
      const runbook = testInfo.outputPath("endless", "runbook.mdx")
      fs.mkdirSync(path.dirname(runbook), { recursive: true })
      fs.writeFileSync(
        runbook,
        [
          "<TemplateInline>",
          "```text",
          "{{ range until 20000 }}{{ range until 20000 }}x{{ end }}{{ end }}",
          "```",
          "</TemplateInline>",
          "",
          '<TemplateInline outputPath="after.txt">',
          "```text",
          'still {{ "renders" }}',
          "```",
          "</TemplateInline>",
          "",
        ].join("\n"),
      )
      const { page } = await launch({ args: [runbook] })
      await trust(page)
      const [endless, after] = [
        page.locator(".template-inline").first(),
        page.locator(".template-inline").nth(1),
      ]
      await expect(endless).toContainText("Error: The template took too long to render.", {
        timeout: 15_000,
      })
      await expect(after.locator(".truncate")).toHaveText("after.txt")
      await expect(after.getByLabel("File text", { exact: true })).toContainText("still renders")
      await expect(after).not.toContainText("took too long")
    },
  )

  test("in instruction mode, shows a Generate's file above where to save it, and offers no Generate", async ({
    launch,
  }) => {
    const first = await launch({ args: [PREVIEW], env: INSECURE_SESSION_KEY })
    await trust(first.page)
    const service = first.page.locator("#runbook-block-service")
    await service.getByRole("button", { name: "Submit" }).click()
    await expect(service).toHaveAttribute("data-status", "Done")
    await expect(service).toHaveAttribute("data-outcome", "success")
    await first.app.close()

    const { page } = await launch({
      args: [PREVIEW],
      env: INSECURE_SESSION_KEY,
      settings: { instructionMode: true },
    })
    const generated = page.locator("#runbook-block-config")
    await expect(generated.locator(".truncate")).toHaveText("config/api.yaml")
    await expect(generated.getByLabel("File text", { exact: true })).toContainText("name: api")
    await expect(generated.locator(".block-instruction")).toHaveText(
      "Save the file above in your generated files folder, at the path its bar shows.",
    )
    await expect(generated.getByRole("button", { name: "Generate" })).toHaveCount(0)
  })

  test("in instruction mode, renders each file with the values typed in its form, though the mode offers no Submit", async ({
    launch,
  }) => {
    const first = await launch({ args: [PREVIEW], env: INSECURE_SESSION_KEY })
    await trust(first.page)
    await first.app.close()

    const { page } = await launch({
      args: [PREVIEW],
      env: INSECURE_SESSION_KEY,
      settings: { instructionMode: true },
    })
    const [shown, generated] = [
      page.locator(".template-inline").first(),
      page.locator("#runbook-block-config"),
    ]
    await expect(shown.locator(".truncate")).toHaveText("api.env")
    const service = page.locator("#runbook-block-service")
    await expect(service.getByRole("button", { name: "Submit" })).toHaveCount(0)
    await service.getByRole("textbox", { name: "Service Name" }).fill("web")
    await expect(shown.locator(".truncate")).toHaveText("web.env")
    await expect(shown.getByLabel("File text", { exact: true })).toContainText("SERVICE_NAME=web")
    await expect(generated.locator(".truncate")).toHaveText("config/web.yaml")
    await expect(generated.getByLabel("File text", { exact: true })).toContainText("name: web")
    await expect(generated.getByLabel("File text", { exact: true })).not.toContainText(
      "public: true",
    )
    await expect(service).not.toHaveAttribute("data-status", "Done")
  })

  test("in instruction mode, a session never trusted gives each block's template as written, and asks for no trust", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [PREVIEW], settings: { instructionMode: true } })
    const generated = page.locator("#runbook-block-config")
    const instruction = generated.locator(".block-instruction")
    await expect(instruction.locator("p")).toHaveText(
      "Save the template's file, filled in, in your generated files folder at config/{{ .inputs.ServiceName }}.yaml:",
    )
    await expect(instruction.locator("pre")).toContainText("name: {{ .inputs.ServiceName }}")
    await expect(generated.locator(".template-inline")).toHaveCount(0)
    await expect(generated.getByRole("button", { name: "Generate" })).toHaveCount(0)
    const shown = page.locator("#runbook-block-env")
    await expect(shown).toContainText(
      "Instruction mode renders this file only in a session you trusted before.",
    )
    await expect(shown.getByLabel("File text", { exact: true })).toContainText(
      "SERVICE_NAME={{ .inputs.ServiceName }}",
    )
    await expect(shown).not.toContainText("Trust this runbook")
    await expect(page.locator("#runbook-block-service")).toHaveAttribute("data-status", "Blocked")
    await expect(page.getByText("Nothing runs until you trust this runbook.")).toHaveCount(0)
    await expect(page.locator(".block-blockers")).toHaveCount(0)
    await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
  })
})
