import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const at = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined)

const ROOT = path.join(import.meta.dir, "..")
const SCRIPT = path.join(ROOT, ".github/scripts/ci/apt-tries.sh")

let scratch = ""
beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "apt-tries-"))
})
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

const stub = (dir: string, name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(path.join(dir, name), 0o755)
}

const AZURE = "http://azure.archive.ubuntu.com/ubuntu/\tpriority:1"
const ARCHIVE = "https://archive.ubuntu.com/ubuntu/\tpriority:2"
const SECURITY = "https://security.ubuntu.com/ubuntu/\tpriority:3"
const IMAGE_MIRRORS = [AZURE, ARCHIVE, SECURITY]

const runTries = (
  exits: ReadonlyArray<number>,
  args: ReadonlyArray<string> = [],
  mirrors?: ReadonlyArray<string>,
  variables: Readonly<Record<string, string>> = {},
) => {
  const bin = path.join(scratch, "bin")
  const log = path.join(scratch, "log")
  const count = path.join(scratch, "count")
  const list = path.join(scratch, "apt-mirrors.txt")
  const seen = path.join(scratch, "seen")
  mkdirSync(bin)
  writeFileSync(log, "")
  writeFileSync(seen, "")
  if (mirrors !== undefined) writeFileSync(list, mirrors.map((line) => `${line}\n`).join(""))
  stub(bin, "sudo", `echo "sudo $1" >> "${log}"\nexec "$@"`)
  stub(bin, "dpkg", `echo "dpkg $*" >> "${log}"`)
  stub(bin, "timeout", `echo "timeout $1 $2" >> "${log}"\nshift 2\nexec "$@"`)
  stub(
    bin,
    "install-packages",
    [
      `n=$(( $(cat "${count}" 2>/dev/null || echo 0) + 1 ))`,
      `echo "$n" > "${count}"`,
      `if [ -f "${list}" ]; then { cat "${list}"; echo "--"; } >> "${seen}"; else echo "--" >> "${seen}"; fi`,
      `printf 'install-packages' >> "${log}"; if [ $# -gt 0 ]; then printf ' [%s]' "$@" >> "${log}"; fi; echo >> "${log}"`,
      `exits=(${exits.join(" ")})`,
      `exit "\${exits[$((n - 1))]}"`,
    ].join("\n"),
  )
  const result = Bun.spawnSync(["bash", SCRIPT, "install-packages", ...args], {
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      HOME: scratch,
      APT_MIRRORS_FILE: list,
      ...variables,
    },
  })
  const lines = (text: string) => text.split("\n").filter(Boolean)
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    calls: lines(readFileSync(log, "utf8")),
    tried: readFileSync(seen, "utf8").split("--\n").slice(0, -1).map(lines),
    after: existsSync(list) ? lines(readFileSync(list, "utf8")) : undefined,
  }
}

describe("apt-tries.sh", () => {
  it("runs a try that succeeds once, as root, stopped after 2 minutes, with a grace for KILL", () => {
    const { code, stderr, calls } = runTries([0], ["-y", "two words", "$HOME", "*"])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(calls).toEqual([
      "sudo env",
      "timeout --kill-after=10 120",
      "install-packages [-y] [two words] [$HOME] [*]",
    ])
  })

  it("gives each try the seconds APT_TRY_SECONDS names, and says so", () => {
    const { stderr, calls } = runTries([100, 0], [], undefined, { APT_TRY_SECONDS: "900" })
    expect(calls.filter((call) => call.startsWith("timeout"))).toEqual([
      "timeout --kill-after=10 900",
      "timeout --kill-after=10 900",
    ])
    expect(stderr).toContain("ran past 900 seconds")
  })

  it("tries again after a failed try, finishing dpkg's configuring first, and warns of the failed one", () => {
    const { code, stderr, calls } = runTries([100, 0])
    expect(code).toBe(0)
    expect(
      calls.filter((call) => call.startsWith("install-packages") || call.startsWith("dpkg")),
    ).toEqual(["install-packages", "dpkg --configure -a", "install-packages"])
    expect(stderr).toBe(
      "::warning::install-packages failed or ran past 120 seconds (exit 100, try 1 of 3).\n",
    )
  })

  it("goes to the next mirror for each later try, keeping each line as it is, and prints the list", () => {
    const { code, stdout, tried, after } = runTries([124, 124, 0], [], IMAGE_MIRRORS)
    expect(code).toBe(0)
    expect(tried).toEqual([IMAGE_MIRRORS, [ARCHIVE, SECURITY], [SECURITY]])
    expect(after).toEqual([SECURITY])
    expect(stdout).toContain(`The next try uses these:\n${ARCHIVE}\n${SECURITY}\n`)
    expect(stdout).toContain(`apt's mirrors, in order:\n${AZURE}\n`)
  })

  it("keeps the last mirror when only one is left, and says so", () => {
    const { code, stdout, tried, after } = runTries([124, 124, 124], [], [AZURE])
    expect(code).toBe(1)
    expect(tried).toEqual([[AZURE], [AZURE], [AZURE]])
    expect(after).toEqual([AZURE])
    expect(stdout).toContain("One mirror is left, so the next try uses it again.")
  })

  it("tries again on the same sources where there is no mirror list, and says so", () => {
    const { code, stdout, after } = runTries([100, 0])
    expect(code).toBe(0)
    expect(after).toBeUndefined()
    expect(stdout).toContain("No mirror list at ")
  })

  it("stops after 3 tries stopped by their time limit, warning of each, and fails", () => {
    const { code, stderr, calls } = runTries([124, 124, 124, 0])
    expect(code).toBe(1)
    expect(calls.filter((call) => call.startsWith("install-packages"))).toHaveLength(3)
    expect(calls.filter((call) => call.startsWith("dpkg"))).toHaveLength(2)
    expect(stderr.split("\n").filter(Boolean)).toEqual([
      "::warning::install-packages failed or ran past 120 seconds (exit 124, try 1 of 3).",
      "::warning::install-packages failed or ran past 120 seconds (exit 124, try 2 of 3).",
      "::warning::install-packages failed or ran past 120 seconds (exit 124, try 3 of 3).",
      "::error::install-packages failed 3 times.",
    ])
  })
})

