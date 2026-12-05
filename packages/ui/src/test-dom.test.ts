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

/** `bun test` with `flags`, over two test files that each install a page and use it. */
function runTwo(flags: ReadonlyArray<string>): {
  readonly exitCode: number
  readonly output: string
} {
  const folder = mkdtempSync(path.join(tmpdir(), "test-dom-"))
  try {
    for (const name of ["first", "second"])
      writeFileSync(
        path.join(folder, `${name}.test.ts`),
        [
          'import { afterAll, expect, it } from "bun:test"',
          `import { installDom } from ${JSON.stringify(TEST_DOM)}`,
          "afterAll(installDom())",
          'it("has a page", () => {',
          '  document.body.append(document.createElement("p"))',
          '  expect(document.querySelectorAll("p")).toHaveLength(1)',
          "})",
          "",
        ].join("\n"),
      )
    const run = Bun.spawnSync(
      [process.execPath, "test", ...flags, "./first.test.ts", "./second.test.ts"],
      { cwd: folder, stdout: "pipe", stderr: "pipe" },
    )
    return { exitCode: run.exitCode, output: `${run.stdout.toString()}${run.stderr.toString()}` }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

describe("installDom", () => {
  it("refuses a second test file's page in one global, and says to run with --isolate", () => {
    const { exitCode, output } = runTwo([])
    expect(exitCode).toBe(1)
    expect(output).toContain("bun test --isolate")
  })

  it("gives each test file a page of its own when each runs in a global of its own", () => {
    const { exitCode, output } = runTwo(["--isolate"])
    expect({ exitCode, passed: output.match(/^ *(\d+) pass$/m)?.[1] }).toEqual({
      exitCode: 0,
      passed: "2",
    })
  })
})
