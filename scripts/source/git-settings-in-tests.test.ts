import { afterAll, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "../..")
const SETTINGS = ["GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1"]
const NAMES = SETTINGS.map((setting) => setting.split("=")[0] ?? "")

const home = mkdtempSync(path.join(tmpdir(), "git-settings-"))
writeFileSync(path.join(home, ".gitconfig"), "[user\n")
afterAll(() => rmSync(home, { recursive: true, force: true }))

const HOW =
  "run bun test from the repository's root, whose .env.test it loads, with neither variable set in your shell"

const environment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !NAMES.includes(name)),
)

describe("git in a test", () => {
  it("reads neither the settings of the person running it nor the machine's", () => {
    expect(
      NAMES.map((name) => `${name}=${process.env[name]}`),
      HOW,
    ).toEqual(SETTINGS)
    const { exitCode, stdout, stderr } = Bun.spawnSync(
      ["git", "config", "--list", "--show-scope"],
      {
        cwd: home,
        env: { ...process.env, HOME: home },
      },
    )
    expect([exitCode, stderr.toString()]).toEqual([0, ""])
    const scopes = stdout
      .toString()
      .split("\n")
      .map((line) => line.split("\t")[0])
    expect(scopes.filter((scope) => scope === "global" || scope === "system")).toEqual([])
  })

  it("reads neither in an end-to-end spec: Playwright's config loads .env.test", () => {
    const config = path.join(ROOT, "e2e/playwright.config.ts")
    const print = `await import(${JSON.stringify(config)})
      for (const name of ${JSON.stringify(NAMES)}) console.log(name + "=" + process.env[name])`
    const { stdout } = Bun.spawnSync([process.execPath, "-e", print], {
      cwd: home,
      env: environment,
    })
    expect(stdout.toString().trim().split("\n")).toEqual(SETTINGS)
  })

  it("is all that .env.test sets", () => {
    const lines = readFileSync(path.join(ROOT, ".env.test"), "utf8").trim().split("\n")
    expect(lines).toEqual(SETTINGS)
  })
})
