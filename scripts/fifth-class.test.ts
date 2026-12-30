import { afterAll, beforeAll, describe, expect, it } from "bun:test"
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
import { CHECKED_TEST_SUPPORT } from "./checked-test-support.ts"
import { PACKAGES } from "./packages.ts"

const ROOT = path.resolve(import.meta.dir, "..")

const PROJECTS = Object.values(PACKAGES).map(({ dir }) => dir)

const CLIENTS = [
  `${PACKAGES.core.dir}/src/document/`,
  `${PACKAGES.core.dir}/src/engine/`,
  `${PACKAGES.core.dir}/src/stepCount.ts`,
  `${PACKAGES.cli.dir}/src/`,
  `${PACKAGES["app-renderer"].dir}/src/`,
  `${PACKAGES["platform-node"].dir}/src/mcp/`,
]

const TEST_SUPPORT = /\.test\.tsx?$|\/test-utils\//
const isTestSupport = (file: string): boolean =>
  TEST_SUPPORT.test(file) && !CHECKED_TEST_SUPPORT.has(file)

/** Each choice by class, by its file and declaration: a fifth class must fail the typecheck in each. */
const CHOICES = [
  ["packages/core/src/document/blockProps.ts", "classTakes"],
  ["packages/core/src/document/blockProps.ts", "onlyShows"],
  ["packages/core/src/document/parse.ts", "nodeOf"],
  ["packages/core/src/document/blockProps.ts", "showConditionOf"],
  ["packages/core/src/document/blockProps.ts", "wantsPageRepository"],
  ["packages/core/src/document/blockProps.ts", "isSignIn"],
  ["packages/core/src/stepCount.ts", "saysIfDone"],
  ["packages/cli/src/testFile.ts", "asksOf"],
  ["packages/cli/src/testRun.ts", "runsNothing"],
  ["packages/cli/src/testRun.ts", "mayHaveLog"],
  ["blocks/core/registry.ts", "shownPropsOf"],
  ["blocks/core/registry.ts", "markdownPropsOf"],
  ["blocks/core/registry.ts", "cosmeticPropsOf"],
  ["blocks/core/registry.ts", "templatesOf"],
  ["blocks/core/registry.ts", "providesOf"],
  ["blocks/core/registry.ts", "effectsOf"],
  ["blocks/core/registry.ts", "effectsFor"],
  ["blocks/core/registry.ts", "suggestsOf"],
  ["blocks/core/registry.ts", "outputDeclsOf"],
  ["blocks/core/registry.ts", "ownFieldsOf"],
  ["blocks/core/registry.ts", "viewDataOf"],
  ["blocks/core/registry.ts", "viewPropsSchema"],
  ["packages/core/src/engine/protocol.ts", "waitsForTrust"],
  ["packages/core/src/engine/byClass.ts", "canRunOf"],
  ["packages/core/src/engine/byClass.ts", "logOf"],
  ["packages/core/src/engine/byClass.ts", "instructionOf"],
  ["packages/core/src/engine/byClass.ts", "approvalOf"],
  ["packages/core/src/engine/byClass.ts", "pageOf"],
  ["packages/core/src/engine/byClass.ts", "holdsSections"],
  ["packages/core/src/engine/byClass.ts", "viewDataDoesOf"],
  ["packages/core/src/engine/byClass.ts", "credentialOf"],
  ["packages/core/src/engine/byClass.ts", "outputsOf"],
  ["packages/core/src/engine/byClass.ts", "fieldsOf"],
  ["packages/core/src/engine/byClass.ts", "drawsChildrenWithErrors"],
  ["packages/core/src/engine/nodeReads.ts", "drawsOwnDescription"],
  ["packages/core/src/engine/sessionReads/forms.ts", "formReaderOf"],
  ["packages/core/src/engine/sessionReads/forms.ts", "submittedOrLive"],
  ["packages/core/src/engine/sessionReads/inputs.ts", "heldByInputs"],
  ["packages/core/src/engine/sessionShown/shownView.ts", "showingOf"],
  ["packages/core/src/engine/sessionShown/shownView.ts", "filledProps"],
  ["packages/core/src/engine/sessionReads/status.ts", "statusOf"],
  ["packages/core/src/engine/sessionReads/status.ts", "decideStatus"],
  ["packages/core/src/engine/session.ts", "documentViewOf"],
  ["packages/core/src/engine/sessionShown/summary.ts", "summaryOf"],
  ["packages/core/src/engine/sessionShown/summary.ts", "stepOf"],
  ["packages/app-renderer/src/frame.tsx", "drawsOwnViewAlone"],
  ["packages/app-renderer/src/frame.tsx", "showsBlockersAtActions"],
  ["packages/app-renderer/src/following.ts", "runKindOf"],
  ["packages/app-renderer/src/opening.ts", "notSignIn"],
] as const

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

