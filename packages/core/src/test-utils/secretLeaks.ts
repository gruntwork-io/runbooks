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
 *
 * It imports no other module of the repository than `invisible.ts`, so the
 * tests that use it also run on an older tree, to show where they fail.
 */
import { codePointName, INVISIBLE_CHARACTER } from "../document/invisible.ts"

/**
 * How many characters of a secret in a row are a leak. It is
 * MIN_SECRET_LENGTH in `redact.ts`, the shortest value redaction looks for,
 * but a literal: a change of that number must not change what these checks
 * hold the scrubbers to.
 */
const RUN_LENGTH = 8

/** A token of letters and digits: the one a split or a URL hides. */
const PLAIN_TOKEN = "Kx7aq2ZpkW9mR3tY2vLb8NcD4hQ"
/** A token with `/`, `+` and `=`, which each encoding changes. */
const SYMBOL_TOKEN = "Kx7/q+Zp=W9mR3tY2vLb8NcD4hQ"

/** Where a split cuts a token: after this many characters. */
const SPLIT_AFTER = 13

const splitBy = (token: string, separator: string): string =>
  token.slice(0, SPLIT_AFTER) + separator + token.slice(SPLIT_AFTER)

/** A text a scrubber is given and the token hidden in it. */
export interface Hidden {
  /** What the exemptions and the case titles call this form. */
  readonly name: string
  /** What a failure says the token is: "when the token is <how>". */
  readonly how: string
  /** The secret the scrubber is told of, or that was sent to the host. */
  readonly token: string
  /** What the scrubber is given. */
  readonly text: string
  /** The texts no run of which may survive: the token, and an encoded form of it too. */
  readonly secrets: ReadonlyArray<string>
}

/** A host's sentence that holds `shown`. */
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

/** A text exactly as a scrubber that takes no sentence is given it. */
const asGiven = (name: string, how: string, token: string, text: string): Hidden => ({
  name,
  how,
  token,
  text,
  secrets: [token],
})

const bytesOf = (text: string): ReadonlyArray<number> => Array.from(new TextEncoder().encode(text))

const base64 = btoa(SYMBOL_TOKEN)

/** The forms of one token that a scrubber told of the token must not let through. */
const HIDDEN: ReadonlyArray<Hidden> = [
  inSentence("whole", "written whole", PLAIN_TOKEN, PLAIN_TOKEN),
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

/** The shapes in which a scrubber that is told of no value must find a credential from its pattern alone. */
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
    "userinfoZeroWidth",
    "the password in a URL's userinfo, split by a zero-width space",
    PLAIN_TOKEN,
    `https://user:${splitBy(PLAIN_TOKEN, ZERO_WIDTH_SPACE)}@example.com/x`,
  ),
]

/** A token with an `@` inside it: a password may hold one. */
const AT_TOKEN = splitBy(PLAIN_TOKEN, "@")

/** The forms in which a source reaches a scrubber that takes a repository's address, as typed. */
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

const WHITESPACE_CHARACTER = "whitespace character"
const CONTROL_CHARACTER = "control character"
const FORMAT_CHARACTER = "format character"
const OTHER_INVISIBLE_CHARACTER = "other invisible character"

/** A set of characters that split a token, and what an exemption calls each. */
interface SplitKind {
  /** What the exemptions call one of its characters: `<name> U+XXXX`. */
  readonly name: string
  /** What a case's title calls one of its characters, after "split by". */
  readonly title: string
  /** What a failure calls its characters, in the plural. */
  readonly plural: string
  /** Its characters, as code points. */
  readonly codePoints: ReadonlyArray<number>
}

/**
 * The characters that split a token, in four kinds that share none, each
 * found by trying every code point at run time: the set changes with the
 * Unicode version, so it is not written here. Each kind has a test of its
 * own, so a fix that closes one kind turns that test green and no other.
 *
 * - whitespace: each character `\s` matches, one a reader sees as a gap;
 * - control: each other control character (`\p{Cc}`) `INVISIBLE_CHARACTER` matches;
 * - format: each other format character (`\p{Cf}`) it matches;
 * - the other characters it matches: the combining grapheme joiner, the
 *   fillers, the variation selectors and the blank Braille pattern.
 */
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

/** What names a split by one character of `kind` in the exemptions. */
const splitName = (kind: SplitKind, codePoint: number): string =>
  `${kind.name} ${codePointName(codePoint)}`

/** The token, split by the character `codePoint` of `kind`. */
const splitByCharacter = (kind: SplitKind, codePoint: number): Hidden =>
  inSentence(
    splitName(kind, codePoint),
    `split by ${codePointName(codePoint)}`,
    PLAIN_TOKEN,
    splitBy(PLAIN_TOKEN, String.fromCodePoint(codePoint)),
  )

/** What names an exemption that holds for a split by each character of the kind called `kind`. */
const everyOf = (kind: string): string => `every ${kind}`

