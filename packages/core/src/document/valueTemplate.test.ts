import { describe, expect, it } from "bun:test"
import { Redacted, Result, Schema } from "effect"
import { BlockId, type BlockOutputs } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import {
  type ActionSpan,
  actionSpans,
  blankConstants,
  renderValueTemplate,
  type ValueSources,
} from "./valueTemplate.ts"

const blockId = Schema.decodeSync(BlockId)

const outputs = (byBlock: Record<string, Record<string, string>>): BlockOutputs =>
  new Map(
    Object.entries(byBlock).map(([block, keys]) => [
      blockId(block),
      new Map(Object.entries(keys).map(([key, value]) => [key, Redacted.make(value)])),
    ]),
  )

/** The sources a task reads, each value redacted as the engine hands it over. */
const sources = (
  values: Readonly<Record<string, FieldValue>> = {},
  given: BlockOutputs = new Map(),
): ValueSources => ({
  values: new Map(Object.entries(values).map(([name, value]) => [name, Redacted.make(value)])),
  outputs: given,
})

const rendered = (template: string, from: ValueSources = sources()): string => {
  const result = renderValueTemplate(template, from)
  if (Result.isFailure(result)) throw new Error(result.failure.message)
  return Redacted.value(result.success)
}

const refused = (template: string, from: ValueSources = sources()) => {
  const result = renderValueTemplate(template, from)
  if (Result.isSuccess(result)) throw new Error(`rendered: ${Redacted.value(result.success)}`)
  return result.failure
}

describe("a value template", () => {
  it("fills in each reference with its value's text, the rest as written", () => {
    const from = sources(
      { region: "eu-west-1", n: 3, on: false, list: ["a", "b"], tags: { env: "prod" } },
      outputs({ "make-it": { k: "it's $(x)" } }),
    )
    expect(
      rendered(
        "{{ .inputs.region }}/{{.inputs.n}}/{{ .inputs.on }}/{{ .inputs.list }}/{{ .inputs.tags.env }}/{{ .outputs.make-it.k }}",
        from,
      ),
    ).toBe(`eu-west-1/3/false/["a","b"]/prod/it's $(x)`)
  })

  it("is held redacted", () => {
    const result = renderValueTemplate("{{ .inputs.v }}", sources({ v: "x" }))
    expect(Result.isSuccess(result) && Redacted.isRedacted(result.success)).toBe(true)
  })

  it("keeps a string constant's text, drops a comment, and trims beside `{{-` and `-}}`", () => {
    expect(
      rendered(
        '--format {{`{{.Names}}`}} {{ "{{" }} {{ "}}" }}\n{{/* gone */}}a  {{- .inputs.v -}}  b',
        sources({ v: "x" }),
      ),
    ).toBe("--format {{.Names}} {{ }}\naxb")
  })

  it("leaves text with no `{{` as written", () => {
    expect(rendered("plain } { text")).toBe("plain } { text")
  })
})

