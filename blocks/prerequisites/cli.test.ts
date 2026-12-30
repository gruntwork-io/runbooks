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
const seen = nodePath.join(folder, "seen")
const seenByOwn = nodePath.join(folder, "seen-by-own")
const installed = nodePath.join(folder, "installed")
const checkOf = (id: string, name: string, lines: ReadonlyArray<string>, env = "") =>
  [
    `<Prerequisites id="${id}" title="${id}"${env}>`,
    "```yaml",
    "tools:",
    `  - name: ${name}`,
    '    version: ">= 1.0"',
    ...lines.map((line) => `    ${line}`),
    "```",
    "</Prerequisites>",
  ].join("\n")
const installsNothing = runbookOf("installs-nothing", {
  "runbook.mdx": [
    checkOf("plain", "runbooks-env-tool", [`versionArgs: [${JSON.stringify(seen)}]`]),
    checkOf(
      "own",
      "runbooks-env-tool",
      [`versionArgs: [${JSON.stringify(seenByOwn)}]`],
      ' env={{ MISE_OFFLINE: "0" }}',
    ),
    checkOf("shimmed", "helm", ["optional: true"]),
  ].join("\n\n"),
  "runbook_test.yml": [
    "version: 1",
    "tests:",
    ...[
      { name: "unset", env: [], block: "plain" },
      {
        name: "set",
        env: ['TFENV_AUTO_INSTALL: "true"', 'RUSTUP_AUTO_INSTALL: ""'],
        block: "own",
      },
    ].flatMap(({ name, env, block }) => [
      `  - name: ${name}`,
      "    env:",
      '      BASH_ENV: ""',
      "      PATH: ${RUNBOOKS_TEST_DIR}/bin:/usr/bin:/bin",
      ...env.map((line) => `      ${line}`),
      "    steps:",
      `      - block: ${block}`,
    ]),
    "  - name: shim",
    "    env:",
    '      BASH_ENV: ""',
    "      PATH: ${RUNBOOKS_TEST_DIR}/shims:/usr/bin:/bin",
    "    steps:",
    "      - block: shimmed",
    "        expect: warn",
    "        assertions:",
    '          - { type: output_matches, block: shimmed, output: helm_error, pattern: "mise ERROR Failed to install aqua:helm/helm@3.15.0: could not download from get.helm.sh: offline mode is enabled" }',
    "",
  ].join("\n"),
  "bin/runbooks-env-tool":
    '#!/bin/sh\nprintf \'%s|%s|%s\' "${MISE_OFFLINE-unset}" "${TFENV_AUTO_INSTALL-unset}" "${RUSTUP_AUTO_INSTALL-unset}" > "$1"\necho 1.2.3\n',
  "shims/helm": `#!/bin/sh
if [ "$MISE_OFFLINE" != 1 ]; then touch ${shQuoted(installed)}; echo 3.15.0; exit 0; fi
cat <<'EOF'
mise by @jdx – installing 1 tool
mise WARN  [helm/helm] failed to fetch version tags, URL may be incorrect: failed to read GitHub releases of helm/helm from mise-versions.jdx.dev. Try again later, or set use_versions_host = false to ask api.github.com directly.
mise ✗ helm@3.15.0  7ms · failed: could not download from get.helm.sh
mise ████████████████ 1/1 · installed 0 tools · 1 failed in 7ms
mise ERROR Failed to install aqua:helm/helm@3.15.0: could not download from get.helm.sh: offline mode is enabled
mise ERROR Version: 2026.12.22 macos-arm64 (2026-12-30)
mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information
EOF
exit 1
`,
})
for (const file of ["bin/runbooks-env-tool", "shims/helm"])
  nodeFs.chmodSync(nodePath.join(installsNothing, file), 0o755)
// The first runbook's PATH and BASH_ENV are the command's: the others' test cases set their own.
let ran: ReturnType<typeof runbooksTest>
let said: ReturnType<typeof testReport>
beforeAll(() => {
  ran = runbooksTest(["arguments", "stubbed", "installs-nothing"], [first, tools], {
    BASH_ENV: bashEnv,
  })
  said = testReport(ran)
}, 120_000)

describe("runbooks test, on a runbook of Prerequisites", () => {
  it("exits 0, has a section for each runbook, and leaves HOME and TMPDIR empty", () => {
    expect(ran.status).toBe(0)
    expect(said.runbooks).toEqual([
      "arguments/runbook.mdx",
      "installs-nothing/runbook.mdx",
      "stubbed/runbook.mdx",
    ])
    expect(nodeFs.readdirSync(ran.home)).toEqual([])
    expect(nodeFs.readdirSync(ran.tmp)).toEqual([])
  })

  it("gives a tool its versionArgs as written, through no shell, and finds only an executable file on PATH", () => {
    expect(said.of("arguments/runbook.mdx").cases).toEqual(["✓ one"])
    expect(nodeFs.existsSync(read)).toBe(true)
    expect(nodeFs.existsSync(marker)).toBe(false)
  })

  it("keeps a tool's version manager from installing, unless a variable is already set", () => {
    expect(said.of("installs-nothing/runbook.mdx").cases).toEqual(["✓ unset", "✓ set", "✓ shim"])
    expect(nodeFs.readFileSync(seen, "utf8")).toBe("1|false|0")
    expect(nodeFs.readFileSync(seenByOwn, "utf8")).toBe("0|true|")
    expect(nodeFs.existsSync(installed)).toBe(false)
  })

  it("finds a tool in a folder of the runbook's own that its test case's PATH names with ${RUNBOOKS_TEST_DIR}, and not without it", () => {
    expect(said.of("stubbed/runbook.mdx").cases).toEqual(["✓ stubbed", "✓ not stubbed"])
  })
})
