import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import {
  type NeverStarted,
  PermissionBits,
  RunbookPath,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { FileWriteError, SpawnError, type StartFailure } from "../../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { ProcessSpawner, scopedSpawner } from "../../services/ProcessSpawner.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { scriptProblem } from "./script.ts"
import { runScript, type ScriptProps } from "./scriptTask.ts"

const INPUT: TaskInput = {
  values: new Map(),
  outputs: new Map(),
  files: new Map(),
  fileBytes: new Map(),
  env: {},
  cwd: "/work",
  roots: { runbook: "/rb", working: "/work", generated: "/work/generated" },
  paths: {},
  envSources: new Map(),
  answer: Option.none(),
  sensitive: { values: new Set(), outputs: new Map() },
}

const started = async (props: ScriptProps, input: Partial<TaskInput> = {}) => {
  const files: Record<string, string> = {}
  let ran: string | undefined
  let written: string[] = []
  const { layer, calls } = makeRecordingSpawner((_command, args) => {
    ran = files[args.at(-1)!]
    written = Object.keys(files).map((name) => name.replace(/^runbooks-command-[^/]+\//, ""))
    return { lines: [], exitCode: 0 }
  })
  const fs = testFileSystem(files)
  const writeFile: typeof fs.writeFile = (path, content, options) =>
    fs.stat(path.slice(0, path.lastIndexOf("/"))).pipe(
      Effect.mapError(() => new FileWriteError({ path, cause: { code: "ENOENT" } })),
      Effect.andThen(fs.writeFile(path, content, options)),
    )
  await Effect.runPromise(
    Stream.runDrain(runScript(props, { ...INPUT, ...input })).pipe(
      Effect.provide(Layer.merge(layer, Layer.succeed(FileSystem, { ...fs, writeFile }))),
    ),
  )
  expect(calls).toHaveLength(1)
  const { command, args } = calls[0]!
  const file = args.at(-1)!.replace(/^runbooks-command-[^/]+\//, "")
  return { command, args: [...args.slice(0, -1), file], ran, written }
}

const scriptFileRun = async (
  at: string,
  shebang: string,
  others: string[] = [],
  copied = [at, ...others],
) => {
  const path = Schema.decodeSync(RunbookPath)(at)
  const script = `${shebang}\nexit 3\n`
  const held = { bytes: new TextEncoder().encode(script), mode: PermissionBits.make(0o644) }
  return started(
    { path },
    {
      files: new Map([[path, script]]),
      runbookFolder: {
        path: "/rb",
        files: Option.some(
          new Map(copied.map((name) => [Schema.decodeSync(RunbookPath)(name), held])),
        ),
        placeOf: (place) => place,
      },
    },
  )
}

const PWSH = ["-NoProfile", "-NonInteractive"]

describe("the file and arguments runScript starts an interpreter with", () => {
  it.each<[string, string, string[]]>([
    ["#!/usr/bin/env pwsh", "pwsh", []],
    ["#!C:\\tools\\PWSH.EXE", "C:\\tools\\PWSH.EXE", []],
    ["#!/usr/bin/env -S pwsh -File", "pwsh", []],
    ["#!/usr/bin/env -S pwsh -Fi", "pwsh", []],
    ["#!/usr/bin/env -S pwsh --FILE", "pwsh", []],
    ["#!/usr/bin/env -S pwsh /f", "pwsh", []],
    ["#!/usr/bin/env -S pwsh \u2013file", "pwsh", []],
    ["#!/usr/bin/env -S pwsh -File -NoLogo", "pwsh", ["-NoLogo"]],
    ["#!/usr/bin/env -S pwsh -ExecutionPolicy Bypass", "pwsh", ["-ExecutionPolicy", "Bypass"]],
  ])("runs %s with its own arguments before -File, and a .ps1 file", async (shebang, pwsh, own) => {
    const script = `${shebang}\nexit 3\n`
    expect(await started({ command: script })).toMatchObject({
      command: pwsh,
      args: [...PWSH, ...own, "-File", "script.ps1"],
      ran: script,
    })
  })

  it.each([
    ["#!/usr/bin/env python3", "python3", "script"],
    ["#!/bin/bash", "bash", "script"],
  ])("runs %s with a file that has no extension, and no -File", async (shebang, command, file) => {
    const run = await started({ command: `${shebang}\n` })
    expect([run.command, run.args]).toEqual([command, [file]])
  })

  it.each<[string, string, string[], string]>([
    ["a .ps1 file", "scripts/setup.ps1", [], "scripts/setup.ps1"],
    ["a .PS1 file", "scripts/SETUP.PS1", [], "scripts/SETUP.PS1"],
    ["another file", "scripts/setup", [], "scripts/setup.ps1"],
    ["a file whose name is taken", "setup", ["SETUP.PS1"], "setup-2.ps1"],
    ["a file whose names are taken twice", "setup", ["setup.ps1", "Setup-2.ps1/a"], "setup-3.ps1"],
    ["a name taken in another Unicode form", "\u00e9", ["e\u0301.ps1"], "\u00e9-2.ps1"],
  ])("runs %s under a .ps1 name in the copy", async (_what, at, others, file) => {
    const run = await scriptFileRun(at, "#!/usr/bin/env pwsh", others)
    expect(run.args).toEqual([...PWSH, "-File", `source/${file}`])
    expect(run.written).toContain(`source/${at}`)
    expect(run.ran).toBe("#!/usr/bin/env pwsh\nexit 3\n")
  })

  it.each([
    ["a link alone in its folder", "scripts/setup", "lib/setup"],
    ["a file under node_modules", "node_modules/tool/run", "runbook.mdx"],
  ])("runs %s, which the copy leaves out, under a .ps1 name", async (_what, at, held) => {
    const run = await scriptFileRun(at, "#!/usr/bin/env pwsh", [], [held])
    expect(run.args).toEqual([...PWSH, "-File", `source/${at}.ps1`])
    expect(run.written).toContain(`source/${at}.ps1`)
    expect(run.ran).toBe("#!/usr/bin/env pwsh\nexit 3\n")
  })

  it("runs a python script file under its own name", async () => {
    expect((await scriptFileRun("setup", "#!/usr/bin/env python3")).args).toEqual(["source/setup"])
  })
})

describe("scriptProblem", () => {
  it("tells to run powershell's script with pwsh", () => {
    expect(scriptProblem("#!/usr/bin/env powershell\n")).toStartWith("names `powershell`")
  })

  it.each([
    "-Command",
    "-c",
    "-CommandWithArgs",
    "-cwa",
    "-EncodedCommand",
    "-e",
    "-ec",
    "-EC",
    "-enc",
    "-com",
    "--command",
    "/c",
    "\u2014c",
    "\u2015e",
  ])("refuses pwsh with %s", (arg) => {
    expect(scriptProblem(`#!/usr/bin/env -S pwsh ${arg}\n`)).toStartWith(
      `passes \`${arg}\` to pwsh`,
    )
  })

  it.each([
    "#!/usr/bin/env pwsh",
    "#!/usr/bin/env -S pwsh -ExecutionPolicy Bypass",
    "#!/usr/bin/env -S pwsh -ex Bypass -ep Bypass",
    "#!/usr/bin/env -S pwsh -NoLogo -noni",
    "#!/usr/bin/env -S pwsh -ConfigurationName a -CustomPipeName b -File",
    "#!/bin/bash -e",
    "#!/usr/bin/env -S python3 -c",
    "exit 0",
  ])("has nothing to say of %s", (shebang) => {
    expect(scriptProblem(`${shebang}\n`)).toBeUndefined()
  })
})

interface Outcome {
  readonly message: string
  readonly neverStarted: NeverStarted | undefined
}

const failureOf = async (
  props: ScriptProps,
  spawner: Layer.Layer<ProcessSpawner>,
  { input = {}, fs = {} }: { input?: Partial<TaskInput>; fs?: Partial<FileSystemShape> } = {},
): Promise<Outcome> => {
  const files = Layer.succeed(FileSystem, { ...testFileSystem({}), ...fs })
  const failed = await Effect.runPromise(
    Stream.runDrain(runScript(props, { ...INPUT, ...input })).pipe(
      Effect.flip,
      Effect.provide(Layer.merge(spawner, files)),
    ),
  )
  return { message: failed.message, neverStarted: failed.neverStarted }
}

describe("a script whose program does not start", () => {
  const refused = (program: string, failure: StartFailure, reason?: string) =>
    failureOf(
      { command: `#!/usr/bin/env ${program}\n` },
      Layer.succeed(
        ProcessSpawner,
        scopedSpawner((command) =>
          Effect.fail(
            new SpawnError({
              command,
              cause: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
              failure,
              ...(reason === undefined ? {} : { reason }),
            }),
          ),
        ),
      ),
    )

  it("says how to install a pwsh that is not there", async () => {
    const { message, neverStarted } = await refused("pwsh", { why: "programMissing" })
    expect(message).toStartWith(
      "Runbooks could not start pwsh: PowerShell 7 isn't installed, or isn't on PATH. Install it and try again: https://learn.microsoft.com/",
    )
    expect(neverStarted).toEqual({ why: "programMissing", program: "pwsh" })
  })

  it("says to install any other program that is not there", async () => {
    expect(await refused("python3", { why: "programMissing" })).toEqual({
      message:
        "Runbooks could not start python3: it isn't installed, or isn't on PATH. Install it and try again.",
      neverStarted: { why: "programMissing", program: "python3" },
    })
  })

  it.each(["bash", "pwsh"])("names the folder %s can't run in", async (program) => {
    const folder = "/work/infra"
    const lead = `Runbooks could not start ${program}:`
    const gone = { why: "folderMissing", program, folder } as const
    expect(await refused(program, { why: "folderMissing", folder, fileInItsPlace: false })).toEqual(
      { message: `${lead} the folder it runs in is gone: ${folder}.`, neverStarted: gone },
    )
    expect(await refused(program, { why: "folderMissing", folder, fileInItsPlace: true })).toEqual({
      message: `${lead} a file is in the place of the folder it runs in: ${folder}.`,
      neverStarted: gone,
    })
    expect(await refused(program, { why: "notPermitted", folder })).toEqual({
      message: `${lead} it can't open the folder it runs in: ${folder}. Check that you can read it and the folders above it, then try again.`,
      neverStarted: { why: "notPermitted", program, folder },
    })
  })

  it("says that a program may not be run", async () => {
    expect(await refused("python3", { why: "notPermitted" })).toEqual({
      message: "Runbooks could not start python3: you aren't allowed to run it.",
      neverStarted: { why: "notPermitted", program: "python3" },
    })
  })

  it("gives the code of any other failure, or its reason when there is one", async () => {
    const neverStarted = { why: "other", program: "pwsh" } as const
    expect(await refused("pwsh", { why: "other" })).toEqual({
      message: "Runbooks could not start pwsh: ENOENT.",
      neverStarted,
    })
    expect(await refused("pwsh", { why: "other" }, "WSL has no bash")).toEqual({
      message: "Runbooks could not start pwsh: WSL has no bash.",
      neverStarted,
    })
  })
})

describe("whether a script that failed had started", () => {
  const path = Schema.decodeSync(RunbookPath)("deploy.sh")
  const full = (at: string) =>
    Effect.fail(new FileWriteError({ path: at, cause: { code: "ENOSPC" } }))
  const copied: Partial<TaskInput> = {
    files: new Map([[path, "exit 3"]]),
    runbookFolder: {
      path: "/rb",
      files: Option.some(
        new Map([[path, { bytes: new Uint8Array(), mode: PermissionBits.make(0o644) }]]),
      ),
      placeOf: (place) => place,
    },
  }

  it.each<[string, ScriptProps, Partial<TaskInput>, Partial<FileSystemShape>, string]>([
    [
      "its file was not read",
      { path },
      {},
      {},
      "deploy.sh was not read when the runbook opened, so it cannot run.",
    ],
    [
      "its folder is not made",
      { command: "exit 3" },
      {},
      { mkdtemp: full },
      "Runbooks could not make a folder for the script: ENOSPC.",
    ],
    [
      "the runbook's folder is not copied",
      { path },
      copied,
      { mkdir: full },
      "Runbooks could not copy the runbook's folder: ENOSPC.",
    ],
    [
      "it is not written",
      { command: "exit 3" },
      {},
      { writeFile: full },
      "Runbooks could not write the script: ENOSPC.",
    ],
  ])("had not when %s", async (_what, props, input, fs, message) => {
    const { layer, calls } = makeRecordingSpawner(() => ({ lines: [], exitCode: 3 }))
    expect(await failureOf(props, layer, { input, fs })).toEqual({
      message,
      neverStarted: { why: "other" },
    })
    expect(calls).toEqual([])
  })

  it("had when the script exits with a code", async () => {
    const { layer } = makeRecordingSpawner(() => ({ lines: [], exitCode: 3 }))
    expect(await failureOf({ command: "exit 3" }, layer)).toEqual({
      message: "The script exited with code 3.",
      neverStarted: undefined,
    })
  })
})
