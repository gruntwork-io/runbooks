import { describe, expect, it } from "bun:test"
import { Arbitrary, Redacted } from "effect"
import { withoutSensitiveValues } from "@runbooks/blocks-core/template"
import { redactSourceCredentials } from "../../remote-source.ts"
import { redactedUrl } from "../boilerplate/redactedUrl.ts"
import { stripUrlCredentials } from "../git/url.ts"
import { anyOf, between, holds, textOf } from "../../test-utils/holds.ts"
import {
  type Exemption,
  firstLeak,
  type Hidden,
  problemWith,
  RUN_LENGTH,
  SCRUBBER_EXEMPTIONS,
  SCRUBBERS,
  type ScrubberName,
  SPLIT_KINDS,
  splitsProblemWith,
  unknownExemptions,
} from "../../test-utils/secretLeaks.ts"
import { shrinkOnly } from "../../test-utils/shrinkOnly.ts"
import { quoted } from "./forge-failure.ts"
import { MIN_SECRET_LENGTH, redactor, redactSecrets } from "./redact.ts"

const CHECKED = [
  "redactSecrets",
  "redactSecretsPatterns",
  "quoted",
  "withoutSensitiveValues",
  "redactSourceCredentials",
  "stripUrlCredentials",
  "redactedUrl",
] as const satisfies ReadonlyArray<ScrubberName>

const SCRUBS: Record<(typeof CHECKED)[number], (hidden: Hidden) => string> = {
  redactSecrets: ({ text, token }) => redactSecrets(text, [token]),
  redactSecretsPatterns: ({ text }) => redactSecrets(text),
  quoted: ({ text, token }) => quoted(text, token),
  withoutSensitiveValues: ({ text, token }) =>
    withoutSensitiveValues(text, {
      values: new Map([["v", Redacted.make(token)]]),
      outputs: new Map(),
      sensitive: { values: new Set(["v"]), outputs: new Map() },
    }),
  redactSourceCredentials: ({ text }) => redactSourceCredentials(text),
  stripUrlCredentials: ({ text }) => stripUrlCredentials(text),
  redactedUrl: ({ text }) => redactedUrl(text),
}

const expectNone = (problem: string | undefined): void => {
  if (problem !== undefined) throw new Error(problem)
}

const MARK = "<redacted>"

const checkLeaks = (title: string, name: ScrubberName, scrub: (hidden: Hidden) => string) => {
  const { cases, splits } = SCRUBBERS[name]
  describe(title, () => {
    for (const hidden of cases)
      it(`leaves no run of a token that is ${hidden.how}`, () => {
        expectNone(problemWith(name, hidden, firstLeak(scrub(hidden), hidden.secrets)))
      })
    if (splits)
      for (const kind of SPLIT_KINDS)
        it(`leaves no run of a token split by ${kind.title}`, async () => {
          expectNone(
            await splitsProblemWith(name, kind, (hidden) =>
              firstLeak(scrub(hidden), hidden.secrets),
            ),
          )
        })
  })
}

for (const name of CHECKED) checkLeaks(name, name, SCRUBS[name])

checkLeaks("redactSecrets with the <redacted> mark", "redactSecrets", ({ text, token }) =>
  redactSecrets(text, [token], { mark: MARK }),
)

