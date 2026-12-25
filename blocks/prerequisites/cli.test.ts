import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { testReport } from "@runbooks/core/test-utils/runbooksReport"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-prerequisites-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

const runbooksTest = (
  runbooks: ReadonlyArray<string>,
  first: ReadonlyArray<string> = [],
  env: Readonly<Record<string, string>> = {},
) => {
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$5$PATH" HOME="$1" TMPDIR="$4" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "${@:6}" bun "$2" test $3',
      "-",
      home,
      MAIN,
      runbooks.join(" "),
      tmp,
      first.map((dir) => `${dir}:`).join(""),
      ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    ],
    { encoding: "utf8", timeout: 100_000, cwd: folder },
  )
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, home, tmp }
}

const runbookOf = (name: string, files: Record<string, string>) => {
  const runbook = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
  return runbook
}

const shQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

const toolFile = (file: string, text: string, executable: boolean) => {
  nodeFs.writeFileSync(file, text)
  nodeFs.chmodSync(file, executable ? 0o755 : 0o644)
}

// The marker is absolute: a shell that ran the first argument would make it there, whatever its working folder.
const marker = nodePath.join(folder, "probe-ran")
const args = [`$(touch ${shQuoted(marker)}); x`, `a'b"c`, "*"]
const first = nodeFs.mkdtempSync(nodePath.join(folder, "first-"))
const tools = nodeFs.mkdtempSync(nodePath.join(folder, "tools-"))
const check = args.map((arg, i) => `[ "$${i + 1}" = ${shQuoted(arg)} ]`).join(" && ")
toolFile(
  nodePath.join(tools, "runbooks-args-tool"),
  `#!/bin/sh\nif [ "$#" = ${args.length} ] && ${check}; then echo 1.2.3; else echo 0.0.1; fi\n`,
  true,
)
toolFile(nodePath.join(first, "runbooks-exec-tool"), "#!/bin/sh\necho 9.9.9\n", false)
toolFile(nodePath.join(tools, "runbooks-exec-tool"), "#!/bin/sh\necho 1.2.3\n", true)
toolFile(nodePath.join(first, "runbooks-noexec-tool"), "#!/bin/sh\necho 1.2.3\n", false)
const read = nodePath.join(folder, "bash-env-read")
const bashEnv = nodePath.join(folder, "bash-env.sh")
nodeFs.writeFileSync(bashEnv, `touch ${shQuoted(read)}\nrunbooks-function-tool() { echo 1.2.3; }\n`)
runbookOf("arguments", {
  "runbook.mdx": [
    '<Prerequisites id="tools" title="Tools">',
    "```yaml",
    "tools:",
    "  - name: runbooks-args-tool",
    '    version: ">= 1.0"',
    `    versionArgs: ${JSON.stringify(args)}`,
    "  - name: runbooks-exec-tool",
    '    version: "< 2"',
    "  - name: runbooks-noexec-tool",
    "    optional: true",
    "  - name: runbooks-function-tool",
    "    optional: true",
    '  - name: "true"',
    "```",
    "</Prerequisites>",
  ].join("\n"),
  "runbook_test.yml": [
    "version: 1",
    "tests:",
    "  - name: one",
    "    steps:",
    "      - block: tools",
    "        expect: warn",
    "        assertions:",
    ...[
      ["runbooks_args_tool_version", "1.2.3"],
      ["runbooks_exec_tool_path", nodePath.join(tools, "runbooks-exec-tool")],
      ["runbooks_exec_tool_version", "1.2.3"],
      ["runbooks_noexec_tool_path", ""],
      ["runbooks_function_tool_path", ""],
    ].flatMap(([output, value]) => [
      "          - type: output_equals",
      "            block: tools",
      `            output: ${output}`,
      `            value: ${JSON.stringify(value)}`,
    ]),
    "          - type: output_matches",
    "            block: tools",
    "            output: true_path",
    '            pattern: "^/.*/true$"',
    "",
  ].join("\n"),
})
const stubbedRunbook = runbookOf("stubbed", {
  "runbook.mdx": [
    '<Prerequisites id="tools" title="Tools">',
    "```yaml",
    "tools:",
    "  - name: runbooks-stubbed-tool",
    '    version: ">= 1.0"',
    "```",
    "</Prerequisites>",
  ].join("\n"),
  "test-stubs/bin/runbooks-stubbed-tool": '#!/bin/sh\necho "runbooks-stubbed-tool 1.2.3"\n',
})
const tool = nodePath.join(stubbedRunbook, "test-stubs", "bin", "runbooks-stubbed-tool")
toolFile(tool, nodeFs.readFileSync(tool, "utf8"), true)
nodeFs.writeFileSync(
  nodePath.join(stubbedRunbook, "runbook_test.yml"),
  [
    "version: 1",
    "tests:",
    "  - name: stubbed",
    "    env:",
    '      BASH_ENV: ""',
    "      PATH: ${RUNBOOKS_TEST_DIR}/test-stubs/bin:/usr/bin:/bin",
    "    steps:",
    "      - block: tools",
    "        assertions:",
    `          - { type: output_equals, block: tools, output: runbooks_stubbed_tool_path, value: ${JSON.stringify(tool)} }`,
    "          - { type: output_equals, block: tools, output: runbooks_stubbed_tool_version, value: 1.2.3 }",
    "  - name: not stubbed",
    "    env:",
    '      BASH_ENV: ""',
    "    steps:",
    "      - block: tools",
    "        expect: fail",
    "",
  ].join("\n"),
)
// The first runbook's PATH and BASH_ENV are the command's: the second's test cases set their own.
let ran: ReturnType<typeof runbooksTest>
let said: ReturnType<typeof testReport>
beforeAll(() => {
  ran = runbooksTest(["arguments", "stubbed"], [first, tools], { BASH_ENV: bashEnv })
  said = testReport(ran)
}, 120_000)

describe("runbooks test, on a runbook of Prerequisites", () => {
  it("exits 0, has a section for both runbooks, and leaves HOME and TMPDIR empty", () => {
    expect(ran.status).toBe(0)
    expect(said.runbooks).toEqual(["arguments/runbook.mdx", "stubbed/runbook.mdx"])
    expect(nodeFs.readdirSync(ran.home)).toEqual([])
    expect(nodeFs.readdirSync(ran.tmp)).toEqual([])
  })

  it("gives a tool its versionArgs as written, through no shell, and finds only an executable file on PATH", () => {
    expect(said.of("arguments/runbook.mdx").cases).toEqual(["✓ one"])
    expect(nodeFs.existsSync(read)).toBe(true)
    expect(nodeFs.existsSync(marker)).toBe(false)
  })

  it("finds a tool in a folder of the runbook's own that its test case's PATH names with ${RUNBOOKS_TEST_DIR}, and not without it", () => {
    expect(said.of("stubbed/runbook.mdx").cases).toEqual(["✓ stubbed", "✓ not stubbed"])
  })
})
