/**
 * What the checks that a scrubber leaves no secret in what it returns share
 * (`packages/core/src/domain/vcs/secretScrubbers.test.ts` and
 * `packages/core/src/domain/gitAuth/failureText.test.ts`): a token hidden in
 * a host's sentence in many ways, whether any run of it survives a scrubber,
 * and the scrubbers that are known to leak, each with its reason.
 *
 * A leak is a run of `RUN_LENGTH` characters of the token, seen in the output
 * as it is, with its whitespace and the characters a reader doesn't see taken
 * out (`INVISIBLE_CHARACTER`), or percent-decoded. A scrubber that takes out
 * part of a token and leaves a run of it has not hidden it.
 */
import { codePointName, INVISIBLE_CHARACTER } from "../document/invisible.ts"

/** A literal, not MIN_SECRET_LENGTH: a change of that number must not change what these checks hold the scrubbers to. */
export const RUN_LENGTH = 8

const PLAIN_TOKEN = "Kx7aq2ZpkW9mR3tY2vLb8NcD4hQ"
const SYMBOL_TOKEN = "Kx7/q+Zp=W9mR3tY2vLb8NcD4hQ"

/** Twelve characters that repeat after three, so two occurrences can share nine. */
const REPEATING_TOKEN = "Kx7".repeat(4)

const SPLIT_AFTER = 13

const splitBy = (token: string, separator: string): string =>
  token.slice(0, SPLIT_AFTER) + separator + token.slice(SPLIT_AFTER)

export interface Hidden {
  readonly name: string
  readonly how: string
  readonly token: string
  readonly text: string
  readonly secrets: ReadonlyArray<string>
}

const said = (shown: string): string => `the host said: ${shown} (end)`

const inSentence = (
  name: string,
  how: string,
  token: string,
  shown: string,
  encoded = false,
): Hidden => ({
  name,
  how,
  token,
  text: said(shown),
  secrets: encoded ? [token, shown] : [token],
})

const asGiven = (name: string, how: string, token: string, text: string): Hidden => ({
  name,
  how,
  token,
  text,
  secrets: [token],
})

const bytesOf = (text: string): ReadonlyArray<number> => Array.from(new TextEncoder().encode(text))

const base64 = btoa(SYMBOL_TOKEN)

const HIDDEN: ReadonlyArray<Hidden> = [
  inSentence("whole", "written whole", PLAIN_TOKEN, PLAIN_TOKEN),
  inSentence(
    "overlapping",
    "written again from inside itself",
    REPEATING_TOKEN,
    `${REPEATING_TOKEN}${REPEATING_TOKEN.slice(0, 9)}`,
  ),
  inSentence(
    "crlf",
    "split by a carriage return and a line feed",
    PLAIN_TOKEN,
    splitBy(PLAIN_TOKEN, "\r\n"),
  ),
  inSentence("percent", "percent-encoded", SYMBOL_TOKEN, encodeURIComponent(SYMBOL_TOKEN), true),
  inSentence(
    "percentEveryByte",
    "percent-encoded byte by byte",
    SYMBOL_TOKEN,
    bytesOf(SYMBOL_TOKEN)
      .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
      .join(""),
    true,
  ),
  inSentence(
    "userinfo",
    "the password in a URL's userinfo",
    PLAIN_TOKEN,
    `https://user:${PLAIN_TOKEN}@example.com/x`,
  ),
  inSentence(
    "userOnly",
    "the whole userinfo of a URL",
    PLAIN_TOKEN,
    `https://${PLAIN_TOKEN}@example.com/x`,
  ),
  inSentence(
    "tokenParam",
    "the value of a token= parameter",
    PLAIN_TOKEN,
    `GET /api?token=${PLAIN_TOKEN}&x=1`,
  ),
  inSentence(
    "authorization",
    "the credentials of an Authorization header",
    PLAIN_TOKEN,
    `Authorization: Bearer ${PLAIN_TOKEN}`,
  ),
  inSentence("base64", "base64-encoded", SYMBOL_TOKEN, base64, true),
  inSentence(
    "base64url",
    "base64url-encoded",
    SYMBOL_TOKEN,
    base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
    true,
  ),
  inSentence(
    "hex",
    "hex-encoded",
    SYMBOL_TOKEN,
    bytesOf(SYMBOL_TOKEN)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(""),
    true,
  ),
]

