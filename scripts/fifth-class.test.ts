/**
 * Classes are a closed set: each place that picks what a block does by its
 * class names every class, so adding a fifth fails the typecheck there
 * until it says what the fifth does. This adds one to a copy of the
 * packages that read classes (blocks/core's `BlockClass`, and a block of
 * that class with only the members every block has in `AnyBlock`), and
 * typechecks the copy as `bun check` does the repository.
 *
 * It names the choices that once fell to an implicit else, so a new class
 * would have taken one side unseen, and the others in the files its edits
 * touch, where an error outside a named choice is a wrong edit. A compare
 * that only narrows a block to reach a member of its class needs no case
 * for a fifth: a block of it has no such member, and the typecheck says so
 * where one is read.
 */
import { describe, expect, it } from "bun:test"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "..")

/** The projects that read a block's class, and those they import. */
const PROJECTS = [
  "blocks/core",
  "blocks",
  "packages/ui",
  "packages/core",
  "packages/platform-node",
  "packages/cli",
  "packages/app-renderer",
]

/** Each client, by the folder its code is in: the parser, the engine, the test CLI and the window. */
const CLIENTS = [
  "packages/core/src/document/",
  "packages/core/src/engine/",
  "packages/cli/src/",
  "packages/app-renderer/src/",
]

/**
 * Each choice by class that once had an implicit else, by its file and its
 * declaration, and each other in a file the edits touch, whose missing case
 * would read as a wrong edit.
 */
const CHOICES = [
  // Which shared props a block takes, and whether it needs an id.
  ["packages/core/src/document/parse.ts", "classTakes"],
  // What a test step may ask of a block: its fields' inputs, an answer to its question.
  ["packages/cli/src/testFile.ts", "asksOf"],
  // Which props a block only shows, and which of its props hold markdown.
  ["blocks/core/registry.ts", "shownPropsOf"],
  ["blocks/core/registry.ts", "markdownPropsOf"],
  // What a block gives the blocks that name it: what it lists, and what its members add.
  ["blocks/core/registry.ts", "providesOf"],
] as const

/** The edits that add the class `fifth` to the block contract, each to the file it is in. */
const FIFTH_CLASS_CONTRACT: ReadonlyArray<readonly [string, string, string]> = [
  [
    "blocks/core/contract.ts",
    'Schema.Literals(["display", "form", "task", "credential"])',
    'Schema.Literals(["display", "form", "task", "credential", "fifth"])',
  ],
  [
    "blocks/core/contract.ts",
    "\ninterface BlockBase<P> {",
    '\nexport interface FifthBlock<P> extends BlockBase<P> {\n  readonly class: "fifth"\n}\n\ninterface BlockBase<P> {',
  ],
  ["blocks/core/registry.ts", "  DisplayBlock,\n", "  DisplayBlock,\n  FifthBlock,\n"],
  [
    "blocks/core/registry.ts",
    "  | CredentialBlock<any>\n",
    "  | CredentialBlock<any>\n  | FifthBlock<any>\n",
  ],
]

/**
 * The edits that give the class `fifth` its summary, view and place in the
 * document in the protocol, which fails the typecheck without them
 * (`everyClass`): a client can only meet the class through them.
 */
const FIFTH_CLASS_SHOWN: ReadonlyArray<readonly [string, string, string]> = [
  [
    "packages/core/src/engine/protocol.ts",
    "Schema.Union([DisplaySummary, FormSummary, TaskSummary, CredentialSummary]),",
    'Schema.Union([DisplaySummary, FormSummary, TaskSummary, CredentialSummary, Schema.Struct({ ...summaryHead("fifth"), ...summaryTail })]),',
  ],
  [
    "packages/core/src/engine/protocol.ts",
    '      ...Struct.pick(viewKeys, ["sequence", "instruction", "outputs", "credential", "filesOnDisk"]),\n    }),\n',
    '      ...Struct.pick(viewKeys, ["sequence", "instruction", "outputs", "credential", "filesOnDisk"]),\n    }),\n    Schema.Struct({ ...summaryHead("fifth"), ...summaryTail }),\n',
  ],
  [
    "packages/core/src/engine/protocol.ts",
    "    /**\n     * The block's configuration has errors:",
    '    Schema.TaggedStruct("Configured", { ...placedBlock, class: Schema.Literal("fifth"), step: Schema.Literal(true), effects: Schema.Tuple([]) }),\n    /**\n     * The block\'s configuration has errors:',
  ],
  [
    "packages/core/src/engine/protocol.ts",
    'class: Schema.Literals(["form", "task", "credential"]),',
    'class: Schema.Literals(["form", "task", "credential", "fifth"]),',
  ],
]

