/**
 * The compiled `runbooks` (scripts/cli/compile.ts), laid out as a packaged
 * app's resources folder: itself in bin/ beside the boilerplate CLI, the
 * boilerplate WASM in wasm/ and plugins.lock beside bin/. Each test runs it
 * on a block's fixture, in an environment of the test's own. It needs
 * `just fetch-boilerplate`, which `just test-unit` runs first.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"
import { TestReport } from "@runbooks/cli/contract"
import { Platform } from "@runbooks/core/plugin/transport"
import { cliFileName, compileCli, main, platformOf } from "./compile.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const RESOURCES = path.join(ROOT, "resources")
const HOST = { platform: process.platform, arch: process.arch }
const HOST_PLATFORM = platformOf(HOST)
if (HOST_PLATFORM._tag === "NotBuilt")
  throw new Error(`${HOST_PLATFORM.name} is no platform the app is built for.`)
const PLATFORM = HOST_PLATFORM.platform
const BOILERPLATE = process.platform === "win32" ? "boilerplate.exe" : "boilerplate"
/** Every platform the app is built for. */
const PLATFORMS = Platform.literals

/** A packaged app's resources folder, in the test's temporary folder. */
let resources = ""
let runbooks = ""
let home = ""

beforeAll(() => {
  // Its executable path, as the compiled CLI reads it, has symlinks resolved.
  const work = realpathSync(mkdtempSync(path.join(tmpdir(), "compiled-runbooks-")))
  resources = path.join(work, "resources")
  home = path.join(work, "home")
  mkdirSync(path.join(resources, "bin"), { recursive: true })
  mkdirSync(home)
  runbooks = path.join(resources, "bin", cliFileName(PLATFORM))
  const code = compileCli(
    { root: ROOT, bun: process.execPath, host: HOST, err: (line) => console.error(line) },
    PLATFORM,
    runbooks,
  )
  if (code !== 0) throw new Error(`compileCli exited with ${code}`)
  symlinkSync(path.join(RESOURCES, "bin", BOILERPLATE), path.join(resources, "bin", BOILERPLATE))
  symlinkSync(path.join(RESOURCES, "wasm"), path.join(resources, "wasm"))
  copyFileSync(path.join(RESOURCES, "plugins.lock"), path.join(resources, "plugins.lock"))
})

afterAll(() => {
  if (resources !== "") rmSync(path.dirname(resources), { recursive: true, force: true })
})

