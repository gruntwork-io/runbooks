import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { MASK } from "@runbooks/core/domain/exec/outputValues"
import * as registry from "./index.ts"

const credentialBlocks = Object.keys(registry).flatMap((tag) =>
  blocksOf(registry, tag).flatMap((block) => (block.class === "credential" ? [block] : [])),
)

const stringProps = (props: Schema.Top): ReadonlyArray<string> => {
  const { schema } = Schema.toJsonSchemaDocument(props)
  const fields = "properties" in schema ? schema.properties : undefined
  return Object.entries(fields ?? {}).flatMap(([prop, field]) =>
    typeof field === "object" && field !== null && "type" in field && field.type === "string"
      ? [prop]
      : [],
  )
}

describe("a credential block's request, given props where a prop that read a sensitive value holds <redacted>", () => {
  it("has a credential block to hold to it", () => {
    expect(credentialBlocks.length).toBeGreaterThan(0)
  })

  for (const block of credentialBlocks) {
    describe(block.name, () => {
      const props = stringProps(block.props)

      it("takes <redacted> in each string prop, alone, without throwing", () => {
        expect(props.length).toBeGreaterThan(0)
        for (const prop of props) {
          expect(() => block.request({ [prop]: MASK } as never)).not.toThrow()
        }
      })

      it("takes <redacted> in every string prop at once, without throwing", () => {
        const all = Object.fromEntries(props.map((prop) => [prop, MASK]))
        expect(() => block.request(all as never)).not.toThrow()
      })
    })
  }
})