/** The edits that add the class `fifth`: to the block contract, and to what the protocol shows of a block. */
const FIFTH_CLASS = [...FIFTH_CLASS_CONTRACT, ...FIFTH_CLASS_SHOWN]

/**
 * The one error code the edits in `FIFTH_CLASS`, made right, leave in the
 * files they edit outside a choice (`CHOICES`): registry.ts's
 * `cosmeticPropsOf`, which takes every class but display alike, reads
 * `cosmetic`, which the new class's block lacks (TS2339). Any other error
 * there is a wrong edit: a syntax error, an unexported or misspelt name, a
 * wrong type argument. Errors cascade, so a wrong edit fails each choice
 * too, and only this check catches it.
 */
const CHOICE_ERROR = "TS2339"

/**
 * The error a listed choice in a file the edits touch gives a fifth class:
 * its switch names every class, so it has no return for the new one
 * (TS2366). Any other error inside a choice is a wrong edit there.
 */
const MISSING_CASE_ERROR = "TS2366"

/**
 * Edits that, added to `FIFTH_CLASS`, break a listed choice in a file it
 * edits: each must fail as a wrong edit, not pass as the choice's own
 * error. Each is a name for the test, its file, the text, and what replaces it.
 */
const BROKEN_IN_A_CHOICE: ReadonlyArray<readonly [string, string, string, string]> = [
  [
    "an unknown name",
    "blocks/core/registry.ts",
    "      return block.shown?.markdown ?? []\n",
    "      return block.shown?.markdown ?? unknownName\n",
  ],
  [
    "a return of the wrong type",
    "blocks/core/registry.ts",
    "      return block.shown?.props ?? []\n",
    "      return 5\n",
  ],
  [
    "a cast to the wrong type",
    "blocks/core/registry.ts",
    "      return block.shown?.markdown ?? []\n",
    "      return {} as number\n",
  ],
  [
    "a misspelt type in its signature",
    "blocks/core/registry.ts",
    "export function shownPropsOf(block: AnyBlock)",
    "export function shownPropsOf(block: AnyBlok)",
  ],
]

interface CheckError {
  readonly file: string
  readonly line: number
  readonly code: string
}

/**
 * Copies the projects' files in the repository at `root` into `into` as
 * `bun check` reads them, with the repository's packages linked in: tracked
 * files as they are now, and files not yet tracked that git doesn't ignore,
 * as the baseline gate's toy blocks are while it runs. A tracked file
 * deleted from the work tree is left out. `env` is git's, if not this
 * process's.
 */
function copyProjects(root: string, into: string, env?: Record<string, string>): void {
  const listed = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      ...PROJECTS,
      "tsconfig.base.json",
      "tsconfig.packages.json",
    ],
    { cwd: root, ...(env && { env }) },
  )
  const files = listed.stdout.toString().split("\0").filter(Boolean)
  for (const file of new Set(files)) {
    if (!existsSync(path.join(root, file))) continue
    mkdirSync(path.dirname(path.join(into, file)), { recursive: true })
    cpSync(path.join(root, file), path.join(into, file))
  }
  // Each package but `.tmp`, where a build keeps what it emits, so the copy's stays in the copy.
  mkdirSync(path.join(into, "node_modules"))
  for (const entry of readdirSync(path.join(root, "node_modules")))
    if (entry !== ".tmp")
      symlinkSync(path.join(root, "node_modules", entry), path.join(into, "node_modules", entry))
  writeFileSync(
    path.join(into, "tsconfig.json"),
    JSON.stringify({
      files: [],
      references: PROJECTS.map((project) => ({ path: `./${project}` })),
    }),
  )
}

