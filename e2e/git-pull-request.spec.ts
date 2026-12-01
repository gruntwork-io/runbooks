/**
 * GitPullRequest in the window, end to end: the block's test runbook
 * (blocks/git-pull-request/testdata/end-to-end) opened in place and
 * trusted through the trust prompt, then run in the window, with a real
 * git and no network:
 *
 * - origin is a bare repository in the test's folder, which the clone
 *   reads through `url.<folder>.insteadOf` (the runbook's `origin`);
 * - the push goes to the same repository through a stand-in for ssh
 *   (`pushInsteadOf` to an ssh URL, and GIT_SSH_COMMAND a script that runs
 *   the git ssh would run there), as GitCliClient.push refuses a push to a
 *   repository on this machine;
 * - GitHub's API is an HTTPS server in this process, on 127.0.0.1 only,
 *   with the committed test CA's certificate, which the app trusts through
 *   NODE_EXTRA_CA_CERTS. It records each request, so the test sees what
 *   was sent and with which token.
 *
 * The trust prompt's words; the form, its folded settings and the button's
 * name; the pull request opened, its outputs and what origin got; then a
 * second run with the same branch, which adds the new commit to the open
 * request and ends with a warning. And the GitLab alias's form and button.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import https from "node:https"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "git-pull-request", "testdata", name)

/** The fake token the runbook's `github` gives. */
const TOKEN = "fake-token-for-the-stand-in"

/** A request GitHub's stand-in got. */
interface Received {
  readonly method: string
  readonly url: string
  readonly authorization: string | undefined
  readonly body: string
}

/**
 * The committed test CA and its leaf for localhost, 127.0.0.1 and ::1
 * (scripts/gen-tls-fixtures.sh). Only this test's app trusts the CA.
 */
const TLS_FIXTURES = path.join(import.meta.dirname, "..", "test", "fixtures", "tls")