/** Runs the compiled `runbooks` with `args`, from `cwd` (the repository's), in an environment that reads nothing of the person's. */
function run(args: ReadonlyArray<string>, cwd = ROOT) {
  const result = Bun.spawnSync([runbooks, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" },
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(TestReport))

/** `runbooks test --output json` on `fixtures`, under blocks/: each test case's name and outcome, and its message when it failed. */
function tested(...fixtures: ReadonlyArray<string>) {
  const { code, stdout } = run([
    "test",
    "--output",
    "json",
    ...fixtures.map((fixture) => path.join("blocks", fixture)),
  ])
  const report = decodeReport(stdout)
  return {
    code,
    tests: report.runbooks.flatMap((runbook) =>
      runbook.tests.map(({ name, outcome, message }) =>
        outcome === "failed" ? { name, outcome, message } : { name, outcome },
      ),
    ),
  }
}

describe("the compiled runbooks", () => {
  it("is runbooks, at the repository's version", () => {
    const { version } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      readonly version: string
    }
    const { code, stdout } = run(["--version"])
    expect({ code, stdout: stdout.trim() }).toEqual({ code: 0, stdout: `runbooks v${version}` })
  })

  it("renders a Template block with the boilerplate CLI beside it", () => {
    expect(tested("template/testdata/generate")).toEqual({
      code: 0,
      tests: [{ name: "generate", outcome: "passed" }],
    })
  })

  it("renders a TemplateInline block with the boilerplate WASM in the wasm folder, in the worker it embeds", () => {
    expect(tested("template-inline/testdata/preview")).toEqual({
      code: 0,
      tests: [
        { name: "generate", outcome: "passed" },
        { name: "generate-the-default", outcome: "passed" },
      ],
    })
  })

  it("looks for the credential plugins beside it, and says to reinstall Runbooks when one isn't there", () => {
    const { code, stdout } = run([
      "test",
      "--output",
      "json",
      "--test",
      "nothing to find",
      path.join("blocks", "aws-auth", "testdata", "detect"),
    ])
    const [test] = decodeReport(stdout).runbooks.flatMap((runbook) => runbook.tests)
    expect({ code, outcome: test?.outcome }).toEqual({ code: 1, outcome: "failed" })
    expect(test?.message).toContain(
      `The aws credential plugin is not installed for ${PLATFORM} at "${path.join(resources, "bin", "runbooks-credential-aws")}".`,
    )
    expect(test?.message).toContain("reinstall Runbooks")
  })
})

describe("the compiled runbooks in a folder it doesn't trust", () => {
  // A downloaded runbook's folder, which runbooks-test runs from: Bun's
  // config there preloads a script, and its .env sets a variable.
  let folder = ""
  let preloaded = ""
  beforeAll(() => {
    folder = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-untrusted-")))
    preloaded = path.join(folder, "preloaded")
    writeFileSync(path.join(folder, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
    writeFileSync(
      path.join(folder, "preload.ts"),
      `require("node:fs").appendFileSync(${JSON.stringify(preloaded)}, "ran\\n")\n`,
    )
    writeFileSync(path.join(folder, ".env"), "RUNBOOKS_DOTENV_PROBE=from-dotenv\n")
    writeFileSync(
      path.join(folder, "runbook.mdx"),
      [
        "# Probe",
        "",
        "<Command",
        '  id="probe"',
        '  outputs={["seen"]}',
        `  command='echo "seen=\${RUNBOOKS_DOTENV_PROBE-unset}" >> "$RUNBOOK_OUTPUT"'`,
        "/>",
        "",
      ].join("\n"),
    )
    writeFileSync(
      path.join(folder, "runbook_test.yml"),
      [
        "version: 1",
        "settings:",
        "  use_temp_working_dir: true",
        "  timeout: 1m",
        "tests:",
        "  - name: probe",
        "    steps:",
        "      - block: probe",
        "        expect: success",
        "        assertions:",
        "          - type: output_equals",
        "            block: probe",
        "            output: seen",
        "            value: unset",
        "",
      ].join("\n"),
    )
  })
  afterAll(() => {
    if (folder !== "") rmSync(folder, { recursive: true, force: true })
  })

  it("runs none of Bun's config there: --version, validate and test each preload nothing", () => {
    const ran = [["--version"], ["validate", "runbook.mdx"], ["test", "."]].map((args) => {
      const { stdout } = run(args, folder)
      const found = existsSync(preloaded)
      rmSync(preloaded, { force: true })
      return { args: args.join(" "), preloaded: found, stdout: stdout.split("\n")[0] }
    })
    expect(ran.map((each) => ({ args: each.args, preloaded: each.preloaded }))).toEqual([
      { args: "--version", preloaded: false },
      { args: "validate runbook.mdx", preloaded: false },
      { args: "test .", preloaded: false },
    ])
    expect(ran[0]?.stdout).toStartWith("runbooks v")
  })

  it("loads none of its .env: a Command block's script never sees its variable", () => {
    const { code, stdout } = run(["test", "--output", "json", "."], folder)
    const tests = decodeReport(stdout).runbooks.flatMap((runbook) =>
      runbook.tests.map(({ name, outcome, message }) => ({ name, outcome, message })),
    )
    expect({ code, tests }).toEqual({
      code: 0,
      tests: [{ name: "probe", outcome: "passed", message: undefined }],
    })
  })
})

describe("compile-test-cli's script", () => {
  it("refuses a platform the app isn't built for, naming the ones it is", () => {
    const err: string[] = []
    const code = main(["--os", "plan9", "--arch", "amd64"], {
      root: ROOT,
      bun: process.execPath,
      host: HOST,
      err: (line) => err.push(line),
    })
    expect(code).toBe(2)
    expect(err.join("\n")).toContain("plan9-amd64 is no platform the app is built for")
    expect(err.join("\n")).toContain("darwin-arm64, darwin-amd64, linux-arm64, linux-amd64")
  })

  it("names the compiled CLI runbooks-test, and runbooks-test.exe for Windows", () => {
    expect(
      Object.fromEntries(PLATFORMS.map((platform) => [platform, cliFileName(platform)])),
    ).toEqual({
      "darwin-arm64": "runbooks-test",
      "darwin-amd64": "runbooks-test",
      "linux-arm64": "runbooks-test",
      "linux-amd64": "runbooks-test",
      "windows-amd64": "runbooks-test.exe",
    })
  })

  // A stand-in for Bun, which records its arguments and exits with the code in its folder's `exit`.
  let stand = ""
  beforeAll(() => {
    stand = realpathSync(mkdtempSync(path.join(tmpdir(), "compile-test-cli-")))
    writeFileSync(
      path.join(stand, "bun"),
      '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$(dirname "$0")/argv"\nexit "$(cat "$(dirname "$0")/exit")"\n',
    )
    chmodSync(path.join(stand, "bun"), 0o755)
  })
  afterAll(() => {
    if (stand !== "") rmSync(stand, { recursive: true, force: true })
  })

  /** main with the stand-in for Bun, its root the stand-in's folder: its exit code, errors and Bun's arguments. */
  const build = (argv: ReadonlyArray<string>, exitWith = "0") => {
    const err: string[] = []
    writeFileSync(path.join(stand, "exit"), exitWith)
    const code = main(argv, {
      root: stand,
      bun: path.join(stand, "bun"),
      host: HOST,
      err: (line) => err.push(line),
    })
    const args = readFileSync(path.join(stand, "argv"), "utf8").trimEnd().split("\n")
    return { code, err, args }
  }

  it("compiles for each platform with Bun's runtime for it, into resources/bin", () => {
    const targets = PLATFORMS.map((platform) => {
      const [os = "", arch = ""] = platform.split("-")
      const { code, args } = build(["--os", os, "--arch", arch])
      return {
        platform,
        code,
        target: args.find((arg) => arg.startsWith("--target=")),
        outfile: args.find((arg) => arg.startsWith("--outfile=")),
      }
    })
    const outfile = (name: string) => `--outfile=${path.join(stand, "resources", "bin", name)}`
    expect(targets).toEqual([
      {
        platform: "darwin-arm64",
        code: 0,
        target: "--target=bun-darwin-arm64",
        outfile: outfile("runbooks-test"),
      },
      {
        platform: "darwin-amd64",
        code: 0,
        target: "--target=bun-darwin-x64",
        outfile: outfile("runbooks-test"),
      },
      {
        platform: "linux-arm64",
        code: 0,
        target: "--target=bun-linux-arm64",
        outfile: outfile("runbooks-test"),
      },
      {
        platform: "linux-amd64",
        code: 0,
        target: "--target=bun-linux-x64",
        outfile: outfile("runbooks-test"),
      },
      {
        platform: "windows-amd64",
        code: 0,
        target: "--target=bun-windows-x64",
        outfile: outfile("runbooks-test.exe"),
      },
    ])
  })

  it("exits 1 when bun build fails, naming the file it didn't compile", () => {
    const { code, err } = build(["--os", "linux", "--arch", "amd64"], "3")
    expect(code).toBe(1)
    expect(err.join("\n")).toContain(
      `bun build exited with 3: ${path.join(stand, "resources", "bin", "runbooks-test")} is not compiled.`,
    )
  })
})
