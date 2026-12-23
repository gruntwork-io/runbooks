import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { TestInfo } from "@playwright/test"

const WALK = path.join(import.meta.dirname, "runbooks", "walk")

export interface GitHubOnDisk {
  readonly env: Readonly<Record<string, string>>
  readonly token: string
}

/** A github.com that git reads from the test's own folder: acme/runbooks, with walk/ and `files`. */
export function githubOnDisk(
  testInfo: TestInfo,
  files: Readonly<Record<string, string>> = {},
): GitHubOnDisk {
  const root = testInfo.outputPath("github")
  const remotes = path.join(root, "remotes")
  const repo = path.join(remotes, "acme", "runbooks.git")
  fs.mkdirSync(path.join(repo, "walk"), { recursive: true })
  fs.copyFileSync(path.join(WALK, "runbook.mdx"), path.join(repo, "walk", "runbook.mdx"))
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), text)
  const home = path.join(root, "home")
  fs.mkdirSync(home)
  const gitconfig = path.join(root, "gitconfig")
  fs.writeFileSync(gitconfig, `[url "file://${remotes}/"]\n\tinsteadOf = https://github.com/\n`)
  // Built at runtime so secret scanners don't flag the fixture.
  const token = ["e2e", "not", "a", "real", "token"].join("-")
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GH_CONFIG_DIR: path.join(home, ".config", "gh"),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GH_HOST: "github.com",
    GITHUB_TOKEN: token,
    GH_TOKEN: token,
  }
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.email=e2e@example.com",
        "-c",
        "user.name=E2E",
        "-c",
        "commit.gpgsign=false",
      ].concat(args),
      { cwd: repo, stdio: "pipe", env: { ...process.env, ...env } },
    )
  git("init", "-b", "main")
  git("add", ".")
  git("commit", "-m", "The walk runbook")
  return { env, token }
}
