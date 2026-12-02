import { describe, expect, it } from "bun:test"
import { Redacted, Result } from "effect"
import type { FieldValue, FormSpec } from "@runbooks/blocks-core/form"
import { MAX_NESTING } from "../document/mdx.ts"
import { ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import {
  enter,
  fieldErrors,
  fieldViews,
  type Form,
  type FormSources,
  heldValuesOf,
  inputIn,
  inputReader,
  isReadable,
  makeForm,
  sectionsOf,
  unreviewedOf,
  valuesOf,
} from "./form.ts"
import { hold } from "./held.ts"
import { linkedValue } from "./linked.ts"
import { LIMITS } from "./protocol.ts"

/**
 * The boilerplate renderer as these tests have it: `{{ .<name> | upper }}`
 * and `{{ .inputs.<name> | upper }}` of a string, as boilerplate's renders
 * them; it fails anything else, as Go's does a function it doesn't have.
 * The app's engine tests render with the real one.
 */
const toyRender: FormSources["render"] = (template, variables) => {
  const pipe = /^\{\{-? *\.(?:inputs\.)?(\w+) *\| *upper *-?\}\}$/.exec(template)
  const value = pipe === null ? undefined : variables[pipe[1]!]
  return typeof value === "string"
    ? { _tag: "Rendered", text: value.toUpperCase() }
    : { _tag: "Failed", error: `template: value:1: can't render ${template.length} characters` }
}

/** What a form reads beyond its own fields, for one that reads nothing else. */
const NONE: FormSources = { field: () => undefined, output: () => "notRun", render: toyRender }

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
    expect(fieldViews(form, NONE).map((view) => [view.name, view.section])).toEqual([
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
    expect(fieldViews(form, NONE).map((view) => [view.name, view.multiline])).toEqual([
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
    expect(valuesOf(entered.form, NONE).get("region")?.pipe(Redacted.value)).toBe("eu-west-1")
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
    expect(valuesOf(entered.form, NONE).get("region")?.pipe(Redacted.value)).toBe("eu-west-1")
    expect(valuesOf(entered.form, NONE).get("note")?.pipe(Redacted.value)).toBe("n")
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
    expect(valuesOf(entered.form, NONE).get("checkout")?.pipe(Redacted.value)).toBe(
      "/home/me/infra",
    )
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
    expect(valuesOf(entered.form, NONE).get("checkout")?.pipe(Redacted.value)).toBe(
      "/home/me/infra",
    )
    expect(valuesOf(entered.form, NONE).get("note")?.pipe(Redacted.value)).toBe("n")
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
          field("region", { validations: [{ kind: "regex", args: ["^[a-z]+-[0-9]$"] }] }),
          field("token", { sensitive: true, validations: [{ kind: "length", args: [8, 64] }] }),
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
    const values = Object.fromEntries(
      Array.from(valuesOf(form, NONE), ([name, value]) => [name, Redacted.value(value)]),
    )
    // Not even a default: the field holds no valid value until someone changes it.
    expect(values).toEqual({ count: "", region: "", token: "", port: "", name: "web" })
  })
})

describe("a form's problems", () => {
  it("are a linked default that never renders as written, naming each field and where it goes wrong", () => {
    const spec = toyFormSpec([
      // A function or a pipe renders, as one typed does.
      field("bucket", { default: "{{ .Project | upper }}-state" }),
      field("hosts", { default: "{{ range .Envs }}{{ . }},{{ else }}none{{ end }}" }),
      field("owner", { default: '{{ with .Team }}{{ . }}{{ end }}{{/* end */}}{{ "end" }}' }),
      field("tags", { type: "list", default: ["fixed", "{{ .Env }}-{{ .Env"] }),
      // No `}}` at all: a plain default, as today's app reads one.
      field("note", { default: "{{ .Env" }),
      field("labels", { type: "map", default: { "{{ if .Team }}": "owner" } }),
      field("zones", { default: "{{ range .Zones }}{{ . }}" }),
      field("extra", { default: "{{ .Team }}{{ end }}" }),
      field("stray", { default: "{{ else }}" }),
      field("plain", { default: "no {braces} here" }),
      field("region", { type: "enum", optionsFrom: { block: "regions", output: "names" } }),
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

  it("are a linked default that reads itself, by name or through the fields it reads, a function's too", () => {
    const spec = toyFormSpec([
      field("a", { default: "{{ .b }}" }),
      field("b", { default: '{{ if eq .c "x" }}{{ .a }}{{ end }}' }),
      field("c", { default: "x" }),
      field("d", { default: "{{ .d }}" }),
      field("e", { default: '{{ printf "%s-%s" .inputs.f ".e" }}' }),
      field("f", { default: "{{ .e | upper }}" }),
      // A name in a constant, or after a variable, reads no field.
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
      // A loop of showWhen alone, through a linked field, is showWhen's own problem, not its default's.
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

/**
 * What a form reads beyond its own fields: `fields` of the forms its block
 * reads, and the outputs of each block in `outputs` (any other has not
 * run). A name in `secret`, a field's or `<block>.<key>`, is sensitive.
 */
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
    if (!Object.hasOwn(outputs, block)) return "notRun"
    const given = outputs[block]!
    return Object.hasOwn(given, key)
      ? hold(secret.includes(`${block}.${key}`), given[key]!)
      : undefined
  },
  render: toyRender,
})

/** What a block that reads `form` gets, unwrapped, by field name. */
const given = (form: Form, sources: FormSources = NONE) =>
  Object.fromEntries(
    Array.from(valuesOf(form, sources), ([name, value]) => [name, Redacted.value(value)]),
  )

/** The view of the field `name`. */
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
    // A field that waits holds its readers already, so it is not an empty input too.
    expect(inputIn(form, "alias", NONE)).toBe("ready")
    expect(inputIn(form, "tags.owner", NONE)).toBe("ready")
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
    const big = hold(false, ["z".repeat(100_000)])
    const linked = linkedValue(many!.field, "{{ .big }}".repeat(20_000), {
      field: () => {
        reads++
        return { _tag: "Ready", value: big }
      },
      output: () => "notRun",
      render: toyRender,
    })
    const tooLong = `The default would come to more than ${LIMITS.maxValuesChars} characters, the most a form's values may hold.`
    expect(linked).toEqual({ _tag: "Failed", error: tooLong })
    expect(reads).toBe(1)
    let outputReads = 0
    const fromOutputs = linkedValue(many!.field, "{{ .outputs.list.big }}".repeat(20_000), {
      field: () => undefined,
      output: () => {
        outputReads++
        return hold(false, "z".repeat(100_000))
      },
      render: toyRender,
    })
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
        field("mode", { type: "enum", options: ["a", "b"], default: "a" }),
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
        field("mode", { type: "enum", options: ["a", "b"], default: "a" }),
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
        field("mode", { type: "enum", options: ["a", "b"], default: "a" }),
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

  it("is the field's error when it can't render, as any default is", () => {
    expect(fieldErrors(formOf(spec), NONE)).toEqual([
      [
        "Broken",
        "The default could not be rendered: template: value:1: can't render 19 characters.",
      ],
    ])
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

  it("renders as a template, as today's app renders one, and every reader gets what it comes to", () => {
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
    // A showWhen reads what it comes to, as every reader does.
    expect(viewOf(typed({ Tier: "{{ .Tier | upper }}" }), "Replicas")).toBeUndefined()
    expect(viewOf(typed({ Tier: "{{ .Name | upper }}" }), "Replicas")).toBeUndefined()
    const premium = typed({ Name: "premium", Tier: "{{ .Name | upper }}" })
    expect(viewOf(premium, "Replicas")?.value).toEqual({ _tag: "Shown", value: "3" })
  })

  it("stays as typed, with no error, when it can't render, or comes to text that still holds a `{{ }}`", () => {
    for (const value of [
      "{{ .Values.image.tag }}",
      "${{ secrets.TOKEN }}",
      '{{ env "HOME" }}',
      "{{ .Name | lower }}",
      '{{ "{{ .Name }}" }}',
      "{{ .Greeting }}-again",
    ]) {
      const form = typed({ Greeting: value })
      expect(given(form)).toMatchObject({ Greeting: value })
      expect(viewOf(form, "Greeting")?.resolvedValue).toBeUndefined()
      expect(fieldErrors(form, NONE)).toEqual([])
      expect(isReadable(form, NONE)).toBe(true)
    }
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
    // A field with a default gives no empty value in its place either.
    const tier = typed({ Tier: "{{ .Name | upper }}" })
    expect(inputReader(tier, rendering)(["Tier"])).toEqual({ _tag: "Waiting", sensitive: false })
    const view = viewOf(form, "Greeting", rendering)
    expect(view?.unresolved).toEqual([])
    expect(view?.resolvedValue).toBeUndefined()
    expect(view?.error).toBeUndefined()
  })
})

describe("options from an output", () => {
  const regions = { block: "list_regions", output: "regions" }
  const listed = (value: string) => sourcesOf({}, { list_regions: { regions: value } })

  it("wait for their block, then are its output's list, labels and all", () => {
    const form = formOf(toyFormSpec([field("region", { type: "enum", optionsFrom: regions })]))
    const waiting = viewOf(form, "region")
    expect(waiting?.options).toBeUndefined()
    expect(waiting?.unresolved).toEqual([
      "Waits for list_regions to run: the options are its output regions.",
    ])
    expect(isReadable(form, NONE)).toBe(false)
    const ran = listed('["us-east-1", {"value": "eu-west-1", "label": "Ireland"}]')
    const view = viewOf(form, "region", ran)
    expect(view?.options).toEqual(["us-east-1", "eu-west-1"])
    expect(view?.optionLabels).toEqual({ "us-east-1": "us-east-1", "eu-west-1": "Ireland" })
    expect(view?.unresolved).toEqual([])
    expect(isReadable(form, ran)).toBe(true)
  })

  it("hold an enum's value, and each of a list's items, among them, though there are none", () => {
    const form = enter(
      formOf(
        toyFormSpec([
          field("region", { type: "enum", optionsFrom: regions }),
          field("allowed", { type: "list", optionsFrom: regions }),
        ]),
      ),
      { region: "mars", allowed: ["us-east-1", "mars"] },
      "person",
      NONE,
    ).form
    // Options still to come check nothing yet.
    expect(fieldErrors(form, NONE)).toEqual([])
    const expected = "Expected one of: us-east-1, eu-west-1."
    expect(fieldErrors(form, listed('["us-east-1", "eu-west-1"]'))).toEqual([
      ["region", expected],
      ["allowed", expected],
    ])
    const none = "Expected one of the options, and there are none."
    expect(fieldErrors(form, listed("[]"))).toEqual([
      ["region", none],
      ["allowed", none],
    ])
    const inside = enter(form, { region: "us-east-1", allowed: [] }, "person", NONE).form
    expect(fieldErrors(inside, listed('["us-east-1"]'))).toEqual([])
  })

  it("are the field's error when the output is not a list of options, not given, or sensitive", () => {
    const form = formOf(toyFormSpec([field("region", { type: "enum", optionsFrom: regions })]))
    const errorWith = (sources: FormSources) => fieldErrors(form, sources).map(([, error]) => error)
    expect(errorWith(listed('{"a": 1}'))).toEqual([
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
    const form = formOf(toyFormSpec([field("region", { type: "enum", optionsFrom: regions })]))
    const most = LIMITS.maxValuesChars
    // A JSON array of one string: the most an output may hold, then one more.
    const one = (chars: number) => `["${"r".repeat(chars - 4)}"]`
    expect(fieldErrors(form, listed(one(most)))).toEqual([])
    expect(viewOf(form, "region", listed(one(most)))?.options).toEqual(["r".repeat(most - 4)])
    expect(fieldErrors(form, listed(one(most + 1)))).toEqual([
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
    // A default lets a field be empty, as `inputIn` has it.
    expect(read(["pin"])).toEqual({ _tag: "Value", value: "", sensitive: true })
    expect(read(["note"])).toEqual({ _tag: "Value", value: "", sensitive: false })
    expect(read(["nothing"])).toBeUndefined()
  })

  it("waits while the field has an error, its linked default waits, or it gives nothing a block may read", () => {
    const form = formOf(
      toyFormSpec([
        field("region", { default: "EU", validations: [{ kind: "regex", args: ["^[a-z]+$"] }] }),
        field("alias", { default: "{{ .outputs.mint.k }}" }),
        field("note"),
        field("key", { sensitive: true, required: true }),
        field("tags", { type: "map", default: { env: "prod" } }),
      ]),
    )
    const read = inputReader(form, NONE)
    // Its error holds the run, though it gives a value.
    expect(read(["region"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["alias"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["note"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(read(["key"])).toEqual({ _tag: "Waiting", sensitive: true })
    // A key the map does not hold, while it is asked for, waits as `inputIn` has it.
    expect(read(["tags", "team"])).toEqual({ _tag: "Waiting", sensitive: false })
    expect(
      ["region", "alias", "note", "tags.team"].map((input) => inputIn(form, input, NONE)),
    ).toEqual(["ready", "ready", "empty", "empty"])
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
    // A hidden field's linked default still waits, and holds its readers (`isReadable`).
    expect(read(["size"])).toEqual({ _tag: "Waiting", sensitive: false })
  })
})
