/**
 * Secret redaction: one `redactSecrets(s)` applied
 * to all logged CLI stdout/stderr, every error message crossing IPC, and
 * makeLogger output.
 *
 * Three layers, applied in order:
 *  1. Exact-match removal of registered token VALUES (session-env tokens and
 *     the ambient token env vars) — the only safe way to catch GitLab's
 *     unprefixed 64-hex OAuth tokens. The values a caller passes go too,
 *     longest first: `secretValues` picks an environment's.
 *  2. The git URL credential scrubber ((x-access-token|oauth2):<secret>@).
 *  3. Token shape regexes (the gh_, github_pat_, and glpat- prefix families).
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
const SHAPE_PATTERNS = [/gh[pousr]_[A-Za-z0-9_]{20,}/g, /github_pat_\w{20,}/g, /glpat-[\w-]{15,}/g]

/**
 * `input` with each registered value and each of `values` at least
 * MIN_SECRET_LENGTH long replaced by `[REDACTED]`, then the URL credentials
 * and token shapes. The longest value goes first, so one that holds a
 * shorter one is taken out whole, not left with its tail showing.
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
  for (const pattern of SHAPE_PATTERNS) {
    output = output.replace(pattern, "[REDACTED]")
  }
  return output
}

/**
 * The words that make a variable's name a secret's. A word matches only
 * whole: PATH starts with PAT, KEYCHAIN with KEY and AUTHOR (as in
 * GIT_AUTHOR_NAME) with AUTH. So each word's plural and spelled-out forms
 * are words of their own.
 */
const SECRET_WORDS: ReadonlySet<string> = new Set([
  "TOKEN",
  "TOKENS",
  "SECRET",
  "SECRETS",
  "KEY",
  "KEYS",
  "PASS",
  "PASSWORD",
  "PASSWORDS",
  "PASSWD",
  "PASSPHRASE",
  "PWD",
  "CRED",
  "CREDS",
  "CREDENTIAL",
  "CREDENTIALS",
  "AUTH",
  "SESSION",
  "PAT",
])

/**
 * Whether one of `name`'s words, its runs of letters in any case, is a
 * secret word. `PWD` alone is the shell's working folder, and `OLDPWD` is
 * one word, so neither is a secret's name.
 */
const isSecretName = (name: string): boolean =>
  name !== "PWD" &&
  (name.toUpperCase().match(/[A-Z]+/g) ?? []).some((word) => SECRET_WORDS.has(word))

/**
 * The values of `environment` that are secrets, for `redactSecrets`: each
 * whose name has a secret word, and each named in `declared`, whatever it
 * is called.
 */
export function secretValues(
  environment: Readonly<Record<string, string>>,
  declared: ReadonlySet<string>,
): ReadonlyArray<string> {
  return Object.entries(environment).flatMap(([name, value]) =>
    declared.has(name) || isSecretName(name) ? [value] : [],
  )
}
