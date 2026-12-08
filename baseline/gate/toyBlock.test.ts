import { afterEach, describe, expect, it } from "bun:test"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Schema, Stream } from "effect"
import * as blocks from "@runbooks/blocks"
import { BlockId, defineTask, type OutputDecls } from "@runbooks/blocks-core/contract"
import type { Registry } from "@runbooks/blocks-core/registry"
import { appVersion } from "@runbooks/cli/appVersion"
import { parseTestFile } from "@runbooks/cli/testFile"
import { parseRunbook } from "@runbooks/core/document/parse"
import type { Verdict } from "./fixtures.ts"
import {
  addToy,
  cliPassed,
  fixturesIn,
  folderOf,
  linesOutside,
  passedIn,
  putToyIn,
  putToysIn,
  type RegistryLine,
  REGISTRY_FILES,
  registryLines,
  registryLinesOf,
  registrySections,
  takeOutToy,
  type Toy,
  toyAt,
  toyBlockIn,
  type ToyFixture,
  type ToyBlock,
  toyIn,
  TOYS_FOLDER,
  toysIn,
  uncovered,
  UNIT_TEST_ARGS,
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

  it.each(each)(
    "%s holds of the registry's files only the lines it adds: no blob, no line number of theirs, no context, so a block added later leaves it as it is",
    (_name, toy) => {
      const outside = readFileSync(toy.patch, "utf8")
        .split(/^(?=diff --git )/mu)
        .filter((section) => !section.startsWith(`diff --git a/${toy.folder}`))
        .join("")
      const foreign = outside
        .split("\n")
        .filter((line) => line !== "")
        .filter((line) => !/^(?:diff --git |--- a\/|\+\+\+ b\/|@@ -0,0 \+1,\d+ @@$|\+)/u.test(line))
      expect(foreign).toEqual([])
      expect(registryLinesOf(outside, toy.folder)).toEqual(toy.lines)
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

describe("what the toys leave unproven", () => {
  const toy = (overrides: Partial<ToyBlock>): ToyBlock => ({
    folder: "blocks/toy/",
    tag: "Toy",
    class: "task",
    namesABlock: false,
    givesOutputs: true,
    blocked: false,
    ...overrides,
  })
  const ofEachClass = [
    toy({ class: "display", givesOutputs: false }),
    toy({ class: "form" }),
    toy({ class: "credential" }),
    toy({ namesABlock: true, blocked: true }),
  ]
  const missing =
    "a task that names another block and gives outputs, which a step of its fixture expects blocked"

  it("is nothing when there is a toy of each class, and a task that names a block, gives outputs and is expected blocked", () => {
    expect(uncovered(ofEachClass)).toEqual([])
  })

  it("names each class with no toy: no class may go without one", () => {
    const tasks = ofEachClass.filter(({ class: of }) => of === "task")
    expect(uncovered(tasks)).toEqual(["display", "form", "credential"])
  })

  it("asks for a task that names a block, gives outputs and is expected blocked, not one that lacks any of the three, nor a block of another class that has them", () => {
    const others = ofEachClass.filter(({ class: of }) => of !== "task")
    for (const lacking of [
      { namesABlock: false },
      { givesOutputs: false },
      { blocked: false },
    ] satisfies ReadonlyArray<Partial<ToyBlock>>)
      expect(uncovered([...others, toy({ namesABlock: true, blocked: true, ...lacking })])).toEqual(
        [missing],
      )
    expect(
      uncovered([...others, toy({}), toy({ class: "form", namesABlock: true, blocked: true })]),
    ).toEqual([missing])
  })
})

describe("a toy's block, read from the registry with the toys in", () => {
  /**
   * A stand-in for a toy: a task that waits for the block its `after`
   * names, and gives the output `said` when `loud` is set.
   */
  const shout = defineTask({
    name: "Shout",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ after: BlockId, loud: Schema.optionalKey(Schema.Boolean) }),
    children: { kind: "none" },
    references: { after: "run" },
    runbookFiles: () => [],
    provides: ["run"],
    effects: [],
    outputs: (p): OutputDecls<string> => (p.loud === true ? { said: { sensitive: false } } : {}),
    run: () => Stream.empty,
    instruction: () => [],
  })
  const registry: Registry = { ...blocks, Shout: shout }
  const SHOUT: Toy = {
    patch: "baseline/gate/toys/shout.patch",
    folder: "blocks/shout/",
    lines: [{ file: "blocks/index.ts", line: 'export { shout as Shout } from "./shout/block.ts"' }],
  }

  /** The fixture of `runbook` and `tests`, the test file's text, parsed with `with`. */
  function fixtureOf(
    runbook: string,
    tests: string,
    withRegistry: Registry = registry,
  ): ToyFixture {
    const parsed = parseRunbook(runbook, withRegistry, {
      file: "runbook.mdx",
      appVersion: appVersion(),
    })
    if (parsed._tag !== "Parsed")
      throw new Error(`The fixture does not parse: ${parsed.errors[0].message}`)
    const testFile = Effect.runSync(parseTestFile("runbook_test.yml", tests))
    return { document: parsed.document, testFile }
  }
  const RUNBOOK = [
    '<Command id="first" command="echo first" />',
    "",
    '<Shout id="second" after="first" loud />',
    "",
  ].join("\n")
  const stepsOf = (steps: ReadonlyArray<string>) =>
    ["tests:", "  - name: waits", "    steps:", ...steps.map((step) => `      - ${step}`), ""].join(
      "\n",
    )
  const WAITS = stepsOf([
    "block: second\n        expect: blocked",
    "block: first\n        expect: success",
    "block: second\n        expect: success",
  ])

  it("is the block its line in blocks/index.ts names, as the registry has it, with what its fixtures show: it names a block, gives outputs, and a step expects it blocked", () => {
    expect(toyBlockIn(registry, SHOUT, [fixtureOf(RUNBOOK, WAITS)])).toEqual({
      folder: "blocks/shout/",
      tag: "Shout",
      class: "task",
      namesABlock: true,
      givesOutputs: true,
      blocked: true,
    })
  })

  it("takes its class and what it names from the registry's block, not from its patch", () => {
    // Inputs, a form that names no block, under Shout's name.
    const asForm: Registry = { ...blocks, Shout: blocks.Inputs }
    expect(toyBlockIn(asForm, SHOUT, [fixtureOf(RUNBOOK, WAITS)])).toMatchObject({
      class: "form",
      namesABlock: false,
    })
  })

  it("gives no outputs when no block of it in its fixtures does, and is not blocked when no step expects one of them blocked", () => {
    const quiet = RUNBOOK.replace(" loud ", " ")
    const ran = stepsOf([
      "block: first\n        expect: success",
      "block: second\n        expect: success",
    ])
    const firstBlocked = stepsOf(["block: first\n        expect: blocked"])
    expect(toyBlockIn(registry, SHOUT, [fixtureOf(quiet, ran)])).toMatchObject({
      givesOutputs: false,
      blocked: false,
    })
    expect(toyBlockIn(registry, SHOUT, [fixtureOf(RUNBOOK, firstBlocked)])).toMatchObject({
      blocked: false,
    })
    expect(
      toyBlockIn(registry, SHOUT, [fixtureOf(quiet, ran), fixtureOf(RUNBOOK, WAITS)]),
    ).toMatchObject({ givesOutputs: true, blocked: true })
  })

  it("says why, naming its folder, when its patch adds no line of its block to blocks/index.ts, or the registry has no block of that tag", () => {
    const views = SHOUT.lines.map((line) => ({ ...line, file: "blocks/views.ts" }))
    expect(toyBlockIn(registry, { ...SHOUT, lines: views }, [])).toBe(
      "blocks/shout/: its patch adds 0 lines to blocks/index.ts that export its folder's block.ts; a toy adds 1",
    )
    expect(toyBlockIn(blocks, SHOUT, [])).toBe(
      "blocks/shout/: the registry has no block Shout. Are the toys in the tree? `bun baseline/gate/toyBlock.ts run` puts them in first.",
    )
  })
})

describe("a toy's registry sections", () => {
  const VIEW: RegistryLine = {
    file: "blocks/views.ts",
    line: 'export { XView as X } from "./x/View.tsx"',
  }
  const BLOCK: RegistryLine = {
    file: "blocks/index.ts",
    line: 'export { x as X } from "./x/block.ts"',
  }
  const OTHER: RegistryLine = {
    file: "blocks/index.ts",
    line: 'export { y as Y } from "./x/block.ts"',
  }
  const SECTION_LINES: ReadonlyArray<RegistryLine> = [VIEW, BLOCK, OTHER]

  it("reads back as the lines it was made of, in path order, and holds no index line, place or context of a file", () => {
    const text = registrySections(SECTION_LINES)
    expect(registryLinesOf(text, "blocks/x/")).toEqual([BLOCK, OTHER, VIEW])
    expect(text.split("\n").filter((line) => /^(?:index |[ -])/u.test(line))).toEqual([
      "--- a/blocks/index.ts",
      "--- a/blocks/views.ts",
    ])
  })

  it("counts, by git apply --numstat, as the lines each file adds, with no tree to apply to", () => {
    const work = mkdtempSync(path.join(tmpdir(), "toy-sections-"))
    try {
      writeFileSync(path.join(work, "p.patch"), registrySections(SECTION_LINES))
      const numstat = Bun.spawnSync(["git", "apply", "--numstat", "p.patch"], {
        cwd: work,
        stdout: "pipe",
      })
      expect(linesOutside(numstat.stdout.toString(), "blocks/x/")).toEqual([
        { file: "blocks/index.ts", added: 2 },
        { file: "blocks/views.ts", added: 1 },
      ])
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })

  it("is empty for no lines", () => {
    expect(registrySections([])).toBe("")
  })
})

describe("a toy's patch, read", () => {
  /** A patch that adds each of `files`, one line each. */
  const patchOf = (files: ReadonlyArray<string>): string =>
    files
      .flatMap((file) => [
        `diff --git a/${file} b/${file}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${file}`,
        "@@ -0,0 +1 @@",
        "+export {}",
      ])
      .join("\n")

  it("is the folder of the one blocks/<name>/block.ts it adds", () => {
    expect(folderOf(readFileSync(PATCH, "utf8"))).toBe("blocks/toy/")
    expect(folderOf(patchOf(["blocks/shout/docs.mdx", "blocks/shout/block.ts"]))).toBe(
      "blocks/shout/",
    )
  })

  it("refuses a patch that adds no block.ts, or more than one", () => {
    expect(() => folderOf(patchOf(["blocks/shout/docs.mdx"]))).toThrow("this one adds 0")
    expect(() => folderOf(patchOf(["blocks/a/block.ts", "blocks/b/block.ts"]))).toThrow(
      "this one adds 2",
    )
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

  it("runs the unit tests each in a global of its own, as just test-unit does, since more than one installs a page", () => {
    const pages = ["blocks/views.test.ts", "scripts/author-text/guard.test.ts"]
    expect(
      pages.filter((file) => !readFileSync(path.join(ROOT, file), "utf8").includes("installDom()")),
    ).toEqual([])
    expect(UNIT_TEST_ARGS).toContain("--isolate")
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

  it("lets a block add two lines outside its folder, its line in blocks/index.ts and one more, and no more", () => {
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

  /** A folder with the registry's files (`REGISTRY_FILES`) as this tree has them, each changed by `edit`. */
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

  /** Whether the toy's whole folder is in the tree under `root`, as its patch adds it. */
  const wholeIn = (root: string) =>
    Bun.spawnSync(["git", "apply", "--reverse", "--check", `--include=${FOLDER}*`, PATCH], {
      cwd: root,
    }).exitCode === 0

  /** Takes `files` of the toy's folder out of the tree under `root`, as a take-out stopped part way leaves it. */
  const removeFrom = (root: string, files: ReadonlyArray<string>) => {
    for (const file of files) rmSync(path.join(root, FOLDER, file))
  }

  it("heals what a killed run left, its folder or part of it, its lines, or both, then adds the toy once", () => {
    const left: Record<string, (root: string) => void> = {
      "folder and lines": (root) => addToy(root, TASK_TOY),
      "folder only": (root) => {
        Bun.spawnSync(["git", "apply", `--include=${FOLDER}*`, PATCH], { cwd: root })
      },
      "part of its folder and its lines": (root) => {
        addToy(root, TASK_TOY)
        removeFrom(root, ["docs.mdx", "testdata/says/runbook_test.yml"])
      },
      "part of its folder only": (root) => {
        Bun.spawnSync(["git", "apply", `--include=${FOLDER}*`, PATCH], { cwd: root })
        removeFrom(root, ["block.ts", "View.tsx"])
      },
      "its folder's folders, with no file in them, and its lines": (root) => {
        addToy(root, TASK_TOY)
        removeFrom(root, [
          "block.ts",
          "View.tsx",
          "docs.mdx",
          "testdata/says/runbook.mdx",
          "testdata/says/runbook_test.yml",
        ])
        mkdirSync(path.join(root, FOLDER, "testdata/says"), { recursive: true })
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
      expect({ name, whole: wholeIn(root) }).toEqual({ name, whole: true })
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
    expect(putToysIn(root, TOYS)).toEqual({
      why: expect.stringContaining(`${last.folder} is the gate's own`),
      left: [],
    })
    expect(bytesOf(root)).toEqual(before)
    expect(TOYS.filter((toy) => toy !== last && existsSync(path.join(root, toy.folder)))).toEqual(
      [],
    )
  })

  it("takes out a later toy an earlier run left in, when one before it can't go in", () => {
    const root = copyWith((_file, text) => text)
    const [first] = TOYS
    const last = TOYS.at(-1)
    if (first === undefined || last === undefined || TOYS.length < 2)
      throw new Error("The gate has fewer than two toys")
    mkdirSync(path.join(root, first.folder))
    writeFileSync(path.join(root, first.folder, "block.ts"), "export const mine = 1\n")
    const before = bytesOf(root)
    expect(putToyIn(root, last)).toBeUndefined()
    expect(putToysIn(root, TOYS)).toEqual({
      why: expect.stringContaining(`${first.folder} is the gate's own`),
      left: [],
    })
    expect(existsSync(path.join(root, last.folder))).toBe(false)
    expect(bytesOf(root)).toEqual(before)
  })

  it("takes nothing out through a symlink where a toy's folder goes, and keeps what it points at", () => {
    const root = copyWith((_file, text) => text)
    const elsewhere = mkdtempSync(path.join(tmpdir(), "toy-elsewhere-"))
    roots.push(elsewhere)
    mkdirSync(path.join(elsewhere, "empty"))
    symlinkSync(elsewhere, path.join(root, "blocks/toy"))
    // Its line in the tree too, as a run killed while it took the toy out leaves it.
    const [line] = TASK_TOY.lines
    if (line === undefined) throw new Error("The toy has no registry line")
    appendFileSync(path.join(root, line.file), `${line.line}\n`)
    expect(takeOutToy(root, TASK_TOY)).toContain("blocks/toy/ is a symlink")
    expect(putToyIn(root, TASK_TOY)).toContain("blocks/toy/ is a symlink")
    expect(existsSync(path.join(elsewhere, "empty"))).toBe(true)
    expect(lstatSync(path.join(root, "blocks/toy")).isSymbolicLink()).toBe(true)
  })

  it("says a symlink where a toy's folder goes is one, though what it points at is gone", () => {
    const root = copyWith((_file, text) => text)
    symlinkSync(path.join(root, "nowhere"), path.join(root, "blocks/toy"))
    expect(takeOutToy(root, TASK_TOY)).toContain("blocks/toy/ is a symlink")
    expect(putToyIn(root, TASK_TOY)).toContain("blocks/toy/ is a symlink")
    expect(lstatSync(path.join(root, "blocks/toy")).isSymbolicLink()).toBe(true)
  })

  it("names a later toy it can't tell is in the tree, when one before it can't go in", () => {
    const root = copyWith((_file, text) => text)
    const [first] = TOYS
    const last = TOYS.at(-1)
    if (first === undefined || last === undefined || TOYS.length < 2)
      throw new Error("The gate has fewer than two toys")
    mkdirSync(path.join(root, first.folder))
    writeFileSync(path.join(root, first.folder, "block.ts"), "export const mine = 1\n")
    expect(putToyIn(root, last)).toBeUndefined()
    const unreadable = path.join(root, last.folder)
    chmodSync(unreadable, 0o000)
    try {
      expect(putToysIn(root, TOYS)?.why).toContain(
        `Could not tell whether ${last.folder} is in the tree`,
      )
    } finally {
      chmodSync(unreadable, 0o755)
    }
  })

  it("names a later toy an earlier run left in that it can't take out, when one before it can't go in", () => {
    const root = copyWith((_file, text) => text)
    const [first] = TOYS
    const last = TOYS.at(-1)
    if (first === undefined || last === undefined || TOYS.length < 2)
      throw new Error("The gate has fewer than two toys")
    mkdirSync(path.join(root, first.folder))
    writeFileSync(path.join(root, first.folder, "block.ts"), "export const mine = 1\n")
    expect(putToyIn(root, last)).toBeUndefined()
    const [line] = last.lines
    if (line === undefined) throw new Error("The toy has no registry line")
    const readOnly = path.join(root, line.file)
    chmodSync(readOnly, 0o444)
    try {
      expect(putToysIn(root, TOYS)?.why).toContain(`Could not take out ${last.folder}`)
    } finally {
      chmodSync(readOnly, 0o644)
    }
  })

  it("refuses a tree with a blocks/toy/ of its own, changes nothing, and names the command that removes it if a run left it", () => {
    const root = copyWith((_file, text) => text)
    mkdirSync(path.join(root, "blocks/toy"))
    writeFileSync(path.join(root, "blocks/toy/block.ts"), "export const mine = 1\n")
    const before = bytesOf(root)
    const refused = putToyIn(root, TASK_TOY)
    expect(refused).toContain("blocks/toy/ is the gate's own")
    expect(refused).toContain("`rm -rf blocks/toy`")
    expect(bytesOf(root)).toEqual(before)
    expect(readFileSync(path.join(root, "blocks/toy/block.ts"), "utf8")).toBe(
      "export const mine = 1\n",
    )
  })

  it("refuses part of the toy's folder with a file changed since it went in, and keeps it", () => {
    const root = copyWith((_file, text) => text)
    Bun.spawnSync(["git", "apply", `--include=${FOLDER}*`, PATCH], { cwd: root })
    removeFrom(root, ["docs.mdx"])
    const block = path.join(root, FOLDER, "block.ts")
    const changed = `${readFileSync(block, "utf8")}// changed\n`
    writeFileSync(block, changed)
    expect(toyIn(root, TASK_TOY)).toBe(false)
    expect(putToyIn(root, TASK_TOY)).toContain("`rm -rf blocks/toy`")
    expect(readFileSync(block, "utf8")).toBe(changed)
  })

  it("says a patch git can't read does not apply, quoting git, and changes nothing", () => {
    const root = copyWith((_file, text) => text)
    const before = bytesOf(root)
    const corrupt = path.join(root, "toy.patch")
    const text = readFileSync(PATCH, "utf8")
    // A new file's hunk that counts one line more than it holds.
    const miscounted = text.replace(
      /^@@ -0,0 \+1,(\d+) @@/mu,
      (_hunk, lines: string) => `@@ -0,0 +1,${Number(lines) + 1} @@`,
    )
    expect(miscounted).not.toBe(text)
    writeFileSync(corrupt, miscounted)
    const refused = putToyIn(root, { ...TASK_TOY, patch: corrupt })
    expect(refused).toStartWith("toy.patch does not apply")
    expect(refused).toContain("error: corrupt patch at ")
    expect(refused).not.toContain("is the gate's own")
    expect(bytesOf(root)).toEqual(before)
    expect(existsSync(path.join(root, FOLDER))).toBe(false)
    // With a file of the toy's folder in the tree too, the patch is still the cause.
    mkdirSync(path.join(root, FOLDER))
    writeFileSync(path.join(root, FOLDER, "block.ts"), "export const mine = 1\n")
    expect(putToyIn(root, { ...TASK_TOY, patch: corrupt })).toStartWith("toy.patch does not apply")
  })

  it("refuses the toy's folder with a file its patch does not add beside the toy's own, and keeps it", () => {
    const root = copyWith((_file, text) => text)
    Bun.spawnSync(["git", "apply", `--include=${FOLDER}*`, PATCH], { cwd: root })
    const notes = path.join(root, FOLDER, "notes.md")
    writeFileSync(notes, "mine\n")
    expect(toyIn(root, TASK_TOY)).toBe(false)
    expect(putToyIn(root, TASK_TOY)).toContain("`rm -rf blocks/toy`")
    expect(readFileSync(notes, "utf8")).toBe("mine\n")
    expect(wholeIn(root)).toBe(true)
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
    expect(outcome).toEqual({
      refused: { why: expect.stringContaining("blocks/views.ts"), left: [] },
    })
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
      refused: {
        why: expect.stringContaining("blocks/views.ts"),
        left: [
          {
            folder: "blocks/toy-display/",
            why: expect.stringContaining("Could not take out blocks/toy-display/"),
          },
        ],
      },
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
