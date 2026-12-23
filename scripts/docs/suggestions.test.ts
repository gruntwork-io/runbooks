import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import * as registry from "@runbooks/blocks"
import { SUGGEST_PRINCIPAL } from "@runbooks/blocks-core/form"
import { blocksOf, folderOf, isAlias, suggestsOf } from "@runbooks/blocks-core/registry"

const ROOT = path.resolve(import.meta.dirname, "../..")
const FORMS_PAGE = "docs/src/content/docs/authoring/boilerplate.mdx"

interface Row {
  readonly from: string
  readonly lists: boolean
  readonly starts: string
}

const rowsOn = (page: string): ReadonlyArray<Row> => {
  const file = path.join(ROOT, page)
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  return [...text.matchAll(/^\| `([a-z]+\/[a-z]+)` \|([^|\n]*)\|([^|\n]*)\|$/gmu)].map(
    ([, from = "", suggests = "", starts = ""]) => ({
      from,
      lists: suggests.trim() !== "",
      starts: starts.trim(),
    }),
  )
}

const signIns = Object.keys(registry)
  .filter((tag) => !isAlias(registry[tag as keyof typeof registry]))
  .flatMap((tag) => blocksOf(registry, tag))
  .flatMap((block) => {
    const suggests = suggestsOf(block, {})
    return block.class !== "credential" || suggests === undefined ? [] : [{ block, suggests }]
  })

const offered = signIns.map(({ block, suggests: { lists, principal } }) => ({
  page: `blocks/${folderOf(block.name)}/docs.mdx`,
  rows: [
    ...Object.entries(lists).map(([list, { current }]) => ({
      from: `${block.provider}/${list}`,
      lists: true,
      outputs: [...new Set([current?.id, current?.name])].filter((name) => name !== undefined),
    })),
    ...(principal === undefined
      ? []
      : [{ from: `${block.provider}/${SUGGEST_PRINCIPAL}`, lists: false, outputs: [principal] }]),
  ],
}))

describe("the docs on `x-suggest`", () => {
  it("name on a sign-in block's page each list it offers, and the outputs a field starts with", () => {
    expect(offered.length).toBeGreaterThan(0)
    for (const { page, rows } of offered)
      expect({
        page,
        rows: rowsOn(page).map(({ from, lists, starts }) => ({
          from,
          lists,
          outputs: [...starts.matchAll(/`([A-Z][A-Z0-9_]+)`/gu)].map(([, name]) => name),
        })),
      }).toEqual({ page, rows })
  })

  it("name on the forms' page every sign-in block's lists, and which of them a field can start with", () => {
    const byFrom = (a: { readonly from: string }, b: { readonly from: string }) =>
      a.from.localeCompare(b.from)
    expect(
      rowsOn(FORMS_PAGE)
        .map(({ from, lists, starts }) => ({ from, lists, starts: starts !== "" }))
        .sort(byFrom),
    ).toEqual(
      offered
        .flatMap(({ rows }) =>
          rows.map(({ from, lists, outputs }) => ({ from, lists, starts: outputs.length > 0 })),
        )
        .sort(byFrom),
    )
  })
})