/** Each error `bun check` finds in the copy at `dir`. */
function typeErrors(dir: string): ReadonlyArray<CheckError> {
  const run = Bun.spawnSync([process.execPath, "check", "--all", "--no-pretty"], { cwd: dir })
  return run.stdout
    .toString()
    .split("\n")
    .flatMap((output) => {
      const found = /^(.+)\((\d+),\d+\): error (TS\d+):/.exec(output)
      if (found === null) return []
      const [, file = "", line = "0", code = ""] = found
      return [{ file: path.relative(dir, path.resolve(dir, file)), line: Number(line), code }]
    })
}

/**
 * The lines of the top-level declaration `name` in `text`, from its first
 * to the line that ends it: the next that starts at the margin.
 */
function linesOf(text: string, name: string): { readonly from: number; readonly to: number } {
  const lines = text.split("\n")
  const declares = new RegExp(`^(?:export )?(?:function\\*? |const )${name}\\b`)
  const from = lines.findIndex((line) => declares.test(line))
  if (from === -1) return { from: 0, to: -1 }
  const after = lines.findIndex((line, index) => index > from && /^\S/.test(line))
  return { from: from + 1, to: after === -1 ? lines.length : after + 1 }
}

describe("copyProjects", () => {
  it("copies the files git tracks or doesn't ignore, and not one it ignores or the work tree no longer has", () => {
    const root = mkdtempSync(path.join(tmpdir(), "fifth-class-repo-"))
    const into = mkdtempSync(path.join(tmpdir(), "fifth-class-"))
    try {
      const config = path.join(root, ".gitconfig")
      writeFileSync(config, "")
      const env = {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_NOSYSTEM: "1",
      }
      const files = {
        tracked: "blocks/core/tracked.ts",
        untracked: "blocks/core/untracked.ts",
        ignored: "blocks/core/ignored.ts",
        deleted: "blocks/core/deleted.ts",
      }
      for (const file of Object.values(files)) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
        writeFileSync(path.join(root, file), "export {}\n")
      }
      writeFileSync(path.join(root, ".gitignore"), `${files.ignored}\n`)
      mkdirSync(path.join(root, "node_modules"))
      for (const args of [
        ["init", "-q"],
        ["add", "--", files.tracked, files.deleted],
      ])
        expect(Bun.spawnSync(["git", ...args], { cwd: root, env }).exitCode).toBe(0)
      rmSync(path.join(root, files.deleted))

      copyProjects(root, into, env)
      expect({
        tracked: existsSync(path.join(into, files.tracked)),
        untracked: existsSync(path.join(into, files.untracked)),
        ignored: existsSync(path.join(into, files.ignored)),
        deleted: existsSync(path.join(into, files.deleted)),
      }).toEqual({ tracked: true, untracked: true, ignored: false, deleted: false })
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(into, { recursive: true, force: true })
    }
  })
})

/** What adding a fifth class to a copy of the packages, by `edits`, leaves: each list is empty when nothing failed. */
interface FifthClassOutcome {
  /** The errors in the copy before the edits. */
  readonly before: ReadonlyArray<CheckError>
  /** Each edit whose text isn't in its file exactly once. */
  readonly unapplied: ReadonlyArray<string>
  /** Each choice whose declaration the copy doesn't have. */
  readonly unfound: ReadonlyArray<string>
  /** The errors in the files the edits touch that a fifth class, added right, doesn't give. */
  readonly wrongEdits: ReadonlyArray<CheckError>
  /** Each client with no error. */
  readonly quiet: ReadonlyArray<string>
  /** Each choice with no error. */
  readonly unseen: ReadonlyArray<string>
  /** Every error after the edits. */
  readonly errors: ReadonlyArray<CheckError>
}

