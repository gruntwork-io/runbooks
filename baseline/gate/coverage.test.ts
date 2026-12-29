import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import * as registry from "@runbooks/blocks"
import { type AnyBlock, blocksOf, isAlias, type Registry } from "@runbooks/blocks-core/registry"
import type { ExpectedStatus } from "@runbooks/cli/contract"
import { parseTestFile, type TestCase } from "@runbooks/cli/testFile"
import { parseRunbook } from "@runbooks/core/document/parse"
import { shrinkOnly } from "@runbooks/core/test-utils/shrinkOnly"
import { AGENT_REFUSED, NOT_DRIVEN } from "../step3.ts"
import {
  buildMatrix,
  type Cell,
  coverageProblems,
  emptyRowMessage,
  emptyRows,
  type Evidence,
  type Found,
  INTERACTIONS,
  type Interaction,
  LEDGER_FILE,
  ledgerProblems,
  noteFixture,
  readFixtures,
  repoTestFiles,
  type TestFiles,
  totals,
  uncoveredCells,
  uncoveredMessage,
} from "./coverage.ts"
import { LEDGER, type LedgerEntry, OPENS_EVERY_BLOCK } from "./coverageLedger.ts"

const byTag: Registry = registry
const { found, unread } = await readFixtures(registry)
const repoFiles = await repoTestFiles()

describe("the block coverage matrix", () => {
  it("reads every fixture a client runs", () => {
    expect(unread).toEqual([])
  })

  it("has a row for each tag in the registry, with a cell for each interaction", () => {
    const matrix = buildMatrix(registry, found)
    expect([...matrix.keys()]).toEqual(Object.keys(registry).sort())
    for (const row of matrix.values()) expect([...row.keys()]).toEqual([...INTERACTIONS])
  })

  it("covers, for every block, an interaction beyond a client running it", () => {
    expect(emptyRows(buildMatrix(registry, found)).map(emptyRowMessage)).toEqual([])
  })

  it("leaves no cell uncovered: each is covered, covered through a toy or an alias, or not applicable", () => {
    expect(uncoveredCells(buildMatrix(registry, found)).map(uncoveredMessage)).toEqual([])
  })

  it("has nothing to fix: each fixture is read, each ledger entry holds, each block's row is covered", () => {
    expect(coverageProblems(registry, found, unread, repoFiles)).toEqual([])
  })

  it("names the ledger at a file that is there", () => {
    expect(existsSync(path.join(import.meta.dir, "../..", LEDGER_FILE))).toBe(true)
  })

  it("names a block added with no fixture or test that covers such an interaction", () => {
    expect(emptyRows(buildMatrix({ ...registry, Added: registry.Command }, found))).toEqual([
      "Added",
    ])
  })

  it("names a title its file doesn't hold, a file that isn't there, and a tag that is no block", () => {
    const covers: ReadonlyArray<Interaction> = ["trust"]
    const file = "blocks/command/block.test.ts"
    const title =
      "is refused before the session is trusted, having written and spawned nothing, and read only inside the runbook's folder, but for the home folder's real path, which it compares the folder with"
    expect(
      ledgerProblems(registry, repoFiles, [
        { tags: ["Command"], covers, file, title: "no such test" },
        { tags: ["Command"], covers, file: "blocks/command/none.test.ts", title },
        { tags: ["Commands"], covers, file, title },
      ]),
    ).toEqual([
      expect.stringContaining(`${file}'s "no such test" is no it(...) or test(...) call in code`),
      `blocks/command/none.test.ts is not there, which the ledger names for "${title}"`,
      `${file}'s "${title}": Commands is no block in the registry`,
    ])
  })
})

const EVERY_BLOCK: ReadonlyArray<Interaction> = ["reads", "chapters", "cli", "mcp", "window"]

const TAKES_PART: {
  readonly [C in AnyBlock["class"]]: {
    readonly always: ReadonlyArray<Interaction>
    readonly declared: ReadonlyArray<Interaction>
  }
} = {
  display: { always: EVERY_BLOCK, declared: ["trust"] },
  form: {
    always: [...EVERY_BLOCK, "formFeedsTask", "resetRerun", "reloadEdit", "trust"],
    declared: [],
  },
  task: {
    always: [...EVERY_BLOCK, "formFeedsTask", "waits", "resetRerun", "reloadEdit", "trust"],
    declared: ["signInFeedsTask"],
  },
  credential: {
    always: [...EVERY_BLOCK, "signInFeedsTask", "waits", "resetRerun", "reloadEdit", "trust"],
    declared: [],
  },
}

