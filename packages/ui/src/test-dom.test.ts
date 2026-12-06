import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// A page is one test file's (test-dom.ts). bun runs every test file on one
// global object, with one module registry, unless it runs them with
// --isolate: a second file's page there finds the modules the first file
// loaded, with or without a page, so what it sees depends on which file ran
// first.

const TEST_DOM = path.join(import.meta.dirname, "test-dom.ts")

/**
 * `bun test` with `flags`, over test files named for their parts in `installs`,
 * each of which installs a page and uses it. A file's part is the line that
 * installs: `afterAll(installDom())`, as a test file does, unless it says other.
 */
function run(
  flags: ReadonlyArray<string>,
  installs: Readonly<Record<string, string>>,
): {
  readonly exitCode: number
  readonly output: string
} {
  const folder = mkdtempSync(path.join(tmpdir(), "test-dom-"))
  try {
    for (const [name, install] of Object.entries(installs))
      writeFileSync(
        path.join(folder, `${name}.test.ts`),
        [
          'import { afterAll, expect, it } from "bun:test"',
          `import { installDom } from ${JSON.stringify(TEST_DOM)}`,
          install,
          'it("has a page", () => {',
          '  document.body.append(document.createElement("p"))',
          '  expect(document.querySelectorAll("p")).toHaveLength(1)',
          "})",
          "",
        ].join("\n"),
      )
    const spawned = Bun.spawnSync(
      [
        process.execPath,
        "test",
        ...flags,
        ...Object.keys(installs).map((name) => `./${name}.test.ts`),
      ],
      { cwd: folder, stdout: "pipe", stderr: "pipe" },
    )
    return {
      exitCode: spawned.exitCode,
      output: `${spawned.stdout.toString()}${spawned.stderr.toString()}`,
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const INSTALL = "afterAll(installDom())"
const TWO_FILES = { first: INSTALL, second: INSTALL }

describe("installDom", () => {
  it("refuses a second test file's page in one global, and says to run with --isolate", () => {
    const { exitCode, output } = run([], TWO_FILES)
    expect(exitCode).toBe(1)
    expect(output).toContain("bun test --isolate")
  })

  it("refuses a file's second page though each file runs in a global of its own, and says the file's own was the first", () => {
    const { exitCode, output } = run(["--isolate"], {
      again: "const restore = installDom()\nrestore()\nafterAll(installDom())",
    })
    expect(exitCode).toBe(1)
    expect(output).toContain("this test file installed one before")
  })

  it("gives each test file a page of its own when each runs in a global of its own", () => {
    const { exitCode, output } = run(["--isolate"], TWO_FILES)
    expect({ exitCode, passed: output.match(/^ *(\d+) pass$/m)?.[1] }).toEqual({
      exitCode: 0,
      passed: "2",
    })
  })
})
