import { describe, expect, it } from "bun:test"
import { Redacted } from "effect"
import { withoutValues } from "@runbooks/blocks-core/template"
import { redactSourceCredentials } from "../../remote-source.ts"
import {
  type Exemption,
  firstLeak,
  type Hidden,
  problemWith,
  SCRUBBER_EXEMPTIONS,
  SCRUBBERS,
  type ScrubberName,
  splitsProblemWith,
  unknownExemptions,
} from "../../test-utils/secretLeaks.ts"
import { quoted } from "./forge-failure.ts"
import { redactSecrets } from "./redact.ts"

// A secret a scrubber is told of leaves no run of 8 of its characters in
// what it returns, however a host's sentence holds it: whole, split, encoded,
// or in a URL or a header. What each scrubber lets through today is listed,
// with its reason, in SCRUBBER_EXEMPTIONS (test-utils/secretLeaks.ts); the
// git credential provider's sign-in errors are in gitAuth/failureText.test.ts.

/** The scrubbers this file checks: the git credential provider's failure text is in gitAuth/failureText.test.ts. */
const CHECKED = [
  "redactSecrets",
  "redactSecretsPatterns",
  "quoted",
  "withoutValues",
  "redactSourceCredentials",
] as const satisfies ReadonlyArray<ScrubberName>

/** Each of them, given a form of the token as a host's sentence holds it. */
const SCRUBS: Record<(typeof CHECKED)[number], (hidden: Hidden) => string> = {
  redactSecrets: ({ text, token }) => redactSecrets(text, [token]),
  redactSecretsPatterns: ({ text }) => redactSecrets(text),
  quoted: ({ text, token }) => quoted(text, token),
  withoutValues: ({ text, token }) =>
    withoutValues(text, new Map([["v", Redacted.make(token)]]), new Map()),
  redactSourceCredentials: ({ text }) => redactSourceCredentials(text),
}

/** Fail with `problem`, if there is one: its message is the fix to make. */
const expectNone = (problem: string | undefined): void => {
  if (problem !== undefined) throw new Error(problem)
}

for (const name of CHECKED) {
  const scrub = SCRUBS[name]
  const { cases, splits } = SCRUBBERS[name]
  describe(name, () => {
    for (const hidden of cases)
      it(`leaves no run of a token that is ${hidden.how}`, () => {
        expectNone(problemWith(name, hidden, firstLeak(scrub(hidden), hidden.secrets)))
      })
    if (splits)
      it("leaves no run of a token split by a character a reader doesn't see", async () => {
        expectNone(
          await splitsProblemWith(name, (hidden) => firstLeak(scrub(hidden), hidden.secrets)),
        )
      })
  })
}

describe("the leak check", () => {
  const token = "Kx7aq2ZpkW9mR3tY2vLb8NcD4hQ"
  /** `token` in pieces of 5 characters, none of 8, joined by `separator`. */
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

  it("tries each character a reader doesn't see, and no surrogate", async () => {
    const tried: string[] = []
    await splitsProblemWith("quoted", (split) => {
      tried.push(split.name)
      return undefined
    })
    for (const name of ["U+00AD", "U+200B", "U+202E", "U+001B", "U+E0041"])
      expect(tried).toContain(`invisible ${name}`)
    expect(tried).not.toContain("invisible U+0041")
    expect(tried).not.toContain("invisible U+0009")
    expect(tried.some((name) => /U\+D[89A-F][0-9A-F]{2}$/.test(name))).toBe(false)
  })

  it("fails the characters that leak with no entry, naming them", async () => {
    const problem = await splitsProblemWith(
      "quoted",
      (split) => (/U\+(00AD|200B)$/.test(split.name) ? leak : undefined),
      [],
    )
    expect(problem).toContain("split by U+00AD, U+200B")
    expect(problem).toContain("make quoted leave out words")
  })

  it("passes the characters that leak with an entry each, or one for every split", async () => {
    const leaks = (split: Hidden) => (split.name.endsWith("U+00AD") ? leak : undefined)
    expect(await splitsProblemWith("quoted", leaks, exempt("invisible U+00AD"))).toBeUndefined()
    expect(await splitsProblemWith("quoted", leaks, exempt("every invisible split"))).toContain(
      "remove this entry from SCRUBBER_EXEMPTIONS: quoted × every invisible split now passes for U+0000",
    )
    expect(await splitsProblemWith("quoted", () => leak, exempt("every invisible split"))).toBe(
      undefined,
    )
  })

  it("fails an entry for a character that leaks nothing", async () => {
    expect(await splitsProblemWith("quoted", () => undefined, exempt("invisible U+001B"))).toBe(
      "remove this entry from SCRUBBER_EXEMPTIONS: quoted × invisible U+001B now passes",
    )
  })

  it("finds an entry for a form that is not checked", () => {
    expect(
      unknownExemptions([
        ...exempt("whole", "invisible U+00AD", "every invisible split"),
        { scrubber: "redactSourceCredentials", transform: "every invisible split", reason: "x" },
        { scrubber: "quoted", transform: "base65", reason: "x" },
        { scrubber: "quoted", transform: "invisible U+D800", reason: "x" },
      ]),
    ).toEqual([
      "redactSourceCredentials × every invisible split",
      "quoted × base65",
      "quoted × invisible U+D800",
    ])
  })
})

describe("SCRUBBER_EXEMPTIONS", () => {
  it("names only scrubbers and forms of a token that are checked, each with its reason", () => {
    expect(unknownExemptions()).toEqual([])
    expect(SCRUBBER_EXEMPTIONS.filter(({ reason }) => reason.trim() === "")).toEqual([])
  })
})
