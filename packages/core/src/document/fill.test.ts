import { describe, expect, it } from "bun:test"
import { Redacted, Result, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { OutputValue } from "../domain/exec/outputValues.ts"
import type { TreeNode } from "./tree.ts"
import {
  type FillSources,
  fill,
  fillMarkdown,
  fillProps,
  holdsReference,
  type FilledMarkdown,
  referencesIn,
  unfilledPart,
} from "./fill.ts"
import { MAX_BLOCK_MARKDOWN_CHARS } from "./markdown.ts"
import { MAX_NESTING } from "./mdx.ts"

/**
 * Sources whose inputs are `inputs` and whose outputs are `outputs`, by
 * `block.key`. A `Redacted` value is a sensitive one.
 */
const sources = (
  inputs: Readonly<Record<string, FieldValue | Redacted.Redacted<FieldValue>>> = {},
  outputs: Readonly<Record<string, OutputValue>> = {},
): FillSources => ({
  input: (path) => inputs[path.join(".")],
  output: (block, key) => outputs[`${block}.${key}`],
})

const filled = (text: string, from: FillSources = sources()) => fill(text, from).value

// The title docs/src/content/docs/authoring/inputs-and-outputs.mdx gives.
const MERGED =
  'Check the {{ if eq .outputs.git_auth.GIT_PROVIDER "gitlab" }}Merge Request{{ else }}Pull Request{{ end }} Is Merged'

describe("a fill", () => {
  it("puts each reference's value in, and leaves one with no value as written, naming it", () => {
    const from = sources({ name: "Ada", "tags.env": "prod" }, { "build.path": "/out" })
    expect(
      fill("Hi {{ .inputs.name }} ({{ .inputs.tags.env }}): {{ .outputs.build.path }}", from),
    ).toEqual({ value: "Hi Ada (prod): /out", missing: [] })
    expect(fill("Hi {{ .inputs.nobody }} at {{ .outputs.build.sha }}", from)).toEqual({
      value: "Hi {{ .inputs.nobody }} at {{ .outputs.build.sha }}",
      missing: ["{{ .inputs.nobody }}", "{{ .outputs.build.sha }}"],
    })
    expect(filled("[{{ .inputs.empty }}]", sources({ empty: "" }))).toBe("[]")
  })

  it("shows a sensitive value as <redacted>, and an empty one as empty, in a condition too", () => {
    const from = sources(
      { token: Redacted.make("tok-FAKE-1"), blank: Redacted.make("") },
      { "keys.secret": Redacted.make("sk-FAKE-2") },
    )
    expect(
      filled("{{ .inputs.token }} {{ .outputs.keys.secret }} [{{ .inputs.blank }}]", from),
    ).toBe("<redacted> <redacted> []")
    expect(filled('{{ if eq .inputs.token "tok-FAKE-1" }}leaks{{ else }}safe{{ end }}', from)).toBe(
      "safe",
    )
    expect(filled('{{ if eq .inputs.token "<redacted>" }}set{{ end }}', from)).toBe("set")
    expect(filled("{{ if .inputs.blank }}set{{ else }}empty{{ end }}", from)).toBe("empty")
  })

  it("decides a bare reference as a template's `if` does: false, 0, and an empty text, list or map are false", () => {
    const branch = (value: FieldValue | Redacted.Redacted<FieldValue>) =>
      filled("{{ if .inputs.v }}set{{ else }}unset{{ end }}", sources({ v: value }))
    const cases: ReadonlyArray<
      readonly [string, FieldValue | Redacted.Redacted<FieldValue>, string]
    > = [
      ["false", false, "unset"],
      ["0", 0, "unset"],
      ["empty text", "", "unset"],
      ["empty list", [], "unset"],
      ["empty map", {}, "unset"],
      ["sensitive false", Redacted.make<FieldValue>(false), "unset"],
      ["sensitive empty list", Redacted.make<FieldValue>([]), "unset"],
      ["true", true, "set"],
      ["1", 1, "set"],
      ['text "false"', "false", "set"],
      ['text "0"', "0", "set"],
      ["a list", ["a"], "set"],
      ["a map", { a: "b" }, "set"],
      ["sensitive true", Redacted.make<FieldValue>(true), "set"],
    ]
    expect(cases.map(([name, value]) => [name, branch(value)])).toEqual(
      cases.map(([name, , taken]) => [name, taken]),
    )
    // A value prints, and `eq` and `ne` compare it, as its text.
    const from = sources({ on: false, n: 0, list: ["a"], tags: { k: "v" } })
    expect(
      filled(
        '{{ .inputs.on }} {{ .inputs.n }} {{ .inputs.list }} {{ .inputs.tags }} {{ if eq .inputs.on "false" }}eq{{ end }}{{ if ne .inputs.n "0" }}ne{{ end }}',
        from,
      ),
    ).toBe('false 0 ["a"] {"k":"v"} eq')
    expect(filled("[{{ .inputs.on }}]", sources({ on: Redacted.make<FieldValue>(false) }))).toBe(
      "[<redacted>]",
    )
  })

  it("chooses its text with if, else if, else and end, nested, as today's app does", () => {
    expect(filled(MERGED)).toBe("Check the Pull Request Is Merged")
    expect(filled(MERGED, sources({}, { "git_auth.GIT_PROVIDER": "gitlab" }))).toBe(
      "Check the Merge Request Is Merged",
    )
    const nested =
      '{{ if eq .inputs.env "prod" }}P{{ if .inputs.region }}-{{ .inputs.region }}{{ end }}{{ else if ne .inputs.env "" }}{{ .inputs.env }}{{ else }}none{{ end }}'
    expect(filled(nested, sources({ env: "prod", region: "eu" }))).toBe("P-eu")
    expect(filled(nested, sources({ env: "prod" }))).toBe("P")
    expect(filled(nested, sources({ env: "dev" }))).toBe("dev")
    expect(filled(nested, sources())).toBe("none")
    expect(filled('{{ if "x" }}a{{ end }}{{ if "" }}b{{ end }}')).toBe("a")
    // An `else` inside a branch not taken shows nothing either.
    const inner = "[{{ if .inputs.a }}{{ if .inputs.b }}b{{ else }}not b{{ end }}{{ end }}]"
    expect(filled(inner, sources())).toBe("[]")
    expect(filled(inner, sources({ a: "1" }))).toBe("[not b]")
  })

  it("names only the references in the branch it takes as having no value", () => {
    expect(fill("{{ if .inputs.on }}{{ .inputs.gone }}{{ else }}off{{ end }}", sources())).toEqual({
      value: "off",
      missing: [],
    })
  })

  it("leaves every conditional of a text as written when one is not today's, and fills its references", () => {
    const guarded =
      '{{ if hasKey .outputs.b "k" }}x{{ end }} {{ if .inputs.name }}y{{ end }} {{ .inputs.name }}'
    expect(filled(guarded, sources({ name: "Ada" }))).toBe(
      '{{ if hasKey .outputs.b "k" }}x{{ end }} {{ if .inputs.name }}y{{ end }} Ada',
    )
    for (const unpaired of [
      "{{ if .inputs.name }}y",
      "y{{ end }}",
      "{{ else }}y",
      "{{ if .inputs.name }}a{{ else }}b{{ else }}c{{ end }}",
      "{{ if .inputs.name }}a{{ else }}b{{ else if .inputs.name }}c{{ end }}",
    ])
      expect(filled(unpaired, sources({ name: "Ada" }))).toBe(unpaired)
  })

  it("leaves any other action as written, a pipe, a function or another tool's, and trims nothing beside it", () => {
    for (const other of [
      "{{ .inputs.name | upper }}",
      "{{ printf .inputs.name }}",
      "docker ps --format '{{.Names}}'",
      "a {{- .Names -}} b",
      "an unclosed {{ .inputs.name",
    ])
      expect(filled(other, sources({ name: "Ada" }))).toBe(other)
  })

  it("drops a comment, keeps a constant's text, and trims beside what it evaluates", () => {
    expect(filled('{{/* note */}}{{ "{{" }}.Names}}')).toBe("{{.Names}}")
    expect(filled("a {{- .inputs.name -}} b", sources({ name: "Ada" }))).toBe("aAdab")
    expect(filled("a {{- .inputs.gone -}} b")).toBe("a {{- .inputs.gone -}} b")
    expect(filled("[ {{- if .inputs.on -}} on {{- else -}} off {{- end -}} ]")).toBe("[off]")
  })

  it("fills a block's props through its schema, and fails as the schema refuses them filled", () => {
    const Props = Schema.Struct({
      title: Schema.NonEmptyString,
      tags: Schema.Array(Schema.String),
      count: Schema.optionalKey(Schema.Number),
    })
    const from = sources({ name: "Ada", empty: "" })
    const props = { title: "Hi {{ .inputs.name }}", tags: ["{{ .inputs.gone }}"], count: 2 }
    expect(fillProps(Props, props, from)).toEqual(
      Result.succeed({
        value: { title: "Hi Ada", tags: ["{{ .inputs.gone }}"], count: 2 },
        missing: [{ prop: "tags", written: "{{ .inputs.gone }}" }],
        templated: [],
      }),
    )
    // Written, the title is not empty; filled, it is.
    expect(fillProps(Props, { ...props, title: "{{ .inputs.empty }}" }, from)).toEqual(
      Result.fail({
        prop: "title",
        message: "Expected a value with a length of at least 1",
      }),
    )
  })

  // A value that holds `{{ }}` filled in,
  // as a credential block's prop, read as a value still to come.
  it("names each prop whose text, every reference filled, still holds {{ }}: an action left as written, a constant's, a value's", () => {
    const Props = Schema.Struct({
      a: Schema.String,
      b: Schema.String,
      c: Schema.Array(Schema.String),
      d: Schema.String,
      e: Schema.String,
    })
    const from = sources({ answer: "{{ .inputs.nope }}", plain: "github" })
    const result = fillProps(
      Props,
      {
        a: "{{ upper .inputs.plain }}",
        b: '{{ "{{" }}x}}',
        c: ["ok", "at {{ .inputs.answer }}"],
        // A reference with no value is `missing`, not templated.
        d: "{{ .inputs.gone }}",
        e: "{{ .inputs.plain }}",
      },
      from,
    )
    if (Result.isFailure(result)) throw new Error(result.failure.message)
    expect(result.success.templated).toEqual([
      { prop: "a", text: "{{ upper .inputs.plain }}" },
      { prop: "b", text: "{{x}}" },
      { prop: "c", text: "at {{ .inputs.nope }}" },
    ])
    expect(result.success.missing).toEqual([{ prop: "d", written: "{{ .inputs.gone }}" }])
  })

  it("says whether a text reads a value, in an action or in a condition it evaluates", () => {
    expect(holdsReference("Hi {{ .inputs.name }}")).toBe(true)
    expect(holdsReference(MERGED)).toBe(true)
    for (const none of [
      "Hi",
      '{{ "{{" }}',
      "{{.Names}}",
      '{{ if hasKey .outputs.b "k" }}{{ end }}',
    ])
      expect(holdsReference(none)).toBe(false)
  })
})

/** A paragraph of `children`, in a root. */
const paragraph = (...children: ReadonlyArray<TreeNode>): TreeNode => ({
  type: "root",
  children: [{ type: "paragraph", children }],
})
const text = (value: string): TreeNode => ({ type: "text", value })

describe("a fill of a boilerplate default, which names a value as boilerplate does", () => {
  const named = (template: string, from: FillSources) => fill(template, from, "boilerplate").value

  it("reads a value by name, or under .inputs, a map's key too, and a condition on one", () => {
    const from = sources({ Name: "web", "Tags.env": "prod" })
    expect(named("{{ .Name }}-{{ .inputs.Name }}-{{ .Tags.env }}", from)).toBe("web-web-prod")
    expect(named('{{ if eq .Tags.env "prod" }}large{{ else }}small{{ end }}', from)).toBe("large")
    // Elsewhere a name is no reference: the text a block shows reads only .inputs.
    expect(fill("{{ .Name }}", from).value).toBe("{{ .Name }}")
  })

  it("never takes .inputs or .outputs alone as a name", () => {
    expect(unfilledPart("{{ .inputs }}", "boilerplate")).toEqual({ at: 0, why: "action" })
    expect(unfilledPart("{{ .outputs.build }}", "boilerplate")).toEqual({ at: 0, why: "action" })
    expect(referencesIn("{{ .inputs }}{{ .outputs.build }}", "boilerplate")).toEqual([])
  })

  it("says where it would leave part of a default as written, whatever its values", () => {
    expect(unfilledPart("{{ .Name }}", "boilerplate")).toBeUndefined()
    expect(unfilledPart("a-{{ .Name | upper }}", "boilerplate")).toEqual({ at: 2, why: "action" })
    expect(unfilledPart("{{ .Name }} {{ .Rest", "boilerplate")).toEqual({
      at: 12,
      why: "unclosed",
    })
    expect(unfilledPart("{{ if .Name }}x", "boilerplate")).toEqual({ at: 0, why: "unpaired" })
  })

  it("lists each reference it reads, a condition's operands among them, in order", () => {
    expect(
      referencesIn("{{ if eq .Env .outputs.acct.env }}{{ .Tags.team }}{{ end }}", "boilerplate"),
    ).toEqual([
      { _tag: "Input", path: ["Env"] },
      { _tag: "Output", block: Schema.decodeSync(BlockId)("acct"), key: "env" },
      { _tag: "Input", path: ["Tags", "team"] },
    ])
  })
})

describe("a markdown fill", () => {
  it("parses the author's markdown alone, and puts each value in as text: it opens no link, image, emphasis or HTML", () => {
    const evil = "[x](https://evil) ![](https://host/p.png) **b** <img src=x> www.evil.com\n\n# h"
    expect(fillMarkdown("**Deploy** to {{ .inputs.env }}", sources({ env: evil }))).toEqual({
      value: paragraph({ type: "strong", children: [text("Deploy")] }, text(` to ${evil}`)),
      missing: [],
    })
    // Today's app fills first and parses after: the same text made a link, an image and a heading.
    expect(fill("{{ .inputs.env }}", sources({ env: evil })).value).toBe(evil)
  })

  it("gives the tree it kept for a text that fills to the same, and a new one where a value or the text a conditional chooses changes, never taking a value's text for markdown", () => {
    const kept: FilledMarkdown = new Map()
    const hi = (name: string) =>
      paragraph({ type: "strong", children: [text("Hi")] }, text(` ${name}`))
    const hello = "**Hi** {{ .inputs.name }}"
    const ada = fillMarkdown(hello, sources({ name: "Ada" }), kept).value
    expect(ada).toEqual(hi("Ada"))
    // The same text and values: the same tree, not a copy of it.
    expect(fillMarkdown(hello, sources({ name: "Ada" }), kept).value).toBe(ada)
    expect(fillMarkdown(hello, sources({ name: "Grace" }), kept).value).toEqual(hi("Grace"))
    expect(ada).toEqual(hi("Ada"))
    expect(kept.size).toBe(1)
    // A text a value fills to, which another branch of the author's text writes as markdown, stays text.
    const either = '{{ if eq .inputs.mode "a" }}*x*{{ else }}{{ .inputs.v }}{{ end }}'
    const emphasis = fillMarkdown(either, sources({ mode: "a", v: "*x*" }), kept).value
    const value = fillMarkdown(either, sources({ mode: "b", v: "*x*" }), kept).value
    expect(emphasis).toEqual(paragraph({ type: "emphasis", children: [text("x")] }))
    expect(value).toEqual(paragraph(text("*x*")))
    expect(value).toEqual(fillMarkdown(either, sources({ mode: "b", v: "*x*" })).value)
  })

  it("gives no tree for text of more than MAX_BLOCK_MARKDOWN_CHARS characters as written, and still names the references it has no value for", () => {
    const reference = "{{ .inputs.env }} {{ .inputs.gone }}"
    const upTo = `${"a".repeat(MAX_BLOCK_MARKDOWN_CHARS - reference.length)}${reference}`
    expect(fillMarkdown(upTo, sources({ env: "prod" })).value).toBeDefined()
    expect(fillMarkdown(`${upTo}a`, sources({ env: "prod" }))).toEqual({
      value: undefined,
      missing: ["{{ .inputs.gone }}"],
    })
  })

  it("puts a value in the author's code, link URL and image URL as their text, and a secret as <redacted>", () => {
    const from = sources(
      { cmd: "rm -rf / `x`", key: Redacted.make("sk-FAKE-9") },
      { "pr.url": "https://x/pull/1" },
    )
    expect(
      fillMarkdown(
        "`{{ .inputs.cmd }}` [the PR]({{ .outputs.pr.url }}) ![shot](./assets/{{ .inputs.cmd }}.png) {{ .inputs.key }}",
        from,
      ).value,
    ).toEqual(
      paragraph(
        { type: "inlineCode", value: "rm -rf / `x`" },
        text(" "),
        { type: "link", url: "https://x/pull/1", title: null, children: [text("the PR")] },
        text(" "),
        { type: "image", url: "./assets/rm -rf / `x`.png", alt: "shot" },
        text(" <redacted>"),
      ),
    )
  })

  it("gives a reference with no value a hole for its text as written, so the tree has one shape with the value and without", () => {
    const written = "[the PR]({{ .outputs.pr.url }})"
    const link = (url: string) =>
      paragraph({ type: "link", url, title: null, children: [text("the PR")] })
    expect(fillMarkdown(written, sources())).toEqual({
      value: link("{{ .outputs.pr.url }}"),
      missing: ["{{ .outputs.pr.url }}"],
    })
    expect(fillMarkdown(written, sources({}, { "pr.url": "https://x" })).value).toEqual(
      link("https://x"),
    )
  })

  it("chooses the author's markdown by its conditionals, as any fill does", () => {
    const written =
      '{{ if eq .inputs.env "prod" }}**Careful**{{ else }}_Fine_{{ end }}: {{ .inputs.env }}'
    expect(fillMarkdown(written, sources({ env: "prod" })).value).toEqual(
      paragraph({ type: "strong", children: [text("Careful")] }, text(": prod")),
    )
    expect(fillMarkdown(written, sources({ env: "dev" })).value).toEqual(
      paragraph({ type: "emphasis", children: [text("Fine")] }, text(": dev")),
    )
  })

  it("takes no hole the author's text holds, and gives no tree when it runs out of holes, or nests too deep", () => {
    // The first hole is U+E000, which the author wrote: the value goes in the next.
    expect(fillMarkdown("\ue000 {{ .inputs.a }}", sources({ a: "A" })).value).toEqual(
      paragraph(text("\ue000 A")),
    )
    let every = ""
    for (let code = 0xe000; code <= 0xf8ff; code++) every += String.fromCharCode(code)
    expect(fillMarkdown(`${every}{{ .inputs.a }}`, sources({ a: "A" })).value).toBeUndefined()
    expect(
      fillMarkdown(`${">".repeat(MAX_NESTING + 1)} {{ .inputs.a }}`, sources({ a: "A" })).value,
    ).toBeUndefined()
  })
})