const runs = readdirSync(path.join(ROOT, ".github/workflows"))
  .filter((file) => file.endsWith(".yml"))
  .flatMap((file) => {
    const workflow: unknown = Bun.YAML.parse(
      readFileSync(path.join(ROOT, ".github/workflows", file), "utf8"),
    )
    const jobs = at(workflow, "jobs")
    return Object.entries(isRecord(jobs) ? jobs : {}).flatMap(([job, value]) => {
      const steps = at(value, "steps")
      return (Array.isArray(steps) ? steps : []).flatMap((step: unknown) => {
        const run = at(step, "run")
        return typeof run === "string" ? [{ file, job, run }] : []
      })
    })
  })

const APT = /\b(?:apt|apt-get)\b|\binstall-deps\b|--with-deps\b/u

const scripts = readdirSync(path.join(ROOT, ".github/scripts"), {
  recursive: true,
  encoding: "utf8",
})
  .filter((file) => file.endsWith(".sh"))
  .map((file) => ({ file, text: readFileSync(path.join(ROOT, ".github/scripts", file), "utf8") }))

describe("the CI scripts' apt installs", () => {
  it("each run through apt-tries.sh, beside the script", () => {
    const calls = scripts
      .filter(({ file }) => path.join(ROOT, ".github/scripts", file) !== SCRIPT)
      .flatMap(({ file, text }) =>
        text
          .split("\n")
          .filter((line) => !line.trimStart().startsWith("#") && APT.test(line))
          .map((line) => ({ file, line: line.trim() })),
      )
    const outside = calls
      .filter(
        ({ line }) => !line.startsWith('"$here/apt-tries.sh" ') || line.includes("--with-deps"),
      )
      .map(({ file, line }) => `${file}: ${line}`)
    expect(outside).toEqual([])
    expect([...new Set(calls.map(({ file }) => path.basename(file)))]).toEqual([
      "deb-in-container.sh",
    ])
  })
})

describe("the workflows' apt installs", () => {
  it("give the container the .deb is installed in its seconds a try, which docker does not pass on", () => {
    const commands = runs
      .flatMap(({ run }) => run.replaceAll(/\\\n\s*/gu, "").split("\n"))
      .filter((line) => line.includes("docker run") || line.includes("deb-in-container.sh"))
    expect(commands).toEqual([expect.stringMatching(/docker run .*-e APT_TRY_SECONDS=300 /u)])
  })

  it("each run through apt-tries.sh, and none asks Playwright for its deps with its browser", () => {
    const outside = runs.flatMap(({ file, job, run }) =>
      run
        .split("\n")
        .filter((line) => APT.test(line))
        .filter(
          (line) =>
            !/^\s*\.github\/scripts\/ci\/apt-tries\.sh\s/u.test(line) ||
            line.includes("--with-deps"),
        )
        .map((line) => `${file} ${job}: ${line.trim()}`),
    )
    expect(outside).toEqual([])
    expect(existsSync(SCRIPT)).toBe(true)
    expect(
      [
        ...new Set(runs.filter(({ run }) => run.includes("apt-tries.sh")).map(({ job }) => job)),
      ].sort(),
    ).toEqual(["baseline-gate", "test-e2e", "test-e2e-packaged", "test-unit"])
  })
})
