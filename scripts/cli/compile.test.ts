import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"
import { CLI_ALIASES, TestReport } from "@runbooks/cli/contract"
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
const PLATFORMS = Platform.literals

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

describe("the compiled runbooks, stopped twice", () => {
  it("leaves no copy of a sign-in plugin that is still starting", async () => {
    const stand = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-stopped-")))
    const bin = path.join(stand, "resources", "bin")
    const tmp = path.join(stand, "tmp")
    const pidsFile = path.join(stand, "pids")
    mkdirSync(bin, { recursive: true })
    mkdirSync(tmp)
    copyFileSync(runbooks, path.join(bin, cliFileName(PLATFORM)))
    const plugin = `#!/bin/sh\necho $$ >> "${pidsFile}"\nexec sleep 300\n`
    writeFileSync(path.join(bin, "runbooks-credential-google"), plugin)
    const sha256 = createHash("sha256").update(plugin).digest("hex")
    writeFileSync(
      path.join(stand, "resources", "plugins.lock"),
      JSON.stringify({
        plugins: [
          { name: "google", kind: "credential", version: "0.0.0", sha256: { [PLATFORM]: sha256 } },
        ],
      }),
    )
    const plugins = () =>
      existsSync(pidsFile)
        ? readFileSync(pidsFile, "utf8").split("\n").filter(Boolean).map(Number)
        : []
    let stderr = ""
    const cli = spawn(
      path.join(bin, cliFileName(PLATFORM)),
      ["test", path.join(ROOT, "blocks/google-auth/testdata/detect")],
      {
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp },
        stdio: ["ignore", "ignore", "pipe"],
      },
    )
    cli.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const exited = new Promise<number | null>((resolve) => {
      cli.on("exit", resolve)
    })
    const until = async (what: string, holds: () => boolean) => {
      const by = Date.now() + 30_000
      while (!holds()) {
        if (Date.now() > by) throw new Error(`Gave up after 30 s waiting for ${what}: ${stderr}`)
        await Bun.sleep(5)
      }
    }
    try {
      await until("the plugin", () => plugins().length > 0)
      expect(readdirSync(tmp).filter((name) => name.startsWith("plugin-"))).not.toEqual([])
      cli.kill("SIGINT")
      await until("the first stop", () => stderr.includes("Stopping:"))
      cli.kill("SIGTERM")
      expect(await exited).toBe(143)
      expect(readdirSync(tmp)).toEqual([])
    } finally {
      for (const pid of [...plugins(), ...(cli.exitCode === null ? [cli.pid!] : [])])
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
      rmSync(stand, { recursive: true, force: true })
    }
  }, 60_000)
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

  it("names the compiled CLI by one of the names the CLI answers to besides its own", () => {
    expect(
      PLATFORMS.filter(
        (platform) =>
          !(CLI_ALIASES as ReadonlyArray<string>).includes(
            cliFileName(platform).replace(/\.exe$/, ""),
          ),
      ),
    ).toEqual([])
  })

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
