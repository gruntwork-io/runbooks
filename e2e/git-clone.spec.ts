/**
 * GitClone in the window, end to end: its end-to-end, existing-folder,
 * untrusted-folders and adopt test runbooks (blocks/git-clone/testdata) opened in
 * place and trusted through the trust prompt, then run in the window as
 * their runbook_test.yml runs them, with a real git and no network: each
 * repository is made in the session's working folder by the runbook's own
 * Commands. The trust prompt's words for a GitClone; the form and its
 * folded settings; the run button's words for each source, and the
 * buttons after a run; each block's status, log and outputs as the window
 * shows them; a block that names the clone in `repository`; a local
 * checkout; what a clone into a folder already there asks, and each
 * answer; the two folders whose own config no git the block runs may
 * obey; a checkout outside the working folder, adopted by its full
 * path, which this file makes; and Browse… beside the checkout fields,
 * over a folder dialog main is made to answer.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "git-clone", "testdata", name)

/**
 * Makes the OS's open dialog, which can't be driven, pick `picked` at each
 * Browse… from now on, and keep what main showed it with (`dialogShown`).
 */
const dialogPicks = (app: ElectronApplication, picked: string) =>
  runInMain(
    app,
    ({ dialog }, folder) => {
      const shown: Array<unknown> = []
      Object.assign(globalThis, { dialogShown: shown })
      dialog.showOpenDialog = (async (_window: unknown, options: unknown) => {
        shown.push(options)
        return { canceled: false, filePaths: [folder] }
      }) as never
    },
    picked,
  )

/** The options main showed the dialog with, at each Browse… since `dialogPicks`. */
const dialogShown = (app: ElectronApplication) =>
  readFromMain(app, () => Reflect.get(globalThis, "dialogShown") as unknown, undefined)

/**
 * The clone's folder, whole: `block`'s clone_path, which the window shows
 * from `session`, as today's, with the whole path on hover.
 */
