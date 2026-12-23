import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import { expect, expectCleanRunbook, INSECURE_SESSION_KEY, test, trust } from "./fixtures.ts"
import { type Answer, forgeStandIn } from "./forge-stand-in.ts"
import { filesHolding, secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "git-pull-request", "testdata", name)

const POLLED = 15_000

const TOKEN = "fake-token-for-the-stand-in"

type RequestState = "open" | "merged" | "closed"

function githubStandIn(request: { state: RequestState } = { state: "open" }) {
  let opened = 0
  return forgeStandIn(({ method, url, body }, web) => {
    if (method === "GET" && url === "/api/v3/user")
      return [200, { login: "octo-e2e", name: "Octo E2E", email: "octo@example.com" }]
    if (method === "POST" && url === "/api/v3/repos/acme/infra/pulls") {
      opened += 1
      if (opened > 1)
        return [
          422,
          {
            message: "Validation Failed",
            errors: [{ message: "A pull request already exists for acme:add-vpc." }],
          },
        ]
      const { head } = JSON.parse(body) as { head: string }
      return [201, { number: 7, html_url: `${web}/acme/infra/pull/7`, head: { ref: head } }]
    }
    if (method === "POST" && url === "/api/v3/repos/acme/infra/issues/7/labels") return [200, []]
    if (method === "GET" && url === "/api/v3/repos/acme/infra/pulls/7" && opened > 0)
      return [
        200,
        {
          number: 7,
          state: request.state === "open" ? "open" : "closed",
          merged: request.state === "merged",
        },
      ]
    if (
      method === "GET" &&
      url ===
        "/api/v3/repos/acme/infra/pulls?head=acme%3Aadd-vpc&base=main&state=open&per_page=100&page=1"
    )
      return [
        200,
        opened > 0
          ? [
              {
                number: 7,
                html_url: `${web}/acme/infra/pull/7`,
                state: "open",
                head: { ref: "add-vpc", repo: { id: 1 } },
                base: { ref: "main", repo: { id: 1 } },
              },
            ]
          : [],
      ]
    return [404, { message: "Not Found" }]
  })
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim()

test.describe("GitPullRequest in the window", () => {
  test("runs end-to-end: commits the change, pushes it, opens the pull request with the token, then adds a second commit to it", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("forge")
    fs.mkdirSync(folder, { recursive: true })
    const request: { state: RequestState } = { state: "open" }
    const github = await githubStandIn(request)
    try {
      const origin = path.join(folder, "origin.git")
      const ssh = path.join(folder, "ssh")
      fs.writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "git ${last#git-}"\n', {
        mode: 0o755,
      })
      const gitconfig = path.join(folder, "gitconfig")
      fs.writeFileSync(
        gitconfig,
        `[url "ssh://runbooks.test${origin}"]\n\tpushInsteadOf = ${github.web}/acme/infra.git\n`,
      )
      const { page, output } = await launch({
        args: [testdata("end-to-end")],
        env: {
          ORIGIN_REPO: origin,
          FORGE: github.host,
          GIT_CONFIG_GLOBAL: gitconfig,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_SSH_COMMAND: ssh,
          NODE_EXTRA_CA_CERTS: github.ca,
        },
      })
      await expectCleanRunbook(page)
      const block = (id: string) => page.locator(`#runbook-block-${id}`)
      const pr = block("pr")
      const run = async (id: string, button = "Run") => {
        await block(id).getByRole("button", { name: button, exact: true }).click()
        await expect(block(id)).toHaveAttribute("data-status", "Done")
        await expect(block(id)).toHaveAttribute("data-outcome", "success")
      }

      const prompt = page.getByRole("region", { name: "Trust this runbook" })
      await expect(prompt.getByRole("listitem")).toHaveText([
        "run commands and scripts on this computer (6 steps)",
        "clone and change git repositories (2 steps)",
        "connect over the network (2 steps)",
        "push changes to remote repositories (1 step)",
        "push changes to remote repositories if you choose Create default branch (1 step)",
      ])
      await trust(page)

      await expect(pr.locator(".form-label")).toHaveText(["PR Title*", "PR Description", "Labels"])
      await expect(pr.getByRole("textbox", { name: "PR Title" })).toHaveValue("Add the VPC module")
      await expect(pr.getByRole("textbox", { name: "PR Description" })).toHaveValue(
        "## Summary\n- Adds the VPC module",
      )
      await pr.getByRole("tab", { name: "Preview" }).click()
      await expect(pr.getByRole("heading", { name: "Summary" })).toBeVisible()
      await expect(
        pr.getByRole("listitem").filter({ hasText: "Adds the VPC module" }),
      ).toBeVisible()
      await expect(pr.getByRole("textbox", { name: "PR Description" })).toBeHidden()
      await pr.getByRole("tab", { name: "Write" }).click()
      await expect(pr.getByRole("textbox", { name: "PR Description" })).toHaveValue(
        "## Summary\n- Adds the VPC module",
      )
      await expect(pr.getByRole("button", { name: "Customize commit" })).toHaveAttribute(
        "aria-expanded",
        "false",
      )
      await pr.getByRole("button", { name: "Customize commit" }).click()
      await expect(pr.locator(".form-label")).toHaveText([
        "PR Title*",
        "PR Description",
        "Labels",
        "Branch Name",
        "Commit Message",
        "Base Branch",
        "Replace Existing Branch",
      ])
      await expect(pr.getByRole("textbox", { name: "Branch Name" })).toHaveValue("add-vpc")
      await expect(pr.getByText("Waiting for:")).toBeVisible()
      const summary = pr.locator('[data-section-slot="Customize commit"]')
      const disclosure = summary.getByRole("button", { name: "What files will be committed?" })
      await expect(disclosure).toHaveCount(0)

      await run("origin")
      await block("infra")
        .getByRole("textbox", { name: "Git URL" })
        .fill(`${github.web}/acme/infra.git`)
      await run("infra", "Clone")
      await run("change")
      await run("github")

      await expect(disclosure).toHaveAttribute("aria-expanded", "false")
      await disclosure.click()
      await expect(summary).toContainText(
        "This pull request will commit 1 file (+1) from the Changed files tab in the workspace panel. Review your changes there before creating the pull request.",
      )
      await expect(summary).not.toContainText("It will also include")

      await pr.getByRole("button", { name: "Create Pull Request", exact: true }).click()
      await expect(pr).toHaveAttribute("data-status", "Done")
      await expect(pr).toHaveAttribute("data-outcome", "success")
      await expect(pr.getByLabel("Log output", { exact: true })).toContainText(
        `Opening a pull request on ${github.host} for acme/infra, from add-vpc into main`,
      )
      await expect(pr.getByLabel("Log output", { exact: true })).toContainText(
        `Opened pull request #7: ${github.web}/acme/infra/pull/7`,
      )
      await expect(pr).not.toContainText(TOKEN)
      await expect(pr.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText([
        "PR_ID",
        "PR_URL",
      ])
      await expect(pr.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
        "7",
        `${github.web}/acme/infra/pull/7`,
      ])

      expect(git(origin, "log", "--format=%s", "add-vpc").split("\n")).toEqual([
        "Changes from runbook",
        "First commit",
      ])
      expect(git(origin, "show", "add-vpc:modules/vpc/main.tf")).toBe('module "vpc" {}')
      const opened = github.received.filter((r) => r.method === "POST")
      expect(opened.map((r) => [r.url, JSON.parse(r.body)])).toEqual([
        [
          "/api/v3/repos/acme/infra/pulls",
          {
            title: "Add the VPC module",
            body: "## Summary\n- Adds the VPC module",
            base: "main",
            head: "add-vpc",
          },
        ],
        ["/api/v3/repos/acme/infra/issues/7/labels", { labels: ["infra"] }],
      ])
      expect(new Set(github.received.map((r) => r.authorization))).toEqual(
        new Set([`Bearer ${TOKEN}`]),
      )

      const card = pr.locator('[role="status"]', { hasText: "PR #7 opened successfully" })
      await expect(card.getByRole("link")).toHaveAttribute(
        "href",
        `${github.web}/acme/infra/pull/7`,
      )
      await expect(card).toContainText("Branch: add-vpc")
      await expect(pr.getByRole("textbox", { name: "PR Title" })).toHaveCount(0)
      await expect(
        pr.getByRole("button", { name: "Create Pull Request", exact: true }),
      ).toHaveCount(0)

      const pushSummary = pr.getByRole("button", { name: "What will Git Push commit?" })
      await pushSummary.click()
      await expect(pr).toContainText(
        "No new file changes detected. If you make more changes to the cloned repository, use Git Push to add them to the open pull request on the add-vpc branch.",
        { timeout: POLLED },
      )
      await run("more")
      await expect(pr).toContainText(
        "Git Push will commit and push 1 file (+1) to the add-vpc branch. Review your changes in the Changed files tab of the workspace panel.",
        { timeout: POLLED },
      )
      await expect(
        pr.getByRole("list", { name: "Files Git Push will commit" }).getByRole("listitem"),
      ).toHaveText(["added modules/vpc/variables.tf"])
      await pr.getByRole("button", { name: "Git Push", exact: true }).click()
      await expect(pr.getByLabel("Log output", { exact: true })).toContainText(
        "A pull request from add-vpc is already open (#7), so the pushed commits updated it instead of opening a new one. Its title, description and labels were left as they are.",
      )
      await expect(pr).toHaveAttribute("data-status", "Done")
      await expect(pr).toHaveAttribute("data-outcome", "success")
      await expect(pr.locator('[role="status"]', { hasText: "PR #7 updated" })).toBeVisible()
      await expect(pr.getByLabel("Log output", { exact: true })).toContainText(
        `Updated pull request #7: ${github.web}/acme/infra/pull/7`,
      )
      await expect(pr.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
        "7",
        `${github.web}/acme/infra/pull/7`,
      ])
      expect(git(origin, "log", "--format=%s", "add-vpc").split("\n")).toEqual([
        "Changes from runbook",
        "Changes from runbook",
        "First commit",
      ])
      expect(git(origin, "show", "add-vpc:modules/vpc/variables.tf")).toBe('variable "cidr" {}')
      const looked = github.received.filter((r) => r.method === "GET" && r.url.includes("/pulls?"))
      expect(looked.map((r) => [r.url, r.authorization])).toEqual([
        [
          "/api/v3/repos/acme/infra/pulls?head=acme%3Aadd-vpc&base=main&state=open&per_page=100&page=1",
          `Bearer ${TOKEN}`,
        ],
      ])
      await expect(pr).not.toContainText(TOKEN)
      expect(output()).not.toContain(TOKEN)

      request.state = "merged"
      const asked = github.received.length
      await pr.getByRole("button", { name: "Git Push", exact: true }).click()
      await expect(pr).toHaveAttribute("data-status", "Failed")
      await expect(pr).toContainText(
        "Failed: PR #7, from add-vpc, was merged, so Git Push can't add to it. Nothing was pushed. Empty Branch Name, or enter another, and run again.",
      )
      const after = github.received.slice(asked)
      expect(after.map((r) => [r.method, r.url, r.authorization])).toEqual([
        ["GET", "/api/v3/repos/acme/infra/pulls/7", `Bearer ${TOKEN}`],
      ])
      expect(git(origin, "log", "--format=%s", "add-vpc").split("\n")).toHaveLength(3)
      await expect(pr.locator('[role="status"]', { hasText: "PR #7 was merged" })).toBeVisible()
      await expect(pr.getByRole("button", { name: "Git Push", exact: true })).toHaveCount(0)
      await expect(pr.getByRole("button", { name: "What will Git Push commit?" })).toHaveCount(0)

      await pr.getByRole("button", { name: "Create another PR", exact: true }).click()
      await expect(
        pr.getByRole("button", { name: "Create Pull Request", exact: true }),
      ).toBeVisible()
      await expect(pr.getByLabel("Outputs", { exact: true })).toHaveCount(0)
      const customize = pr.getByRole("button", { name: "Customize commit" })
      if ((await customize.getAttribute("aria-expanded")) === "false") await customize.click()
      await expect(pr.getByRole("textbox", { name: "Branch Name" })).toHaveValue("")
    } finally {
      await github.close()
    }
  })

  test("resumes a session on the request's branch: no notice on the clone, and Git Push adds to the request; once the person checks out another branch, the clone warns, naming the request's branch", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const folder = testInfo.outputPath("forge")
    fs.mkdirSync(folder, { recursive: true })
    const github = await githubStandIn()
    try {
      const origin = path.join(folder, "origin.git")
      const ssh = path.join(folder, "ssh")
      fs.writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "git ${last#git-}"\n', {
        mode: 0o755,
      })
      const gitconfig = path.join(folder, "gitconfig")
      fs.writeFileSync(
        gitconfig,
        `[url "ssh://runbooks.test${origin}"]\n\tpushInsteadOf = ${github.web}/acme/infra.git\n`,
      )
      const options = {
        args: [testdata("end-to-end")],
        env: {
          ...INSECURE_SESSION_KEY,
          ORIGIN_REPO: origin,
          FORGE: github.host,
          GIT_CONFIG_GLOBAL: gitconfig,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_SSH_COMMAND: ssh,
          NODE_EXTRA_CA_CERTS: github.ca,
        },
      }
      const blockIn = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
      const done = async (page: Page, id: string, button = "Run") => {
        await blockIn(page, id).getByRole("button", { name: button, exact: true }).click()
        await expect(blockIn(page, id)).toHaveAttribute("data-status", "Done")
        await expect(blockIn(page, id)).toHaveAttribute("data-outcome", "success")
      }
      const branchNotices = (page: Page) =>
        blockIn(page, "infra").getByRole("region", { name: /^This repository is / })

      const first = await launch(options)
      await expectCleanRunbook(first.page)
      await trust(first.page)
      await done(first.page, "origin")
      await blockIn(first.page, "infra")
        .getByRole("textbox", { name: "Git URL" })
        .fill(`${github.web}/acme/infra.git`)
      await done(first.page, "infra", "Clone")
      await done(first.page, "change")
      await done(first.page, "github")
      await done(first.page, "pr", "Create Pull Request")
      const sessions = path.join(userDataDir, "v1", "sessions", "dirs")
      const [session, ...more] = fs.readdirSync(sessions)
      expect(more).toEqual([])
      const checkout = path.join(sessions, session ?? "", "infra")
      expect(git(checkout, "branch", "--show-current")).toBe("add-vpc")
      await first.app.close()

      const second = await launch(options)
      const pr = blockIn(second.page, "pr")
      await expect(pr).toHaveAttribute("data-status", "Done")
      await expect(blockIn(second.page, "infra")).toHaveAttribute("data-status", "Done")
      await done(second.page, "more")
      await pr.getByRole("button", { name: "Git Push", exact: true }).click()
      await expect(pr.locator('[role="status"]', { hasText: "PR #7 updated" })).toBeVisible()
      await expect(pr).toHaveAttribute("data-outcome", "success")
      expect(git(origin, "log", "--format=%s", "add-vpc").split("\n")).toEqual([
        "Changes from runbook",
        "Changes from runbook",
        "First commit",
      ])
      await expect(branchNotices(second.page)).toHaveCount(0)
      await second.app.close()

      git(checkout, "checkout", "-q", "-b", "hotfix")
      const third = await launch(options)
      const notice = branchNotices(third.page)
      await expect(notice).toHaveCount(1, { timeout: POLLED })
      await expect(notice).toHaveAccessibleName("This repository is on hotfix, not add-vpc")
      await expect(notice).toContainText(
        "When last saved, this session had checked out add-vpc. Run git checkout add-vpc in the repository, or clone again.",
      )
      await third.app.close()
    } finally {
      await github.close()
    }
  })

  test("says GitHub refused the token, and links to the block that gave it, which the link scrolls to", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("forge")
    fs.mkdirSync(folder, { recursive: true })
    const github = await forgeStandIn(({ method, url }) =>
      (method === "GET" && url === "/api/v3/user") ||
      (method === "POST" && url === "/api/v3/repos/acme/infra/pulls")
        ? [401, { message: "Bad credentials" }]
        : [404, { message: "Not Found" }],
    )
    try {
      const origin = path.join(folder, "origin.git")
      const ssh = path.join(folder, "ssh")
      fs.writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "git ${last#git-}"\n', {
        mode: 0o755,
      })
      const gitconfig = path.join(folder, "gitconfig")
      fs.writeFileSync(
        gitconfig,
        `[url "ssh://runbooks.test${origin}"]\n\tpushInsteadOf = ${github.web}/acme/infra.git\n`,
      )
      const { page } = await launch({
        args: [testdata("end-to-end")],
        env: {
          ORIGIN_REPO: origin,
          FORGE: github.host,
          GIT_CONFIG_GLOBAL: gitconfig,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_SSH_COMMAND: ssh,
          NODE_EXTRA_CA_CERTS: github.ca,
        },
      })
      await expectCleanRunbook(page)
      await trust(page)
      const block = (id: string) => page.locator(`#runbook-block-${id}`)
      const run = async (id: string, button = "Run") => {
        await block(id).getByRole("button", { name: button, exact: true }).click()
        await expect(block(id)).toHaveAttribute("data-status", "Done")
      }
      await run("origin")
      await block("infra")
        .getByRole("textbox", { name: "Git URL" })
        .fill(`${github.web}/acme/infra.git`)
      await run("infra", "Clone")
      await run("change")
      await run("github")

      const pr = block("pr")
      await pr.getByRole("button", { name: "Create Pull Request", exact: true }).click()
      await expect(pr).toHaveAttribute("data-status", "Failed")
      await expect(pr.locator(".block-status")).toHaveText(
        `Failed: GitHub at ${github.host} refused the token, so the pull request was not opened: {"message":"Bad credentials"}. Sign in again, then run this block again with Branch Name add-vpc. It relies on github.`,
      )
      const link = pr.locator(".block-status").getByRole("link", { name: "github", exact: true })
      await expect(link).toHaveAttribute("href", "#runbook-block-github")
      await expect(block("github")).not.toBeInViewport()
      await link.click()
      await expect(block("github")).toBeInViewport()
      await expect(pr).not.toContainText(TOKEN)
    } finally {
      await github.close()
    }
  })

  test("names GitLabMergeRequest's form and button for a merge request", async ({
    launch,
  }, testInfo) => {
    const runbook = testInfo.outputPath("merge-request")
    fs.mkdirSync(runbook, { recursive: true })
    const gitconfig = testInfo.outputPath("gitconfig")
    fs.writeFileSync(gitconfig, "")
    fs.writeFileSync(
      path.join(runbook, "runbook.mdx"),
      [
        "<Command",
        '  id="make"',
        '  command="git init -q -b main infra && git -C infra -c user.name=Runbooks -c user.email=runbooks@example.com -c commit.gpgsign=false commit -q --allow-empty -m First"',
        "/>",
        "",
        '<GitClone id="infra" title="Use the checkout" prefilledRepoDir="infra" dependsOn={["make"]} />',
        "",
        '<GitLabMergeRequest id="mr" title="Open a merge request" repository="infra" />',
        "",
      ].join("\n"),
    )
    const { page } = await launch({
      args: [runbook],
      env: { GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" },
    })
    const mr = page.locator("#runbook-block-mr")
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await expect(prompt.getByRole("listitem")).toHaveText([
      "run commands and scripts on this computer (3 steps)",
      "clone and change git repositories (2 steps)",
      "connect over the network (2 steps)",
      "push changes to remote repositories (1 step)",
      "push changes to remote repositories if you choose Create default branch (1 step)",
    ])
    await trust(page)
    await expect(mr.locator(".form-label")).toHaveText(["MR Title*", "MR Description", "Labels"])

    await page
      .locator("#runbook-block-make")
      .getByRole("button", { name: "Run", exact: true })
      .click()
    await page
      .locator("#runbook-block-infra")
      .getByRole("button", { name: "Use This Repo", exact: true })
      .click()
    await expect(page.locator("#runbook-block-infra")).toHaveAttribute("data-status", "Done")
    await expect(page.locator("#runbook-block-infra")).toHaveAttribute("data-outcome", "success")
    await expect(mr).toHaveAttribute("data-status", "NeedsInput")
    await mr.getByRole("textbox", { name: "MR Title" }).fill("Add the VPC module")
    await expect(
      mr.getByRole("button", { name: "Create Merge Request", exact: true }),
    ).toBeVisible()
    await mr.getByRole("tab", { name: "Preview" }).click()
    await expect(mr.getByText("Nothing to preview")).toHaveCSS("font-style", "italic")
    await mr.getByRole("tab", { name: "Write" }).click()
    await expect(mr.getByRole("textbox", { name: "MR Description" })).toHaveValue("")
  })
})

