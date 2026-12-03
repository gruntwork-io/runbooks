/**
 * Secret redaction: one `redactSecrets(s)` applied
 * to all logged CLI stdout/stderr, every error message crossing IPC, and
 * makeLogger output.
 *
 * Four layers, applied in order:
 *  1. Exact-match removal of registered token VALUES (session-env tokens and
 *     the ambient token env vars) — the only safe way to catch GitLab's
 *     unprefixed 64-hex OAuth tokens. The values a caller passes go too,
 *     longest first: `secretValues` picks an environment's.
 *  2. The git URL credential scrubber ((x-access-token|oauth2):<secret>@).
 *  3. An Authorization header's credentials, as a host echoes a request's
 *     headers: a Basic one holds a token encoded, which layer 1 can't see.
 *  4. Token shape regexes (the gh_, github_pat_, and glpat- prefix families).
 */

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

const URL_CREDENTIAL_PATTERN = /(?:x-access-token|oauth2):[^@\s]+@/g
/**
 * An Authorization or Proxy-Authorization header's credentials, in a
 * header line or a JSON echo of one, as a string (`"authorization":"Bearer
 * …"`) or as a list of them, as Go writes an http.Header: the name and the
 * scheme, when there is one, stay.
 */
const AUTHORIZATION_PATTERN =
  /((?:proxy-)?authorization["']?\s*[:=]\s*(?:\[\s*)?["']?(?:[A-Za-z][\w-]*[ \t]+)?)[^\s"',;\]]+/gi
const SHAPE_PATTERNS = [/gh[pousr]_[A-Za-z0-9_]{20,}/g, /github_pat_\w{20,}/g, /glpat-[\w-]{15,}/g]

/**
 * `input` with each registered value and each of `values` at least
 * MIN_SECRET_LENGTH long replaced by `[REDACTED]`, then the URL credentials,
 * an Authorization header's credentials and token shapes. The longest value
 * goes first, so one that holds a shorter one is taken out whole, not left
 * with its tail showing.
 */
export function redactSecrets(input: string, values: Iterable<string> = []): string {
  const secrets = [...knownSecrets, ...values]
    .filter((value) => value.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length)
  let output = input
  for (const secret of secrets) {
    output = output.replaceAll(secret, "[REDACTED]")
  }
  output = output.replace(URL_CREDENTIAL_PATTERN, "[REDACTED]@")
  output = output.replace(AUTHORIZATION_PATTERN, "$1[REDACTED]")
  for (const pattern of SHAPE_PATTERNS) {
    output = output.replace(pattern, "[REDACTED]")
  }
  return output
}

/**
 * The words that make a variable's name a secret's. Each matches only
 * whole: PATH starts with PAT, KEYCHAIN with KEY and AUTHOR (as in
 * GIT_AUTHOR_NAME) with AUTH. So the plural and spelled-out forms are
 * listed. CERT is not one: it names a CA bundle's path (SSL_CERT_FILE,
 * SSL_CERT_DIR), which a TLS error shows, and a certificate is public.
 */
export const SECRET_WORDS: ReadonlySet<string> = new Set([
  "APIKEY",
  "AUTH",
  "BEARER",
  "CERTIFICATE",
  "COOKIE",
  "CRED",
  "CREDENTIAL",
  "CREDENTIALS",
  "CREDS",
  "JWT",
  "KEY",
  "KEYS",
  "PASS",
  "PASSPHRASE",
  "PASSWD",
  "PASSWORDS",
  "PAT",
  "PRIVATE",
  "PWD",
  "SAS",
  "SECRETS",
  "SESSION",
  "SIGNATURE",
  "TOKENS",
])

/**
 * The endings that make a word a secret's, the word alone among them, so a
 * name that fuses one to another word is a secret's: PGPASSWORD, NPMTOKEN.
 */
export const SECRET_ENDINGS: ReadonlyArray<string> = ["PASSWORD", "SECRET", "TOKEN"]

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
