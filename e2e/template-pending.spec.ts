import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import { expect, test, trust, writtenNamed } from "./fixtures.ts"

const runbookIn = (testInfo: TestInfo): string => {
  const runbook = testInfo.outputPath("pending", "runbook.mdx")
  const template = path.join(path.dirname(runbook), "templates", "vpc")
  fs.mkdirSync(template, { recursive: true })
  fs.writeFileSync(
    runbook,
    ["# Pending", "", '<Template id="vpc" path="templates/vpc" />', ""].join("\n"),
  )
  fs.writeFileSync(
    path.join(template, "boilerplate.yml"),
    [
      "variables:",
      "  - name: Name",
      "    default: main",
      "  - name: Env",
      "    default: dev",
      "",
    ].join("\n"),
  )
  fs.writeFileSync(path.join(template, "main.tf"), 'name = "{{ .Name }}"\n')
  fs.writeFileSync(path.join(template, "README.md"), "# {{ .Name }}\n")
  fs.writeFileSync(path.join(template, "{{ .Env }}.tfvars"), 'env = "{{ .Env }}"\n')
  return runbook
}

const generated = async (page: Page, userDataDir: string) => {
  const vpc = page.locator("#runbook-block-vpc")
  await trust(page)
  await vpc.getByRole("button", { name: "Generate" }).click()
  await expect(vpc).toHaveAttribute("data-outcome", "success")
  const [main] = writtenNamed(userDataDir, "main.tf")
  const folder = path.join(userDataDir, path.dirname(main!))
  const files = page.getByRole("complementary", { name: "Files" })
  return {
    vpc,
    files,
    at: (file: string) => path.join(folder, file),
    read: (file: string) =>
      fs.existsSync(path.join(folder, file))
        ? fs.readFileSync(path.join(folder, file), "utf8")
        : null,
    notice: (tone: string) => vpc.locator(`.block-written-row[data-tone="${tone}"]`),
    pendingTab: files.getByRole("button", { name: /^Pending/ }),
    entry: (file: string) => files.getByTestId(`pending-file-vpc-${file}`),
  }
}