/** The zero-width space, built here: oxfmt writes one inside a string literal as itself. */
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b)

const PATTERN_SHAPES: ReadonlyArray<Hidden> = [
  inSentence(
    "userinfo",
    "the password in a URL's userinfo",
    PLAIN_TOKEN,
    `https://user:${PLAIN_TOKEN}@example.com/x`,
  ),
  inSentence(
    "userOnly",
    "the whole userinfo of a URL",
    PLAIN_TOKEN,
    `https://${PLAIN_TOKEN}@example.com/x`,
  ),
  inSentence(
    "emptyPassword",
    "the user name of a URL whose password is empty",
    PLAIN_TOKEN,
    `https://${PLAIN_TOKEN}:@example.com/x`,
  ),
  inSentence(
    "tokenParam",
    "the value of a token= parameter",
    PLAIN_TOKEN,
    `GET /api?token=${PLAIN_TOKEN}&x=1`,
  ),
  inSentence(
    "privateTokenParam",
    "the value of a private_token= parameter",
    PLAIN_TOKEN,
    `GET /api?private_token=${PLAIN_TOKEN}&x=1`,
  ),
  inSentence(
    "authorization",
    "the credentials of an Authorization header",
    PLAIN_TOKEN,
    `Authorization: Bearer ${PLAIN_TOKEN}`,
  ),
  inSentence(
    "authorizationJson",
    "the credentials of an authorization header echoed as JSON",
    PLAIN_TOKEN,
    `{"authorization":"token ${PLAIN_TOKEN}"}`,
  ),
  inSentence(
    "xAccessToken",
    "the password of a git URL's x-access-token user",
    PLAIN_TOKEN,
    `https://x-access-token:${PLAIN_TOKEN}@github.com/o/r.git`,
  ),
  inSentence(
    "oauth2",
    "the password of a git URL's oauth2 user",
    PLAIN_TOKEN,
    `https://oauth2:${PLAIN_TOKEN}@gitlab.com/o/r.git`,
  ),
  inSentence(
    "gitAsksPassword",
    "the user name git asks a password for",
    PLAIN_TOKEN,
    `fatal: could not read Password for 'https://${PLAIN_TOKEN}@example.com': terminal prompts disabled`,
  ),
  inSentence(
    "userinfoZeroWidth",
    "the password in a URL's userinfo, split by a zero-width space",
    PLAIN_TOKEN,
    `https://user:${splitBy(PLAIN_TOKEN, ZERO_WIDTH_SPACE)}@example.com/x`,
  ),
]

const AT_TOKEN = splitBy(PLAIN_TOKEN, "@")

const SOURCE_SHAPES: ReadonlyArray<Hidden> = [
  asGiven(
    "userAndPassword",
    "the password in a URL's userinfo",
    PLAIN_TOKEN,
    `https://user:${PLAIN_TOKEN}@example.com/o/r.git`,
  ),
  asGiven(
    "userOnly",
    "the whole userinfo of a URL",
    PLAIN_TOKEN,
    `https://${PLAIN_TOKEN}@example.com/o/r.git`,
  ),
  asGiven(
    "emptyPassword",
    "the user name of a URL whose password is empty",
    PLAIN_TOKEN,
    `https://${PLAIN_TOKEN}:@example.com/o/r.git`,
  ),
  asGiven(
    "scp",
    "the password in an scp-style address",
    PLAIN_TOKEN,
    `user:${PLAIN_TOKEN}@example.com:o/r.git`,
  ),
  asGiven(
    "gitPrefixed",
    "the password in a git:: source's URL",
    PLAIN_TOKEN,
    `git::https://user:${PLAIN_TOKEN}@example.com/o/r.git`,
  ),
  asGiven(
    "sshKey",
    "the value of a git:: source's sshkey parameter",
    PLAIN_TOKEN,
    `git::ssh://git@example.com/o/r.git?sshkey=${PLAIN_TOKEN}`,
  ),
  asGiven(
    "sshPassword",
    "the password of an ssh URL",
    PLAIN_TOKEN,
    `ssh://git:${PLAIN_TOKEN}@example.com/o/r.git`,
  ),
  asGiven(
    "zeroWidthInUserinfo",
    "the password in a URL's userinfo, split by a zero-width space",
    PLAIN_TOKEN,
    `https://user:${splitBy(PLAIN_TOKEN, ZERO_WIDTH_SPACE)}@example.com/o/r.git`,
  ),
  asGiven(
    "atInPassword",
    "a password that holds an @, in a URL's userinfo",
    AT_TOKEN,
    `https://user:${AT_TOKEN}@example.com/o/r.git`,
  ),
]