/**
 * The cells of the baseline's 22 tags that no fixture and no test of the
 * block's own covers: only a toy of its class does, or the block an alias
 * names. A block added since is not named, so adding one edits nothing here.
 */
const ONLY_BY_TOY_OR_ALIAS: Readonly<Record<string, ReadonlyArray<Interaction>>> = {
  Admonition: [],
  AwsAuth: ["resetRerun", "trust"],
  AzureAuth: ["resetRerun", "reloadEdit", "trust"],
  Chapter: [],
  Check: ["resetRerun", "reloadEdit"],
  Command: [],
  DirPicker: ["reloadEdit", "chapters"],
  Finish: [],
  GitAuth: ["resetRerun", "reloadEdit", "trust"],
  GitClone: ["chapters"],
  GitHubAuth: ["waits", "resetRerun", "reloadEdit", "trust"],
  GitHubPullRequest: [
    "reads",
    "formFeedsTask",
    "signInFeedsTask",
    "resetRerun",
    "reloadEdit",
    "trust",
    "chapters",
    "cli",
    "mcp",
    "window",
  ],
  GitLabAuth: ["reads", "waits", "resetRerun", "reloadEdit", "trust"],
  GitLabMergeRequest: [
    "reads",
    "formFeedsTask",
    "signInFeedsTask",
    "resetRerun",
    "reloadEdit",
    "chapters",
  ],
  GitPullRequest: ["reloadEdit", "trust", "chapters"],
  GoogleAuth: ["resetRerun", "reloadEdit", "trust"],
  Iframe: ["chapters"],
  Inputs: [],
  Prerequisites: ["reloadEdit", "chapters"],
  ShowWhen: [],
  Template: ["chapters"],
  TemplateInline: ["reloadEdit", "chapters"],
}

