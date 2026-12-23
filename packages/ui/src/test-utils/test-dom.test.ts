import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// bun runs every test file on one global object and module registry unless it runs them with --isolate.

const TEST_DOM = path.join(import.meta.dirname, "test-dom.ts")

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

const REACT = JSON.stringify(Bun.resolveSync("react", import.meta.dirname))
const REACT_DOM = JSON.stringify(Bun.resolveSync("react-dom/client", import.meta.dirname))
const LEAVES_WORK_QUEUED = `
const uninstall = installDom()
const { createElement, useEffect, useState } = await import(${REACT})
const { createRoot } = await import(${REACT_DOM})
function Again() {
  const [turn, setTurn] = useState(0)
  useEffect(() => { if (turn < 5) setTurn(turn + 1) }, [turn])
  return turn
}
afterAll(() => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false)
  createRoot(document.createElement("div")).render(createElement(Again))
})
afterAll(uninstall)
`
const LEAVES_A_TIMER_DUE = `
const uninstall = installDom()
const inTurns = (turns, then) => setImmediate(() => turns === 1 ? then() : inTurns(turns - 1, then))
afterAll(() => inTurns(95, () => setTimeout(() => console.log("page", typeof document), 0)))
afterAll(uninstall)
`
const LEAVES_FAKE_TIMERS_ON = `
import { jest } from "bun:test"
const uninstall = installDom()
afterAll(() => { jest.useFakeTimers() })
afterAll(uninstall)
`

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

  it("keeps the page until the work React has queued is done", () => {
    const { exitCode, output } = run(["--isolate"], {
      first: LEAVES_WORK_QUEUED,
      second: INSTALL,
    })
    expect(output).not.toContain("is not defined")
    expect({ exitCode, passed: output.match(/^ *(\d+) pass$/m)?.[1] }).toEqual({
      exitCode: 0,
      passed: "2",
    })
  })

  it("keeps the page until a timer that is due has run", () => {
    const { exitCode, output } = run(["--isolate"], { first: LEAVES_A_TIMER_DUE })
    expect(output).toContain("page object")
    expect(exitCode).toBe(0)
  })

  it("takes the page away though the file left fake timers on", () => {
    const { exitCode, output } = run(["--isolate"], { first: LEAVES_FAKE_TIMERS_ON })
    expect({ exitCode, passed: output.match(/^ *(\d+) pass$/m)?.[1] }).toEqual({
      exitCode: 0,
      passed: "1",
    })
  })
})
