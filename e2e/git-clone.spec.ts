/**
 * GitClone in the window, end to end: its end-to-end, existing-folder and
 * untrusted-folders test runbooks (blocks/git-clone/testdata) opened in
 * place and trusted through the trust prompt, then run in the window as
 * their runbook_test.yml runs them, with a real git and no network: each
 * repository is made in the session's working folder by the runbook's own
 * Commands. The trust prompt's words for a GitClone; the form and its
 * folded settings; the run button's words for each source, and the
 * buttons after a run; each block's status, log and outputs as the window
 * shows them; a block that names the clone in `repository`; a local
 * checkout; what a clone into a folder already there asks, and each
 * answer; and the two folders whose own config no git the block runs may
 * obey.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "git-clone", "testdata", name)

/** Every output name a GitClone gives, in the order the window lists them. */
const OUTPUT_NAMES = ["clone_path", "repo_owner", "repo_name", "org_id", "repo_id"]

test.describe("GitClone in the window", () => {
  test("runs end-to-end's clones with Clone, and its local checkout with Use This Repo: a clone, a block in it, a sparse clone, a local checkout and a failed clone", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const origin = page.locator("#runbook-block-origin")
    const clone = page.locator("#runbook-block-clone")
    const after = page.locator("#runbook-block-after")
    const vpc = page.locator("#runbook-block-vpc")
    const sparse = page.locator("#runbook-block-sparse")
    const checkout = page.locator("#runbook-block-checkout")
    const missing = page.locator("#runbook-block-missing")

    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await expect(prompt.getByRole("listitem").filter({ hasText: "<GitClone> clone" })).toHaveText(
      "<GitClone> clone (Clone the infrastructure repository) may run commands and scripts on this computer, connect over the network and clone and change git repositories.",
    )
    await trust(page)

    // The form: the source and the URL, then the folded settings.
    await expect(clone.locator(".form-label")).toHaveText(["Source*", "Git URL*"])
    await expect(clone.getByRole("combobox", { name: "Source" })).toHaveValue("clone")
    await expect(clone.getByRole("textbox", { name: "Git URL" })).toHaveValue(
      "https://git.example.com/acme/infra.git",
    )
    await expect(clone.getByRole("button", { name: "Additional Settings" })).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    // clone takes origin's variables, so it waits for origin.
    await expect(clone.getByText("Waiting for:")).toBeVisible()

    await origin.getByRole("button", { name: "Run", exact: true }).click()
    await expect(origin).toHaveAttribute("data-status", "Done")
    await expect(origin).toHaveAttribute("data-outcome", "success")

    // The button says what the form's source picks, as the person switches it.
    const source = clone.getByRole("combobox", { name: "Source" })
    await source.selectOption("local")
    await clone.getByRole("textbox", { name: "Local Checkout" }).fill("infra")
    await expect(clone.getByRole("button", { name: "Use This Repo", exact: true })).toBeVisible()
    await source.selectOption("clone")
    await expect(clone.getByRole("button", { name: "Use This Repo", exact: true })).toHaveCount(0)

    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(clone).toHaveAttribute("data-status", "Done")
    await expect(clone).toHaveAttribute("data-outcome", "success")
    await expect(clone.getByLabel("Log")).toContainText("Cloning into")
    await expect(clone.getByLabel("Log")).toContainText("Clone complete: 3 files.")
    // After a run: the run button again, and Reset, in place of today's Clone again.
    await expect(clone.getByRole("button", { name: "Clone", exact: true })).toBeVisible()
    await expect(clone.getByRole("button", { name: "Reset", exact: true })).toBeVisible()
    await expect(clone.getByLabel("Outputs").locator("dt")).toHaveText(OUTPUT_NAMES)
    await expect(clone.getByLabel("Outputs").locator("dd")).toHaveText([
      /\/infra$/,
      "acme",
      "infra",
      "",
      "",
    ])

    await after.getByRole("button", { name: "Run", exact: true }).click()
    await expect(after).toHaveAttribute("data-status", "Done")
    await expect(after).toHaveAttribute("data-outcome", "success")

    // The folded settings, opened.
    await clone.getByRole("button", { name: "Additional Settings" }).click()
    await expect(clone.locator(".form-label")).toHaveText([
      "Source*",
      "Git URL*",
      "Ref",
      "Repo Path",
      "Local Path",
      "Adopt Checkout",
    ])

    await vpc.getByRole("button", { name: "Additional Settings" }).click()
    await expect(vpc.getByRole("textbox", { name: "Repo Path" })).toHaveValue("modules/vpc")
    await expect(vpc.getByRole("textbox", { name: "Local Path" })).toHaveValue("infra-vpc")
    await vpc.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(vpc).toHaveAttribute("data-status", "Done")
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    await sparse.getByRole("button", { name: "Run", exact: true }).click()
    await expect(sparse).toHaveAttribute("data-status", "Done")
    await expect(sparse).toHaveAttribute("data-outcome", "success")

    // The local source asks for the checkout only.
    await expect(checkout.locator(".form-label")).toHaveText(["Source*", "Local Checkout*"])
    await expect(checkout.getByRole("textbox", { name: "Local Checkout" })).toHaveValue("infra")
    // Its button says so: today's Use This Repo.
    await expect(checkout.getByRole("button", { name: "Clone", exact: true })).toHaveCount(0)
    await checkout.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(checkout).toHaveAttribute("data-status", "Done")
    await expect(checkout).toHaveAttribute("data-outcome", "success")
    await expect(checkout.getByLabel("Log")).toContainText(
      "from https://git.example.com/acme/infra.git.",
    )
    await expect(checkout.getByLabel("Outputs").locator("dd")).toHaveText([
      /\/infra$/,
      "acme",
      "infra",
      "",
      "",
    ])

    await missing.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(missing.locator(".block-status")).toContainText(
      "Failed: git could not clone https://git.example.com/acme/missing.git (exit 128)",
    )
    await expect(missing.getByLabel("Outputs")).toHaveCount(0)
  })

  test("runs existing-folder: a clone into its folder already there asks first; Cancel leaves the folder, Use existing keeps its marker file and gives the outputs, and Delete & Clone clones fresh", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("existing-folder")] })
    await expectCleanRunbook(page)
    const origin = page.locator("#runbook-block-origin")
    const clone = page.locator("#runbook-block-clone")
    const mark = page.locator("#runbook-block-mark")
    const again = page.locator("#runbook-block-again")
    await trust(page)

    for (const [block, run] of [
      [origin, "Run"],
      [clone, "Clone"],
      [mark, "Run"],
    ] as const) {
      await block.getByRole("button", { name: run, exact: true }).click()
      await expect(block).toHaveAttribute("data-status", "Done")
      await expect(block).toHaveAttribute("data-outcome", "success")
    }
    const folder = (await clone.getByLabel("Outputs").locator("dd").first().textContent()) ?? ""
    expect(folder).toMatch(/\/infra$/)
    const marker = path.join(folder, "marker.txt")
    expect(fs.readFileSync(marker, "utf8")).toBe("kept\n")

    // A second clone into the same folder: the block asks first, and runs nothing.
    await again.getByRole("button", { name: "Clone", exact: true }).click()
    const question = again.getByRole("region", { name: "A folder already there" })
    await expect(question.locator("strong")).toHaveText("The folder is already there")
    await expect(question.locator("code")).toHaveText(folder)
    await expect(question.getByRole("button")).toHaveText([
      "Delete & Clone",
      "Use existing",
      "Cancel",
    ])
    await expect(again).toHaveAttribute("data-status", "Idle")

    // Cancel: the folder, and the block, as they were.
    await question.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(question).toHaveCount(0)
    await expect(again).toHaveAttribute("data-status", "Idle")
    await expect(again.getByRole("button", { name: "Clone", exact: true })).toBeVisible()
    expect(fs.readFileSync(marker, "utf8")).toBe("kept\n")

    // Use existing: the folder as it is, marker and all, with a clone's outputs.
    await again.getByRole("button", { name: "Clone", exact: true }).click()
    await question.getByRole("button", { name: "Use existing", exact: true }).click()
    await expect(again).toHaveAttribute("data-status", "Done")
    await expect(again).toHaveAttribute("data-outcome", "success")
    await expect(again.getByLabel("Log")).toContainText(
      "from https://git.example.com/acme/infra.git, as it is: nothing is fetched or checked out.",
    )
    await expect(again.getByLabel("Outputs").locator("dd")).toHaveText([
      folder,
      "acme",
      "infra",
      "",
      "",
    ])
    expect(fs.readFileSync(marker, "utf8")).toBe("kept\n")

    // Delete & Clone: asked again, as the folder is still there, then a fresh clone, with no marker.
    await again.getByRole("button", { name: "Clone", exact: true }).click()
    await question.getByRole("button", { name: "Delete & Clone", exact: true }).click()
    await expect(again.getByLabel("Log")).toContainText("Clone complete: 1 file.")
    await expect(again).toHaveAttribute("data-status", "Done")
    await expect(again).toHaveAttribute("data-outcome", "success")
    expect(fs.existsSync(marker)).toBe(false)
    expect(fs.readFileSync(path.join(folder, "main.tf"), "utf8")).toBe("root\n")
  })

  test("runs untrusted-folders: a checkout's own fsmonitor command doesn't run, and a folder of repository files isn't taken for a checkout", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [testdata("untrusted-folders")] })
    await expectCleanRunbook(page)
    const plant = page.locator("#runbook-block-plant")
    const planted = page.locator("#runbook-block-planted")
    const files = page.locator("#runbook-block-files")
    await trust(page)

    await plant.getByRole("button", { name: "Run", exact: true }).click()
    await expect(plant).toHaveAttribute("data-status", "Done")
    await expect(plant).toHaveAttribute("data-outcome", "success")

    await planted.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(planted).toHaveAttribute("data-status", "Done")
    await expect(planted).toHaveAttribute("data-outcome", "success")
    await expect(planted.getByLabel("Log")).toContainText(": 1 file, which has no remote.")
    const ran = fs
      .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
      .filter((file) => path.basename(file) === "fsmonitor-ran")
    expect(ran).toEqual([])

    await files.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(files.locator(".block-status")).toHaveText(
      "Failed: files is not a git checkout: git finds no repository there.",
    )
  })
})
