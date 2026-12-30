import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Effect, Stream } from "effect"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import type { SpawnOptions } from "@runbooks/core/services/ProcessSpawner"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { tempFolder } from "./test-utils/runCliForTest.ts"

setDefaultTimeout(60_000)

const NAME = "NoDefaultCurrentDirectoryInExePath"
const CLI = path.resolve(import.meta.dirname, "../../../resources/bin/runbooks-test.exe")
const FIXTURE = path.resolve(import.meta.dirname, "../../../e2e/runbooks/windows-programs")
const hostname = () => path.join(process.env["SystemRoot"]!, "System32", "hostname.exe")

const spawned = (command: string, args: string[], options: SpawnOptions) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      const running = yield* spawner.spawn(command, args, options)
      const lines = yield* Stream.runCollect(running.output)
      return { lines: lines.map(({ line }) => line), exitCode: yield* running.exitCode }
    }).pipe(Effect.scoped, Effect.provide(ChildProcessSpawnerLive)),
  )

describe.skipIf(process.platform !== "win32")(
  "a bash.exe in the folder a program starts in",
  () => {
    let folder: ReturnType<typeof tempFolder>

    beforeEach(() => {
      folder = tempFolder()
    })

    afterEach(() => {
      folder.remove()
    })

    it("runs in place of the bash on PATH only while NoDefaultCurrentDirectoryInExePath is unset", () => {
      copyFileSync(hostname(), path.join(folder.path, "bash.exe"))
      const bash = (program = "bash") => {
        const ran = spawnSync(program, [], {
          cwd: folder.path,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          encoding: "utf8",
        })
        return { status: ran.status, stdout: ran.stdout }
      }
      const computer = bash(hostname())
      expect(computer.stdout.trim()).not.toBe("")
      const before = process.env[NAME]
      try {
        delete process.env[NAME]
        expect(bash()).toEqual(computer)
        process.env[NAME] = "1"
        expect(bash()).toEqual({ status: 0, stdout: "" })
      } finally {
        if (before === undefined) delete process.env[NAME]
        else process.env[NAME] = before
      }
    })

    it("does not run a script under it through the compiled runbooks test", () => {
      if (!existsSync(CLI))
        throw new Error(`No compiled CLI at ${CLI}: run \`just compile-test-cli\`.`)
      cpSync(FIXTURE, folder.path, { recursive: true })
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => name.toLowerCase() !== NAME.toLowerCase()),
      )
      const ran = spawnSync(CLI, ["test", folder.path], {
        env: { ...env, PLANTED_PROGRAM: hostname().replaceAll("\\", "/") },
        encoding: "utf8",
        timeout: 50_000,
      })
      expect(ran.stdout).toContain("✓ planted")
      expect(ran.status).toBe(0)
    })
  },
)

const PWSH_TESTS = `version: 1
tests:
  - name: pwsh
    steps:
      - block: exit-three
        expect: fail
      - block: write
`

describe.skipIf(process.platform !== "win32")("a pwsh script", () => {
  let folder: ReturnType<typeof tempFolder>

  beforeEach(() => {
    folder = tempFolder()
  })

  afterEach(() => {
    folder.remove()
  })

  it("started through ProcessSpawner, runs its lines and ends with its own exit code", async () => {
    const cwd = path.join(folder.path, "a folder")
    mkdirSync(cwd)
    const script = path.join(cwd, "script.ps1")
    writeFileSync(script, "Write-Output ran\nexit 3\n")
    const ran = await spawned("pwsh", ["-NoProfile", "-File", script], { cwd })
    expect(ran).toEqual({ lines: ["ran"], exitCode: 3 })
  })

  it("runs from a folder with a blank in its name, and its exit code is the step's", () => {
    cpSync(FIXTURE, folder.path, { recursive: true })
    writeFileSync(path.join(folder.path, "runbook_test.yml"), PWSH_TESTS)
    const temp = path.join(folder.path, "a temp")
    mkdirSync(temp)
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !["TEMP", "TMP"].includes(name.toUpperCase())),
    )
    const args = ["test", folder.path, "--output", "json", "--verbose"]
    const ran = spawnSync(CLI, args, {
      env: { ...env, TEMP: temp, TMP: temp },
      encoding: "utf8",
      timeout: 50_000,
    })
    const script = {
      _tag: "Shown",
      value: expect.stringMatching(/a temp[\\/][^\\/]+[\\/]script\.ps1$/),
    }
    const seen = JSON.stringify({ args, stdout: ran.stdout, stderr: ran.stderr }, null, 2)
    expect(ran.status, seen).toBe(0)
    expect(JSON.parse(ran.stdout), seen).toMatchObject({
      runbooks: [
        {
          tests: [
            {
              steps: [
                {
                  block: "exit-three",
                  actual: "fail",
                  passed: true,
                  exitCode: 3,
                  log: expect.stringContaining("before exit 3"),
                },
                { block: "write", actual: "success", passed: true, outputs: { script } },
              ],
            },
          ],
        },
      ],
    })
  })
})

describe.skipIf(process.platform !== "win32")("the bash on PATH", () => {
  let folder: ReturnType<typeof tempFolder>
  let system32: string

  beforeEach(() => {
    folder = tempFolder()
    system32 = path.join(folder.path, "System32")
    mkdirSync(system32)
    writeFileSync(path.join(system32, "bash.exe"), "")
  })

  afterEach(() => {
    folder.remove()
  })

  const echo = (first: ReadonlyArray<string>) => {
    const machine = Object.entries(process.env).filter(
      ([name]) => !["PATH", "SYSTEMROOT"].includes(name.toUpperCase()),
    )
    const env = {
      ...Object.fromEntries(machine),
      SystemRoot: folder.path,
      PATH: [...first, process.env["PATH"]].join(";"),
    }
    return spawned("bash", ["-c", "echo ran"], { cwd: folder.path, env })
  }

  it("isn't started when it is WSL's", async () => {
    const refused: unknown = await echo([system32]).catch((error: unknown) => error)
    expect(refused).toMatchObject({
      _tag: "SpawnError",
      reason: expect.stringContaining(`WSL's (${path.join(system32, "bash.exe")})`),
    })
  })

  it("runs a script when Git's comes before WSL's", async () => {
    const git = path.join(process.env["ProgramFiles"]!, "Git", "bin")
    expect(await echo([git, system32])).toEqual({ lines: ["ran"], exitCode: 0 })
  })
})
