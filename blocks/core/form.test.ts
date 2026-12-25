import { describe, expect, expectTypeOf, it } from "bun:test"
import { Cause, Exit, Option, Schema } from "effect"
import {
  emptyValueOf,
  Field,
  FieldType,
  FieldValue,
  isTemplateTrue,
  LengthRule,
  MAX_PATTERN_CHARS,
  MAX_VALUE_DEPTH,
  PatternText,
  regexRule,
  Validation,
} from "./form.ts"

function nested(depth: number, leaf: FieldValue = "x", inMaps = false): FieldValue {
  let value = leaf
  for (let level = 0; level < depth; level++) value = inMaps ? { k: value } : [value]
  return value
}

const decode = Schema.decodeUnknownExit(FieldValue)

function refusal(exit: Exit.Exit<unknown, Schema.SchemaError>): string {
  if (Exit.isSuccess(exit)) return "decoded"
  if (Cause.hasDies(exit.cause)) return `died: ${String(Cause.squash(exit.cause))}`
  return String(Cause.squash(exit.cause))
}

describe("FieldValue", () => {
  it("takes lists and maps nested as deep as MAX_VALUE_DEPTH, and a form's own values", () => {
    expect(MAX_VALUE_DEPTH).toBe(32)
    for (const inMaps of [false, true]) {
      const value = nested(MAX_VALUE_DEPTH, 1, inMaps)
      expect(Schema.decodeUnknownSync(FieldValue)(value)).toEqual(value)
    }
    const entries = { dev: { email: "dev@example.com", id: "111" }, tags: ["a", true, 2] }
    expect(Schema.decodeUnknownSync(FieldValue)(entries)).toEqual(entries)
  })

  it("takes a map of entries, each a map of values: the three levels a form's own values nest", () => {
    const value = { dev: { tags: { env: "prod" } }, ops: { tags: { env: "stage" } } }
    expect(Schema.decodeUnknownSync(FieldValue)(value)).toEqual(value)
  })

  it("refuses one level more, in a list or a map, quoting none of the value", () => {
    for (const inMaps of [false, true]) {
      const message = refusal(decode(nested(MAX_VALUE_DEPTH + 1, "fake-secret-d33p", inMaps)))
      expect(message).toContain(`Expected a value nested at most ${MAX_VALUE_DEPTH} levels deep`)
      expect(message).not.toContain("fake-secret-d33p")
    }
  })

  it("refuses a value nested 10,000 deep as a schema error, not a defect, naming where it is", () => {
    const Values = Schema.toCodecJson(Schema.Record(Schema.String, FieldValue))
    const message = refusal(Schema.decodeUnknownExit(Values)({ token: nested(10_000) }))
    expect(message).toContain(`Expected a value nested at most ${MAX_VALUE_DEPTH} levels deep`)
    expect(message).toContain('at ["token"]')
  })

  it("refuses a number JSON has no text for, alone or nested", () => {
    for (const value of [Infinity, -Infinity, NaN, [1, Infinity], { a: { b: NaN } }])
      expect(refusal(decode(value))).toContain("Expected a finite number")
  })

  it("refuses null, and an array or object holding a value of no known kind, once its depth is in bounds", () => {
    for (const value of [null, [1, null], { a: undefined }])
      expect(refusal(decode(value))).toContain(
        "Expected string | number | boolean | array | object",
      )
  })
})

const COMMON = {
  name: "PRDescription",
  description: "The pull request's description.",
  required: false,
  validations: [],
  sensitive: false,
  locked: false,
  hidden: false,
} as const

const strict = (schema: Schema.Codec<unknown, unknown>, value: unknown) =>
  refusal(Schema.decodeUnknownExit(schema)(value, { onExcessProperty: "error" }))