function addFifthClass(edits: ReadonlyArray<readonly [string, string, string]>): FifthClassOutcome {
  const dir = mkdtempSync(path.join(tmpdir(), "fifth-class-"))
  try {
    copyProjects(ROOT, dir)
    const before = typeErrors(dir)
    const unapplied = edits.flatMap(([file, from, to]) => {
      const text = readFileSync(path.join(dir, file), "utf8")
      if (text.split(from).length !== 2) return [`${file} holds ${JSON.stringify(from)} once`]
      writeFileSync(path.join(dir, file), text.replace(from, to))
      return []
    })
    const errors = typeErrors(dir)
    const choices = CHOICES.map(([file, name]) => ({
      file,
      name,
      ...linesOf(readFileSync(path.join(dir, file), "utf8"), name),
    }))
    const inChoice = (error: CheckError) =>
      choices.some(
        ({ file, from, to }) => error.file === file && error.line >= from && error.line <= to,
      )
    const edited = new Set(edits.map(([file]) => file))
    return {
      before,
      unapplied,
      unfound: choices.filter(({ to }) => to === -1).map(({ file, name }) => `${file}: ${name}`),
      wrongEdits: errors.filter(
        (error) =>
          edited.has(error.file) &&
          error.code !== CHOICE_ERROR &&
          !(error.code === MISSING_CASE_ERROR && inChoice(error)),
      ),
      quiet: CLIENTS.filter((client) => !errors.some(({ file }) => file.startsWith(client))),
      unseen: choices.flatMap(({ file, name, from, to }) =>
        errors.some((error) => error.file === file && error.line >= from && error.line <= to)
          ? []
          : [`${file}: ${name}`],
      ),
      errors,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("a fifth class", () => {
  it("fails the typecheck in each client, at each choice that names every class", () => {
    const { before, unapplied, unfound, wrongEdits, quiet, unseen } = addFifthClass(FIFTH_CLASS)
    // The copy as it is typechecks, so each error after the edits is the fifth class's.
    expect(before, "the copy fails the typecheck before a fifth class is added").toEqual([])
    expect(unapplied).toEqual([])
    expect(
      unfound,
      unfound
        .map((at) => `${at} is not declared there: CHOICES names each choice by its file and name`)
        .join("\n"),
    ).toEqual([])
    expect(wrongEdits, "the edits that add a fifth class do not typecheck as written").toEqual([])
    expect(
      quiet,
      quiet
        .map(
          (client) =>
            `a fifth block class does not fail the typecheck anywhere in ${client}: switch on the block's class with every case listed where it picks what a block does`,
        )
        .join("\n"),
    ).toEqual([])
    expect(
      unseen,
      unseen
        .map(
          (at) =>
            `a fifth block class does not fail the typecheck at ${at}: switch on the block's class with every case listed`,
        )
        .join("\n"),
    ).toEqual([])
  }, 120_000)

  it("fails the typecheck at the protocol's summary, view and place in the document of a block, until the class has its own", () => {
    const { before, unapplied, errors } = addFifthClass(FIFTH_CLASS_CONTRACT)
    expect(before).toEqual([])
    expect(unapplied).toEqual([])
    const protocol = readFileSync(path.join(ROOT, "packages/core/src/engine/protocol.ts"), "utf8")
    const declared = ["BlockSummary", "BlockView", "DocumentBlock"].map((name) => ({
      name,
      ...linesOf(protocol, name),
    }))
    expect(
      declared.flatMap(({ name, from, to }) =>
        errors.some(
          (error) =>
            error.file === "packages/core/src/engine/protocol.ts" &&
            error.line >= from &&
            error.line <= to,
        )
          ? []
          : [name],
      ),
      "a block class with no summary, view or place in the document must fail the typecheck there",
    ).toEqual([])
  }, 120_000)

  it.each(BROKEN_IN_A_CHOICE)(
    "reads %s in a choice as a wrong edit, not as the choice's missing case",
    (_, file, from, to) => {
      const { unapplied, wrongEdits } = addFifthClass([...FIFTH_CLASS, [file, from, to]])
      expect(unapplied).toEqual([])
      expect(wrongEdits).not.toEqual([])
    },
    120_000,
  )
})