describe("the block coverage matrix's cells", () => {
  const matrix = buildMatrix(registry, found)
  const cell = (tag: string, interaction: Interaction) => matrix.get(tag)?.get(interaction)

  it("counts each cell once, in the kind it is: the totals add up to a cell for each block and interaction", () => {
    const cells = [...matrix.values()].flatMap((row) => [...row.values()])
    const counted = (kind: Cell["kind"]) => cells.filter((each) => each.kind === kind).length
    expect(totals(matrix)).toEqual({
      covered: counted("covered"),
      alias: counted("alias"),
      class: counted("class"),
      uncovered: counted("uncovered"),
      na: counted("na"),
    })
    expect(cells).toHaveLength(Object.keys(registry).length * INTERACTIONS.length)
  })

  it("marks a cell not applicable exactly where no class of the block takes part in the interaction, and no other", () => {
    const wrong = [...matrix].flatMap(([tag, row]) => {
      const classes = blocksOf(byTag, tag).map((block) => block.class)
      return INTERACTIONS.flatMap((interaction) => {
        const applies = row.get(interaction)?.kind !== "na"
        const must = classes.filter((cls) => TAKES_PART[cls].always.includes(interaction))
        const may = classes.some((cls) =>
          [...TAKES_PART[cls].always, ...TAKES_PART[cls].declared].includes(interaction),
        )
        if (must.length > 0 && !applies)
          return [`${tag}, ${interaction}: not applicable, but a ${must[0]} block takes part in it`]
        if (!may && applies)
          return [
            `${tag}, ${interaction}: applicable, but no ${classes.join(" or ")} block takes part in it`,
          ]
        return []
      })
    })
    expect(wrong).toEqual([])
  })

  it("covers a cell as the block's own only where a fixture or a test the ledger names for it reaches it, as an alias only as the block it names, and by a toy only where neither does", () => {
    const own = (tag: string, interaction: Interaction) =>
      (found.get(tag)?.get(interaction)?.length ?? 0) > 0 ||
      LEDGER.some(
        (entry) =>
          "tags" in entry && entry.tags.includes(tag) && entry.covers.includes(interaction),
      )
    const wrong = [...matrix].flatMap(([tag, row]) =>
      [...row].flatMap(([interaction, covering]): ReadonlyArray<string> => {
        const entry = byTag[tag]
        const of = entry !== undefined && isAlias(entry) ? entry.of.name : undefined
        const at = `${tag}, ${interaction}`
        switch (covering.kind) {
          case "na":
            return []
          case "uncovered":
            return own(tag, interaction)
              ? [`${at}: uncovered, but ${tag} has a test of its own`]
              : []
          case "covered":
            return own(tag, interaction) ? [] : [`${at}: covered, but nothing names it for ${tag}`]
          case "alias":
            return !own(tag, interaction) &&
              of === covering.of &&
              matrix.get(of)?.get(interaction)?.kind === "covered"
              ? []
              : [
                  `${at}: an alias cell, but ${tag} has a test of its own, is no alias of ${covering.of}, or that block's cell is not covered`,
                ]
          case "class":
            return !own(tag, interaction) &&
              covering.by.length > 0 &&
              covering.by.every((by) => by.kind === "test" && by.level === "class")
              ? []
              : [
                  `${at}: by a toy of the class, but ${tag} has a test of its own, or no toy of its class covers it`,
                ]
          default: {
            const unhandled: never = covering
            throw new Error(`no case for ${JSON.stringify(unhandled)}`)
          }
        }
      }),
    )
    expect(wrong).toEqual([])
  })

  it("keeps the coverage each block of the baseline's 22 tags had: the cells only a toy of its class or an alias covers are those listed, no more and no fewer", () => {
    const tags = Object.keys(ONLY_BY_TOY_OR_ALIAS)
    const frozen = Object.keys(
      JSON.parse(readFileSync(path.join(import.meta.dir, "../props.json"), "utf8")) as object,
    )
    expect([...tags].sort()).toEqual([...frozen].sort())
    expect(tags.filter((tag) => !Object.hasOwn(byTag, tag))).toEqual([])
    const problems = tags.flatMap((tag) => {
      const listed = ONLY_BY_TOY_OR_ALIAS[tag] ?? []
      const now = INTERACTIONS.filter((interaction) => {
        const kind = cell(tag, interaction)?.kind
        return kind === "class" || kind === "alias"
      })
      return [
        ...now
          .filter((interaction) => !listed.includes(interaction))
          .map(
            (interaction) =>
              `${tag}, ${interaction}: only a toy of its class or an alias covers it now. Restore the fixture or the ledger entry that covered it in ${LEDGER_FILE}.`,
          ),
        ...listed
          .filter((interaction) => !now.includes(interaction))
          .map(
            (interaction) =>
              `${tag}, ${interaction}: ${tag}'s own test covers it now, or it is not applicable. Take it off ONLY_BY_TOY_OR_ALIAS in baseline/gate/coverage.test.ts.`,
          ),
      ]
    })
    expect(problems).toEqual([])
  })

  it("lists no cell it did not list before: a fixture or ledger entry lost cannot be silenced by adding its cell", () => {
    shrinkOnly(Object.values(ONLY_BY_TOY_OR_ALIAS).flat(), 50)
  })

  it("covers an alias's cell as the block it names, whatever order the tags sort in, and by its own test where it has one", () => {
    expect(cell("GitHubPullRequest", "reads")).toEqual({ kind: "alias", of: "GitPullRequest" })
    expect(cell("GitLabMergeRequest", "reads")).toEqual({ kind: "alias", of: "GitPullRequest" })
    expect(cell("GitLabAuth", "waits")).toEqual({ kind: "alias", of: "GitAuth" })
    expect(cell("GitLabMergeRequest", "waits")?.kind).toBe("covered")
    expect(cell("GitHubPullRequest", "reloadEdit")?.kind).toBe("class")
  })

  it("credits DirPicker's trust to the test that opens every block", () => {
    const trust = cell("DirPicker", "trust")
    const files =
      trust?.kind === "covered"
        ? trust.by.map((by) => (by.kind === "test" ? by.file : by.kind))
        : []
    expect(files).toEqual([OPENS_EVERY_BLOCK])
  })

  it("takes a part in trust for a form, a task, a credential block and a display block that reads view data, and in none for one that reads none", () => {
    for (const tag of ["Command", "AwsAuth", "DirPicker", "TemplateInline", "Inputs", "Iframe"])
      expect(cell(tag, "trust")?.kind, tag).not.toBe("na")
    for (const tag of ["Admonition", "ShowWhen", "Chapter"])
      expect(cell(tag, "trust")?.kind, tag).toBe("na")
  })

  it("covers a credential's sign-in by a fixture where a task runs with its login, and a show condition's read by a fixture", () => {
    const fixtureCovered = (tag: string, interaction: Interaction) => {
      const covering = cell(tag, interaction)
      return covering?.kind === "covered" && covering.by.some((by) => by.kind === "fixture")
    }
    expect(fixtureCovered("AwsAuth", "signInFeedsTask")).toBe(true)
    expect(fixtureCovered("Command", "signInFeedsTask")).toBe(true)
    expect(fixtureCovered("ShowWhen", "reads")).toBe(true)
  })

  it("credits the MCP with no test case an agent is refused, and the window with no fixture nothing opens there", () => {
    const evidence = (interaction: Interaction) =>
      [...found.values()].flatMap((row) => row.get(interaction) ?? [])
    const ran = (by: ReadonlyArray<Evidence>, folder: string, testCase?: string) =>
      by.some(
        (e) =>
          e.kind === "fixture" &&
          e.folder === folder &&
          (testCase === undefined || e.testCase === testCase),
      )
    const refused = Object.entries(AGENT_REFUSED).flatMap(([folder, cases]) =>
      Object.keys(cases).map((testCase) => ({ folder, testCase })),
    )
    expect(refused.length).toBeGreaterThan(0)
    for (const { folder, testCase } of refused) {
      expect(ran(evidence("cli"), folder, testCase), `${folder} ${testCase} in the CLI`).toBe(true)
      expect(ran(evidence("mcp"), folder, testCase), `${folder} ${testCase} in the MCP`).toBe(false)
    }
    const unopened = shrinkOnly(
      Object.entries(NOT_DRIVEN).flatMap(([block, { unopened: why = {} }]) =>
        Object.keys(why).map((name) => `blocks/${block}/testdata/${name}`),
      ),
      68,
      "The exception is a new fixture no spec needs to open: say why in baseline/step3.ts, and raise this ceiling in the same change.",
    )
    const endsOnlyIn =
      (end: ExpectedStatus) =>
      ({ steps }: TestCase) => {
        const ends = new Set((steps ?? []).map((step) => step.expect))
        return ends.size === 1 && ends.has(end)
      }
    for (const folder of unopened) {
      const file = path.join(import.meta.dir, "../..", folder, "runbook_test.yml")
      const { tests } = Effect.runSync(parseTestFile(file, readFileSync(file, "utf8")))
      expect(tests.some(endsOnlyIn("skip")), `${folder} has a case that only skips: open it`).toBe(
        false,
      )
      expect(
        ran(evidence("cli"), folder) || tests.every(endsOnlyIn("config_error")),
        `${folder} in the CLI`,
      ).toBe(true)
      expect(ran(evidence("window"), folder), `${folder} in the window`).toBe(false)
    }
  })
})

