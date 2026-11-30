import { describe, expect, it } from "bun:test"
import { Redacted, Result } from "effect"
import type { FormSpec } from "@runbooks/blocks-core/form"
import { MAX_NESTING } from "../document/mdx.ts"
import { ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import {
  enter,
  fieldErrors,
  fieldViews,
  type Form,
  heldValuesOf,
  makeForm,
  sectionsOf,
  unreviewedOf,
  valuesOf,
} from "./form.ts"
import { hold } from "./held.ts"
import { linkedValue } from "./linked.ts"
import { LIMITS } from "./protocol.ts"

/** The form `spec` makes, which a test expects to have no problems. */
const formOf = (spec: FormSpec) => Result.getOrThrow(makeForm(spec))

/** The problems `makeForm` finds in `spec`, or none. */
const problemsOf = (spec: FormSpec) =>
  Result.match(makeForm(spec), { onSuccess: () => [], onFailure: (problems) => problems })

const field = (name: string, rest: Partial<typeof ToyField.Type> = {}) => ({
  name,
  type: "string" as const,
  ...rest,
})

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
    expect(fieldViews(form).map((view) => [view.name, view.section])).toEqual([
      ["name", undefined],
      ["owner", undefined],
      ["region", "Where"],
      ["zone", "Where"],
      ["memory", "Advanced"],
      ["timeout", "Advanced"],
      ["tags", "Labels"],
    ])
    // A section listed twice counts where it is first; one no field is in is left out;
    // one a field names that is not listed follows, unfolded.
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
    expect(fieldViews(form).map((view) => [view.name, view.multiline])).toEqual([
      ["PRDescription", true],
      ["PRTitle", undefined],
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
    expect(fieldErrors(form)).toEqual([
      ["MRTitle", "MR Title is required"],
      ["aws_account_name", "AWS Account Name is required"],
    ])
    expect(fieldViews(form).map((view) => view.error)).toEqual([
      "MR Title is required",
      "AWS Account Name is required",
    ])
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
    expect(fieldErrors(form)).toEqual([["token", "Token is required"]])
    expect(fieldViews(form).map((view) => [view.name, view.readOnly, view.reviewed])).toEqual([
      ["token", "locked", true],
      ["name", undefined, false],
    ])
    expect(unreviewedOf(form)).toEqual(["name"])
    expect(enter(form, { token: "t", account: "9" }, "agent").rejected).toEqual({
      token: '"token" is read-only.',
      account: 'The form has no field "account".',
    })
  })
})

describe("a field the block's view sets", () => {
  const form = () =>
    formOf(toyFormSpec([field("region", { required: true, setBy: "view" }), field("note")]))

  it("takes a person's value, the window's on its view's behalf, which needs no review", () => {
    const entered = enter(form(), { region: "eu-west-1", note: "n" }, "person")
    expect(entered.rejected).toEqual({})
    expect(valuesOf(entered.form).get("region")?.pipe(Redacted.value)).toBe("eu-west-1")
    expect(
      fieldViews(entered.form).map((view) => [view.name, view.readOnly, view.reviewed]),
    ).toEqual([
      ["region", "view", true],
      ["note", undefined, false],
    ])
    expect(unreviewedOf(entered.form)).toEqual(["note"])
  })

  it("rejects an agent's value, naming who sets it, and keeps what the field held", () => {
    const set = enter(form(), { region: "eu-west-1" }, "person").form
    const entered = enter(set, { region: "us-east-1", note: "n" }, "agent")
    expect(entered.rejected).toEqual({
      region: '"region" is set by the block\'s view in the window, not by an agent.',
    })
    expect(valuesOf(entered.form).get("region")?.pipe(Redacted.value)).toBe("eu-west-1")
    expect(valuesOf(entered.form).get("note")?.pipe(Redacted.value)).toBe("n")
  })

  it("is read-only as locked, not as set by the view, when the runbook locks it too", () => {
    const locked = formOf(toyFormSpec([field("region", { setBy: "view", locked: true })]))
    expect(fieldViews(locked).map((view) => view.readOnly)).toEqual(["locked"])
    for (const origin of ["person", "agent"] as const)
      expect(enter(locked, { region: "x" }, origin).rejected).toEqual({
        region: '"region" is read-only.',
      })
  })
})

describe("the values a reader gets", () => {
  it("are what an empty field gives for a field with an error, never the value that failed", () => {
    const form = enter(
      formOf(
        toyFormSpec([
          field("count", { type: "int" }),
          field("region", { validations: [{ kind: "regex", args: ["^[a-z]+-[0-9]$"] }] }),
          field("token", { sensitive: true, validations: [{ kind: "length", args: [8, 64] }] }),
          field("port", { type: "int", default: 8080 }),
          field("name", { default: "web" }),
        ]),
      ),
      { count: "three", region: "Ireland", token: "short", port: "eighty" },
      "person",
    ).form
    expect(fieldErrors(form).map(([name]) => name)).toEqual(["count", "region", "token", "port"])
    const values = Object.fromEntries(
      Array.from(valuesOf(form), ([name, value]) => [name, Redacted.value(value)]),
    )
    // Not even a default: the field holds no valid value until someone changes it.
    expect(values).toEqual({ count: "", region: "", token: "", port: "", name: "web" })
  })
})

