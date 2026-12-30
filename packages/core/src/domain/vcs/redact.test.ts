import { describe, it, expect, afterEach } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { SCRUBBERS } from "../../test-utils/secretLeaks.ts"
import {
  holdsInvisibleCharacter,
  INVISIBLE_CHARACTER,
  markedInvisible,
} from "../../document/invisible.ts"
import {
  clearRegisteredSecrets,
  redactor,
  redactSecrets,
  registerSecret,
  SECRET_ENDINGS,
  SECRET_WORDS,
  secretValues,
  SPLITTING_RUN,
} from "./redact.ts"

afterEach(() => {
  clearRegisteredSecrets()
})

describe("redactSecrets — shape regexes", () => {
  it.each([
    ["ghp_" + "a".repeat(36), "classic PAT"],
    ["gho_" + "b".repeat(36), "oauth token"],
    ["ghu_" + "c".repeat(36), "user-to-server"],
    ["ghs_" + "d".repeat(36), "installation token"],
    ["ghr_" + "e".repeat(36), "refresh token"],
    ["github_pat_" + "f".repeat(60), "fine-grained PAT"],
    ["glpat-" + "g".repeat(20), "gitlab PAT"],
  ])("redacts %s (%s)", (token) => {
    const result = redactSecrets(`validation failed for token ${token} on host x`)
    expect(result).not.toContain(token)
    expect(result).toContain("[REDACTED]")
  })

  it("scrubs git URL credentials (x-access-token / oauth2)", () => {
    expect(
      redactSecrets(
        "fatal: unable to access 'https://x-access-token:supersecret123@github.com/o/r.git/'",
      ),
    ).toBe("fatal: unable to access 'https://[REDACTED]@github.com/o/r.git/'")
    expect(redactSecrets("cloning https://oauth2:tok_abcdef@gitlab.com/g/p.git")).toBe(
      "cloning https://[REDACTED]@gitlab.com/g/p.git",
    )
  })

  it.each([
    [
      "git:hunter2hunter2@github.com: Permission denied (publickey).",
      "[REDACTED]@github.com: Permission denied (publickey).",
    ],
    [
      "fatal: unable to look up me:hunter2hunter2@git.example.com (port 9418) (unknown host)",
      "fatal: unable to look up [REDACTED]@git.example.com (port 9418) (unknown host)",
    ],
    [
      "me@corp.example:hunter2hunter2@127.0.0.1: Permission denied (publickey).",
      "[REDACTED]@127.0.0.1: Permission denied (publickey).",
    ],
    [
      ":hunter2hunter2@127.0.0.1: Permission denied (publickey).",
      "[REDACTED]@127.0.0.1: Permission denied (publickey).",
    ],
  ])("redacts the password of a login that no scheme precedes: %s", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })

  it.each([
    "error: could not open 'C:/Users/me/node_modules/@scope/pkg/index.js': Permission denied",
  ])("leaves a path as it is: %s", (text) => {
    expect(redactSecrets(text)).toBe(text)
  })

  it("leaves non-secret text untouched", () => {
    const text =
      "authentication required for github.com/org/repo: set GITHUB_TOKEN, or run 'gh auth login'"
    expect(redactSecrets(text)).toBe(text)
  })
})

const HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["Authorization: Bearer fakeopaque0042", "Authorization: Bearer [REDACTED]"],
  ["> authorization: basic eC1hY2Nlc3MtdG9rZW46ZmFrZQ==", "> authorization: basic [REDACTED]"],
  ["Proxy-Authorization: Basic dXNlcjpmYWtl", "Proxy-Authorization: Basic [REDACTED]"],
  ['{"Authorization":"token fakeopaque0042"}', '{"Authorization":"token [REDACTED]"}'],
  ["{'authorization': 'fakeopaque0042', 'x': 1}", "{'authorization': '[REDACTED]', 'x': 1}"],
  ["authorization=fakeopaque0042; path=/", "authorization=[REDACTED]; path=/"],
  [
    '{"Authorization": ["Basic eC1hY2Nlc3MtdG9rZW46ZmFrZQ=="]}',
    '{"Authorization": ["Basic [REDACTED]"]}',
  ],
  ['"authorization": [ "fakeopaque0042" ]', '"authorization": [ "[REDACTED]" ]'],
  ["authorization: [fakeopaque0042]", "authorization: [[REDACTED]]"],
]