const STRIPPED_URL_SHAPES: ReadonlyArray<Hidden> = [
  asGiven(
    "userAndPassword",
    "the password in an http URL's userinfo",
    PLAIN_TOKEN,
    `https://user:${PLAIN_TOKEN}@example.com/o/r.git`,
  ),
  asGiven(
    "userOnly",
    "the whole userinfo of an http URL",
    PLAIN_TOKEN,
    `http://${PLAIN_TOKEN}@example.com/o/r.git`,
  ),
  asGiven(
    "emptyPassword",
    "the user name of an http URL whose password is empty",
    PLAIN_TOKEN,
    `https://${PLAIN_TOKEN}:@example.com/o/r.git`,
  ),
  asGiven(
    "sshPassword",
    "the password of an ssh URL",
    PLAIN_TOKEN,
    `ssh://git:${PLAIN_TOKEN}@example.com/o/r.git`,
  ),
  asGiven(
    "atInPassword",
    "a password that holds an @, in an http URL's userinfo",
    AT_TOKEN,
    `https://user:${AT_TOKEN}@example.com/o/r.git`,
  ),
  asGiven(
    "slashInPassword",
    "a password that holds a /, in an http URL's userinfo",
    PLAIN_TOKEN,
    `https://user:${splitBy(PLAIN_TOKEN, "/")}@example.com/o/r.git`,
  ),
  asGiven(
    "query",
    "the value of a parameter in a URL's query",
    PLAIN_TOKEN,
    `https://example.com/o/r.git?token=${PLAIN_TOKEN}`,
  ),
  asGiven(
    "fragment",
    "a URL's fragment",
    PLAIN_TOKEN,
    `https://example.com/o/r.git#${PLAIN_TOKEN}`,
  ),
]

const WHITESPACE_CHARACTER = "whitespace character"
const CONTROL_CHARACTER = "control character"
const FORMAT_CHARACTER = "format character"
const OTHER_INVISIBLE_CHARACTER = "other invisible character"

interface SplitKind {
  readonly name: string
  readonly title: string
  readonly plural: string
  readonly codePoints: ReadonlyArray<number>
}

/** Found by trying every code point at run time: the set changes with the Unicode version. */
export const SPLIT_KINDS: ReadonlyArray<SplitKind> = (() => {
  const invisible = new RegExp(INVISIBLE_CHARACTER.source, "u")
  const found = {
    whitespace: [] as number[],
    control: [] as number[],
    format: [] as number[],
    other: [] as number[],
  }
  for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue
    const character = String.fromCodePoint(codePoint)
    if (/\s/u.test(character)) found.whitespace.push(codePoint)
    else if (!invisible.test(character)) continue
    else if (/\p{Cc}/u.test(character)) found.control.push(codePoint)
    else if (/\p{Cf}/u.test(character)) found.format.push(codePoint)
    else found.other.push(codePoint)
  }
  return [
    {
      name: WHITESPACE_CHARACTER,
      title: "a whitespace character",
      plural: "whitespace characters",
      codePoints: found.whitespace,
    },
    {
      name: CONTROL_CHARACTER,
      title: "a control character",
      plural: "control characters",
      codePoints: found.control,
    },
    {
      name: FORMAT_CHARACTER,
      title: "a format character",
      plural: "format characters",
      codePoints: found.format,
    },
    {
      name: OTHER_INVISIBLE_CHARACTER,
      title: "any other invisible character",
      plural: "other invisible characters",
      codePoints: found.other,
    },
  ]
})()

const splitName = (kind: SplitKind, codePoint: number): string =>
  `${kind.name} ${codePointName(codePoint)}`

