/**
 * GitClone of a repository with no commits, in the window: its
 * empty-repository test runbook (blocks/git-clone/testdata) opened in place
 * and trusted through the trust prompt, then run with a real git and no
 * network:
 *
 * - origin is an empty bare repository, `acme/infra.git` in the test's
 *   forge folder, whose HEAD names main (the runbook's `origin` makes it);
 * - Git URL is `git@git.example.com:acme/infra.git`, which git reaches
 *   through a stand-in for ssh (GIT_SSH_COMMAND, a script that runs the git
 *   ssh would run there, in the forge folder), for the clone and the push
 *   alike: Create default branch pushes only where git reaches Git URL's
 *   repository itself, with no insteadOf or pushInsteadOf, and
 *   GitCliClient.push refuses a push to a repository on this machine.
 *
 * The trust prompt names Create default branch; the first Clone fails and
 * keeps the empty clone; the next asks "This repository has no commits
 * yet"; Create default branch pushes one empty commit to main and finishes
 * the clone, with its outputs, and the block after it works in the clone.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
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

/** The repository the clone and the push reach, through ssh's stand-in. */
const GIT_URL = "git@git.example.com:acme/infra.git"

/** git, with no config but the test's, in `cwd`: what it printed. */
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
    // ssh's stand-in for git.example.com: the command ssh would run there, run in the forge folder.
    const ssh = path.join(folder, "ssh")
    fs.writeFileSync(
      ssh,
      '#!/bin/sh\nfor last; do :; done\ncd "$(dirname "$0")" || exit 1\nexec sh -c "git ${last#git-}"\n',
      { mode: 0o755 },
    )
    // No config of the machine's: none of it rewrites where git reaches origin.
    const gitconfig = path.join(folder, "gitconfig")
    fs.writeFileSync(gitconfig, "")
    const { page } = await launch({
      args: [EMPTY_REPOSITORY],
      env: {
        ORIGIN_REPO: origin,
        GIT_CONFIG_GLOBAL: gitconfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_SSH_COMMAND: ssh,
      },
    })
    await expectCleanRunbook(page)
    const block = (id: string) => page.locator(`#runbook-block-${id}`)
    const clone = block("clone")
    const after = block("after")

    // The one choice that pushes is named after what any GitClone may do.
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await expect(prompt.getByRole("listitem").filter({ hasText: "<GitClone>" })).toHaveText(
      "<GitClone> may run commands and scripts on this computer, clone and change git repositories, connect over the network and push changes to remote repositories if you choose Create default branch.",
    )
    await trust(page)

    await block("origin").getByRole("button", { name: "Run", exact: true }).click()
    await expect(block("origin")).toHaveAttribute("data-status", "Done")
    await expect(block("origin")).toHaveAttribute("data-outcome", "success")

    // The first clone finds no commits: it fails with no outputs, and keeps the empty clone.
    await clone.getByRole("textbox", { name: "Git URL" }).fill(GIT_URL)
    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(clone.locator(".block-status")).toContainText(
      "Failed: The repository has no commits yet, so it has no branch to check out.",
    )
    await expect(clone.getByLabel("Outputs", { exact: true })).toHaveCount(0)

    // The next asks about it.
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
    // origin has its default branch: the one empty commit.
    expect(git(origin, "log", "--format=%s", "main")).toBe("Initial commit")
    // The block holds no token, and its URL is on git.example.com, so GitHub wasn't asked for org_id and repo_id.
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