describe("redactSecrets: an Authorization header's credentials", () => {
  it.each(HEADERS)("redacts %s", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })

  it("leaves the word alone where no header's value follows it", () => {
    const text = "the authorization failed: 401 Unauthorized"
    expect(redactSecrets(text)).toBe(text)
  })
})

describe("redactSecrets: a secret split by a format character", () => {
  const RLO = "\u202E"
  const ZWSP = "\u200B"

  it.each([
    ["after Authorization:", `Author${ZWSP}ization: Bearer fakeopaque0042`, ["fakeopaque0042"]],
    ["after its scheme", `Authorization: Bearer${RLO} fakeopaque0042`, ["fakeopaque0042"]],
    [
      "inside ghp_",
      `ghp_${"a".repeat(18)}${RLO}${"b".repeat(18)}`,
      ["a".repeat(18), "b".repeat(18)],
    ],
    ["after token=", `GET /api?token=fake${RLO}opaque0042&page=2`, ["fake", "opaque0042"]],
    [
      "in a generic URL's password",
      `https://user:fake${ZWSP}pass0042@example.com/x`,
      ["fake", "pass0042"],
    ],
  ])("redacts one %s", (_, text, halves) => {
    const redacted = redactSecrets(text)
    expect(redacted).toContain("[REDACTED]")
    for (const half of halves) expect(redacted).not.toContain(half)
  })

  it("keeps each format character outside a secret, which its mark shows", () => {
    const text = `${RLO}Author${ZWSP}ization: Bearer fake${ZWSP}opaque0042 ${ZWSP}done`
    expect(markedInvisible(redactSecrets(text))).toBe(
      "[U+202E]Author[U+200B]ization: Bearer [REDACTED] [U+200B]done",
    )
  })

  it("redacts a passed value the text splits", () => {
    expect(redactSecrets(`used fake-${ZWSP}value-0001`, ["fake-value-0001"])).toBe(
      "used [REDACTED]",
    )
  })

  it("redacts a token split at every character, after a long text", () => {
    const before = "word ".repeat(20_000)
    const text = `${before}${RLO}ghp_${`a${ZWSP}`.repeat(40)} end`
    expect(redactSecrets(text)).toBe(`${before}${RLO}[REDACTED]${ZWSP} end`)
  })
})

describe("redactSecrets: a token split by one invisible character", () => {
  const FIRST = "a".repeat(18)
  const SECOND = "b".repeat(18)

  it.each([
    ["a zero-width space", 0x200b],
    ["a zero-width joiner", 0x200d],
    ["the emoji colour selector", 0xfe0f],
    ["the combining grapheme joiner", 0x034f],
    ["the Hangul filler", 0x3164],
    ["a text variation selector", 0xfe0e],
    ["NUL", 0x00],
    ["backspace", 0x08],
    ["a supplementary variation selector", 0xe0100],
    ["an unassigned default-ignorable code point", 0x2065],
    ["the blank Braille pattern", 0x2800],
    ["the line separator", 0x2028],
    ["the paragraph separator", 0x2029],
  ])("redacts ghp_ split by %s", (_, codePoint) => {
    const split = `ghp_${FIRST}${String.fromCodePoint(codePoint)}${SECOND}`
    expect(redactSecrets(`token ${split} end`)).toBe("token [REDACTED] end")
  })
})

