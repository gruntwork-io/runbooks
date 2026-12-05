import { describe, expect, it } from "bun:test"
import * as registry from "@runbooks/blocks"
import type { TestCase } from "@runbooks/cli/testFile"
import { parseRunbook } from "@runbooks/core/document/parse"
import {
  buildMatrix,
  emptyRows,
  type Found,
  INTERACTIONS,
  type Interaction,
  ledgerProblems,
  noteFixture,
  readFixtures,
  repoTestFiles,
} from "./coverage.ts"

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

  it("names in its ledger only tests that are there, of blocks the registry has", () => {
    expect(ledgerProblems(registry, repoFiles)).toEqual([])
  })

  it("covers, for every block, an interaction beyond a client running it", () => {
    expect(emptyRows(buildMatrix(registry, found))).toEqual([])
  })

  it("names a block added with no fixture or test that covers such an interaction", () => {
    expect(emptyRows(buildMatrix({ ...registry, Added: registry.Command }, found))).toEqual([
      "Added",
    ])
  })

  it("names a ledger's title its file doesn't hold, a file that isn't there, and a tag that is no block", () => {
    const covers: ReadonlyArray<Interaction> = ["trust"]
    expect(
      ledgerProblems(registry, repoFiles, [
        { tags: ["Command"], covers, file: "blocks/command/block.test.ts", title: "no such test" },
        {
          tags: ["Command"],
          covers,
          file: "blocks/command/none.test.ts",
          title: "across a reload",
        },
        {
          tags: ["Commands"],
          covers,
          file: "blocks/command/block.test.ts",
          title: "across a reload",
        },
      ]),
    ).toEqual([
      'blocks/command/block.test.ts has no test or describe titled "no such test"',
      'blocks/command/none.test.ts is not there, which the ledger names for "across a reload"',
      'blocks/command/block.test.ts "across a reload": Commands is no block in the registry',
    ])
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

  /** Each tag's cells that `testCase` covers, run by `runbooks test` alone. */
  const cellsOf = (testCase: TestCase) => {
    const cells: Found = new Map()
    noteFixture(cells, "rb", parsed.document, [testCase], {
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

  it("covers no reading of a form a test leaves empty, and no wait a test doesn't expect", () => {
    expect(cellsOf({ name: "alone", steps: [{ block: "deploy" }] })).toEqual({
      Chapter: ["chapters", "cli"],
      Command: ["chapters", "cli"],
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