const FIFTH_CLASS_SHOWN: ReadonlyArray<readonly [string, string, string]> = [
  [
    "packages/core/src/engine/protocol.ts",
    "Schema.Union([DisplaySummary, FormSummary, TaskSummary, CredentialSummary]),",
    'Schema.Union([DisplaySummary, FormSummary, TaskSummary, CredentialSummary, Schema.Struct({ ...summaryHead("fifth"), ...summaryTail })]),',
  ],
  [
    "packages/core/src/engine/protocol.ts",
    '        "credentialActions",\n        "filesOnDisk",\n      ]),\n    }),\n',
    '        "credentialActions",\n        "filesOnDisk",\n      ]),\n    }),\n    Schema.Struct({ ...summaryHead("fifth"), ...summaryTail }),\n',
  ],
  [
    "packages/core/src/engine/protocol.ts",
    '    Schema.TaggedStruct("Misconfigured", {\n      ...placedBlock,\n      class: Schema.Literal("display"),',
    '    Schema.TaggedStruct("Configured", { ...placedBlock, class: Schema.Literal("fifth"), step: Schema.Literal(true), effects: Schema.Tuple([]) }),\n    Schema.TaggedStruct("Misconfigured", {\n      ...placedBlock,\n      class: Schema.Literal("display"),',
  ],
  [
    "packages/core/src/engine/protocol.ts",
    'class: Schema.Literals(["form", "credential"]),',
    'class: Schema.Literals(["form", "credential", "fifth"]),',
  ],
]

const FIFTH_CLASS = [...FIFTH_CLASS_CONTRACT, ...FIFTH_CLASS_SHOWN]

const CHOICE_ERROR = "TS2339"

const MISSING_CASE_ERROR = "TS2366"

const MISSING_FILE_ERROR =
  /error (?:TS2307|TS2882|TS6307|TS2688|TS7016|TS6053|TS5083|TS2304|TS2552|TS2503|TS2664|TS18004|TS2833|TS2584|TS2591|TS2868):/

const NEVER_DEFAULTS: ReadonlyMap<string, RegExp> = new Map([
  ["TS2322", /^ +default: \{\n +const \w+: never = block$/],
  ["TS2345", /^ +default:\n +return Function\.absurd\(block\)$/],
])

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
    "a return of the wrong type beside a default that takes never",
    "packages/core/src/engine/protocol.ts",
    "      return block.viewDataDoes !== undefined\n",
    "      return 5\n",
  ],
  [
    "a wrong value for a name typed never, outside its default",
    "packages/core/src/engine/protocol.ts",
    "      return block.viewDataDoes !== undefined\n",
    "      const none: never = 5\n      return none\n",
  ],
  [
    "a wrong value for its default's name typed never",
    "packages/core/src/engine/protocol.ts",
    "      const unhandled: never = block\n      throw bugInRunbooksError(",
    "      const unhandled: never = block.class\n      throw bugInRunbooksError(",
  ],
  [
    "a wrong argument beside a default that calls absurd",
    "blocks/core/registry.ts",
    "      return block.suggests?.(props)\n",
    "      return Function.absurd(block)\n",
  ],
  [
    "a misspelt type in its signature",
    "blocks/core/registry.ts",
    "export function shownPropsOf(block: AnyBlock)",
    "export function shownPropsOf(block: AnyBlok)",
  ],
]

type Edit = readonly [file: string, from: string, to: string]

interface CheckError {
  readonly file: string
  readonly line: number
  readonly code: string
}

interface Place {
  readonly file: string
  readonly from: number
  readonly to: number
}

const isAt = (error: CheckError, { file, from, to }: Place): boolean =>
  error.file === file && error.line >= from && error.line <= to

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
      "*.d.ts",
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

interface TypeErrors {
  readonly errors: ReadonlyArray<CheckError>
  readonly missingFiles: ReadonlyArray<string>
}

function typeErrors(dir: string, only: ReadonlyArray<string> = []): TypeErrors {
  const run = Bun.spawnSync([process.execPath, "check", "--all", "--no-pretty", ...only], {
    cwd: dir,
  })
  const lines = run.stdout.toString().split("\n")
  const errors = lines.flatMap((output) => {
    const found = /^(.+)\((\d+),\d+\): error (TS\d+):/.exec(output)
    if (found === null) return []
    const [, file = "", line = "0", code = ""] = found
    return [{ file: path.relative(dir, path.resolve(dir, file)), line: Number(line), code }]
  })
  return { errors, missingFiles: lines.filter((line) => MISSING_FILE_ERROR.test(line)) }
}