const TYPED = "fake-typed-token-labels-5c27"

const LABELS_URL = "/api/v3/repos/acme/infra/labels?per_page=100&page=1"
const USER_URL = "/api/v3/user"
const OCTO_USER = { login: "octo-e2e", name: "Octo E2E", email: "octo@example.com" }

const UNNAMED_CLONE_WARNING =
  /^<GitClone id="infra"> names no git credential, and the runbook has one, <GitHubAuth id="git">\./

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

const signInTo = async (page: Page, host: string) => {
  const auth = blockOf(page, "git")
  await auth.getByRole("tab", { name: "Personal Access Token" }).click()
  await auth.getByLabel("GitHub host:").selectOption({ label: "Other instance…" })
  await auth.getByRole("textbox", { name: "GitHub host" }).fill(host)
  await auth.getByRole("textbox", { name: /^Personal Access Token/ }).fill(TYPED)
  await auth.getByRole("button", { name: "Authenticate" }).click()
  await expect(auth.getByText("Signed in.")).toBeVisible()
}

test.describe("GitPullRequest's Labels in the window", () => {
  test("lists the repository's labels once it can run, and the request it creates carries the one picked", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const folder = testInfo.outputPath("forge")
    fs.mkdirSync(folder, { recursive: true })
    const source = path.join(folder, "source")
    fs.mkdirSync(source)
    git(source, "init", "-q", "-b", "main")
    fs.writeFileSync(path.join(source, "main.tf"), "root\n")
    git(source, "add", ".")
    git(
      source,
      "-c",
      "user.name=Runbooks",
      "-c",
      "user.email=runbooks@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "First commit",
    )
    const origin = path.join(folder, "origin.git")
    git(folder, "clone", "-q", "--bare", source, origin)
    const github = await forgeStandIn(({ method, url, body }, web) => {
      if (method === "GET" && url === USER_URL) return [200, OCTO_USER]
      if (method === "GET" && url === LABELS_URL)
        return [200, [{ name: "infra" }, { name: "Docs" }, { name: "bug" }]]
      if (method === "POST" && url === "/api/v3/repos/acme/infra/pulls") {
        const { head } = JSON.parse(body) as { head: string }
        return [201, { number: 7, html_url: `${web}/acme/infra/pull/7`, head: { ref: head } }]
      }
      if (method === "POST" && url === "/api/v3/repos/acme/infra/issues/7/labels") return [200, []]
      return [404, { message: "Not Found" }]
    })
    try {
      const ssh = path.join(folder, "ssh")
      fs.writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "git ${last#git-}"\n', {
        mode: 0o755,
      })
      const gitconfig = path.join(folder, "gitconfig")
      fs.writeFileSync(
        gitconfig,
        `[url "ssh://runbooks.test${origin}"]\n\tpushInsteadOf = ${github.web}/acme/infra.git\n`,
      )
      const runbook = path.join(folder, "labels")
      fs.mkdirSync(runbook)
      fs.writeFileSync(
        path.join(runbook, "runbook.mdx"),
        [
          '<GitHubAuth id="git" title="Sign in to your GitHub instance" detectCredentials={false} />',
          `<GitClone id="infra" title="Clone the repository" prefilledUrl="${github.web}/acme/infra.git" env={{ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file://${origin}.insteadOf", GIT_CONFIG_VALUE_0: "${github.web}/acme/infra.git" }} />`,
          '<Command id="change" title="Add a file" repository="infra" command="echo vpc > vpc.tf" />',
          '<GitPullRequest id="pr" title="Open a pull request" repository="infra" gitAuthId="git" dependsOn={["change"]} prefilledPullRequestTitle="Add the VPC module" prefilledBranchName="add-vpc" />',
          "",
        ].join("\n\n"),
      )
      const { app, page, output } = await launch({
        args: [runbook],
        env: {
          GIT_CONFIG_GLOBAL: gitconfig,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_SSH_COMMAND: ssh,
          NODE_EXTRA_CA_CERTS: github.ca,
        },
      })
      await expectCleanRunbook(page, { warnings: [UNNAMED_CLONE_WARNING] })
      await trust(page)
      const pr = blockOf(page, "pr")
      const typed = pr.getByPlaceholder("Type an entry and press Enter...")
      const picker = pr.getByRole("combobox", { name: "Labels", exact: true })
      const listed = () => github.received.map(({ url }) => url)

      await expect(pr.locator(".form-label")).toHaveText(["PR Title*", "PR Description", "Labels"])
      await expect(typed).toBeVisible()
      await signInTo(page, github.host)
      expect(listed()).toEqual([USER_URL])
      await expect(typed).toBeVisible()

      await blockOf(page, "infra").getByRole("button", { name: "Clone", exact: true }).click()
      await expect(blockOf(page, "infra")).toHaveAttribute("data-outcome", "success")
      await blockOf(page, "change").getByRole("button", { name: "Run", exact: true }).click()
      await expect(blockOf(page, "change")).toHaveAttribute("data-outcome", "success")
      await expect(picker).toHaveText("Select labels...")
      await expect(typed).toHaveCount(0)
      expect(listed()).toEqual([USER_URL, LABELS_URL])

      await picker.evaluate((box) => box.scrollIntoView({ block: "center" }))
      await picker.click()
      const options = page.getByRole("option")
      await expect(options).toHaveText(["bug", "Docs", "infra"])
      await options.filter({ hasText: /^bug$/ }).click()
      await page.keyboard.press("Escape")
      await expect(picker).toHaveText("1 selected")

      await pr.getByRole("button", { name: "Create Pull Request", exact: true }).click()
      await expect(pr).toHaveAttribute("data-status", "Done")
      await expect(pr).toHaveAttribute("data-outcome", "success")
      const posted = github.received.filter(({ method }) => method === "POST")
      expect(posted.map(({ url, body }) => [url, JSON.parse(body)])).toEqual([
        [
          "/api/v3/repos/acme/infra/pulls",
          {
            title: "Add the VPC module",
            body: "",
            base: "main",
            head: "add-vpc",
          },
        ],
        ["/api/v3/repos/acme/infra/issues/7/labels", { labels: ["bug"] }],
      ])
      expect(
        github.received.every(({ authorization }) => authorization === `Bearer ${TYPED}`),
      ).toBe(true)

      expect(secretsIn(await page.content(), [TYPED])).toEqual([])
      await app.close()
      expect(secretsIn(output(), [TYPED])).toEqual([])
      expect(filesHolding(userDataDir, [TYPED])).toEqual([])
    } finally {
      await github.close()
    }
  })

  test("says why it could not list them and keeps the list to type, then lists them on Try again, and keeps a label prefilled where the repository has none", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    let answer: readonly [number, unknown] = [500, { message: "Labels are down" }]
    const github = await forgeStandIn(({ method, url }) => {
      if (method === "GET" && url === USER_URL) return [200, OCTO_USER]
      if (method === "GET" && url === LABELS_URL) return answer
      return [404, { message: "Not Found" }]
    })
    try {
      const runbook = testInfo.outputPath("labels")
      fs.mkdirSync(runbook, { recursive: true })
      const gitconfig = testInfo.outputPath("gitconfig")
      fs.writeFileSync(gitconfig, "")
      fs.writeFileSync(
        path.join(runbook, "runbook.mdx"),
        [
          '<GitHubAuth id="git" title="Sign in to your GitHub instance" detectCredentials={false} />',
          `<Command id="make" command="git init -q -b main infra && git -C infra -c user.name=Runbooks -c user.email=runbooks@example.com -c commit.gpgsign=false commit -q --allow-empty -m First && git -C infra remote add origin ${github.web}/acme/infra.git" />`,
          '<GitClone id="infra" title="Use the checkout" prefilledRepoDir="infra" dependsOn={["make"]} />',
          '<GitPullRequest id="pr" title="Open a pull request" repository="infra" gitAuthId="git" prefilledPullRequestTitle="Add the VPC module" prefilledPullRequestLabels={["infra"]} />',
          "",
        ].join("\n\n"),
      )
      const { app, page, output } = await launch({
        args: [runbook],
        env: {
          GIT_CONFIG_GLOBAL: gitconfig,
          GIT_CONFIG_NOSYSTEM: "1",
          NODE_EXTRA_CA_CERTS: github.ca,
        },
      })
      await expectCleanRunbook(page, { warnings: [UNNAMED_CLONE_WARNING] })
      await trust(page)
      const pr = blockOf(page, "pr")
      await signInTo(page, github.host)
      await blockOf(page, "make").getByRole("button", { name: "Run", exact: true }).click()
      await blockOf(page, "infra")
        .getByRole("button", { name: "Use This Repo", exact: true })
        .click()
      await expect(blockOf(page, "infra")).toHaveAttribute("data-outcome", "success")

      await expect(pr).toContainText(
        `Couldn't list the repository's labels: GitHub at ${github.host} answered 500`,
      )
      await expect(pr.getByPlaceholder("Type an entry and press Enter...")).toBeVisible()
      await expect(pr.locator(".form-entry-list li")).toHaveText(["infra"])

      answer = [200, []]
      await pr.getByRole("button", { name: "Try again" }).click()
      await expect(pr).not.toContainText("Couldn't list the repository's labels")
      await expect(pr.getByPlaceholder("Type an entry and press Enter...")).toHaveCount(0)
      await expect(pr.locator(".form-entry-list li")).toHaveText(["infra (not an option)"])

      await pr.getByRole("button", { name: "Remove infra" }).click()
      await expect(pr.locator(".form-label")).toHaveText(["PR Title*", "PR Description"])
      await expect(pr.getByRole("combobox", { name: "Labels", exact: true })).toHaveCount(0)

      expect(
        github.received.every(({ authorization }) => authorization === `Bearer ${TYPED}`),
      ).toBe(true)
      expect(secretsIn(await page.content(), [TYPED])).toEqual([])
      await app.close()
      expect(secretsIn(output(), [TYPED])).toEqual([])
      expect(filesHolding(userDataDir, [TYPED])).toEqual([])
    } finally {
      await github.close()
    }
  })
})

