import { describe, it, expect, afterEach } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  holdsInvisibleCharacter,
  INVISIBLE_CHARACTER,
  markedInvisible,
} from "../../document/invisible.ts"
import {
  clearRegisteredSecrets,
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

  it("leaves non-secret text untouched", () => {
    const text =
      "authentication required for github.com/org/repo: set GITHUB_TOKEN, or run 'gh auth login'"
    expect(redactSecrets(text)).toBe(text)
  })
})

// A host may echo the request's headers, and a
// Basic header holds the token base64-encoded, where no value matches it.
describe("redactSecrets: an Authorization header's credentials", () => {
  it.each([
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
  ])("redacts %s", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })

  it("leaves the word alone where no header's value follows it", () => {
    const text = "the authorization failed: 401 Unauthorized"
    expect(redactSecrets(text)).toBe(text)
  })
})

// A format character draws as nothing, so a secret split by one reads whole; marked, its halves show.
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
    // The last U+200B comes after the token, so it stays.
    expect(redactSecrets(text)).toBe(`${before}${RLO}[REDACTED]${ZWSP} end`)
  })
})

// A person reads a secret whole when what splits it draws as nothing, so
// redaction looks past every character the window marks, and U+FE0F.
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

// The window draws a joiner in a recommended emoji sequence as part of it and marks none there, but a secret that
// holds emoji is still one a joiner splits: marking's exception is not redaction's.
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
  // Redaction looks past ESC only where it would split ANSI colour, so ESC is
  // the one character marking has and redaction hasn't. Marking passes U+FE0F
  // after an emoji, which one character alone can't tell, so each lone one is both.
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

describe("redactSecrets: a token parameter and a URL's password", () => {
  it.each([
    ["GET /api?token=fakeopaque0042&page=2", "GET /api?token=[REDACTED]&page=2"],
    ["private_token=fakeopaque0042 sent", "private_token=[REDACTED] sent"],
    ["https://user:fakepass0042@example.com/x", "https://[REDACTED]@example.com/x"],
    ["ssh://deploy:fakepass0042@example.com:22/r", "ssh://[REDACTED]@example.com:22/r"],
  ])("redacts %s", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })

  // A name's last word decides: `private_token` and `impersonated_token` are tokens, `tokens` and `token_count` are not.
  it.each([
    ["x-token=fakeopaque0042", "x-token=[REDACTED]"],
    ["impersonated_token=fakeopaque0042", "impersonated_token=[REDACTED]"],
    ["TOKEN=fakeopaque0042", "TOKEN=[REDACTED]"],
  ])("redacts %s, a name that ends in the word token", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })

  // Without URL_PASSWORD_PATTERN's scheme lookbehind, `a:b@c` and `user:name@example.com` are a password's.
  it.each([
    "https://registry.npmjs.org:443/@scope/pkg",
    "git@github.com:org/repo.git",
    "the token is fine",
    "a:b@c",
    "mail me at user:name@example.com",
    "mytoken=fakeopaque0042",
    "tokens=fakeopaque0042",
    "token_count=12",
  ])("leaves %s alone", (text) => {
    expect(redactSecrets(text)).toBe(text)
  })
})

// A log line's colour is a sequence that starts with ESC, which redaction keeps in the text it reads (SPLITTING_RUN).
describe("redactSecrets: ANSI colour around a value", () => {
  it.each([
    ["\x1b[1mtoken=fakeopaque0042", "\x1b[1mtoken=[REDACTED]"],
    ["\x1b[0;31mtoken=fakeopaque0042\x1b[0m", "\x1b[0;31mtoken=[REDACTED]\x1b[0m"],
    ["GET /api?token=fakeopaque0042\x1b[0m done", "GET /api?token=[REDACTED]\x1b[0m done"],
    [
      "\x1b[33mAuthorization: Bearer fakeopaque0042\x1b[0m",
      "\x1b[33mAuthorization: Bearer [REDACTED]\x1b[0m",
    ],
    ["\x1b[31m" + "ghp_" + "a".repeat(36) + "\x1b[0m", "\x1b[31m[REDACTED]\x1b[0m"],
  ])("redacts the value in %j and keeps the sequences", (text, redacted) => {
    expect(redactSecrets(text)).toBe(redacted)
  })
})

// A run of invisible characters stops before ESC, a tab or a line break wherever they fall in it, not only at its start.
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

describe("redactSecrets — exact-match registry", () => {
  it("redacts GitLab's unprefixed 64-hex OAuth tokens once registered — the only safe way", () => {
    const oauthToken = "9".repeat(32) + "a".repeat(32) // 64 hex chars, no prefix
    // Unregistered: the shape regexes cannot catch it.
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

describe("secretValues: which of an environment's values are secrets", () => {
  const VALUE = "fake-value-0042"
  /** "refused VALUE", less the values of `{ [name]: VALUE }` that are secrets. */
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
    // What the cloud providers give a run beside their keys: a key id, a session token, a bearer token.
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

  // A word counts only whole: PATH starts with PAT, KEYCHAIN with KEY,
  // AUTHOR with AUTH, and OLDPWD is one word.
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

/** The page that tells a runbook's author which variables a sign-in step's message redacts. */
const TESTING_PAGE = path.resolve(
  import.meta.dirname,
  "../../../../../docs/src/content/docs/authoring/testing.mdx",
)

/** The words in backticks in the testing page, between `after` and the first `before` past it. */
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