function linesOf(text: string, name: string): { readonly from: number; readonly to: number } {
  const lines = text.split("\n")
  const declares = new RegExp(`^( *)(?:export )?(?:function\\*? |const )${name}\\b`)
  const [declared, ...more] = lines.flatMap((line, from) => {
    const indent = declares.exec(line)?.[1]
    return indent === undefined ? [] : [{ from, indent }]
  })
  if (declared === undefined || more.length > 0) return { from: 0, to: -1 }
  const { from, indent } = declared
  const noDeeper = new RegExp(`^ {0,${indent.length}}\\S`)
  const after = lines.findIndex(
    (line, index) => index > from && noDeeper.test(line) && !/^ *\)\s*(?:[:{]|=>)/.test(line),
  )
  return { from: from + 1, to: after === -1 ? lines.length : after + 1 }
}

function applyEdit(dir: string, [file, from, to]: Edit): Place | undefined {
  const text = readFileSync(path.join(dir, file), "utf8")
  const [above = "", ...rest] = text.split(from)
  if (rest.length !== 1) return undefined
  writeFileSync(path.join(dir, file), text.replace(from, to))
  const first = above.split("\n").length
  return { file, from: first, to: first + to.trimEnd().split("\n").length - 1 }
}

describe("linesOf", () => {
  it("finds a declaration inside another function, up to its own end, and none declared twice", () => {
    const text = [
      "const outer = () => {",
      "  const inner = (",
      "    kind: string,",
      "  ): string | undefined => {",
      "    return kind",
      "  }",
      "",
      "  const next = () => {",
      "    const twice = 1",
      "  }",
      "}",
      "const twice = 2",
    ].join("\n")
    expect(linesOf(text, "inner")).toEqual({ from: 2, to: 6 })
    expect(linesOf(text, "outer")).toEqual({ from: 1, to: 11 })
    expect(linesOf(text, "twice")).toEqual({ from: 0, to: -1 })
    expect(linesOf(text, "absent")).toEqual({ from: 0, to: -1 })
  })
})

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

interface FifthClassOutcome extends TypeErrors {
  readonly unapplied: ReadonlyArray<string>
  readonly unfound: ReadonlyArray<string>
  readonly wrongEdits: ReadonlyArray<CheckError>
  readonly wrongAtLastEdit: ReadonlyArray<CheckError>
  readonly quiet: ReadonlyArray<string>
  readonly unlisted: ReadonlyArray<string>
  readonly unseen: ReadonlyArray<string>
}

const quietClients = (
  errors: ReadonlyArray<CheckError>,
  inChoice: (error: CheckError) => boolean,
): ReadonlyArray<string> =>
  CLIENTS.filter(
    (client) =>
      !errors.some(
        (error) =>
          error.file.startsWith(client) && !TEST_SUPPORT.test(error.file) && !inChoice(error),
      ),
  )

function addFifthClass(
  dir: string,
  edits: ReadonlyArray<Edit>,
  only?: ReadonlyArray<string>,
): FifthClassOutcome {
  const edited = new Set(edits.map(([file]) => file))
  const asWritten = [...edited].map(
    (file) => [path.join(dir, file), readFileSync(path.join(dir, file), "utf8")] as const,
  )
  try {
    const places = edits.map((edit) => applyEdit(dir, edit))
    const { errors, missingFiles } = typeErrors(dir, only)
    const choices = CHOICES.map(([file, name]) => ({
      file,
      name,
      ...linesOf(readFileSync(path.join(dir, file), "utf8"), name),
    }))
    const inChoice = (error: CheckError) => choices.some((choice) => isAt(error, choice))
    const neverDefault = (error: CheckError) =>
      inChoice(error) &&
      NEVER_DEFAULTS.get(error.code)?.test(
        readFileSync(path.join(dir, error.file), "utf8")
          .split("\n")
          .slice(error.line - 2, error.line)
          .join("\n"),
      ) === true
    const wrongEdits = errors.filter(
      (error) =>
        edited.has(error.file) &&
        error.code !== CHOICE_ERROR &&
        !(error.code === MISSING_CASE_ERROR && inChoice(error)) &&
        !neverDefault(error),
    )
    const last = places.at(-1)
    return {
      unapplied: edits.flatMap(([file, from], index) =>
        places[index] === undefined ? [`${file} holds ${JSON.stringify(from)} once`] : [],
      ),
      unfound: choices.filter(({ to }) => to === -1).map(({ file, name }) => `${file}: ${name}`),
      wrongEdits,
      wrongAtLastEdit: last === undefined ? [] : wrongEdits.filter((error) => isAt(error, last)),
      quiet: quietClients(errors, inChoice),
      unlisted: [
        ...new Set(
          errors
            .filter(
              ({ file }) =>
                !edited.has(file) &&
                !isTestSupport(file) &&
                !CLIENTS.some((client) => file.startsWith(client)),
            )
            .map(({ file }) => file),
        ),
      ],
      unseen: choices.flatMap((choice) =>
        errors.some((error) => isAt(error, choice)) ? [] : [`${choice.file}: ${choice.name}`],
      ),
      errors,
      missingFiles,
    }
  } finally {
    for (const [file, text] of asWritten) writeFileSync(file, text)
  }
}