describe("Field", () => {
  it("has a member for each type, and each type carries only what it uses", () => {
    expectTypeOf<Field["type"]>().toEqualTypeOf<FieldType>()
    expect(strict(Field, { ...COMMON, type: "string", multiline: true })).toBe("decoded")
    expect(
      strict(Field, {
        ...COMMON,
        type: "enum",
        options: { _tag: "Listed", values: ["a"] },
        multiline: true,
      }),
    ).toContain('at ["multiline"]')
    expect(
      strict(Field, { ...COMMON, type: "int", options: { _tag: "Listed", values: ["a"] } }),
    ).not.toBe("decoded")
    expect(strict(Field, { ...COMMON, type: "list", schema: { "0": "string" } })).not.toBe(
      "decoded",
    )
    expect(
      strict(Field, { ...COMMON, type: "map", items: { _tag: "Tuple", schema: { a: "int" } } }),
    ).not.toBe("decoded")
    const field: Field = {
      ...COMMON,
      type: "enum",
      options: { _tag: "Listed", values: ["a"] },
      // @ts-expect-error: only a string is multiline.
      multiline: true,
    }
    expect(field.type).toBe("enum")
  })

  it("takes multiline as true, or absent for one line: false is the same as absent, so it is never written", () => {
    const decoded = Schema.decodeUnknownSync(Field)({ ...COMMON, type: "string", multiline: true })
    expect(decoded.type === "string" && decoded.multiline).toBe(true)
    expect(Schema.decodeUnknownSync(Field)({ ...COMMON, type: "string" })).not.toHaveProperty(
      "multiline",
    )
    expect(strict(Field, { ...COMMON, type: "string", multiline: false })).not.toBe("decoded")
  })

  it("takes markdown on a string as true, or absent: false is the same as absent, so it is never written, and no other type has it", () => {
    const decoded = Schema.decodeUnknownSync(Field)({
      ...COMMON,
      type: "string",
      multiline: true,
      markdown: true,
    })
    expect(decoded.type === "string" && decoded.markdown).toBe(true)
    expect(
      Schema.decodeUnknownSync(Field)({ ...COMMON, type: "string", multiline: true }),
    ).not.toHaveProperty("markdown")
    expect(strict(Field, { ...COMMON, type: "string", markdown: false })).not.toBe("decoded")
    expect(
      strict(Field, {
        ...COMMON,
        type: "enum",
        options: { _tag: "Listed", values: ["a"] },
        markdown: true,
      }),
    ).toContain('at ["markdown"]')
  })

  it("refuses markdown without multiline, which a one-line box has no preview of", () => {
    expect(strict(Field, { ...COMMON, type: "string", markdown: true })).not.toBe("decoded")
    expect(strict(Field, { ...COMMON, type: "string", multiline: true, markdown: true })).toBe(
      "decoded",
    )
  })

  it("refuses markdown on a sensitive field, whose preview would show its value in clear", () => {
    expect(
      strict(Field, {
        ...COMMON,
        type: "string",
        sensitive: true,
        multiline: true,
        markdown: true,
      }),
    ).not.toBe("decoded")
    expect(strict(Field, { ...COMMON, type: "string", sensitive: true, multiline: true })).toBe(
      "decoded",
    )
  })

  it("has no markdown field of one line or a secret, in the type as in the decode", () => {
    // @ts-expect-error: a one-line box has no preview, so markdown needs multiline.
    const oneLine: Field = { ...COMMON, type: "string", markdown: true }
    const secret: Field = {
      ...COMMON,
      type: "string",
      sensitive: true,
      multiline: true,
      // @ts-expect-error: a preview draws the value in clear, so markdown is never sensitive.
      markdown: true,
    }
    const markdown: Field = { ...COMMON, type: "string", multiline: true, markdown: true }
    expect([oneLine.type, secret.type, markdown.type]).toEqual(["string", "string", "string"])
  })

  it("takes a suggest on a string or a list, and on no markdown field or other type, in the type as in the decode", () => {
    const suggest = { provider: "aws", list: "region", value: "id" } as const
    expect(strict(Field, { ...COMMON, type: "string", suggest })).toBe("decoded")
    expect(strict(Field, { ...COMMON, type: "list", suggest })).toBe("decoded")
    expect(
      strict(Field, { ...COMMON, type: "string", multiline: true, markdown: true, suggest }),
    ).not.toBe("decoded")
    const listed = { _tag: "Listed", values: ["a"] }
    expect(
      [
        { type: "int" },
        { type: "float" },
        { type: "bool" },
        { type: "map" },
        { type: "enum", options: listed },
      ].map((typed) => strict(Field, { ...COMMON, ...typed, suggest })),
    ).toEqual(Array.from({ length: 5 }, () => expect.stringContaining('at ["suggest"]')))
    const markdown: Field = {
      ...COMMON,
      type: "string",
      multiline: true,
      markdown: true,
      // @ts-expect-error: a markdown field is the person's own prose, which no sign-in suggests.
      suggest,
    }
    expect(markdown.type).toBe("string")
  })

  it("gives an enum options, written out with at least one, or from an output", () => {
    expect(strict(Field, { ...COMMON, type: "enum" })).toContain('at ["options"]')
    expect(
      strict(Field, { ...COMMON, type: "enum", options: { _tag: "Listed", values: [] } }),
    ).not.toBe("decoded")
    expect(
      strict(Field, {
        ...COMMON,
        type: "enum",
        options: { _tag: "FromOutput", block: "regions", output: "names" },
      }),
    ).toBe("decoded")
    expect(
      strict(Field, {
        ...COMMON,
        type: "enum",
        options: { _tag: "Listed", values: ["a"], labels: { a: "A" } },
      }),
    ).toBe("decoded")
  })

  it("gives a list's items one shape: options to choose from, or a tuple's elements, not both", () => {
    const choices = { _tag: "Choices", options: { _tag: "Listed", values: ["a"] } }
    const tuple = { _tag: "Tuple", schema: { "0": "string", "1": "int" } }
    expect(strict(Field, { ...COMMON, type: "list", items: choices })).toBe("decoded")
    expect(strict(Field, { ...COMMON, type: "list", items: tuple })).toBe("decoded")
    expect(strict(Field, { ...COMMON, type: "list" })).toBe("decoded")
    const both = [
      { ...choices, schema: tuple.schema },
      { ...tuple, options: choices.options },
    ]
    expect(both.map((items) => strict(Field, { ...COMMON, type: "list", items }))).toEqual([
      expect.stringContaining("schema"),
      expect.stringContaining("options"),
    ])
  })
})