describe("what the matrix's failure tells its reader", () => {
  it("tells the author of a block with no covered interaction where to add one", () => {
    const problems = coverageProblems(
      { ...registry, Added: registry.Command },
      found,
      [],
      repoFiles,
    )
    const line = problems.find((problem) => problem.startsWith("Added"))
    expect(line).toContain(LEDGER_FILE)
    expect(line).toContain("fixture")
  })

  it("names each cell of a block that nothing covers, by its tag and interaction, while another cell is covered", () => {
    const entry: LedgerEntry = {
      tags: ["Added"],
      covers: ["waits"],
      file: "blocks/added/block.test.ts",
      title: "waits for the block it names",
    }
    const problems = coverageProblems(
      { ...registry, Added: registry.Command },
      found,
      [],
      repoFiles,
      [...LEDGER, entry],
    )
    expect(
      problems
        .filter((problem) => problem.startsWith("Added, "))
        .map((problem) => problem.split(":")[0]),
    ).toEqual([
      "Added, reads",
      "Added, formFeedsTask",
      "Added, signInFeedsTask",
      "Added, cli",
      "Added, mcp",
      "Added, window",
    ])
  })

  it("puts a fixture it couldn't read by its folder, and a ledger entry that doesn't hold under the ledger", () => {
    const unreadFixtures = [{ folder: "blocks/x/testdata/a", why: "its runbook doesn't open" }]
    const entry: LedgerEntry = {
      tags: ["Command"],
      covers: ["trust"],
      file: "blocks/command/block.test.ts",
      title: "no such test",
    }
    const problems = coverageProblems(registry, found, unreadFixtures, repoFiles, [
      ...LEDGER,
      entry,
    ])
    expect(problems).toContain("blocks/x/testdata/a: its runbook doesn't open")
    expect(problems).toEqual([
      "blocks/x/testdata/a: its runbook doesn't open",
      expect.stringMatching(
        new RegExp(`^${LEDGER_FILE}: blocks/command/block.test.ts's "no such test" is no it`),
      ),
    ])
  })
})

