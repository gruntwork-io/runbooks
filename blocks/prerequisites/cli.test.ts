import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

// Prerequisites with a real bash, the real file system and the real engine,
// through the `runbooks test` entry point, as an author runs it: no window.
// The check runs with only PATH from this process's environment, a home and a
// temporary folder of its own, and no bun cache, so the test sees whether it
// wrote there.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const testdata = (name: string) => nodePath.join(import.meta.dirname, "testdata", name)
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-prerequisites-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

/**
 * `runbooks test` on the runbook folder `runbook`, with `first` before this
 * process's PATH and each of `env` in its environment too.
 */
const runbooksTest = (
  runbook: string,
  first: ReadonlyArray<string> = [],
  env: Readonly<Record<string, string>> = {},
) => {
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$5$PATH" HOME="$1" TMPDIR="$4" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "${@:6}" bun "$2" test "$3"',
      "-",
      home,
      MAIN,
      runbook,
      tmp,
      first.map((dir) => `${dir}:`).join(""),
      ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr, home }
}

/** A runbook folder holding `files`, under the test's folder. */
const runbookOf = (name: string, files: Record<string, string>) => {
  const runbook = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
  return runbook
}

/** `text` quoted for sh, as one word. */
const shQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/** Writes `text` to `file`, executable or not. */
const toolFile = (file: string, text: string, executable: boolean) => {
  nodeFs.writeFileSync(file, text)
  nodeFs.chmodSync(file, executable ? 0o755 : 0o644)
}

describe("runbooks test, on a runbook of Prerequisites", () => {
  it("runs end-to-end as its runbook_test.yml says: a tool not yet installed, then found on the PATH the install gave, a warning that gives its outputs, and a tool that doesn't run", () => {
    const { code, out, home } = runbooksTest(testdata("end-to-end"))
    expect(out).toContain("✓ end-to-end")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("fails a step that expects a pass of a check that only misses an optional tool", () => {
    const { code, out } = runbooksTest(
      runbookOf("warns", {
        "runbook.mdx": [
          '<Prerequisites id="tools" title="Tools">',
          "```yaml",
          "tools:",
          "  - bash",
          "  - name: runbooks-no-such-tool",
          "    optional: true",
          "```",
          "</Prerequisites>",
        ].join("\n"),
        "runbook_test.yml":
          "version: 1\ntests:\n  - name: one\n    steps:\n      - block: tools\n        expect: success\n",
      }),
    )
    expect(out).toContain("✗ tools: warn (expected success")
    expect(code).toBe(1)
  })

  it("gives a tool its versionArgs as written, through no shell, and finds only an executable file on PATH", () => {
    // Shell syntax a shell between would run or change, each reaching the tool as written.
    // The marker is absolute, in this test's folder: a shell that ran the first
    // argument would make it there, whatever its working folder.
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
    // Earlier on PATH, a file that isn't executable; the one that is comes after.
    toolFile(nodePath.join(first, "runbooks-exec-tool"), "#!/bin/sh\necho 9.9.9\n", false)
    toolFile(nodePath.join(tools, "runbooks-exec-tool"), "#!/bin/sh\necho 1.2.3\n", true)
    toolFile(nodePath.join(first, "runbooks-noexec-tool"), "#!/bin/sh\necho 1.2.3\n", false)
    // The person's BASH_ENV, which the check's bash reads: a function is no tool.
    const read = nodePath.join(folder, "bash-env-read")
    const bashEnv = nodePath.join(folder, "bash-env.sh")
    nodeFs.writeFileSync(
      bashEnv,
      `touch ${shQuoted(read)}\nrunbooks-function-tool() { echo 1.2.3; }\n`,
    )
    const runbook = runbookOf("arguments", {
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
        // A builtin's name: the tool is the file on PATH, not the builtin.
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
    const { code, out } = runbooksTest(runbook, [first, tools], { BASH_ENV: bashEnv })
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.existsSync(read)).toBe(true)
    expect(nodeFs.existsSync(marker)).toBe(false)
  })

  it("refuses a runbook whose Prerequisites has no title", () => {
    const { code, out } = runbooksTest(
      runbookOf("untitled", {
        "runbook.mdx": [
          '<Prerequisites id="tools">',
          "```yaml",
          "tools: [bash]",
          "```",
          "</Prerequisites>",
        ].join("\n"),
        "runbook_test.yml":
          "version: 1\ntests:\n  - name: one\n    steps:\n      - block: tools\n        expect: success\n",
      }),
    )
    expect(out).toContain("<Prerequisites> needs the `title` prop.")
    expect(code).not.toBe(0)
  })

  it("finds a tool in a folder of the runbook's own that its test case's PATH names with ${RUNBOOKS_TEST_DIR}, and not without it", () => {
    const runbook = runbookOf("stubbed", {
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
    const tool = nodePath.join(runbook, "test-stubs", "bin", "runbooks-stubbed-tool")
    toolFile(tool, nodeFs.readFileSync(tool, "utf8"), true)
    nodeFs.writeFileSync(
      nodePath.join(runbook, "runbook_test.yml"),
      [
        "version: 1",
        "tests:",
        "  - name: stubbed",
        "    env:",
        "      PATH: ${RUNBOOKS_TEST_DIR}/test-stubs/bin:/usr/bin:/bin",
        "    steps:",
        "      - block: tools",
        "        assertions:",
        `          - { type: output_equals, block: tools, output: runbooks_stubbed_tool_path, value: ${JSON.stringify(tool)} }`,
        "          - { type: output_equals, block: tools, output: runbooks_stubbed_tool_version, value: 1.2.3 }",
        "  - name: not stubbed",
        "    steps:",
        "      - block: tools",
        "        expect: fail",
        "",
      ].join("\n"),
    )
    const { code, out } = runbooksTest(runbook)
    expect(out).toContain("Results: 2 passed, 0 failed")
    expect(code).toBe(0)
  })
})