describe("redactSecrets: a joiner in an emoji sequence", () => {
  it("is looked past, as the one that joins nothing is", () => {
    const joiner = String.fromCodePoint(0x200d)
    const family = String.fromCodePoint(0x1f468, 0x1f469, 0x1f467)
    const split = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
    const faces = String.fromCodePoint(0x1f600, 0x200d, 0x1f600)
    expect(INVISIBLE_CHARACTER.test(joiner)).toBe(true)
    expect([holdsInvisibleCharacter(split), holdsInvisibleCharacter(faces)]).toEqual([false, true])
    expect(redactSecrets(`used fake-${split}-value-0001 end`, [`fake-${family}-value-0001`])).toBe(
      "used [REDACTED] end",
    )
    expect(
      redactSecrets(`used fake-${faces}-value-0001 end`, [
        `fake-${faces.replace(joiner, "")}-value-0001`,
      ]),
    ).toBe("used [REDACTED] end")
  })
})

describe("what redaction looks past and what the window marks", () => {
  it("are one set of characters, but ESC", () => {
    const marked = INVISIBLE_CHARACTER
    const looked = new RegExp(SPLITTING_RUN.source, "u")
    const onlyMarked: number[] = []
    const onlyLooked: number[] = []
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
      const character = String.fromCodePoint(codePoint)
      if (marked.test(character) && !looked.test(character)) onlyMarked.push(codePoint)
      if (looked.test(character) && !marked.test(character)) onlyLooked.push(codePoint)
    }
    expect({ onlyMarked, onlyLooked }).toEqual({ onlyMarked: [0x1b], onlyLooked: [] })
  })
})

const PARAMETERS: ReadonlyArray<readonly [string, string]> = [
  ["GET /api?token=fakeopaque0042&page=2", "GET /api?token=[REDACTED]&page=2"],
  ["private_token=fakeopaque0042 sent", "private_token=[REDACTED] sent"],
  ["https://user:fakepass0042@example.com/x", "https://[REDACTED]@example.com/x"],
  ["ssh://deploy:fakepass0042@example.com:22/r", "ssh://[REDACTED]@example.com:22/r"],
]

const TOKEN_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["x-token=fakeopaque0042", "x-token=[REDACTED]"],
  ["impersonated_token=fakeopaque0042", "impersonated_token=[REDACTED]"],
  ["TOKEN=fakeopaque0042", "TOKEN=[REDACTED]"],
]

describe("redactSecrets: a token parameter and a URL's password", () => {
  it.each(PARAMETERS)("redacts %s", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })

  it.each(TOKEN_NAMES)("redacts %s, a name that ends in the word token", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })

  it.each([
    "https://registry.npmjs.org:443/@scope/pkg",
    "git@github.com:org/repo.git",
    "the token is fine",
    "a:b@c",
    "mail me at user:name@example.com",
    "mytoken=fakeopaque0042",
    "tokens=fakeopaque0042",
    "token_count=12",
    "FAKESECRET1234",
  ])("leaves %s alone", (text) => {
    expect(redactSecrets(text)).toBe(text)
  })
})

describe("redactSecrets: the login in git's question for a password", () => {
  const asked = (login: string) =>
    `fatal: could not read Password for 'https://${login}@example.com': terminal prompts disabled`

  it.each(["git", "alice", "oauth2", "x-access-token", "alice-smith", "gruntwork-io", "ab12cd3"])(
    "leaves %s readable",
    (login) => {
      expect(redactSecrets(asked(login))).toBe(asked(login))
    },
  )

  it.each([
    "AliceSmith",
    "alice%40corp.example",
    "ab12cd34",
    "0123456789abcdef0123456789abcdef01234567",
    "Kx7aq2ZpkW9mR3tY2vLb",
    "Kx7%2Fq%2BZpW9mR3tY2vLb",
    "Kx7/q+Zp=W9m'R3:t@Y2vLb",
  ])("hides %s", (login) => {
    expect(redactSecrets(asked(login))).toBe(asked("[REDACTED]"))
  })

  it("leaves an address that a server sends of itself as it is", () => {
    const said = "remote: see https://mirror-user@mirror.example/o/r.git"
    expect(redactSecrets(said)).toBe(said)
  })
})

describe("redactSecrets: a value wrapped over remote: lines", () => {
  it("leaves a value under 8 characters as it is", () => {
    expect(redactSecrets("remote: us\nremote: er", ["user"])).toBe("remote: us\nremote: er")
  })
})