describe("the ledger's check of each test it names", () => {
  const TITLE = "keeps its run across a reload"
  const UNIT = "blocks/finish/block.test.ts"
  const SPEC = "e2e/inputs.spec.ts"

  const filesOf = (texts: Readonly<Record<string, string>>): TestFiles => ({
    text: (file) => texts[file],
    runs: repoFiles.runs,
  })
  const entryOf = (tag: string, file: string): LedgerEntry => ({
    tags: [tag],
    covers: ["reloadEdit"],
    file,
    title: TITLE,
  })
  const unit = (...lines: ReadonlyArray<string>) =>
    ['import { describe, expect, it } from "bun:test"', "", ...lines, ""].join("\n")
  const spec = (...lines: ReadonlyArray<string>) =>
    [
      'import { expect, test } from "./fixtures.ts"',
      "",
      'test.describe("Finish in the window", () => {',
      ...lines,
      "})",
      "",
    ].join("\n")
  const holds = `it("${TITLE}", () => {\n  expect(1 + 1).toBe(2)\n})`
  const e2eHolds = `  test("${TITLE}", async ({ page }) => {\n    await expect(page).toHaveTitle("x")\n  })`

  const problemsOf = (tag: string, file: string, source: string) =>
    ledgerProblems(registry, filesOf({ [file]: source }), [entryOf(tag, file)])

  it("finds none in a test that runs and asserts, in its block's folder or an e2e spec naming it", () => {
    expect(problemsOf("Finish", UNIT, unit(holds))).toEqual([])
    expect(problemsOf("Finish", SPEC, spec(e2eHolds))).toEqual([])
    expect(
      problemsOf("GitLabMergeRequest", "blocks/git-pull-request/block.test.ts", unit(holds)),
    ).toEqual([])
  })

  const FORMS: ReadonlyArray<readonly [string, string, string]> = [
    ["a skipped test", UNIT, unit(holds.replace("it(", "it.skip("))],
    ["a skipped describe", UNIT, unit(holds.replace("it(", "describe.skip("))],
    ["a todo", UNIT, unit(`it.todo("${TITLE}")`)],
    ["a focused test", UNIT, unit(holds.replace("it(", "it.only("))],
    ["a focused describe", UNIT, unit(holds.replace("it(", "describe.only("))],
    [
      "a describe of that title, not a test",
      UNIT,
      unit(
        `describe("${TITLE}", () => {\n  it("holds", () => {\n    expect(1 + 1).toBe(2)\n  })\n})`,
      ),
    ],
    [
      "a test in a skipped describe",
      UNIT,
      unit(`describe.skip("a group", () => {\n  ${holds}\n})`),
    ],
    ["a test with an emptied body", UNIT, unit(`it("${TITLE}", () => {})`)],
    [
      "a test whose body is only a comment",
      UNIT,
      unit(`it("${TITLE}", () => {\n  // expect(1 + 1).toBe(2)\n})`),
    ],
    [
      "a test whose assertion is in a string",
      UNIT,
      unit(`it("${TITLE}", () => {\n  const note = "expect(1 + 1).toBe(2)"\n})`),
    ],
    ["a title in a line comment", UNIT, unit(`// ${holds.split("\n").join("\n// ")}`)],
    ["a title in a block comment", UNIT, unit(`/*\n${holds}\n*/`)],
    ["a title in a template string", UNIT, unit(`const SOURCE = \`${holds}\``)],
    ["an e2e test.skip", SPEC, spec(e2eHolds.replace("test(", "test.skip("))],
    ["an e2e test.fixme", SPEC, spec(e2eHolds.replace("test(", "test.fixme("))],
    [
      "an e2e test.skip inside the test",
      SPEC,
      spec(e2eHolds.replace("{ page }) => {", "{ page }) => {\n    test.skip(true, 'later')")),
    ],
    [
      "an e2e test.fixme inside the test",
      SPEC,
      spec(e2eHolds.replace("{ page }) => {", "{ page }) => {\n    test.fixme()")),
    ],
    [
      "an e2e test.describe.skip around it",
      SPEC,
      spec(e2eHolds).replace("test.describe(", "test.describe.skip("),
    ],
  ]
  for (const [form, file, source] of FORMS)
    it(`names ${form}, which does not run and assert`, () => {
      const problems = problemsOf("Finish", file, source)
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain(file)
      expect(problems[0]).toContain(TITLE)
    })

  it("names a test that is another block's: in its folder, or an e2e spec that never names the block", () => {
    const other = problemsOf("Check", UNIT, unit(holds))
    expect(other).toHaveLength(1)
    expect(other[0]).toContain("blocks/check/")
    const spec2 = spec(e2eHolds)
    expect(problemsOf("Check", SPEC, spec2)).toHaveLength(1)
    expect(
      problemsOf("Check", SPEC, spec2.replace("Finish in the window", "Check in the window")),
    ).toEqual([])
    expect(problemsOf("Check", SPEC, `// Check\n${spec2}`)).toHaveLength(1)
  })

  it("names an e2e test that never names the block, though another test in its spec does", () => {
    const naming = `  test("draws the Check block", async ({ page }) => {\n    await expect(page.getByText("Check")).toBeVisible()\n  })`
    expect(problemsOf("Check", SPEC, spec(naming, e2eHolds))).toHaveLength(1)
    expect(
      problemsOf("Check", SPEC, spec(e2eHolds.replace('toHaveTitle("x")', 'toHaveTitle("Check")'))),
    ).toEqual([])
    expect(
      problemsOf(
        "Check",
        SPEC,
        spec(e2eHolds.replace('toHaveTitle("x")', 'toHaveTitle(path.join("blocks", "check"))')),
      ),
    ).toEqual([])
    expect(
      problemsOf(
        "Check",
        SPEC,
        spec(naming, e2eHolds).replace("Finish in the window", "Check in the window"),
      ),
    ).toEqual([])
  })

  it("takes an e2e test to name the block through the constant or helper of its file that it uses, and no other", () => {
    const RUNBOOK = 'const RUNBOOK = `<Check id="c" />`\n'
    const HELPER = "function opened() {\n  return RUNBOOK\n}\n"
    const using = (call: string) =>
      `${RUNBOOK}${HELPER}${spec(e2eHolds.replace('toHaveTitle("x")', `toHaveTitle(${call})`))}`
    expect(problemsOf("Check", SPEC, using("RUNBOOK"))).toEqual([])
    expect(problemsOf("Check", SPEC, using("opened()"))).toEqual([])
    expect(problemsOf("Check", SPEC, using('"x"'))).toHaveLength(1)
  })

  it("names an e2e file Playwright does not run", () => {
    const problems = problemsOf("Finish", "e2e/fixtures.ts", spec(e2eHolds))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain("Playwright")
  })

  it("runs a spec only if it is in e2e/, is there, and the config of `just test-e2e-run` matches it", () => {
    const recipe = /^test-e2e-run \*args:.*\n((?: {4}.*\n)+)/m.exec(
      readFileSync(path.join(import.meta.dir, "../..", "justfile"), "utf8"),
    )?.[1]
    expect(recipe).toContain("playwright test --config e2e/playwright.config.ts")
    expect(repoFiles.runs(SPEC)).toBe(true)
    for (const file of ["e2e/fixtures.ts", "e2e/none.spec.ts", UNIT])
      expect(repoFiles.runs(file), file).toBe(false)
  })
})

