import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-command-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

const runbooksTest = (
  name: string,
  files: Record<string, string>,
  flags: ReadonlyArray<string> = [],
) => {
  const runbook = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$4" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "${@:5}" "$3"',
      "-",
      home,
      MAIN,
      runbook,
      tmp,
      ...flags,
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr, home }
}

const HOSTILE = "it's $(touch pwned) * `touch pwned`"

const TEST_FILE = `version: 1
tests:
  - name: commands
    steps:
      - block: make
        expect: success
        assertions:
          - type: output_equals
            block: make
            output: value
            value: ${JSON.stringify(HOSTILE)}
      - block: use
        expect: warn
      - block: fails
        expect: fail
`

const folderOutputTestFile = (expectedFolder: string) => `version: 1
tests:
  - name: where
    steps:
      - block: where
        expect: success
        assertions:
          - type: output_equals
            block: where
            output: folder
            value: ${JSON.stringify(expectedFolder)}
`

describe("runbooks test, on a runbook of commands", () => {
  it("runs each with bash, as written: outputs, envFrom, env and exit codes", () => {
    const { code, out, home } = runbooksTest("commands", {
      "runbook.mdx": [
        '<Command id="make" path="scripts/make.sh" outputs={["value"]} />',
        '<Command id="use" path="scripts/use.sh" envFrom={["make"]} env={{ VALUE: "{{ .outputs.make.value }}", COUNT: 2 }} />',
        '<Command id="fails" command="exit 3" />',
      ].join("\n\n"),
      "scripts/make.sh": [
        "#!/bin/bash",
        `printf 'value=%s\\n' ${shellQuoted(HOSTILE)} >> "$RUNBOOK_OUTPUT"`,
        `echo 'FROM_MAKE=made' >> "$RUNBOOK_ENV"`,
        'log_info "made it"',
      ].join("\n"),
      "scripts/use.sh": [
        "#!/bin/bash",
        `format='{{.Names}}'; [ "\${#format}" = 10 ] || exit 1`,
        `[ "$VALUE" = ${shellQuoted(HOSTILE)} ] || exit 1`,
        `[ "$COUNT" = 2 ] || exit 1`,
        `[ "$FROM_MAKE" = made ] || exit 1`,
        "[ ! -e pwned ] || exit 1",
        "exit 2",
      ].join("\n"),
      "runbook_test.yml": TEST_FILE,
    })
    expect(out).toContain("✓ commands")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("gives a script the folder of the runbook under test in $RUNBOOK_SOURCE_FILES", () => {
    const name = "source-files"
    const { code, out } = runbooksTest(name, {
      "runbook.mdx": `<Command id="where" command='echo "folder=$RUNBOOK_SOURCE_FILES" >> "$RUNBOOK_OUTPUT"' outputs={["folder"]} />`,
      "runbook_test.yml": folderOutputTestFile(nodePath.join(folder, name)),
    })
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  it("shows a 100 MB line with no newline as its start, and says how much of it was cut", () => {
    const { code, out } = runbooksTest(
      "long-line",
      {
        "runbook.mdx": `<Command id="long" command="head -c 104857600 /dev/zero | tr '\\0' x" />`,
        "runbook_test.yml":
          "version: 1\ntests:\n  - name: long\n    steps:\n      - block: long\n        expect: success\n",
      },
      ["--verbose"],
    )
    expect(out.length).toBeLessThan(100_000)
    const kept = /\| (x+)/.exec(out)?.[1]?.length ?? 0
    expect(kept).toBeGreaterThan(16_000)
    expect(out).toContain(`cut the rest of this line: ${104_857_600 - kept} characters`)
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  }, 60_000)

  it("fails a step whose script does not end as expected", () => {
    const { code, out } = runbooksTest("failing", {
      "runbook.mdx": '<Command id="c" command="exit 1" />',
      "runbook_test.yml":
        "version: 1\ntests:\n  - name: one\n    steps:\n      - block: c\n        expect: success\n",
    })
    expect(out).toContain("✗ c: fail (expected success")
    expect(code).toBe(1)
  })

  it("fails a block whose environment no process can be started with, before it starts, naming its largest sources", () => {
    const writers = ["m1", "m2", "m3"]
    const variables = 7
    const bytes = 120_000
    expect(writers.length * variables * bytes).toBeGreaterThan(2 * 1024 * 1024)
    const writer = (prefix: string) =>
      [
        "#!/bin/bash",
        `v=$(head -c ${bytes} /dev/zero | tr '\\0' v)`,
        `for i in ${Array.from({ length: variables }, (_, i) => i + 1).join(" ")}; do echo "${prefix}_$i=$v" >> "$RUNBOOK_ENV"; done`,
      ].join("\n")
    const { code, out } = runbooksTest("large-env", {
      "runbook.mdx": [
        ...writers.map((id) => `<Command id="${id}" path="scripts/${id}.sh" />`),
        `<Command id="use" command="echo ok" envFrom={${JSON.stringify(writers)}} />`,
      ].join("\n\n"),
      ...Object.fromEntries(writers.map((id) => [`scripts/${id}.sh`, writer(id.toUpperCase())])),
      "runbook_test.yml":
        "version: 1\ntests:\n  - name: large\n    steps:\n" +
        [...writers, "use"]
          .map((block) => `      - block: ${block}\n        expect: success\n`)
          .join(""),
    })
    expect(out).toContain("✗ use: fail (expected success")
    expect(out).not.toContain("E2BIG")
    expect(out).toMatch(/environment is \d+ bytes/)
    expect(out).toContain("983040 bytes")
    expect(out).toMatch(/m\d \(840098 bytes\)/)
    expect(code).toBe(1)
  })
})

function shellQuoted(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`
}