const COLOURED: ReadonlyArray<readonly [string, string]> = [
  ["\x1b[1mtoken=fakeopaque0042", "\x1b[1mtoken=[REDACTED]"],
  ["\x1b[38:5:1mtoken=fakeopaque0042", "\x1b[38:5:1mtoken=[REDACTED]"],
  ["\x1b[0;31mtoken=fakeopaque0042\x1b[0m", "\x1b[0;31mtoken=[REDACTED]\x1b[0m"],
  ["GET /api?token=fakeopaque0042\x1b[0m done", "GET /api?token=[REDACTED]\x1b[0m done"],
  [
    "\x1b[33mAuthorization: Bearer fakeopaque0042\x1b[0m",
    "\x1b[33mAuthorization: Bearer [REDACTED]\x1b[0m",
  ],
  ["\x1b[31m" + "ghp_" + "a".repeat(36) + "\x1b[0m", "\x1b[31m[REDACTED]\x1b[0m"],
]

describe("redactSecrets: ANSI colour around a value", () => {
  it.each(COLOURED)("redacts the value in %j and keeps the sequences", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })
})

describe("redactSecrets: an invisible character just before ESC, a tab or a line break", () => {
  it.each([
    ["token=fakeopaque0042\u200b\x1b[0m done", "\x1b[0m done"],
    ["token=fakeopaque0042\u200b\nnextword", "\nnextword"],
    ["token=fakeopaque0042\u200b\tnextword", "\tnextword"],
    ["token=fakeopaque0042\u3164\r\nnextword", "\r\nnextword"],
  ])("redacts the value in %j and keeps what follows", (text, kept) => {
    const redacted = redactSecrets(text)
    expect(redacted).not.toContain("fakeopaque0042")
    expect(redacted.slice(redacted.length - kept.length)).toBe(kept)
  })
})

describe("redactSecrets: a text redacted before", () => {
  it("is the same redacted again", () => {
    const cases = [
      ...[...HEADERS, ...PARAMETERS, ...TOKEN_NAMES, ...COLOURED].map(([text]) => ({
        text,
        secrets: [],
      })),
      ...SCRUBBERS.redactSecrets.cases,
    ]
    const changed = cases.flatMap(({ text, secrets }) => {
      const once = redactSecrets(text, secrets)
      const twice = redactSecrets(once, secrets)
      return twice === once ? [] : [{ once, twice }]
    })
    expect(changed).toEqual([])
  })

  it("is the same redacted again, whatever stands around a header's value", () => {
    const parts = [
      "authorization",
      ":",
      "[",
      "]",
      "[REDACTED]",
      "[redacted]",
      "[REDACTED",
      '"',
      " ",
      "\n",
      "Basic ",
      "fakeopaque0042",
    ]
    const changed: string[] = []
    let texts = ["authorization:"]
    for (let length = 1; length <= 4; length++) {
      texts = texts.flatMap((before) => parts.map((part) => before + part))
      for (const text of texts) {
        const once = redactSecrets(text)
        if (redactSecrets(once) !== once) changed.push(text)
      }
    }
    expect(changed).toEqual([])
  })

  it.each([
    ["Authorization: [REDACTED fakeopaque0042]", "Authorization: [REDACTED [REDACTED]]"],
    ["Authorization: [REDACTEDfakeopaque0042]", "Authorization: [[REDACTED]]"],
    [
      "Authorization: [REDACTED], token=fakeopaque0042",
      "Authorization: [REDACTED], token=[REDACTED]",
    ],
  ])("takes only a whole [REDACTED] for a hidden value: %s", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })

  it("still redacts a header right after one that is redacted already", () => {
    for (const between of ["", "]", " ", ",", '"', "\n", "\u001b[0m"])
      for (const value of ["[REDACTED]", "Basic [REDACTED]", "[[REDACTED]]", "[redacted]"])
        expect(
          redactSecrets(`Authorization: ${value}${between}Authorization: Bearer fakeopaque0042`),
        ).toEndWith("Authorization: Bearer [REDACTED]")
  })
})