const REPOS = ["infra", "platform"] as const
type Repo = (typeof REPOS)[number]
const BRANCH = { infra: "runbook/infra-vpc", platform: "runbook/platform-dns" } as const
const OCTO = { login: "octo-e2e", name: "Octo E2E", email: "octo@example.com" }

const createFor = (url: string): Repo | undefined =>
  REPOS.find((repo) => url === `/api/v3/repos/acme/${repo}/pulls`)

async function twoRequests(testInfo: TestInfo, answer: Answer) {
  const folder = testInfo.outputPath("forge")
  fs.mkdirSync(folder, { recursive: true })
  const origin = (repo: Repo) => path.join(folder, `${repo}.git`)
  for (const repo of REPOS) {
    const source = path.join(folder, `${repo}-source`)
    fs.mkdirSync(source)
    git(source, "init", "-q", "-b", "main")
    fs.writeFileSync(path.join(source, "main.tf"), "root\n")
    git(source, "add", ".")
    git(
      source,
      "-c",
      "user.name=Runbooks",
      "-c",
      "user.email=runbooks@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "First commit",
    )
    git(folder, "clone", "-q", "--bare", source, origin(repo))
  }
  const github = await forgeStandIn(answer)
  const url = (repo: Repo) => `${github.web}/acme/${repo}.git`
  const ssh = path.join(folder, "ssh")
  fs.writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "git ${last#git-}"\n', {
    mode: 0o755,
  })
  const gitconfig = path.join(folder, "gitconfig")
  fs.writeFileSync(
    gitconfig,
    REPOS.map(
      (repo) => `[url "ssh://runbooks.test${origin(repo)}"]\n\tpushInsteadOf = ${url(repo)}\n`,
    ).join(""),
  )
  const runbook = path.join(folder, "two-requests")
  fs.mkdirSync(runbook)
  fs.writeFileSync(
    path.join(runbook, "runbook.mdx"),
    [
      ...REPOS.flatMap((repo) => [
        `<GitClone id="${repo}" title="Clone ${repo}" prefilledUrl="${url(repo)}" env={{ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file://${origin(repo)}.insteadOf", GIT_CONFIG_VALUE_0: "${url(repo)}" }} />`,
        `<Command id="${repo}_change" title="Change ${repo}" repository="${repo}" command="echo ${repo} > ${repo}.tf" />`,
      ]),
      `<Command id="github" title="Sign in to GitHub" command={\`echo "GITHUB_TOKEN=${TOKEN}" >> "$RUNBOOK_ENV"\necho "GITHUB_HOST=${github.host}" >> "$RUNBOOK_ENV"\`} />`,
      ...REPOS.map(
        (repo) =>
          `<GitPullRequest id="pr_${repo}" title="Open ${repo}'s pull request" provider="github" repository="${repo}" envFrom={["github"]} dependsOn={["${repo}_change"]} prefilledPullRequestTitle="Change ${repo}" prefilledBranchName="${BRANCH[repo]}" />`,
      ),
      `<Command id="links" title="Read both requests" env={{ INFRA: "{{ .outputs.pr_infra.PR_URL }}", PLATFORM: "{{ .outputs.pr_platform.PR_URL }}" }} command={'echo "infra $INFRA"; echo "platform $PLATFORM"'} />`,
      "",
    ].join("\n\n"),
  )
  return {
    runbook,
    env: {
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_SSH_COMMAND: ssh,
      NODE_EXTRA_CA_CERTS: github.ca,
    },
    github,
    origin,
  }
}

