import { describe, expect, it } from "bun:test"
import { Redacted, Result, Schema } from "effect"
import { BlockId, type BlockOutputs } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { bigOverSmall } from "../test-utils/linear.ts"
import { allStrings } from "../test-utils/allStrings.ts"
import { fill } from "./fill.ts"
import {
  type ActionSpan,
  actionSpans,
  blankConstants,
  renderValueTemplate,
  type UnclosedAction,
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

  it("reads a comment, a string constant and a trim as a fill does", () => {
    const from = sources({ v: "x" }, outputs({ build: { path: "/out" } }))
    const filling = {
      input: (path: ReadonlyArray<string>) => (path.join(".") === "v" ? "x" : undefined),
      output: (block: string, key: string) =>
        `${block}.${key}` === "build.path" ? "/out" : undefined,
    }
    for (const template of [
      "{{/* gone */}}a  {{- .inputs.v -}}  b",
      '{{ "{{" }} {{`{{.Names}}`}} {{ "}}" }} {{ .outputs.build.path }}',
      "x {{- /* trimmed */ -}} y {{ .inputs.v }}",
      "plain } { text",
    ])
      expect(fill(template, filling).value, template).toBe(rendered(template, from))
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
    const text = "{{".repeat(80_000)
    const began = performance.now()
    const found = [...actionSpans(text)]
    const millis = performance.now() - began
    expect(found).toHaveLength(80_000)
    expect(found.every((span) => span._tag === "Unclosed")).toBe(true)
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

/** Texts of `{{` that nothing closes, each meeting a quote or comment it could not end, as the one before it had. */
const LONG_TEXTS: Record<string, { make: (units: number) => string; unitLength: number }> = {
  "a stray quote": { make: (n) => "{{ ".repeat(n) + '"}}', unitLength: 3 },
  "a trim marker and a stray quote": { make: (n) => "{{- ".repeat(n) + '"}}', unitLength: 4 },
  "a quote escaped inside a constant left open": {
    make: (n) => '{{ "' + '{{ \\"'.repeat(n) + "}}",
    unitLength: 5,
  },
  "a comment never closed": { make: (n) => "{{/*".repeat(n) + "}}", unitLength: 4 },
  "a comment closed after the last `}}`": { make: (n) => "{{/*".repeat(n) + "}}*/", unitLength: 4 },
}

describe("the actions of a template, in one pass over a long text", () => {
  for (const [name, { make, unitLength }] of Object.entries(LONG_TEXTS)) {
    const units = Math.floor(160_000 / unitLength)

    it(`finds each \`{{\` of 160 KB of ${name} unclosed in under 2 s`, () => {
      const text = make(units)
      const began = performance.now()
      const found = [...actionSpans(text)]
      const millis = performance.now() - began
      expect(found.length).toBeGreaterThanOrEqual(units)
      expect(found.every((span) => span._tag === "Unclosed")).toBe(true)
      expect(millis).toBeLessThan(2_000)
    }, 300_000)

    it(`takes time in proportion to the length of ${name}`, () => {
      const run = (text: string) => [...actionSpans(text)].length
      expect(bigOverSmall(run, make, 1_000, 1)).toBeLessThan(4)
    }, 300_000)
  }
})

function* actionSpansByScanning(text: string): Generator<ActionSpan | UnclosedAction> {
  const space = (char: string | undefined) =>
    char === " " || char === "\t" || char === "\r" || char === "\n"
  const constantEnd = (from: number): number => {
    const quote = text[from]
    let at = from + 1
    while (at < text.length) {
      const char = text[at]
      if (char === quote) return at + 1
      if (quote !== "`" && char === "\\") at++
      else if (quote !== "`" && char === "\n") return -1
      at++
    }
    return -1
  }
  const actionEnd = (from: number): number => {
    let at = from
    while (at < text.length && space(text[at])) at++
    if (text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2)
      return end < 0 ? -1 : text.indexOf("}}", end + 2)
    }
    while (at < text.length) {
      const char = text[at]
      if (char === "`" || char === '"' || char === "'") {
        at = constantEnd(at)
        if (at < 0) return -1
      } else if (text.startsWith("}}", at)) return at
      else at++
    }
    return -1
  }
  let at = 0
  while (true) {
    const start = text.indexOf("{{", at)
    if (start < 0) return
    const trimBefore = text[start + 2] === "-" && space(text[start + 3])
    const codeStart = start + (trimBefore ? 3 : 2)
    const close = actionEnd(codeStart)
    if (close < 0) {
      yield { _tag: "Unclosed", start }
      at = start + 2
      continue
    }
    const trimAfter = text[close - 1] === "-" && space(text[close - 2])
    at = close + 2
    yield {
      _tag: "Action",
      start,
      codeStart,
      codeEnd: trimAfter ? close - 1 : close,
      end: at,
      trimBefore,
      trimAfter,
    }
  }
}

describe("the actions of a template, where a scan from each `{{` found them", () => {
  const written = (spans: Iterable<ActionSpan | UnclosedAction>) =>
    Array.from(spans, (span) =>
      span._tag === "Unclosed"
        ? `unclosed ${span.start}`
        : `${span.start} ${span.codeStart}-${span.codeEnd} ${span.end} ${span.trimBefore} ${span.trimAfter}`,
    ).join("; ")

  const readDifferently = (texts: Iterable<string>) =>
    [...texts].filter((text) => written(actionSpans(text)) !== written(actionSpansByScanning(text)))

  it('are the same in each text of up to 7 characters of `{ } " ` space, a line break and `-`', () => {
    expect(readDifferently(allStrings(["{", "}", '"', "`", " ", "\n", "-"], 7))).toEqual([])
  })

  it("are the same in each text of up to 7 characters of `{ } ' \"`, a backslash and a line break", () => {
    expect(readDifferently(allStrings(["{", "}", "'", '"', "\\", "\n"], 7))).toEqual([])
  })

  it("are the same in each text of up to 9 characters of `{`, `}` and the three quotes", () => {
    expect(readDifferently(allStrings(["{", "}", '"', "'", "`"], 9))).toEqual([])
  })

  it('are the same in each text of up to 9 characters of `{ } / * "`', () => {
    expect(readDifferently(allStrings(["{", "}", "/", "*", '"'], 9))).toEqual([])
  })

  it("are the same in 300,000 texts of up to 40 characters of all of them, the same each run", () => {
    const alphabet = ["{", "{", "}", "}", '"', "'", "`", "\\", "/", "*", "-", " ", " ", "\n"]
    let seed = 11
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed
    }
    const texts = Array.from({ length: 300_000 }, () =>
      Array.from({ length: next() % 40 }, () => alphabet[next() % alphabet.length]).join(""),
    )
    expect(readDifferently(texts)).toEqual([])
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