describe("redactSecrets — exact-match registry", () => {
  it("redacts GitLab's unprefixed 64-hex OAuth tokens once registered — the only safe way", () => {
    const oauthToken = "9".repeat(32) + "a".repeat(32)
    expect(redactSecrets(`using ${oauthToken}`)).toContain(oauthToken)
    registerSecret(oauthToken)
    expect(redactSecrets(`using ${oauthToken}`)).toBe("using [REDACTED]")
  })

  it("redacts every occurrence of a registered value", () => {
    registerSecret("sekret-value-123")
    expect(redactSecrets("a sekret-value-123 b sekret-value-123 c")).toBe(
      "a [REDACTED] b [REDACTED] c",
    )
  })

  it("ignores degenerate short values (cannot redact everything)", () => {
    registerSecret("ab")
    registerSecret(undefined)
    expect(redactSecrets("ab is fine")).toBe("ab is fine")
  })
})

describe("redactSecrets: the values a caller passes", () => {
  it("redacts every occurrence of each value passed in", () => {
    expect(
      redactSecrets("used fake-value-0001, then fake-value-0002, then fake-value-0001", [
        "fake-value-0001",
        "fake-value-0002",
      ]),
    ).toBe("used [REDACTED], then [REDACTED], then [REDACTED]")
  })

  it("redacts a value of 8 characters and leaves one of 7", () => {
    expect(redactSecrets("eight: fake-008, seven: fake-07", ["fake-008", "fake-07"])).toBe(
      "eight: [REDACTED], seven: fake-07",
    )
  })

  // "secret-0" sits inside "fake-secret-0042": replaced first, it would leave "fake-" and "042".
  it.each([
    ["shorter first", ["secret-0", "fake-secret-0042"]],
    ["longer first", ["fake-secret-0042", "secret-0"]],
  ])("replaces a value that holds another whole, given %s", (_, values) => {
    expect(redactSecrets("token fake-secret-0042, part secret-0", values)).toBe(
      "token [REDACTED], part [REDACTED]",
    )
  })

  it("replaces a passed value that holds a registered one whole", () => {
    registerSecret("secret-0")
    expect(redactSecrets("token fake-secret-0042", ["fake-secret-0042"])).toBe("token [REDACTED]")
  })
})

describe("redactSecrets: a value that is not found as it is written", () => {
  it("masks a short value with a trailing newline inside a longer text", () => {
    expect(redactSecrets("said abc1234\nmore text", ["abc1234\n"])).not.toContain("abc1234")
  })

  it("masks a value ending in half of a surrogate pair where the text holds the whole pair, and one starting with the other half", () => {
    expect(redactSecrets("said abcdefgh\u{1F600} end", ["abcdefgh\ud83d"])).not.toContain(
      "abcdefgh",
    )
    expect(redactSecrets("said \u{1F600}abcdefgh end", ["\ude00abcdefgh"])).not.toContain(
      "abcdefgh",
    )
  })

  it("masks a value that is short once trimmed only as the whole text, and a value long once trimmed inside a text, with and without its space", () => {
    const spaced = `a${" ".repeat(7)}`
    expect(redactSecrets("a banana and a cat", [spaced])).toBe("a banana and a cat")
    expect(redactSecrets("a", [spaced])).toBe("[REDACTED]")
    expect(redactSecrets("  A ", [spaced])).toBe("  [REDACTED] ")
    expect(redactSecrets(`said ${spaced}end`, [spaced])).toBe("said [REDACTED]end")

    const padded = "  abcdefgh  "
    expect(redactSecrets("x abcdefgh y", [padded])).toBe("x [REDACTED] y")
    expect(redactSecrets("x  abcdefgh  y", [padded])).toBe("x[REDACTED]y")
  })

  it("masks each copy of a value that starts and ends in half of a surrogate pair, where the copies overlap", () => {
    const value = "\ude00\ud83d".repeat(6)
    expect(redactSecrets("\u{1F600}".repeat(8), [value])).toBe("\ud83d[REDACTED]\ude00")
  })

  it("masks a value of astral characters whatever its case", () => {
    const value = "\u{10400}\u{10401}\u{10402}\u{10403}\u{10404}"
    const lower = "\u{10428}\u{10429}\u{1042A}\u{1042B}\u{1042C}"
    expect(redactSecrets(`said ${lower} end`, [value])).toBe("said [REDACTED] end")
    expect(redactSecrets(`said ${value} end`, [lower])).toBe("said [REDACTED] end")
  })
})