async function clonePathOf(block: Locator): Promise<string> {
  const value = block.getByLabel("Outputs", { exact: true }).locator(".block-output-value").first()
  await expect(value).toHaveText(/^session\//)
  return (await value.getAttribute("title")) ?? ""
}

/**
 * Every output name these GitClones give, in the order the window lists them: GitHub's ids,
 * `org_id` and `repo_id`, only after a lookup, which a clone of git.example.com has none for.
 */
const OUTPUT_NAMES = ["clone_path", "repo_owner", "repo_name"]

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
    // One row for the runbook's four GitClones: no other tag may do just what they may.
    await expect(prompt.getByRole("listitem").filter({ hasText: "<GitClone>" })).toHaveText(
      "<GitClone> may run commands and scripts on this computer, clone and change git repositories, connect over the network and push changes to remote repositories if you choose Create default branch.",
    )
    await trust(page)

    // The form: the source as today's tabs, the URL, then the folded settings.
    const source = clone.getByRole("tablist", { name: "Repository source" })
    await expect(source.getByRole("tab")).toHaveText(["Clone from remote", "Use local checkout"])
    await expect(source.getByRole("tab", { name: "Clone from remote" })).toHaveAttribute(
      "aria-selected",
      "true",
    )
    await expect(clone.locator(".form-label")).toHaveText(["Git URL*"])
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
    await source.getByRole("tab", { name: "Use local checkout" }).click()
    await clone.getByRole("textbox", { name: "Local Checkout" }).fill("infra")
    await expect(clone.getByRole("button", { name: "Use This Repo", exact: true })).toBeVisible()
    await source.getByRole("tab", { name: "Clone from remote" }).click()
    await expect(clone.getByRole("button", { name: "Use This Repo", exact: true })).toHaveCount(0)

    // The folded settings, opened.
    await clone.getByRole("button", { name: "Additional Settings" }).click()
    await expect(clone.locator(".form-label")).toHaveText([
      "Git URL*",
      "Ref",
      "Repo Path",
      "Local Path",
      "Adopt Checkout",
    ])

    // Under Local Path, where the clone will go, as today's: the repository's name until Local Path
    // says another folder, the whole path on hover.
    const destination = clone.locator('[data-field-slot="localPath"]')
    await expect(destination).toHaveText("session/infra")
    await expect(destination.locator("code")).toHaveAttribute("title", /^\/.+\/infra$/)
    await expect(destination.getByRole("button", { name: "Copy full path" })).toBeVisible()
    const localPath = clone.getByRole("textbox", { name: "Local Path" })
    await localPath.fill("elsewhere/infra")
    await expect(destination).toHaveText("session/elsewhere/infra")
    await localPath.fill("../infra")
    await expect(destination).toHaveText("")
    await localPath.fill("")
    await expect(destination).toHaveText("session/infra")

    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(clone).toHaveAttribute("data-status", "Done")
    await expect(clone).toHaveAttribute("data-outcome", "success")
    await expect(clone.getByLabel("Log output", { exact: true })).toContainText("Cloning into")
    await expect(clone.getByLabel("Log output", { exact: true })).toContainText(
      "Clone complete: 3 files.",
    )
    // After a run: today's Clone again takes the run button's place, and there is no Reset.
    await expect(clone.getByRole("button", { name: "Clone again", exact: true })).toBeVisible()
    await expect(clone.getByRole("button", { name: "Clone", exact: true })).toHaveCount(0)
    await expect(clone.getByRole("button", { name: "Reset", exact: true })).toHaveCount(0)
    // The summary in the form's place, and the outputs folded, as today's.
    await expect(clone.getByRole("status").filter({ hasText: "Clone complete" })).toBeVisible()
    await expect(clone.locator(".form-field")).toHaveCount(0)
    const outputsBar = clone.getByRole("button", { name: "View Outputs (3)" })
    await expect(outputsBar).toHaveAttribute("aria-expanded", "false")
    await expect(clone.getByLabel("Outputs", { exact: true })).toBeHidden()
    await outputsBar.click()
    await expect(clone.getByLabel("Outputs", { exact: true })).toBeVisible()
    await expect(clone.locator(".block-outputs-head")).toHaveText("NameValue")
    await expect(clone.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText(
      OUTPUT_NAMES,
    )
    // The clone's folder from `session`, today's way, its whole on hover.
    await expect(clone.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "session/infra",
      "acme",
      "infra",
    ])
    expect(path.basename(await clonePathOf(clone))).toBe("infra")
    expect(path.isAbsolute(await clonePathOf(clone))).toBe(true)

    await after.getByRole("button", { name: "Run", exact: true }).click()
    await expect(after).toHaveAttribute("data-status", "Done")
    await expect(after).toHaveAttribute("data-outcome", "success")

    // Its prefilled settings start open, as today's do.
    await expect(vpc.getByRole("button", { name: "Additional Settings" })).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    await expect(vpc.getByRole("textbox", { name: "Repo Path" })).toHaveValue("modules/vpc")
    await expect(vpc.getByRole("textbox", { name: "Local Path" })).toHaveValue("infra-vpc")
    await vpc.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(vpc).toHaveAttribute("data-status", "Done")
    await expect(vpc).toHaveAttribute("data-outcome", "success")
    await sparse.getByRole("button", { name: "Run", exact: true }).click()
    await expect(sparse).toHaveAttribute("data-status", "Done")
    await expect(sparse).toHaveAttribute("data-outcome", "success")

    // The local source asks for the checkout only.
    await expect(checkout.locator(".form-label")).toHaveText(["Local Checkout*"])
    await expect(checkout.getByRole("textbox", { name: "Local Checkout" })).toHaveValue("infra")
    // Its button says so: today's Use This Repo.
    await expect(checkout.getByRole("button", { name: "Clone", exact: true })).toHaveCount(0)
    await checkout.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(checkout).toHaveAttribute("data-status", "Done")
    await expect(checkout).toHaveAttribute("data-outcome", "success")
    // Today's panel takes the form's place, as a clone's summary does: what it tracks, its remote
    // and its folder in the session, with today's Stop using this repo, to bring the form back.
    const panel = checkout.getByRole("status").filter({ hasText: "Using local checkout" })
    await expect(panel.locator("p")).toHaveText([
      "Using local checkout",
      "3 tracked files",
      "Remote: https://git.example.com/acme/infra.git",
      "Repository path:session/infra",
    ])
    await expect(checkout.locator(".form-field")).toHaveCount(0)
    await expect(
      checkout.getByRole("button", { name: "Stop using this repo", exact: true }),
    ).toBeVisible()
    await expect(checkout.getByRole("button", { name: "Reset", exact: true })).toHaveCount(0)
    await expect(checkout.getByLabel("Log output", { exact: true })).toContainText(
      "from https://git.example.com/acme/infra.git.",
    )
    await expect(checkout.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      /\/infra$/,
      "acme",
      "infra",
    ])

    await missing.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(missing.locator(".block-status")).toContainText(
      "Failed: git could not clone https://git.example.com/acme/missing.git (exit 128)",
    )
    await expect(missing.getByLabel("Outputs", { exact: true })).toHaveCount(0)

    // Clone again brings the clone's form back, as today's does.
    await clone.getByRole("button", { name: "Clone again", exact: true }).click()
    await expect(clone.getByRole("textbox", { name: "Git URL" })).toHaveValue(
      "https://git.example.com/acme/infra.git",
    )
    // It stops using the checkout and brings its form back, as today's Stop using this repo does.
    await checkout.getByRole("button", { name: "Stop using this repo", exact: true }).click()
    await expect(checkout.getByRole("textbox", { name: "Local Checkout" })).toHaveValue("infra")
    await expect(
      checkout.getByRole("status").filter({ hasText: "Using local checkout" }),
    ).toHaveCount(0)
  })

  test("picks a checkout's folder with Browse…: Local Checkout's dialog opens in the working folder, and takes a folder picked there relative to it, one elsewhere whole with its error; Adopt Checkout's takes it whole", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const origin = page.locator("#runbook-block-origin")
    const clone = page.locator("#runbook-block-clone")
    const checkout = page.locator("#runbook-block-checkout")
    const missing = page.locator("#runbook-block-missing")
    await trust(page)
    await origin.getByRole("button", { name: "Run", exact: true }).click()
    await expect(origin).toHaveAttribute("data-status", "Done")
    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(clone).toHaveAttribute("data-status", "Done")
    await expect(clone).toHaveAttribute("data-outcome", "success")
    const cloned = await clonePathOf(clone)
    const working = path.dirname(cloned)
    const field = checkout.getByRole("textbox", { name: "Local Checkout" })
    const browse = checkout.getByRole("button", { name: "Browse for Local Checkout" })
    await expect(browse).toHaveText("Browse…")

    // A folder elsewhere goes in whole, and the field says to adopt it.
    const elsewhere = path.join(test.info().outputPath("elsewhere"), "infra")
    await dialogPicks(app, elsewhere)
    await browse.click()
    await expect(field).toHaveValue(elsewhere)
    await expect(checkout.locator(".form-error")).toHaveText(
      /^Local Checkout is a folder in the session's working folder, relative to it/,
    )
    expect(await dialogShown(app)).toEqual([
      { title: "Choose a Folder", properties: ["openDirectory"], defaultPath: working },
    ])

    // The clone's folder, picked in the working folder, goes in relative to it, and is used.
    await dialogPicks(app, cloned)
    await browse.click()
    await expect(field).toHaveValue(path.basename(cloned))
    await expect(checkout.locator(".form-error")).toHaveCount(0)
    await checkout.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(checkout).toHaveAttribute("data-status", "Done")
    await expect(checkout).toHaveAttribute("data-outcome", "success")

    // Adopt Checkout takes any folder, whole, and its dialog starts where the OS starts it.
    await missing.getByRole("button", { name: "Additional Settings" }).click()
    await dialogPicks(app, elsewhere)
    await missing.getByRole("button", { name: "Browse for Adopt Checkout" }).click()
    await expect(missing.getByRole("textbox", { name: "Adopt Checkout" })).toHaveValue(elsewhere)
    expect(await dialogShown(app)).toEqual([
      { title: "Choose a Folder", properties: ["openDirectory"] },
    ])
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
    const folder = await clonePathOf(clone)
    expect(folder).toMatch(/\/infra$/)
    const marker = path.join(folder, "marker.txt")
    expect(fs.readFileSync(marker, "utf8")).toBe("kept\n")

    // A second clone into the same folder: the block asks first, and runs nothing.
    await again.getByRole("button", { name: "Clone", exact: true }).click()
    const question = again.getByRole("region", { name: "Local path already exists" })
    await expect(question.locator("strong")).toHaveText("Local path already exists")
    // The block's heading, the folder in the working folder on a line of its own, then its message.
    await expect(question.locator("p")).toHaveText([
      "Local path already exists",
      "session/infra",
      "The local path is not empty. Delete it and clone? Any changes you've made to files in this directory will be lost. Use existing keeps it as it is.",
    ])
    await expect(question.locator("code")).toHaveText("session/infra")
    await expect(question.locator("code")).toHaveAttribute("title", folder)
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
    await expect(again.getByLabel("Log output", { exact: true })).toContainText(
      "from https://git.example.com/acme/infra.git, as it is: nothing is fetched or checked out.",
    )
    await expect(again.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "session/infra",
      "acme",
      "infra",
    ])
    expect(await clonePathOf(again)).toBe(folder)
    expect(fs.readFileSync(marker, "utf8")).toBe("kept\n")

    // Clone again brings the form back, as today's does, and leaves the folder as it is.
    await expect(again.getByRole("button", { name: "Clone", exact: true })).toHaveCount(0)
    await again.getByRole("button", { name: "Clone again", exact: true }).click()
    await expect(again).toHaveAttribute("data-status", "Idle")
    expect(fs.readFileSync(marker, "utf8")).toBe("kept\n")

    // Delete & Clone: asked again, as the folder is still there, then a fresh clone, with no marker.
    await again.getByRole("button", { name: "Clone", exact: true }).click()
    await question.getByRole("button", { name: "Delete & Clone", exact: true }).click()
    await expect(again.getByLabel("Log output", { exact: true })).toContainText(
      "Clone complete: 1 file.",
    )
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
    await expect(planted.getByLabel("Log output", { exact: true })).toContainText(
      ": 1 file, which has no remote.",
    )
    const ran = fs
      .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
      .filter((file) => path.basename(file) === "fsmonitor-ran")
    expect(ran).toEqual([])

    await files.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(files.locator(".block-status")).toHaveText(
      "Failed: files is not a git checkout: git finds no repository there.",
    )
  })

  test("runs adopt: the person adopts a checkout outside the working folder by its full path, which clones its commits and its origin with no network, leaves its changes there, and runs nothing its own config names", async ({
    launch,
  }) => {
    // The checkout, made here beside the app's data folder, outside the session's working
    // folder and on its file system: one of acme/infra, with changes not committed, and
    // config naming a command for each thing git may run from a checkout's config, each of
    // which would leave a file in `marks`.
    fs.mkdirSync(test.info().outputPath("adopt"), { recursive: true })
    const made = fs.realpathSync(test.info().outputPath("adopt"))
    const mine = path.join(made, "mine")
    const marks = path.join(made, "marks")
    const hooks = path.join(made, "hooks")
    for (const dir of [mine, marks, hooks]) fs.mkdirSync(dir)
    const git = (...args: string[]) =>
      execFileSync(
        "env",
        [
          "GIT_CONFIG_GLOBAL=/dev/null",
          "GIT_CONFIG_NOSYSTEM=1",
          "git",
          "-c",
          "user.name=Runbooks",
          "-c",
          "user.email=runbooks@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: mine, stdio: "pipe" },
      )
    try {
      git("init", "-q", "-b", "main")
      fs.writeFileSync(path.join(mine, "main.tf"), "resource {}\n")
      fs.writeFileSync(path.join(mine, ".gitattributes"), "*.tf filter=planted\n")
      git("add", ".")
      git("commit", "-qm", "First commit")
      const mark = (name: string) => `touch ${JSON.stringify(path.join(marks, name))}`
      for (const hook of ["post-checkout", "post-index-change", "reference-transaction"])
        fs.writeFileSync(path.join(hooks, hook), `#!/bin/sh\n${mark(hook)}\n`, {
          mode: 0o755,
        })
      for (const [key, value] of [
        ["remote.origin.url", "https://git.example.com/acme/infra.git"],
        ["core.hooksPath", hooks],
        ["core.fsmonitor", mark("fsmonitor")],
        ["filter.planted.clean", `${mark("clean")}; cat`],
        ["filter.planted.smudge", `${mark("smudge")}; cat`],
        ["filter.planted.process", mark("process")],
      ] as const)
        git("config", key, value)
      fs.writeFileSync(path.join(mine, "main.tf"), "resource { changed = true }\n")
      fs.writeFileSync(path.join(mine, "notes.txt"), "mine\n")

      const { page } = await launch({ args: [testdata("adopt")] })
      await expectCleanRunbook(page)
      const adopt = page.locator("#runbook-block-adopt")
      await trust(page)

      // The field is the last of the folded settings, empty, and the person types the path.
      await adopt.getByRole("button", { name: "Additional Settings" }).click()
      await expect(adopt.locator(".form-label")).toHaveText([
        "Git URL*",
        "Ref",
        "Repo Path",
        "Local Path",
        "Adopt Checkout",
      ])
      const field = adopt.getByRole("textbox", { name: "Adopt Checkout" })
      await expect(field).toHaveValue("")
      await field.fill(mine)
      await adopt.getByRole("button", { name: "Clone", exact: true }).click()
      await expect(adopt).toHaveAttribute("data-status", "Done")
      await expect(adopt).toHaveAttribute("data-outcome", "success")

      const log = adopt.getByLabel("Log output", { exact: true })
      await expect(log).toContainText(
        `Adopting the checkout at ${mine}, a checkout of https://git.example.com/acme/infra.git: cloning its commits into `,
      )
      await expect(log).toContainText(
        "with no network. 2 files changed or not tracked there aren't cloned: they stay there.",
      )
      await expect(log).toContainText(
        "Pointing the clone's origin at https://git.example.com/acme/infra.git, the checkout's remote origin.",
      )
      await expect(log).toContainText("Clone complete: 2 files.")
      await expect(adopt.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
        /\/infra$/,
        "acme",
        "infra",
      ])
      const clone = await clonePathOf(adopt)
      expect(path.relative(made, clone).startsWith("..")).toBe(true)

      // The checkout's last commit, its origin, its objects packed by git (--no-local), none linked, and not its changes.
      expect(fs.readFileSync(path.join(clone, "main.tf"), "utf8")).toBe("resource {}\n")
      expect(fs.existsSync(path.join(clone, "notes.txt"))).toBe(false)
      expect(fs.readFileSync(path.join(clone, ".git", "config"), "utf8")).toContain(
        "url = https://git.example.com/acme/infra.git",
      )
      const objects = fs
        .readdirSync(path.join(clone, ".git", "objects"), { recursive: true, encoding: "utf8" })
        .map((file) => path.join(clone, ".git", "objects", file))
        .filter((file) => fs.statSync(file).isFile())
      expect(objects.length).toBeGreaterThan(0)
      expect(objects.filter((file) => fs.statSync(file).nlink > 1)).toEqual([])

      // Nothing the checkout's config names ran, and its changes are still there.
      expect(fs.readdirSync(marks)).toEqual([])
      expect(fs.readFileSync(path.join(mine, "notes.txt"), "utf8")).toBe("mine\n")
      expect(fs.readFileSync(path.join(mine, "main.tf"), "utf8")).toBe(
        "resource { changed = true }\n",
      )
    } finally {
      fs.rmSync(made, { recursive: true, force: true })
    }
  })
})
