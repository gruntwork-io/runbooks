import fs from "node:fs"
import path from "node:path"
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

const PREVIEW = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "template-inline",
  "testdata",
  "preview",
)

const SENSITIVE_PATH = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "template-inline",
  "testdata",
  "sensitive-path",
)

test.describe("TemplateInline in the window", () => {
  test(
    "renders each file once trusted, again as the form's values change, and writes one only on Generate",
    { tag: "@packaged" },
    async ({ launch, userDataDir }) => {
      const { page } = await launch({ args: [PREVIEW] })
      await expectCleanRunbook(page)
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

test.describe("TemplateInline's path that reads a sensitive value, in the window", () => {
  test("shows a configuration error on a generated file's path that reads a sensitive field, fails Generate on one that reads an output a script marked sensitive and writes nothing, and writes a plain path, the values nowhere in the window", async ({
    launch,
    userDataDir,
  }) => {
    const FIELD = "Field-s3cr3t-6"
    const RUN = "Run-s3cr3t-5"
    const { app, page } = await launch({ args: [SENSITIVE_PATH] })
    await resizeMainWindow(app, WIDE_WINDOW.width, WIDE_WINDOW.height)
    await expect(page.locator("article.runbook")).toBeVisible()
    const misconfigured = {
      by_field: ["keys/{{ .inputs.Token }}.txt", ".inputs.Token"],
      by_derived: ["{{ .inputs.Shout }}.txt", ".inputs.Shout"],
    }
    for (const [id, parts] of Object.entries(misconfigured)) {
      const errors = page
        .locator(`#runbook-block-${id}`)
        .getByRole("list", { name: "Configuration errors" })
        .getByRole("listitem")
      await expect(errors).toHaveCount(1)
      for (const part of [...parts, "sensitive"]) await expect(errors).toContainText(part)
    }
    await expect(page.locator(".issues-errors")).toHaveText("2 errors")

    await trust(page)
    const mint = page.locator("#runbook-block-mint")
    await mint.getByRole("button", { name: "Run" }).click()
    await expect(mint).toHaveAttribute("data-status", "Done")
    const byRun = page.locator("#runbook-block-by_run")
    await byRun.getByRole("button", { name: "Generate" }).click()
    await expect(byRun).toHaveAttribute("data-status", "Failed")
    for (const part of ["run/{{ .outputs.mint.key }}.txt", ".outputs.mint.key", "sensitive"])
      await expect(byRun).toContainText(part)
    await expect(page.getByRole("treeitem")).toHaveCount(0)
    expect(await pageHolds(page, RUN)).toBe(false)

    const form = page.locator("#runbook-block-form")
    await form.getByTestId("field-Token").locator("input").fill(FIELD)
    await form.getByTestId("field-Name").locator("input").fill("plain-name")
    await form.getByRole("button", { name: "Submit" }).click()
    await expect(form).toHaveAttribute("data-status", "Done")
    const byName = page.locator("#runbook-block-by_name")
    await byName.getByRole("button", { name: "Generate" }).click()
    await expect(byName).toHaveAttribute("data-status", "Done")
    expect(writtenNamed(userDataDir, "plain-name.txt")).toEqual([
      expect.stringMatching(
        /^v1[\\/]sessions[\\/]dirs[\\/][\w-]+[\\/]generated[\\/]named[\\/]plain-name\.txt$/,
      ),
    ])
    expect(await pageHolds(page, RUN)).toBe(false)
    expect(await pageHolds(page, FIELD, "#runbook-block-form")).toBe(false)
  })
})
