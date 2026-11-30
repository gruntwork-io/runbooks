import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Result, Schema, Stream } from "effect"
import * as registry from "@runbooks/blocks"
import { defineTask } from "@runbooks/blocks-core/contract"
import { isAlias } from "@runbooks/blocks-core/registry"
import { docsMessage, docsProblems } from "./coverage.ts"
import { folderOf, propRows, propsTable } from "./props-table.ts"

/** A task, as Command is, with one prop. */
const deploy = defineTask({
  name: "Deploy",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    script: Schema.String.annotate({ description: "The script it runs." }),
  }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
  plugins: [],
})

const ship = { name: "Ship", since: "0.1.0", of: "Deploy", locked: { script: "ship.sh" } }

/** Deploy's table as `just props-tables` writes it. */
const TABLE = (() => {
  const rows = propRows({ Deploy: deploy }, "Deploy")
  if (Result.isFailure(rows)) throw new Error(JSON.stringify(rows.failure))
  return propsTable(rows.success)
})()

/** A page that names Ship and holds `table` under its Props heading. */
const pageHolding = (table: string) =>
  `# Deploy\n\nWrite \`<Ship>\` to deploy with ship.sh.\n\n## Props\n\n${table}\n\n## Testing\n`

const NONE: ReadonlySet<string> = new Set()

describe("docsProblems", () => {
  it("finds none when each block has a page holding its table, and each alias is named on its block's page", () => {
    expect(docsProblems({ Deploy: deploy, Ship: ship }, () => pageHolding(TABLE), NONE)).toEqual([])
  })

  it("names a block with no page", () => {
    expect(docsProblems({ Deploy: deploy }, () => undefined, NONE)).toEqual([
      { kind: "noPage", tag: "Deploy", page: "deploy/docs.mdx" },
    ])
  })

  it("names a page whose table is not the one the schema gives, as when a description changed", () => {
    const stale = TABLE.replace("The script it runs.", "The script.")
    expect(docsProblems({ Deploy: deploy }, () => pageHolding(stale), NONE)).toEqual([
      { kind: "staleTable", tag: "Deploy", page: "deploy/docs.mdx" },
    ])
  })

  it("names a page with no table, or its markers out of order", () => {
    const [start, end] = [TABLE.split("\n")[0]!, TABLE.split("\n").at(-1)!]
    expect(docsProblems({ Deploy: deploy }, () => pageHolding(""), NONE)).toEqual([
      { kind: "noTable", tag: "Deploy", page: "deploy/docs.mdx" },
    ])
    expect(docsProblems({ Deploy: deploy }, () => pageHolding(`${end}\n${start}`), NONE)).toEqual([
      { kind: "malformedTable", tag: "Deploy", page: "deploy/docs.mdx" },
    ])
  })

  it("names an alias its block's page doesn't name", () => {
    expect(
      docsProblems({ Deploy: deploy, Ship: ship }, () => `# Deploy\n\n${TABLE}\n`, NONE),
    ).toEqual([{ kind: "aliasNotNamed", tag: "Ship", page: "deploy/docs.mdx" }])
  })

  it("passes over the table of a block not yet generated, until its page has one, and names an exemption no tag has", () => {
    const exempt = new Set(["Deploy", "Gone"])
    expect(docsProblems({ Deploy: deploy }, () => pageHolding(""), exempt)).toEqual([
      { kind: "unknownExemption", tag: "Gone" },
    ])
    expect(docsProblems({ Deploy: deploy }, () => pageHolding(TABLE), new Set(["Deploy"]))).toEqual(
      [{ kind: "exemptButGenerated", tag: "Deploy", page: "deploy/docs.mdx" }],
    )
    expect(docsProblems({ Deploy: deploy }, () => undefined, new Set(["Deploy"]))).toEqual([
      { kind: "noPage", tag: "Deploy", page: "deploy/docs.mdx" },
    ])
  })

  it("names the props the generator refuses, for a block whose page has a table", () => {
    const bare = defineTask({ ...deploy, props: Schema.Struct({ script: Schema.String }) })
    expect(docsProblems({ Deploy: bare }, () => pageHolding(TABLE), NONE)).toEqual([
      { kind: "props", problem: { kind: "noDescription", tag: "Deploy", prop: "script" } },
    ])
  })
})

const BLOCKS = path.join(import.meta.dir, "..", "..", "blocks")

/**
 * The tags whose pages still have the hand-written props list, not the
 * generated table. Only shrinks: a tag whose page gets its table must leave
 * it (`exemptButGenerated`), and a new block's page needs its table.
 */
const NOT_YET_GENERATED: ReadonlySet<string> = new Set([
  "Admonition",
  "AzureAuth",
  "Chapter",
  "DirPicker",
  "GitAuth",
  "GitClone",
  "GitPullRequest",
  "GoogleAuth",
  "Iframe",
  "Inputs",
  "Prerequisites",
  "ShowWhen",
  "Template",
  "TemplateInline",
])

/** A page's text under blocks/, or undefined when there is none. */
const read = (at: string) => {
  const file = path.join(BLOCKS, at)
  return existsSync(file) ? readFileSync(file, "utf8") : undefined
}

describe("the docs of every block in the registry", () => {
  it("are a page per block, holding the props table its schema gives, which names the block's aliases", () => {
    expect(docsProblems(registry, read, NOT_YET_GENERATED).map(docsMessage)).toEqual([])
  })

  // The loop reaches every block: without its page, or with its table
  // changed, each one fails.
  const blocks = Object.entries(registry).flatMap(([tag, entry]) =>
    isAlias(entry) ? [] : [{ tag, page: `${folderOf(entry.name)}/docs.mdx` }],
  )

  it("finds each block's page missing", () => {
    for (const { tag, page } of blocks)
      expect(
        docsProblems(registry, (at) => (at === page ? undefined : read(at)), NOT_YET_GENERATED),
      ).toContainEqual({ kind: "noPage", tag, page })
  })

  it("finds each generated table stale", () => {
    const generated = blocks.filter(({ tag }) => !NOT_YET_GENERATED.has(tag))
    expect(generated.length).toBeGreaterThan(0)
    for (const { tag, page } of generated)
      expect(
        docsProblems(
          registry,
          (at) =>
            at === page
              ? read(at)!.replace("**Shown**: the block", "**Shown**: a block")
              : read(at),
          NOT_YET_GENERATED,
        ),
      ).toEqual([{ kind: "staleTable", tag, page }])
  })
})