describe("quietClients", () => {
  it("names a client whose own code doesn't fail, though a test of it or a choice listed in CHOICES does", () => {
    const failsIn = (file: string): CheckError => ({ file, line: 1, code: CHOICE_ERROR })
    const inOwnCode = CLIENTS.map((client) => failsIn(`${client}own.ts`))
    const quietWith = (engine: ReadonlyArray<CheckError>) =>
      quietClients(
        [
          ...inOwnCode.filter(({ file }) => !file.startsWith("packages/core/src/engine/")),
          ...engine,
        ],
        ({ file }) => file.endsWith("/protocol.ts"),
      )
    expect(quietWith([failsIn("packages/core/src/engine/session.ts")])).toEqual([])
    for (const file of ["protocol.ts", "engine.test.ts"])
      expect(quietWith([failsIn(`packages/core/src/engine/${file}`)]), file).toEqual([
        "packages/core/src/engine/",
      ])
  })
})

describe("the root tsconfig.json", () => {
  it("references each package, which only the Typecheck step checks with no fifth class", () => {
    const { files, include, references } = Bun.JSONC.parse(
      readFileSync(path.join(ROOT, "tsconfig.json"), "utf8"),
    ) as {
      files?: ReadonlyArray<string>
      include?: ReadonlyArray<string>
      references: ReadonlyArray<{ path: string }>
    }
    expect(
      { files, include },
      "bun check follows the references only of a tsconfig.json with no files of its own",
    ).toEqual({ files: [], include: undefined })
    const referenced = new Set(
      references.map((reference) =>
        path.normalize(reference.path).replace(/\/(?:tsconfig\.json)?$/, ""),
      ),
    )
    expect(
      PROJECTS.filter((project) => !referenced.has(project)),
      "the Typecheck step finds no type error in a project that the root tsconfig.json leaves out",
    ).toEqual([])
  })
})

describe("a fifth class", () => {
  let dir: string

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "fifth-class-"))
    copyProjects(ROOT, dir)
  }, 120_000)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it("fails the typecheck in each client, at each choice that names every class", () => {
    const { missingFiles, unapplied, unfound, wrongEdits, quiet, unlisted, unseen } = addFifthClass(
      dir,
      FIFTH_CLASS,
    )
    expect(unapplied).toEqual([])
    expect(
      missingFiles,
      "the copy of the projects lacks what these errors name: run bun check, and if it passes, copyProjects left something out, or an edit that adds a fifth class writes a name that isn't there",
    ).toEqual([])
    expect(
      unfound,
      unfound
        .map(
          (at) =>
            `${at} is not declared there once: CHOICES names each choice by its file and name`,
        )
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
      unlisted,
      unlisted
        .map(
          (file) =>
            `a fifth block class fails the typecheck in ${file}, which CLIENTS does not name`,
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
    const file = "packages/core/src/engine/protocol.ts"
    const { unapplied, errors } = addFifthClass(dir, FIFTH_CLASS_CONTRACT, [file])
    expect(unapplied).toEqual([])
    const protocol = readFileSync(path.join(dir, file), "utf8")
    const declared = ["BlockSummary", "BlockView", "DocumentBlock"].map((name) => ({
      name,
      file,
      ...linesOf(protocol, name),
    }))
    expect(
      declared.flatMap((place) => (errors.some((error) => isAt(error, place)) ? [] : [place.name])),
      "a block class with no summary, view or place in the document must fail the typecheck there",
    ).toEqual([])
  }, 120_000)

  it.each(BROKEN_IN_A_CHOICE)(
    "reads %s in a choice as a wrong edit, not as the choice's missing case",
    (_, file, from, to) => {
      const edits: ReadonlyArray<Edit> = [...FIFTH_CLASS, [file, from, to]]
      const { unapplied, wrongAtLastEdit } = addFifthClass(dir, edits, [file])
      expect(unapplied).toEqual([])
      expect(
        wrongAtLastEdit,
        `the edit of ${file} gives no error, at the lines it writes, that reads as a wrong edit`,
      ).not.toEqual([])
    },
    120_000,
  )
})
