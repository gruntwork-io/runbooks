import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
)

function git(...args: ReadonlyArray<string>): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], {
    cwd: home,
    env: { ...environment, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  })
  if (exitCode !== 0) throw new Error(stderr.toString())
  return stdout.toString()
}

const theirs = path.join(home, "theirs")
const NAMING_THEIRS: Readonly<Record<string, string>> = {
  GIT_DIR: path.join(theirs, ".git"),
  GIT_COMMON_DIR: path.join(theirs, ".git"),
  GIT_INDEX_FILE: path.join(theirs, ".git/index"),
  GIT_OBJECT_DIRECTORY: path.join(theirs, ".git/objects"),
  GIT_WORK_TREE: theirs,
}
const REPOSITORY_NAMES = git("rev-parse", "--local-env-vars").trim().split("\n")
const fromGit = Object.fromEntries(
  REPOSITORY_NAMES.map((name) => [name, NAMING_THEIRS[name] ?? "1"]),
)
const GITS_OWN = `^(GIT_|(${REPOSITORY_NAMES.join("|")})=)`

const STARTS: Readonly<Record<string, string>> = {
  spawnSync: 'Bun.spawnSync(["sh", "-c", script], { cwd })',
  "spawnSync-cmd": 'Bun.spawnSync({ cmd: ["sh", "-c", script], cwd })',
  spawn: 'await Bun.spawn(["sh", "-c", script], { cwd }).exited',
  shell: "await Bun.$`sh -c ${script}`.cwd(cwd).quiet()",
  node: 'execFileSync("sh", ["-c", script], { cwd })',
}
const SCRIPT = `env | grep -E '${GITS_OWN}' | sort > env
git init -q && git add env && git config core.bare true`

const contentsOf = (folder: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [file, readFileSync(file, "latin1")])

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

  it("works in its own folder, not in the repository git names to a hook or to what `git rebase -x` runs", () => {
    git("init", "-q", theirs)
    const before = contentsOf(theirs)
    const file = path.join(home, "starts-git.test.ts")
    const tests = Object.entries(STARTS).map(([name, start]) => {
      const cwd = path.join(home, name)
      mkdirSync(cwd)
      return `it("${name}", async () => { const cwd = ${JSON.stringify(cwd)}; ${start} })`
    })
    writeFileSync(
      file,
      `import { it } from "bun:test"
import { execFileSync } from "node:child_process"
const script = ${JSON.stringify(SCRIPT)}
${tests.join("\n")}
`,
    )
    const { exitCode, stderr } = Bun.spawnSync([process.execPath, "test", file], {
      cwd: ROOT,
      env: { ...environment, ...fromGit },
    })
    expect(exitCode, stderr.toString()).toBe(0)
    expect(contentsOf(theirs)).toEqual(before)
    for (const name of Object.keys(STARTS)) {
      const made = (at: string) => readFileSync(path.join(home, name, at), "utf8")
      expect(made("env").trim().split("\n"), name).toEqual(SETTINGS)
      expect(made(".git/config"), name).toContain("bare = true")
    }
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
