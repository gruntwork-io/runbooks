import { describe, expect, it } from "bun:test"
import type { Field } from "@runbooks/blocks-core/form"
import { readTemplate } from "./linked.ts"

const FIELD: Field = {
  name: "Path",
  type: "string",
  description: "",
  required: false,
  validations: [],
  sensitive: false,
  locked: false,
  hidden: false,
}

describe("a part that reads an output still rendering", () => {
  for (const [name, part] of [
    ["the output alone", "{{ .outputs.src.Label }}"],
    ["a template computed from it", "{{ .outputs.src.Label | lower }}"],
  ] as const)
    it(`counts as sensitive, since nobody knows yet what it holds: ${name}`, () => {
      const read = readTemplate(FIELD, `${part}/live`, {
        field: () => undefined,
        output: () => "rendering",
        render: () => ({ _tag: "Rendered", text: "" }),
      })
      expect(read.parts.map(({ sensitive }) => sensitive)).toEqual([true])
      expect(read.value).toEqual({ _tag: "Rendering" })
    })
})