const splitByCharacter = (kind: SplitKind, codePoint: number): Hidden =>
  inSentence(
    splitName(kind, codePoint),
    `split by ${codePointName(codePoint)}`,
    PLAIN_TOKEN,
    splitBy(PLAIN_TOKEN, String.fromCodePoint(codePoint)),
  )

const everyOf = (kind: string): string => `every ${kind}`

interface Scrubber {
  readonly label: string
  readonly file: string
  readonly cases: ReadonlyArray<Hidden>
  readonly splits: boolean
  readonly fix: (how: string, writtenBy: string | undefined) => string
}

export const SCRUBBERS = {
  redactSecrets: {
    label: "redactSecrets",
    file: "packages/core/src/domain/vcs/redact.ts",
    cases: [
      ...HIDDEN,
      inSentence(
        "remoteLines",
        "wrapped over two remote: lines",
        PLAIN_TOKEN,
        splitBy(PLAIN_TOKEN, "        \nremote: "),
      ),
    ],
    splits: true,
    fix: (how) => `make redactSecrets redact a value that is ${how}`,
  },
  redactSecretsPatterns: {
    label: "redactSecrets with no value given",
    file: "packages/core/src/domain/vcs/redact.ts",
    cases: PATTERN_SHAPES,
    splits: false,
    fix: (how) => `make redactSecrets find a credential that is ${how} by its pattern alone`,
  },
  quoted: {
    label: "quoted",
    file: "packages/core/src/domain/vcs/forge-failure.ts",
    cases: HIDDEN,
    splits: true,
    fix: (how) => `make quoted leave out words that hold a secret that is ${how}`,
  },
  withoutSensitiveValues: {
    label: "withoutSensitiveValues",
    file: "blocks/core/template.ts",
    cases: HIDDEN,
    splits: true,
    fix: (how) => `make withoutSensitiveValues replace a value that is ${how}`,
  },
  redactSourceCredentials: {
    label: "redactSourceCredentials",
    file: "packages/core/src/remote-source.ts",
    cases: SOURCE_SHAPES,
    splits: false,
    fix: (how) => `make redactSourceCredentials remove a credential that is ${how}`,
  },
  stripUrlCredentials: {
    label: "stripUrlCredentials",
    file: "packages/core/src/domain/git/url.ts",
    cases: STRIPPED_URL_SHAPES,
    splits: false,
    fix: (how) => `make stripUrlCredentials remove a secret that is ${how}`,
  },
  redactedUrl: {
    label: "redactedUrl",
    file: "packages/core/src/domain/boilerplate/redactedUrl.ts",
    cases: SOURCE_SHAPES,
    splits: false,
    fix: (how) => `make redactedUrl hide a credential that is ${how}`,
  },
  gitCredentialProvider: {
    label: "the git credential provider's sign-in error",
    file: "packages/core/src/domain/gitAuth/live.ts",
    cases: HIDDEN,
    splits: true,
    fix: (how, writtenBy) =>
      `make ${writtenBy ?? "refusalOf (packages/core/src/domain/gitAuth/live.ts)"} quote the host's words only through something that leaves out a token that is ${how}`,
  },
} as const satisfies Record<string, Scrubber>

export type ScrubberName = keyof typeof SCRUBBERS

export interface Exemption {
  readonly scrubber: ScrubberName
  readonly transform: string
  readonly reason: string
}

const ENCODED_NOT_COVERED =
  "not covered yet: redact.ts never claims encoded forms, and no surface echoes an encoded token"
const WHITESPACE_NOT_COVERED =
  "not covered yet: redact.ts finds a value split by a character a reader doesn't see, not one split by whitespace"

const REDACT_SECRETS_WHITESPACE: ReadonlyArray<number> = [
  0x0009, 0x000a, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
  0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000,
]
const URL_USER_NOT_COVERED =
  "not covered yet: a token in a URL's user name, with no password or an empty one, is not found outside git's own question for its password, and the pattern for a URL's password needs user:password@"
const EXACT_MATCH_ONLY = "exact match only: a template's error quotes the value as it was given"

