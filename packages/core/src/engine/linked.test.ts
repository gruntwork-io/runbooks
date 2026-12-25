import { describe, expect, it } from "bun:test"
import type { Field } from "@runbooks/blocks-core/form"
import { linkedValue, readTemplate } from "./linked.ts"

const COMMON = {
  name: "Path",
  description: "",
  required: false,
  validations: [],
  sensitive: false,
  locked: false,
  hidden: false,
}

const FIELD: Field = { ...COMMON, type: "string" }

describe("an output that holds a number too large for a double", () => {
  const cases: ReadonlyArray<readonly [Field, string]> = [
    [{ ...COMMON, type: "int" }, "9".repeat(400)],
    [{ ...COMMON, type: "float" }, "1e999"],
    [{ ...COMMON, type: "list" }, "[1e999]"],
    [{ ...COMMON, type: "map" }, '{"a":1e999}'],
  ]
  for (const [field, output] of cases)
    it(`stays text in a field of type ${field.type}, which that field refuses`, () => {
      const given = { sensitive: false, value: output } as const
      const read = linkedValue(field, "{{ .outputs.src.big }}", {
        field: () => undefined,
        output: () => given,
        render: () => ({ _tag: "Rendered", text: "" }),
      })
      expect(read).toMatchObject({ _tag: "Ready", value: given })
    })
})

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
