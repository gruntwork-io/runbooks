/**
 * TemplateInline in the window, end to end: its test runbook
 * (blocks/template-inline/testdata/preview) opened in place, each file
 * rendered by the vendored boilerplate WASM once trusted, again as the
 * form's values change, and written only by a click on Generate. A
 * template that never ends is stopped, and the next block's file, queued
 * behind it, still renders.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const PREVIEW = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "template-inline",
  "testdata",
  "preview",
)

/**
 * Lets Linux's hardcoded key encrypt, where there is no secret service, as
 * saved-sessions.spec.ts does: without it the app saves no session there,
 * so none comes back trusted. Other platforms ignore it.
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
        expect.stringMatching(/^v1\/sessions\/dirs\/[\w-]+\/generated\/config\/web\.yaml$/),
      ])
      expect(fs.readFileSync(path.join(userDataDir, written[0]!), "utf8")).toBe(
        "service:\n  name: web\n  port: 8080\n",
      )
      // The preview alone writes nothing.
      expect(filesNamed(userDataDir, "web.env")).toEqual([])
    },
  )

  // The renderer renders one template at a time. A preview's time limit
  // starts once its render has the renderer, so the second file, queued
  // behind the endless one, renders when that one is stopped.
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

  // Instruction mode shows no trust prompt, so a session trusted before is
  // the one whose files it shows.
  test("in instruction mode, shows a Generate's file above where to save it, and offers no Generate", async ({
    launch,
  }) => {
    const first = await launch({ args: [PREVIEW], env: INSECURE_KEY })
    await trust(first.page)
    const service = first.page.locator("#runbook-block-service")
    await service.getByRole("button", { name: "Submit" }).click()
    await expect(service).toHaveAttribute("data-status", "Done")
    await expect(service).toHaveAttribute("data-outcome", "success")
    await first.app.close()

    const { page } = await launch({
      args: [PREVIEW],
      env: INSECURE_KEY,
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

  // In a session never trusted, no file is drawn: the instruction gives the template.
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
    // The display says where its file renders, as no prompt on the page offers trust.
    const shown = page.locator("#runbook-block-env")
    await expect(shown).toContainText(
      "Instruction mode renders this file only in a session you trusted before.",
    )
    await expect(shown.getByLabel("File text", { exact: true })).toContainText(
      "SERVICE_NAME={{ .inputs.ServiceName }}",
    )
    await expect(shown).not.toContainText("Trust this runbook")
    await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
  })
})