describe("redactor", () => {
  const TOKEN = "fake-value-0001"

  it("masks each text it is given as redactSecrets does, in the mark it is given", () => {
    const mask = redactor([TOKEN], { mark: "<redacted>" })
    expect(mask(`one ${TOKEN}`)).toBe("one <redacted>")
    expect(mask(`two ${TOKEN} ${TOKEN}`)).toBe("two <redacted> <redacted>")
    expect(mask("three")).toBe("three")
  })

  it("applies a secret registered after it was made to the next text it is given, and stops once the secrets are cleared", () => {
    const mask = redactor([TOKEN])
    expect(mask("said registered-secret-1 end")).toBe("said registered-secret-1 end")
    registerSecret("registered-secret-1")
    expect(mask(`${TOKEN} and registered-secret-1`)).toBe("[REDACTED] and [REDACTED]")
    clearRegisteredSecrets()
    expect(mask(`${TOKEN} and registered-secret-1`)).toBe("[REDACTED] and registered-secret-1")
  })

  it("masks the values of each list it is made with, however many lists were made before and whatever the size of one", () => {
    const lists = Array.from({ length: 40 }, (_, at) => `list-value-${String(at).padStart(4, "0")}`)
    const masks = lists.map((value) => redactor([value]))
    for (const [at, value] of lists.entries()) {
      expect(masks[at]?.(`say ${value}`)).toBe("say [REDACTED]")
      expect(redactor([value])(`say ${value}`)).toBe("say [REDACTED]")
    }
    for (const [at, value] of lists.entries()) {
      expect(masks[at]?.(`say ${value}`)).toBe("say [REDACTED]")
      expect(masks[at]?.(`say ${lists[(at + 1) % lists.length]}`)).toBe(
        `say ${lists[(at + 1) % lists.length]}`,
      )
    }
    const big = `big-${"x".repeat(300_000)}`
    const mask = redactor([big])
    expect(mask(`said ${big} end`)).toBe("said [REDACTED] end")
    expect(redactor([big])(`said ${big} end`)).toBe("said [REDACTED] end")
    expect(redactor([big])("said something else")).toBe("said something else")
  })

  it("replaces only the values it is given with valuesOnly, and leaves a token parameter, an Authorization header, a URL's credentials and a registered secret as they are", () => {
    registerSecret("registered-secret-1")
    const text = [
      `held ${TOKEN}`,
      `ghp_${"a".repeat(36)}`,
      "token=abcdefghijkl",
      "Authorization: Bearer abcdefghijkl",
      "https://x-access-token:abcdefghijkl@example.com/a.git",
      "registered-secret-1",
    ].join("\n")
    const held = redactor([TOKEN], { mark: "<redacted>", valuesOnly: true })(text)
    expect(held).toBe(text.replace(TOKEN, "<redacted>"))
    const all = redactor([TOKEN], { mark: "<redacted>" })(text)
    expect(all).not.toContain("abcdefghijkl")
    expect(all).not.toContain("registered-secret-1")
  })

  it("masks again once the secrets are cleared and registered anew, with a list's own values masked throughout", () => {
    const mask = redactor([TOKEN])
    registerSecret("registered-secret-1")
    expect(mask(`${TOKEN} registered-secret-1`)).toBe("[REDACTED] [REDACTED]")
    clearRegisteredSecrets()
    expect(mask(`${TOKEN} registered-secret-1`)).toBe("[REDACTED] registered-secret-1")
    expect(redactor([TOKEN])(`${TOKEN} registered-secret-1`)).toBe("[REDACTED] registered-secret-1")
    registerSecret("registered-secret-1")
    expect(mask(`${TOKEN} registered-secret-1`)).toBe("[REDACTED] [REDACTED]")
    expect(redactor([TOKEN])(`${TOKEN} registered-secret-1`)).toBe("[REDACTED] [REDACTED]")
  })

  it("masks every registered secret and every list's values, however many secrets are registered", () => {
    const known = Array.from(
      { length: 50 },
      (_, at) => `known-secret-${String(at).padStart(4, "0")}`,
    )
    for (const value of known) registerSecret(value)
    const lists = Array.from({ length: 40 }, (_, at) => `list-value-${String(at).padStart(4, "0")}`)
    for (const value of lists) {
      const text = `${value} ${known.at(-1)} ${known[0]}`
      expect(redactor([value])(text)).toBe("[REDACTED] [REDACTED] [REDACTED]")
    }
    for (const value of lists)
      expect(redactor([value])(`${value} ${known[7]}`)).toBe("[REDACTED] [REDACTED]")
  })

  it("masks everything redactSecrets does for the same list, the registered secrets, tokens, headers and URL credentials included", () => {
    registerSecret("registered-secret-1")
    const text = [
      `held ${TOKEN} and ${TOKEN.toUpperCase()}`,
      "registered-secret-1",
      `ghp_${"a".repeat(36)}`,
      "token=abcdefghijkl",
      "Authorization: Bearer abcdefghijkl",
      "https://x-access-token:abcdefghijkl@example.com/a.git",
      "https://user:abcdefghijkl@example.com/a.git",
      "nothing to hide here",
    ].join("\n")
    for (const list of [[], [TOKEN], [TOKEN, "  padded-value-0  "], ["short"]])
      for (const options of [{}, { mark: "<redacted>" }]) {
        const plain = redactSecrets(text, list, options)
        expect(redactor(list, options)(text)).toBe(plain)
        expect(redactor(list, options)(text)).toBe(plain)
      }
    expect(redactSecrets(text, [TOKEN])).not.toContain("abcdefghijkl")
    expect(redactSecrets(text, [TOKEN])).not.toContain("registered-secret-1")
  })

  it("writes each mark in a text two redactors mask, a held value's and every other secret's", () => {
    registerSecret("registered-secret-1")
    const text = `${TOKEN} and registered-secret-1 and token=abcdefghijkl`
    const held = redactor([TOKEN], { mark: "<redacted>", valuesOnly: true })(text)
    expect(held).toBe("<redacted> and registered-secret-1 and token=abcdefghijkl")
    expect(redactSecrets(held, [])).toBe("<redacted> and [REDACTED] and token=[REDACTED]")
  })

  it("keeps a valuesOnly redactor's lists apart from the other's for the same values", () => {
    registerSecret("registered-secret-1")
    const text = `${TOKEN} registered-secret-1`
    expect(redactor([TOKEN], { valuesOnly: true })(text)).toBe("[REDACTED] registered-secret-1")
    expect(redactor([TOKEN])(text)).toBe("[REDACTED] [REDACTED]")
    expect(redactor([TOKEN], { valuesOnly: true })(text)).toBe("[REDACTED] registered-secret-1")
  })
})

