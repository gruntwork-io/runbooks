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

/**
 * .github/scripts/ci/apt-tries.sh, which runs CI's apt installs in bounded
 * tries, run with bash and stubs for `sudo`, `dpkg` and `timeout`: `sudo`
 * and `timeout` log their arguments and run the command, so each try's
 * exit is the command's. That `timeout` stops a try is coreutils'; what is
 * tested here is what the script does with each try's exit.
 */
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `value`'s `key`, when `value` is a map. */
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

/** Writes an executable bash script `name` into `dir`. */
const stub = (dir: string, name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(path.join(dir, name), 0o755)
}

/**
 * Runs the script on `install-packages` with `args`, which exits with
 * `exits` in turn, one per try. Gives the script's exit and stderr, and
 * the log of each stub's call, one per line.
 */
const runTries = (exits: ReadonlyArray<number>, args: ReadonlyArray<string> = []) => {
  const bin = path.join(scratch, "bin")
  const log = path.join(scratch, "log")
  const count = path.join(scratch, "count")
  mkdirSync(bin)
  writeFileSync(log, "")
  stub(bin, "sudo", `echo "sudo $1" >> "${log}"\nexec "$@"`)
  stub(bin, "dpkg", `echo "dpkg $*" >> "${log}"`)
  // timeout --kill-after=N SECONDS command...: logs its bounds, then runs the command.
  stub(bin, "timeout", `echo "timeout $1 $2" >> "${log}"\nshift 2\nexec "$@"`)
  stub(
    bin,
    "install-packages",
    [
      `n=$(( $(cat "${count}" 2>/dev/null || echo 0) + 1 ))`,
      `echo "$n" > "${count}"`,
      `printf 'install-packages' >> "${log}"; if [ $# -gt 0 ]; then printf ' [%s]' "$@" >> "${log}"; fi; echo >> "${log}"`,
      `exits=(${exits.join(" ")})`,
      `exit "\${exits[$((n - 1))]}"`,
    ].join("\n"),
  )
  const result = Bun.spawnSync(["bash", SCRIPT, "install-packages", ...args], {
    env: { PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, HOME: scratch },
  })
  return {
    code: result.exitCode,
    stderr: result.stderr.toString(),
    calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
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

/** The workflows, each step's `run` with the job it is in. */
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

describe("the workflows' apt installs", () => {
  it("each run through apt-tries.sh, and none asks Playwright for its deps with its browser", () => {
    const APT = /\b(?:apt|apt-get)\b|\binstall-deps\b|--with-deps\b/u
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
    ).toEqual(["baseline-gate", "test-e2e", "test-e2e-packaged"])
  })
})