test.describe("Two GitPullRequest blocks on one page", () => {
  test("each shows only its own log, status, request and outputs, the second run while the first waits for GitHub", async ({
    launch,
  }, testInfo) => {
    let release = () => {}
    const infraWaits = new Promise<void>((resolve) => {
      release = resolve
    })
    const { runbook, env, github, origin } = await twoRequests(
      testInfo,
      async ({ method, url, body }, web) => {
        if (method === "GET" && url === "/api/v3/user") return [200, OCTO]
        const repo = createFor(url)
        if (method !== "POST" || repo === undefined) return [404, { message: "Not Found" }]
        if (repo === "infra") await infraWaits
        const number = REPOS.indexOf(repo) + 1
        const { head } = JSON.parse(body) as { head: string }
        return [
          201,
          { number, html_url: `${web}/acme/${repo}/pull/${number}`, head: { ref: head } },
        ]
      },
    )
    try {
      const { page } = await launch({ args: [runbook], env })
      await expectCleanRunbook(page)
      await trust(page)
      const block = (id: string) => page.locator(`#runbook-block-${id}`)
      const log = (id: string) => block(id).getByLabel("Log output", { exact: true })
      const run = async (id: string, button = "Run") => {
        await block(id).getByRole("button", { name: button, exact: true }).click()
        await expect(block(id)).toHaveAttribute("data-status", "Done")
        await expect(block(id)).toHaveAttribute("data-outcome", "success")
      }
      for (const repo of REPOS) {
        await run(repo, "Clone")
        await run(`${repo}_change`)
      }
      await run("github")

      const create = (repo: Repo) =>
        block(`pr_${repo}`).getByRole("button", { name: "Create Pull Request", exact: true })
      await create("infra").click()
      await expect
        .poll(() => github.received.filter((r) => r.method === "POST").map((r) => r.url))
        .toEqual(["/api/v3/repos/acme/infra/pulls"])
      await expect(block("pr_infra")).toHaveAttribute("data-status", "Running")
      await create("platform").click()
      await expect(block("pr_platform")).toHaveAttribute("data-status", "Done")
      await expect(block("pr_platform")).toHaveAttribute("data-outcome", "success")
      await expect(block("pr_infra")).toHaveAttribute("data-status", "Running")
      await expect(log("pr_infra")).toContainText(
        `Opening a pull request on ${github.host} for acme/infra, from runbook/infra-vpc into main`,
      )
      await expect(log("pr_infra")).not.toContainText("platform")
      await expect(block("pr_infra").getByLabel("Outputs", { exact: true })).toHaveCount(0)

      release()
      await expect(block("pr_infra")).toHaveAttribute("data-status", "Done")
      await expect(block("pr_infra")).toHaveAttribute("data-outcome", "success")
      for (const [repo, other] of [
        ["infra", "platform"],
        ["platform", "infra"],
      ] as const) {
        const number = String(REPOS.indexOf(repo) + 1)
        const request = `${github.web}/acme/${repo}/pull/${number}`
        await expect(log(`pr_${repo}`)).toContainText(
          `Opening a pull request on ${github.host} for acme/${repo}, from ${BRANCH[repo]} into main`,
        )
        await expect(log(`pr_${repo}`)).toContainText(`Opened pull request #${number}: ${request}`)
        await expect(log(`pr_${repo}`).getByRole("link", { name: request })).toHaveAttribute(
          "href",
          request,
        )
        await expect(log(`pr_${repo}`)).not.toContainText(other)
        await expect(
          block(`pr_${repo}`).getByLabel("Outputs", { exact: true }).locator("dd"),
        ).toHaveText([number, request])
      }

      await run("links")
      await expect(log("links")).toContainText(`infra ${github.web}/acme/infra/pull/1`)
      await expect(log("links")).toContainText(`platform ${github.web}/acme/platform/pull/2`)
      expect(
        github.received
          .filter((r) => r.method === "POST")
          .map((r) => [r.url, (JSON.parse(r.body) as { head: string }).head]),
      ).toEqual([
        ["/api/v3/repos/acme/infra/pulls", "runbook/infra-vpc"],
        ["/api/v3/repos/acme/platform/pulls", "runbook/platform-dns"],
      ])
      for (const repo of REPOS)
        expect(git(origin(repo), "branch", "--list", "--format=%(refname:short)")).toBe(
          `main\n${BRANCH[repo]}`,
        )
    } finally {
      release()
      await github.close()
    }
  })

  test("starts a rerun after a Cancel mid-run with a log of its own: none of the cancelled run's lines", async ({
    launch,
  }, testInfo) => {
    let release = () => {}
    let held = false
    const { runbook, env, github, origin } = await twoRequests(
      testInfo,
      async ({ method, url, body }, web) => {
        if (method === "GET" && url === "/api/v3/user") {
          if (!held) {
            held = true
            await new Promise<void>((resolve) => {
              release = resolve
            })
          }
          return [200, OCTO]
        }
        if (method !== "POST" || createFor(url) !== "infra") return [404, { message: "Not Found" }]
        const { head } = JSON.parse(body) as { head: string }
        return [201, { number: 1, html_url: `${web}/acme/infra/pull/1`, head: { ref: head } }]
      },
    )
    try {
      const { page } = await launch({ args: [runbook], env })
      await expectCleanRunbook(page)
      await trust(page)
      const block = (id: string) => page.locator(`#runbook-block-${id}`)
      const pr = block("pr_infra")
      const log = pr.getByLabel("Log output", { exact: true })
      const run = async (id: string, button = "Run") => {
        await block(id).getByRole("button", { name: button, exact: true }).click()
        await expect(block(id)).toHaveAttribute("data-status", "Done")
        await expect(block(id)).toHaveAttribute("data-outcome", "success")
      }
      await run("infra", "Clone")
      await run("infra_change")
      await run("github")
      await pr.getByRole("button", { name: "Customize commit" }).click()

      await pr.getByRole("button", { name: "Create Pull Request", exact: true }).click()
      await expect.poll(() => github.received.map((r) => r.url)).toEqual(["/api/v3/user"])
      await expect(log).toContainText(
        `Opening a pull request on ${github.host} for acme/infra, from runbook/infra-vpc into main`,
      )
      await pr.getByRole("button", { name: "Cancel", exact: true }).click()
      await expect(pr.locator(".block-status")).toHaveText("Cancelled")
      await expect(log).toContainText("from runbook/infra-vpc into main")

      await pr.getByRole("textbox", { name: "Branch Name" }).fill("runbook/infra-vpc-again")
      await pr.getByRole("button", { name: "Create Pull Request", exact: true }).click()
      await expect(pr).toHaveAttribute("data-status", "Done")
      await expect(pr).toHaveAttribute("data-outcome", "success")
      const request = `${github.web}/acme/infra/pull/1`
      await expect(log).toContainText(
        `Opening a pull request on ${github.host} for acme/infra, from runbook/infra-vpc-again into main`,
      )
      await expect(log).toContainText(`Opened pull request #1: ${request}`)
      await expect(log).not.toContainText(/runbook\/infra-vpc(?!-again)/)
      await expect(pr.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
        "1",
        request,
      ])
      expect(git(origin("infra"), "branch", "--list", "--format=%(refname:short)")).toBe(
        "main\nrunbook/infra-vpc-again",
      )
    } finally {
      release()
      await github.close()
    }
  })
})