describe("secretValues: which of an environment's values are secrets", () => {
  const VALUE = "fake-value-0042"
  const quoted = (name: string) =>
    redactSecrets(`refused ${VALUE}`, secretValues({ [name]: VALUE }))

  it.each([
    "GITHUB_TOKEN",
    "OAUTH_TOKENS",
    "SECRETS",
    "CLIENT_SECRET",
    "API_KEYS",
    "DB_PASS",
    "DB_PASSWORD",
    "DB_PASSWORDS",
    "SMTP_PASSWD",
    "GPG_PASSPHRASE",
    "MYSQL_PWD",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "AWS_ACCESS_KEY_ID",
    "PROD_AWS_SESSION_TOKEN",
    "GOOGLE_OAUTH_ACCESS_TOKEN",
    "CLOUDSDK_AUTH_ACCESS_TOKEN",
    "NPM_CRED",
    "NPM_CREDS",
    "GIT_CREDENTIAL",
    "HTTP_AUTH",
    "BROWSER_SESSION",
    "GL_PAT",
    "db_password",
    "Deploy-Key",
    "github-token",
    "TOKEN2",
    "OPENAI_APIKEY",
    "API_BEARER",
    "ARM_CLIENT_CERTIFICATE",
    "LOGIN_COOKIE",
    "ID_JWT",
    "SSH_PRIVATE",
    "STORAGE_SAS",
    "WEBHOOK_SIGNATURE",
    "LOGIN_COOKIES",
    "WEBHOOK_SIGNATURES",
    "HMAC",
  ])("redacts the value of %s, a name with a secret word", (name) => {
    expect(quoted(name)).toBe("refused [REDACTED]")
  })

  it.each([
    "GITHUBTOKEN",
    "NPMTOKEN",
    "PGPASSWORD",
    "DBPASSWORD",
    "CLIENTSECRET",
    "NPMTOKENS",
    "DBPASSWORDS",
    "MYSECRETS",
    "CLIENTSECRETKEY",
    "STRIPEAPIKEY",
    "SSHPRIVATEKEY",
  ])("redacts the value of %s, a word that ends in a secret word", (name) => {
    expect(quoted(name)).toBe("refused [REDACTED]")
  })

  it.each([
    "PATH",
    "HOME",
    "TMPDIR",
    "AWS_REGION",
    "CLOUDSDK_ACTIVE_CONFIG_NAME",
    "AZURE_TENANT_ID",
    "GOOGLE_CLOUD_PROJECT",
    "GITHUB_HOST",
    "PWD",
    "OLDPWD",
    "MANPATH",
    "KEYCHAIN_DIR",
    "GIT_AUTHOR_NAME",
    "PASSENGER_ROOT",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "TOKENIZER_PATH",
    "PASSWORDLESS_LOGIN",
    "MONKEY",
    "SECRETARY",
    "HMACLIB_DIR",
  ])("prints the value of %s, a name with no secret word", (name) => {
    expect(quoted(name)).toBe(`refused ${VALUE}`)
  })

  it("prints a secret's value of 7 characters, and redacts one of 8", () => {
    const environment = { GITHUB_TOKEN: "fake-07", GITLAB_TOKEN: "fake-008" }
    expect(redactSecrets("tokens fake-07 and fake-008", secretValues(environment))).toBe(
      "tokens fake-07 and [REDACTED]",
    )
  })

  it("prints a region and a folder beside a secret it redacts", () => {
    const environment = {
      HOME: "/home/runner",
      AWS_REGION: "us-east-1",
      AWS_SECRET_ACCESS_KEY: VALUE,
    }
    expect(
      redactSecrets(
        `${VALUE} was refused in us-east-1, read from /home/runner/.aws`,
        secretValues(environment),
      ),
    ).toBe("[REDACTED] was refused in us-east-1, read from /home/runner/.aws")
  })
})

const TESTING_PAGE = path.resolve(
  import.meta.dirname,
  "../../../../../docs/src/content/docs/authoring/testing.mdx",
)

function listed(after: string, before: string): ReadonlyArray<string> {
  const page = readFileSync(TESTING_PAGE, "utf8")
  const start = page.indexOf(after)
  const end = start === -1 ? -1 : page.indexOf(before, start + after.length)
  if (end === -1) throw new Error(`testing.mdx has no "${after}" followed by "${before}".`)
  return [...page.slice(start + after.length, end).matchAll(/`([A-Z]+)`/g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  )
}

describe("the testing page's list of what a sign-in step's message redacts", () => {
  it("names SECRET_WORDS as the words", () => {
    expect([...listed("words is one of these: ", ", or ends in one of these: ")].sort()).toEqual(
      [...SECRET_WORDS].sort(),
    )
  })

  it("names SECRET_ENDINGS as the endings", () => {
    expect([...listed("ends in one of these: ", ".")].sort()).toEqual([...SECRET_ENDINGS].sort())
  })
})
