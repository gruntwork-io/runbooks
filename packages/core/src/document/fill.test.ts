import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Redacted, Result, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { OutputValue } from "../domain/exec/outputValues.ts"
import { firstLeak } from "../test-utils/secretLeaks.ts"
import type { TreeNode } from "./tree.ts"
import {
  type FillSources,
  fill,
  fillJson,
  fillMarkdown,
  fillProps,
  fillText,
  type FilledMarkdown,
  NOT_DONE,
  viewFillSources,
} from "./fill.ts"
import { MAX_BLOCK_MARKDOWN_CHARS } from "./markdown.ts"
import { MAX_NESTING } from "./mdx.ts"
import { fillReferences } from "./valueReads.ts"
import { DEFAULT_POLICY, fillable, holdsReference, templateOf } from "./valueTemplate.ts"

const sources = (
  inputs: Readonly<Record<string, FieldValue | Redacted.Redacted<FieldValue>>> = {},
  outputs: Readonly<Record<string, OutputValue>> = {},
): FillSources => ({
  input: (names) => inputs[names.join(".")],
  output: (block, key) => outputs[`${block}.${key}`],
})

const filled = (text: string, from: FillSources = sources()) => fill(text, from).value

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

  it("chooses the title the inputs-and-outputs docs page gives, word for word", () => {
    const page = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../docs/src/content/docs/authoring/inputs-and-outputs.mdx",
      ),
      "utf8",
    )
    expect(page.includes(`title='${MERGED}'`)).toBe(true)
  })

  it("chooses its text with if, else if, else and end, nested", () => {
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

  it("leaves every conditional of a text as written when one calls a function or is unpaired, and fills its references", () => {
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
    expect(fillProps(Props, { ...props, title: "{{ .inputs.empty }}" }, from)).toEqual(
      Result.fail({
        prop: "title",
        message: "Expected a value with a length of at least 1",
      }),
    )
  })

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
    expect(fill("{{ .Name }}", from).value).toBe("{{ .Name }}")
  })

  const fills = (written: string) => fillable(templateOf(written, DEFAULT_POLICY))

  it("never takes .inputs or .outputs alone as a name", () => {
    expect(fills("{{ .inputs }}")).toBe(false)
    expect(fills("{{ .outputs.build }}")).toBe(false)
    expect(fillReferences("{{ .inputs }}{{ .outputs.build }}")).toEqual([])
  })

  it("says whether it would leave part of a default as written, whatever its values", () => {
    expect(fills("{{ .Name }}")).toBe(true)
    expect(fills('{{ if eq .Name "a" }}x{{ else }}{{ .Rest }}{{ end }}')).toBe(true)
    expect(fills("a-{{ .Name | upper }}")).toBe(false)
    expect(fills("{{ .Name }} {{ .Rest")).toBe(false)
    expect(fills("{{ if .Name }}x")).toBe(false)
  })

  it("lists each reference it reads, a condition's operands among them, in order", () => {
    expect(fillReferences("{{ if eq .Env .outputs.acct.env }}{{ .Tags.team }}{{ end }}")).toEqual([
      { _tag: "Input", path: ["Env"] },
      {
        _tag: "Output",
        block: Schema.decodeSync(BlockId)("acct"),
        blockAsWritten: "acct",
        key: "env",
      },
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
    expect(fill("{{ .inputs.env }}", sources({ env: evil })).value).toBe(evil)
  })

  it("gives the tree it kept for a text that fills to the same, and a new one where a value or the text a conditional chooses changes, never taking a value's text for markdown", () => {
    const kept: FilledMarkdown = new Map()
    const hi = (name: string) =>
      paragraph({ type: "strong", children: [text("Hi")] }, text(` ${name}`))
    const hello = "**Hi** {{ .inputs.name }}"
    const ada = fillMarkdown(hello, sources({ name: "Ada" }), kept).value
    expect(ada).toEqual(hi("Ada"))
    expect(fillMarkdown(hello, sources({ name: "Ada" }), kept).value).toBe(ada)
    expect(fillMarkdown(hello, sources({ name: "Grace" }), kept).value).toEqual(hi("Grace"))
    expect(ada).toEqual(hi("Ada"))
    expect(kept.size).toBe(1)
    const either = '{{ if eq .inputs.mode "a" }}*x*{{ else }}{{ .inputs.v }}{{ end }}'
    const emphasis = fillMarkdown(either, sources({ mode: "a", v: "*x*" }), kept).value
    const value = fillMarkdown(either, sources({ mode: "b", v: "*x*" }), kept).value
    expect(emphasis).toEqual(paragraph({ type: "emphasis", children: [text("x")] }))
    expect(value).toEqual(paragraph(text("*x*")))
    expect(value).toEqual(fillMarkdown(either, sources({ mode: "b", v: "*x*" })).value)
    expect(kept.size).toBe(2)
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

describe("a fill in use", () => {
  const view = (
    values: Readonly<Record<string, FieldValue>> = {},
    published: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
  ) =>
    viewFillSources({
      values: new Map(Object.entries(values)),
      outputs: new Map(
        Object.entries(published).map(([block, keys]) => [
          Schema.decodeSync(BlockId)(block),
          new Map(Object.entries(keys)),
        ]),
      ),
    })
  const used = (written: string, from: FillSources) => fillText(written, from, "inputs", "use")

  it("takes else for a condition on a map key a present field lacks, with nothing missing, and misses a plain read of it", () => {
    const from = view({ m: { a: "x" } })
    const taken = used("{{ if .inputs.m.k }}t{{ else }}e{{ end }}", from)
    expect(taken.value).toBe("e")
    expect(taken.missing).toEqual([])
    expect(taken.absent).toEqual([])
    expect(used("{{ .inputs.m.k }}", from).missing).toEqual(["{{ .inputs.m.k }}"])
    expect(used("{{ .inputs.m.a }}", from).value).toBe("x")
  })

  it("takes else for a condition on a key a published block lacks, and is missing for an unpublished block and a field no form has", () => {
    const from = view({}, { b: { o2: "v" } })
    expect(used("{{ if .outputs.b.o }}t{{ else }}e{{ end }}", from)).toMatchObject({
      value: "e",
      missing: [],
    })
    expect(used("{{ if .outputs.b.o2 }}t{{ else }}e{{ end }}", from).value).toBe("t")
    expect(used("{{ if .outputs.c.o }}t{{ else }}e{{ end }}", from).missing).toEqual([
      ".outputs.c.o",
    ])
    expect(used("{{ if .inputs.nobody }}t{{ else }}e{{ end }}", from).missing).toEqual([
      ".inputs.nobody",
    ])
    expect(used("{{ .outputs.b.o }}", from).missing).toEqual(["{{ .outputs.b.o }}"])
  })

  it("is unchanged for a plain read: a value is put in and one with none is missing", () => {
    const from = view({ name: "Ada" }, { b: { o2: "v" } })
    expect(used("{{ .inputs.name }}/{{ .outputs.b.o2 }}", from)).toMatchObject({
      value: "Ada/v",
      missing: [],
    })
    expect(used("{{ .inputs.name }}/{{ .inputs.gone }}", from).missing).toEqual([
      "{{ .inputs.gone }}",
    ])
  })

  it("waits for what is not done, naming it in missing, and shows it as missing, taking else", () => {
    const pending: FillSources = {
      input: (names, decides) => (names[0] === "slow" ? NOT_DONE : decides ? "" : undefined),
      output: () => NOT_DONE,
    }
    const slow = "{{ if .inputs.slow }}t{{ else }}e{{ end }}"
    const waiting = used(slow, pending)
    expect(waiting.missing).toEqual([".inputs.slow"])
    expect(waiting.value).toBe("")
    expect(used("{{ if .outputs.b.o }}t{{ else }}e{{ end }}", pending).missing).toEqual([
      ".outputs.b.o",
    ])
    expect(fillText(slow, pending, "inputs", "show")).toMatchObject({ value: "e", missing: [] })
  })

  it("splits what it reads that doesn't exist, absent, from what is not done, waited, and keeps both in missing", () => {
    const mixed: FillSources = {
      input: (names) => (names[0] === "slow" ? NOT_DONE : undefined),
      output: () => NOT_DONE,
    }
    const mixedFill = used(
      "{{ if .inputs.slow }}a{{ end }}{{ if .outputs.b.o }}c{{ end }}{{ .inputs.gone }}",
      mixed,
    )
    expect(mixedFill.absent.map((reference) => reference._tag)).toEqual(["Input"])
    expect(mixedFill.waited.map((reference) => reference._tag).sort()).toEqual(["Input", "Output"])
    expect(mixedFill.missing).toHaveLength(3)
    expect(mixedFill.missing).toEqual(
      expect.arrayContaining(["{{ .inputs.gone }}", ".inputs.slow", ".outputs.b.o"]),
    )
    const plain = used("{{ .inputs.gone }}", mixed)
    expect([plain.absent.length, plain.waited.length, plain.missing.length]).toEqual([1, 0, 1])
  })

  it("counts a deciding read of a key a sensitive field lacks as reading a sensitive value, and a plain read of it as missing", () => {
    const from: FillSources = {
      input: (_path, decides) => (decides ? Redacted.make("") : undefined),
      output: () => undefined,
    }
    const taken = used("{{ if .inputs.secrets.k }}t{{ else }}e{{ end }}", from)
    expect(taken).toMatchObject({ value: "e", missing: [], sensitive: true })
    expect(used("{{ .inputs.secrets.k }}", from)).toMatchObject({
      missing: ["{{ .inputs.secrets.k }}"],
      sensitive: false,
    })
  })

  it("keeps a sensitive value whole, where show masks it", () => {
    const from = sources({ token: Redacted.make("tok-FAKE-12345678") })
    expect(used("t={{ .inputs.token }}", from)).toMatchObject({
      value: "t=tok-FAKE-12345678",
      sensitive: true,
    })
    expect(fillText("t={{ .inputs.token }}", from)).toMatchObject({
      value: "t=<redacted>",
      sensitive: true,
    })
    expect(used("{{ .inputs.name }}", sources({ name: "Ada" })).sensitive).toBe(false)
  })
})

describe("a fill of props in use", () => {
  const SECRET = "tok-FAKE-12345678"
  const Props = Schema.Struct({
    title: Schema.String,
    key: Schema.String,
    tags: Schema.Array(Schema.String),
  })
  const from = sources({
    token: Redacted.make(SECRET),
    name: "Ada",
    nested: Redacted.make("{{ .inputs.name }}-FAKE-12345678"),
  })

  it("keeps the value of a sensitive input and lists the props that read one, where show masks it", () => {
    const props = {
      title: "Hi {{ .inputs.name }}",
      key: "{{ .inputs.token }}",
      tags: ["{{ .inputs.token }}", "x"],
    }
    const used = fillProps(Props, props, from, [], "use")
    expect(used).toEqual(
      Result.succeed({
        value: { title: "Hi Ada", key: SECRET, tags: [SECRET, "x"] },
        missing: [],
        templated: [],
        sensitive: ["key", "tags"],
      }),
    )
    const shown = fillProps(Props, props, from)
    if (Result.isFailure(shown)) throw new Error(shown.failure.message)
    expect(shown.success.value.key).toBe("<redacted>")
    expect(JSON.stringify(shown.success.value)).not.toContain("FAKE")
    const plain = fillProps(
      Props,
      { title: "{{ .inputs.name }}", key: "k", tags: [] },
      from,
      [],
      "use",
    )
    if (Result.isFailure(plain)) throw new Error(plain.failure.message)
    expect(plain.success.sensitive).toBeUndefined()
  })

  it("puts a value that holds {{ in as it is, filling nothing in it, and names the prop as templated", () => {
    const result = fillProps(
      Props,
      { title: "{{ .inputs.nested }}", key: "k", tags: [] },
      from,
      [],
      "use",
    )
    if (Result.isFailure(result)) throw new Error(result.failure.message)
    expect(result.success.value.title).toBe("{{ .inputs.name }}-FAKE-12345678")
    expect(result.success.missing).toEqual([])
    expect(result.success.templated).toEqual([
      { prop: "title", text: "{{ .inputs.name }}-FAKE-12345678" },
    ])
    expect(result.success.sensitive).toEqual(["title"])
  })

  it("holds no run of 8 characters of a sensitive value in a refusal the schema gives, quoting it masked", () => {
    const Strict = Schema.Struct({
      key: Schema.String.check(
        Schema.makeFilter(
          (given) =>
            given.startsWith("{{") || given.startsWith("ok-") || `${given} must start with ok-`,
        ),
      ),
    })
    const refused = fillProps(Strict, { key: "{{ .inputs.token }}" }, from, [], "use")
    if (Result.isSuccess(refused)) throw new Error("accepted")
    expect(refused.failure.prop).toBe("key")
    expect(refused.failure.message).toContain("<redacted> must start with ok-")
    expect(firstLeak(refused.failure.message, [SECRET])).toBeUndefined()
    const plain = fillProps(Strict, { key: "{{ .inputs.name }}" }, from, [], "use")
    if (Result.isSuccess(plain)) throw new Error("accepted")
    expect(plain.failure.message).toBe("Ada must start with ok-")
  })

  it("holds no run of 8 characters of a sensitive value when only the real one is refused, and says no more than that", () => {
    const Short = Schema.Struct({
      key: Schema.String.check(
        Schema.makeFilter(
          (given) => given.startsWith("{{") || given.length <= 10 || `${given} is too long`,
        ),
      ),
    })
    const refused = fillProps(Short, { key: "{{ .inputs.token }}" }, from, [], "use")
    if (Result.isSuccess(refused)) throw new Error("accepted")
    expect(refused.failure.prop).toBe("key")
    expect(refused.failure.message).toBe("the value it reads is not one it takes")
    expect(firstLeak(refused.failure.message, [SECRET])).toBeUndefined()
    const plain = fillProps(
      Short,
      { key: "{{ .inputs.nested }}" },
      sources({ nested: "x".repeat(20) }),
      [],
      "use",
    )
    if (Result.isSuccess(plain)) throw new Error("accepted")
    expect(plain.failure.message).toBe(`${"x".repeat(20)} is too long`)
  })

  it("names what a read waits for in missing, in a prop that reads something not done, and gives none to an absent read", () => {
    const pending: FillSources = {
      input: (names, decides) => (names[0] === "slow" ? NOT_DONE : decides ? "" : undefined),
      output: () => NOT_DONE,
    }
    const result = fillProps(
      Props,
      {
        title: "{{ if .inputs.slow }}a{{ else }}b{{ end }}",
        key: "{{ if .outputs.b.o }}a{{ else }}b{{ end }}",
        tags: ["{{ .inputs.gone }}"],
      },
      pending,
      [],
      "use",
    )
    if (Result.isFailure(result)) throw new Error(result.failure.message)
    const [title, key, tag] = result.success.missing
    expect(result.success.missing).toHaveLength(3)
    expect(title).toMatchObject({ prop: "title", waits: { _tag: "Input", path: ["slow"] } })
    expect(key).toMatchObject({ prop: "key", waits: { _tag: "Output", block: "b" } })
    expect(tag).toEqual({ prop: "tags", written: "{{ .inputs.gone }}" })
    expect(tag).not.toHaveProperty("waits")
  })

  it("gives no waits to a prop filled in show, where what is not done reads as missing and takes its else", () => {
    const pending: FillSources = { input: () => NOT_DONE, output: () => NOT_DONE }
    const result = fillProps(
      Props,
      { title: "{{ if .inputs.slow }}a{{ else }}b{{ end }}", key: "k", tags: [] },
      pending,
    )
    if (Result.isFailure(result)) throw new Error(result.failure.message)
    expect(result.success.missing).toEqual([])
    expect(result.success.value.title).toBe("b")
  })

  it("lists in fillJson the references a text waits for, once for each read, apart from what it reads that is absent", () => {
    const pending: FillSources = {
      input: (names, decides) => (names[0] === "slow" ? NOT_DONE : decides ? "" : undefined),
      output: () => undefined,
    }
    const json = fillJson(
      {
        a: "{{ if .inputs.slow }}x{{ end }}",
        b: ["{{ .inputs.gone }}", "{{ if .inputs.slow }}y{{ end }}"],
        c: 7,
      },
      pending,
      "use",
    )
    expect(json.waited.map((reference) => reference._tag)).toEqual(["Input", "Input"])
    expect(json.missing).toContain("{{ .inputs.gone }}")
    expect(json.missing).toHaveLength(3)
    expect(fillJson({ a: "{{ .inputs.gone }}" }, pending, "use").waited).toEqual([])
  })
})
