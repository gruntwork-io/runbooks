import { describe, expect, it } from "bun:test"
import { Result, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { type FieldValue, type FormSpec, LengthRule } from "@runbooks/blocks-core/form"
import { INVISIBLE_CHARACTER } from "../document/invisible.ts"
import { MAX_BLOCK_MARKDOWN_CHARS } from "../document/markdown.ts"
import { MAX_NESTING } from "../document/mdx.ts"
import { type ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import {
  enter,
  fieldErrors,
  fieldViews,
  type Form,
  type FormSources,
  heldValuesOf,
  inputReader,
  inputsIn,
  isReadable,
  linkedFieldsOf,
  makeForm,
  renderingFieldsOf,
  restoreValues,
  resumeLast,
  resumeValues,
  savedValuesOf,
  sectionsOf,
  unreviewedOf,
} from "./form.ts"
import { hold, reveal } from "./held.ts"
import { linkedValue, type OutputGiven } from "./linked.ts"
import { FieldView, LIMITS } from "./protocol.ts"

const toyRender: FormSources["render"] = (template, variables) => {
  let renders = true
  const text = template.replace(/\{\{-? *(.*?) *-?\}\}/g, (_, code: string) => {
    const [, name, upper] = /^\.(?:inputs\.)?(\w+)( *\| *upper)?$/.exec(code) ?? []
    const value = name === undefined ? undefined : variables[name]
    if (typeof value !== "string") renders = false
    return upper === undefined ? String(value) : String(value).toUpperCase()
  })
  return renders
    ? { _tag: "Rendered", text }
    : { _tag: "Failed", error: `template: value:1: can't render ${template.length} characters` }
}

const notRun = (block: string, output: string): OutputGiven => ({
  _tag: "Waiting",
  outputs: new Map([[Schema.decodeSync(BlockId)(block), output]]),
})

const NONE: FormSources = {
  field: () => undefined,
  output: notRun,
  render: toyRender,
  inherits: false,
}

const formOf = (spec: FormSpec) => Result.getOrThrow(makeForm(spec))

const problemsOf = (spec: FormSpec) =>
  Result.match(makeForm(spec), { onSuccess: () => [], onFailure: (problems) => problems })

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

const field = (
  name: string,
  rest:
    | DistributiveOmit<ToyField, "name">
    | Omit<Extract<ToyField, { readonly type: "string" }>, "name" | "type"> = {},
): ToyField => ({ name, type: "string", ...rest })

const length = (min: number, max: number) => LengthRule.make({ kind: "length", min, max })

const listed = (...values: [string, ...Array<string>]) => ({ _tag: "Listed" as const, values })

describe("a form's order", () => {
  it("shows the fields in no section first, then each section's, each in field order", () => {
    const spec: FormSpec = {
      ...toyFormSpec([
        field("memory", { section: "Advanced" }),
        field("name"),
        field("region", { section: "Where" }),
        field("timeout", { section: "Advanced" }),
        field("owner"),
        field("tags", { section: "Labels" }),
        field("zone", { section: "Where" }),
      ]),
      sections: [
        { name: "Where", collapsed: false },
        { name: "Advanced", collapsed: true },
        { name: "Where", collapsed: true },
        { name: "Unused", collapsed: true },
      ],
    }
    const form = formOf(spec)
    expect(fieldViews(form, NONE).map((view) => [view.name, view.section])).toEqual([
      ["name", undefined],
      ["owner", undefined],
      ["region", "Where"],
      ["zone", "Where"],
      ["memory", "Advanced"],
      ["timeout", "Advanced"],
      ["tags", "Labels"],
    ])
    expect(sectionsOf(form)).toEqual([
      { name: "Where", collapsed: false },
      { name: "Advanced", collapsed: true },
      { name: "Labels", collapsed: false },
    ])
  })

  it("has no sections when no field is in one", () => {
    const form = formOf({
      ...toyFormSpec([field("name")]),
      sections: [{ name: "Unused", collapsed: true }],
    })
    expect(sectionsOf(form)).toEqual([])
  })
})

describe("a multiline field", () => {
  it("is multiline in the view the window gets, and a string without it is not", () => {
    const form = formOf(
      toyFormSpec([field("PRDescription", { multiline: true }), field("PRTitle")]),
    )
    expect(
      fieldViews(form, NONE).map((view) => [view.name, view.type === "string" && view.multiline]),
    ).toEqual([
      ["PRDescription", true],
      ["PRTitle", undefined],
    ])
  })
})

describe("a markdown field", () => {
  it("is markdown in the view the window gets when its block says so, and a multiline field without it is not", () => {
    const form = formOf(
      toyFormSpec([
        field("PRDescription", { multiline: true, markdown: true }),
        field("Notes", { multiline: true }),
        field("PRTitle"),
      ]),
    )
    expect(
      fieldViews(form, NONE).map((view) => [
        view.name,
        view.type === "string" && view.multiline,
        view.type === "string" && view.markdown,
      ]),
    ).toEqual([
      ["PRDescription", true, true],
      ["Notes", true, undefined],
      ["PRTitle", undefined, undefined],
    ])
  })
})

describe("an untouched tuple", () => {
  it('starts with one element per position, false for a bool and "" for any other, its default over them, and is required while it holds no more', () => {
    const tuple = (name: string, rest: Omit<Partial<ToyField>, "type" | "items"> = {}) =>
      field(name, {
        type: "list",
        items: { _tag: "Tuple", schema: { "1": "bool", "0": "string", "2": "int" } },
        ...rest,
      })
    const views = fieldViews(
      formOf(
        toyFormSpec([
          tuple("pair"),
          tuple("given", { default: ["a", true, 1] }),
          tuple("needed", { required: true }),
        ]),
      ),
      NONE,
    )
    expect(views.map((view) => [view.name, view.value, view.error])).toEqual([
      ["pair", { _tag: "Shown", value: ["", false, ""] }, undefined],
      ["given", { _tag: "Shown", value: ["a", true, 1] }, undefined],
      ["needed", { _tag: "Shown", value: ["", false, ""] }, "Needed is required"],
    ])
  })
})

// A description's tree is many times its text: 100,000 characters of emphasis came to a 2.2 MB view.
describe("a field's description", () => {
  const viewOf = (description: string) =>
    fieldViews(formOf(toyFormSpec([field("region", { description })])), NONE)[0]

  it("is drawn as markdown up to 1,000 characters, and as its text, in a root, past them", () => {
    const upTo = "*a* ".repeat(250)
    expect(upTo).toHaveLength(MAX_BLOCK_MARKDOWN_CHARS)
    expect(JSON.stringify(viewOf(upTo)?.description)).toContain('"type":"emphasis"')
    const over = `${upTo}b`
    expect(viewOf(over)?.description).toEqual({
      type: "root",
      children: [{ type: "text", value: over }],
    })
  })

  it("counts its characters as an emoji has two, as a block's description does", () => {
    const emoji = "\u{1F600}"
    expect(
      viewOf(emoji.repeat(MAX_BLOCK_MARKDOWN_CHARS / 2))?.description.children?.[0]?.type,
    ).toBe("paragraph")
    expect(
      viewOf(emoji.repeat(MAX_BLOCK_MARKDOWN_CHARS / 2 + 1))?.description.children?.[0]?.type,
    ).toBe("text")
  })

  it("makes a view the size of the text for a description of 100,000 characters", () => {
    const long = "*a* ".repeat(25_000)
    expect(JSON.stringify(viewOf(long)).length).toBeLessThan(110_000)
  })

  it("is no problem past 1,000 characters, however it nests, as it is drawn as text", () => {
    const nested = `${"> ".repeat(600)}x`
    expect(nested.length).toBeGreaterThan(MAX_BLOCK_MARKDOWN_CHARS)
    expect(problemsOf(toyFormSpec([field("region", { description: nested })]))).toEqual([])
  })
})

describe("a field's look", () => {
  it("reaches the view the window gets: a string's placeholder and Browse…, a description shown as a tip, an enum's tabs and their icons; a field without them has none", () => {
    const plain = {
      description: "",
      required: false,
      sensitive: false,
      locked: false,
      hidden: false,
      validations: [],
    } as const
    const form = formOf({
      fields: [
        {
          ...plain,
          name: "url",
          type: "string",
          placeholder: "https://github.com/org/repo.git",
          descriptionAsTip: true,
        },
        {
          ...plain,
          name: "checkout",
          type: "string",
          browse: { kind: "folder", relativeTo: "working" },
        },
        {
          ...plain,
          name: "source",
          type: "enum",
          options: listed("clone", "local"),
          tabs: { icons: { clone: "cloud" } },
        },
        { ...plain, name: "ref", type: "string" },
      ],
      sections: [],
    })
    expect(
      fieldViews(form, NONE).map((view) => [
        view.name,
        view.descriptionAsTip,
        view.type === "string" ? view.placeholder : undefined,
        view.type === "enum" ? view.tabs : undefined,
        view.type === "string" ? view.browse : undefined,
      ]),
    ).toEqual([
      ["url", true, "https://github.com/org/repo.git", undefined, undefined],
      ["checkout", undefined, undefined, undefined, { kind: "folder", relativeTo: "working" }],
      ["source", undefined, undefined, { icons: { clone: "cloud" } }, undefined],
      ["ref", undefined, undefined, undefined, undefined],
    ])
  })
})

describe("a field's view", () => {
  it("has what its type uses, a list's written options shown flat, and a regex rule's pattern as its text (fails if a rule's view keeps its RegExp)", () => {
    const form = formOf(
      toyFormSpec([
        field("size", {
          type: "enum",
          options: { _tag: "Listed", values: ["s", "m"], labels: { s: "Small", m: "Medium" } },
        }),
        field("zones", { type: "list", items: { _tag: "Choices", options: listed("a", "b") } }),
        field("pair", {
          type: "list",
          items: { _tag: "Tuple", schema: { "0": "string", "1": "int" } },
        }),
        field("accounts", {
          type: "map",
          schema: { email: "string" },
          schemaInstanceLabel: "Account",
        }),
        field("code", {
          validations: [
            { kind: "regex", pattern: "^[A-Z]{3}$", message: "three capitals" },
            length(3, 3),
          ],
        }),
      ]),
    )
    const views = fieldViews(form, NONE)
    const every = new Set(["name", "type", "description", "required", "sensitive", "linkedDefault"])
    for (const key of ["validations", "reviewed", "unresolved"]) every.add(key)
    expect(
      views.map((view) => [view.type, Object.keys(view).filter((key) => !every.has(key))]),
    ).toEqual([
      ["enum", ["options", "optionLabels"]],
      ["list", ["items"]],
      ["list", ["value", "items"]],
      ["map", ["schema", "schemaInstanceLabel"]],
      ["string", []],
    ])
    expect(views[0]).toMatchObject({
      options: ["s", "m"],
      optionLabels: { s: "Small", m: "Medium" },
    })
    expect(views[1]).toMatchObject({ items: { _tag: "Choices", options: ["a", "b"] } })
    expect(views[2]).toMatchObject({
      items: { _tag: "Tuple", schema: { "0": "string", "1": "int" } },
    })
    expect(views[3]).toMatchObject({ schema: { email: "string" }, schemaInstanceLabel: "Account" })
    expect(views[4]?.validations).toEqual([
      { kind: "regex", pattern: "^[A-Z]{3}$", message: "three capitals" },
      length(3, 3),
    ])
  })
})

describe("the fields of a form as a client reads them", () => {
  const Views = Schema.toCodecJson(Schema.Array(FieldView))
  const sent = (form: Form, sources: FormSources) => {
    const views = fieldViews(form, sources)
    const read = Schema.decodeUnknownSync(Views)(
      JSON.parse(JSON.stringify(Schema.encodeSync(Views)(views))),
    )
    expect(read).toEqual(views)
    return views.map(({ name, default: start, linkedDefault, parts }) => [
      name,
      start !== undefined,
      linkedDefault,
      parts?.length,
    ])
  }
  const REGION = "{{ .Region }}"
  const pairs = LIMITS.maxValues / 2
  const form = formOf(
    toyFormSpec([
      field("Region", { default: "us" }),
      field("Linked", { default: REGION }),
      field("Secret", { default: REGION, sensitive: true }),
      field("SecretList", { type: "list", default: [REGION], sensitive: true }),
      field("Locked", { default: REGION, locked: true }),
      field("Most", {
        type: "map",
        default: Object.fromEntries(
          Array.from({ length: pairs }, (_, n) => [`${n}${REGION}`, REGION]),
        ),
      }),
    ]),
  )

  it("are taken with the most parts a value may hold, a linked default that is sensitive, and one that is locked", () => {
    expect(sent(form, NONE)).toEqual([
      ["Region", true, false, undefined],
      ["Linked", true, true, 1],
      ["Secret", false, false, undefined],
      ["SecretList", false, false, undefined],
      ["Locked", true, true, 1],
      ["Most", true, true, pairs],
    ])
  })

  it("are taken where another form gives each value, with no default and no parts", () => {
    const given: FormSources = {
      ...NONE,
      inherits: true,
      field: (name) => ({ _tag: "Ready", value: hold(name.startsWith("Secret"), "given") }),
    }
    expect(sent(form, given)).toEqual(
      ["Region", "Linked", "Secret", "SecretList", "Locked", "Most"].map((name) => [
        name,
        false,
        false,
        undefined,
      ]),
    )
  })
})

describe("a regex rule's pattern", () => {
  // `RegExp.source` writes `/` as `\/`, a line break as `\n` and no pattern as `(?:)`, none what the author wrote.
  const written = ["^[a-z]+/[a-z]+$", String.raw`^v\d+\.\d+$`, "a.b", String.raw`^\/$`, "x\ny", ""]

  it("is shown as its author wrote it, in the view and in the field's error, there with its line break marked", () => {
    const form = formOf(
      toyFormSpec(
        written.map((pattern, index) =>
          field(`p${index}`, { default: "!!!", validations: [{ kind: "regex", pattern }] }),
        ),
      ),
    )
    const views = fieldViews(form, NONE)
    expect(views.map((view) => view.validations)).toEqual(
      written.map((pattern) => [{ kind: "regex", pattern }]),
    )
    expect(views.map((view) => view.error)).toEqual([
      ...written.slice(0, 4).map((pattern) => `Must match ${pattern}`),
      "Must match x[U+000A]y",
      undefined,
    ])
  })
})

describe("a required field's message", () => {
  it("names the field by its label, as the window draws it", () => {
    const form = formOf(
      toyFormSpec([
        field("MRTitle", { required: true }),
        field("aws_account_name", { required: true }),
      ]),
    )
    expect(fieldErrors(form, NONE)).toEqual([
      ["MRTitle", "MR Title is required"],
      ["aws_account_name", "AWS Account Name is required"],
    ])
    expect(fieldViews(form, NONE).map((view) => view.error)).toEqual([
      "MR Title is required",
      "AWS Account Name is required",
    ])
  })
})

describe("a field's error", () => {
  it("marks each invisible character, tab and line break in it, as core's markedOneLine does: in the label a required message names, and in an author's message", () => {
    const odd = "\u202Ea\u200Bb\tc\nd"
    const said = "[U+202E]a[U+200B]b[U+0009]c[U+000A]d"
    const form = formOf(
      toyFormSpec([
        field(`region${odd}`, { required: true }),
        field("code", {
          default: "x",
          validations: [{ kind: "regex", pattern: "^y$", message: `Must be y${odd}` }],
        }),
      ]),
    )
    const errors = [`Region${said} is required`, `Must be y${said}`]
    expect(fieldErrors(form, NONE).map(([, error]) => error)).toEqual(errors)
    expect(fieldViews(form, NONE).map((view) => view.error)).toEqual(errors)
  })
})

describe("why a value or a part is not entered", () => {
  const odd = "re\u001bgion"
  const long = `${"x".repeat(200_000)}\u202E`
  const form = () =>
    formOf(
      toyFormSpec([
        field(odd, { default: "{{ .Project }}" }),
        field(`lo\u202Ecked`, { locked: true, default: "{{ .Project }}" }),
        field(`ta\u202Egs`, { sensitive: true, default: "{{ .Project }}" }),
        field("plain"),
      ]),
    )
  const part = [{ key: "inputs.Project", value: "x" }]

  const expectQuoted = (reasons: ReadonlyArray<string>) => {
    for (const reason of reasons) {
      expect(reason).not.toMatch(INVISIBLE_CHARACTER)
      expect(reason.length).toBeLessThan(400)
    }
  }

  it("quotes each name and the field nearest it, cut and each control or invisible character named", () => {
    const { rejected } = enter(
      form(),
      { region: "x", [long]: "y", [`lo\u202Ecked`]: "z" },
      "person",
      NONE,
    )
    expect(rejected["region"]).toBe(
      'The form has no field "region". Did you mean "re<U+001B>gion"?',
    )
    expect(rejected[`lo\u202Ecked`]).toBe('"lo<U+202E>cked" is read-only.')
    expectQuoted(Object.values(rejected))
  })

  it("quotes each name and the field nearest it in a part's reason too", () => {
    const { rejected } = enter(form(), {}, "person", NONE, {
      region: part,
      [long]: part,
      [`ta\u202Egs`]: part,
      plain: part,
      [odd]: [{ key: `inputs.No\u202Epe`, value: "y" }],
    })
    expect(rejected).toEqual({
      region: 'The form has no field "region". Did you mean "re<U+001B>gion"?',
      [long]: `The form has no field "${"x".repeat(60)}…".`,
      [`ta\u202Egs`]: '"ta<U+202E>gs" is sensitive: its parts are not shown, nor entered.',
      plain: '"plain" holds no template to enter a part of.',
      [odd]:
        'The template "re<U+001B>gion" holds has no part "inputs.No<U+202E>pe": it has "inputs.Project".',
    })
    expectQuoted(Object.values(rejected))
  })
})

describe("a name in each reason a form gives", () => {
  const RLO = "\u202E"
  const MANY = Array.from({ length: LIMITS.maxValues + 1 }, (_, n) => `{{ .Region }}-${n}`)

  it("names a field whose value comes from a form the block reads, marked, in why neither a person nor an agent can enter it", () => {
    const form = formOf(toyFormSpec([field(`en${RLO}v`)]))
    const sources = { ...sourcesOf({ [`en${RLO}v`]: "prod" }), inherits: true }
    for (const origin of ["person", "agent"] as const)
      expect(enter(form, { [`en${RLO}v`]: "dev" }, origin, sources).rejected).toEqual({
        [`en${RLO}v`]:
          '"en<U+202E>v" is read-only: its value comes from a form the block reads (`inputsId`).',
      })
  })

  it("names a field set by the block's view or the person, marked, in why an agent can't enter it", () => {
    const form = formOf(
      toyFormSpec([
        field(`vi${RLO}ew`, { setBy: "view" }),
        field(`per${RLO}son`, { setBy: "person" }),
      ]),
    )
    const { rejected } = enter(form, { [`vi${RLO}ew`]: "x", [`per${RLO}son`]: "y" }, "agent", NONE)
    expect(rejected).toEqual({
      [`vi${RLO}ew`]: '"vi<U+202E>ew" is set by the block\'s view in the window, not by an agent.',
      [`per${RLO}son`]: '"per<U+202E>son" is set by the person, in the window, not by an agent.',
    })
  })

  it("names a field whose description nests too deep, marked", () => {
    const spec = toyFormSpec([
      field(`re${RLO}gion`, { description: `${"> ".repeat(MAX_NESTING - 1)}x` }),
    ])
    expect(problemsOf(spec)).toEqual([
      `The description of the field "re<U+202E>gion" is nested more than ${MAX_NESTING} levels deep. A description may nest its quotes and lists, and the parts inside them, at most ${MAX_NESTING} levels deep.`,
    ])
  })

  it("names a list with more parts than a value may hold, marked", () => {
    const form = formOf(
      toyFormSpec([field("Region", { default: "us" }), field(`Ta${RLO}gs`, { type: "list" })]),
    )
    expect(enter(form, { [`Ta${RLO}gs`]: MANY }, "agent", NONE).rejected).toEqual({
      [`Ta${RLO}gs`]: `"Ta<U+202E>gs" holds ${LIMITS.maxValues + 1} parts in {{ }}, more than the ${LIMITS.maxValues} a value may hold.`,
    })
  })

  it("names a field that holds no template, and each part a template does have and the one asked for, marked", () => {
    const form = formOf(
      toyFormSpec([
        field(`pl${RLO}ain`),
        field(`te${RLO}mplate`, { default: `{{ .Pro${RLO}ject }}-{{ .Zo${RLO}ne }}` }),
      ]),
    )
    const sent = [{ key: `inputs.No${RLO}pe`, value: "x" }]
    expect(
      enter(form, {}, "person", NONE, { [`pl${RLO}ain`]: sent, [`te${RLO}mplate`]: sent }).rejected,
    ).toEqual({
      [`pl${RLO}ain`]: '"pl<U+202E>ain" holds no template to enter a part of.',
      [`te${RLO}mplate`]:
        'The template "te<U+202E>mplate" holds has no part "inputs.No<U+202E>pe": it has "={{ .Pro<U+202E>ject }}-{{ .Zo<U+202E>ne }}".',
    })
  })
})

describe("a hidden field", () => {
  it("is shown, locked, while it has an error, and is not otherwise", () => {
    const form = formOf(
      toyFormSpec([
        field("token", { hidden: true, required: true }),
        field("account", { hidden: true, default: "123" }),
        field("name"),
      ]),
    )
    expect(fieldErrors(form, NONE)).toEqual([["token", "Token is required"]])
    expect(fieldViews(form, NONE).map((view) => [view.name, view.readOnly, view.reviewed])).toEqual(
      [
        ["token", "locked", true],
        ["name", undefined, false],
      ],
    )
    expect(unreviewedOf(form, NONE)).toEqual(["name"])
    expect(enter(form, { token: "t", account: "9" }, "agent", NONE).rejected).toEqual({
      token: '"token" is read-only.',
      account: 'The form has no field "account".',
    })
  })
})

describe("a field the block's view sets", () => {
  const form = () =>
    formOf(toyFormSpec([field("region", { required: true, setBy: "view" }), field("note")]))

  it("takes a person's value, the window's on its view's behalf, which needs no review", () => {
    const entered = enter(form(), { region: "eu-west-1", note: "n" }, "person", NONE)
    expect(entered.rejected).toEqual({})
    expect(given(entered.form)["region"]).toBe("eu-west-1")
    expect(
      fieldViews(entered.form, NONE).map((view) => [view.name, view.readOnly, view.reviewed]),
    ).toEqual([
      ["region", "view", true],
      ["note", undefined, false],
    ])
    expect(unreviewedOf(entered.form, NONE)).toEqual(["note"])
  })

  it("rejects an agent's value, naming who sets it, and keeps what the field held", () => {
    const set = enter(form(), { region: "eu-west-1" }, "person", NONE).form
    const entered = enter(set, { region: "us-east-1", note: "n" }, "agent", NONE)
    expect(entered.rejected).toEqual({
      region: '"region" is set by the block\'s view in the window, not by an agent.',
    })
    expect(given(entered.form)["region"]).toBe("eu-west-1")
    expect(given(entered.form)["note"]).toBe("n")
  })

  it("is read-only as locked, not as set by the view, when the runbook locks it too", () => {
    const locked = formOf(toyFormSpec([field("region", { setBy: "view", locked: true })]))
    expect(fieldViews(locked, NONE).map((view) => view.readOnly)).toEqual(["locked"])
    for (const origin of ["person", "agent"] as const)
      expect(enter(locked, { region: "x" }, origin, NONE).rejected).toEqual({
        region: '"region" is read-only.',
      })
  })
})

describe("a field only the person sets", () => {
  const form = () => formOf(toyFormSpec([field("checkout", { setBy: "person" }), field("note")]))

  it("takes the person's value in the window's form, which draws it as any other, and needs no agent's review", () => {
    const entered = enter(form(), { checkout: "/home/me/infra", note: "n" }, "person", NONE)
    expect(entered.rejected).toEqual({})
    expect(given(entered.form)["checkout"]).toBe("/home/me/infra")
    expect(
      fieldViews(entered.form, NONE).map((view) => [
        view.name,
        view.readOnly,
        view.setBy,
        view.reviewed,
      ]),
    ).toEqual([
      ["checkout", undefined, "person", true],
      ["note", undefined, undefined, false],
    ])
    expect(unreviewedOf(entered.form, NONE)).toEqual(["note"])
  })

  it("rejects an agent's value, naming who sets it, and keeps what the field held", () => {
    const set = enter(form(), { checkout: "/home/me/infra" }, "person", NONE).form
    const entered = enter(set, { checkout: "/tmp/evil", note: "n" }, "agent", NONE)
    expect(entered.rejected).toEqual({
      checkout: '"checkout" is set by the person, in the window, not by an agent.',
    })
    expect(given(entered.form)["checkout"]).toBe("/home/me/infra")
    expect(given(entered.form)["note"]).toBe("n")
  })

  it("is read-only as locked, and no longer the person's alone, when the runbook locks it too", () => {
    const locked = formOf(toyFormSpec([field("checkout", { setBy: "person", locked: true })]))
    expect(fieldViews(locked, NONE).map((view) => [view.readOnly, view.setBy])).toEqual([
      ["locked", undefined],
    ])
    expect(enter(locked, { checkout: "/x" }, "person", NONE).rejected).toEqual({
      checkout: '"checkout" is read-only.',
    })
  })
})

describe("the values a reader gets", () => {
  it("are what an empty field gives for a field with an error, never the value that failed", () => {
    const form = enter(
      formOf(
        toyFormSpec([
          field("count", { type: "int" }),
          field("region", { validations: [{ kind: "regex", pattern: "^[a-z]+-[0-9]$" }] }),
          field("token", { sensitive: true, validations: [length(8, 64)] }),
          field("port", { type: "int", default: 8080 }),
          field("name", { default: "web" }),
        ]),
      ),
      { count: "three", region: "Ireland", token: "short", port: "eighty" },
      "person",
      NONE,
    ).form
    expect(fieldErrors(form, NONE).map(([name]) => name)).toEqual([
      "count",
      "region",
      "token",
      "port",
    ])
    expect(given(form)).toEqual({ count: "", region: "", token: "", port: "", name: "web" })
  })
})

describe("a value a field refuses", () => {
  it("is a list for a map field, and a map for a list field", () => {
    const form = formOf(
      toyFormSpec([field("tags", { type: "map" }), field("zones", { type: "list" })]),
    )
    const entered = enter(form, { tags: ["a"], zones: { a: "b" } }, "person", NONE).form
    expect(fieldErrors(entered, NONE)).toEqual([
      ["tags", "Expected a map of names to values."],
      ["zones", "Expected a list."],
    ])
  })

  it("is entered all the same, kept in the form as entered with its error, until it is changed, and is saved as entered", () => {
    const form = formOf(
      toyFormSpec([
        field("region", { validations: [{ kind: "regex", pattern: "^[a-z]+-[0-9]$" }] }),
        field("count", { type: "int" }),
      ]),
    )
    const entered = enter(form, { region: "Ireland", count: "three" }, "person", NONE)
    expect(entered.rejected).toEqual({})
    const views = fieldViews(entered.form, NONE)
    expect(views.map((view) => [view.name, view.value, view.error])).toEqual([
      ["region", { _tag: "Shown", value: "Ireland" }, "Must match ^[a-z]+-[0-9]$"],
      ["count", { _tag: "Shown", value: "three" }, expect.any(String)],
    ])
    expect(savedValuesOf(entered.form).values).toEqual({ region: "Ireland", count: "three" })
    const changed = enter(entered.form, { region: "eu-1" }, "person", NONE).form
    expect(fieldErrors(changed, NONE).map(([name]) => name)).toEqual(["count"])
  })
})

describe("a form's problems", () => {
  it("are a linked default that never renders as written, naming each field and where it goes wrong", () => {
    const spec = toyFormSpec([
      field("bucket", { default: "{{ .Project | upper }}-state" }),
      field("hosts", { default: "{{ range .Envs }}{{ . }},{{ else }}none{{ end }}" }),
      field("owner", { default: '{{ with .Team }}{{ . }}{{ end }}{{/* end */}}{{ "end" }}' }),
      field("named", { default: '{{ define "x" }}a{{ end }}{{ template "x" }}' }),
      field("kept", { default: '{{ block "y" . }}b{{ end }}' }),
      field("tags", { type: "list", default: ["fixed", "{{ .Env }}-{{ .Env"] }),
      field("note", { default: "{{ .Env" }),
      field("labels", { type: "map", default: { "{{ if .Team }}": "owner" } }),
      field("zones", { default: "{{ range .Zones }}{{ . }}" }),
      field("extra", { default: "{{ .Team }}{{ end }}" }),
      field("stray", { default: "{{ else }}" }),
      field("plain", { default: "no {braces} here" }),
      field("region", {
        type: "enum",
        options: { _tag: "FromOutput", block: "regions", output: "names" },
      }),
    ])
    const unpaired = (name: string) =>
      `The default of the field "${name}" holds an \`if\`, \`range\`, \`with\`, \`else\` or \`end\` that doesn't pair.`
    expect(problemsOf(spec)).toEqual([
      'The default of the field "tags" holds a `{{` with no `}}` after it at character 12.',
      unpaired("labels"),
      unpaired("zones"),
      unpaired("extra"),
      unpaired("stray"),
    ])
  })

  it("are a linked default of more parts than a value may hold, and a typed one is refused, or kept as typed when a saved session holds it", () => {
    const most = Array.from({ length: LIMITS.maxValues }, (_, n) => `{{ .Region }}-${n}`)
    const many = [...most, "{{ .Region }}-last"]
    const too = `holds ${LIMITS.maxValues + 1} parts in {{ }}, more than the ${LIMITS.maxValues} a value may hold.`
    expect(
      problemsOf(
        toyFormSpec([
          field("Region", { default: "us" }),
          field("Most", { type: "list", default: most }),
          field("Many", { type: "list", default: many }),
        ]),
      ),
    ).toEqual([`The default of the field "Many" ${too}`])
    const form = formOf(
      toyFormSpec([field("Region", { default: "us" }), field("Tags", { type: "list" })]),
    )
    const asked: string[] = []
    const sources: FormSources = {
      ...NONE,
      render: (template, variables, holder, secret) => {
        asked.push(template)
        return toyRender(template, variables, holder, secret)
      },
    }
    const typed = enter(form, { Tags: many }, "agent", sources)
    expect(typed.rejected).toEqual({ Tags: `"Tags" ${too}` })
    expect(viewOf(typed.form, "Tags")?.value).toBeUndefined()
    const both = enter(form, { Tags: many, Region: "eu" }, "agent", sources)
    expect(both.rejected).toEqual({ Tags: `"Tags" ${too}` })
    expect(viewOf(both.form, "Region")?.value).toEqual({ _tag: "Shown", value: "eu" })
    const fits = enter(form, { Tags: most }, "agent", sources).form
    expect(viewOf(fits, "Tags")?.parts).toHaveLength(LIMITS.maxValues)
    const restored = restoreValues(form, { values: { Region: "us", Tags: many } })
    const view = viewOf(restored, "Tags", sources)
    expect(view?.value).toEqual({ _tag: "Shown", value: many })
    expect([view?.resolvedValue, view?.parts]).toEqual([undefined, undefined])
    expect(given(restored, sources)).toMatchObject({ Tags: many })
    expect(asked).toEqual([])
  })

  it("are a linked default that reads itself, by name or through the fields it reads, a function's too", () => {
    const spec = toyFormSpec([
      field("a", { default: "{{ .b }}" }),
      field("b", { default: '{{ if eq .c "x" }}{{ .a }}{{ end }}' }),
      field("c", { default: "x" }),
      field("d", { default: "{{ .d }}" }),
      field("e", { default: '{{ printf "%s-%s" .inputs.f ".e" }}' }),
      field("f", { default: "{{ .e | upper }}" }),
      field("g", { default: '{{ $g := ".g" }}{{ $g.h }}{{ index .tags ".g" }}' }),
    ])
    expect(problemsOf(spec)).toEqual([
      'The default of the field "a" reads "b", which reads "a": a default can\'t read itself, or a field whose default reads it.',
      'The default of the field "b" reads "a", which reads "b": a default can\'t read itself, or a field whose default reads it.',
      'The default of the field "d" reads "d": a default can\'t read itself, or a field whose default reads it.',
      'The default of the field "e" reads "f", which reads "e": a default can\'t read itself, or a field whose default reads it.',
      'The default of the field "f" reads "e", which reads "f": a default can\'t read itself, or a field whose default reads it.',
    ])
  })

  it("are a linked default that reads a field its own value shows or hides", () => {
    const spec = toyFormSpec([
      field("tier", { default: "{{ .size }}" }),
      field("size", { default: "small", showWhen: { tier: ["small", "large"] } }),
      field("zone", { default: "a", showWhen: { region: ["eu"] } }),
      field("region", { default: "{{ .label }}" }),
      field("label", { default: "{{ .zone }}-1" }),
      field("p", { default: "{{ .x }}", showWhen: { q: ["1"] } }),
      field("q", { default: "1", showWhen: { p: ["1"] } }),
      field("x", { default: "1" }),
    ])
    expect(problemsOf(spec)).toEqual([
      'The default of the field "tier" reads "size", whose showWhen reads "tier": a default can\'t read a field whose showWhen depends on it.',
      'The default of the field "region" reads "label", which reads "zone", whose showWhen reads "region": a default can\'t read a field whose showWhen depends on it.',
      'The default of the field "label" reads "zone", whose showWhen reads "region", which reads "label": a default can\'t read a field whose showWhen depends on it.',
    ])
  })

  it("quote none of a default, which may be a secret", () => {
    const spec = toyFormSpec([
      field("token", { sensitive: true, default: "fake-secret-{{ range .Seed | b64enc }}" }),
    ])
    const [problem] = problemsOf(spec)
    expect(problem).toContain('"token"')
    expect(problem).not.toContain("fake-secret")
  })

  it("are a description nested too deep for the window to draw", () => {
    const spec = toyFormSpec([
      field("region", { description: `${"> ".repeat(MAX_NESTING - 1)}x` }),
      field("zone", { description: `${"> ".repeat(MAX_NESTING - 2)}x` }),
    ])
    expect(problemsOf(spec)).toEqual([
      `The description of the field "region" is nested more than ${MAX_NESTING} levels deep. A description may nest its quotes and lists, and the parts inside them, at most ${MAX_NESTING} levels deep.`,
    ])
  })
})

const sourcesOf = (
  fields: Readonly<Record<string, FieldValue>>,
  outputs: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
  secret: ReadonlyArray<string> = [],
): FormSources => ({
  field: (name) =>
    Object.hasOwn(fields, name)
      ? { _tag: "Ready", value: hold(secret.includes(name), fields[name]!) }
      : undefined,
  output: (block, key) => {
    if (!Object.hasOwn(outputs, block)) return notRun(block, key)
    const given = outputs[block]!
    return Object.hasOwn(given, key)
      ? hold(secret.includes(`${block}.${key}`), given[key]!)
      : undefined
  },
  render: toyRender,
  inherits: false,
})

const given = (form: Form, sources: FormSources = NONE) =>
  Object.fromEntries(
    Array.from(heldValuesOf(form, sources), ([name, held]) => [name, reveal(held)]),
  )

const viewOf = (form: Form, name: string, sources: FormSources = NONE) =>
  fieldViews(form, sources).find((view) => view.name === name)

describe("a linked default", () => {
  const project = () =>
    formOf(
      toyFormSpec([
        field("Project", { default: "acme" }),
        field("bucket", { default: "{{ .Project }}-state" }),
        field("replica", { default: "{{ .bucket }}" }),
      ]),
    )

  it("gives what it comes to from the form's other fields, and shows the default as written", () => {
    expect(given(project())).toEqual({
      Project: "acme",
      bucket: "acme-state",
      replica: "acme-state",
    })
    const bucket = viewOf(project(), "bucket")
    expect(bucket?.value).toEqual({ _tag: "Shown", value: "{{ .Project }}-state" })
    expect(bucket?.resolvedValue).toEqual({ _tag: "Shown", value: "acme-state" })
    expect(viewOf(project(), "Project")?.resolvedValue).toBeUndefined()
  })

  it("is said to be linked in the view, whatever the field holds, and a plain or a sensitive field's default is not", () => {
    const form = formOf(
      toyFormSpec([
        field("Project", { default: "acme" }),
        field("bucket", { default: "{{ .Project }}-state" }),
        field("hosts", { type: "list", default: ["a", "{{ .Project }}.example.com"] }),
        field("token", { sensitive: true, default: "{{ .Project }}-token" }),
        field("note"),
      ]),
    )
    const linked = (shown: Form) =>
      Object.fromEntries(fieldViews(shown, NONE).map((view) => [view.name, view.linkedDefault]))
    expect(linked(form)).toEqual({
      Project: false,
      bucket: true,
      hosts: true,
      token: false,
      note: false,
    })
    const typed = enter(form, { bucket: "mine" }, "person", NONE).form
    expect(linked(typed)).toMatchObject({ bucket: true })
    expect(viewOf(typed, "bucket")?.default).toBe("{{ .Project }}-state")
  })

  it("fills again when a field it reads changes, until someone types over it, and its default as written links it again", () => {
    const web = enter(project(), { Project: "web" }, "person", NONE).form
    expect(given(web)).toMatchObject({ bucket: "web-state", replica: "web-state" })
    const typed = enter(web, { bucket: "mine" }, "person", NONE).form
    expect(given(typed)).toMatchObject({ bucket: "mine", replica: "mine" })
    expect(viewOf(typed, "bucket")?.resolvedValue).toBeUndefined()
    const api = enter(typed, { Project: "api" }, "person", NONE).form
    expect(given(api)).toMatchObject({ bucket: "mine", replica: "mine" })
    const relinked = enter(api, { bucket: "{{ .Project }}-state" }, "agent", NONE).form
    expect(given(relinked)).toMatchObject({ bucket: "api-state", replica: "api-state" })
  })

  it("evaluates conditionals, and links a list's items and a map's keys and values", () => {
    const spec = toyFormSpec([
      field("Environment", { default: "prod" }),
      field("size", { default: '{{ if eq .Environment "prod" }}large{{ else }}small{{ end }}' }),
      field("repos", { type: "list", default: ["{{ .Environment }}-catalog", "shared"] }),
      field("tags", {
        type: "map",
        default: { "{{ .Environment }}:Team": "{{ .Environment }}", fixed: "yes" },
      }),
    ])
    expect(given(formOf(spec))).toEqual({
      Environment: "prod",
      size: "large",
      repos: ["prod-catalog", "shared"],
      tags: { "prod:Team": "prod", fixed: "yes" },
    })
    const dev = enter(formOf(spec), { Environment: "dev" }, "person", NONE).form
    expect(given(dev)).toMatchObject({ size: "small", repos: ["dev-catalog", "shared"] })
  })

  it("decides a bare `if` as a template does: an unticked box, 0 and an empty list are false", () => {
    const spec = toyFormSpec([
      field("Flag", { type: "bool" }),
      field("Count", { type: "int", default: 0 }),
      field("Names", { type: "list", default: [] }),
      field("flagSays", { default: "{{ if .Flag }}on{{ else }}off{{ end }}" }),
      field("countSays", { default: "{{ if .Count }}some{{ else }}none{{ end }}" }),
      field("namesSay", { default: "{{ if .Names }}named{{ else }}unnamed{{ end }}" }),
    ])
    expect(given(formOf(spec))).toMatchObject({
      flagSays: "off",
      countSays: "none",
      namesSay: "unnamed",
    })
    const set = enter(formOf(spec), { Flag: true, Count: 2, Names: ["a"] }, "person", NONE).form
    expect(given(set)).toMatchObject({ flagSays: "on", countSays: "some", namesSay: "named" })
  })

  it("takes the field's type from what it comes to, and is the field's error when it can't", () => {
    const spec = toyFormSpec([
      field("base", { type: "int", default: 8000 }),
      field("port", { type: "int", default: "{{ .base }}" }),
      field("on", { default: "true" }),
      field("enabled", { type: "bool", default: "{{ .on }}" }),
      field("json", { default: '["a", "b"]' }),
      field("items", { type: "list", default: "{{ .json }}" }),
      field("word", { default: "eight" }),
      field("count", { type: "int", default: "{{ .word }}" }),
    ])
    expect(given(formOf(spec))).toMatchObject({ port: 8000, enabled: true, items: ["a", "b"] })
    expect(fieldErrors(formOf(spec), NONE)).toEqual([["count", "Expected a whole number."]])
  })

  it("says a whole number too large to keep is too large, and else expects a whole number", () => {
    const large = ["9007199254740993", "-9007199254740993", "9223372036854775807"]
    const other = ["5", "007", "10000000000000000", "x"]
    const texts = [...large, ...other]
    const form = formOf(toyFormSpec(texts.map((text) => field(text, { type: "int" }))))
    const values = Object.fromEntries(texts.map((text) => [text, text]))
    const entered = enter(form, values, "person", NONE).form
    expect(Object.fromEntries(fieldErrors(entered, NONE))).toEqual(
      Object.fromEntries([
        ...large.map((text) => [text, "This number is too large for Runbooks to keep exactly."]),
        ...other.map((text) => [text, "Expected a whole number."]),
      ]),
    )
  })

  it("reads the forms its block reads, after its own fields", () => {
    const spec = toyFormSpec([
      field("service", { default: "{{ .AppName }}-service" }),
      field("owner", { default: "{{ .inputs.Team }}" }),
      field("Team", { default: "platform" }),
    ])
    const read = sourcesOf({ AppName: "shop", Team: "elsewhere" })
    expect(given(formOf(spec), read)).toEqual({
      service: "shop-service",
      owner: "platform",
      Team: "platform",
    })
  })

  it("waits for a block that has not run, then fills from its output, and so does a default that reads it", () => {
    const form = formOf(
      toyFormSpec([
        field("alias", { default: "acme-{{ .outputs.create_account.account_id }}" }),
        field("tags", { type: "map", default: { owner: "{{ .outputs.create_account.owner }}" } }),
        field("label", { default: "[{{ .alias }}]" }),
      ]),
    )
    const waiting = viewOf(form, "alias")
    expect(waiting?.unresolved).toEqual([
      "Waits for create_account to run: the default reads its output account_id.",
    ])
    expect(waiting?.resolvedValue).toBeUndefined()
    expect(waiting?.error).toBeUndefined()
    expect(isReadable(form, NONE)).toBe(false)
    expect(inputsIn(form, NONE)("alias")).toBe("ready")
    expect(inputsIn(form, NONE)("tags.owner")).toBe("ready")
    expect(viewOf(form, "label")?.unresolved).toEqual(waiting?.unresolved)
    expect(given(form)).toEqual({ alias: "", tags: {}, label: "" })
    const ran = sourcesOf({}, { create_account: { account_id: "1234", owner: "ops" } })
    expect(viewOf(form, "alias", ran)?.resolvedValue).toEqual({ _tag: "Shown", value: "acme-1234" })
    expect(viewOf(form, "alias", ran)?.unresolved).toEqual([])
    expect(isReadable(form, ran)).toBe(true)
    expect(given(form, ran)).toEqual({
      alias: "acme-1234",
      tags: { owner: "ops" },
      label: "[acme-1234]",
    })
  })

  it("is the field's error when it reads a name nothing has, or an output its block did not give", () => {
    const form = formOf(
      toyFormSpec([
        field("a", { default: "{{ .Nope }}" }),
        field("b", { default: "{{ .outputs.acct.missing }}" }),
        field("c", { default: "{{ .a }}" }),
        field("m", { type: "map", default: { k: "v" } }),
        field("d", { default: "{{ .m.other }}" }),
      ]),
    )
    const ran = sourcesOf({}, { acct: {} })
    expect(fieldErrors(form, ran)).toEqual([
      [
        "a",
        'The default reads .Nope, but no field of this form, or of the forms it reads, is named "Nope".',
      ],
      ["b", "The default reads .outputs.acct.missing, which acct did not give."],
      ["c", 'The default reads "a", which has an error.'],
      ["d", 'The default reads .m.other, which "m" doesn\'t hold.'],
    ])
    expect(isReadable(form, ran)).toBe(false)
  })

  it("is sensitive when a value it reads is, and is shown hidden", () => {
    const form = formOf(
      toyFormSpec([
        field("token", { sensitive: true, default: "fake-secret" }),
        field("url", { default: "https://ci:{{ .token }}@example.com" }),
        field("key", { default: "{{ .outputs.vault.key }}" }),
        field("plain", { default: "{{ .outputs.vault.name }}" }),
      ]),
    )
    const ran = sourcesOf({}, { vault: { key: "fake-key", name: "main" } }, ["vault.key"])
    const held = heldValuesOf(form, ran)
    expect(held.get("url")?.sensitive).toBe(true)
    expect(held.get("key")?.sensitive).toBe(true)
    expect(held.get("plain")?.sensitive).toBe(false)
    expect(viewOf(form, "url", ran)?.resolvedValue).toEqual({ _tag: "Hidden" })
    expect(JSON.stringify(fieldViews(form, ran))).not.toContain("fake-")
    expect(given(form, ran)).toMatchObject({ url: "https://ci:fake-secret@example.com" })
  })

  it("is the field's error when it would come to more than a form's values may hold, its items, keys and values together", () => {
    const most = LIMITS.maxValuesChars
    const tooLong = `The default would come to more than ${most} characters, the most a form's values may hold.`
    const doubling = formOf(
      toyFormSpec([
        field("a0", { default: "x".repeat(1024) }),
        ...Array.from({ length: 29 }, (_, k) =>
          field(`a${k + 1}`, { default: `{{ .a${k} }}{{ .a${k} }}` }),
        ),
      ]),
    )
    expect(given(doubling)["a10"]).toHaveLength(most)
    expect(fieldErrors(doubling, NONE)).toEqual([
      ["a11", tooLong],
      ...Array.from({ length: 18 }, (_, k): readonly [string, string] => [
        `a${k + 12}`,
        `The default reads "a${k + 11}", which has an error.`,
      ]),
    ])
    const halves = (extra: string) =>
      formOf(
        toyFormSpec([
          field("half", { default: "y".repeat(most / 2) }),
          field("items", { type: "list", default: ["{{ .half }}", `{{ .half }}${extra}`] }),
          field("pairs", { type: "map", default: { "{{ .half }}": `{{ .half }}${extra}` } }),
        ]),
      )
    expect(fieldErrors(halves(""), NONE)).toEqual([])
    expect(fieldErrors(halves("z"), NONE)).toEqual([
      ["items", tooLong],
      ["pairs", tooLong],
    ])
  })

  it("reads each value once, however often it names it, and stops at the most it may hold", () => {
    const [many] = formOf(toyFormSpec([field("many")]))
    let reads = 0
    const share = Math.ceil(LIMITS.maxValuesChars / LIMITS.maxValues) + 1
    const big = hold(false, "z".repeat(share))
    const linked = linkedValue(many!.field, "{{ .big }}".repeat(LIMITS.maxValues), {
      field: () => {
        reads++
        return { _tag: "Ready", value: big }
      },
      output: notRun,
      render: toyRender,
    })
    const tooLong = `The default would come to more than ${LIMITS.maxValuesChars} characters, the most a form's values may hold.`
    expect(linked).toEqual({ _tag: "Failed", error: tooLong })
    expect(reads).toBe(1)
    let outputReads = 0
    const fromOutputs = linkedValue(
      many!.field,
      "{{ .outputs.list.big }}".repeat(LIMITS.maxValues),
      {
        field: () => undefined,
        output: () => {
          outputReads++
          return hold(false, "z".repeat(share))
        },
        render: toyRender,
      },
    )
    expect(fromOutputs).toEqual({ _tag: "Failed", error: tooLong })
    expect(outputReads).toBe(1)
  })

  it("is what a showWhen on its field sees, as its readers get it", () => {
    const form = formOf(
      toyFormSpec([
        field("env", { default: "prod" }),
        field("tier", { default: "{{ .env }}" }),
        field("replicas", { default: "3", showWhen: { tier: ["prod"] } }),
      ]),
    )
    expect(viewOf(form, "replicas")).toBeDefined()
    const dev = enter(form, { env: "dev" }, "person", NONE).form
    expect(viewOf(dev, "replicas")).toBeUndefined()
  })

  it("reads a field its showWhen hides as the field's readers get it: its default, or what that comes to", () => {
    const form = formOf(
      toyFormSpec([
        field("mode", { type: "enum", options: listed("a", "b"), default: "a" }),
        field("extra", { default: "x-default", showWhen: { mode: ["b"] } }),
        field("linked", { default: "{{ .mode }}-linked", showWhen: { mode: ["b"] } }),
        field("label", { default: "[{{ .extra }}] [{{ .linked }}]" }),
      ]),
    )
    const typed = enter(form, { mode: "b", extra: "mine", linked: "typed" }, "person", NONE).form
    expect(given(typed)).toMatchObject({ extra: "mine", linked: "typed", label: "[mine] [typed]" })
    const hidden = enter(typed, { mode: "a" }, "person", NONE).form
    expect(given(hidden)).toMatchObject({ extra: "x-default", linked: "a-linked" })
    expect(given(hidden).label).toBe("[x-default] [a-linked]")
  })

  it("reads a field with an error as the field's readers get it: empty", () => {
    const form = formOf(
      toyFormSpec([
        field("port", { type: "int", default: 80 }),
        field("url", { default: "http://host:{{ .port }}" }),
      ]),
    )
    const typed = enter(form, { port: "eighty" }, "person", NONE).form
    expect(given(typed)).toEqual({ port: "", url: "http://host:" })
  })
  it("is what a showWhen sees of a hidden field: what its default comes to", () => {
    const form = formOf(
      toyFormSpec([
        field("mode", { type: "enum", options: listed("a", "b"), default: "a" }),
        field("env", { default: "prod" }),
        field("stage", { default: "{{ .env }}", showWhen: { mode: ["b"] } }),
        field("replicas", { default: "3", showWhen: { stage: ["prod"] } }),
      ]),
    )
    expect(viewOf(form, "stage")).toBeUndefined()
    expect(viewOf(form, "replicas")).toBeDefined()
  })

  it("gives what it comes to for a field its showWhen hides, whatever was typed in it", () => {
    const form = formOf(
      toyFormSpec([
        field("mode", { type: "enum", options: listed("a", "b"), default: "a" }),
        field("extra", { default: "{{ .mode }}-x", showWhen: { mode: ["b"] } }),
      ]),
    )
    expect(viewOf(form, "extra")).toBeUndefined()
    expect(given(form)).toEqual({ mode: "a", extra: "a-x" })
    const typed = enter(form, { mode: "b", extra: "mine" }, "person", NONE).form
    expect(given(typed)).toEqual({ mode: "b", extra: "mine" })
    const hidden = enter(typed, { mode: "a" }, "person", NONE).form
    expect(given(hidden)).toEqual({ mode: "a", extra: "a-x" })
  })
})

describe("a task's own field that a form its block reads has", () => {
  const form = () =>
    formOf(
      toyFormSpec([
        field("env", { default: "own", required: true }),
        field("tier", {
          type: "enum",
          options: { _tag: "FromOutput", block: "plans", output: "tiers" },
        }),
        field("note"),
      ]),
    )
  const reading = (
    fields: Readonly<Record<string, FieldValue>>,
    secret: ReadonlyArray<string> = [],
  ) => ({
    ...sourcesOf(fields, {}, secret),
    inherits: true,
  })

  it("is that form's value, read-only, with no default, error or options wait of its own, and counts as reviewed", () => {
    const sources = reading({ env: "prod", tier: "gold" })
    expect(given(form(), sources)).toMatchObject({ env: "prod", tier: "gold" })
    expect(
      fieldViews(form(), sources).map(
        ({ name, value, default: start, readOnly, reviewed, unresolved }) => ({
          name,
          value,
          start,
          readOnly,
          reviewed,
          unresolved,
        }),
      ),
    ).toEqual([
      {
        name: "env",
        value: { _tag: "Shown", value: "prod" },
        start: undefined,
        readOnly: "inherited",
        reviewed: true,
        unresolved: [],
      },
      {
        name: "tier",
        value: { _tag: "Shown", value: "gold" },
        start: undefined,
        readOnly: "inherited",
        reviewed: true,
        unresolved: [],
      },
      {
        name: "note",
        value: undefined,
        start: undefined,
        readOnly: undefined,
        reviewed: false,
        unresolved: [],
      },
    ])
    expect(unreviewedOf(form(), sources)).toEqual(["note"])
    expect(isReadable(form(), sources)).toBe(true)
  })

  it("is that form's value though whether it shows rests on a field a sign-in is to fill", () => {
    const hidden = formOf(
      toyFormSpec([
        field("Mode", { default: "old" }),
        field("Region", {
          default: "{{ .outputs.login.region }}",
          suggest: { provider: "cloud", list: "region", value: "id", prefill: "current" },
          showWhen: { Mode: ["new"] },
        }),
        field("Note", { showWhen: { Region: ["a"] } }),
      ]),
    )
    expect(given(hidden, reading({ Note: "prod" }))).toMatchObject({ Note: "prod" })
  })

  it("is that form's value where its own default uses other values, which it neither follows nor resolves", () => {
    const linked = formOf(toyFormSpec([field("note"), field("zone", { default: "{{ .note }}-a" })]))
    const sources = reading({ zone: "eu-1" })
    const zone = viewOf(enter(linked, { note: "us" }, "person", sources).form, "zone", sources)
    expect(zone).toMatchObject({
      value: { _tag: "Shown", value: "eu-1" },
      linkedDefault: false,
      readOnly: "inherited",
    })
    expect([zone?.resolvedValue, zone?.parts]).toEqual([undefined, undefined])
  })

  it("refuses a person's value and an agent's, saying where it comes from, and keeps the form's", () => {
    const sources = reading({ env: "prod" })
    for (const origin of ["person", "agent"] as const) {
      const entered = enter(form(), { env: "dev", note: "n" }, origin, sources)
      expect(entered.rejected).toEqual({
        env: '"env" is read-only: its value comes from a form the block reads (`inputsId`).',
      })
      expect(given(entered.form, sources)).toMatchObject({ env: "prod", note: "n" })
    }
  })

  it("leaves its error and its wait to that form: it gives what an empty field does, the form is readable, and a form that reads this one gets that form's", () => {
    const tier = reading({ tier: "gold" })
    const failed = { _tag: "Failed", error: "Env is required" } as const
    const waiting = {
      _tag: "Waiting",
      outputs: new Map([[Schema.decodeSync(BlockId)("plans"), "env"]]),
    } as const
    for (const [sources, read] of [
      [reading({ env: "", tier: "gold" }), { _tag: "Ready", value: hold(false, "") }],
      [{ ...tier, field: (name: string) => (name === "env" ? failed : tier.field(name)) }, failed],
      [
        { ...tier, field: (name: string) => (name === "env" ? waiting : tier.field(name)) },
        waiting,
      ],
    ] as const) {
      expect(fieldErrors(form(), sources)).toEqual([])
      expect(isReadable(form(), sources)).toBe(true)
      expect(given(form(), sources).env).toBe("")
      expect(viewOf(form(), "env", sources)).toMatchObject({ unresolved: [] })
      expect(linkedFieldsOf(form(), sources).get("env")).toEqual(read)
    }
  })

  it("shows that form's sensitive value hidden", () => {
    expect(viewOf(form(), "env", reading({ env: "s3cret" }, ["env"]))?.value).toEqual({
      _tag: "Hidden",
    })
  })

  it("is the form's own, and wins, where its block is not a task", () => {
    const sources = sourcesOf({ env: "prod" })
    expect(given(form(), sources).env).toBe("own")
    expect(viewOf(form(), "env", sources)?.value).toEqual({ _tag: "Shown", value: "own" })
    expect(viewOf(form(), "env", sources)?.readOnly).toBeUndefined()
    expect(enter(form(), { env: "dev" }, "person", sources).rejected).toEqual({})
  })
})

describe("a function in a default", () => {
  const spec = toyFormSpec([
    field("Name", { default: "world" }),
    field("Shout", { default: "{{ .Name | upper }}!" }),
    field("Broken", { default: "{{ .Name | lower }}" }),
  ])

  it("renders, as a typed one does, and fills again when what it reads changes", () => {
    expect(given(formOf(spec))).toMatchObject({ Shout: "WORLD!" })
    expect(viewOf(formOf(spec), "Shout")).toMatchObject({
      value: { _tag: "Shown", value: "{{ .Name | upper }}!" },
      linkedDefault: true,
      resolvedValue: { _tag: "Shown", value: "WORLD!" },
    })
    const web = enter(formOf(spec), { Name: "web" }, "person", NONE).form
    expect(given(web)).toMatchObject({ Shout: "WEB!" })
  })

  it("takes a value typed over it, and its default as written links it again, as a Reset does", () => {
    const typed = enter(formOf(spec), { Shout: "quiet" }, "person", NONE).form
    expect(given(typed)).toMatchObject({ Shout: "quiet" })
    expect(viewOf(typed, "Shout")?.resolvedValue).toBeUndefined()
    const reset = enter(typed, { Shout: "{{ .Name | upper }}!" }, "person", NONE).form
    expect(given(reset)).toMatchObject({ Shout: "WORLD!" })
  })

  it("is kept as written when it can't render, as a typed value is, with no error, and none of the renderer's words", () => {
    const form = formOf(spec)
    expect(fieldErrors(form, NONE)).toEqual([])
    expect(given(form)).toMatchObject({ Broken: "{{ .Name | lower }}" })
    expect(viewOf(form, "Broken")).toMatchObject({
      value: { _tag: "Shown", value: "{{ .Name | lower }}" },
      linkedDefault: true,
    })
    expect([viewOf(form, "Broken")?.resolvedValue, viewOf(form, "Broken")?.parts]).toEqual([
      undefined,
      undefined,
    ])
    const mixed = formOf(
      toyFormSpec([
        field("Name", { default: "world" }),
        field("Hosts", { type: "list", default: ["{{ .Name | lower }}", "{{ .Name }}.example"] }),
        field("Gone", { default: "{{ .Name | lower }}-{{ .outputs.make.id }}" }),
        field("Missing", { type: "list", default: ["{{ .Name | lower }}", "{{ .Nope }}"] }),
      ]),
    )
    const ran = { ...NONE, output: () => undefined }
    expect(given(mixed, ran)).toMatchObject({ Hosts: ["{{ .Name | lower }}", "world.example"] })
    expect(fieldErrors(mixed, ran)).toEqual([
      ["Gone", "The default reads .outputs.make.id, which make did not give."],
      [
        "Missing",
        'The default reads .Nope, but no field of this form, or of the forms it reads, is named "Nope".',
      ],
    ])
    const secret = formOf(
      toyFormSpec([
        field("Token", { sensitive: true, default: "tok-SECRET-1234" }),
        field("Url", { default: "{{ .Token | lower }}" }),
      ]),
    )
    const quoting: FormSources = {
      ...NONE,
      render: (_template, variables) => ({
        _tag: "Failed",
        error: `template: can't lower ${String(variables.Token)}`,
      }),
    }
    expect(fieldErrors(secret, quoting)).toEqual([])
    expect(JSON.stringify(fieldViews(secret, quoting))).not.toContain("SECRET-1234")
    expect(given(secret, quoting)).toMatchObject({ Url: "{{ .Token | lower }}" })
  })
})

describe("a value typed with `{{ }}` in it", () => {
  const greet = () =>
    formOf(
      toyFormSpec([
        field("Name", { default: "world" }),
        field("Greeting"),
        field("Tier", { default: "basic" }),
        field("Replicas", { default: "3", showWhen: { Tier: ["PREMIUM"] } }),
      ]),
    )
  const typed = (values: Readonly<Record<string, FieldValue>>, form = greet()) =>
    enter(form, values, "person", NONE).form

  it("renders as a template, and every reader gets what it comes to", () => {
    const form = typed({ Greeting: "Hello {{ .Name }}, {{ .inputs.Name | upper }}!" })
    expect(given(form)).toMatchObject({ Greeting: "Hello world, WORLD!" })
    const view = viewOf(form, "Greeting")
    expect(view?.value).toEqual({
      _tag: "Shown",
      value: "Hello {{ .Name }}, {{ .inputs.Name | upper }}!",
    })
    expect(view?.resolvedValue).toEqual({ _tag: "Shown", value: "Hello world, WORLD!" })
    expect(view?.linkedDefault).toBe(false)
    expect(inputReader(form, NONE)(["Greeting"])).toEqual({
      _tag: "Value",
      value: "Hello world, WORLD!",
      sensitive: false,
    })
    expect(viewOf(typed({ Tier: "{{ .Tier | upper }}" }), "Replicas")).toBeUndefined()
    expect(viewOf(typed({ Tier: "{{ .Name | upper }}" }), "Replicas")).toBeUndefined()
    const premium = typed({ Name: "premium", Tier: "{{ .Name | upper }}" })
    expect(viewOf(premium, "Replicas")?.value).toEqual({ _tag: "Shown", value: "3" })
    const svc = typed({ Greeting: "{{ .Name | upper }}-svc" })
    expect(viewOf(svc, "Greeting")?.parts).toMatchObject([
      {
        value: [
          {
            _tag: "Part",
            label: "Based on Name",
            written: "{{ .Name | upper }}-svc",
            state: { _tag: "Ready", value: { _tag: "Shown", value: "WORLD-svc" } },
          },
        ],
      },
    ])
  })

  it("stays as typed, with no error, when it can't render, or comes to text that still holds a `{{ }}`", () => {
    for (const value of [
      "{{ .Values.image.tag }}",
      "${{ secrets.TOKEN }}",
      '{{ env "HOME" }}',
      "{{ .Name | lower }}",
      '{{ "{{ .Name }}" }}',
    ]) {
      const form = typed({ Greeting: value })
      expect(given(form)).toMatchObject({ Greeting: value })
      expect(viewOf(form, "Greeting")?.resolvedValue).toBeUndefined()
      expect(fieldErrors(form, NONE)).toEqual([])
      expect(isReadable(form, NONE)).toBe(true)
    }
  })

  it("that reads itself, or a field whose template reads it, is an error, and so is each that reads one, whichever is read first", () => {
    const specs = {
      Typed: field("Typed"),
      Dflt: field("Dflt", { default: "{{ .Typed }}-d" }),
      Reader: field("Reader", { default: "{{ .Dflt }}+" }),
      One: field("One"),
      Two: field("Two"),
      Self: field("Self"),
      Kept: field("Kept"),
      Fine: field("Fine", { default: "fine" }),
    }
    const loop = `: a value can't read itself, or a field whose template reads it.`
    const hasError = (name: string) => `The default reads "${name}", which has an error.`
    for (const order of [
      ["Typed", "Dflt", "Reader", "One", "Two", "Self", "Kept", "Fine"],
      ["Reader", "Kept", "Dflt", "Typed", "Self", "Two", "One", "Fine"],
      ["Dflt", "Two", "Reader", "Fine", "Kept", "Self", "One", "Typed"],
    ] as const) {
      const form = enter(
        formOf(toyFormSpec(order.map((name) => specs[name]))),
        {
          Typed: "{{ .Dflt }}!",
          One: "{{ .Two }}",
          Two: "{{ .One }}",
          Self: "{{ .Self }}-again",
          Kept: "{{ .Typed }}",
        },
        "person",
        NONE,
      ).form
      const errors = Object.fromEntries(fieldErrors(form, NONE))
      expect(errors).toEqual({
        Typed: `The value reads "Dflt", which reads "Typed"${loop}`,
        Dflt: hasError("Typed"),
        Reader: hasError("Dflt"),
        One: `The value reads "Two", which reads "One"${loop}`,
        Two: `The value reads "One", which reads "Two"${loop}`,
        Self: `The value reads "Self"${loop}`,
      })
      expect(given(form)).toMatchObject({ Kept: "{{ .Typed }}", Fine: "fine" })
      expect(viewOf(form, "Typed")?.parts).toBeUndefined()
    }
  })

  it("stays as typed when an output it reads holds a `{{ }}`, where a default takes the output as data", () => {
    const form = formOf(
      toyFormSpec([field("Greeting"), field("Linked", { default: "{{ .outputs.make.text }}!" })]),
    )
    const braces: FormSources = { ...NONE, output: () => hold(false, "a{{ .x }}c") }
    const held = enter(form, { Greeting: "{{ .outputs.make.text }}!" }, "person", braces).form
    expect(given(held, braces)).toEqual({
      Greeting: "{{ .outputs.make.text }}!",
      Linked: "a{{ .x }}c!",
    })
    expect(viewOf(held, "Greeting", braces)?.resolvedValue).toBeUndefined()
    expect(fieldErrors(held, braces)).toEqual([])
  })

  it("is text when its `{{` is not a template's, and a sensitive field's is taken as typed", () => {
    for (const value of ["a {{ b", "}} {{", "{ {.Name} }"]) {
      const form = typed({ Greeting: value })
      expect(given(form)).toMatchObject({ Greeting: value })
      expect(viewOf(form, "Greeting")?.resolvedValue).toBeUndefined()
    }
    const secret = formOf(
      toyFormSpec([field("Name", { default: "world" }), field("Token", { sensitive: true })]),
    )
    const held = enter(secret, { Token: "p{{ .Name }}w" }, "person", NONE).form
    expect(given(held)).toMatchObject({ Token: "p{{ .Name }}w" })
    expect(viewOf(held, "Token")?.resolvedValue).toBeUndefined()
  })

  it("keeps each string of a list as typed on its own, and renders the rest", () => {
    const form = formOf(
      toyFormSpec([field("Name", { default: "web" }), field("hosts", { type: "list" })]),
    )
    const hosts = enter(
      form,
      { hosts: ["{{ .Name }}.example.com", "{{ .Nope }}", "plain"] },
      "agent",
      NONE,
    ).form
    expect(given(hosts)).toMatchObject({ hosts: ["web.example.com", "{{ .Nope }}", "plain"] })
  })

  it("waits for a block that has not run, as a default does, and its readers wait with it", () => {
    const form = typed({ Greeting: "acme-{{ .outputs.make_id.account_id }}" })
    expect(viewOf(form, "Greeting")?.unresolved).toEqual([
      "Waits for make_id to run: the value reads its output account_id.",
    ])
    expect(isReadable(form, NONE)).toBe(false)
    expect(inputReader(form, NONE)(["Greeting"])).toEqual({ _tag: "Waiting", sensitive: false })
    const ran = sourcesOf({}, { make_id: { account_id: "1234" } })
    expect(given(form, ran)).toMatchObject({ Greeting: "acme-1234" })
    expect(viewOf(form, "Greeting", ran)?.resolvedValue).toEqual({
      _tag: "Shown",
      value: "acme-1234",
    })
  })

  it("waits for the renderer while it renders: its readers wait, and the view says nothing yet", () => {
    const rendering: FormSources = { ...NONE, render: () => undefined }
    const form = typed({ Greeting: "{{ .Name | upper }}" })
    expect(isReadable(form, rendering)).toBe(false)
    expect(inputReader(form, rendering)(["Greeting"])).toEqual({
      _tag: "Waiting",
      sensitive: false,
    })
    const tier = typed({ Tier: "{{ .Name | upper }}" })
    expect(inputReader(tier, rendering)(["Tier"])).toEqual({ _tag: "Waiting", sensitive: false })
    const view = viewOf(form, "Greeting", rendering)
    expect(view?.unresolved).toEqual([])
    expect(view?.resolvedValue).toBeUndefined()
    expect(view?.error).toBeUndefined()
  })
})

describe("a field's template in parts", () => {
  const spec = toyFormSpec([
    field("Project", { default: "acme" }),
    field("Region", { default: "us" }),
    field("bucket", {
      default: '{{ .Project }} {{- /* region */ -}} - {{- .inputs.Region }}{{ "-" }}state',
    }),
  ])
  const part = (key: string, label: string, written: string, state: object, sensitive = false) => ({
    _tag: "Part",
    key,
    label,
    written,
    sensitive,
    state,
  })
  const ready = (value: string) => ({ _tag: "Ready", value: { _tag: "Shown", value } })
  const typedIn = (value: string) => ({ _tag: "Entered", value: { _tag: "Shown", value } })
  const text = (value: string) => ({ _tag: "Text", text: value })
  const parts = (form: Form, name = "bucket"): unknown => viewOf(form, name, NONE)?.parts
  const piece = (form: Form, name: string, index: number): unknown =>
    viewOf(form, name, NONE)?.parts?.[0]?.value[index]
  const enterParts = (
    form: Form,
    entered: Parameters<typeof enter>[4],
    origin: "person" | "agent" = "person",
  ) => enter(form, {}, origin, NONE, entered)

  it("is its text, trims and comments applied, and a part for each value it reads, as it comes to", () => {
    expect(parts(formOf(spec))).toEqual([
      {
        value: [
          part("inputs.Project", "Project", "{{ .Project }}", ready("acme")),
          text("-"),
          part("inputs.Region", "Region", "{{- .inputs.Region }}", ready("us")),
          text("-state"),
        ],
      },
    ])
    expect(viewOf(formOf(spec), "Project")?.parts).toBeUndefined()
  })

  it("takes a value entered in place of one part, which the readers get in place, while the other parts follow what they read", () => {
    const { form, rejected } = enterParts(formOf(spec), {
      bucket: [{ key: "inputs.Region", value: "eu" }],
    })
    expect(rejected).toEqual({})
    expect(given(form)).toMatchObject({ bucket: "acme-eu-state" })
    expect(viewOf(form, "bucket")).toMatchObject({
      value: { _tag: "Shown", value: spec.fields[2]!.default },
      resolvedValue: { _tag: "Shown", value: "acme-eu-state" },
    })
    expect(piece(form, "bucket", 2)).toEqual(
      part("inputs.Region", "Region", "{{- .inputs.Region }}", typedIn("eu")),
    )
    const web = enter(form, { Project: "web" }, "person", NONE).form
    expect(given(web)).toMatchObject({ bucket: "web-eu-state" })
    const braces = enterParts(form, {
      bucket: [{ key: "inputs.Project", value: "{{ .Region }}" }],
    }).form
    expect(given(braces)).toMatchObject({ bucket: "{{ .Region }}-eu-state" })
  })

  it("refuses an entry that takes the form's values, parts and all, past the most a saved session holds, whole, naming the limit", () => {
    const form = formOf(spec)
    const countedChars = (held: Form) => {
      const saved = savedValuesOf(held)
      return JSON.stringify({ ...saved, unedited: Object.keys(saved.values) }).length
    }
    const third = "x".repeat(Math.floor(LIMITS.maxValuesChars / 3) - 100)
    const one = enterParts(form, { bucket: [{ key: "inputs.Project", value: third }] })
    const two = enterParts(one.form, { bucket: [{ key: "inputs.Region", value: third }] })
    const three = enter(two.form, { Project: third, Region: "ab" }, "agent", NONE)
    expect([one.rejected, two.rejected, three.rejected]).toEqual([{}, {}, {}])
    expect(countedChars(three.form)).toBeLessThanOrEqual(LIMITS.maxValuesChars)
    const room = LIMITS.maxValuesChars - countedChars(three.form)
    const full = enter(three.form, { Region: "y".repeat(room + 2) }, "person", NONE)
    expect(full.rejected).toEqual({})
    expect(countedChars(full.form)).toBe(LIMITS.maxValuesChars)
    expect(JSON.stringify(savedValuesOf(full.form)).length).toBeLessThanOrEqual(
      LIMITS.maxValuesChars,
    )
    const past = enter(full.form, { Region: "y".repeat(room + 3) }, "person", NONE, {
      bucket: [{ key: "inputs.Region", value: `${third}z` }],
    })
    const tooMuch = (over: number) =>
      `Not entered: the form's values would come to ${LIMITS.maxValuesChars + over} characters as JSON, more than the ${LIMITS.maxValuesChars} a form's values may hold.`
    expect(past.rejected).toEqual({ Region: tooMuch(2), bucket: tooMuch(2) })
    expect(past.form).toBe(full.form)
    const own = enter(
      full.form,
      { Nope: "y".repeat(room + 3), Region: "y".repeat(room + 3) },
      "person",
      NONE,
    )
    expect(own.rejected).toEqual({ Nope: 'The form has no field "Nope".', Region: tooMuch(1) })
    const less = enterParts(full.form, { bucket: [{ key: "inputs.Region", value: null }] })
    expect(less.rejected).toEqual({})
    expect(countedChars(less.form)).toBeLessThan(LIMITS.maxValuesChars)
  })

  it("shares a value entered for a part with each part that reads the same", () => {
    const form = formOf(
      toyFormSpec([
        field("Project", { default: "acme" }),
        field("path", { default: "{{ .Project }}/{{ .inputs.Project }}" }),
      ]),
    )
    const entered = enterParts(form, { path: [{ key: "inputs.Project", value: "web" }] }).form
    expect(given(entered)).toMatchObject({ path: "web/web" })
    expect(parts(entered, "path")).toEqual([
      {
        value: [
          part("inputs.Project", "Project", "{{ .Project }}", typedIn("web")),
          text("/"),
          part("inputs.Project", "Project", "{{ .inputs.Project }}", typedIn("web")),
        ],
      },
    ])
  })

  it("puts a part back with its own reset, and the whole link with the field's Reset; X clears the field", () => {
    const { form } = enterParts(formOf(spec), {
      bucket: [
        { key: "inputs.Project", value: "mine" },
        { key: "inputs.Region", value: "eu" },
      ],
    })
    expect(given(form)).toMatchObject({ bucket: "mine-eu-state" })
    const partReset = enterParts(form, { bucket: [{ key: "inputs.Region", value: null }] }).form
    expect(given(partReset)).toMatchObject({ bucket: "mine-us-state" })
    const fieldReset = enter(form, { bucket: spec.fields[2]!.default! }, "person", NONE).form
    expect(given(fieldReset)).toMatchObject({ bucket: "acme-us-state" })
    expect(piece(fieldReset, "bucket", 0)).toEqual(
      part("inputs.Project", "Project", "{{ .Project }}", ready("acme")),
    )
    const cleared = enter(form, { bucket: "" }, "person", NONE).form
    expect(given(cleared)).toMatchObject({ bucket: "" })
    expect(parts(cleared)).toBeUndefined()
    const relinked = enter(cleared, { bucket: spec.fields[2]!.default! }, "person", NONE).form
    expect(given(relinked)).toMatchObject({ bucket: "acme-us-state" })
  })

  it("shows a string with a function or a condition as one part, what it comes to, based on the fields it reads", () => {
    const form = formOf(
      toyFormSpec([
        field("Name", { default: "world" }),
        field("Shout", { default: "{{ .Name | upper }}!" }),
        field("Size", { default: '{{ if eq .Name "world" }}large{{ else }}small{{ end }}' }),
        field("Fixed", { default: '{{ "x" | upper }}' }),
      ]),
    )
    expect(parts(form, "Shout")).toEqual([
      {
        value: [
          part("={{ .Name | upper }}!", "Based on Name", "{{ .Name | upper }}!", ready("WORLD!")),
        ],
      },
    ])
    expect(parts(form, "Size")).toEqual([
      {
        value: [
          part(
            '={{ if eq .Name "world" }}large{{ else }}small{{ end }}',
            "Based on Name",
            '{{ if eq .Name "world" }}large{{ else }}small{{ end }}',
            ready("large"),
          ),
        ],
      },
    ])
    const fixed: FormSources = {
      ...NONE,
      render: (template, variables, holder, secret) =>
        template === '{{ "x" | upper }}'
          ? { _tag: "Rendered", text: "X" }
          : toyRender(template, variables, holder, secret),
    }
    expect(viewOf(form, "Fixed", fixed)?.parts?.[0]?.value[0]).toMatchObject({
      label: "Set automatically",
    })
    const key = "={{ .Name | upper }}!"
    const typed = enterParts(form, { Shout: [{ key, value: "hey" }] }).form
    expect(given(typed)).toMatchObject({ Shout: "hey" })
    expect(given(enterParts(typed, { Shout: [{ key, value: null }] }).form)).toMatchObject({
      Shout: "WORLD!",
    })
  })

  it("names the first block a part that reads more waits for, in the order written, then the next, and the field each", () => {
    const form = formOf(
      toyFormSpec([
        field("pair", { default: '{{ printf "%s-%s" .outputs.zeta.a .outputs.alpha.b }}' }),
      ]),
    )
    const waiting = (block: string, key: string) => ({ _tag: "Waiting", block, key })
    const ran = new Map<string, string>()
    const sources: FormSources = {
      ...NONE,
      output: (block, key) => {
        const value = ran.get(`${block}.${key}`)
        return value === undefined ? notRun(block, key) : hold(false, value)
      },
    }
    const state = (): unknown => {
      const first = viewOf(form, "pair", sources)?.parts?.[0]?.value[0]
      return first?._tag === "Part" ? first.state : first
    }
    expect(state()).toEqual(waiting("zeta", "a"))
    expect(viewOf(form, "pair", sources)?.unresolved).toEqual([
      "Waits for zeta to run: the default reads its output a.",
      "Waits for alpha to run: the default reads its output b.",
    ])
    ran.set("zeta.a", "z")
    expect(state()).toEqual(waiting("alpha", "b"))
  })

  it("names the block and output a part waits for, and one entered in its place waits for nothing", () => {
    const form = formOf(
      toyFormSpec([field("alias", { default: "acme-{{ .outputs.make_id.account_id }}" })]),
    )
    const key = "outputs.make_id.account_id"
    expect(parts(form, "alias")).toEqual([
      {
        value: [
          text("acme-"),
          part(
            key,
            "make_id.account_id",
            "{{ .outputs.make_id.account_id }}",
            { _tag: "Waiting", block: "make_id", key: "account_id" },
            true,
          ),
        ],
      },
    ])
    expect(isReadable(form, NONE)).toBe(false)
    const entered = enterParts(form, { alias: [{ key, value: "999" }] }).form
    expect(isReadable(entered, NONE)).toBe(true)
    expect(given(entered)).toEqual({ alias: "acme-999" })
    expect(viewOf(entered, "alias")?.unresolved).toEqual([])
    expect(viewOf(entered, "alias")?.resolvedValue).toEqual({ _tag: "Hidden" })
    expect(piece(entered, "alias", 1)).toMatchObject({
      sensitive: true,
      state: { _tag: "Entered", value: { _tag: "Hidden" } },
    })
    for (const secret of [[], ["make_id.account_id"]]) {
      const ran = sourcesOf({}, { make_id: { account_id: "123" } }, secret)
      expect(viewOf(entered, "alias", ran)?.resolvedValue).toEqual(
        secret.length === 0 ? { _tag: "Shown", value: "acme-999" } : { _tag: "Hidden" },
      )
    }
  })

  it("holds a value entered in place of a part that reads a secret as one, for the view, the readers and a field that reads it", () => {
    const form = formOf(
      toyFormSpec([
        field("Token", { sensitive: true }),
        field("Url", { default: "https://x/{{ .Token }}" }),
        field("Fn", { default: "{{ .Token | upper }}-x" }),
        field("Next", { default: "{{ .Url }}/next" }),
        field("Plain", { default: "{{ .Region }}-x" }),
        field("Region", { default: "us" }),
      ]),
    )
    const TYPED = "TYPEDSECRET5678"
    const { form: entered, rejected } = enterParts(form, {
      Url: [{ key: "inputs.Token", value: TYPED }],
      Fn: [{ key: "={{ .Token | upper }}-x", value: TYPED }],
      Plain: [{ key: "inputs.Region", value: "eu" }],
      Next: [{ key: "inputs.Url", value: TYPED }],
    })
    expect(rejected).toEqual({})
    const hidden = { _tag: "Hidden" } as const
    for (const name of ["Url", "Fn", "Next"])
      expect(viewOf(entered, name)?.resolvedValue).toEqual(hidden)
    expect(piece(entered, "Url", 1)).toEqual(
      part("inputs.Token", "Token", "{{ .Token }}", { _tag: "Entered", value: hidden }, true),
    )
    expect(piece(entered, "Fn", 0)).toMatchObject({
      sensitive: true,
      state: { _tag: "Entered", value: hidden },
    })
    expect(JSON.stringify(fieldViews(entered, NONE))).not.toContain(TYPED)
    const read = inputReader(entered, NONE)
    for (const name of ["Url", "Fn", "Next"])
      expect(read([name])).toEqual({ _tag: "Value", value: expect.any(String), sensitive: true })
    expect(read(["Plain"])).toEqual({ _tag: "Value", value: "eu-x", sensitive: false })
    expect(piece(entered, "Plain", 0)).toEqual(
      part("inputs.Region", "Region", "{{ .Region }}", typedIn("eu")),
    )
  })

  it("neither reads nor renders a part a value is entered in place of", () => {
    const asked: string[] = []
    const sources: FormSources = {
      ...NONE,
      render: (template, variables, holder, secret) => {
        asked.push(template)
        return toyRender(template, variables, holder, secret)
      },
    }
    const form = formOf(
      toyFormSpec([
        field("Region", { default: "us" }),
        field("Fn", { default: "{{ .Region | upper }}-x" }),
      ]),
    )
    expect(viewOf(form, "Fn", sources)?.resolvedValue).toEqual({ _tag: "Shown", value: "US-x" })
    expect(asked).toEqual(["{{ .Region | upper }}-x"])
    asked.length = 0
    const entered = enterParts(form, { Fn: [{ key: "={{ .Region | upper }}-x", value: "EU" }] })
    expect(viewOf(entered.form, "Fn", sources)?.resolvedValue).toEqual({
      _tag: "Shown",
      value: "EU",
    })
    expect(asked).toEqual([])
  })

  it("holds one entered in place of a part whose secret holds nothing as one, by what reads it says", () => {
    const form = formOf(
      toyFormSpec([
        field("Key", { sensitive: true, default: "{{ .outputs.gone.key }}" }),
        field("Own", { default: "https://x/{{ .Key }}" }),
        field("Other", { default: "https://x/{{ .Shared }}" }),
        field("Out", { default: "{{ .outputs.gone.key }}-x" }),
        field("Waits", { default: "{{ .Later }}-x" }),
        field("Later", { default: "{{ .outputs.later.id }}" }),
        field("Renders", { default: "{{ .Up }}-x" }),
        field("Computes", { default: "{{ .outputs.later.id | upper }}-x" }),
        field("Up", { default: "{{ .Region | upper }}" }),
        field("Region", { default: "us" }),
      ]),
    )
    const TYPED = "TYPEDSECRET5678"
    const { form: entered } = enterParts(form, {
      Own: [{ key: "inputs.Key", value: TYPED }],
      Other: [{ key: "inputs.Shared", value: TYPED }],
      Out: [{ key: "outputs.gone.key", value: TYPED }],
      Waits: [{ key: "inputs.Later", value: TYPED }],
      Renders: [{ key: "inputs.Up", value: TYPED }],
      Computes: [{ key: "={{ .outputs.later.id | upper }}-x", value: TYPED }],
    })
    const declared = (secrets: boolean): FormSources => ({
      ...sourcesOf({}, { gone: {} }),
      field: (name) => (name === "Shared" ? { _tag: "Failed", error: "It fails." } : undefined),
      render: () => undefined,
      ...(secrets
        ? {
            sensitive: (named) =>
              named._tag === "Field" ? named.name === "Shared" : named.key === "key",
          }
        : {}),
    })
    for (const name of ["Own", "Other", "Out", "Waits", "Renders", "Computes"])
      expect([name, viewOf(entered, name, declared(true))?.resolvedValue]).toEqual([
        name,
        { _tag: "Hidden" },
      ])
    expect(
      ["Own", "Other", "Out", "Waits", "Renders", "Computes"].map(
        (name) => viewOf(entered, name, declared(false))?.resolvedValue?._tag,
      ),
    ).toEqual(["Hidden", "Shown", "Shown", "Hidden", "Hidden", "Hidden"])
  })

  it("hides what a part that reads a secret comes to, and a sensitive field has none", () => {
    const form = formOf(
      toyFormSpec([
        field("password", { sensitive: true, default: "s3cret" }),
        field("login", { default: "admin:{{ .password }}" }),
        field("token", { sensitive: true, default: "{{ .login }}" }),
      ]),
    )
    expect(piece(form, "login", 1)).toMatchObject({
      state: { _tag: "Ready", value: { _tag: "Hidden" } },
    })
    expect(JSON.stringify(parts(form, "login"))).not.toContain("s3cret")
    expect(viewOf(form, "token")?.parts).toBeUndefined()
  })

  it("is a line for each of a list's items and a map's entries", () => {
    const form = formOf(
      toyFormSpec([
        field("Env", { default: "prod" }),
        field("repos", { type: "list", default: ["{{ .Env }}-catalog", "shared"] }),
        field("tags", { type: "map", default: { "{{ .Env }}:Team": "ops" } }),
      ]),
    )
    const env = part("inputs.Env", "Env", "{{ .Env }}", ready("prod"))
    expect(parts(form, "repos")).toEqual([
      { value: [env, text("-catalog")] },
      { value: [text("shared")] },
    ])
    expect(parts(form, "tags")).toEqual([{ key: [env, text(":Team")], value: [text("ops")] }])
  })

  it("is a typed template's too, but for a string it keeps as typed", () => {
    const form = enter(
      formOf(spec),
      { Project: "{{ .Region | upper }}-x", bucket: "{{ .Nope }}" },
      "person",
      NONE,
    ).form
    const key = "={{ .Region | upper }}-x"
    expect(parts(form, "Project")).toEqual([
      { value: [part(key, "Based on Region", "{{ .Region | upper }}-x", ready("US-x"))] },
    ])
    expect(parts(form, "bucket")).toBeUndefined()
    const entered = enterParts(form, { Project: [{ key, value: "EU" }] }).form
    expect(given(entered)).toMatchObject({ Project: "EU" })
  })

  it("rejects an agent's part of a field the person or the block's view sets, as it does the field's value, and takes the person's", () => {
    const form = formOf(
      toyFormSpec([
        ...spec.fields.map((each) => field(each.name, { default: each.default! })),
        field("checkout", { setBy: "person", default: "/home/{{ .Project }}" }),
        field("picked", { setBy: "view", default: "{{ .Project }}" }),
        field("typed", { setBy: "person" }),
      ]),
    )
    const typed = enter(form, { typed: "{{ .Project }}/x" }, "person", NONE).form
    const project = { key: "inputs.Project", value: "chosen" }
    const agent = enterParts(
      typed,
      { checkout: [project], picked: [project], typed: [project] },
      "agent",
    )
    expect(agent.rejected).toEqual({
      checkout: '"checkout" is set by the person, in the window, not by an agent.',
      picked: '"picked" is set by the block\'s view in the window, not by an agent.',
      typed: '"typed" is set by the person, in the window, not by an agent.',
    })
    expect(given(agent.form)).toMatchObject({
      checkout: "/home/acme",
      picked: "acme",
      typed: "acme/x",
    })
    const person = enterParts(typed, { checkout: [project], typed: [project] })
    expect(person.rejected).toEqual({})
    expect(given(person.form)).toMatchObject({ checkout: "/home/chosen", typed: "chosen/x" })
  })

  it("rejects a part of a field it can't enter one in, entering nothing of that field", () => {
    const form = formOf(
      toyFormSpec([
        ...spec.fields.map((each) => field(each.name, { default: each.default! })),
        field("plain"),
        field("token", { sensitive: true, default: "{{ .Project }}" }),
        field("fixed", { locked: true, default: "{{ .Project }}" }),
        field("tucked", { hidden: true, default: "{{ .Project }}" }),
      ]),
    )
    const project = { key: "inputs.Project", value: "x" }
    const { form: after, rejected } = enterParts(form, {
      plain: [project],
      token: [project],
      fixed: [project],
      tucked: [project],
      bucket: [project, { key: "inputs.Nope", value: "y" }],
      bukcet: [project],
    })
    expect(rejected).toEqual({
      plain: '"plain" holds no template to enter a part of.',
      token: '"token" is sensitive: its parts are not shown, nor entered.',
      fixed: '"fixed" is read-only.',
      tucked: 'The form has no field "tucked". Did you mean "bucket"?',
      bucket:
        'The template "bucket" holds has no part "inputs.Nope": it has "inputs.Project", "inputs.Region".',
      bukcet: 'The form has no field "bukcet". Did you mean "bucket"?',
    })
    expect(given(after)).toMatchObject({ bucket: "acme-us-state", tucked: "acme" })
  })

  it("counts an agent's part as reviewed, and a person's set of one, equal or not, or Reset of the field, as not", () => {
    const set = (value: string) => ({ bucket: [{ key: "inputs.Project", value }] })
    const agent = enterParts(formOf(spec), set("x"), "agent").form
    expect(unreviewedOf(agent, NONE)).not.toContain("bucket")
    const person = enterParts(agent, set("y")).form
    expect(unreviewedOf(person, NONE)).toContain("bucket")
    const same = enterParts(agent, set("x")).form
    expect(unreviewedOf(same, NONE)).toContain("bucket")
    const reset = enter(agent, { bucket: spec.fields[2]!.default! }, "person", NONE).form
    expect(unreviewedOf(reset, NONE)).toContain("bucket")
  })

  it("is saved with the values, and put back while its template still has the part", () => {
    const { form } = enterParts(formOf(spec), { bucket: [{ key: "inputs.Region", value: "eu" }] })
    const saved = savedValuesOf(form)
    expect(saved).toEqual({
      values: { Project: "acme", Region: "us", bucket: spec.fields[2]!.default! },
      parts: { bucket: { "inputs.Region": "eu" } },
      unedited: ["Project", "Region"],
    })
    expect(given(restoreValues(formOf(spec), saved))).toMatchObject({ bucket: "acme-eu-state" })
    const other = toyFormSpec([
      field("Project", { default: "acme" }),
      field("bucket", { default: "{{ .Project }}-state" }),
    ])
    const moved = restoreValues(formOf(other), {
      values: { bucket: other.fields[1]!.default! },
      parts: { bucket: { "inputs.Region": "eu", "inputs.Project": "web" } },
    })
    expect(given(moved)).toMatchObject({ bucket: "web-state" })
    expect(savedValuesOf(moved).parts).toEqual({ bucket: { "inputs.Project": "web" } })
    expect(savedValuesOf(formOf(spec))).not.toHaveProperty("parts")
    const secret = toyFormSpec([
      field("Project", { default: "acme" }),
      field("token", { sensitive: true, default: "{{ .Project }}-t" }),
    ])
    const kept = restoreValues(formOf(secret), {
      values: { token: secret.fields[1]!.default! },
      parts: { token: { "inputs.Project": "web" } },
    })
    expect(given(kept)).toMatchObject({ token: "acme-t" })
    expect(savedValuesOf(kept)).not.toHaveProperty("parts")
  })

  it("gives the default for a field its showWhen hides, not the part entered in it, and the part again once shown", () => {
    const form = formOf(
      toyFormSpec([
        field("mode", { type: "enum", options: listed("a", "b"), default: "b" }),
        field("extra", { default: "{{ .mode }}-x", showWhen: { mode: ["b"] } }),
      ]),
    )
    const entered = enterParts(form, { extra: [{ key: "inputs.mode", value: "mine" }] }).form
    expect(given(entered)).toEqual({ mode: "b", extra: "mine-x" })
    const hidden = enter(entered, { mode: "a" }, "person", NONE).form
    expect(given(hidden)).toEqual({ mode: "a", extra: "a-x" })
    const shown = enter(hidden, { mode: "b" }, "person", NONE).form
    expect(given(shown)).toEqual({ mode: "b", extra: "mine-x" })
  })

  it("is a line of text for a list's item a typed value keeps as typed", () => {
    const form = enter(
      formOf(
        toyFormSpec([
          field("Env", { default: "prod" }),
          field("repos", { type: "list", default: ["x"] }),
        ]),
      ),
      { repos: ["{{ .Env | upper }}-a", "{{ .Env | lower }}-b"] },
      "person",
      NONE,
    ).form
    expect(given(form)).toEqual({ Env: "prod", repos: ["PROD-a", "{{ .Env | lower }}-b"] })
    expect(parts(form, "repos")).toEqual([
      {
        value: [
          part("={{ .Env | upper }}-a", "Based on Env", "{{ .Env | upper }}-a", ready("PROD-a")),
        ],
      },
      { value: [text("{{ .Env | lower }}-b")] },
    ])
  })
})

describe("a form's fields nobody edited", () => {
  const spec = (defaults: { readonly region: string; readonly tags: ReadonlyArray<string> }) =>
    toyFormSpec([
      field("region", { default: defaults.region }),
      field("count", { type: "int", default: 3 }),
      field("debug", { type: "bool" }),
      field("tags", { type: "list", default: [...defaults.tags] }),
      field("pair", {
        type: "list",
        items: { _tag: "Tuple", schema: { "0": "string", "1": "bool" } },
      }),
      field("note"),
      field("token", { sensitive: true, default: "old-token" }),
      field("fixed", { locked: true, default: "x" }),
    ])
  const OLD = spec({ region: "us-west-2", tags: ["web"] })
  const NEW = spec({ region: "us-east-1", tags: ["web", "cache"] })

  it("are named in what a session saves, each holding what its field started with", () => {
    const form = formOf(OLD)
    expect(savedValuesOf(form).unedited).toEqual([
      "region",
      "count",
      "debug",
      "tags",
      "pair",
      "note",
      "token",
    ])
    const edited = enter(
      form,
      { region: "eu", count: 4, debug: true, tags: [], pair: ["a", true], note: "n", token: "t" },
      "person",
      NONE,
    ).form
    expect(savedValuesOf(edited)).not.toHaveProperty("unedited")
  })

  it("count a field set back to what it started with as unedited, and one cleared as edited", () => {
    const form = formOf(OLD)
    const typed = enter(form, { region: "eu", count: 4, tags: ["db"] }, "person", NONE).form
    const back = enter(typed, { region: "us-west-2", count: 3 }, "person", NONE).form
    expect(savedValuesOf(back).unedited).toEqual([
      "region",
      "count",
      "debug",
      "pair",
      "note",
      "token",
    ])
    const cleared = enter(form, { region: "", note: "" }, "person", NONE).form
    expect(savedValuesOf(cleared).unedited).toEqual(["count", "debug", "tags", "pair", "token"])
  })

  it('keep a text field typed in and cleared as edited, holding "" even once the runbook gives it a default; a number field cleared holds nothing, as it started', () => {
    const empty = toyFormSpec([
      field("note"),
      field("amount", { type: "int" }),
      field("region", { default: "us-west-2" }),
      field("count", { type: "int", default: 3 }),
    ])
    const typed = enter(
      formOf(empty),
      { note: "n", amount: 7, region: "eu", count: 4 },
      "person",
      NONE,
    ).form
    const cleared = enter(
      typed,
      { note: "", amount: "", region: "", count: "" } as never,
      "person",
      NONE,
    ).form
    const saved = savedValuesOf(cleared)
    expect(saved.unedited).toEqual(["amount"])
    expect(saved.values).toMatchObject({ note: "", region: "", count: null })
    const now = toyFormSpec([
      field("note", { default: "n2" }),
      field("amount", { type: "int", default: 9 }),
      field("region", { default: "us-east-1" }),
      field("count", { type: "int", default: 5 }),
    ])
    const resumed = resumeValues(formOf(now), saved)
    expect(given(resumed)).toEqual({ note: "", amount: 9, region: "", count: "" })
  })

  it("give the last submit the values saved as submitted, and the ones the form holds where none are", () => {
    const start = formOf(spec({ region: "r", tags: [] }))
    const submitted = enter(start, { count: 5 }, "person", NONE).form
    const now = enter(submitted, { region: "later", count: 6 }, "person", NONE).form
    expect(resumeLast({ start, now }, savedValuesOf(now))).toBe(now)
    expect(resumeLast({ start, now }, undefined)).toBe(now)
    const last = resumeLast(
      { start, now },
      { ...savedValuesOf(now), submitted: savedValuesOf(submitted) },
    )
    expect(given(last)).toMatchObject({ region: "r", count: 5 })
  })

  it("start from the default the runbook gives now when the session is resumed, and keep each one that was edited", () => {
    const edited = enter(
      formOf(OLD),
      { count: 5, tags: ["db"], token: "mine" },
      "person",
      NONE,
    ).form
    const resumed = resumeValues(formOf(NEW), savedValuesOf(edited))
    expect(given(resumed)).toMatchObject({
      region: "us-east-1",
      count: 5,
      tags: ["db"],
      token: "mine",
    })
    expect(viewOf(resumed, "token")?.value).toEqual({ _tag: "Hidden" })
    const untouched = resumeValues(
      formOf(spec({ region: "r", tags: [] })),
      savedValuesOf(formOf(OLD)),
    )
    expect(given(untouched)).toMatchObject({ region: "r", tags: [], token: "old-token" })
    const newToken = toyFormSpec([field("token", { sensitive: true, default: "new-token" })])
    expect(
      given(
        resumeValues(
          formOf(newToken),
          savedValuesOf(
            formOf(toyFormSpec([field("token", { sensitive: true, default: "old-token" })])),
          ),
        ),
      ),
    ).toEqual({ token: "new-token" })
  })

  it("take a linked default as the runbook writes it now, and keep one whose value or part was edited", () => {
    const linked = (link: string) =>
      toyFormSpec([
        field("Project", { default: "acme" }),
        field("bucket", { default: `{{ .Project }}-${link}` }),
        field("replica", { default: `{{ .Project }}-${link}` }),
      ])
    const typed = enter(formOf(linked("state")), { replica: "mine" }, "person", NONE).form
    const entered = enter(typed, {}, "person", NONE, {
      bucket: [{ key: "inputs.Project", value: "web" }],
    }).form
    const saved = savedValuesOf(entered)
    expect(saved.unedited).toEqual(["Project"])
    const resumed = resumeValues(formOf(linked("lock")), saved)
    expect(given(resumed)).toMatchObject({ bucket: "web-state", replica: "mine" })
    const plain = resumeValues(formOf(linked("lock")), savedValuesOf(formOf(linked("state"))))
    expect(given(plain)).toMatchObject({ bucket: "acme-lock", replica: "acme-lock" })
  })

  it("leave a locked field the runbook's, a field the runbook no longer has dropped, and one it adds at its default", () => {
    const resumed = resumeValues(
      formOf(toyFormSpec([field("region", { default: "r" }), field("added", { default: "a" })])),
      savedValuesOf(formOf(OLD)),
    )
    expect(given(resumed)).toEqual({ region: "r", added: "a" })
    expect(savedValuesOf(formOf(OLD)).values).not.toHaveProperty("fixed")
  })

  it("keep what a form holds when it is restored in place, as a reload does", () => {
    const restored = restoreValues(formOf(NEW), savedValuesOf(formOf(OLD)))
    expect(given(restored)).toMatchObject({ region: "us-west-2", tags: ["web"] })
  })

  it("name no field a session saved before the names were kept, so every value comes back as saved", () => {
    const { unedited: _names, ...before } = savedValuesOf(formOf(OLD))
    expect(given(resumeValues(formOf(NEW), before))).toMatchObject({
      region: "us-west-2",
      tags: ["web"],
    })
  })
})

describe("options from an output", () => {
  const regions = { _tag: "FromOutput", block: "list_regions", output: "regions" } as const
  const ran = (value: string) => sourcesOf({}, { list_regions: { regions: value } })

  it("wait for their block, then are its output's list, labels and all", () => {
    const form = formOf(toyFormSpec([field("region", { type: "enum", options: regions })]))
    const waiting = viewOf(form, "region")
    expect(waiting?.type === "enum" && waiting.options).toBeUndefined()
    expect(waiting?.unresolved).toEqual([
      "Waits for list_regions to run: the options are its output regions.",
    ])
    expect(isReadable(form, NONE)).toBe(false)
    const read = ran('["us-east-1", {"value": "eu-west-1", "label": "Ireland"}]')
    const view = viewOf(form, "region", read)
    expect(view).toMatchObject({
      type: "enum",
      options: ["us-east-1", "eu-west-1"],
      optionLabels: { "us-east-1": "us-east-1", "eu-west-1": "Ireland" },
      unresolved: [],
    })
    expect(isReadable(form, read)).toBe(true)
  })

  it("name the block they wait for in the field's view, for an enum and a list's choices, until it has run", () => {
    const form = formOf(
      toyFormSpec([
        field("region", { type: "enum", options: regions }),
        field("allowed", { type: "list", items: { _tag: "Choices", options: regions } }),
        field("size", { type: "enum", options: listed("s", "m") }),
        field("copy", { default: "{{ .outputs.mint.key }}" }),
      ]),
    )
    const waits = (sources: FormSources) =>
      Object.fromEntries(fieldViews(form, sources).map((view) => [view.name, view.optionsWaitFor]))
    const listRegions = Schema.decodeSync(BlockId)("list_regions")
    expect(waits(NONE)).toEqual({
      region: [listRegions],
      allowed: [listRegions],
      size: undefined,
      copy: undefined,
    })
    expect(waits(ran('["us-east-1"]'))).toEqual({
      region: undefined,
      allowed: undefined,
      size: undefined,
      copy: undefined,
    })
  })

  it("name no block while the output is the field's error, not a wait", () => {
    const form = formOf(toyFormSpec([field("region", { type: "enum", options: regions })]))
    expect(viewOf(form, "region", ran('{"a": 1}'))).not.toHaveProperty("optionsWaitFor")
    expect(viewOf(form, "region", sourcesOf({}, { list_regions: {} }))).not.toHaveProperty(
      "optionsWaitFor",
    )
  })

  it("hold an enum's value, and each of a list's items, among them, though there are none", () => {
    const form = enter(
      formOf(
        toyFormSpec([
          field("region", { type: "enum", options: regions }),
          field("allowed", { type: "list", items: { _tag: "Choices", options: regions } }),
        ]),
      ),
      { region: "mars", allowed: ["us-east-1", "mars"] },
      "person",
      NONE,
    ).form
    expect(fieldErrors(form, NONE)).toEqual([])
    const expected = "Expected one of: us-east-1, eu-west-1."
    expect(fieldErrors(form, ran('["us-east-1", "eu-west-1"]'))).toEqual([
      ["region", expected],
      ["allowed", expected],
    ])
    const none = "Expected one of the options, and there are none."
    expect(fieldErrors(form, ran("[]"))).toEqual([
      ["region", none],
      ["allowed", none],
    ])
    const inside = enter(form, { region: "us-east-1", allowed: [] }, "person", NONE).form
    expect(fieldErrors(inside, ran('["us-east-1"]'))).toEqual([])
  })

  it("are the field's error when the output is not a list of options, not given, or sensitive", () => {
    const form = formOf(toyFormSpec([field("region", { type: "enum", options: regions })]))
    const errorWith = (sources: FormSources) => fieldErrors(form, sources).map(([, error]) => error)
    expect(errorWith(ran('{"a": 1}'))).toEqual([
      'The options come from output "regions" of block "list_regions", which must be a JSON array of strings or { "value", "label" } objects, but it is an object without a string value.',
    ])
    expect(errorWith(sourcesOf({}, { list_regions: {} }))).toEqual([
      'The options come from output "regions" of block "list_regions", which the block did not give when it ran.',
    ])
    expect(
      errorWith(sourcesOf({}, { list_regions: { regions: '["a"]' } }, ["list_regions.regions"])),
    ).toEqual([
      'The options come from output "regions" of block "list_regions", which is sensitive: a form shows its options, so they can\'t be a secret.',
    ])
  })

  it("are the field's error, unread, when the output holds more than a form's values may", () => {
    const form = formOf(toyFormSpec([field("region", { type: "enum", options: regions })]))
    const most = LIMITS.maxValuesChars
    const one = (chars: number) => `["${"r".repeat(chars - 4)}"]`
    expect(fieldErrors(form, ran(one(most)))).toEqual([])
    expect(viewOf(form, "region", ran(one(most)))).toMatchObject({
      options: ["r".repeat(most - 4)],
    })
    expect(fieldErrors(form, ran(one(most + 1)))).toEqual([
      [
        "region",
        `The options come from output "regions" of block "list_regions", which holds more than ${most} characters, more than a form's values may hold.`,
      ],
    ])
  })
})

describe("what a run started now reads of a field (`inputReader`)", () => {
  it("is its value, held sensitive as the field is, or a value its linked default read", () => {
    const form = formOf(
      toyFormSpec([
        field("region", { default: "eu" }),
        field("token", { sensitive: true, default: "t" }),
        field("copy", { default: "{{ .inputs.Key }}" }),
        field("tags", { type: "map", default: { env: "prod" } }),
        field("pin", { sensitive: true, default: "" }),
        field("note", { default: "" }),
      ]),
    )
    const read = inputReader(form, sourcesOf({ Key: "k1" }, {}, ["Key"]))
    expect(read(["region"])).toEqual({ _tag: "Value", value: "eu", sensitive: false })
    expect(read(["token"])).toEqual({ _tag: "Value", value: "t", sensitive: true })
    expect(read(["copy"])).toEqual({ _tag: "Value", value: "k1", sensitive: true })
    expect(read(["tags", "env"])).toEqual({ _tag: "Value", value: "prod", sensitive: false })
    expect(read(["tags"])).toEqual({ _tag: "Value", value: { env: "prod" }, sensitive: false })
    expect(read(["pin"])).toEqual({ _tag: "Value", value: "", sensitive: true })
    expect(read(["note"])).toEqual({ _tag: "Value", value: "", sensitive: false })
    expect(read(["nothing"])).toBeUndefined()
  })

  it("waits while the field has an error, its linked default waits, or it gives nothing a block may read", () => {
    const form = formOf(
      toyFormSpec([
        field("region", { default: "EU", validations: [{ kind: "regex", pattern: "^[a-z]+$" }] }),
        field("alias", { default: "{{ .outputs.mint.k }}" }),
        field("note"),
        field("key", { sensitive: true, required: true }),
        field("tags", { type: "map", default: { env: "prod" } }),
        field("pin", { sensitive: true }),
      ]),
    )
    const read = inputReader(form, NONE)
    expect(read(["region"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["alias"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["note"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["key"])).toEqual({ _tag: "Waiting", sensitive: true })
    expect(read(["tags", "team"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(["region", "alias", "note", "pin", "tags.team"].map(inputsIn(form, NONE))).toEqual([
      "ready",
      "ready",
      "empty",
      "empty",
      "empty",
    ])
  })

  it("reads an empty field as empty, not as waiting, when the value decides a branch, and waits for a required or unready one as it does for a text", () => {
    const form = formOf(
      toyFormSpec([
        field("region", { default: "EU", validations: [{ kind: "regex", pattern: "^[a-z]+$" }] }),
        field("alias", { default: "{{ .outputs.mint.k }}" }),
        field("note"),
        field("key", { sensitive: true, required: true }),
        field("pin", { sensitive: true }),
        field("tags", { type: "map", default: { env: "prod" } }),
      ]),
    )
    const read = inputReader(form, NONE)
    expect(read(["note"], true)).toEqual({ _tag: "Value", value: "", sensitive: false })
    expect(read(["pin"], true)).toEqual({ _tag: "Value", value: "", sensitive: true })
    expect(read(["key"], true)).toEqual({ _tag: "Waiting", sensitive: true })
    expect(read(["tags", "team"], true)).toEqual({ _tag: "Value", value: "", sensitive: false })
    expect(read(["note"], false)).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["region"], true)).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["alias"], true)).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["tags", "env"], true)).toEqual({ _tag: "Value", value: "prod", sensitive: false })
    expect(read(["nothing"], true)).toBeUndefined()
  })

  it("reads a key a field has no value at as empty when the value decides, and as waiting or missing when it doesn't, and a field no form has as nothing", () => {
    const form = formOf(
      toyFormSpec([
        field("tier", { default: "small" }),
        field("tags", { type: "map", default: { env: "dev" } }),
        field("hidden", { type: "map", default: { env: "dev" }, showWhen: { tier: ["large"] } }),
        field("name", { default: "n" }),
      ]),
    )
    const read = inputReader(form, NONE)
    expect(read(["tags", "team"], true)).toEqual({ _tag: "Value", value: "", sensitive: false })
    expect(read(["hidden", "team"], true)).toEqual({ _tag: "Value", value: "", sensitive: false })
    expect(read(["name", "deeper"], true)).toEqual({ _tag: "Value", value: "", sensitive: false })
    expect(read(["tags", "team"], false)).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["hidden", "team"], false)).toEqual({ _tag: "Missing", sensitive: false })
    expect(read(["name", "deeper"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["tags", "env"], true)).toEqual({ _tag: "Value", value: "dev", sensitive: false })
    expect(read(["nothing", "key"], true)).toBeUndefined()
    expect(read(["nothing", "key"], false)).toBeUndefined()
  })

  it("reads a field its showWhen hides as its default, and misses a key that holds none", () => {
    const form = formOf(
      toyFormSpec([
        field("tier", { default: "small" }),
        field("tags", { type: "map", default: { env: "dev" }, showWhen: { tier: ["large"] } }),
        field("size", { default: "{{ .outputs.mint.k }}", showWhen: { tier: ["large"] } }),
      ]),
    )
    const read = inputReader(form, NONE)
    expect(read(["tags", "env"])).toEqual({ _tag: "Value", value: "dev", sensitive: false })
    expect(read(["tags", "team"])).toEqual({ _tag: "Missing", sensitive: false })
    expect(read(["size"])).toEqual({ _tag: "Waiting", sensitive: false })
  })
})

describe("a long name in a message about a linked value", () => {
  const long = (letter: string) => letter.repeat(200)
  const cut = (letter: string) => `${letter.repeat(60)}…`
  const [a, b, block, key] = [long("a"), long("b"), long("k"), long("o")]

  const errorsOf = (fields: ReadonlyArray<ToyField>, sources: FormSources = NONE) =>
    Object.fromEntries(fieldErrors(formOf(toyFormSpec(fields)), sources))

  it("is cut in a typed value that reads itself", () => {
    const form = formOf(toyFormSpec([field(a), field(b)]))
    const typed = { [a]: `{{ .${b} }}`, [b]: `{{ .${a} }}` }
    const [[, error] = []] = fieldErrors(enter(form, typed, "person", NONE).form, NONE)
    expect(error).toBe(
      `The value reads "${cut("b")}", which reads "${cut("a")}": a value can't read itself, or a field whose template reads it.`,
    )
  })

  it("is cut in a default of too many parts", () => {
    const many = Array.from({ length: LIMITS.maxValues + 1 }, (_, n) => `{{ .Region }}-${n}`)
    expect(problemsOf(toyFormSpec([field(a, { type: "list", default: many })]))).toEqual([
      `The default of the field "${cut("a")}" holds ${LIMITS.maxValues + 1} parts in {{ }}, more than the ${LIMITS.maxValues} a value may hold.`,
    ])
  })

  it("is cut in a default that never renders as written", () => {
    const spec = toyFormSpec([field(a, { type: "list", default: ["{{ .Env }}-{{ .Env"] })])
    expect(problemsOf(spec)).toEqual([
      `The default of the field "${cut("a")}" holds a \`{{\` with no \`}}\` after it at character 12.`,
    ])
  })

  it("is cut in a default that reads itself, through a default and a showWhen", () => {
    const spec = toyFormSpec([
      field(a, { default: `{{ .${b} }}` }),
      field(b, { default: "small", showWhen: { [a]: ["small"] } }),
    ])
    expect(problemsOf(spec)).toEqual([
      `The default of the field "${cut("a")}" reads "${cut("b")}", whose showWhen reads "${cut("a")}": a default can't read a field whose showWhen depends on it.`,
    ])
    const loop = toyFormSpec([field(a, { default: `{{ .${a} }}` })])
    expect(problemsOf(loop)).toEqual([
      `The default of the field "${cut("a")}" reads "${cut("a")}": a default can't read itself, or a field whose default reads it.`,
    ])
    const two = toyFormSpec([
      field(a, { default: `{{ .${b} }}` }),
      field(b, { default: `{{ .${a} }}` }),
    ])
    expect(problemsOf(two)[0]).toBe(
      `The default of the field "${cut("a")}" reads "${cut("b")}", which reads "${cut("a")}": a default can't read itself, or a field whose default reads it.`,
    )
  })

  it("is cut where a default reads a field with an error, filled or computed", () => {
    const errors = errorsOf([
      field(a, { default: "{{ .Nope }}" }),
      field("filled", { default: `{{ .${a} }}` }),
      field("computed", { default: `{{ .${a} | upper }}` }),
    ])
    const hasError = `The default reads "${cut("a")}", which has an error.`
    expect([errors["filled"], errors["computed"]]).toEqual([hasError, hasError])
  })

  it("is cut where a default reads a name no field has", () => {
    expect(errorsOf([field("x", { default: `{{ .${a} }}` })])).toEqual({
      x: `The default reads .${cut("a")}, but no field of this form, or of the forms it reads, is named "${cut("a")}".`,
    })
  })

  it("is cut where a default reads a key a field doesn't hold", () => {
    const errors = errorsOf([
      field(a, { type: "map", default: { k: "v" } }),
      field("x", { default: `{{ .${a}.other }}` }),
    ])
    expect(errors["x"]).toBe(
      `The default reads .${cut("a")}.other, which "${cut("a")}" doesn't hold.`,
    )
  })

  it("cuts each long name of a path by itself, and writes a path of short names whole", () => {
    const [f, g, h, i, j] = ["f", "g", "h", "i", "j"].map((letter) => letter.repeat(20))
    const reads = (path: string) =>
      errorsOf([
        field(f!, { type: "map", default: { k: "v" } }),
        field("x", { default: `{{ .${path} }}` }),
      ])["x"]
    const short = `${f}.${g}.${h}.${i}.${j}`
    expect(reads(short)).toBe(`The default reads .${short}, which "${f}" doesn't hold.`)
    expect(reads(`${f}.${g}.${"h".repeat(100)}.${i}.${j}`)).toBe(
      `The default reads .${f}.${g}.${cut("h")}.${i}.${j}, which "${f}" doesn't hold.`,
    )
  })

  it("is cut where a default reads an output its block did not give", () => {
    const fields = [field("x", { default: `{{ .outputs.${block}.${key} }}` })]
    expect(errorsOf(fields, sourcesOf({}, { [block]: {} }))).toEqual({
      x: `The default reads .outputs.${cut("k")}.${cut("o")}, which ${cut("k")} did not give.`,
    })
  })

  it("is cut where a computed default reads an output its block did not give", () => {
    const fields = [field("x", { default: `{{ .outputs.${block}.${key} | upper }}` })]
    expect(errorsOf(fields, sourcesOf({}, { [block]: {} }))).toEqual({
      x: `The default reads .outputs.${cut("k")}.${cut("o")}, which ${cut("k")} did not give.`,
    })
  })

  it("is cut where a default, a typed value or options wait for a block to run", () => {
    const template = `{{ .outputs.${block}.${key} }}`
    const options = { _tag: "FromOutput" as const, block, output: key }
    const form = formOf(
      toyFormSpec([
        field("filled", { default: template }),
        field("typed"),
        field("picked", { type: "enum", options }),
      ]),
    )
    const typed = enter(form, { typed: template }, "person", NONE).form
    const waits = (why: string) => [`Waits for ${cut("k")} to run: ${why} ${cut("o")}.`]
    expect(
      Object.fromEntries(fieldViews(typed, NONE).map((view) => [view.name, view.unresolved])),
    ).toEqual({
      filled: waits("the default reads its output"),
      typed: waits("the value reads its output"),
      picked: waits("the options are its output"),
    })
  })

  it("is cut where options come from an output its block did not give", () => {
    const options = { _tag: "FromOutput" as const, block, output: key }
    expect(
      errorsOf([field("x", { type: "enum", options })], sourcesOf({}, { [block]: {} })),
    ).toEqual({
      x: `The options come from output "${cut("o")}" of block "${cut("k")}", which the block did not give when it ran.`,
    })
  })
})

describe("`x-show-when` conditions that nobody can say yet", () => {
  it("are each worked out once, however many paths lead to them", () => {
    const chain = Array.from({ length: 24 }, (_, at) =>
      field(`F${at}`, {
        default: "a",
        showWhen:
          at < 2
            ? { [at === 0 ? "Pre" : "F0"]: ["a"] }
            : { [`F${at - 1}`]: ["a"], [`F${at - 2}`]: ["a"] },
      }),
    )
    const form = formOf(
      toyFormSpec([
        field("Off", { default: "off" }),
        field("Pre", {
          default: "{{ .outputs.aws.region }}",
          suggest: { provider: "cloud", list: "region", value: "id", prefill: "current" },
          showWhen: { Off: ["on"] },
        }),
        ...chain,
      ]),
    )
    let asked = 0
    const sources: FormSources = {
      ...NONE,
      inherits: true,
      field: () => {
        asked++
      },
    }
    expect(linkedFieldsOf(form, sources).get("F23")).toMatchObject({
      _tag: "Waiting",
      outputs: new Map([["aws", "region"]]),
    })
    expect(asked).toBeLessThan(20 * chain.length)
  })

  it("end where they read each other", () => {
    const late = (name: string, other: string) =>
      field(name, { default: "{{ upper .outputs.make.region }}", showWhen: { [other]: ["a"] } })
    const form = formOf(toyFormSpec([late("A", "B"), late("B", "A")]))
    const sources: FormSources = {
      ...NONE,
      output: () => hold(false, "a"),
      render: () => undefined,
    }
    expect(renderingFieldsOf(form, sources)).toEqual(["A", "B"])
  })
})