describe("a fixture's cells", () => {
  const RUNBOOK = [
    '<Inputs id="config">',
    "```yaml",
    "variables:",
    "  - name: Region",
    "    type: string",
    "```",
    "</Inputs>",
    "",
    '<Chapter title="Deploy">',
    "",
    '<Command id="deploy" inputsId="config" command="echo {{ .inputs.Region }}" />',
    "",
    '<Command id="after" dependsOn="deploy" command="true" />',
    "",
    "</Chapter>",
    "",
  ].join("\n")
  const parsed = parseRunbook(RUNBOOK, registry, { file: "/rb/runbook.mdx", appVersion: "0.34.0" })
  if (parsed._tag !== "Parsed") throw new Error("The runbook doesn't open.")

  const cellsOf = (testCase: TestCase, document = parsed.document) => {
    const cells: Found = new Map()
    noteFixture(cells, "rb", document, [testCase], {
      cli: true,
      mcp: () => false,
      window: false,
    })
    return Object.fromEntries([...cells].map(([tag, row]) => [tag, [...row.keys()].sort()]))
  }

  it("covers a form feeding the task that reads it, the task a dependent waits for, and both in their chapter", () => {
    expect(
      cellsOf({
        name: "all",
        inputs: { "config.Region": "eu-west-1" },
        steps: [{ block: "deploy" }, { block: "after", expect: "blocked" }],
      }),
    ).toEqual({
      Chapter: ["chapters", "cli"],
      Command: ["chapters", "cli", "formFeedsTask", "reads", "waits"],
      Inputs: ["cli", "formFeedsTask", "reads"],
    })
  })

  it("reads a step's block and an input's block by either spelling of the id, a hyphen and an underscore the same", () => {
    const hyphened = parseRunbook(
      RUNBOOK.replaceAll('id="config"', 'id="my-config"')
        .replaceAll('inputsId="config"', 'inputsId="my-config"')
        .replaceAll('id="deploy"', 'id="my-deploy"')
        .replaceAll('dependsOn="deploy"', 'dependsOn="my-deploy"')
        .replaceAll('id="after"', 'id="the-after"'),
      registry,
      { file: "/rb/runbook.mdx", appVersion: "0.34.0" },
    )
    if (hyphened._tag !== "Parsed") throw new Error("The runbook doesn't open.")
    const expected = () => ({
      Chapter: ["chapters", "cli"] as Array<Interaction>,
      Command: ["chapters", "cli", "formFeedsTask", "reads", "waits"] as Array<Interaction>,
      Inputs: ["cli", "formFeedsTask", "reads"] as Array<Interaction>,
    })
    expect(
      cellsOf(
        {
          name: "underscores",
          inputs: { "my_config.Region": "eu-west-1" },
          steps: [{ block: "my_deploy" }, { block: "the_after", expect: "blocked" }],
        },
        hyphened.document,
      ),
    ).toEqual(expected())
    expect(
      cellsOf(
        {
          name: "hyphens",
          inputs: { "my-config.Region": "eu-west-1" },
          steps: [{ block: "my-deploy" }, { block: "the-after", expect: "blocked" }],
        },
        hyphened.document,
      ),
    ).toEqual(expected())
    expect(
      cellsOf(
        {
          name: "every block",
          inputs: { "my_config.Region": "eu-west-1" },
        },
        hyphened.document,
      ),
    ).toMatchObject({ Inputs: ["cli", "formFeedsTask", "reads"] })
  })

  it("covers no reading of a form a test leaves empty, and no wait a test doesn't expect", () => {
    expect(cellsOf({ name: "alone", steps: [{ block: "deploy" }] })).toEqual({
      Chapter: ["chapters", "cli"],
      Command: ["chapters", "cli"],
    })
  })

  it("counts a dependsOn as a wait and no read: it passes the block no value", () => {
    const only = parseRunbook(
      [
        '<Command id="first" command="true" />',
        "",
        '<Command id="second" dependsOn="first" command="true" />',
        "",
      ].join("\n"),
      registry,
      { file: "/rb/runbook.mdx", appVersion: "0.34.0" },
    )
    if (only._tag !== "Parsed") throw new Error("The runbook doesn't open.")
    const steps = (ending: "success" | "blocked") => [
      { block: "first" },
      { block: "second", expect: ending },
    ]
    expect(cellsOf({ name: "ran", steps: steps("success") }, only.document)).toEqual({
      Command: ["cli"],
    })
    expect(cellsOf({ name: "waited", steps: steps("blocked") }, only.document)).toEqual({
      Command: ["cli", "waits"],
    })
  })

  it("covers nothing of a block a step expects hidden or misconfigured, and draws the chapter around them", () => {
    expect(
      cellsOf({
        name: "none",
        steps: [
          { block: "deploy", expect: "hidden" },
          { block: "after", expect: "config_error" },
        ],
      }),
    ).toEqual({ Chapter: ["cli"] })
  })
})
