/**
 * Template in the window, end to end: its test runbook
 * (blocks/template/testdata/generate) opened in place and trusted through
 * the trust prompt, its form filled in, and Generate clicked, with the
 * vendored boilerplate CLI rendering the files into the session's generated
 * folder. Nothing is written before the click, or when the session comes
 * back in a second start of the app. Once generated, a changed input shows
 * what Update would change, and only Update writes it.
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
 * Each file named `name` in the sessions' own folders (`v0/sessions/dirs`),
 * by its path from `userData`: not in the renders of what Update would
 * write, which the engine keeps in the sessions' state folders once a
 * block has generated.
 */
const writtenNamed = (userData: string, name: string) =>
  filesNamed(userData, name).filter((file) =>
    file.startsWith(path.join("v0", "sessions", "dirs") + path.sep),
  )

test.describe("Template in the window", () => {
  test("shows the template's variables as its form, and renders them into the generated folder on Generate, not before", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [GENERATE] })
    await expectCleanRunbook(page)
    const vpc = page.locator("#runbook-block-vpc")
    await trust(page)

    const name = vpc.getByRole("textbox", { name: "Vpc Name" })
    await expect(name).toHaveValue("main")
    await expect(vpc.getByRole("textbox", { name: "Cidr Block" })).toHaveValue("10.0.0.0/16")
    await name.fill("edge")
    await expect(vpc.locator(".block-status")).toHaveText("Ready")
    expect(filesNamed(userDataDir, "main.tf")).toEqual([])

    await vpc.getByRole("button", { name: "Generate" }).click()
    await expect(vpc).toHaveAttribute("data-status", "Done")
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    const written = writtenNamed(userDataDir, "main.tf")
    expect(written).toEqual([
      expect.stringMatching(/^v0\/sessions\/dirs\/[\w-]+\/generated\/main\.tf$/),
    ])
    const generated = path.join(userDataDir, path.dirname(written[0]!))
    expect(fs.readFileSync(path.join(generated, "main.tf"), "utf8")).toContain(
      'Name        = "edge"',
    )
    expect(fs.readFileSync(path.join(generated, "README.md"), "utf8")).toBe(
      "# edge\n\nA VPC for dev, on 10.0.0.0/16.\n",
    )
    expect(fs.readdirSync(generated).sort()).toEqual(["README.md", "main.tf"])
  })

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
})
