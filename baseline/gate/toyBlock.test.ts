import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Verdict } from "./fixtures.ts"
import {
  addToy,
  cliPassed,
  fixturesIn,
  linesOutside,
  NO_TOY,
  passedIn,
  putToyIn,
  type RegistryLine,
  registryLines,
  registryLinesOf,
  takeOutToy,
  type ToyBlock,
  toyIn,
  toyOf,
  TOYS,
  uncovered,
  UNIT_TESTS,
  windowFaults,
  withLine,
  withoutLine,
} from "./toyBlock.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const PATCH = path.join(import.meta.dir, "toy-block.patch")

const git = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })

const FOLDER = "blocks/toy/"
const REGISTRY_FILES = ["blocks/index.ts", "blocks/views.ts"] as const
const LINES = registryLinesOf(readFileSync(PATCH, "utf8"), FOLDER)

describe("the toy block", () => {
  it("adds to this tree its folder, and a line to each of the registry's two files that it lacks", () => {
    // To remake the patch: `git apply` it (or add its folder with
    // `--include='blocks/toy/*'` and its two lines by hand), change it,
    // `git add -N blocks/toy`, write `git diff -- blocks/toy
    // blocks/index.ts blocks/views.ts` over it, `git reset blocks/toy`, and
    // take the toy out.
    const check = git("apply", "--check", `--include=${FOLDER}*`, PATCH)
    expect({ exit: check.exitCode, stderr: check.stderr.toString() }).toEqual({
      exit: 0,
      stderr: "",
    })
    expect(LINES.map(({ file }) => file)).toEqual([...REGISTRY_FILES])
    const present = LINES.filter(({ file, line }) =>
      readFileSync(path.join(ROOT, file), "utf8").split("\n").includes(line),
    )
    expect(present).toEqual([])
  })

  it("counts its lines from the whole patch, which needs no tree to apply to", () => {
    const counted = Bun.spawnSync([process.execPath, "baseline/gate/toyBlock.ts", "count"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(counted.exitCode).toBe(0)
    expect(counted.stdout.toString()).toContain("blocks/index.ts: 1 added")
    expect(counted.stdout.toString()).toContain("blocks/views.ts: 1 added")
    const empty = mkdtempSync(path.join(tmpdir(), "toy-numstat-"))
    try {
      const numstat = Bun.spawnSync(["git", "apply", "--numstat", PATCH], {
        cwd: empty,
        stdout: "pipe",
      })
      expect(linesOutside(numstat.stdout.toString(), FOLDER)).toEqual([
        { file: "blocks/index.ts", added: 1 },
        { file: "blocks/views.ts", added: 1 },
      ])
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  it("adds a block with a fixture in blocks/toy/, and lines only to the registry's two files", () => {
    const numstat = git("apply", "--numstat", PATCH).stdout.toString()
    expect(linesOutside(numstat, "blocks/toy/").map(({ file }) => file)).toEqual([
      "blocks/index.ts",
      "blocks/views.ts",
    ])
    expect(fixturesIn(numstat, "blocks/toy/")).toEqual(["blocks/toy/testdata/says"])
  })
})

describe("the toy blocks", () => {
  it("are of each block class the contract has, but those NO_TOY names with why, and one is a task that names another block and gives outputs", () => {
    expect(uncovered(TOYS)).toEqual([])
    expect(Object.values(NO_TOY).filter((why) => why.trim() === "")).toEqual([])
  })
})

describe("what the toys leave unproven", () => {
  const toy = (overrides: Partial<ToyBlock>): ToyBlock => ({
    folder: "blocks/toy/",
    tag: "Toy",
    class: "task",
    namesABlock: false,
    givesOutputs: true,
    ...overrides,
  })
  const ofEachClass = [
    toy({ class: "display", givesOutputs: false }),
    toy({ class: "form" }),
    toy({ class: "credential" }),
    toy({ namesABlock: true }),
  ]

  it("is nothing when there is a toy of each class, and a task that names a block and gives outputs", () => {
    expect(uncovered(ofEachClass, {})).toEqual([])
  })

  it("names each class with no toy, and no class NO_TOY names", () => {
    const tasks = ofEachClass.filter(({ class: of }) => of === "task")
    expect(uncovered(tasks, {})).toEqual(["display", "form", "credential"])
    expect(uncovered(tasks, { form: "why" })).toEqual(["display", "credential"])
  })

  it("asks for a task that both names a block and gives outputs, not a block of another class that does", () => {
    const missing = "a task that names another block and gives outputs"
    const others = ofEachClass.filter(({ class: of }) => of !== "task")
    expect(uncovered([...others, toy({ namesABlock: true, givesOutputs: false })], {})).toEqual([
      missing,
    ])
    expect(uncovered([...others, toy({ namesABlock: false })], {})).toEqual([missing])
    expect(uncovered([...others, toy({}), toy({ class: "form", namesABlock: true })], {})).toEqual([
      missing,
    ])
  })
})

describe("a toy's patch, read", () => {
  /** A patch that adds blocks/<folder>/block.ts with `body` for its lines. */
  const patchOf = (folder: string, body: ReadonlyArray<string>): string =>
    [
      `diff --git a/blocks/${folder}/block.ts b/blocks/${folder}/block.ts`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/blocks/${folder}/block.ts`,
      `@@ -0,0 +1,${body.length} @@`,
      ...body.map((line) => `+${line}`),
      "",
    ].join("\n")

  it("is the toy that the one patch in this tree adds", () => {
    expect(toyOf(readFileSync(PATCH, "utf8"))).toEqual({
      folder: "blocks/toy/",
      tag: "Toy",
      class: "task",
      namesABlock: false,
      givesOutputs: true,
    })
  })

  it("reads a block's tag, class, references and outputs from their lines", () => {
    const body = [
      "const Props = Schema.Struct({",
      "  field: Schema.NonEmptyString,",
      "})",
      "export const reader = defineForm({",
      '  name: "Reader",',
      '  class: "form",',
      '  references: { from: "run" },',
      "  outputs: (p) => ({ value: { field: p.field } }),",
      "})",
    ]
    expect(toyOf(patchOf("reader", body))).toEqual({
      folder: "blocks/reader/",
      tag: "Reader",
      class: "form",
      namesABlock: true,
      givesOutputs: true,
    })
    const display = body.filter((line) => !line.startsWith("  outputs:"))
    expect(
      toyOf(
        patchOf(
          "reader",
          display.map((line) => line.replace('"form"', '"display"')),
        ),
      ),
    ).toMatchObject({
      class: "display",
      givesOutputs: false,
    })
  })

  it("refuses a patch with no block.ts, a block.ts without its class, or a class the contract lacks", () => {
    expect(() => toyOf("")).toThrow("this one adds 0")
    expect(() => toyOf(patchOf("bare", ['  name: "Bare",', "  references: {},"]))).toThrow(
      "no line `  class: ...,`",
    )
    expect(() =>
      toyOf(patchOf("odd", ['  name: "Odd",', '  class: "widget",', "  references: {},"])),
    ).toThrow("not a block class")
  })
})

describe("the toy block gate", () => {
  it("runs, with the toy in, the seven unit tests known to read every block, its docs page or the frozen tags, each of which exists, and not itself", () => {
    const runs = (file: string) =>
      UNIT_TESTS.some((named) => file === named || file.startsWith(`${named}/`))
    expect(
      [
        "blocks/index.test.ts",
        "blocks/views.test.ts",
        "scripts/docs/coverage.test.ts",
        "scripts/docs/site-pages.test.ts",
        "scripts/import-graph.test.ts",
        "scripts/test-files/skips.test.ts",
        "baseline/baseline.test.ts",
      ].filter((file) => !runs(file)),
    ).toEqual([])
    expect(UNIT_TESTS.filter((named) => !existsSync(path.join(ROOT, named)))).toEqual([])
    expect(runs("baseline/gate/toyBlock.test.ts")).toBe(false)
  })

  it("counts the lines a patch adds outside the folder, and no line it only removes", () => {
    const numstat = [
      "1\t0\tblocks/index.ts",
      "10\t0\tblocks/toy/View.tsx",
      "0\t3\tdocs/old.md",
      "3\t0\tblocks/toyish/block.ts",
      "2\t1\tblocks/views.ts",
      "",
    ].join("\n")
    expect(linesOutside(numstat, "blocks/toy/")).toEqual([
      { file: "blocks/index.ts", added: 1 },
      { file: "blocks/toyish/block.ts", added: 3 },
      { file: "blocks/views.ts", added: 2 },
    ])
  })

  it("lets a block add a line to each of the registry's two files, or one, and no more", () => {
    const index = { file: "blocks/index.ts", added: 1 }
    const views = { file: "blocks/views.ts", added: 1 }
    expect(registryLines([index, views])).toEqual({ total: 2, fits: true })
    expect(registryLines([index])).toEqual({ total: 1, fits: true })
    expect(registryLines([index, { ...views, added: 2 }])).toEqual({ total: 3, fits: false })
  })

  it("refuses a binary file's count, which is no line count", () => {
    expect(() => linesOutside("-\t-\tblocks/toy/icon.png\n", "blocks/toy/")).toThrow(
      "Not a line count",
    )
  })

  it("finds the fixtures the patch adds, each a folder with a runbook_test.yml", () => {
    const numstat = [
      "5\t0\tblocks/toy/testdata/says/runbook.mdx",
      "16\t0\tblocks/toy/testdata/says/runbook_test.yml",
      "16\t0\tblocks/toy/testdata/again/runbook_test.yml",
      "4\t0\tblocks/toy/testdata/notes.yml",
      "16\t0\tblocks/other/testdata/says/runbook_test.yml",
    ].join("\n")
    expect(fixturesIn(numstat, "blocks/toy/")).toEqual([
      "blocks/toy/testdata/says",
      "blocks/toy/testdata/again",
    ])
  })

  it("passes over MCP only a fixture whose own test case passed, not one that failed, was skipped or is missing", () => {
    const junit = `<testsuites>
      <testcase name="passes every test case of blocks/toy/testdata/a, but one" time="1" />
      <testcase name="passes every test case of blocks/toy/testdata/b, but one" time="1">
        <failure message="expected passed" />
      </testcase>
      <testcase name="passes every test case of blocks/toy/testdata/c, but one" time="0">
        <skipped />
      </testcase>
      <testcase name="passes every test case of blocks/toy/testdata/bc, but one" time="1" />
    </testsuites>`
    expect(
      passedIn(junit, [
        "blocks/toy/testdata/a",
        "blocks/toy/testdata/b",
        "blocks/toy/testdata/c",
        "blocks/toy/testdata/d",
      ]),
    ).toEqual(["blocks/toy/testdata/a"])
  })
})

describe("the toy block's registry lines", () => {
  const TOY = 'export { toy as Toy } from "./toy/block.ts"'
  const A = 'export { a as A } from "./a/block.ts"'
  const B = 'export { b as B } from "./b/block.ts"'
  const C = 'export { c as C } from "./c/block.ts"'

  it("are each line the patch adds outside the folder, with its file, and no line inside it", () => {
    const patch = [
      "diff --git a/blocks/index.ts b/blocks/index.ts",
      "--- a/blocks/index.ts",
      "+++ b/blocks/index.ts",
      "@@ -1,1 +1,2 @@",
      ` ${A}`,
      `+${TOY}`,
      "diff --git a/blocks/toy/block.ts b/blocks/toy/block.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/blocks/toy/block.ts",
      "@@ -0,0 +1 @@",
      "+export const toy = 1",
      "",
    ].join("\n")
    expect(registryLinesOf(patch, FOLDER)).toEqual([{ file: "blocks/index.ts", line: TOY }])
  })

  it("refuse a patch that removes a line outside the folder", () => {
    const patch = [
      "diff --git a/blocks/index.ts b/blocks/index.ts",
      "@@ -1 +1 @@",
      `-${A}`,
      `+${TOY}`,
    ]
    expect(() => registryLinesOf(patch.join("\n"), FOLDER)).toThrow(
      "removes a line of blocks/index.ts",
    )
  })

  it("go last in their file, ended as its lines are, and come out byte for byte", () => {
    const cases: Record<string, readonly [string, string]> = {
      "line endings": [`${A}\n${B}\n`, `${A}\n${B}\n${TOY}\n`],
      "no final line ending": [`${A}\n${B}`, `${A}\n${B}\n${TOY}`],
      CRLF: [`${A}\r\n${B}\r\n`, `${A}\r\n${B}\r\n${TOY}\r\n`],
      "CRLF, no final line ending": [`${A}\r\n${B}`, `${A}\r\n${B}\r\n${TOY}`],
      empty: ["", `${TOY}\n`],
    }
    for (const [name, [before, added]] of Object.entries(cases)) {
      expect({ name, added: withLine(before, TOY) }).toEqual({ name, added })
      expect({ name, after: withoutLine(added, TOY) }).toEqual({ name, after: before })
    }
  })

  it("go in once, into a file that has them already, and come out after", () => {
    const text = `${A}\n${TOY}\n${B}\n`
    expect(withLine(text, TOY)).toBe(text)
    expect(withoutLine(text, TOY)).toBe(`${A}\n${B}\n`)
  })

  it("come out alone: a block's line next to them, or appended after them, stays", () => {
    const appended = withLine(withLine(`${A}\n`, TOY), C)
    expect(appended).toBe(`${A}\n${TOY}\n${C}\n`)
    expect(withoutLine(appended, TOY)).toBe(`${A}\n${C}\n`)
    expect(withoutLine(`${A}\n${B}\n`, TOY)).toBe(`${A}\n${B}\n`)
    expect(withoutLine(`${A}\n${TOY}x\n`, TOY)).toBe(`${A}\n${TOY}x\n`)
  })
})

describe("adding and taking out the toy, on a copy of the registry's files", () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  /** A folder with the registry's two files as this tree has them, each changed by `edit`. */
  function copyWith(edit: (file: string, text: string) => string): string {
    const root = mkdtempSync(path.join(tmpdir(), "toy-registry-"))
    roots.push(root)
    mkdirSync(path.join(root, "blocks"))
    for (const file of REGISTRY_FILES)
      writeFileSync(path.join(root, file), edit(file, readFileSync(path.join(ROOT, file), "utf8")))
    return root
  }

  const bytesOf = (root: string) =>
    REGISTRY_FILES.map((file) => readFileSync(path.join(root, file), "utf8"))
  const countOf = (root: string, { file, line }: RegistryLine) =>
    readFileSync(path.join(root, file), "utf8")
      .split(/\r?\n/u)
      .filter((each) => each === line).length

  /** Another block's line for `file`: Shout's, whose tag sorts just before ShowWhen. */
  const shout = (file: string) =>
    file === "blocks/index.ts"
      ? 'export { shout as Shout } from "./shout/block.ts"'
      : 'export { ShoutView as Shout } from "./shout/View.tsx"'

  const trees: Record<string, (file: string, text: string) => string> = {
    "as it is": (_file, text) => text,
    "with a block's line after TemplateInline's": (file, text) => `${text}${shout(file)}\n`,
    "with a block's line in tag order, before ShowWhen's": (file, text) => {
      const inserted = text.replace(/^(export \{ \w+ as ShowWhen \})/mu, `${shout(file)}\n$1`)
      if (inserted === text) throw new Error(`${file} has no ShowWhen line to insert before`)
      return inserted
    },
    "with no final line ending": (_file, text) => text.replace(/\n$/u, ""),
    "with CRLF line endings": (_file, text) => text.replaceAll("\n", "\r\n"),
  }

  it.each(Object.entries(trees))(
    "adds the toy to a tree %s, and takes it out byte for byte",
    (_name, edit) => {
      const root = copyWith(edit)
      const before = bytesOf(root)
      expect(toyIn(root, PATCH, LINES)).toBe(false)
      expect(addToy(root, PATCH, LINES)).toBeUndefined()
      expect(existsSync(path.join(root, "blocks/toy/block.ts"))).toBe(true)
      for (const each of LINES) {
        expect(countOf(root, each)).toBe(1)
        expect(readFileSync(path.join(root, each.file), "utf8").trimEnd().endsWith(each.line)).toBe(
          true,
        )
      }
      expect(takeOutToy(root, PATCH, LINES)).toBe(true)
      expect(bytesOf(root)).toEqual(before)
      expect(existsSync(path.join(root, "blocks/toy"))).toBe(false)
    },
  )

  it("heals what a killed run left, its folder, its lines or both, then adds the toy once", () => {
    const left: Record<string, (root: string) => void> = {
      "folder and lines": (root) => addToy(root, PATCH, LINES),
      "folder only": (root) => {
        Bun.spawnSync(["git", "apply", `--include=${FOLDER}*`, PATCH], { cwd: root })
      },
      "lines only": (root) => {
        for (const { file, line } of LINES) {
          const at = path.join(root, file)
          writeFileSync(at, withLine(readFileSync(at, "utf8"), line))
        }
      },
    }
    for (const [name, leave] of Object.entries(left)) {
      const root = copyWith((_file, text) => text)
      const before = bytesOf(root)
      leave(root)
      expect({ name, in: toyIn(root, PATCH, LINES) }).toEqual({ name, in: true })
      expect({ name, refused: putToyIn(root, PATCH, LINES) }).toEqual({ name, refused: undefined })
      expect({ name, counts: LINES.map((each) => countOf(root, each)) }).toEqual({
        name,
        counts: [1, 1],
      })
      expect({ name, out: takeOutToy(root, PATCH, LINES), same: bytesOf(root) }).toEqual({
        name,
        out: true,
        same: before,
      })
    }
  })

  it("refuses a tree with a blocks/toy/ of its own, and changes nothing", () => {
    const root = copyWith((_file, text) => text)
    mkdirSync(path.join(root, "blocks/toy"))
    writeFileSync(path.join(root, "blocks/toy/block.ts"), "export const mine = 1\n")
    const before = bytesOf(root)
    expect(putToyIn(root, PATCH, LINES)).toContain("blocks/toy/ is the gate's own")
    expect(bytesOf(root)).toEqual(before)
    expect(readFileSync(path.join(root, "blocks/toy/block.ts"), "utf8")).toBe(
      "export const mine = 1\n",
    )
  })
})

describe("the toy block gate's window step", () => {
  const SPEC = "step-3-fixtures.spec.ts"
  const REGISTRY =
    "drives each block's fixtures, or names each in NOT_DRIVEN, opened by a spec or with why not"
  const SAYS = "blocks/toy/testdata/says"

  /** A spec in Playwright's JSON report: one test, run once, that ended `status`. */
  const spec = (title: string, status: "passed" | "failed" | "skipped") => ({
    title,
    ok: status !== "failed",
    tags: [],
    tests: [
      {
        timeout: 60_000,
        annotations: [],
        expectedStatus: status === "skipped" ? "skipped" : "passed",
        projectId: "",
        projectName: "",
        results: [{ workerIndex: 0, status, duration: 1, errors: [], retry: 0 }],
        status: status === "passed" ? "expected" : status === "failed" ? "unexpected" : "skipped",
      },
    ],
    id: title,
    file: SPEC,
    line: 1,
    column: 1,
  })

  /**
   * Playwright's JSON report of the window step's run, as
   * e2e/step-3-fixtures.spec.ts lays it out: the registry's test, which
   * passed, then a describe for each of `describes`, by title, with a test
   * that ended so.
   */
  const reportOf = (describes: Readonly<Record<string, "passed" | "failed" | "skipped">>) =>
    JSON.stringify({
      config: {},
      suites: [
        {
          title: SPEC,
          file: SPEC,
          line: 0,
          column: 0,
          specs: [spec(REGISTRY, "passed")],
          suites: Object.entries(describes).map(([title, status]) => ({
            title,
            file: SPEC,
            line: 547,
            column: 3,
            specs: [spec("says", status)],
          })),
        },
      ],
      errors: [],
      stats: {},
    })

  it("passes a fixture whose test passed", () => {
    expect(windowFaults(reportOf({ [SAYS]: "passed" }), [SAYS])).toEqual([])
  })

  it("fails a run of the registry's test alone, which Playwright exits 0 on, naming the fixture no test ran", () => {
    expect(windowFaults(reportOf({}), [SAYS])).toEqual([
      `${SAYS}: no test in the window's run has it for a title`,
    ])
  })

  it("fails a fixture whose test failed or was skipped, naming the test and how it ended", () => {
    expect(windowFaults(reportOf({ [SAYS]: "failed" }), [SAYS])).toEqual([
      `${SPEC} › ${SAYS} › says: failed`,
    ])
    expect(windowFaults(reportOf({ [SAYS]: "skipped" }), [SAYS])).toEqual([
      `${SPEC} › ${SAYS} › says: skipped`,
    ])
  })

  it("takes a describe only by its whole title, not one that holds the folder or starts with it", () => {
    const report = reportOf({ [`${SAYS}-again`]: "passed", [`the toy's ${SAYS}`]: "passed" })
    expect(windowFaults(report, [SAYS])).toEqual([
      `${SAYS}: no test in the window's run has it for a title`,
    ])
  })
})

describe("the toy block gate's runbooks test step", () => {
  const clean: Verdict = {
    missing: [],
    unexpected: [],
    failures: [],
    unwrittenSkips: [],
    noTestFile: [],
    passed: 1,
  }

  it("passes a run that exited 0 with a clean verdict and a test case that passed", () => {
    expect(cliPassed(true, clean)).toBe(true)
  })

  it("fails a run that exited non-zero, a verdict the gate fails, such as an unwritten skip, or no test case", () => {
    const skip = {
      runbook: "/w/a/runbook.mdx",
      skip: { kind: "neverRuns", test: "every block", block: "pr" },
    } as const
    expect([
      cliPassed(false, clean),
      cliPassed(true, { ...clean, unwrittenSkips: [skip] }),
      cliPassed(true, { ...clean, passed: 0 }),
    ]).toEqual([false, false, false])
  })
})
