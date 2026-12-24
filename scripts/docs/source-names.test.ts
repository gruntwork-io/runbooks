import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import * as registry from "@runbooks/blocks"
import type { NestedReference } from "@runbooks/blocks-core/contract"
import { folderOf, isAlias, type Entry } from "@runbooks/blocks-core/registry"

const BLOCKS = path.join(import.meta.dirname, "..", "..", "blocks")

const needing = Object.entries(registry as unknown as { readonly [tag: string]: Entry }).flatMap(
  ([tag, block]) => {
    if (isAlias(block) || !("references" in block)) return []
    const sets = Object.values(
      block.references as { readonly [prop: string]: string | NestedReference<unknown, unknown> },
    ).flatMap((reference) => {
      if (typeof reference === "string" || reference.needsOneOf === undefined) return []
      const props = Schema.decodeUnknownSync(block.props as Schema.Codec<unknown, unknown>)({
        title: "Sign in",
      })
      return reference.needsOneOf(props)
    })
    return sets.length === 0 ? [] : [{ tag, names: [...new Set(sets.flat())] }]
  },
)

const sectionOf = (page: string): string =>
  page.split(/^### A source must run$/m)[1]?.split(/^#{1,3} /m)[0] ?? ""

describe("a block that needs outputs of the block its source names", () => {
  it("is every sign-in block", () => {
    expect(needing.map(({ tag }) => tag)).toEqual(
      expect.arrayContaining(["AwsAuth", "AzureAuth", "GitAuth", "GoogleAuth"]),
    )
  })

  it.each(needing)('names them all under "A source must run" on $tag\'s page', ({ tag, names }) => {
    const section = sectionOf(readFileSync(path.join(BLOCKS, folderOf(tag), "docs.mdx"), "utf8"))
    const missing = names.filter((name) => !section.includes(`\`${name}\``))

    expect({ tag, missing }).toEqual({ tag, missing: [] })
  })
})