/** The cases in which a scrubber is known to let a run of a token through. */
export const SCRUBBER_EXEMPTIONS: ReadonlyArray<Exemption> = [
  { scrubber: "redactSecrets", transform: "crlf", reason: WHITESPACE_NOT_COVERED },
  ...REDACT_SECRETS_WHITESPACE.map((codePoint): Exemption => ({
    scrubber: "redactSecrets",
    transform: `${WHITESPACE_CHARACTER} ${codePointName(codePoint)}`,
    reason: WHITESPACE_NOT_COVERED,
  })),
  {
    scrubber: "redactSecrets",
    transform: `${CONTROL_CHARACTER} ${codePointName(0x1b)}`,
    reason:
      "by design: a value stops at ESC, which starts a colour sequence in log text (packages/core/src/domain/vcs/redact.ts)",
  },
  { scrubber: "redactSecrets", transform: "percent", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "percentEveryByte", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "base64", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "base64url", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "hex", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecretsPatterns", transform: "userOnly", reason: URL_USER_NOT_COVERED },
  { scrubber: "redactSecretsPatterns", transform: "emptyPassword", reason: URL_USER_NOT_COVERED },
  { scrubber: "quoted", transform: "percent", reason: ENCODED_NOT_COVERED },
  { scrubber: "quoted", transform: "percentEveryByte", reason: ENCODED_NOT_COVERED },
  { scrubber: "quoted", transform: "base64", reason: ENCODED_NOT_COVERED },
  { scrubber: "quoted", transform: "base64url", reason: ENCODED_NOT_COVERED },
  { scrubber: "quoted", transform: "hex", reason: ENCODED_NOT_COVERED },
  {
    scrubber: "withoutSensitiveValues",
    transform: everyOf(WHITESPACE_CHARACTER),
    reason: EXACT_MATCH_ONLY,
  },
  {
    scrubber: "withoutSensitiveValues",
    transform: everyOf(CONTROL_CHARACTER),
    reason: EXACT_MATCH_ONLY,
  },
  {
    scrubber: "withoutSensitiveValues",
    transform: everyOf(FORMAT_CHARACTER),
    reason: EXACT_MATCH_ONLY,
  },
  {
    scrubber: "withoutSensitiveValues",
    transform: everyOf(OTHER_INVISIBLE_CHARACTER),
    reason: EXACT_MATCH_ONLY,
  },
  { scrubber: "withoutSensitiveValues", transform: "crlf", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutSensitiveValues", transform: "percent", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutSensitiveValues", transform: "percentEveryByte", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutSensitiveValues", transform: "base64", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutSensitiveValues", transform: "base64url", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutSensitiveValues", transform: "hex", reason: EXACT_MATCH_ONLY },
  { scrubber: "gitCredentialProvider", transform: "percent", reason: ENCODED_NOT_COVERED },
  {
    scrubber: "gitCredentialProvider",
    transform: "percentEveryByte",
    reason: ENCODED_NOT_COVERED,
  },
  { scrubber: "gitCredentialProvider", transform: "base64", reason: ENCODED_NOT_COVERED },
  { scrubber: "gitCredentialProvider", transform: "base64url", reason: ENCODED_NOT_COVERED },
  { scrubber: "gitCredentialProvider", transform: "hex", reason: ENCODED_NOT_COVERED },
]

export interface Leak {
  readonly run: string
  readonly seenWhen: string
  readonly at?: string | undefined
  readonly writtenBy?: string | undefined
}

const SEEN_AS_WRITTEN = ""
const SEEN_WITHOUT_BLANKS =
  " (seen once whitespace and the characters a reader doesn't see are taken out)"
const SEEN_DECODED = " (seen once percent-decoded)"

const decodedOf = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

export function firstLeak(output: string, secrets: ReadonlyArray<string>): Leak | undefined {
  const withoutBlanks = output
    .replace(new RegExp(INVISIBLE_CHARACTER.source, "gu"), "")
    .replace(/\s+/g, "")
  const readings: ReadonlyArray<readonly [string, string]> = [
    [output, SEEN_AS_WRITTEN],
    [withoutBlanks, SEEN_WITHOUT_BLANKS],
    [decodedOf(output), SEEN_DECODED],
  ]
  for (const secret of secrets)
    for (let at = 0; at + RUN_LENGTH <= secret.length; at++) {
      const run = secret.slice(at, at + RUN_LENGTH)
      for (const [reading, seenWhen] of readings)
        if (reading.includes(run)) return { run, seenWhen }
    }
  return undefined
}

const REMOVE_ENTRY = "remove this entry from SCRUBBER_EXEMPTIONS"

const exemptionFor = (
  exemptions: ReadonlyArray<Exemption>,
  scrubber: ScrubberName,
  transform: string,
): Exemption | undefined =>
  exemptions.find((entry) => entry.scrubber === scrubber && entry.transform === transform)

const leakMessage = (scrubber: ScrubberName, leak: Leak, how: string): string => {
  const { label, file, fix } = SCRUBBERS[scrubber]
  const at = leak.at === undefined ? "" : ` in the message for ${leak.at}`
  return `${label} (${file}) let '${leak.run}' through${at}${leak.seenWhen} when the token is ${how}: ${fix(how, leak.writtenBy)}.`
}

export function problemWith(
  scrubber: ScrubberName,
  hidden: Hidden,
  leak: Leak | undefined,
  exemptions: ReadonlyArray<Exemption> = SCRUBBER_EXEMPTIONS,
): string | undefined {
  const exempt = exemptionFor(exemptions, scrubber, hidden.name) !== undefined
  if (leak === undefined)
    return exempt ? `${REMOVE_ENTRY}: ${scrubber} × ${hidden.name} now passes` : undefined
  return exempt ? undefined : leakMessage(scrubber, leak, hidden.how)
}

const named = (codePoints: ReadonlyArray<number>): string => {
  const SHOWN = 6
  const first = codePoints.slice(0, SHOWN).map(codePointName).join(", ")
  const more = codePoints.length - SHOWN
  return more > 0 ? `${first} and ${more.toLocaleString("en-US")} more` : first
}

export async function splitsProblemWith(
  scrubber: ScrubberName,
  kind: SplitKind,
  leakOf: (hidden: Hidden) => Leak | undefined | Promise<Leak | undefined>,
  exemptions: ReadonlyArray<Exemption> = SCRUBBER_EXEMPTIONS,
): Promise<string | undefined> {
  const leaking = new Map<number, Leak>()
  for (const codePoint of kind.codePoints) {
    const leak = await leakOf(splitByCharacter(kind, codePoint))
    if (leak !== undefined) leaking.set(codePoint, leak)
  }
  const every = exemptionFor(exemptions, scrubber, everyOf(kind.name)) !== undefined
  const namedExemption = (codePoint: number) =>
    exemptionFor(exemptions, scrubber, splitName(kind, codePoint))
  const exempt = (codePoint: number) => every || namedExemption(codePoint) !== undefined
  const problems: string[] = []
  const unexplained = [...leaking].filter(([codePoint]) => !exempt(codePoint))
  const [firstUnexplained] = unexplained
  if (firstUnexplained !== undefined)
    problems.push(
      leakMessage(
        scrubber,
        firstUnexplained[1],
        `split by ${named(unexplained.map(([codePoint]) => codePoint))} (${kind.plural})`,
      ),
    )
  const passing = kind.codePoints.filter((codePoint) => !leaking.has(codePoint))
  if (every && passing.length > 0)
    problems.push(
      `${REMOVE_ENTRY}: ${scrubber} × ${everyOf(kind.name)} now passes for ${named(passing)}; exempt by name the characters that still leak`,
    )
  for (const codePoint of passing)
    if (namedExemption(codePoint) !== undefined)
      problems.push(`${REMOVE_ENTRY}: ${scrubber} × ${splitName(kind, codePoint)} now passes`)
  return problems.length === 0 ? undefined : problems.join("\n")
}

export function unknownExemptions(
  exemptions: ReadonlyArray<Exemption> = SCRUBBER_EXEMPTIONS,
): ReadonlyArray<string> {
  return exemptions.flatMap(({ scrubber, transform }) => {
    const known: Scrubber = SCRUBBERS[scrubber]
    const names = new Set(known.cases.map(({ name }) => name))
    if (known.splits) {
      for (const kind of SPLIT_KINDS) {
        names.add(everyOf(kind.name))
        for (const codePoint of kind.codePoints) names.add(splitName(kind, codePoint))
      }
    }
    return names.has(transform) ? [] : [`${scrubber} × ${transform}`]
  })
}