describe("redactSecrets with a mark", () => {
  const TOKEN = "Kx7aq2ZpkW9mR3tY"
  const marked = (text: string, values: ReadonlyArray<string>) =>
    redactSecrets(text, values, { mark: MARK })

  it("writes the mark it is given where it writes [REDACTED] with none", () => {
    expect(redactSecrets(`said ${TOKEN} end`, [TOKEN])).toBe("said [REDACTED] end")
    expect(marked(`said ${TOKEN} end`, [TOKEN])).toBe(`said ${MARK} end`)
    expect(marked(`${TOKEN} and ${TOKEN}`, [TOKEN])).toBe(`${MARK} and ${MARK}`)
  })

  it("writes a mark that holds replacement patterns as it is", () => {
    expect(redactSecrets(`said ${TOKEN} end`, [TOKEN], { mark: "$& $1 $$" })).toBe(
      "said $& $1 $$ end",
    )
  })

  it("finds a value in another case, inside a text", () => {
    expect(marked(`said ${TOKEN.toUpperCase()} end`, [TOKEN])).toBe(`said ${MARK} end`)
    expect(marked(`said ${TOKEN.toLowerCase()} end`, [TOKEN])).toBe(`said ${MARK} end`)
    expect(marked(`said ${TOKEN} end`, [TOKEN.toUpperCase()])).toBe(`said ${MARK} end`)
  })

  it("finds a value split by U+200B, in another case too, and takes the character out with it", () => {
    const split = `${TOKEN.slice(0, 7).toUpperCase()}\u200b${TOKEN.slice(7).toUpperCase()}`
    expect(marked(`said ${split} end`, [TOKEN])).toBe(`said ${MARK} end`)
    expect(marked(`said ${TOKEN.slice(0, 7)}\u200b${TOKEN.slice(7)} end`, [TOKEN])).toBe(
      `said ${MARK} end`,
    )
  })

  it("finds a value that holds regular expression characters only as it is written", () => {
    const value = "a.b*c+d?e(f)[g]h|i^j$k{l}m\\n"
    expect(marked(`said ${value} end`, [value])).toBe(`said ${MARK} end`)
    expect(marked("said aXb*c+d?e(f)[g]h|i^j$k{l}m\\n end", [value])).toBe(
      "said aXb*c+d?e(f)[g]h|i^j$k{l}m\\n end",
    )
    expect(marked("said aaaaaaaa end", ["a+a+a+a+"])).toBe("said aaaaaaaa end")
  })

  it("replaces the longer of two values that overlap, whichever is given first", () => {
    const short = "abcdefgh"
    const long = "abcdefghijkl"
    for (const values of [
      [short, long],
      [long, short],
    ])
      expect(marked(`x ${long} y ${short} z`, values)).toBe(`x ${MARK} y ${MARK} z`)
    expect(marked(`x zzabcdefghijkl y`, [short, "defghijkl"])).toBe(`x zz${MARK} y`)
  })

  it("replaces a value of fewer than 8 characters where it is the whole text, with the space around it kept", () => {
    expect(marked("us", ["us"])).toBe(MARK)
    expect(marked(" US ", ["us"])).toBe(` ${MARK} `)
    expect(marked("\tUs\n", ["US"])).toBe(`\t${MARK}\n`)
  })

  it("takes no value that is empty or only space, and a short one after its trim", () => {
    expect(marked(" us ", [" us "])).toBe(` ${MARK} `)
    expect(marked("say us", ["", " ", "\n"])).toBe("say us")
  })
})

describe("a text made of values, their parts and what splits them", () => {
  const value = anyOf(
    Arbitrary.map(
      Arbitrary.all([textOf(["a", "b", "1", "-"], 4, 1), between(2, 4)]),
      ([part, times]) => part.repeat(times).padEnd(MIN_SECRET_LENGTH, part),
    ),
    textOf(["a", "b", "A", "1", "-", "]", "."], 12, MIN_SECRET_LENGTH),
  )
  const scenes = Arbitrary.flatMap(
    Arbitrary.array(value, { minLength: 1, maxLength: 2 }),
    (values) => {
      const [first = ""] = values
      const pieces = [first.slice(0, 3), first.slice(3), first.toUpperCase()]
      const parts = ["x", ...values, ...values, ...pieces, " ", "\u200b"]
      return Arbitrary.map(textOf(parts, 8, 1), (text) => ({ values, text }))
    },
  )

  const without = (text: string, values: ReadonlyArray<string>) => {
    const hidden = Array.from({ length: text.length }, () => false)
    let overlap = false
    for (const each of new Set(values))
      for (let at = text.indexOf(each); at >= 0; at = text.indexOf(each, at + 1)) {
        overlap ||= hidden.slice(at, at + each.length).includes(true)
        hidden.fill(true, at, at + each.length)
      }
    const kind = overlap ? "overlapping" : hidden.includes(true) ? "apart" : undefined
    return {
      left: text
        .split("")
        .filter((_, at) => !hidden[at])
        .join(""),
      kind,
    } as const
  }
  const tries = { runs: 2_000, size: 30, least: { overlapping: 300, apart: 500 } }

  it("loses each character of every occurrence to a redactor, whatever its case and what splits it, and no other", () =>
    holds(scenes, tries, ({ values, text }) => {
      const plain = text.replaceAll("\u200b", "").toLowerCase()
      const { left, kind } = without(
        plain,
        values.map((each) => each.toLowerCase()),
      )
      const redact = redactor(values, { mark: "", valuesOnly: true })
      expect(redact(text).replaceAll("\u200b", "").toLowerCase()).toBe(left)
      return kind
    }))

  it("loses each character of every occurrence to withoutSensitiveValues, and no other", () =>
    holds(scenes, tries, ({ values, text }) => {
      const { left, kind } = without(text, values)
      const names = values.map((_, at) => `v${at}`)
      const shown = withoutSensitiveValues(text, {
        values: new Map(values.map((each, at) => [`v${at}`, Redacted.make(each)])),
        outputs: new Map(),
        sensitive: { values: new Set(names), outputs: new Map() },
      })
      expect(shown.replaceAll(MARK, "")).toBe(left)
      return kind
    }))
})

