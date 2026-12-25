import { describe, expect, expectTypeOf, it } from "bun:test"
import { Redacted, Result, Schema } from "effect"
import { BlockId, type BlockOutputs } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { bigOverSmall } from "../test-utils/linear.ts"
import { allStrings } from "../test-utils/allStrings.ts"
import { holds, textOf } from "../test-utils/holds.ts"
import { fill } from "./fill.ts"
import {
  type ActionSpan,
  actionSpans,
  blankConstants,
  DEFAULT_POLICY,
  decidedRead,
  ENV_POLICY,
  type EvaluateMode,
  evaluate,
  type Looked,
  type Lookup,
  ONE_VALUE_POLICY,
  parseTemplate,
  SHOWN_POLICY,
  sourcesLookup,
  templateOf,
  writtenOf,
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

const evaluated = (template: string, from: ValueSources = sources()) => {
  const parsed = parseTemplate(template, ENV_POLICY)
  if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
  return evaluate(parsed.success, sourcesLookup(from), "use")
}

const rendered = (template: string, from: ValueSources = sources()): string => {
  const { text, missing } = evaluated(template, from)
  if (missing.length > 0) throw new Error(`missing: ${missing.map((m) => m.written).join(", ")}`)
  return text
}

const refused = (template: string) => {
  const parsed = parseTemplate(template, ENV_POLICY)
  if (Result.isSuccess(parsed)) throw new Error("parsed")
  return parsed.failure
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

  it("keeps a string constant's text, drops a comment, and trims beside `{{-` and `-}}`", () => {
    expect(
      rendered(
        '--format {{`{{.Names}}`}} {{ "{{" }} {{ "}}" }}\n{{/* gone */}}a  {{- .inputs.v -}}  b',
        sources({ v: "x" }),
      ),
    ).toBe("--format {{.Names}} {{ }}\naxb")
  })

  it("drops each \\r of a raw constant, as Go does", () => {
    expect(rendered("x{{ `a\r\nb\r` }}y")).toBe("xa\nby")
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

describe("the policy templateOf takes", () => {
  it("is one that isn't strict: the shown and default policies, not the env or the one-value policy, whose refusals its text as written would hide", () => {
    type Takes = Parameters<typeof templateOf>[1]
    expectTypeOf(SHOWN_POLICY).toExtend<Takes>()
    expectTypeOf(DEFAULT_POLICY).toExtend<Takes>()
    expectTypeOf(ENV_POLICY).not.toExtend<Takes>()
    expectTypeOf(ONE_VALUE_POLICY).not.toExtend<Takes>()
  })
})

describe("a value template refused, where its problem starts", () => {
  it.each([
    ["a pipe", "x {{ .inputs.v | upper }}", "a pipe"],
    ["a function", 'x {{ printf "%s" .inputs.v }}', "a function other than `eq` or `ne`"],
    ["an eq outside an if", 'x {{ eq .inputs.v "y" }}', "an `eq` or `ne` outside an if"],
    ["text for another tool", "x {{.Names}}", "a name that is not an input or an output"],
    [
      "an if on a function",
      'x {{ if hasKey .outputs.b "k" }}y{{ end }}',
      "an if whose condition is not a value, or `eq` or `ne` of two values",
    ],
    [
      "a name that is no input or output",
      "x {{ .nope.v }}",
      "a name that is not an input or an output",
    ],
  ])("%s", (_, template, kind) => {
    const problem = refused(template)
    expect(problem.at).toBe(2)
    expect(problem.message).toContain(`at character 3 is ${kind}`)
    expect(problem.message).toContain("can't use here")
  })

  it("quotes nothing of the action it refuses, which may hold a secret, and says where it starts", () => {
    for (const template of [
      "x {{ printf \"%s\" `fake-secret-7f3a` 'k' }}",
      "x {{fake-secret-7f3a}}",
      "x {{ fake-secret-7f3a | upper }}",
      "x {{ if fake-secret-7f3a | upper }}y{{ end }}",
    ]) {
      const { message } = refused(template)
      expect(message).toStartWith("The `{{ }}` at character 3 is ")
      expect(message).not.toContain("fake-secret-7f3a")
    }
  })

  it("another tool's `{{ }}`, saying how to write `{{` as text", () => {
    expect(refused("x {{.Names}}").message).toContain('To write `{{` as text, write `{{ "{{" }}`.')
  })

  it("an if with no end, an end or else outside an if, and a second else", () => {
    expect(refused("a {{ if .inputs.v }}b")).toEqual({
      at: 2,
      message: "The `{{ }}` at character 3 is an if with no end.",
    })
    expect(refused("a {{ end }}").message).toContain("an end outside an if")
    expect(refused("a {{ else }}b").message).toContain("an else outside an if")
    expect(refused("{{ if .inputs.v }}a{{ else }}b{{ else }}c{{ end }}").message).toContain(
      "an else after an else",
    )
    expect(
      refused("{{ if .inputs.v }}a{{ else }}b{{ else if .inputs.v }}c{{ end }}").message,
    ).toContain("an else if after an else")
  })

  it("an if inside 100 others", () => {
    const nested = (depth: number) =>
      `${"{{ if .inputs.v }}".repeat(depth)}x${"{{ end }}".repeat(depth)}`
    expect(Result.isSuccess(parseTemplate(nested(100), ENV_POLICY))).toBe(true)
    const problem = refused(nested(101))
    expect(problem.message).toContain("an if inside 100 others")
    expect(problem.at).toBe(100 * "{{ if .inputs.v }}".length)
  })

  it("a name an object has but no form gives, such as `constructor`, is missing", () => {
    expect(evaluated("{{ .inputs.constructor }}", sources({ v: "y" })).missing).toHaveLength(1)
    expect(
      evaluated("{{ .inputs.tags.constructor }}", sources({ tags: { env: "prod" } })).missing,
    ).toHaveLength(1)
  })

  it("a `{{` never closed, even by a `}}` inside a string constant", () => {
    expect(refused('x {{ "}}"')).toEqual({
      at: 2,
      message: "The `{{` at character 3 is not closed with `}}`.",
    })
    expect(refused("x {{ .inputs.v").at).toBe(2)
  })

  it("a field no form the block reads has, or an output its block has not given, is missing as written", () => {
    expect(evaluated("x {{ .inputs.missing }}", sources({ v: "y" })).missing).toEqual([
      { source: { _tag: "Input", path: ["missing"] }, written: "{{ .inputs.missing }}" },
    ])
    expect(
      evaluated("{{ .inputs.tags.nope }}", sources({ tags: { env: "prod" } })).missing,
    ).toHaveLength(1)
    const [absent] = evaluated(
      "{{ .outputs.s.other }}",
      sources({}, outputs({ s: { k: "y" } })),
    ).missing
    expect(absent?.written).toBe("{{ .outputs.s.other }}")
    expect(absent?.source).toMatchObject({ _tag: "Output", key: "other" })
  })
})

const asked = (
  template: string,
  known: Readonly<Record<string, Looked>>,
  mode: EvaluateMode = "use",
) => {
  const parsed = parseTemplate(template, ENV_POLICY)
  if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
  const reads: Array<readonly [string, boolean]> = []
  const lookup: Lookup = (reference, decides) => {
    const written = writtenOf(reference)
    reads.push([written, decides])
    return known[written] ?? "missing"
  }
  const result = evaluate(parsed.success, lookup, mode)
  return {
    ...result,
    reads,
    held: result.holds.map(({ reference, decides }) => [writtenOf(reference), decides] as const),
  }
}

const plain = (value: FieldValue): Looked => ({ value, sensitive: false })
const secret = (value: FieldValue): Looked => ({ value, sensitive: true })

describe("a template evaluated in show mode and in use mode", () => {
  const known = { ".inputs.token": secret("tok-FAKE-1"), ".inputs.name": plain("Ada") }

  it("shows a sensitive value as <redacted> in the text and in a comparison, and uses it as it is", () => {
    const text = "{{ .inputs.token }}/{{ .inputs.name }}"
    expect(asked(text, known, "show").text).toBe("<redacted>/Ada")
    expect(asked(text, known, "use").text).toBe("tok-FAKE-1/Ada")
    const real = '{{ if eq .inputs.token "tok-FAKE-1" }}leak{{ else }}safe{{ end }}'
    const masked = '{{ if eq .inputs.token "<redacted>" }}masked{{ else }}other{{ end }}'
    expect(asked(real, known, "show").text).toBe("safe")
    expect(asked(real, known, "use").text).toBe("leak")
    expect(asked(masked, known, "show").text).toBe("masked")
    expect(asked(masked, known, "use").text).toBe("other")
  })

  it("compares two values by their text, in each mode, a number and the same digits as text equal", () => {
    const both = { ".inputs.n": plain(3), ".inputs.t": plain("3") }
    for (const mode of ["show", "use"] as const) {
      expect(asked("{{ if eq .inputs.n .inputs.t }}same{{ end }}", both, mode).text).toBe("same")
      expect(asked('{{ if ne .inputs.n "4" }}differs{{ end }}', both, mode).text).toBe("differs")
    }
  })

  it("flags the result sensitive when it read a sensitive value, in either mode", () => {
    for (const mode of ["show", "use"] as const) {
      expect(asked("{{ .inputs.token }}", known, mode).sensitive).toBe(true)
      expect(asked('{{ if eq .inputs.token "x" }}a{{ end }}', known, mode).sensitive).toBe(true)
      expect(asked("{{ .inputs.name }}", known, mode).sensitive).toBe(false)
    }
  })

  it("shows an empty sensitive value as empty, not as <redacted>", () => {
    expect(asked("[{{ .inputs.token }}]", { ".inputs.token": secret("") }, "show").text).toBe("[]")
  })

  it("leaves a reference with no value as written in show mode, and empty in use mode, listing it as missing in both texts it reads", () => {
    const text = "a {{ .inputs.gone }} b"
    expect(asked(text, {}, "show")).toMatchObject({ text: "a {{ .inputs.gone }} b", missing: [{}] })
    expect(asked(text, {}, "use")).toMatchObject({ text: "a  b", missing: [{}] })
  })

  it("lists a missing value a condition reads in use mode only, since a shown text takes it as empty", () => {
    const text = "{{ if .inputs.gone }}a{{ else }}b{{ end }}"
    expect(asked(text, {}, "use")).toMatchObject({
      text: "b",
      missing: [{ written: ".inputs.gone" }],
    })
    expect(asked(text, {}, "show")).toMatchObject({ text: "b", missing: [] })
  })
})

describe("an if on a value", () => {
  const branch = (value: FieldValue, sensitive = false) =>
    asked("{{ if .inputs.v }}set{{ else }}unset{{ end }}", {
      ".inputs.v": { value, sensitive },
    }).text

  it.each<readonly [string, string, FieldValue]>([
    ["false", "unset", false],
    ["0", "unset", 0],
    ["an empty text", "unset", ""],
    ["an empty list", "unset", []],
    ["an empty map", "unset", {}],
    ["true", "set", true],
    ["1", "set", 1],
    ["-1", "set", -1],
    ['the text "false"', "set", "false"],
    ['the text "0"', "set", "0"],
    ["a space", "set", " "],
    ["a list of one", "set", [""]],
    ["a map of one", "set", { a: "" }],
  ])("takes %s as %s's arm", (_, taken, value) => {
    expect(branch(value)).toBe(taken)
    expect(branch(value, true)).toBe(taken)
  })

  it("decides a constant the same way, and takes ne and eq of text by their text", () => {
    expect(asked('{{ if "" }}a{{ else }}b{{ end }}', {}).text).toBe("b")
    expect(asked('{{ if "false" }}a{{ else }}b{{ end }}', {}).text).toBe("a")
    expect(asked('{{ if eq "a" "a" }}eq{{ end }}{{ if ne "a" "a" }}ne{{ end }}', {}).text).toBe(
      "eq",
    )
  })

  it("asks the lookup for a condition's value with decides, and a text's value without", () => {
    const { reads } = asked("{{ if .inputs.a }}{{ .inputs.b }}{{ end }}", {
      ".inputs.a": plain(true),
      ".inputs.b": plain("x"),
    })
    expect(reads).toEqual([
      [".inputs.a", true],
      [".inputs.b", false],
    ])
  })
})

describe("what an if holds", () => {
  const known = {
    ".inputs.a": plain(true),
    ".inputs.off": plain(false),
    ".inputs.b": plain("b"),
    ".inputs.c": plain("c"),
    ".outputs.p.k": plain("k"),
    ".outputs.q.k": plain("q"),
  }
  const template = "{{ if .inputs.a }}{{ .inputs.b }}{{ else }}{{ .outputs.p.k }}{{ end }}"

  it("holds the condition and the taken arm's references, and not the other arm's", () => {
    expect(asked(template, known).held).toEqual([
      [".inputs.a", true],
      [".inputs.b", false],
    ])
    expect(asked(template, { ...known, ".inputs.a": plain(false) }).held).toEqual([
      [".inputs.a", true],
      [".outputs.p.k", false],
    ])
  })

  it("never reads the references of the arm it leaves out", () => {
    const { reads } = asked(template, known)
    expect(reads.map(([written]) => written)).not.toContain(".outputs.p.k")
  })

  it("stops at the first else if whose condition is true, reading no later condition", () => {
    const chain =
      "{{ if .inputs.off }}1{{ else if .inputs.a }}2{{ else if .outputs.q.k }}3{{ else }}4{{ end }}"
    const result = asked(chain, known)
    expect(result.text).toBe("2")
    expect(result.held).toEqual([
      [".inputs.off", true],
      [".inputs.a", true],
    ])
  })

  it("reads each condition down to the one that is true, then the else when none is", () => {
    const chain =
      "{{ if .inputs.off }}1{{ else if .inputs.off }}2{{ else }}{{ .outputs.q.k }}{{ end }}"
    expect(asked(chain, known).held).toEqual([
      [".inputs.off", true],
      [".outputs.q.k", false],
    ])
  })

  it("holds a reference read both as a condition and in the text, once each", () => {
    expect(asked("{{ if .inputs.a }}{{ .inputs.a }}{{ end }}{{ .inputs.a }}", known).held).toEqual([
      [".inputs.a", true],
      [".inputs.a", false],
    ])
  })

  it("stops at a condition that waits: no arm is picked, and the references of every arm stay unheld", () => {
    const waiting = { ...known, ".inputs.a": "waiting" as const }
    const result = asked(
      "{{ if .inputs.a }}{{ .inputs.b }}{{ else if .inputs.c }}{{ .inputs.c }}{{ else }}{{ .outputs.p.k }}{{ end }}",
      waiting,
    )
    expect(result.waiting).toBe(true)
    expect(result.text).toBe("")
    expect(result.held).toEqual([[".inputs.a", true]])
    expect(result.reads).toEqual([[".inputs.a", true]])
  })

  it("stops an else if that waits after a condition that is false, and reads nothing after it in the if", () => {
    const result = asked(
      "{{ if .inputs.off }}1{{ else if .inputs.c }}2{{ else }}{{ .outputs.p.k }}{{ end }}",
      { ...known, ".inputs.c": "waiting" },
    )
    expect(result.waiting).toBe(true)
    expect(result.held).toEqual([
      [".inputs.off", true],
      [".inputs.c", true],
    ])
  })

  it("goes on past an if that waits, holding what the text after it reads", () => {
    const result = asked("{{ if .inputs.a }}x{{ end }}{{ .outputs.q.k }}", {
      ...known,
      ".inputs.a": "waiting",
    })
    expect(result.held).toEqual([
      [".inputs.a", true],
      [".outputs.q.k", false],
    ])
    expect(result.text).toBe("q")
  })

  it("holds the references of nested ifs only down the arms taken", () => {
    const nested =
      "{{ if .inputs.a }}{{ if .inputs.off }}{{ .inputs.b }}{{ else }}{{ .inputs.c }}{{ end }}{{ else }}{{ .outputs.p.k }}{{ end }}"
    expect(asked(nested, known).held).toEqual([
      [".inputs.a", true],
      [".inputs.off", true],
      [".inputs.c", false],
    ])
  })

  it("holds what an action Runbooks does not read names, as written and not deciding, in a template that is not strict", () => {
    const parsed = parseTemplate("{{ .inputs.a | upper }}", {
      names: "inputs",
      conditions: true,
      strict: false,
    })
    if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
    const result = evaluate(parsed.success, () => plain("x"), "show")
    expect(result.text).toBe("{{ .inputs.a | upper }}")
    expect(result.holds).toEqual([{ reference: { _tag: "Input", path: ["a"] }, decides: false }])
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

  it("are the same in longer texts of all of them, and of the marks they make", () => {
    const signs = [
      ..." {}\"'`\\/*-\n".split(""),
      "{{",
      "}}",
      "{{",
      "}}",
      "{{- ",
      " -}}",
      "/*",
      "*/",
    ]
    return holds(
      textOf(signs, 30),
      { runs: 25_000, size: 40, least: { closed: 4_000, unclosed: 6_000 } },
      (text) => {
        const spans = written(actionSpans(text))
        expect(spans).toBe(written(actionSpansByScanning(text)))
        return /^\d/.test(spans) ? "closed" : spans === "" ? undefined : "unclosed"
      },
    )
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

describe("what sourcesLookup gives for a read", () => {
  it("has no value for a list's item read by its index, which no template can name", () => {
    expect(evaluated("{{ .inputs.zones.0 }}", sources({ zones: ["a"] })).missing).toHaveLength(1)
  })

  const given = sources(
    { tags: { env: "prod" }, name: "Ada", flag: false },
    outputs({ built: { tag: "v1" } }),
  )
  const input = (...path: ReadonlyArray<string>) => ({ _tag: "Input", path }) as const
  const output = (block: string, key: string) =>
    ({ _tag: "Output", block: blockId(block), blockAsWritten: block, key }) as const
  const read = (
    reference: ReturnType<typeof input> | ReturnType<typeof output>,
    decides: boolean,
  ) => sourcesLookup(given)(reference, decides)
  const EMPTY = { value: "", sensitive: false }

  it("is the value of a field, a key of a map field or an output that has one, deciding or not", () => {
    for (const decides of [false, true]) {
      expect(read(input("name"), decides)).toEqual({ value: "Ada", sensitive: false })
      expect(read(input("flag"), decides)).toEqual({ value: false, sensitive: false })
      expect(read(input("tags", "env"), decides)).toEqual({ value: "prod", sensitive: false })
      expect(read(output("built", "tag"), decides)).toEqual({ value: "v1", sensitive: false })
    }
  })

  it("is empty for a deciding read of a map key a field lacks and of a key a block in the outputs lacks, and missing for a read that doesn't decide", () => {
    expect(read(input("tags", "team"), true)).toEqual(EMPTY)
    expect(read(input("name", "deeper"), true)).toEqual(EMPTY)
    expect(read(output("built", "other"), true)).toEqual(EMPTY)
    expect(read(input("tags", "team"), false)).toBe("missing")
    expect(read(input("name", "deeper"), false)).toBe("missing")
    expect(read(output("built", "other"), false)).toBe("missing")
  })

  it("is missing, deciding or not, for a field no form has", () => {
    for (const decides of [false, true]) {
      expect(read(input("gone"), decides)).toBe("missing")
      expect(read(input("gone", "key"), decides)).toBe("missing")
    }
  })

  it("waits for a deciding read of a block absent from the outputs, and is missing for a plain read of it", () => {
    expect(read(output("unbuilt", "tag"), true)).toBe("waiting")
    expect(read(output("unbuilt", "tag"), false)).toBe("missing")
  })

  it("takes else for a key a present block lacks, and waits for a pending field only when deciding", () => {
    const pending = { ...given, notDone: new Set(["name", "tags"]) }
    const readPending = (reference: ReturnType<typeof input>, decides: boolean) =>
      sourcesLookup(pending)(reference, decides)
    expect(read(output("built", "other"), true)).toEqual(EMPTY)
    expect(read(output("built", "other"), false)).toBe("missing")
    expect(readPending(input("name"), true)).toBe("waiting")
    expect(readPending(input("tags", "env"), true)).toBe("waiting")
    expect(readPending(input("name"), false)).toEqual({ value: "Ada", sensitive: false })
    expect(readPending(input("tags", "team"), false)).toBe("missing")
    expect(readPending(input("flag"), true)).toEqual({ value: false, sensitive: false })
  })

  it("makes an if on a missing map key take else in a run, and a plain read of it missing", () => {
    expect(rendered("{{ if .inputs.tags.team }}t{{ else }}no-t{{ end }}", given)).toBe("no-t")
    expect(rendered('{{ if eq .outputs.built.other "x" }}x{{ else }}not-x{{ end }}', given)).toBe(
      "not-x",
    )
    expect(evaluated("{{ .inputs.tags.team }}", given).missing).toHaveLength(1)
    expect(evaluated("{{ if .inputs.gone }}t{{ else }}no-t{{ end }}", given).missing).toHaveLength(
      1,
    )
  })

  it("makes an if on a block absent from the outputs wait, with no arm taken", () => {
    const waiting = evaluated("a{{ if .outputs.unbuilt.tag }}t{{ else }}no-t{{ end }}b", given)
    expect(waiting.waiting).toBe(true)
    expect(waiting.missing).toEqual([])
    expect(waiting.text).toBe("ab")
  })
})

describe("the rule for a read with no value", () => {
  const PRESENCES = ["done", "notDone", "none"] as const

  it("gives the value whenever there is one, unless a deciding read of what is not done waits", () => {
    for (const decides of [false, true]) {
      expect(decidedRead("v", "done", decides)).toEqual({ _tag: "Value", value: "v" })
      expect(decidedRead("v", "none", decides)).toEqual({ _tag: "Value", value: "v" })
      expect(decidedRead(false, "done", decides)).toEqual({ _tag: "Value", value: false })
      expect(decidedRead("", "done", decides)).toEqual({ _tag: "Value", value: "" })
    }
    expect(decidedRead("v", "notDone", false)).toEqual({ _tag: "Value", value: "v" })
    expect(decidedRead("v", "notDone", true)).toEqual({ _tag: "Waiting" })
  })

  it("gives, for no value, empty for a deciding read of what is done, waiting for what is not, and missing otherwise", () => {
    const table = PRESENCES.flatMap((at) =>
      [false, true].map((decides) => [at, decides, decidedRead(undefined, at, decides)._tag]),
    )
    expect(table).toEqual([
      ["done", false, "Missing"],
      ["done", true, "Empty"],
      ["notDone", false, "Missing"],
      ["notDone", true, "Waiting"],
      ["none", false, "Missing"],
      ["none", true, "Missing"],
    ])
  })
})