describe("a value template refused, where its problem starts", () => {
  it.each([
    ["a condition", "x {{ if .inputs.v }}y{{ end }}"],
    ["a pipe", "x {{ .inputs.v | upper }}"],
    ["a function", 'x {{ eq .inputs.v "y" }}'],
    ["text for another tool", "x {{.Names}}"],
  ])("%s", (_, template) => {
    const problem = refused(template, sources({ v: "y" }))
    expect(problem.at).toBe(2)
    expect(problem.message).toContain("is not a value Runbooks can insert")
  })

  it("quotes nothing of the action it refuses, which may hold a secret, and says where it starts", () => {
    for (const template of [
      "x {{ printf \"%s\" `fake-secret-7f3a` 'k' }}",
      "x {{fake-secret-7f3a}}",
      "x {{ fake-secret-7f3a | upper }}",
    ]) {
      const { message } = refused(template)
      expect(message).toStartWith("The `{{ }}` at character 3 is not a value")
      expect(message).not.toContain("fake-secret-7f3a")
    }
  })

  it("another tool's `{{ }}`, saying how to write `{{` as text", () => {
    expect(refused("x {{.Names}}").message).toContain('To write `{{` as text, write `{{ "{{" }}`.')
  })

  it("a name an object has but no form gives, such as `constructor`", () => {
    expect(refused("{{ .inputs.constructor }}", sources({ v: "y" })).message).toContain(
      "names no field",
    )
    expect(
      refused("{{ .inputs.tags.constructor }}", sources({ tags: { env: "prod" } })).message,
    ).toContain("names no field")
  })

  it("a `{{` never closed, even by a `}}` inside a string constant", () => {
    expect(refused('x {{ "}}"')).toEqual({ at: 2, message: "A `{{` is not closed with `}}`." })
    expect(refused("x {{ .inputs.v").at).toBe(2)
  })

  it("a field no form the block reads has, or an output its block has not given", () => {
    expect(refused("x {{ .inputs.missing }}", sources({ v: "y" }))).toEqual({
      at: 2,
      message:
        "`{{ .inputs.missing }}` names no field of the forms this block reads (its `inputsId` forms and its own).",
    })
    expect(
      refused("{{ .inputs.tags.nope }}", sources({ tags: { env: "prod" } })).message,
    ).toContain("names no field")
    expect(refused("{{ .outputs.s.other }}", sources({}, outputs({ s: { k: "y" } })))).toEqual({
      at: 0,
      message: "`{{ .outputs.s.other }}` names an output block s has not given.",
    })
  })
})

describe("the actions of a template", () => {
  it("are found with one pass over a text where no `}}` follows a `{{`, as a title is read at open", () => {
    // 160 KB of `{{`: each one scanned the rest of the text for a `}}`, about 40 s.
    const text = "{{".repeat(80_000)
    const began = performance.now()
    const found = [...actionSpans(text)]
    const millis = performance.now() - began
    expect(found).toHaveLength(80_000)
    expect(found.every((span) => span._tag === "Unclosed")).toBe(true)
    // Far above what it takes, and far below what it took.
    expect(millis).toBeLessThan(2_000)
  })

  it("end at the first `}}` outside a string constant, with a `{{` before it left unclosed", () => {
    expect([...actionSpans('{{ "x" {{ .a }}')].map((span) => span._tag)).toEqual(["Action"])
    expect([...actionSpans("{{ {{ .a }}")].map((span) => span._tag)).toEqual(["Action"])
    expect([...actionSpans("{{ .a }} {{ .b")].map((span) => span._tag)).toEqual([
      "Action",
      "Unclosed",
    ])
  })
})

describe("the last action of a template", () => {
  it("is found when it is empty, its `}}` the last in the text", () => {
    const empty = (start: number): ActionSpan => ({
      _tag: "Action",
      start,
      codeStart: start + 2,
      codeEnd: start + 2,
      end: start + 4,
      trimBefore: false,
      trimAfter: false,
    })
    expect([...actionSpans("{{}}")]).toEqual([empty(0)])
    expect([...actionSpans("text {{}}")]).toEqual([empty(5)])
    expect([...actionSpans("{{ .a }} {{}}")].map((span) => [span._tag, span.start])).toEqual([
      ["Action", 0],
      ["Action", 9],
    ])
  })
})

describe("a template's code with its constants blanked", () => {
  it("keeps its length and blanks each string and character constant, quotes included", () => {
    const code = "printf \"%s }}\" .a `.b` 'c' .d"
    expect(blankConstants(code)).toBe(
      "printf " + " ".repeat(7) + " .a " + " ".repeat(4) + " " + " ".repeat(3) + " .d",
    )
    expect(blankConstants(code)).toHaveLength(code.length)
  })

  it("blanks the rest after a constant left open", () => {
    expect(blankConstants('.a "b .c')).toBe(".a " + " ".repeat(5))
  })
})