describe("a form's problems", () => {
  it("are a linked default the fill can't fill in, naming each field and where it goes wrong, and options from an output, which are not built yet", () => {
    const regions = { block: "regions", output: "names" }
    const spec = toyFormSpec([
      field("bucket", { default: "{{ .Project | upper }}-state" }),
      field("tags", { type: "list", default: ["fixed", "{{ .Env }}-{{ .Env"] }),
      // No `}}` at all: a plain default, as today's app reads one.
      field("note", { default: "{{ .Env" }),
      field("labels", { type: "map", default: { "{{ if .Team }}": "owner" } }),
      field("plain", { default: "no {braces} here" }),
    ])
    expect(problemsOf(spec)).toEqual([
      'The default of the field "bucket" holds a `{{ }}` Runbooks can\'t fill in: a default may name a value, `{{ .Name }}`, `{{ .inputs.Name }}` or `{{ .outputs.<block>.<key> }}`, and use `if`, `else if`, `else` and `end`, with `eq` and `ne`; no other function or pipe at character 1.',
      'The default of the field "tags" holds a `{{` with no `}}` after it at character 12.',
      'The default of the field "labels" holds an `if`, `else` or `end` that doesn\'t pair.',
    ])
    expect(
      problemsOf(toyFormSpec([field("region", { type: "enum", optionsFrom: regions })])),
    ).toEqual([
      'The options of the field "region" come from the output "names" of "regions", which is not built yet: list them in its options.',
    ])
  })

  it("are a linked default that reads an output, or a name no field of the form has, which are not built yet", () => {
    const spec = toyFormSpec([
      field("alias", { default: "acme-{{ .outputs.create_account.account_id }}" }),
      field("service", { default: "{{ .AppName }}-service" }),
      field("owner", { default: "{{ .inputs.Team }}" }),
      field("Team", { default: "platform" }),
      field("tags", { type: "map", default: { "{{ .Team }}": "{{ .inputs.Env }}" } }),
    ])
    const notBuilt = (name: string) =>
      `The default of the field "${name}" reads other values with {{ }}, which is not built yet for an output or a field of another form: give it a plain value, or read only this form's fields.`
    expect(problemsOf(spec)).toEqual([notBuilt("alias"), notBuilt("service"), notBuilt("tags")])
  })

  it("are a linked default that reads itself, by name or through the fields it reads", () => {
    const spec = toyFormSpec([
      field("a", { default: "{{ .b }}" }),
      field("b", { default: '{{ if eq .c "x" }}{{ .a }}{{ end }}' }),
      field("c", { default: "x" }),
      field("d", { default: "{{ .d }}" }),
    ])
    expect(problemsOf(spec)).toEqual([
      'The default of the field "a" reads "b", which reads "a": a default can\'t read itself, or a field whose default reads it.',
      'The default of the field "b" reads "a", which reads "b": a default can\'t read itself, or a field whose default reads it.',
      'The default of the field "d" reads "d": a default can\'t read itself, or a field whose default reads it.',
    ])
  })

  it("quote none of a default, which may be a secret", () => {
    const spec = toyFormSpec([
      field("token", { sensitive: true, default: "fake-secret-{{ .Seed | b64enc }}" }),
    ])
    const [problem] = problemsOf(spec)
    expect(problem).toContain('"token"')
    expect(problem).not.toContain("fake-secret")
  })

  it("are a multiline field that is not a string", () => {
    const spec = toyFormSpec([
      field("notes", { multiline: true }),
      field("count", { type: "int", multiline: true }),
    ])
    expect(problemsOf(spec)).toEqual([
      'The field "count" is multiline, which only a string field can be.',
    ])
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

/** What a block that reads `form` gets, unwrapped, by field name. */
const given = (form: Form) =>
  Object.fromEntries(Array.from(valuesOf(form), ([name, value]) => [name, Redacted.value(value)]))

/** The view of the field `name`. */
const viewOf = (form: Form, name: string) => fieldViews(form).find((view) => view.name === name)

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

  it("fills again when a field it reads changes, until someone types over it, and its default as written links it again", () => {
    const web = enter(project(), { Project: "web" }, "person").form
    expect(given(web)).toMatchObject({ bucket: "web-state", replica: "web-state" })
    const typed = enter(web, { bucket: "mine" }, "person").form
    expect(given(typed)).toMatchObject({ bucket: "mine", replica: "mine" })
    expect(viewOf(typed, "bucket")?.resolvedValue).toBeUndefined()
    const api = enter(typed, { Project: "api" }, "person").form
    expect(given(api)).toMatchObject({ bucket: "mine", replica: "mine" })
    const relinked = enter(api, { bucket: "{{ .Project }}-state" }, "agent").form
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
    const dev = enter(formOf(spec), { Environment: "dev" }, "person").form
    expect(given(dev)).toMatchObject({ size: "small", repos: ["dev-catalog", "shared"] })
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
    expect(fieldErrors(formOf(spec))).toEqual([["count", "Expected a whole number."]])
  })

  it("is the field's error when it reads a key its field doesn't hold, or a field whose default fails", () => {
    const form = formOf(
      toyFormSpec([
        field("m", { type: "map", default: { k: "v" } }),
        field("d", { default: "{{ .m.other }}" }),
        field("c", { default: "{{ .d }}" }),
        field("k", { default: "{{ .m.k }}" }),
      ]),
    )
    expect(fieldErrors(form)).toEqual([
      ["d", 'The default reads .m.other, which "m" doesn\'t hold.'],
      ["c", 'The default reads "d", whose default can\'t be filled in.'],
    ])
    expect(given(form)).toEqual({ m: { k: "v" }, d: "", c: "", k: "v" })
  })

  it("is sensitive when a value it reads is, and is shown hidden", () => {
    const form = formOf(
      toyFormSpec([
        field("token", { sensitive: true, default: "fake-secret" }),
        field("url", { default: "https://ci:{{ .token }}@example.com" }),
        field("name", { default: "main" }),
        field("plain", { default: "{{ .name }}" }),
      ]),
    )
    const held = heldValuesOf(form)
    expect(held.get("url")?.sensitive).toBe(true)
    expect(held.get("plain")?.sensitive).toBe(false)
    expect(viewOf(form, "url")?.resolvedValue).toEqual({ _tag: "Hidden" })
    expect(viewOf(form, "plain")?.resolvedValue).toEqual({ _tag: "Shown", value: "main" })
    expect(JSON.stringify(fieldViews(form))).not.toContain("fake-")
    expect(given(form)).toMatchObject({ url: "https://ci:fake-secret@example.com" })
  })

  it("is the field's error when it would come to more than a form's values may hold, its items, keys and values together", () => {
    const most = LIMITS.maxValuesChars
    const tooLong = `The default would come to more than ${most} characters, the most a form's values may hold.`
    // Each field doubles the one before: 1,024 characters at a0, the most at a10.
    const doubling = formOf(
      toyFormSpec([
        field("a0", { default: "x".repeat(1024) }),
        ...Array.from({ length: 29 }, (_, k) =>
          field(`a${k + 1}`, { default: `{{ .a${k} }}{{ .a${k} }}` }),
        ),
      ]),
    )
    expect(given(doubling)["a10"]).toHaveLength(most)
    expect(fieldErrors(doubling)).toEqual([
      ["a11", tooLong],
      ...Array.from({ length: 18 }, (_, k): readonly [string, string] => [
        `a${k + 12}`,
        `The default reads "a${k + 11}", whose default can't be filled in.`,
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
    expect(fieldErrors(halves(""))).toEqual([])
    expect(fieldErrors(halves("z"))).toEqual([
      ["items", tooLong],
      ["pairs", tooLong],
    ])
  })

  it("reads each value once, however often it names it, and stops at the most it may hold", () => {
    const [many] = formOf(toyFormSpec([field("many")]))
    let reads = 0
    const big = hold(false, ["z".repeat(100_000)])
    const linked = linkedValue(many!.field, "{{ .big }}".repeat(20_000), {
      field: () => {
        reads++
        return { _tag: "Ready", value: big }
      },
    })
    expect(linked).toEqual({
      _tag: "Failed",
      error: `The default would come to more than ${LIMITS.maxValuesChars} characters, the most a form's values may hold.`,
    })
    expect(reads).toBe(1)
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
    const dev = enter(form, { env: "dev" }, "person").form
    expect(viewOf(dev, "replicas")).toBeUndefined()
  })

  it("gives what it comes to for a field its showWhen hides, whatever was typed in it", () => {
    const form = formOf(
      toyFormSpec([
        field("mode", { type: "enum", options: ["a", "b"], default: "a" }),
        field("extra", { default: "{{ .mode }}-x", showWhen: { mode: ["b"] } }),
      ]),
    )
    expect(viewOf(form, "extra")).toBeUndefined()
    expect(given(form)).toEqual({ mode: "a", extra: "a-x" })
    const typed = enter(form, { mode: "b", extra: "mine" }, "person").form
    expect(given(typed)).toEqual({ mode: "b", extra: "mine" })
    const hidden = enter(typed, { mode: "a" }, "person").form
    expect(given(hidden)).toEqual({ mode: "a", extra: "a-x" })
  })
})
