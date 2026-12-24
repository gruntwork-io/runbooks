import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { PermissionBits, RunbookPath, type TaskInput } from "@runbooks/blocks-core/contract"
import { FileSystem } from "../../services/FileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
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
  const { layer, calls } = makeRecordingSpawner((_command, args) => {
    ran = files[args.at(-1)!]
    return { lines: [], exitCode: 0 }
  })
  await Effect.runPromise(
    Stream.runDrain(runScript(props, { ...INPUT, ...input })).pipe(
      Effect.provide(Layer.merge(layer, Layer.succeed(FileSystem, testFileSystem(files)))),
    ),
  )
  expect(calls).toHaveLength(1)
  const { command, args } = calls[0]!
  const file = args.at(-1)!.replace(/^runbooks-command-[^/]+\//, "")
  return { command, args: [...args.slice(0, -1), file], ran }
}

describe("the file and arguments runScript starts an interpreter with", () => {
  it.each<[string, string, string[]]>([
    ["#!/usr/bin/env pwsh", "pwsh", ["-File"]],
    ["#!/usr/bin/env powershell", "powershell", ["-File"]],
    ["#!/usr/bin/env -S pwsh -NoProfile", "pwsh", ["-NoProfile", "-File"]],
    [
      "#!/usr/bin/env -S pwsh -ConfigurationName Files",
      "pwsh",
      ["-ConfigurationName", "Files", "-File"],
    ],
    ["#!C:\\tools\\PWSH.EXE", "C:\\tools\\PWSH.EXE", ["-File"]],
  ])("runs %s with -File and a .ps1 file", async (shebang, command, args) => {
    const script = `${shebang}\nexit 3\n`
    expect(await started({ command: script })).toEqual({
      command,
      args: [...args, "script.ps1"],
      ran: script,
    })
  })

  it.each([
    ["#!/usr/bin/env -S powershell -NoProfile -File", ["-NoProfile", "-File"]],
    ["#!/usr/bin/env -S pwsh -f", ["-f"]],
    ["#!/usr/bin/env -S pwsh -Fi", ["-Fi"]],
    ["#!/usr/bin/env -S pwsh --file", ["--file"]],
    ["#!/usr/bin/env -S powershell /fil", ["/fil"]],
    ["#!/usr/bin/env -S pwsh \u2013File", ["\u2013File"]],
    ["#!/usr/bin/env -S pwsh \u2015c", ["\u2015c"]],
    ["#!/usr/bin/env -S pwsh -Command", ["-Command"]],
    ["#!/usr/bin/env -S pwsh -Comm", ["-Comm"]],
    ["#!/usr/bin/env -S pwsh -cwa", ["-cwa"]],
  ])("adds no second -File to %s", async (shebang, args) => {
    expect((await started({ command: `${shebang}\nexit 3\n` })).args).toEqual([
      ...args,
      "script.ps1",
    ])
  })

  it("runs a PowerShell script file with -File, under its own name in the copy", async () => {
    const path = Schema.decodeSync(RunbookPath)("scripts/setup.ps1")
    const script = "#!/usr/bin/env pwsh\nexit 3\n"
    const bytes = new TextEncoder().encode(script)
    const run = await started(
      { path },
      {
        files: new Map([[path, script]]),
        runbookFolder: {
          path: "/rb",
          files: Option.some(new Map([[path, { bytes, mode: PermissionBits.make(0o644) }]])),
          placeOf: (at) => at,
        },
      },
    )
    expect(run).toEqual({
      command: "pwsh",
      args: ["-File", "source/scripts/setup.ps1"],
      ran: script,
    })
  })

  it.each([
    ["#!/usr/bin/env python3", "python3"],
    ["#!/bin/bash", "bash"],
  ])("runs %s with a file that has no extension, and no -File", async (shebang, command) => {
    const run = await started({ command: `${shebang}\n` })
    expect([run.command, run.args]).toEqual([command, ["script"]])
  })
})
