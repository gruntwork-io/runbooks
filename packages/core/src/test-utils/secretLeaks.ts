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
  inSentence("space", "split by a space", PLAIN_TOKEN, splitBy(PLAIN_TOKEN, " ")),
  inSentence("lineFeed", "split by a line feed", PLAIN_TOKEN, splitBy(PLAIN_TOKEN, "\n")),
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

/**
 * Each character `INVISIBLE_CHARACTER` matches, as a code point, found by
 * trying every one at run time: the set changes with the Unicode version, so
 * it is not written here.
 */
const INVISIBLE_CODE_POINTS: ReadonlyArray<number> = (() => {
  const invisible = new RegExp(INVISIBLE_CHARACTER.source, "u")
  const found: number[] = []
  for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++)
    if (
      !(codePoint >= 0xd800 && codePoint <= 0xdfff) &&
      invisible.test(String.fromCodePoint(codePoint))
    )
      found.push(codePoint)
  return found
})()

/** What names a split by one character in the exemptions and the case titles. */
const SPLIT_NAME = "invisible "

/** The token, split by the character `codePoint`. */
const splitByInvisible = (codePoint: number): Hidden => {
  const name = codePointName(codePoint)
  return inSentence(
    `${SPLIT_NAME}${name}`,
    `split by ${name}`,
    PLAIN_TOKEN,
    splitBy(PLAIN_TOKEN, String.fromCodePoint(codePoint)),
  )
}

/** An exemption that holds for a split by each character `INVISIBLE_CHARACTER` matches. */
const EVERY_INVISIBLE_SPLIT = "every invisible split"

/** A scrubber under test, where it is, and what it is given. */
interface Scrubber {
  /** What a failure calls it. */
  readonly label: string
  /** Where it is, relative to the repository's root. */
  readonly file: string
  /** The forms of the token it is given. */
  readonly cases: ReadonlyArray<Hidden>
  /** Whether it is also given the token split by each character a reader doesn't see. */
  readonly splits: boolean
  /** What to change when it lets the token through when it is `how`. */
  readonly fix: (how: string) => string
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
    fix: (how) =>
      `make refusalOf quote the host's words only through something that leaves out a token that is ${how}`,
  },
} as const satisfies Record<string, Scrubber>

export type ScrubberName = keyof typeof SCRUBBERS

/** A form of a scrubber's input, as an exemption names it with its scrubber. */
export interface Exemption {
  readonly scrubber: ScrubberName
  /** A `Hidden`'s name, `invisible U+XXXX` for a split by that character, or `EVERY_INVISIBLE_SPLIT`. */
  readonly transform: string
  readonly reason: string
}

const ENCODED_NOT_COVERED =
  "not covered yet: redact.ts never claims encoded forms, and no surface echoes an encoded token today"
const WHITESPACE_NOT_COVERED =
  "not covered yet: redact.ts finds a value split by a character a reader doesn't see, not one split by whitespace"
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
  { scrubber: "redactSecrets", transform: "space", reason: WHITESPACE_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "lineFeed", reason: WHITESPACE_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "crlf", reason: WHITESPACE_NOT_COVERED },
  {
    scrubber: "redactSecrets",
    transform: `${SPLIT_NAME}${codePointName(0x1b)}`,
    reason:
      "by design: a value stops at ESC, which starts a colour sequence in log text (packages/core/src/domain/vcs/redact.ts)",
  },
  { scrubber: "redactSecrets", transform: "percent", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "percentEveryByte", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "base64", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "base64url", reason: ENCODED_NOT_COVERED },
  { scrubber: "redactSecrets", transform: "hex", reason: ENCODED_NOT_COVERED },
  {
    scrubber: "redactSecretsPatterns",
    transform: "userOnly",
    reason:
      "not covered yet: a URL whose userinfo is a token alone has no password, and the pattern for a URL's password needs user:password@",
  },
  { scrubber: "quoted", transform: "percent", reason: ENCODED_NOT_COVERED },
  { scrubber: "quoted", transform: "percentEveryByte", reason: ENCODED_NOT_COVERED },
  { scrubber: "quoted", transform: "base64", reason: ENCODED_NOT_COVERED },
  { scrubber: "quoted", transform: "base64url", reason: ENCODED_NOT_COVERED },
  { scrubber: "quoted", transform: "hex", reason: ENCODED_NOT_COVERED },
  { scrubber: "withoutValues", transform: EVERY_INVISIBLE_SPLIT, reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: "space", reason: EXACT_MATCH_ONLY },
  { scrubber: "withoutValues", transform: "lineFeed", reason: EXACT_MATCH_ONLY },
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
  return `${label} (${file}) let '${leak.run}' through${at}${leak.seenWhen} when the token is ${how}: ${fix(how)}.`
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
 * What a scrubber fails with for the token split by each character
 * `INVISIBLE_CHARACTER` matches, or undefined: `leakOf` gives the leak in
 * the scrubber's output for one split. A character that leaks fails unless
 * the scrubber has an exemption for it, or for `EVERY_INVISIBLE_SPLIT`, and
 * an exemption for a character that leaks nothing fails.
 */
export async function splitsProblemWith(
  scrubber: ScrubberName,
  leakOf: (hidden: Hidden) => Leak | undefined | Promise<Leak | undefined>,
  exemptions: ReadonlyArray<Exemption> = SCRUBBER_EXEMPTIONS,
): Promise<string | undefined> {
  const leaking = new Map<number, Leak>()
  for (const codePoint of INVISIBLE_CODE_POINTS) {
    const leak = await leakOf(splitByInvisible(codePoint))
    if (leak !== undefined) leaking.set(codePoint, leak)
  }
  const every = exemptionFor(exemptions, scrubber, EVERY_INVISIBLE_SPLIT) !== undefined
  const exempt = (codePoint: number) =>
    every || exemptionFor(exemptions, scrubber, splitByInvisible(codePoint).name) !== undefined
  const problems: string[] = []
  const unexplained = [...leaking].filter(([codePoint]) => !exempt(codePoint))
  const [firstUnexplained] = unexplained
  if (firstUnexplained !== undefined)
    problems.push(
      leakMessage(
        scrubber,
        firstUnexplained[1],
        `split by ${named(unexplained.map(([codePoint]) => codePoint))}`,
      ),
    )
  const passing = INVISIBLE_CODE_POINTS.filter((codePoint) => !leaking.has(codePoint))
  if (every && passing.length > 0)
    problems.push(
      `${REMOVE_ENTRY}: ${scrubber} × ${EVERY_INVISIBLE_SPLIT} now passes for ${named(passing)}; exempt by name the characters that still leak`,
    )
  for (const codePoint of passing)
    if (exemptionFor(exemptions, scrubber, splitByInvisible(codePoint).name) !== undefined)
      problems.push(`${REMOVE_ENTRY}: ${scrubber} × ${splitByInvisible(codePoint).name} now passes`)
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
      names.add(EVERY_INVISIBLE_SPLIT)
      for (const codePoint of INVISIBLE_CODE_POINTS) names.add(splitByInvisible(codePoint).name)
    }
    return names.has(transform) ? [] : [`${scrubber} × ${transform}`]
  })
}