/** A scrubber under test, where it is, and what it is given. */
interface Scrubber {
  /** What a failure calls it. */
  readonly label: string
  /** Where it is, relative to the repository's root. */
  readonly file: string
  /** The forms of the token it is given. */
  readonly cases: ReadonlyArray<Hidden>
  /** Whether it is also given the token split by each character of each kind in `SPLIT_KINDS`. */
  readonly splits: boolean
  /** What to change when it lets the token through, when it is `how`, in an output `writtenBy` wrote. */
  readonly fix: (how: string, writtenBy: string | undefined) => string
}

export const SCRUBBERS = {
  redactSecrets: {
    label: "redactSecrets",
    file: "packages/core/src/domain/vcs/redact.ts",
    cases: HIDDEN,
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
  withoutValues: {
    label: "withoutValues",
    file: "blocks/core/template.ts",
    cases: HIDDEN,
    splits: true,
    fix: (how) => `make withoutValues replace a value that is ${how}`,
  },
  redactSourceCredentials: {
    label: "redactSourceCredentials",
    file: "packages/core/src/remote-source.ts",
    cases: SOURCE_SHAPES,
    splits: false,
    fix: (how) => `make redactSourceCredentials remove a credential that is ${how}`,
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

/** A form of a scrubber's input, as an exemption names it with its scrubber. */
export interface Exemption {
  readonly scrubber: ScrubberName
  /** A `Hidden`'s name, `<kind> U+XXXX` for a split by that character of a kind (`SPLIT_KINDS`), or `every <kind>`. */
  readonly transform: string
  readonly reason: string
}

const ENCODED_NOT_COVERED =
  "not covered yet: redact.ts never claims encoded forms, and no surface echoes an encoded token today"
const WHITESPACE_NOT_COVERED =
  "not covered yet: redact.ts finds a value split by a character a reader doesn't see, not one split by whitespace"

/**
 * The whitespace characters that split a value past `redactSecrets`: those
 * `INVISIBLE_CHARACTER` doesn't match (a space, U+00A0, U+1680, U+2000 to
 * U+200A, U+202F, U+205F and U+3000), and the tab, line feed and carriage
 * return, which it keeps so that a pattern's value ends with its line. It
 * takes out U+000B, U+000C, U+2028, U+2029 and U+FEFF.
 */
const REDACT_SECRETS_WHITESPACE: ReadonlyArray<number> = [
  0x0009, 0x000a, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
  0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000,
]
const URL_USER_NOT_COVERED =
  "not covered yet: a token in a URL's user name, with no password or an empty one, is not found, and the pattern for a URL's password needs user:password@"
const EXACT_MATCH_ONLY = "exact match only: a template's error quotes the value as it was given"

/**
 * The cases in which a scrubber is known to let a run of a token through.
 *
 * This list only shrinks: an entry is removed when its case is fixed, and
 * none is added without the reason it is safe.
 *
 * An entry whose case passes fails its test, so the list can't go stale.
 */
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
  { scrubber: "withoutValues", transform: everyOf(WHITESPACE_CHARACTER), reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: everyOf(CONTROL_CHARACTER), reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: everyOf(FORMAT_CHARACTER), reason: EXACT_MATCH_ONLY },
  {
    scrubber: "withoutValues",
    transform: everyOf(OTHER_INVISIBLE_CHARACTER),
    reason: EXACT_MATCH_ONLY,
  },
  { scrubber: "withoutValues", transform: "crlf", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: "percent", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: "percentEveryByte", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: "base64", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: "base64url", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: "hex", reason: EXACT_MATCH_ONLY },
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

/** A run of `RUN_LENGTH` characters of a secret that a scrubber's output holds, and how it shows. */
export interface Leak {
  readonly run: string
  /** How the output has to be read to see it, empty when as it is. */
  readonly seenWhen: string
  /** Which output of the scrubber, when it gave more than one. */
  readonly at?: string | undefined
  /** The function that wrote that output, with its file, when the scrubber's outputs come from more than one. */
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

/** The first run of `RUN_LENGTH` characters of any of `secrets` that `output` holds, as it is, without blanks, or decoded. */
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

/**
 * What a scrubber's output fails with for one form of its input, or
 * undefined when it passes: `leak`, what `firstLeak` found, is a failure
 * unless the form is exempt, and an exempt form that leaks nothing is a
 * failure too. `exemptions` is `SCRUBBER_EXEMPTIONS` unless a test gives
 * its own.
 */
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

/** `codePoints` as U+XXXX, the first few and how many more. */
const named = (codePoints: ReadonlyArray<number>): string => {
  const SHOWN = 6
  const first = codePoints.slice(0, SHOWN).map(codePointName).join(", ")
  const more = codePoints.length - SHOWN
  return more > 0 ? `${first} and ${more.toLocaleString("en-US")} more` : first
}

/**
 * What a scrubber fails with for the token split by each character of
 * `kind`, or undefined: `leakOf` gives the leak in the scrubber's output for
 * one split. A character that leaks fails unless the scrubber has an
 * exemption for it, or for every character of the kind, and an exemption for
 * a character that leaks nothing fails.
 */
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

/**
 * The problems of the exemptions themselves: an entry for a scrubber that
 * isn't checked, or for a form of its input that isn't, never fails
 * anything, so it can't be seen to go stale.
 */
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