describe("Validation", () => {
  it("gives a length rule both its bounds, the least at most the greatest", () => {
    expect(strict(Validation, { kind: "length", min: 1, max: 20 })).toBe("decoded")
    expect(strict(Validation, { kind: "length", min: 1 })).not.toBe("decoded")
    expect(strict(Validation, { kind: "length", min: 1, max: Number.POSITIVE_INFINITY })).not.toBe(
      "decoded",
    )
    expect(strict(Validation, { kind: "length", min: 10, max: 5 })).toContain(
      "its least length, 10, is above its greatest, 5",
    )
    expect(Option.isNone(LengthRule.makeOption({ kind: "length", min: 10, max: 5 }))).toBe(true)
    expectTypeOf<{ readonly kind: "length"; readonly min: number }>().not.toExtend<Validation>()
    expectTypeOf<{
      readonly kind: "length"
      readonly min: number
      readonly max: number
    }>().not.toExtend<Validation>()
  })

  it("gives a JavaScript regex rule its pattern as written and that pattern compiled with no flags, and takes no arguments for any other kind", () => {
    const rule = Option.getOrThrow(regexRule("^[a-z]+/[a-z]+$", "Two words."))
    if (rule.syntax !== "javascript") throw new Error(`a ${rule.syntax} rule`)
    expect([
      rule.kind,
      rule.syntax,
      rule.pattern,
      rule.regexp.source,
      rule.regexp.flags,
      rule.message,
    ]).toEqual([
      "regex",
      "javascript",
      "^[a-z]+/[a-z]+$",
      String.raw`^[a-z]+\/[a-z]+$`,
      "",
      "Two words.",
    ])
    expect(Option.isNone(regexRule("[0-9"))).toBe(true)
    const written = { kind: "regex", syntax: "javascript", pattern: "^[a-z]+$" }
    expect(strict(Validation, { ...written, regexp: /^[a-z]+$/ })).toBe("decoded")
    expect(strict(Validation, written)).not.toBe("decoded")
    expect(strict(Validation, { kind: "regex", pattern: "^[a-z]+$", regexp: /^[a-z]+$/ })).not.toBe(
      "decoded",
    )
    expect(strict(Validation, { ...written, regexp: /^[0-9]+$/ })).not.toBe("decoded")
    expect(strict(Validation, { ...written, regexp: /^[a-z]+$/i })).not.toBe("decoded")
    expect(strict(Validation, { ...written, regexp: { test: () => true } })).not.toBe("decoded")
    expect(strict(Validation, { kind: "regex" })).not.toBe("decoded")
    expectTypeOf<{
      readonly kind: "regex"
      readonly syntax: "javascript"
      readonly pattern: string
      readonly regexp: RegExp
    }>().not.toExtend<Validation>()
    expect(strict(Validation, { kind: "email", message: "Not an email." })).toBe("decoded")
    expect(strict(Validation, { kind: "email", regexp: /x/ })).not.toBe("decoded")
    expect(strict(Validation, { kind: "email", pattern: /x/ })).not.toBe("decoded")
    expect(strict(Validation, { kind: "custom", args: [1] })).not.toBe("decoded")
  })

  it("gives a Go regex rule the pattern its author wrote and a matcher for it, made by the core", () => {
    const written = { kind: "regex", syntax: "go", pattern: "(?i)^[[:alpha:]]+$" }
    const matcher = { test: () => true, programSize: () => 3 }
    expect(strict(Validation, { ...written, regexp: matcher })).toBe("decoded")
    expect(strict(Validation, written)).not.toBe("decoded")
    expect(strict(Validation, { ...written, regexp: "^[a-z]+$" })).not.toBe("decoded")
    expect(strict(Validation, { ...written, regexp: {} })).not.toBe("decoded")
    expect(strict(Validation, { ...written, regexp: { test: () => true } })).not.toBe("decoded")
    expect(strict(Validation, { ...written, regexp: /^[a-z]+$/ })).not.toBe("decoded")
    expect(strict(Validation, { ...written, syntax: "re2", regexp: matcher })).not.toBe("decoded")
  })

  it(`takes a pattern of at most ${MAX_PATTERN_CHARS} characters, in either syntax`, () => {
    const regexp = { test: () => true, programSize: () => 3 }
    const long = (syntax: string, length: number) =>
      strict(Validation, { kind: "regex", syntax, pattern: "a".repeat(length), regexp })
    expect(long("go", MAX_PATTERN_CHARS)).toBe("decoded")
    expect(long("go", MAX_PATTERN_CHARS + 1)).not.toBe("decoded")
    expect(Option.isSome(regexRule("a".repeat(MAX_PATTERN_CHARS)))).toBe(true)
    expect(Option.isNone(regexRule("a".repeat(MAX_PATTERN_CHARS + 1)))).toBe(true)
  })
})