/** GitHub's API, on 127.0.0.1 with the test CA's certificate, until `close`. */
async function githubStandIn() {
  const received: Received[] = []
  let opened = 0
  const server = https.createServer(
    {
      key: fs.readFileSync(path.join(TLS_FIXTURES, "localhost-key.pem")),
      cert: fs.readFileSync(path.join(TLS_FIXTURES, "localhost-cert.pem")),
    },
    (request, response) => {
      let body = ""
      request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
      request.on("end", () => {
        const { method = "", url = "" } = request
        received.push({ method, url, authorization: request.headers.authorization, body })
        const send = (status: number, value: unknown) => {
          response.writeHead(status, { "content-type": "application/json" })
          response.end(JSON.stringify(value))
        }
        if (method === "GET" && url === "/api/v3/user")
          return send(200, { login: "octo-e2e", name: "Octo E2E", email: "octo@example.com" })
        if (method === "POST" && url === "/api/v3/repos/acme/infra/pulls") {
          opened += 1
          // GitHub's answer to a second pull request from the same branch.
          if (opened > 1)
            return send(422, {
              message: "Validation Failed",
              errors: [{ message: "A pull request already exists for acme:add-vpc." }],
            })
          const { head } = JSON.parse(body) as { head: string }
          return send(201, { number: 7, html_url: `${web}/acme/infra/pull/7`, head: { ref: head } })
        }
        if (method === "POST" && url === "/api/v3/repos/acme/infra/issues/7/labels")
          return send(200, [])
        return send(404, { message: "Not Found" })
      })
    },
  )
  // The loopback address alone, which the leaf certificate names: no other
  // interface, so nothing off this machine reaches the stand-in.
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`
  const web = `https://${host}`
  return {
    host,
    web,
    ca: path.join(TLS_FIXTURES, "ca.pem"),
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

/** git, with no config but the test's, in `cwd`: what it printed. */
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
    const github = await githubStandIn()
    try {
      const origin = path.join(folder, "origin.git")
      // ssh's stand-in: the command ssh would run on the host, run here.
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
      await expect(
        prompt.getByRole("listitem").filter({ hasText: "<GitPullRequest> pr" }),
      ).toHaveText(
        "<GitPullRequest> pr (Open a pull request) may run commands and scripts on this computer, connect over the network, clone and change git repositories and push changes to remote repositories.",
      )
      await trust(page)

      // The form: the request, then the commit's settings, folded.
      await expect(pr.locator(".form-label")).toHaveText(["PR Title*", "PR Description", "Labels"])
      await expect(pr.getByRole("textbox", { name: "PR Title" })).toHaveValue("Add the VPC module")
      // The description is a box of several lines, which keeps the prop's \n.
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
      // pr waits for the change it carries.
      await expect(pr.getByText("Waiting for:")).toBeVisible()

      await run("origin")
      await block("infra")
        .getByRole("textbox", { name: "Git URL" })
        .fill(`${github.web}/acme/infra.git`)
      await run("infra", "Clone")
      await run("change")
      await run("github")

      await pr.getByRole("button", { name: "Create Pull Request", exact: true }).click()
      await expect(pr).toHaveAttribute("data-status", "Done")
      await expect(pr).toHaveAttribute("data-outcome", "success")
      await expect(pr.getByLabel("Log")).toContainText(
        `Opening a pull request on ${github.host} for acme/infra, from add-vpc into main`,
      )
      await expect(pr.getByLabel("Log")).toContainText(
        `Opened pull request #7: ${github.web}/acme/infra/pull/7`,
      )
      // The token is nowhere in the block, its log, form and outputs.
      await expect(pr).not.toContainText(TOKEN)
      await expect(pr.getByLabel("Outputs").locator("dt")).toHaveText(["PR_ID", "PR_URL"])
      await expect(pr.getByLabel("Outputs").locator("dd")).toHaveText([
        "7",
        `${github.web}/acme/infra/pull/7`,
      ])

      // origin has the branch, with the change committed on main's commit.
      expect(git(origin, "log", "--format=%s", "add-vpc").split("\n")).toEqual([
        "Changes from runbook",
        "First commit",
      ])
      expect(git(origin, "show", "add-vpc:modules/vpc/main.tf")).toBe('module "vpc" {}')
      // GitHub got the pull request and its label, each with the token.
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

      // Running it again with the same branch adds the new commit to the open request.
      await run("more")
      await pr.getByRole("button", { name: "Create Pull Request", exact: true }).click()
      await expect(pr).toHaveAttribute("data-status", "Done")
      await expect(pr).toHaveAttribute("data-outcome", "warning")
      await expect(pr.getByLabel("Log")).toContainText(
        "A pull request for add-vpc already exists. The commits were pushed to its branch, so they are part of it now.",
      )
      expect(git(origin, "show", "add-vpc:modules/vpc/variables.tf")).toBe('variable "cidr" {}')
      // Nor in the block after the second run, or in what the app printed.
      await expect(pr).not.toContainText(TOKEN)
      expect(output()).not.toContain(TOKEN)
    } finally {
      await github.close()
    }
  })

  test("names GitLabMergeRequest's form and button for a merge request", async ({
    launch,
  }, testInfo) => {
    const runbook = testInfo.outputPath("merge-request")
    fs.mkdirSync(runbook, { recursive: true })
    // As the first test: the runbook's git reads no config but this empty one.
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
    await expect(
      prompt.getByRole("listitem").filter({ hasText: "<GitLabMergeRequest> mr" }),
    ).toHaveText(
      "<GitLabMergeRequest> mr (Open a merge request) may run commands and scripts on this computer, connect over the network, clone and change git repositories and push changes to remote repositories.",
    )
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
    await expect(mr.getByText("Needs input: MR Title")).toBeVisible()
    await mr.getByRole("textbox", { name: "MR Title" }).fill("Add the VPC module")
    await expect(
      mr.getByRole("button", { name: "Create Merge Request", exact: true }),
    ).toBeVisible()
  })
})
