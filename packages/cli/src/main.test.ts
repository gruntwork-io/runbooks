import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import * as blocks from "@runbooks/blocks"
import { blocksOf, isAlias, type Registry } from "@runbooks/blocks-core/registry"
import { STOP_GRACE_MS } from "@runbooks/core/services/ProcessSpawner"
import { scriptEnvironment } from "@runbooks/platform-node/layers/ProcessEnvironment"
import { EXIT, TestReport, ValidateReport } from "./contract.ts"
import { runCliForTest, tempFolder } from "./test-utils/runCliForTest.ts"

const MAIN = path.join(import.meta.dirname, "main.ts")
const FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/end-to-end")

const GIT_DIR_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/command/testdata/git-dir",
)

const PROGRAMS_FIXTURE = path.resolve(import.meta.dirname, "../../../e2e/runbooks/windows-programs")

let folder: ReturnType<typeof tempFolder>

/** For a describe whose tests run one at a time, and so can share `folder`. */
const eachInItsFolder = () => {
  beforeEach(() => {
    folder = tempFolder()
  })

  afterEach(() => {
    folder.remove()
  })
}

describe("runbooks test", () => {
  eachInItsFolder()

  const runTest = (testFile?: string) => {
    const runbook = path.join(folder.path, "end-to-end")
    const home = path.join(folder.path, "home")
    cpSync(FIXTURE, runbook, { recursive: true })
    if (testFile !== undefined) writeFileSync(path.join(runbook, "runbook_test.yml"), testFile)
    mkdirSync(home)
    const ran = spawnSync(process.execPath, [MAIN, "test", runbook], {
      env: { PATH: process.env["PATH"], HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      encoding: "utf8",
      timeout: 60_000,
    })
    return { ran, runbook, home }
  }

  it("runs a runbook's scripts with no window, from a copy of it, and exits 0 when its tests pass", () => {
    const { ran, runbook, home } = runTest()
    expect(ran.stdout).toContain("✓ end-to-end")
    expect(ran.stdout).toContain("Results: 1 passed, 0 failed, 0 skipped")
    expect(ran.status).toBe(0)
    expect(readdirSync(runbook).sort()).toEqual(["runbook.mdx", "runbook_test.yml", "scripts"])
    expect(readdirSync(home)).toEqual([])
  })

  it("exits 1 when a test fails, saying which step", () => {
    const { ran } = runTest(
      "version: 1\ntests:\n  - name: wrong\n    steps:\n      - block: fails\n        expect: success\n",
    )
    expect(ran.stdout).toContain("✗ wrong")
    expect(ran.stdout).toContain("fails")
    expect(ran.stdout).toContain("Results: 0 passed, 1 failed, 0 skipped")
    expect(ran.status).toBe(1)
  })

  it("gives a script no repository named to what started it, such as a git hook, but one the test file or an earlier block names", () => {
    const runbook = path.join(folder.path, "git-dir")
    cpSync(GIT_DIR_FIXTURE, runbook, { recursive: true })
    appendFileSync(
      path.join(runbook, "runbook_test.yml"),
      `
  - name: the test file names one
    env: { GIT_DIR: /test/.git }
    steps:
      - block: started
        assertions:
          - { type: output_equals, block: started, output: git_dir, value: /test/.git }
`,
    )
    const ran = spawnSync(process.execPath, [MAIN, "test", runbook], {
      env: {
        PATH: process.env["PATH"],
        HOME: folder.path,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        GIT_DIR: "/hook/.git",
      },
      encoding: "utf8",
      timeout: 60_000,
    })
    expect(ran.stdout).toContain("Results: 2 passed, 0 failed, 0 skipped")
    expect(ran.status).toBe(0)
  }, 90_000)

  it("gives a script no NoDefaultCurrentDirectoryInExePath from the environment made for Windows", () => {
    cpSync(PROGRAMS_FIXTURE, folder.path, { recursive: true })
    const env = scriptEnvironment("win32", {
      PATH: process.env["PATH"],
      HOME: folder.path,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      PLANTED_PROGRAM: MAIN,
    })
    const ran = spawnSync(process.execPath, [MAIN, "test", folder.path], {
      env,
      encoding: "utf8",
      timeout: 60_000,
    })
    expect(ran.stdout).toContain("✓ planted")
    expect(ran.status).toBe(0)
  })

  it.each([
    { argv: ["notes.txt"], type: "NotARunbook" },
    { argv: ["notes.txt", "--nope"], type: "BadFlag" },
  ])("given $argv, has in its junit report the $type that stderr says", async ({ argv, type }) => {
    writeFileSync(path.join(folder.path, "notes.txt"), "Some notes.\n")
    const { code, stdout, stderr } = await runCliForTest(["test", ...argv, "--output", "junit"], {
      registry: blocks,
      cwd: folder.path,
    })
    expect(code).toBe(EXIT.failure)
    const words = stderr.split("\n").at(-1)
    expect(Bun.XML.parse(stdout)).toMatchObject({
      testsuites: {
        testsuite: { testcase: { error: { "@type": type, "@message": words, "#text": words } } },
      },
    })
  })
})

describe("a TMPDIR runbooks can't make a folder in", () => {
  eachInItsFolder()

  it("fails runbooks test, with TMPDIR a folder that isn't there, saying why and what to set, exit 1 and no stack", () => {
    const tmp = path.join(folder.path, "tmp")
    const rb = path.join(folder.path, "rb")
    mkdirSync(rb)
    writeFileSync(path.join(rb, "runbook.mdx"), "# Hello\n")
    writeFileSync(path.join(rb, "runbook_test.yml"), "version: 1\ntests:\n  - name: opens\n")
    const ran = spawnSync(process.execPath, [MAIN, "test", "rb", "--output", "json"], {
      cwd: folder.path,
      env: {
        PATH: process.env["PATH"],
        HOME: folder.path,
        TMPDIR: tmp,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
      encoding: "utf8",
      timeout: 60_000,
    })
    expect(ran.status).toBe(EXIT.failure)
    expect(ran.stderr).toStartWith(
      "A temporary folder to open the runbooks in could not be made: ENOENT: ",
    )
    expect(ran.stderr).toContain(path.join(tmp, "runbooks-open-"))
    expect(ran.stderr.trimEnd()).toEndWith(
      "Set TMPDIR (TEMP on Windows) to a folder you can write to.",
    )
    expect(ran.stderr).not.toMatch(/^\s+at /m)
    const report = Schema.decodeUnknownSync(TestReport)(JSON.parse(ran.stdout))
    expect(report.failure).toMatchObject({ _tag: "NoTempFolder" })
    expect(report.failure?._tag === "NoTempFolder" && report.failure.message).toStartWith(
      "ENOENT: ",
    )
    expect(report.runbooks).toEqual([])
  })
})

describe("the test binary has no open", () => {
  eachInItsFolder()

  const runbooks = (...argv: string[]) =>
    spawnSync(process.execPath, [MAIN, ...argv], {
      cwd: folder.path,
      env: { PATH: process.env["PATH"], HOME: folder.path, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      encoding: "utf8",
      timeout: 60_000,
    })

  const inProcess = (...argv: string[]) =>
    runCliForTest(argv, { registry: blocks, cwd: folder.path })

  it("lists test, validate and mcp, and nothing else", async () => {
    const help = await inProcess("--help")
    expect(help.code).toBe(EXIT.success)
    const listed = (help.stdout.split("\nSUBCOMMANDS\n")[1] ?? "")
      .split("\n\n")[0]!
      .split("\n")
      .map((line) => line.trim().split(/\s+/u)[0])
      .filter((name) => name !== "")
    expect(listed).toEqual(["test", "validate", "mcp"])
  })

  it("with no command, lists the commands it has on stderr, prints nothing on stdout, and exits 1", async () => {
    const ran = await inProcess()
    expect({ status: ran.code, stdout: ran.stdout }).toEqual({ status: EXIT.failure, stdout: "" })
    for (const command of ["test", "validate", "mcp"]) expect(ran.stderr).toContain(command)
  })

  it("answers open, and a bare source, as it answers any command it does not have: the commands it has on stderr, nothing on stdout, exit 1", async () => {
    // One as a process, for the real streams and exit status, and the rest in this one.
    for (const argv of [["open"], ["open", "./rb"], ["./rb"], ["frobnicate"]]) {
      const ran =
        argv.length === 1 && argv[0] === "open"
          ? runbooks(...argv)
          : await inProcess(...argv).then((run) => ({ ...run, status: run.code }))
      expect({ argv, status: ran.status, stdout: ran.stdout }).toEqual({
        argv,
        status: EXIT.failure,
        stdout: "",
      })
      expect(ran.stderr).toContain(argv[0]!)
      expect(ran.stderr).toMatch(/unknown/iu)
      for (const command of ["test", "validate", "mcp"]) expect(ran.stderr).toContain(command)
      expect(ran.stderr).not.toMatch(/not built/iu)
    }
  })
})

describe("stopping a command while it opens a runbook", () => {
  eachInItsFolder()

  const FORM_TAG = ((registry: Registry) =>
    Object.keys(registry).find((name) => {
      const entry = registry[name]!
      return (
        !isAlias(entry) &&
        blocksOf(registry, name).some((block) => block.ignoredSettings !== undefined)
      )
    }))(blocks)

  const opening = async (argv: ReadonlyArray<string>, madeAs: string, blocksIn = 3000) => {
    const rb = path.join(folder.path, "rb")
    const tmp = path.join(folder.path, "tmp")
    mkdirSync(tmp)
    const forms = Array.from({ length: blocksIn }, (_, i) => `f${i}`)
    for (const form of forms) {
      mkdirSync(path.join(rb, form), { recursive: true })
      writeFileSync(
        path.join(rb, form, "boilerplate.yml"),
        "variables:\n  - name: Region\n    default: us-east-1\n",
      )
    }
    writeFileSync(
      path.join(rb, "runbook.mdx"),
      `# Slow\n\n${forms.map((form) => `<${FORM_TAG} id="${form}" path="${form}" />`).join("\n\n")}\n`,
    )
    const cli = spawn(process.execPath, [MAIN, ...argv], {
      cwd: folder.path,
      env: {
        PATH: process.env["PATH"],
        HOME: folder.path,
        TMPDIR: tmp,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
    })
    let stdout = ""
    let stderr = ""
    cli.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    cli.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    const exited = new Promise<number | null>((resolve) => {
      cli.on("close", (status) => resolve(status))
    })
    const until = async (holds: () => boolean, what: string) => {
      const by = Date.now() + 30_000
      while (!holds()) {
        if (Date.now() > by) throw new Error(`No ${what} in 30 s. stderr: ${stderr}`)
        await Bun.sleep(5)
      }
    }
    const made = () => readdirSync(tmp).filter((name) => name.startsWith(madeAs))
    await until(() => made().length === 1, "temporary folder")
    return {
      cli,
      exited,
      until,
      stdout: () => stdout,
      stderr: () => stderr,
      left: () => readdirSync(tmp),
    }
  }

  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)
    it(`ends runbooks validate on a second ${signal}, saying so, with ${code}, no report, and no folder left`, async () => {
      const run = await opening(["validate", "rb", "--output", "json"], "runbooks-open-")
      run.cli.kill(signal)
      await run.until(() => run.stderr().includes("Stopping:"), "first stop")
      run.cli.kill(signal)
      expect(await run.exited).toBe(code)
      expect(run.stderr()).toBe(
        "Stopping: checking no more runbooks. Press Ctrl-C again to stop at once.\nStopped at once.\n",
      )
      expect(run.stdout()).toBe("")
      expect(run.left()).toEqual([])
    }, 60_000)

  it("stops runbooks validate in order when its terminal closes: a report that says Cancelled, exit 1, and no folder left", async () => {
    mkdirSync(path.join(folder.path, "later"))
    writeFileSync(path.join(folder.path, "later/runbook.mdx"), "# Later\n")
    const argv = ["validate", "rb", "later", "--output", "json"]
    const run = await opening(argv, "runbooks-open-", 200)
    run.cli.kill("SIGHUP")
    expect(await run.exited).toBe(EXIT.failure)
    const report = Schema.decodeUnknownSync(ValidateReport)(JSON.parse(run.stdout()))
    expect(report.failure).toEqual({ _tag: "Cancelled" })
    expect(run.left()).toEqual([])
  }, 60_000)

  it("ends runbooks mcp at once when its terminal closes before it serves, with 129 and no folder left", async () => {
    const run = await opening(["mcp", "rb"], "runbooks-mcp-")
    run.cli.kill("SIGHUP")
    expect(await run.exited).toBe(129)
    expect(run.stderr()).not.toContain("Serving")
    expect(run.left()).toEqual([])
  }, 60_000)
})

describe("stopping runbooks test", () => {
  const STOP_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/stop")
  const WRITERS = 8

  const HOLDS_OUTPUT_OPEN = `#!/bin/bash
set -m
sleep 300 &
echo $! >> "$SLEEPS_PIDS_FILE"
wait
`

  interface Run {
    readonly at: string
    readonly cli: ChildProcess
    readonly pids: () => ReadonlyArray<number>
    readonly stdout: () => string
    readonly stderr: () => string
    readonly ended: () =>
      | { readonly code: number | null; readonly signal: string | null }
      | undefined
  }

  const folders: Array<ReturnType<typeof tempFolder>> = []
  const unfinished = new Set<Run>()

  afterAll(() => {
    for (const run of unfinished) {
      if (run.ended() === undefined) run.cli.kill("SIGKILL")
      for (const pid of run.pids().filter(alive)) process.kill(pid, "SIGKILL")
    }
    for (const each of folders) each.remove()
  })

  function alive(pid: number): boolean {
    const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
    const stat = ps.stdout.trim()
    return stat !== "" && !stat.startsWith("Z")
  }

  async function eventually(what: string, millis: number, check: () => boolean): Promise<void> {
    const deadline = Date.now() + millis
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Gave up after ${millis} ms waiting for ${what}.`)
      await Bun.sleep(20)
    }
  }

  async function start(
    stop: "ends" | "ignored" | "outlived" | "held" | "written",
    under: ReadonlyArray<string> = [],
  ): Promise<Run> {
    const own = tempFolder()
    folders.push(own)
    const at = own.path
    const runbook = path.join(at, "stop")
    const pidsFile = path.join(at, "pids")
    const home = path.join(at, "home")
    const tmp = path.join(at, "tmp")
    cpSync(STOP_FIXTURE, runbook, { recursive: true })
    if (stop === "held") writeFileSync(path.join(runbook, "scripts/sleeps.sh"), HOLDS_OUTPUT_OPEN)
    mkdirSync(home)
    mkdirSync(tmp)
    let stdout = ""
    let stderr = ""
    let ended: ReturnType<Run["ended"]>
    const [program, ...argv] = [...under, process.execPath, MAIN, "test", runbook]
    const cli = spawn(program!, [...argv, "--output", "json"], {
      env: {
        PATH: process.env["PATH"],
        HOME: home,
        TMPDIR: tmp,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        SLEEPS_PIDS_FILE: pidsFile,
        ...(stop === "ignored" ? { SLEEPS_IGNORE_STOP: "1" } : {}),
        ...(stop === "outlived" ? { SLEEPS_CLEANED_FILE: path.join(at, "cleaned") } : {}),
        ...(stop === "written" ? { SLEEPS_WRITERS: String(WRITERS) } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    cli.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    cli.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    cli.on("close", (code, signal) => (ended = { code, signal }))
    const readPids = () =>
      existsSync(pidsFile)
        ? readFileSync(pidsFile, "utf8").split("\n").filter(Boolean).map(Number)
        : []
    const run: Run = {
      at,
      cli,
      pids: readPids,
      stdout: () => stdout,
      stderr: () => stderr,
      ended: () => ended,
    }
    unfinished.add(run)
    await eventually("the script and its processes to start", 30_000, () => {
      if (ended !== undefined) throw new Error(`runbooks test ended first:\n${stderr}`)
      const started = { ends: 3, ignored: 3, outlived: 4, held: 1, written: WRITERS + 1 }
      return readPids().length === started[stop]
    })
    return run
  }

  async function finish(r: Run) {
    await eventually("runbooks test to exit", 30_000, () => r.ended() !== undefined)
    const exitedAt = Date.now()
    // Each was sent SIGKILL by the time the CLI exited, so this only waits for the kernel to finish them.
    await eventually("the script's processes to end", 5_000, () => !r.pids().some(alive)).catch(
      () => undefined,
    )
    const survivors = r.pids().filter(alive)
    if (survivors.length === 0) unfinished.delete(r)
    return { ...r.ended()!, exitedAt, survivors }
  }

  const reportOf = (r: Run) => Schema.decodeUnknownSync(TestReport)(JSON.parse(r.stdout()))

  const reported = (r: Run) => {
    try {
      reportOf(r)
      return true
    } catch {
      return false
    }
  }

  it("stops on Ctrl-C: cancels the running block, ends its processes, and exits 1", async () => {
    const r = await start("ends")
    r.cli.kill("SIGINT")
    const { code, survivors } = await finish(r)
    expect(survivors).toEqual([])
    expect(code).toBe(1)
    expect(r.stderr()).toContain("the running block was cancelled, and nothing after it ran")
    expect(reportOf(r).failure).toEqual({ _tag: "Cancelled" })
  }, 60_000)

  it("stops on SIGTERM as on Ctrl-C", async () => {
    const r = await start("ends")
    r.cli.kill("SIGTERM")
    const { code, survivors } = await finish(r)
    expect(survivors).toEqual([])
    expect(code).toBe(1)
    expect(r.stderr()).toContain("the running block was cancelled, and nothing after it ran")
    expect(reportOf(r).failure).toEqual({ _tag: "Cancelled" })
  }, 60_000)

  it("ends at once on Ctrl-C after its terminal closed", async () => {
    const r = await start("ignored")
    r.cli.kill("SIGHUP")
    await eventually("the stop", 30_000, () => r.stderr().includes("Stopping:"))
    r.cli.kill("SIGINT")
    const { code, survivors } = await finish(r)
    expect(survivors).toEqual([])
    expect(code).toBe(130)
  }, 60_000)

  it("ends the grace on a second Ctrl-C after the script has ended, killing the processes that outlived it", async () => {
    const r = await start("outlived")
    const stopped = Date.now()
    r.cli.kill("SIGINT")
    const script = r.pids()[0]!
    await eventually("the script to end", 10_000, () => !alive(script))
    r.cli.kill("SIGINT")
    const { code, exitedAt, survivors } = await finish(r)
    expect(exitedAt - stopped).toBeLessThan(STOP_GRACE_MS)
    expect(survivors).toEqual([])
    expect(reported(r)).toBe(false)
    expect(code).toBe(130)
  }, 60_000)

  it("leaves no folder of its own on a second Ctrl-C while the script's processes still make folders in the case's, and exits 130", async () => {
    for (const round of [1, 2, 3, 4, 5]) {
      const r = await start("written")
      r.cli.kill("SIGINT")
      await Bun.sleep(300)
      r.cli.kill("SIGINT")
      const { code, survivors } = await finish(r)
      const left = readdirSync(path.join(r.at, "tmp"))
      expect({ round, code, survivors, left }).toEqual({
        round,
        code: 130,
        survivors: [],
        left: [],
      })
    }
  }, 120_000)

  for (const [second, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)
    it(`ends the grace on ${second} during the stop: kills the script's processes at once, and exits ${code} with no report and no folder of its own left`, async () => {
      const r = await start("ignored")
      const stopped = Date.now()
      r.cli.kill("SIGINT")
      await eventually("the stop", 30_000, () => r.stderr().includes("Stopping:"))
      r.cli.kill(second)
      const ended = await finish(r)
      expect(ended.survivors).toEqual([])
      expect(ended.exitedAt - stopped).toBeLessThan(STOP_GRACE_MS)
      expect(r.stderr()).toContain("Stopped at once")
      expect(r.stdout()).toBe("")
      expect(ended.code).toBe(code)
      expect(readdirSync(path.join(r.at, "tmp"))).toEqual([])
    }, 60_000)

  it.concurrent("stops as on Ctrl-C when its terminal closes, however many SIGHUPs come: the script's processes clean up, and nothing is left", async () => {
    const r = await start("outlived")
    r.cli.kill("SIGHUP")
    const script = r.pids()[0]!
    await eventually("the script to end", 10_000, () => !alive(script))
    r.cli.kill("SIGHUP")
    const { code, survivors } = await finish(r)
    expect(readFileSync(path.join(r.at, "cleaned"), "utf8")).toBe("cleaned\n")
    expect(survivors).toEqual([])
    expect(code).toBe(1)
    expect(reportOf(r).failure).toEqual({ _tag: "Cancelled" })
    expect(readdirSync(path.join(r.at, "tmp"))).toEqual([])
  }, 60_000)

  it.concurrent("goes on when its terminal closes if nohup started it, and still stops on the first SIGTERM", async () => {
    const r = await start("ignored", ["nohup"])
    r.cli.kill("SIGHUP")
    await Bun.sleep(100)
    r.cli.kill("SIGTERM")
    const { code, survivors } = await finish(r)
    expect(survivors).toEqual([])
    expect(code).toBe(1)
    expect(r.stderr()).not.toContain("Stopped at once")
    expect(reportOf(r).failure).toEqual({ _tag: "Cancelled" })
  }, 60_000)

  it.concurrent("kills a script that ignores the stop once its grace is over, then exits 1", async () => {
    const r = await start("ignored")
    r.cli.kill("SIGINT")
    const { code, survivors } = await finish(r)
    expect(survivors).toEqual([])
    expect(code).toBe(1)
    expect(reportOf(r).failure).toEqual({ _tag: "Cancelled" })
  }, 60_000)

  it.concurrent("gives processes that outlive the stopped script their grace, then kills what is left", async () => {
    const r = await start("outlived")
    const cleanedFile = path.join(r.at, "cleaned")
    r.cli.kill("SIGINT")
    await eventually("runbooks test to exit", 30_000, () => r.ended() !== undefined)
    expect(existsSync(cleanedFile) ? readFileSync(cleanedFile, "utf8") : "").toBe("cleaned\n")
    const { code, survivors } = await finish(r)
    expect(survivors).toEqual([])
    expect(code).toBe(1)
  }, 60_000)

  it.concurrent("ends once the grace is over when a process in a group of its own holds the script's output open", async () => {
    const r = await start("held")
    const stopped = Date.now()
    r.cli.kill("SIGINT")
    await eventually("runbooks test to exit", STOP_GRACE_MS + 10_000, () => r.ended() !== undefined)
    expect(r.ended()?.code).toBe(1)
    expect(Date.now() - stopped).toBeGreaterThan(STOP_GRACE_MS - 100)
    expect(r.stderr()).toContain("the running block was cancelled, and nothing after it ran")
    expect(readdirSync(path.join(r.at, "tmp"))).toEqual([])
  }, 60_000)
})

describe("stopping runbooks test at once, in the middle of a step", () => {
  eachInItsFolder()

  const TESTDATA = path.resolve(import.meta.dirname, "../../../blocks")
  const started: Array<{ readonly cli: ChildProcess; readonly held: () => ReadonlyArray<number> }> =
    []

  afterEach(() => {
    for (const { cli, held } of started.splice(0))
      for (const pid of [...held(), ...(cli.exitCode === null ? [cli.pid!] : [])])
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
  })

  const until = async (what: string, holds: () => boolean) => {
    const by = Date.now() + 30_000
    while (!holds()) {
      if (Date.now() > by) throw new Error(`Gave up after 30 s waiting for ${what}.`)
      await Bun.sleep(2)
    }
  }

  const numbersIn = (file: string): ReadonlyArray<number> =>
    existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : []

  const launch = (fixture: string, at: string, edit: (runbook: string) => void) => {
    const runbook = path.join(at, "runbook")
    const home = path.join(at, "home")
    const tmp = path.join(at, "tmp")
    const pidsFile = path.join(at, "pids")
    cpSync(path.join(TESTDATA, fixture), runbook, { recursive: true })
    edit(runbook)
    mkdirSync(home)
    mkdirSync(tmp)
    let stderr = ""
    const cli = spawn(process.execPath, [MAIN, "test", runbook], {
      env: {
        PATH: process.env["PATH"],
        HOME: home,
        TMPDIR: tmp,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        PIDS_FILE: pidsFile,
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
    cli.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const exited = new Promise<number | null>((resolve) => {
      cli.on("exit", resolve)
    })
    const held = () => numbersIn(pidsFile)
    started.push({ cli, held })
    return { cli, tmp, held, exited, stderr: () => stderr, folders: () => readdirSync(tmp) }
  }

  const startsWith = (prefix: string) => (name: string) => name.startsWith(prefix)

  it("leaves nothing when the second signal comes while the first stop removes a test case's folder", async () => {
    for (const round of [1, 2, 3]) {
      const at = path.join(folder.path, String(round))
      mkdirSync(at)
      const run = launch("command/testdata/stop", at, (runbook) =>
        writeFileSync(
          path.join(runbook, "scripts/sleeps.sh"),
          `#!/bin/bash
for at in $(seq 60); do mkdir -p "many/$at"; (cd "many/$at" && touch $(seq 40)); done
pwd > "$PIDS_FILE.folder"
echo $$ > "$PIDS_FILE"
exec sleep 300
`,
        ),
      )
      await until("the script", () => run.held().length === 1)
      const many = path.join(readFileSync(path.join(at, "pids.folder"), "utf8").trim(), "many")
      const made = readdirSync(many).map((name) => path.join(many, name))
      expect(made).toHaveLength(60)
      run.cli.kill("SIGINT")
      await until("the removal to start", () => !made.every((each) => existsSync(each)))
      run.cli.kill("SIGINT")
      await run.exited
      expect({ round, left: run.folders() }).toEqual({ round, left: [] })
    }
  }, 120_000)

  it("leaves no copy of the runbook's folder that its script made read-only, and leaves alone what a link in it leads to", async () => {
    const outside = path.join(folder.path, "outside")
    mkdirSync(outside)
    writeFileSync(path.join(outside, "kept"), "kept")
    chmodSync(outside, 0o555)
    const run = launch("command/testdata/stop", folder.path, (runbook) =>
      writeFileSync(
        path.join(runbook, "scripts/sleeps.sh"),
        `#!/bin/bash
trap "" INT TERM
ln -s "${outside}" "$RUNBOOK_SOURCE_FILES/scripts/out"
chmod -R a-w "$RUNBOOK_SOURCE_FILES"
echo $$ > "$PIDS_FILE"
sleep 300
`,
      ),
    )
    try {
      await until("the script", () => run.held().length === 1)
      expect(run.folders().filter(startsWith("runbooks-command-"))).toHaveLength(1)
      run.cli.kill("SIGINT")
      await until("the first stop", () => run.stderr().includes("Stopping:"))
      run.cli.kill("SIGINT")
      expect(await run.exited).toBe(130)
      expect(run.folders()).toEqual([])
      expect(statSync(outside).mode & 0o777).toBe(0o555)
      expect(readdirSync(outside)).toEqual(["kept"])
    } finally {
      chmodSync(outside, 0o755)
    }
  }, 60_000)

  it("leaves no variables and no copy of a template when it is stopped while the template renders", async () => {
    const run = launch("template/testdata/generate", folder.path, (runbook) => {
      const loop = "{{ range until 3000 }}"
      writeFileSync(
        path.join(runbook, "templates/vpc/main.tf"),
        `${loop}${loop}${loop}{{ end }}{{ end }}{{ end }}`,
      )
    })
    const rendering = () =>
      spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" })
        .stdout.split("\n")
        .find((line) => line.includes("--var-file") && line.includes(run.tmp))
    await until("the render", () => rendering() !== undefined)
    // Paused, it can't end at the first stop.
    const pid = Number.parseInt(rendering()!, 10)
    process.kill(pid, "SIGSTOP")
    writeFileSync(path.join(folder.path, "pids"), `${pid}\n`)
    expect(run.folders().filter(startsWith("boilerplate-vars-"))).toHaveLength(1)
    expect(run.folders().filter(startsWith("runbooks-template-"))).toHaveLength(1)
    run.cli.kill("SIGINT")
    await until("the first stop", () => run.stderr().includes("Stopping:"))
    run.cli.kill("SIGTERM")
    expect(await run.exited).toBe(143)
    expect(run.folders()).toEqual([])
  }, 60_000)
})

describe("runbooks test in a terminal that is closed", () => {
  eachInItsFolder()

  const FIXTURE_TO_STOP = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/stop")

  it("stops in order while a script writes to the terminal: its report says Cancelled, and no process and no folder is left", async () => {
    const runbook = path.join(folder.path, "runbook")
    const tmp = path.join(folder.path, "tmp")
    const pidsFile = path.join(folder.path, "pids")
    const cleaned = path.join(folder.path, "cleaned")
    const reportFile = path.join(folder.path, "report.json")
    mkdirSync(tmp)
    cpSync(FIXTURE_TO_STOP, runbook, { recursive: true })
    writeFileSync(
      path.join(runbook, "scripts/sleeps.sh"),
      `#!/bin/bash
trap 'sleep 0.5; echo cleaned > "$CLEANED_FILE"; exit' TERM
sleep 300 &
echo "$$ $!" > "$PIDS_FILE"
while :; do echo "still running"; sleep 0.01; done
`,
    )
    let shown = ""
    const cli = Bun.spawn(
      [
        process.execPath,
        MAIN,
        "test",
        runbook,
        "--verbose",
        "--output",
        "json",
        "--output-file",
        reportFile,
      ],
      {
        env: {
          PATH: process.env["PATH"],
          HOME: folder.path,
          TMPDIR: tmp,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          PIDS_FILE: pidsFile,
          CLEANED_FILE: cleaned,
        },
        terminal: { data: (_terminal, chunk) => (shown += Buffer.from(chunk).toString()) },
      },
    )
    const pids = () =>
      existsSync(pidsFile)
        ? readFileSync(pidsFile, "utf8").trim().split(/\s+/u).filter(Boolean).map(Number)
        : []
    const alive = (pid: number) => {
      const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
      return /^[^Z\s]/u.test(ps.stdout)
    }
    try {
      for (const by = Date.now() + 30_000; !shown.includes("still running"); await Bun.sleep(10))
        if (Date.now() > by) throw new Error(`The script wrote nothing in 30 s: ${shown}`)
      cli.terminal!.close()
      expect(await cli.exited).toBe(EXIT.failure)
      const report = Schema.decodeUnknownSync(TestReport)(
        JSON.parse(readFileSync(reportFile, "utf8")),
      )
      expect(report.failure).toEqual({ _tag: "Cancelled" })
      expect(readFileSync(cleaned, "utf8")).toBe("cleaned\n")
      expect(pids()).toHaveLength(2)
      expect(pids().filter(alive)).toEqual([])
      expect(readdirSync(tmp)).toEqual([])
    } finally {
      if (cli.exitCode === null) cli.kill("SIGKILL")
      for (const pid of pids().filter(alive)) process.kill(pid, "SIGKILL")
    }
  }, 60_000)
})
