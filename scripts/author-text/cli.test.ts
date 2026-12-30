import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import * as registry from "@runbooks/blocks"
import { INVISIBLE_CHARACTER } from "@runbooks/core/document/invisible"
import { hostileDocuments, INVISIBLE } from "./hostile.ts"

const MAIN = path.resolve(import.meta.dir, "../../packages/cli/src/main.ts")

const ESCAPED = Array.from(INVISIBLE)
  .map((each) => `\\U${each.codePointAt(0)?.toString(16).padStart(8, "0")}`)
  .join("")

/** A runbook whose config error quotes a name with hidden characters. */
const PROBLEMS: Readonly<Record<string, string>> = {
  "runbook.mdx": `# Title ${INVISIBLE}\n\n<Command id="a" command="echo" env={{ "BAD${INVISIBLE}": "x" }} />\n`,
  "runbook_test.yml":
    "version: 1\ntests:\n  - name: runs\n    steps:\n      - block: a\n        expect: success\n",
}

/** A runbook whose test's name, input and failed step's log hold hidden characters. */
const SAID: Readonly<Record<string, string>> = {
  "runbook.mdx": [
    `# Title ${INVISIBLE}`,
    `<Inputs id="form" title="Form ${INVISIBLE}">`,
    "```yaml\nvariables:\n  - name: word\n    type: string\n```",
    "</Inputs>",
    `<Command id="say" command="printf 'said ${INVISIBLE}\\n'; exit 1" />`,
    "",
  ].join("\n\n"),
  "runbook_test.yml": `version: 1
settings:
  use_temp_working_dir: true
  timeout: 1m
tests:
  - name: "named ${ESCAPED}"
    inputs:
      form.word: "value ${ESCAPED}"
    steps:
      - block: say
        expect: success
`,
}

const { documents } = await hostileDocuments(registry)
const home = realpathSync(mkdtempSync(path.join(realpathSync(os.tmpdir()), "cli-hostile-")))
afterAll(() => rmSync(home, { recursive: true, force: true }))

const write = (
  folder: string,
  files: Readonly<Record<string, string>>,
  folders: ReadonlyArray<string> = [],
) => {
  for (const [file, text] of Object.entries(files)) {
    const at = path.join(folder, file)
    mkdirSync(path.dirname(at), { recursive: true })
    writeFileSync(at, text)
  }
  for (const each of folders) mkdirSync(path.join(folder, each), { recursive: true })
  return folder
}

const inFolder = (file: string) => path.posix.relative("/rb", file)

const FOLDERS = [
  ...documents.map(({ block, files, folders }) =>
    write(
      path.join(home, "fixtures", block.name),
      Object.fromEntries(Object.entries(files).map(([file, text]) => [inFolder(file), text])),
      folders.map(inFolder),
    ),
  ),
  write(path.join(home, `problems ${INVISIBLE}`), PROBLEMS),
  write(path.join(home, `said ${INVISIBLE}`), SAID),
]

const said: Record<string, string> = {}
const ended: Record<string, object> = {}

const runbooks = (command: "validate" | "test", ...flags: ReadonlyArray<string>) => {
  const ran = spawnSync(process.execPath, [MAIN, command, ...flags, ...FOLDERS], {
    cwd: home,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      TMPDIR: home,
      GIT_CONFIG_NOSYSTEM: "1",
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      RUNBOOKS_FAKE_CREDENTIALS: "1",
    },
    encoding: "utf8",
    timeout: 120_000,
    killSignal: "SIGKILL",
  })
  said[command] = `${ran.stdout}\n${ran.stderr}`
  ended[command] = {
    status: ran.status,
    error: ran.error?.message,
    totals: ran.stdout.trimEnd().split("\n").at(-1),
  }
}

const lastLines = (command: string) => said[command]?.trimEnd().split("\n").slice(-20).join("\n")

beforeAll(() => {
  runbooks("validate")
  runbooks("test", "--verbose")
}, 250_000)

describe("the CLI, given runbooks whose texts hold characters a reader doesn't see", () => {
  it("is given only characters the core treats as ones a reader doesn't see", () => {
    expect(Array.from(INVISIBLE).filter((each) => !INVISIBLE_CHARACTER.test(each))).toEqual([])
  })

  for (const [command, totals] of [
    ["validate", `${FOLDERS.length} checked: `],
    ["test", "failed, 0 skipped"],
  ] as const)
    it(`writes each as its code point in what runbooks ${command} says`, () => {
      expect(
        ended[command],
        `runbooks ${command} did not end as it should. Its last lines:\n${lastLines(command)}`,
      ).toEqual({ status: 1, error: undefined, totals: expect.stringContaining(totals) })
      const found = new RegExp(INVISIBLE_CHARACTER.source, "gu")
      expect(
        [...(said[command] ?? "").matchAll(found)].map(([each]) => each.codePointAt(0)),
      ).toEqual([])
      expect(said[command]).toContain("U+202E")
    })

  it("writes them in a test's name, an input and a failed step's log", () => {
    const lines = (said["test"] ?? "").split("\n")
    for (const lead of ["Test Inputs: named", "form.word =", "say | said"])
      expect(lines.find((line) => line.includes(lead))).toContain("U+202E")
  })
})
