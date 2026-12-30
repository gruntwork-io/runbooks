import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const EMPTY_REPOSITORY = path.join(
  import.meta.dirname,
  "..",
  "blocks",
  "git-clone",
  "testdata",
  "empty-repository",
)

const GIT_URL = "git@git.example.com:acme/infra.git"

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim()

test.describe("GitClone of a repository with no commits, in the window", () => {
  test("runs empty-repository: the clone fails and keeps the empty clone, the next Clone asks, and Create default branch pushes one empty commit to main and finishes the clone", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("forge")
    fs.mkdirSync(path.join(folder, "acme"), { recursive: true })
    const origin = path.join(folder, "acme", "infra.git")
    const ssh = path.join(folder, "ssh")
    fs.writeFileSync(
      ssh,
      '#!/bin/sh\nfor last; do :; done\ncd "$(dirname "$0")" || exit 1\nexec sh -c "git ${last#git-}"\n',
      { mode: 0o755 },
    )
    const gitconfig = path.join(folder, "gitconfig")
    fs.writeFileSync(gitconfig, "")
    const { page } = await launch({
      args: [EMPTY_REPOSITORY],
      env: {
        ORIGIN_REPO: origin,
        GIT_CONFIG_GLOBAL: gitconfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_SSH_COMMAND: ssh,
        GIT_DIR: path.join(folder, "theirs.git"),
      },
    })
    await expectCleanRunbook(page)
    const block = (id: string) => page.locator(`#runbook-block-${id}`)
    const clone = block("clone")
    const after = block("after")

    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await expect(prompt.getByRole("listitem")).toHaveText([
      "run commands and scripts on this computer (3 steps)",
      "clone and change git repositories (1 step)",
      "connect over the network (1 step)",
      "create, change and delete files if you choose Delete & Clone (1 step)",
      "push changes to remote repositories if you choose Create default branch (1 step)",
    ])
    await trust(page)

    await block("origin").getByRole("button", { name: "Run", exact: true }).click()
    await expect(block("origin")).toHaveAttribute("data-status", "Done")
    await expect(block("origin")).toHaveAttribute("data-outcome", "success")

    await clone.getByRole("textbox", { name: "Git URL" }).fill(GIT_URL)
    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(clone.locator(".block-status")).toContainText(
      "Failed: The repository has no commits yet, so it has no branch to check out.",
    )
    await expect(clone.getByLabel("Outputs", { exact: true })).toHaveCount(0)

    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    const question = clone.getByRole("region", { name: "This repository has no commits yet" })
    await expect(question.locator("p")).toHaveText([
      "This repository has no commits yet",
      "session/infra",
      `An empty repository has no branch, so there is nothing to check out, nor for a pull request to target. Create default branch pushes a single empty commit to the repository at ${GIT_URL}, on main, the branch it names as its default, and finishes the clone. Delete & Clone deletes the empty clone and clones again.`,
    ])
    await expect(question.getByRole("button")).toHaveText([
      "Create default branch",
      "Delete & Clone",
      "Cancel",
    ])
    expect(git(origin, "for-each-ref", "--format=%(refname)")).toBe("")

    await question.getByRole("button", { name: "Create default branch", exact: true }).click()
    await expect(clone).toHaveAttribute("data-status", "Done")
    await expect(clone).toHaveAttribute("data-outcome", "success")
    await expect(clone.getByLabel("Log output", { exact: true })).toContainText(
      `Created the default branch main of ${GIT_URL}: one empty commit, "Initial commit", pushed to origin.`,
    )
    expect(git(origin, "log", "--format=%s", "main")).toBe("Initial commit")
    await clone.getByRole("button", { name: "View Outputs (3)" }).click()
    await expect(clone.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "session/infra",
      "acme",
      "infra",
    ])

    await after.getByRole("button", { name: "Run", exact: true }).click()
    await expect(after).toHaveAttribute("data-status", "Done")
    await expect(after).toHaveAttribute("data-outcome", "success")
    await expect(after.getByLabel("Log output", { exact: true })).toContainText("Initial commit")
  })
})