describe("a value that a host wraps over its remote: lines", () => {
  const breaks = [
    "\nremote: ",
    "        \nremote:   ",
    "\r\nremote:",
    "        \r\nremote: \nremote: ",
  ]
  const scenes = Arbitrary.map(
    Arbitrary.all([
      textOf(["a", "b", "1", "-", "."], 20, MIN_SECRET_LENGTH),
      Arbitrary.array(Arbitrary.all([between(1, 19), between(0, 3)]), {
        minLength: 0,
        maxLength: 4,
      }),
    ]),
    ([value, cuts]) => {
      const at = new Map(
        cuts
          .filter(([where]) => where < value.length)
          .map(([where, which]) => [where, breaks[which] ?? ""]),
      )
      const wrapped = value
        .split("")
        .map((character, index) => (at.get(index) ?? "") + character)
        .join("")
      return { value, pieces: at.size + 1, wrapped }
    },
  )
  const tries = { runs: 2_000, size: 30, least: { whole: 100, two: 300, more: 300 } }

  it("is hidden whole, wherever it is cut", () =>
    holds(scenes, tries, ({ value, pieces, wrapped }) => {
      const redact = redactor([value], { valuesOnly: true })
      expect(redact(`remote: said [${wrapped}] end\nremote: next`)).toBe(
        "remote: said [[REDACTED]] end\nremote: next",
      )
      return pieces === 1 ? "whole" : pieces === 2 ? "two" : "more"
    }))
})

describe("the leak check", () => {
  const token = "Kx7aq2ZpkW9mR3tY2vLb8NcD4hQ"
  const pieces = (separator: string) => token.match(/.{1,5}/g)?.join(separator) ?? ""
  const everyByte = (text: string) =>
    Array.from(
      new TextEncoder().encode(text),
      (byte) => `%${byte.toString(16).padStart(2, "0")}`,
    ).join("")

  it("sees a run of 8 characters as it is, and not one of 7", () => {
    expect(firstLeak(`the host said: ${token.slice(5, 13)} (end)`, [token])?.run).toBe(
      token.slice(5, 13),
    )
    expect(firstLeak(`the host said: ${token.slice(5, 12)} (end)`, [token])).toBeUndefined()
  })

  it("sees a run once whitespace is taken out", () => {
    expect(firstLeak(`said ${pieces(" ")} end`, [token])?.seenWhen).toContain("whitespace")
    expect(firstLeak(`said ${pieces("\r\n")} end`, [token])?.seenWhen).toContain("whitespace")
  })

  it("sees a run once the characters a reader doesn't see are taken out", () => {
    const soft = String.fromCodePoint(0xad)
    expect(firstLeak(`said ${pieces(soft)} end`, [token])?.seenWhen).toContain(
      "a reader doesn't see",
    )
  })

  it("sees a run once it is percent-decoded, and reads what can't be decoded as it is", () => {
    expect(firstLeak(`said ${everyByte(token)} end`, [token])?.seenWhen).toContain(
      "percent-decoded",
    )
    expect(firstLeak(`said 100% ${everyByte(token)} end`, [token])).toBeUndefined()
  })

  it("sees a run of the encoded form of a secret when it is given one", () => {
    const encoded = btoa(token)
    expect(firstLeak(`said ${encoded} end`, [token, encoded])?.run).toBe(encoded.slice(0, 8))
    expect(firstLeak(`said ${encoded} end`, [token])).toBeUndefined()
  })
})

