/**
 * Secret redaction: one `redactSecrets(s)` applied
 * to all logged CLI stdout/stderr, every error message crossing IPC, and
 * makeLogger output.
 *
 * Four layers, each finding where secrets are, taken out together:
 *  1. Exact-match removal of registered token VALUES (session-env tokens and
 *     the ambient token env vars) — the only safe way to catch GitLab's
 *     unprefixed 64-hex OAuth tokens. The values a caller passes go too:
 *     `secretValues` picks an environment's.
 *  2. A URL's credentials: git's ((x-access-token|oauth2):<secret>@), and
 *     any URL's user and password (https://user:<secret>@host).
 *  3. An Authorization header's credentials, as a host echoes a request's
 *     headers: a Basic one holds a token encoded, which layer 1 can't see.
 *     A token parameter's value (token=, private_token=) too.
 *  4. Token shape regexes (the gh_, github_pat_, and glpat- prefix families).
 *
 * Each looks at the text with the characters a reader doesn't see taken
 * out (`SPLITTING_RUN`), so a zero-width space, a bidi override or a
 * variation selector can't split a secret it would miss.
 */

import { INVISIBLE_CLASS } from "../../document/invisible.ts"

/**
 * Every ambient token env var across providers — the single statement of the
 * list. The redaction registration and the child-env strip tables (e.g.
 * the cold-read child) both read it; gitlab/auth.ts keeps its own
 * glab-precedence-ordered subset.
 */
export const VCS_TOKEN_ENV_VARS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GITLAB_TOKEN",
  "GITLAB_ACCESS_TOKEN",
  "OAUTH_TOKEN",
] as const

const knownSecrets = new Set<string>()

/**
 * A value shorter than this is not looked for: so short a string turns up in
 * ordinary text, and a degenerate one would redact everything.
 */
export const MIN_SECRET_LENGTH = 8

/**
 * Register a token VALUE for exact-match redaction. Called wherever main
 * learns a token: launch-time env reads, detection results, PAT entry, and
 * OAuth completion. Values only — never logged, never enumerable from
 * outside this module.
 */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= MIN_SECRET_LENGTH) {
    knownSecrets.add(value)
  }
}

/** Exposed for tests only. */
export function clearRegisteredSecrets(): void {
  knownSecrets.clear()
}

/**
 * ESC, which starts an ANSI colour sequence in log text. A value stops at
 * one, so the sequence that follows it stays, and a name may follow one.
 */
const ESC = "\u001B"

/** A git URL's credentials, with or without a scheme before them; the `@` stays. */
const URL_CREDENTIAL_PATTERN = /(?:x-access-token|oauth2):[^@\s]+@/g
/** Any URL's user and password, after its scheme; the `@` stays. */
const URL_PASSWORD_PATTERN = /(?<=\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#@:]*:[^\s/?#@]+@/g
/**
 * An Authorization or Proxy-Authorization header's credentials, in a
 * header line or a JSON echo of one, as a string (`"authorization":"Bearer
 * …"`) or as a list of them, as Go writes an http.Header: the name and the
 * scheme, when there is one, stay. The value stops at ESC.
 */
const AUTHORIZATION_PATTERN = new RegExp(
  String.raw`((?:proxy-)?authorization["']?\s*[:=]\s*(?:\[\s*)?["']?(?:[A-Za-z][\w-]*[ \t]+)?)[^\s"',;\]${ESC}]+`,
  "gi",
)
/**
 * A token parameter's value, as a query string or a log line writes one: a
 * name whose last word is `token`, as `token=`, `private_token=` and
 * `impersonated_token=` are, and `mytoken=` and `token_count=` are not.
 * The name starts after a character that is no letter or digit, or after
 * an ANSI colour sequence, which ends in one. The value stops at ESC.
 */
const TOKEN_PARAMETER_PATTERN = new RegExp(
  String.raw`((?:(?<![A-Za-z0-9])|(?<=${ESC}\[[0-9;]*m))token=)[^\s&#"',;${ESC}]+`,
  "gi",
)
const SHAPE_PATTERNS = [/gh[pousr]_[A-Za-z0-9_]{20,}/g, /github_pat_\w{20,}/g, /glpat-[\w-]{15,}/g]

/**
 * A run of the characters redaction looks past: each the window marks
 * (`INVISIBLE_CHARACTER`, so one set of characters), and U+FE0F. One
 * draws as nothing, so a secret it splits reads whole to a person, and once
 * marked (`markedInvisible`) its halves show either side of the mark.
 *
 * Marking passes U+FE0F after an emoji, and a secret it splits still
 * reads whole, so redaction looks past it wherever it is. Redaction keeps ESC, which
 * marking marks: ESC starts an ANSI colour sequence in log text, so a
 * pattern's value stops at it, and the sequence's reset is not taken out
 * with the value. A tab and a line break are kept too, so a value stops at
 * the end of its line. Each character of a run is checked, so an invisible
 * character just before one of these doesn't take it into the run.
 */
export const SPLITTING_RUN = new RegExp(
  String.raw`(?:(?![\t\n\r${ESC}])[${INVISIBLE_CLASS}])+`,
  "gu",
)

/** Where a secret is in a text: from `start` up to `end`. */
type Span = readonly [start: number, end: number]

/** Each place in `text` a secret is, in any order: each of `secrets`, then each pattern's match. */
function secretSpans(text: string, secrets: ReadonlyArray<string>): Span[] {
  const spans: Span[] = []
  for (const secret of secrets)
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + secret.length))
      spans.push([at, at + secret.length])
  // A match's `@` stays, and a header's or a parameter's name before its value.
  for (const pattern of [URL_CREDENTIAL_PATTERN, URL_PASSWORD_PATTERN])
    for (const found of text.matchAll(pattern))
      spans.push([found.index, found.index + found[0].length - 1])
  for (const pattern of [AUTHORIZATION_PATTERN, TOKEN_PARAMETER_PATTERN])
    for (const found of text.matchAll(pattern))
      spans.push([found.index + (found[1] ?? "").length, found.index + found[0].length])
  for (const pattern of SHAPE_PATTERNS)
    for (const found of text.matchAll(pattern))
      spans.push([found.index, found.index + found[0].length])
  return spans
}

