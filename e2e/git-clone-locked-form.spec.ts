import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const GIT_URL = "git@git.example.com:acme/infra.git"

const RUNBOOK = `# A slow clone

<GitClone id="clone" title="Clone the repository" />
`

const SLOW_SSH = `#!/bin/sh
for last; do :; done
cd "$(dirname "$0")" || exit 1
tries=0
while [ ! -e go ]; do
  tries=$((tries + 1))
  [ "$tries" -gt 450 ] && exit 1
  sleep 0.1
done
exec sh -c "git \${last#git-}"
`

test.describe("GitClone's form while it clones, in the window", () => {
  test("is read-only and grayed from Clone until the clone ends, keeps Cancel, then takes typing again with its value", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("forge")
    const runbook = path.join(folder, "runbook")
    fs.mkdirSync(runbook, { recursive: true })
    fs.writeFileSync(path.join(runbook, "runbook.mdx"), RUNBOOK)
    const ssh = path.join(folder, "ssh")
    fs.writeFileSync(ssh, SLOW_SSH, { mode: 0o755 })
    const gitconfig = path.join(folder, "gitconfig")
    fs.writeFileSync(gitconfig, "")
    const gitEnv = { GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" }
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: folder, env: { ...process.env, ...gitEnv }, stdio: "pipe" })
    git("init", "-q", "-b", "main", "work")
    fs.writeFileSync(path.join(folder, "work", "README.md"), "infra\n")
    git("-C", "work", "add", "README.md")
    const author = ["-c", "user.name=Test", "-c", "user.email=test@example.com"]
    git("-C", "work", ...author, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "Add README")
    git("clone", "-q", "--bare", "work", path.join("acme", "infra.git"))

    const { page } = await launch({ args: [runbook], env: { ...gitEnv, GIT_SSH_COMMAND: ssh } })
    await expectCleanRunbook(page)
    await trust(page)
    const clone = page.locator("#runbook-block-clone")
    const url = clone.getByRole("textbox", { name: "Git URL" })
    const gray = clone.locator(".form[data-gray]")
    const cancel = clone.getByRole("button", { name: "Cancel", exact: true })

    await url.fill(GIT_URL)
    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(url).not.toBeEditable()
    await expect(url).toHaveAttribute("readonly", "")
    await expect(url).toBeEnabled()
    await url.focus()
    await page.keyboard.press("End")
    await page.keyboard.type("-typed")
    await expect(url).toHaveValue(GIT_URL)
    await expect(gray).toBeVisible()
    await expect(cancel).toBeEnabled()
    await expect(clone).toHaveAttribute("data-status", "Running")

    fs.writeFileSync(path.join(folder, "go"), "")
    await expect(clone).toHaveAttribute("data-status", "Done")
    await expect(clone).toHaveAttribute("data-outcome", "success")
    await expect(gray).toHaveCount(0)

    await clone.getByRole("button", { name: "Clone again", exact: true }).click()
    await expect(url).toHaveValue(GIT_URL)
    await expect(url).toBeEditable()
    await url.fill(`${GIT_URL}-typed`)
    await expect(url).toHaveValue(`${GIT_URL}-typed`)
  })
})
