import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { type ElementType, FieldValue, MAX_VALUE_DEPTH } from "@runbooks/blocks-core/form"
import { type ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import {
  enter,
  fieldErrors,
  fieldViews,
  type Form,
  type FormSources,
  heldValuesOf,
  keptValues,
  makeForm,
  reloadedValues,
  restoreValues,
  resumeLast,
  resumeValues,
  savedValuesOf,
} from "./form.ts"
import { type Held, hold, reveal } from "./held.ts"

const NONE: FormSources = {
  field: () => undefined,
  output: () => undefined,
  render: (template) => ({ _tag: "Failed", error: `can't render ${template}` }),
  inherits: false,
}

const giving = (outputs: Readonly<Record<string, Held<string>>>): FormSources => ({
  ...NONE,
  output: (_, name) => outputs[name],
})

type Rest = Partial<Pick<ToyField, "default" | "required" | "sensitive">>

const tuple = (types: ReadonlyArray<ElementType>, rest: Rest = {}): ToyField => ({
  name: "Endpoint",
  type: "list",
  items: { _tag: "Tuple", schema: Object.fromEntries(types.map((type, at) => [`${at}`, type])) },
  ...rest,
})

const map = (schema: Readonly<Record<string, ElementType>>, rest: Rest = {}): ToyField => ({
  name: "Databases",
  type: "map",
  schema,
  ...rest,
})

const formOf = (...fields: ReadonlyArray<ToyField>): Form =>
  Result.getOrThrow(makeForm(toyFormSpec(fields)))

const errorOf = (form: Form, sources: FormSources = NONE) =>
  fieldErrors(form, sources).map(([, error]) => error)[0]

const shownIn = (form: Form) =>
  Object.fromEntries(fieldViews(form, NONE).map((view) => [view.name, view.value]))

const WAYS: ReadonlyArray<readonly [string, (field: ToyField, value: FieldValue) => Form]> = [
  [
    "a person enters",
    (field, value) => enter(formOf(field), { [field.name]: value }, "person", NONE).form,
  ],
  [
    "an agent enters",
    (field, value) => enter(formOf(field), { [field.name]: value }, "agent", NONE).form,
  ],
  ["the field starts with", (field, value) => formOf({ ...field, default: value })],
]

const TYPES: ReadonlyArray<readonly [ElementType, FieldValue, FieldValue, string]> = [
  ["string", "a", 5, "text"],
  ["int", 443, "443", "a whole number"],
  ["int", -1, 1.5, "a whole number"],
  ["float", 1.5, "1.5", "a number"],
  ["number", 1.5, "1.5", "a number"],
  ["bool", false, "false", "true or false"],
  ["enum", "a", true, "text"],
  ["list", ["a"], '["a"]', "a list"],
  ["map", { a: 1 }, ["a"], "a map of names to values"],
]

describe.each(WAYS)("an element of a value %s", (_, holding) => {
  it.each(TYPES)("of type %s: %j fits, %j doesn't", (type, fits, other, expected) => {
    const pair = tuple(["string", type])
    const databases = map({ deletion_protection: type })
    const entry = (value: FieldValue) => ({
      dev: { deletion_protection: fits },
      prod: { deletion_protection: value },
    })
    expect(errorOf(holding(pair, ["a", fits]))).toBeUndefined()
    expect(errorOf(holding(databases, entry(fits)))).toBeUndefined()

    const wrong = holding(pair, ["a", other])
    expect(errorOf(wrong)).toBe(`Expected ${expected} for element 2 of "Endpoint".`)
    expect(shownIn(wrong)).toEqual({ Endpoint: { _tag: "Shown", value: ["a", other] } })
    expect(errorOf(holding(databases, entry(other)))).toBe(
      `Expected ${expected} for "deletion_protection" in "prod" of "Databases".`,
    )
  })

  it.each(TYPES)('of type %s: "" is one not filled in, but for a bool', (type) => {
    const missing = type === "bool" ? "Expected true or false for " : undefined
    expect(errorOf(holding(tuple(["string", type]), ["a", ""]))).toBe(
      missing && `${missing}element 2 of "Endpoint".`,
    )
    expect(errorOf(holding(map({ on: type }), { prod: { on: "" } }))).toBe(
      missing && `${missing}"on" in "prod" of "Databases".`,
    )
  })

  it.each<FieldValue>([false, 443, "x", ""])(
    "of a type that isn't known: %j fits, and stays as it is",
    (value) => {
      const pair = holding(tuple(["string", "unknown"]), ["a", value])
      expect(errorOf(pair)).toBeUndefined()
      expect(shownIn(pair)).toEqual({ Endpoint: { _tag: "Shown", value: ["a", value] } })

      const databases = holding(map({ on: "unknown" }), { prod: { on: value } })
      expect(errorOf(databases)).toBeUndefined()
      expect(shownIn(databases)).toEqual({
        Databases: { _tag: "Shown", value: { prod: { on: value } } },
      })
    },
  )

  it("is too large where a whole number's digits can't be kept", () => {
    const large = "9007199254740993"
    expect(errorOf(holding(tuple(["int"]), [large]))).toBe(
      'This number is too large for Runbooks to keep exactly: element 1 of "Endpoint".',
    )
    expect(errorOf(holding(map({ id: "int" }), { prod: { id: large } }))).toBe(
      'This number is too large for Runbooks to keep exactly: "id" in "prod" of "Databases".',
    )
  })

  it("needs a tuple of as many elements as its schema names", () => {
    const pair = tuple(["string", "int"])
    expect(errorOf(holding(pair, ["a", 1, "b"]))).toBe('Expected 2 elements for "Endpoint", not 3.')
    expect(errorOf(holding(pair, ["a"]))).toBe('Expected 2 elements for "Endpoint", not 1.')
    expect(errorOf(holding(tuple(["string"]), ["a", "b"]))).toBe(
      'Expected 1 element for "Endpoint", not 2.',
    )
  })

  it("needs each entry of a map to be a map, which may leave a key out or hold one more", () => {
    const databases = map({ id: "int", on: "bool" })
    expect(errorOf(holding(databases, { dev: { id: 1 }, prod: "id" }))).toBe(
      'Expected a map of names to values for "prod" of "Databases".',
    )
    expect(errorOf(holding(databases, { prod: ["id"] }))).toBe(
      'Expected a map of names to values for "prod" of "Databases".',
    )
    expect(
      errorOf(holding(databases, { dev: {}, prod: { id: 1, note: 2, constructor: "x" } })),
    ).toBeUndefined()
  })

  it("is named where it is the first that doesn't fit", () => {
    expect(errorOf(holding(tuple(["int", "bool"]), ["a", "b"]))).toBe(
      'Expected a whole number for element 1 of "Endpoint".',
    )
    expect(
      errorOf(holding(map({ id: "int" }), { dev: { id: 1 }, qa: { id: "x" }, prod: { id: "y" } })),
    ).toBe('Expected a whole number for "id" in "qa" of "Databases".')
  })
})

describe("an empty tuple", () => {
  it("is one left unset where the field starts with it, and else too few elements", () => {
    const empty = (field: ToyField) =>
      errorOf(enter(formOf(field), { Endpoint: [] }, "person", NONE).form)
    const types = ["string", "int"] as const
    expect(empty(tuple(types))).toBe('Expected 2 elements for "Endpoint", not 0.')
    expect(empty(tuple(types, { default: ["a", 1] }))).toBe(
      'Expected 2 elements for "Endpoint", not 0.',
    )
    expect(empty(tuple(types, { default: [] }))).toBeUndefined()
    expect(errorOf(formOf(tuple(types, { default: [] })))).toBeUndefined()
    expect(errorOf(formOf(tuple(types, { default: [], required: true })))).toBe(
      "Endpoint is required",
    )
  })
})

describe("the error of an element", () => {
  const SECRET = "hunter2-hunter2"

  it("holds no key of a sensitive map, and gives the entry's place instead", () => {
    const databases = map({ id: "int" }, { sensitive: true })
    const errorFor = (value: FieldValue) =>
      errorOf(enter(formOf(databases), { Databases: value }, "person", NONE).form)
    expect(errorFor({ dev: { id: 1 }, [SECRET]: { id: "x" } })).toBe(
      'Expected a whole number for "id" in entry 2 of "Databases".',
    )
    expect(errorFor({ [SECRET]: "x" })).toBe(
      'Expected a map of names to values for entry 1 of "Databases".',
    )
  })

  it("holds no key that a template took from a sensitive output", () => {
    const form = formOf(
      map({ id: "int" }, { default: { "{{ .outputs.vault.token }}": { id: "abc" } } }),
    )
    expect(errorOf(form, giving({ token: hold(true, SECRET) }))).toBe(
      'Expected a whole number for "id" in entry 1 of "Databases".',
    )
    expect(errorOf(form, giving({ token: hold(false, "dev") }))).toBe(
      'Expected a whole number for "id" in "dev" of "Databases".',
    )
  })

  it("cuts a long key", () => {
    const key = "k".repeat(500)
    const long = enter(
      formOf(map({ id: "int" })),
      { Databases: { [key]: { id: "x" } } },
      "person",
      NONE,
    )
    expect(errorOf(long.form)).toMatch(
      /^Expected a whole number for "id" in "k{40,60}…" of "Databases"\.$/,
    )
  })
})

describe("a saved value of a field whose elements have types", () => {
  const form = () =>
    formOf(
      map({ id: "int", enabled: "bool", name: "string", tier: "enum", ports: "list" }),
      tuple(["string", "int", "bool", "float"]),
      { name: "Note", type: "string" },
      { name: "Tags", type: "map" },
      { name: "Hosts", type: "list" },
      { name: "Count", type: "int" },
    )

  it("has each element read by its type, and keeps one that doesn't read as it with an error", () => {
    const restored = restoreValues(form(), {
      values: {
        Databases: { prod: { id: "123", enabled: "false" }, bad: { id: "abc" } },
        Endpoint: ["a", "443", "true", "1.5"],
        Note: "false",
        Tags: { on: "true", in: { id: "1" } },
        Hosts: ["1", "true"],
        Count: "3",
      },
    })
    const shown = (value: FieldValue) => ({ _tag: "Shown" as const, value })
    expect(shownIn(restored)).toEqual({
      Databases: shown({ prod: { id: 123, enabled: false }, bad: { id: "abc" } }),
      Endpoint: shown(["a", 443, true, 1.5]),
      Note: shown("false"),
      Tags: shown({ on: "true", in: { id: "1" } }),
      Hosts: shown(["1", "true"]),
      Count: shown("3"),
    })
    expect(fieldErrors(restored, NONE)).toEqual([
      ["Databases", 'Expected a whole number for "id" in "bad" of "Databases".'],
      ["Count", "Expected a whole number."],
    ])
  })

  const READ: ReadonlyArray<readonly [string, FieldValue, FieldValue]> = [
    ["a number of a string as its text", { name: 5, tier: 1.5 }, { name: "5", tier: "1.5" }],
    ["a list from its JSON", { ports: "[80, 443]" }, { ports: [80, 443] }],
    ["a text that is no list as it is", { ports: "80" }, { ports: "80" }],
    ["one not filled in as it is", { id: "", name: "" }, { id: "", name: "" }],
    ["a number too large to keep as it is", { id: "9007199254740993" }, { id: "9007199254740993" }],
    ["a key the schema doesn't name as it is", { constructor: "5" }, { constructor: "5" }],
  ]

  it.each(READ)("has %s", (_, saved, read) => {
    const restored = restoreValues(form(), { values: { Databases: { prod: saved } } })
    expect(savedValuesOf(restored).values.Databases).toEqual({ prod: read })
  })

  it("has an element of a type that isn't known as it is", () => {
    const values = {
      Databases: { dev: { on: false }, qa: { on: 443 }, prod: { on: "false" }, old: { on: "" } },
      Endpoint: [false, 443, "443", ""],
    }
    const unknown = formOf(
      map({ on: "unknown" }),
      tuple(["unknown", "unknown", "unknown", "unknown"]),
    )
    const restored = restoreValues(unknown, { values })
    expect(savedValuesOf(restored).values).toEqual(values)
    expect(fieldErrors(restored, NONE)).toEqual([])
  })

  it("says a number too large to keep is too large", () => {
    const saved = { values: { Databases: { prod: { id: "9007199254740993" } } } }
    expect(errorOf(restoreValues(form(), saved))).toBe(
      'This number is too large for Runbooks to keep exactly: "id" in "prod" of "Databases".',
    )
  })

  it("keeps the text of a list that would nest deeper than a value may", () => {
    const deep = `${"[".repeat(MAX_VALUE_DEPTH)}${"]".repeat(MAX_VALUE_DEPTH)}`
    const restored = restoreValues(form(), { values: { Databases: { prod: { ports: deep } } } })
    const { values } = savedValuesOf(restored)
    expect(values.Databases).toEqual({ prod: { ports: deep } })
    expect(errorOf(restored)).toBe('Expected a list for "ports" in "prod" of "Databases".')
  })

  it("is read so for a session opened again, a form last submitted and a reload alike", () => {
    const saved = { values: { Endpoint: ["a", "443", "true", "1.5"] } }
    const before = enter(form(), saved.values, "person", NONE).form
    for (const read of [
      resumeValues(form(), saved),
      resumeLast({ start: form(), now: form() }, { ...saved, submitted: saved }),
      reloadedValues(form(), before),
      keptValues(form(), before),
    ])
      expect(savedValuesOf(read).values.Endpoint).toEqual(["a", 443, true, 1.5])
  })

  it("is still the field's start where it was, so a reload doesn't edit it", () => {
    const linked = ["80", "{{ .outputs.build.port }}"]
    const start = () => formOf(tuple(["int", "int"], { default: linked }))
    const restored = reloadedValues(start(), start())
    expect(savedValuesOf(restored)).toEqual({
      values: { Endpoint: linked },
      unedited: ["Endpoint"],
    })
  })
})

describe("a template in an element", () => {
  const sources = giving({
    port: hold(false, "443"),
    on: hold(false, "false"),
    word: hold(false, "eight"),
    ports: hold(false, "[80, 443]"),
    all: hold(false, '{"prod": {"id": "123", "on": "true"}}'),
  })
  const given = (form: Form) =>
    Array.from(heldValuesOf(form, sources).values(), (held) => reveal(held))[0]
  const databases = map({ id: "int", on: "bool", name: "string", ports: "list" })
  const linked = {
    prod: {
      id: "{{ .outputs.build.port }}",
      on: "{{ .outputs.build.on }}",
      name: "{{ .outputs.build.port }}",
      ports: "{{ .outputs.build.ports }}",
    },
  }
  const read = { prod: { id: 443, on: false, name: "443", ports: [80, 443] } }

  it("is read by the element's type, in a value a field starts with and one that is entered", () => {
    expect(given(formOf({ ...databases, default: linked }))).toEqual(read)
    expect(given(enter(formOf(databases), { Databases: linked }, "person", sources).form)).toEqual(
      read,
    )
    const pair = tuple(["string", "bool"], {
      default: ["{{ .outputs.build.on }}", "{{ .outputs.build.on }}"],
    })
    expect(given(formOf(pair))).toEqual(["false", false])
  })

  it("is text where the type isn't known, and leaves the elements beside it as they are", () => {
    const schema = { on: "unknown", port: "unknown", name: "unknown" } as const
    const beside = { on: false, port: 443, name: "{{ .outputs.build.port }}" }
    expect(given(formOf(map(schema, { default: { prod: beside } })))).toEqual({
      prod: { on: false, port: 443, name: "443" },
    })
  })

  it("is read so in a map that is itself one template", () => {
    expect(given(formOf({ ...databases, default: "{{ .outputs.build.all }}" }))).toEqual({
      prod: { id: 123, on: true },
    })
  })

  it("is the field's error where it doesn't read as the type", () => {
    const form = formOf({ ...databases, default: { prod: { id: "{{ .outputs.build.word }}" } } })
    expect(errorOf(form, sources)).toBe(
      'Expected a whole number for "id" in "prod" of "Databases".',
    )
  })
})
