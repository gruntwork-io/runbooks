import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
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

  const runbook = (at: string) =>
    nodeFs.readFileSync(nodePath.resolve(import.meta.dirname, at, "runbook.mdx"), "utf8")
  const PAGES = runbook("../../testdata/feature-demos/iframe")
  const CHOICE = runbook("../../testdata/feature-demos/show-when")
  const ENDLESS = "{{ range until 20000 }}{{ range until 20000 }}x{{ end }}{{ end }}"
  const preview = (id: string, template: string, props = "") =>
    `\n<TemplateInline id="${id}"${props}>\n\`\`\`text\n${template}\n\`\`\`\n</TemplateInline>\n`
  const pages = {
    "assets/site/index.html": "<p>Site</p>",
    "assets/picker/index.html": "<p>Picker</p>",
  }
  const testFile = (...lines: ReadonlyArray<string>) => ["version: 1", ...lines, ""].join("\n")
  const step = (block: string) => `      - block: ${block}`

  it("fails a preview whose template can't render, with steps and with none", () => {
    const { code, out } = runbooksTest(
      {
        "runbook.mdx": runbook("testdata/values")
          .replace("type: string", 'type: list\n    default: ["a", "b"]')
          .replace(' outputPath="out.txt" generateFile', "")
          .replace(/^\{\{ \.Name .*$/m, "{{ fromJson .inputs.Name }}"),
        "runbook_test.yml": testFile(
          "tests:",
          "  - name: steps",
          "    steps:",
          step("form"),
          step("t"),
          "  - name: none",
        ),
      },
      "cannot-render",
    )
    expect(out).toContain("Results: 0 passed, 2 failed")
    expect(
      out.match(/Error: t: Expected success, got fail: .*expected string; got \[\]interface \{\}/g),
    ).toHaveLength(2)
    expect(code).toBe(1)
  })

  it("judges a preview by the value an earlier step gave it", () => {
    const give = (region: string) => [
      step("region-picker"),
      "        set_outputs:",
      `          region: '${region}'`,
    ]
    const { out } = runbooksTest(
      {
        ...pages,
        "runbook.mdx":
          PAGES.replace('echo "Deploying', 'sleep 1; echo "Deploying') +
          preview("t", "{{ mustFromJson .outputs.region_picker.region }}"),
        "runbook_test.yml": testFile(
          "tests:",
          "  - name: breaks",
          "    steps:",
          ...give('["a"]'),
          step("t"),
          ...give("a, b"),
          step("t"),
          "  - name: mends",
          "    steps:",
          ...give("a, b"),
          step("show-region"),
          ...give('["a"]'),
          step("t"),
        ),
      },
      "changed",
    )
    expect(out).toMatch(/✗ breaks .*\n +Error: t: Expected success, got fail: .*invalid character/)
    expect(out).toContain("✓ mends")
  })

  it("passes a preview that waits or takes too long, and a page given values that read as a failure", () => {
    const { out } = runbooksTest(
      {
        ...pages,
        "runbook.mdx":
          PAGES.replace(
            "default: staging",
            [
              "default: staging",
              "  - name: _tag",
              "    type: string",
              "    default: Failed",
              "  - name: message",
              "    type: string",
              "    default: not a failure",
            ].join("\n"),
          ).replace('title="Local site"', 'id="page" inputsId="deploy-config"') +
          preview("waits", "{{ mustFromJson .outputs.region_picker.region }}") +
          preview("long", ENDLESS),
        "runbook_test.yml": testFile(
          "tests:",
          "  - name: quiet",
          "    steps:",
          step("deploy-config"),
          step("waits"),
          step("long"),
          step("page"),
        ),
      },
      "quiet",
    )
    expect(out).toContain("Results: 1 passed, 0 failed")
  })

  it("passes a hidden preview whose template can't render", () => {
    const { out } = runbooksTest(
      {
        "runbook.mdx": CHOICE.replace(
          "You picked a provider. ",
          preview("hidden", "{{ mustFromJson .inputs.Provider }}", ' inputsId="provider"') + "\n",
        ),
        "runbook_test.yml": testFile(
          "tests:",
          "  - name: hidden",
          "    steps:",
          step("provider"),
          step("hidden"),
          "        expect: hidden",
        ),
      },
      "hidden",
    )
    expect(out).toContain("Results: 1 passed, 0 failed")
  })

  it("times out a preview still rendering at the test's time limit, but not a hidden one", () => {
    const { code, out } = runbooksTest(
      {
        "runbook.mdx":
          CHOICE.replace("You picked a provider. ", preview("hidden", ENDLESS) + "\n") +
          preview("t", ENDLESS),
        "runbook_test.yml": testFile(
          "settings:",
          "  timeout: 500ms",
          "tests:",
          "  - name: slow",
          "    steps:",
          step("t"),
          "  - name: unseen",
          "    steps:",
          step("hidden"),
          "        expect: hidden",
        ),
      },
      "slow",
    )
    expect(out).toContain("✗ t: timeout")
    expect(out).toContain("✓ unseen")
    expect(code).toBe(1)
  })
})
