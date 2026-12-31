import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust, filesNamed, writtenNamed } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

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

<GitHubPullRequest id="ghpr" title="Open a GitHub pull request" repository="infra" />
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
      await expect(
        page
          .getByRole("region", { name: "Open a GitHub pull request", exact: true })
          .getByRole("textbox", { name: "PR Title" }),
      ).toBeVisible()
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
      await service.getByRole("button", seenAs("Submit")).click()
      await expect(shown.locator(".truncate")).toHaveText("web.env")
      await expect(shown.getByLabel("File text", { exact: true })).toContainText("SERVICE_NAME=web")
      await expect(generated.locator(".truncate")).toHaveText("config/web.yaml")
      await expect(generated.getByLabel("File text", { exact: true })).not.toContainText(
        "public: true",
      )
      expect(filesNamed(userDataDir, "web.yaml")).toEqual([])
      expect(filesNamed(userDataDir, "web.env")).toEqual([])

      await generated.getByRole("button", seenAs("Generate")).click()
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
      await expect(vpc.getByRole("button", seenAs("Generate"))).toHaveCount(1)
      await vpc.getByRole("button", seenAs("Generate")).click()
      await expect(vpc).toHaveAttribute("data-status", "Done")
      await expect(vpc).toHaveAttribute("data-outcome", "success")
      const module = writtenNamed(userDataDir, "main.tf")[0]!
      expect(fs.readFileSync(path.join(userDataDir, module), "utf8")).toContain(
        'Name        = "main"',
      )

      await drawn("folder").getByRole("combobox", { name: "Folder" }).selectOption("templates")
      await expect(drawn("folder").getByRole("textbox", { name: "Path" })).toHaveValue("templates")
    },
  )
})