describe("the exemptions' bookkeeping", () => {
  const exempt = (...transforms: string[]): ReadonlyArray<Exemption> =>
    transforms.map((transform) => ({ scrubber: "quoted", transform, reason: "a reason" }))
  const hidden = (name: string): Hidden => ({
    name,
    how: "written whole",
    token: "Kx7aq2ZpkW9mR3tY2vLb8NcD4hQ",
    text: "",
    secrets: [],
  })
  const leak = { run: "Kx7aq2Zp", seenWhen: "" }

  it("fails a leak with no entry, naming the scrubber, its file, the run and the fix", () => {
    const problem = problemWith("quoted", hidden("whole"), leak, [])
    expect(problem).toContain("quoted (packages/core/src/domain/vcs/forge-failure.ts)")
    expect(problem).toContain("'Kx7aq2Zp'")
    expect(problem).toContain("when the token is written whole")
    expect(problem).toContain("make quoted leave out words")
    expect(problem).not.toContain("exempt")
  })

  it("passes a leak with an entry, and fails an entry whose case passes", () => {
    expect(problemWith("quoted", hidden("whole"), leak, exempt("whole"))).toBeUndefined()
    expect(problemWith("quoted", hidden("whole"), undefined, exempt("whole"))).toBe(
      "remove this entry from SCRUBBER_EXEMPTIONS: quoted × whole now passes",
    )
    expect(problemWith("quoted", hidden("whole"), undefined, [])).toBeUndefined()
  })

  const kindNamed = (name: string) => {
    const found = SPLIT_KINDS.find((kind) => kind.name === name)
    if (found === undefined) throw new Error(`no kind of split is called ${name}`)
    return found
  }

  it("splits by each whitespace, control, format and other invisible character, each in one kind, and by no surrogate", async () => {
    const tried = new Map<string, string[]>()
    for (const kind of SPLIT_KINDS) {
      const names: string[] = []
      await splitsProblemWith("quoted", kind, (split) => {
        names.push(split.name)
        return undefined
      })
      tried.set(kind.name, names)
    }
    const kinds = {
      "whitespace character": [
        "U+0009",
        "U+000A",
        "U+000B",
        "U+0020",
        "U+00A0",
        "U+2028",
        "U+3000",
        "U+FEFF",
      ],
      "control character": ["U+0000", "U+0008", "U+000E", "U+001B", "U+007F", "U+009F"],
      "format character": ["U+00AD", "U+200B", "U+202E", "U+E0041"],
      "other invisible character": ["U+034F", "U+3164", "U+2800"],
    }
    for (const [kind, codePoints] of Object.entries(kinds))
      for (const codePoint of codePoints) expect(tried.get(kind)).toContain(`${kind} ${codePoint}`)
    const everyName = [...tried.values()].flat()
    expect(new Set(everyName.map((name) => name.split(" ").at(-1))).size).toBe(everyName.length)
    expect(everyName.some((name) => /U\+D[89A-F][0-9A-F]{2}$/.test(name))).toBe(false)
    expect(everyName).not.toContain("control character U+0020")
    expect(tried.get("whitespace character")).toHaveLength(25)
  })

  it("fails the characters that leak with no entry, naming them and their kind", async () => {
    const problem = await splitsProblemWith(
      "quoted",
      kindNamed("format character"),
      (split) => (/U\+(00AD|200B)$/.test(split.name) ? leak : undefined),
      [],
    )
    expect(problem).toContain("split by U+00AD, U+200B (format characters)")
    expect(problem).toContain("make quoted leave out words")
  })

  it("passes the characters that leak with an entry each, or one for every character of the kind", async () => {
    const format = kindNamed("format character")
    const leaks = (split: Hidden) => (split.name.endsWith("U+00AD") ? leak : undefined)
    expect(
      await splitsProblemWith("quoted", format, leaks, exempt("format character U+00AD")),
    ).toBeUndefined()
    expect(
      await splitsProblemWith("quoted", format, leaks, exempt("every format character")),
    ).toContain(
      "remove this entry from SCRUBBER_EXEMPTIONS: quoted × every format character now passes for U+",
    )
    expect(
      await splitsProblemWith("quoted", format, () => leak, exempt("every format character")),
    ).toBeUndefined()
  })

  it("does not take an entry for one kind as an entry for another", async () => {
    expect(
      await splitsProblemWith(
        "quoted",
        kindNamed("control character"),
        () => leak,
        exempt("every format character"),
      ),
    ).toContain("split by U+0000")
  })

  it("fails an entry for a character that leaks nothing", async () => {
    expect(
      await splitsProblemWith(
        "quoted",
        kindNamed("control character"),
        () => undefined,
        exempt("control character U+001B"),
      ),
    ).toBe(
      "remove this entry from SCRUBBER_EXEMPTIONS: quoted × control character U+001B now passes",
    )
  })

  it("finds an entry for a form that is not checked", () => {
    expect(
      unknownExemptions([
        ...exempt("whole", "format character U+00AD", "every control character"),
        { scrubber: "redactSourceCredentials", transform: "every control character", reason: "x" },
        { scrubber: "quoted", transform: "base65", reason: "x" },
        { scrubber: "quoted", transform: "format character U+D800", reason: "x" },
        { scrubber: "quoted", transform: "control character U+00AD", reason: "x" },
        { scrubber: "quoted", transform: "invisible U+00AD", reason: "x" },
      ]),
    ).toEqual([
      "redactSourceCredentials × every control character",
      "quoted × base65",
      "quoted × format character U+D800",
      "quoted × control character U+00AD",
      "quoted × invisible U+00AD",
    ])
  })
})

describe("SCRUBBER_EXEMPTIONS", () => {
  it("names only scrubbers and forms of a token that are checked, each with its reason", () => {
    expect(unknownExemptions()).toEqual([])
    expect(SCRUBBER_EXEMPTIONS.filter(({ reason }) => reason.trim() === "")).toEqual([])
  })

  it("only shrinks", () => {
    shrinkOnly(SCRUBBER_EXEMPTIONS, 49)
  })
})

describe("the run of a token that is a leak", () => {
  it("is 8 characters, whatever MIN_SECRET_LENGTH is", () => {
    expect(RUN_LENGTH).toBe(8)
  })
})
