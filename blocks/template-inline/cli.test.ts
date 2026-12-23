import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const TESTDATA = nodePath.resolve(import.meta.dirname, "testdata")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-template-inline-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

const runbooksTest = (runbook: string | Record<string, string>, name = "runbook") => {
  const at = typeof runbook === "string" ? runbook : nodePath.join(folder, name)
  if (typeof runbook !== "string")
    for (const [file, text] of Object.entries(runbook)) {
      nodeFs.mkdirSync(nodePath.dirname(nodePath.join(at, file)), { recursive: true })
      nodeFs.writeFileSync(nodePath.join(at, file), text)
    }
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const started = Date.now()
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$4" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "$3"',
      "-",
      home,
      MAIN,
      at,
      tmp,
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr, home, took: Date.now() - started }
}

describe("runbooks test, on a runbook with an inline template", () => {
  it("generates the testdata's files with the values each test gives, and passes its misconfigured runbook", () => {
    const { code, out, home } = runbooksTest(`${TESTDATA}/...`)
    expect(out).toContain("✓ generate")
    expect(out).toContain("✓ generate-the-default")
    expect(out).toContain("✓ misconfigured")
    expect(out).toContain("✓ values")
    expect(out).toContain("Results: 5 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  }, 60_000)

  it("stops a Generate whose template never ends at the test's time limit, and writes nothing", () => {
    const { code, out, took } = runbooksTest(
      {
        "runbook.mdx": [
          '<TemplateInline id="t" outputPath="out.txt" generateFile>',
          "```text",
          "{{ range until 20000 }}{{ range until 20000 }}x{{ end }}{{ end }}",
          "```",
          "</TemplateInline>",
        ].join("\n"),
        "runbook_test.yml": [
          "version: 1",
          "settings:",
          "  timeout: 2s",
          "tests:",
          "  - name: endless",
          "    steps:",
          "      - block: t",
          "        expect: success",
          "        assertions:",
          "          - type: file_not_exists",
          "            path: out.txt",
          "",
        ].join("\n"),
      },
      "endless",
    )
    expect(out).toContain("✗ t: timeout")
    expect(code).toBe(1)
    expect(took).toBeLessThan(30_000)
  }, 60_000)

  it("writes the docs page's numbers as its advice says they are written", () => {
    const page = nodeFs.readFileSync(nodePath.resolve(import.meta.dirname, "docs.mdx"), "utf8")
    const example = [...page.matchAll(/^`````mdx\n(.*?)^`````$/gms)]
      .map(([, source]) => source!)
      .find((source) => source.includes("int64"))!
    const written = [
      "max_bytes = 1000000",
      "port      = 8080",
      "port      = 1000000",
      'size      = "medium"',
      "",
    ].join("\n")
    const { out } = runbooksTest(
      {
        "runbook.mdx": example.replace("<TemplateInline ", '<TemplateInline id="t" generateFile '),
        "runbook_test.yml": [
          "version: 1",
          "tests:",
          "  - name: numbers",
          "    steps:",
          "      - block: limits",
          "        expect: success",
          "      - block: t",
          "        expect: success",
          "        assertions:",
          "          - type: file_equals",
          "            path: limits.tf",
          `            value: ${JSON.stringify(written)}`,
          "",
        ].join("\n"),
      },
      "numbers",
    )
    expect(out).toContain("Results: 1 passed, 0 failed")
  })
})