test.describe("the Pending tab of a Template's next files", () => {
  test("holds a file the person changed under Ask me as a changed input writes the rest, and the block sends them to Pending, where Use the template's file writes it", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch({ args: [runbookIn(testInfo)], settings: { editedFiles: "ask" } })
    const shown = await generated(page, userDataDir)
    fs.writeFileSync(shown.at("main.tf"), 'name = "mine"\n')

    await shown.vpc.getByRole("textbox", { name: "Name" }).fill("edge")
    await expect.poll(() => shown.read("README.md")).toBe("# edge\n")
    await expect(shown.notice("held")).toHaveText(
      "1 file held: you changed it since the block wrote it.Review in Pending",
    )
    expect(shown.read("main.tf")).toBe('name = "mine"\n')
    await expect(shown.pendingTab.locator(".files-badge")).toHaveAttribute("data-tone", "held")
    await expect(shown.pendingTab.locator(".files-badge")).toHaveAttribute("title", "1 held")

    await shown.vpc.getByRole("button", { name: "Review in Pending" }).click()
    await expect(shown.pendingTab).toHaveAttribute("aria-pressed", "true")
    const main = shown.entry("main.tf")
    await expect(main.locator(".pending-file-note")).toHaveText("1 line differs.")
    await expect(main.locator('.pending-side[data-side="yours"] .pending-text')).toHaveText([
      'name = "mine"',
    ])
    await expect(main.locator('.pending-side[data-side="template"] .pending-text')).toHaveText([
      'name = "edge"',
    ])

    await main.getByRole("button", { name: "Use the template's file" }).click()
    await expect.poll(() => shown.read("main.tf")).toBe('name = "edge"\n')
    await expect(shown.notice("held")).toHaveCount(0)
    await expect(shown.files.getByRole("status")).toHaveText(
      "Nothing waits. Changes a block has not written yet, and files held for you, appear here.",
    )
  })

  test("keeps the person's file on Keep my file, and See them shows it kept among the generated files", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch({ args: [runbookIn(testInfo)], settings: { editedFiles: "ask" } })
    const shown = await generated(page, userDataDir)
    fs.writeFileSync(shown.at("main.tf"), 'name = "mine"\n')
    await shown.vpc.getByRole("textbox", { name: "Name" }).fill("edge")
    await shown.vpc.getByRole("button", { name: "Review in Pending" }).click()

    await shown.entry("main.tf").getByRole("button", { name: "Keep my file" }).click()
    await expect(shown.notice("kept")).toHaveText("Kept 1 file you changed.See them")
    expect(shown.read("main.tf")).toBe('name = "mine"\n')
    await shown.vpc.getByRole("button", { name: "See them" }).click()
    await expect(shown.files.getByRole("button", { name: "Generated files" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await expect(shown.files.locator("#kept-group-vpc .pending-file-note")).toHaveText([
      "Yours stays. The template's, not written:",
    ])
  })

  test("keeps every file the person changed under Always use mine, writing the rest, and says so in the block", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch({
      args: [runbookIn(testInfo)],
      settings: { editedFiles: "mine" },
    })
    const shown = await generated(page, userDataDir)
    fs.writeFileSync(shown.at("main.tf"), 'name = "mine"\n')

    await shown.vpc.getByRole("textbox", { name: "Name" }).fill("edge")
    await expect(shown.notice("kept")).toHaveText(
      "Kept 1 file you changed, as Always use mine says.See them",
    )
    await expect.poll(() => shown.read("README.md")).toBe("# edge\n")
    expect(shown.read("main.tf")).toBe('name = "mine"\n')
    await expect(shown.files.locator(".files-kept-count")).toHaveText("1 kept as you changed it")
  })

  test("says only what it kept when a change would write only files the person changed, never the last run's count", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch({
      args: [runbookIn(testInfo)],
      settings: { editedFiles: "mine" },
    })
    const shown = await generated(page, userDataDir)
    await expect(shown.vpc.locator(".block-written-row:not([data-tone])")).toHaveText(
      "Wrote 3 filesChanged files",
    )
    fs.writeFileSync(shown.at("main.tf"), 'name = "mine"\n')
    fs.writeFileSync(shown.at("README.md"), "# mine\n")

    await shown.vpc.getByRole("textbox", { name: "Name" }).fill("edge")
    await expect(shown.notice("kept")).toHaveText(
      "Kept 2 files you changed, as Always use mine says.See them",
    )
    await expect(shown.vpc.locator(".block-written-row:not([data-tone])")).toHaveText(
      "Kept 2 of yoursChanged files",
    )
    await expect(shown.files.locator(".files-kept-count")).toHaveText("2 kept as you changed them")
    expect([shown.read("main.tf"), shown.read("README.md")]).toEqual([
      'name = "mine"\n',
      "# mine\n",
    ])
  })

  test("holds a file the person changed that the template no longer makes, under Ask me, until Remove it, as the template does", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch({ args: [runbookIn(testInfo)], settings: { editedFiles: "ask" } })
    const shown = await generated(page, userDataDir)
    fs.writeFileSync(shown.at("dev.tfvars"), 'env = "mine"\n')

    await shown.vpc.getByRole("textbox", { name: "Env" }).fill("prod")
    await expect.poll(() => shown.read("prod.tfvars")).toBe('env = "prod"\n')
    await expect(shown.notice("held")).toHaveText(
      "1 file held: you changed it, and the template no longer makes it.Review in Pending",
    )
    await shown.vpc.getByRole("button", { name: "Review in Pending" }).click()
    const dev = shown.entry("dev.tfvars")
    await expect(dev.locator(".pending-file-note")).toHaveText(
      "You changed it, and the template no longer makes it.",
    )
    await expect(dev.locator(".pending-missing")).toHaveText(
      "The template's: no file. It no longer makes dev.tfvars, so using the template's removes it.",
    )
    await dev.getByRole("button", { name: "Remove it, as the template does" }).click()
    await expect.poll(() => shown.read("dev.tfvars")).toBeNull()
  })

  test("holds a file the person deleted under Ask me, with no side of theirs, until Use the template's file writes it again", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch({ args: [runbookIn(testInfo)], settings: { editedFiles: "ask" } })
    const shown = await generated(page, userDataDir)
    fs.unlinkSync(shown.at("main.tf"))

    await shown.vpc.getByRole("textbox", { name: "Name" }).fill("edge")
    await expect(shown.notice("held")).toHaveText(
      "1 file held: you deleted it since the block wrote it.Review in Pending",
    )
    await shown.vpc.getByRole("button", { name: "Review in Pending" }).click()
    const main = shown.entry("main.tf")
    await expect(main.locator(".pending-file-note")).toHaveText("You deleted it.")
    await expect(main.locator(".pending-missing")).toHaveText("Yours: no file. You deleted it.")
    await main.getByRole("button", { name: "Use the template's file" }).click()
    await expect.poll(() => shown.read("main.tf")).toBe('name = "edge"\n')
  })
})
