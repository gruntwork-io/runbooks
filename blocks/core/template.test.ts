import { describe, expect, it } from "bun:test"
import { Redacted, Schema } from "effect"
import { BlockId, type BlockOutputs, type TaskValues } from "./contract.ts"
import type { FieldValue } from "./form.ts"
import { templateVariables, withoutTexts, withoutValues } from "./template.ts"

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

describe("a render's failure without the run's values", () => {
  const none = valuesOf({})
  const noOutputs = outputsOf({})

  it("redacts each value and each output as given, a sensitive one or not", () => {
    expect(
      withoutValues(
        "error calling fail: edge and s3cret-t0ken",
        valuesOf({ Name: "edge" }),
        outputsOf({ account: { token: "s3cret-t0ken" } }),
      ),
    ).toBe("error calling fail: <redacted> and <redacted>")
  })

  it("redacts a value as Go's strconv.Quote writes it, each rune it escapes escaped", () => {
    const note = "n o\u200bt\u{e0001}e\u001b\u0007\b\f\v\r\t\u{1f600}é w"
    expect(
      withoutValues(
        [
          'strconv.ParseFloat: parsing "pa\\"ss\\\\w0rd": invalid syntax',
          'strconv.Atoi: parsing "n\\u00a0o\\u200bt\\U000e0001e\\x1b\\a\\b\\f\\v\\r\\t\u{1f600}é w": invalid syntax',
        ].join("\n"),
        valuesOf({ Password: 'pa"ss\\w0rd', Note: note }),
        noOutputs,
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
      withoutValues(
        "1234567 false [zone-1a-x] map[owner-k3y:alice-v4l]",
        valuesOf({
          Count: 1234567,
          Enabled: false,
          Zones: ["zone-1a-x"],
          Tags: { "owner-k3y": "alice-v4l" },
        }),
        noOutputs,
      ),
    ).toBe("<redacted> <redacted> [<redacted>] map[<redacted>:<redacted>]")
  })

  it("redacts all of two values that overlap, or of one that holds another, and a value each time it appears", () => {
    expect(
      withoutValues(
        "edge-vpc-main, s3cret-t0ken, ab-ab-ab, ab-ab",
        valuesOf({ Name: "edge-vpc", Suffix: "vpc-main", Prefix: "s3cret", Pair: "ab-ab" }),
        outputsOf({ account: { token: "s3cret-t0ken" } }),
      ),
    ).toBe("<redacted>, <redacted>, <redacted>, <redacted>")
  })

  it("leaves a message with none of them as it is, an empty value redacting nothing", () => {
    const message = 'template: :1:3: executing "" at <.inputs.Nme>: map has no entry for key "Nme"'
    expect(withoutValues(message, valuesOf({ Empty: "" }), noOutputs)).toBe(message)
    expect(withoutValues(message, none, noOutputs)).toBe(message)
  })
})

describe("a text without the texts given", () => {
  it("shows each place a text appears as <redacted>, one for texts that overlap, hold one another or touch", () => {
    expect(
      withoutTexts("/out/S3CRET-tok/x-S3CRET-tokS3CRET-tok.txt, edge-vpc-main", [
        "S3CRET-tok",
        "edge-vpc",
        "vpc-main",
        "CRET",
      ]),
    ).toBe("/out/<redacted>/x-<redacted>.txt, <redacted>")
  })

  it("matches each text only as it is given, so a quoted form stays, and takes any iterable", () => {
    const message = 'parsing "pa\\"ss": pa"ss'
    expect(withoutTexts(message, ['pa"ss'])).toBe('parsing "pa\\"ss": <redacted>')
    expect(withoutTexts(message, new Set(['pa"ss', 'pa"ss']))).toBe('parsing "pa\\"ss": <redacted>')
  })

  it("leaves the text as it is given no text, an empty one, or one it doesn't hold", () => {
    const message = "/work/generated/main.tf"
    expect([[], [""], ["absent"]].map((texts) => withoutTexts(message, texts))).toEqual([
      message,
      message,
      message,
    ])
  })
})
