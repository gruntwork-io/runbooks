import { afterEach, describe, expect, it } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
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
  putToysIn,
  type RegistryLine,
  REGISTRY_FILES,
  registryLines,
  registryLinesOf,
  takeOutToy,
  toyAt,
  type ToyBlock,
  toyIn,
  toyOf,
  TOYS_FOLDER,
  toysIn,
  uncovered,
  UNIT_TESTS,
  windowFaults,
  withLine,
  withoutLine,
} from "./toyBlock.ts"

const ROOT = path.resolve(import.meta.dir, "../..")

const git = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })

const TOYS = toysIn(TOYS_FOLDER)

/** The task toy, Toy, which the cases that add and take out a toy put in a copy of the registry. */
const TASK_TOY = toyAt(path.join(TOYS_FOLDER, "toy.patch"))
const { patch: PATCH, folder: FOLDER, lines: LINES } = TASK_TOY

describe("each toy block", () => {
  const each = TOYS.map((toy) => [path.basename(toy.patch), toy] as const)

  it.each(each)(
    "%s, named for its folder, adds that folder to this tree, its line to blocks/index.ts, with a view its line to blocks/views.ts, and with an in-process provider its line to blocks/inProcess.ts, each line one the tree lacks",
    (name, toy) => {
      // `just gate-toy-block-put <name>` puts a toy in to change it, and
      // `just gate-toy-block-patch <name>` remakes its patch.
      expect(name).toBe(`${path.basename(toy.folder)}.patch`)
      const check = git("apply", "--check", `--include=${toy.folder}*`, toy.patch)
      expect({ exit: check.exitCode, stderr: check.stderr.toString() }).toEqual({
        exit: 0,
        stderr: "",
      })
      const text = readFileSync(toy.patch, "utf8")
      const adds = (file: string) => text.includes(`\n+++ b/${toy.folder}${file}\n`)
      expect(toy.lines.map(({ file }) => file).sort()).toEqual(
        [
          "blocks/index.ts",
          ...(adds("View.tsx") ? ["blocks/views.ts"] : []),
          ...(adds("inProcess.ts") ? ["blocks/inProcess.ts"] : []),
        ].sort(),
      )
      const present = toy.lines.filter(({ file, line }) =>
        readFileSync(path.join(ROOT, file), "utf8").split("\n").includes(line),
      )
      expect(present).toEqual([])
    },
  )

  it.each(each)("%s adds a fixture with its test file", (_name, toy) => {
    const numstat = git("apply", "--numstat", toy.patch).stdout.toString()
    expect(fixturesIn(numstat, toy.folder).length).toBeGreaterThan(0)
  })

  it("counts each one's lines from its whole patch, which needs no tree to apply to", () => {
    const counted = Bun.spawnSync([process.execPath, "baseline/gate/toyBlock.ts", "count"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(counted.exitCode).toBe(0)
    const lines = counted.stdout.toString().split("\n")
    for (const toy of TOYS)
      expect(lines).toContain(
        `The toy block in ${toy.folder} adds ${toy.lines.length} ${toy.lines.length === 1 ? "line" : "lines"} outside it; a block may add at most 2.`,
      )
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

  it("is Toy, a task that names no block, for toy.patch", () => {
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

  /**
   * Another block's line for each registry file, and the line it goes
   * before in order: Shout's, whose tag sorts just before ShowWhen, and its
   * in-process provider `echo`, which sorts before `git`.
   */
  const SHOUT: Readonly<Record<string, { readonly line: string; readonly before: RegExp }>> = {
    "blocks/index.ts": {
      line: 'export { shout as Shout } from "./shout/block.ts"',
      before: /^(export \{ \w+ as ShowWhen \})/mu,
    },
    "blocks/views.ts": {
      line: 'export { ShoutView as Shout } from "./shout/View.tsx"',
      before: /^(export \{ \w+ as ShowWhen \})/mu,
    },
    "blocks/inProcess.ts": {
      line: 'export { SHOUT_IN_PROCESS as echo } from "./shout/inProcess.ts"',
      before: /^(export \{ \w+ as git \})/mu,
    },
  }
  const shout = (file: string) => {
    const found = SHOUT[file]
    if (found === undefined) throw new Error(`No other block's line for ${file}`)
    return found
  }

  const trees: Record<string, (file: string, text: string) => string> = {
    "as it is": (_file, text) => text,
    "with a block's line after the last": (file, text) => `${text}${shout(file).line}\n`,
    "with a block's line in order, before ShowWhen's or git's": (file, text) => {
      const { line, before } = shout(file)
      const inserted = text.replace(before, `${line}\n$1`)
      if (inserted === text) throw new Error(`${file} has no line ${before} to insert before`)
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
      expect(toyIn(root, TASK_TOY)).toBe(false)
      expect(addToy(root, TASK_TOY)).toBeUndefined()
      expect(existsSync(path.join(root, "blocks/toy/block.ts"))).toBe(true)
      for (const each of LINES) {
        expect(countOf(root, each)).toBe(1)
        expect(readFileSync(path.join(root, each.file), "utf8").trimEnd().endsWith(each.line)).toBe(
          true,
        )
      }
      expect(takeOutToy(root, TASK_TOY)).toBeUndefined()
      expect(bytesOf(root)).toEqual(before)
      expect(existsSync(path.join(root, "blocks/toy"))).toBe(false)
    },
  )

  it("heals what a killed run left, its folder, its lines or both, then adds the toy once", () => {
    const left: Record<string, (root: string) => void> = {
      "folder and lines": (root) => addToy(root, TASK_TOY),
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
      expect({ name, in: toyIn(root, TASK_TOY) }).toEqual({ name, in: true })
      expect({ name, refused: putToyIn(root, TASK_TOY) }).toEqual({ name, refused: undefined })
      expect({ name, counts: LINES.map((each) => countOf(root, each)) }).toEqual({
        name,
        counts: [1, 1],
      })
      expect({ name, out: takeOutToy(root, TASK_TOY), same: bytesOf(root) }).toEqual({
        name,
        out: undefined,
        same: before,
      })
    }
  })

  it("adds every toy, each of their lines once, and takes them all out byte for byte", () => {
    const root = copyWith((_file, text) => text)
    const before = bytesOf(root)
    expect(putToysIn(root, TOYS)).toBeUndefined()
    for (const toy of TOYS) {
      expect(existsSync(path.join(root, toy.folder, "block.ts"))).toBe(true)
      expect(toy.lines.map((line) => countOf(root, line))).toEqual(toy.lines.map(() => 1))
    }
    expect(TOYS.flatMap((toy) => takeOutToy(root, toy) ?? [])).toEqual([])
    expect(bytesOf(root)).toEqual(before)
    expect(TOYS.filter((toy) => existsSync(path.join(root, toy.folder)))).toEqual([])
  })

  it("takes out the toys it put in when the next can't go in, and says why", () => {
    const root = copyWith((_file, text) => text)
    const last = TOYS.at(-1)
    if (last === undefined || TOYS.length < 2) throw new Error("The gate has fewer than two toys")
    mkdirSync(path.join(root, last.folder))
    writeFileSync(path.join(root, last.folder, "block.ts"), "export const mine = 1\n")
    const before = bytesOf(root)
    expect(putToysIn(root, TOYS)).toContain(`${last.folder} is the gate's own`)
    expect(bytesOf(root)).toEqual(before)
    expect(TOYS.filter((toy) => toy !== last && existsSync(path.join(root, toy.folder)))).toEqual(
      [],
    )
  })

  it("refuses a tree with a blocks/toy/ of its own, and changes nothing", () => {
    const root = copyWith((_file, text) => text)
    mkdirSync(path.join(root, "blocks/toy"))
    writeFileSync(path.join(root, "blocks/toy/block.ts"), "export const mine = 1\n")
    const before = bytesOf(root)
    expect(putToyIn(root, TASK_TOY)).toContain("blocks/toy/ is the gate's own")
    expect(bytesOf(root)).toEqual(before)
    expect(readFileSync(path.join(root, "blocks/toy/block.ts"), "utf8")).toBe(
      "export const mine = 1\n",
    )
  })

  /** The toy whose patch is `name`.patch. */
  const toyNamed = (name: string) => {
    const found = TOYS.find((toy) => path.basename(toy.patch) === `${name}.patch`)
    if (found === undefined) throw new Error(`The gate has no ${name}.patch`)
    return found
  }

  /** What `putToysIn` gave: its answer, or what it threw. */
  const outcomeOf = (root: string, toys: Parameters<typeof putToysIn>[1]) => {
    try {
      return { refused: putToysIn(root, toys) }
    } catch (error) {
      return { threw: String(error) }
    }
  }

  // ToyDisplay's folder goes in, then its line in blocks/index.ts, then
  // writing its line in blocks/views.ts throws EACCES.
  it("takes out a toy it had put in part of when putting it in throws, and says why", () => {
    const root = copyWith((_file, text) => text)
    const before = bytesOf(root)
    const views = path.join(root, "blocks/views.ts")
    chmodSync(views, 0o444)
    const outcome = outcomeOf(root, [toyNamed("toy-display")])
    chmodSync(views, 0o644)
    expect(outcome).toEqual({ refused: expect.stringContaining("blocks/views.ts") })
    expect(bytesOf(root)).toEqual(before)
    expect(existsSync(path.join(root, "blocks/toy-display"))).toBe(false)
  })

  // ToyFollow goes in; ToyDisplay's check for its line in blocks/views.ts
  // throws EACCES, and so does taking it out, which reads that file too.
  it("names each toy it could not take out after one could not go in, and takes out the rest", () => {
    const root = copyWith((_file, text) => text)
    const before = bytesOf(root)
    const views = path.join(root, "blocks/views.ts")
    chmodSync(views, 0o000)
    const outcome = outcomeOf(root, [toyNamed("toy-follow"), toyNamed("toy-display")])
    chmodSync(views, 0o644)
    expect(outcome).toEqual({
      refused: expect.stringContaining("Could not take out blocks/toy-display/"),
    })
    expect(outcome).not.toEqual({
      refused: expect.stringContaining("Could not take out blocks/toy-follow/"),
    })
    expect(bytesOf(root)).toEqual(before)
    expect(existsSync(path.join(root, "blocks/toy-follow"))).toBe(false)
  })

  it("says a toy whose file changed since it went in is still in the tree, as its patch no longer takes it out", () => {
    const root = copyWith((_file, text) => text)
    expect(addToy(root, TASK_TOY)).toBeUndefined()
    const block = path.join(root, FOLDER, "block.ts")
    writeFileSync(block, `${readFileSync(block, "utf8")}// changed\n`)
    expect(takeOutToy(root, TASK_TOY)).toEqual(
      expect.stringContaining(`${FOLDER} is still in the tree`),
    )
    expect(existsSync(block)).toBe(true)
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
