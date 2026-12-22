import { describe, expect, it } from "bun:test"
import { Redacted, Schema } from "effect"
import { BlockId, type BlockOutputs, type TaskValues } from "./contract.ts"
import type { FieldValue } from "./form.ts"
import { templateVariables, viewTemplateVariables, withoutSensitiveValues } from "./template.ts"

const blockId = Schema.decodeSync(BlockId)

const valuesOf = (entries: Record<string, FieldValue>): TaskValues =>
  new Map(Object.entries(entries).map(([name, value]) => [name, Redacted.make(value)]))

const outputsOf = (entries: Record<string, Record<string, string>>): BlockOutputs =>
  new Map(
    Object.entries(entries).map(([block, keys]) => [
      blockId(block),
      new Map(Object.entries(keys).map(([key, value]) => [key, Redacted.make(value)])),
    ]),
  )

describe("what a template reads", () => {
  it("is each value at the top level and under `inputs`, and each output under `outputs`; a value named `inputs` or `outputs` hides neither", () => {
    const values = valuesOf({ Name: "edge", outputs: "a field's value", inputs: "another" })
    expect(templateVariables(values, outputsOf({ pr: { title: "Fix" } }))).toEqual({
      Name: "edge",
      inputs: { Name: "edge", outputs: "a field's value", inputs: "another" },
      outputs: { pr: { title: "Fix" } },
    })
  })
})

describe("a render's failure without the run's sensitive values", () => {
  const marked = (
    values: Record<string, FieldValue>,
    outputs: Record<string, Record<string, string>> = {},
    sensitive: {
      readonly values?: ReadonlyArray<string>
      readonly outputs?: Record<string, ReadonlyArray<string>>
    } = {
      values: Object.keys(values),
      outputs: Object.fromEntries(
        Object.entries(outputs).map(([id, keys]) => [id, Object.keys(keys)]),
      ),
    },
  ) => ({
    values: valuesOf(values),
    outputs: outputsOf(outputs),
    sensitive: {
      values: new Set(sensitive.values),
      outputs: new Map(
        Object.entries(sensitive.outputs ?? {}).map(([id, keys]) => [blockId(id), new Set(keys)]),
      ),
    },
  })

  it("redacts each sensitive value and output, and keeps each plain one, one of one letter and one inside a path too", () => {
    expect(
      withoutSensitiveValues(
        "open subs/nocfg/boilerplate.yml: s3cret-t0ken, acct-s3cret in us-east-1 refused",
        marked(
          { Token: "s3cret-t0ken", Kind: "nocfg", Letter: "e" },
          { account: { token: "acct-s3cret", region: "us-east-1" } },
          { values: ["Token"], outputs: { account: ["token"] } },
        ),
      ),
    ).toBe("open subs/nocfg/boilerplate.yml: <redacted>, <redacted> in us-east-1 refused")
  })

  it("redacts a sensitive value of one character wherever it appears, inside a word too", () => {
    expect(
      withoutSensitiveValues(
        "the pin q is not unique",
        marked({ Pin: "q" }, {}, { values: ["Pin"] }),
      ),
    ).toBe("the pin <redacted> is not uni<redacted>ue")
  })

  it("keeps an output's mark to its own block and key, apart from a value of the same name", () => {
    expect(
      withoutSensitiveValues(
        "plain-v4lue a-s3cret b-pl4in c-pl4in",
        marked(
          { token: "plain-v4lue" },
          { a: { token: "a-s3cret" }, b: { token: "b-pl4in" }, c: { key: "c-pl4in" } },
          { values: ["key"], outputs: { a: ["token"], b: ["key"] } },
        ),
      ),
    ).toBe("plain-v4lue <redacted> b-pl4in c-pl4in")
  })

  it("redacts a value as Go's strconv.Quote writes it, each rune it escapes escaped", () => {
    const note = "n o\u200bt\u{e0001}e\u001b\u0007\b\f\v\r\t\u{1f600}é w"
    expect(
      withoutSensitiveValues(
        [
          'strconv.ParseFloat: parsing "pa\\"ss\\\\w0rd": invalid syntax',
          'strconv.Atoi: parsing "n\\u00a0o\\u200bt\\U000e0001e\\x1b\\a\\b\\f\\v\\r\\t\u{1f600}é w": invalid syntax',
        ].join("\n"),
        marked({ Password: 'pa"ss\\w0rd', Note: note }),
      ),
    ).toBe(
      [
        'strconv.ParseFloat: parsing "<redacted>": invalid syntax',
        'strconv.Atoi: parsing "<redacted>": invalid syntax',
      ].join("\n"),
    )
  })

  it("redacts the texts in a number, a bool, a list and a map, a map's keys too", () => {
    expect(
      withoutSensitiveValues(
        "1234567 false [zone-1a-x] map[owner-k3y:alice-v4l]",
        marked({
          Count: 1234567,
          Enabled: false,
          Zones: ["zone-1a-x"],
          Tags: { "owner-k3y": "alice-v4l" },
        }),
      ),
    ).toBe("<redacted> <redacted> [<redacted>] map[<redacted>:<redacted>]")
  })

  it("redacts all of two values that overlap, or of one that holds another, and a value each time it appears", () => {
    expect(
      withoutSensitiveValues(
        "edge-vpc-main, s3cret-t0ken, ab-ab-ab, ab-ab",
        marked(
          { Name: "edge-vpc", Suffix: "vpc-main", Prefix: "s3cret", Pair: "ab-ab" },
          { account: { token: "s3cret-t0ken" } },
        ),
      ),
    ).toBe("<redacted>, <redacted>, <redacted>, <redacted>")
  })

  it("redacts a sensitive value inside a plain one, and keeps the plain one's own text", () => {
    expect(
      withoutSensitiveValues(
        "edge-s3cret-vpc",
        marked({ Name: "edge-s3cret-vpc", Secret: "s3cret" }, {}, { values: ["Secret"] }),
      ),
    ).toBe("edge-<redacted>-vpc")
  })

  it("leaves a message with none of them as it is, an empty value redacting nothing", () => {
    const message = 'template: :1:3: executing "" at <.inputs.Nme>: map has no entry for key "Nme"'
    expect(withoutSensitiveValues(message, marked({ Empty: "" }))).toBe(message)
    expect(withoutSensitiveValues(message, marked({}))).toBe(message)
  })
})

describe("a field or block named `__proto__`", () => {
  it("is a key of what a run's template and a view's template read", () => {
    const run = templateVariables(
      valuesOf({ ["__proto__"]: "a value" }),
      outputsOf({ ["__proto__"]: { title: "Fix" } }),
    )
    const view = viewTemplateVariables({
      values: new Map([["__proto__", "a value"]]),
      outputs: new Map([[blockId("__proto__"), new Map([["title", "Fix"]])]]),
    })
    for (const variables of [run, view]) {
      expect(Object.keys(variables)).toEqual(["__proto__", "inputs", "outputs"])
      expect(Object.entries(variables["inputs"] as object)).toEqual([["__proto__", "a value"]])
      expect(Object.entries(variables["outputs"] as object)).toEqual([
        ["__proto__", { title: "Fix" }],
      ])
    }
  })
})