describe("emptyValueOf", () => {
  it("gives each type of field the empty value it submits", () => {
    expect(
      Object.fromEntries(FieldType.literals.map((type) => [type, emptyValueOf(type)])),
    ).toEqual({ string: "", int: "", float: "", bool: false, list: [], map: {}, enum: "" })
  })
})

describe("PatternText", () => {
  it("refuses a pattern that doesn't compile, quoting the start of it as written, escaped", () => {
    const long = "(" + "a".repeat(10_000)
    const refused = (text: string) => refusal(Schema.decodeUnknownExit(PatternText)(text))
    expect(refused("[0-9")).toContain(`the pattern "[0-9" isn't a valid regular expression`)
    expect(refused(long)).toContain(`the pattern "${long.slice(0, 60)}" isn't`)
    expect(refused("(\u001b[31m\n")).toContain(`the pattern "(\\u001b[31m\\n" isn't`)
    expect(refused("^[a-z]+/[a-z]+$")).toBe("decoded")
  })
})

describe("isTemplateTrue", () => {
  // Go's text/template, which renders a <Template>: false, 0 and an empty string, list or map are false.
  const CASES: ReadonlyArray<readonly [FieldValue, boolean]> = [
    [false, false],
    [0, false],
    [-0, false],
    ["", false],
    [[], false],
    [{}, false],
    [true, true],
    [1, true],
    [-1, true],
    [0.5, true],
    ["false", true],
    ["0", true],
    [" ", true],
    [[""], true],
    [[false], true],
    [{ a: "" }, true],
  ]

  it("decides each value as Go's `if` does", () => {
    expect(CASES.map(([value]) => [value, isTemplateTrue(value)] as const)).toEqual([...CASES])
  })
})