/** `spans` in order, each set that overlaps as one: two secrets that overlap are taken out whole. */
function merged(spans: ReadonlyArray<Span>): Span[] {
  const out: Array<[number, number]> = []
  for (const [start, end] of [...spans].sort(([a], [b]) => a - b)) {
    const last = out.at(-1)
    if (last !== undefined && start < last[1]) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

/**
 * `text` without its splitting characters (`SPLITTING_RUN`), and where each of
 * its units is in `text`: so a secret is found as a person reads it, and
 * taken out of the text as written.
 */
function withoutSplitting(text: string): {
  readonly visible: string
  readonly inText: (index: number) => number
} {
  // Each run's place in `visible`, and how many units of `text` come before that place, it too.
  const runs: Array<readonly [at: number, shift: number]> = []
  let visible = ""
  let from = 0
  for (const found of text.matchAll(SPLITTING_RUN)) {
    visible += text.slice(from, found.index)
    runs.push([visible.length, (runs.at(-1)?.[1] ?? 0) + found[0].length])
    from = found.index + found[0].length
  }
  visible += text.slice(from)
  const inText = (index: number) => {
    // The last run at or before `index`, found by halving.
    let [low, high] = [0, runs.length]
    while (low < high) {
      const mid = (low + high) >> 1
      if ((runs[mid]?.[0] ?? Infinity) <= index) low = mid + 1
      else high = mid
    }
    return index + (runs[low - 1]?.[1] ?? 0)
  }
  return { visible, inText }
}

/**
 * `input` with each registered value and each of `values` at least
 * MIN_SECRET_LENGTH long replaced by `[REDACTED]`, and the URL credentials,
 * a URL's password, an Authorization header's credentials, a token
 * parameter's value and token shapes. Secrets that overlap, as a value
 * that holds a shorter one does, are taken out as one, not left with a
 * tail showing.
 *
 * Each is found in `input` and the values with their splitting characters
 * taken out (`withoutSplitting`), so none can split a secret. Those outside a
 * secret stay, for a reader's marks to show; those inside one go with it.
 */
export function redactSecrets(input: string, values: Iterable<string> = []): string {
  const secrets = [...knownSecrets, ...values]
    .map((value) => value.replace(SPLITTING_RUN, ""))
    .filter((value) => value.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length)
  const { visible, inText } = withoutSplitting(input)
  let output = ""
  let kept = 0
  for (const [start, end] of merged(secretSpans(visible, secrets))) {
    output += `${input.slice(kept, inText(start))}[REDACTED]`
    kept = inText(end - 1) + 1
  }
  return output + input.slice(kept)
}

/**
 * The words that make a variable's name a secret's. Each matches only
 * whole: PATH starts with PAT, KEYCHAIN with KEY and AUTHOR (as in
 * GIT_AUTHOR_NAME) with AUTH. So the plural and spelled-out forms are
 * listed. CERT is not one: it names a CA bundle's path (SSL_CERT_FILE,
 * SSL_CERT_DIR), which a TLS error shows, and a certificate is public.
 */
export const SECRET_WORDS: ReadonlySet<string> = new Set([
  "AUTH",
  "BEARER",
  "CERTIFICATE",
  "COOKIE",
  "COOKIES",
  "CRED",
  "CREDENTIAL",
  "CREDENTIALS",
  "CREDS",
  "HMAC",
  "JWT",
  "KEY",
  "KEYS",
  "PASS",
  "PASSPHRASE",
  "PASSWD",
  "PAT",
  "PRIVATE",
  "PWD",
  "SAS",
  "SESSION",
  "SIGNATURE",
  "SIGNATURES",
])

/**
 * The endings that make a word a secret's, the word alone among them, so a
 * name that fuses one to another word is a secret's: PGPASSWORD, NPMTOKENS,
 * MYSECRETS, STRIPEAPIKEY. None is a bare KEY: it would take MONKEY and
 * TURKEY.
 */
export const SECRET_ENDINGS: ReadonlyArray<string> = [
  "APIKEY",
  "PASSWORD",
  "PASSWORDS",
  "PRIVATEKEY",
  "SECRET",
  "SECRETKEY",
  "SECRETS",
  "TOKEN",
  "TOKENS",
]

/**
 * Whether a variable named `name` holds a secret: one of its words, its
 * runs of letters in any case, is a secret word or ends in a secret
 * ending. `PWD` alone is the shell's working folder, and `OLDPWD` is one
 * word, so neither is a secret's name.
 */
export const isSecretName = (name: string): boolean =>
  name !== "PWD" &&
  (name.toUpperCase().match(/[A-Z]+/g) ?? []).some(
    (word) => SECRET_WORDS.has(word) || SECRET_ENDINGS.some((ending) => word.endsWith(ending)),
  )

/** The values of `environment` whose names are secrets' (`isSecretName`), for `redactSecrets`. */
export function secretValues(environment: Readonly<Record<string, string>>): ReadonlyArray<string> {
  return Object.entries(environment).flatMap(([name, value]) => (isSecretName(name) ? [value] : []))
}
