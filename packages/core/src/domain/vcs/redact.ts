import { INVISIBLE_CLASS } from "../../document/invisible.ts"

/** The one list of ambient token variables, which the cold-read child strips. */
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

export const MIN_SECRET_LENGTH = 8

export function registerSecret(value: string | undefined): void {
  if (value && value.length >= MIN_SECRET_LENGTH) {
    knownSecrets.add(value)
  }
}

export function clearRegisteredSecrets(): void {
  knownSecrets.clear()
}

const ESC = "\u001B"

const URL_CREDENTIAL_PATTERN = /(?:x-access-token|oauth2):[^@\s]+@/g
const URL_PASSWORD_PATTERN = /(?<=\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#@:]*:[^\s/?#@]+@/g
const AUTHORIZATION_PATTERN = new RegExp(
  String.raw`((?:proxy-)?authorization["']?\s*[:=]\s*(?:\[\s*)?["']?(?:[A-Za-z][\w-]*[ \t]+)?)[^\s"',;\]${ESC}]+`,
  "gi",
)
const TOKEN_PARAMETER_PATTERN = new RegExp(
  String.raw`((?:(?<![A-Za-z0-9])|(?<=${ESC}\[[0-9;]*m))token=)[^\s&#"',;${ESC}]+`,
  "gi",
)
const SHAPE_PATTERNS = [/gh[pousr]_[A-Za-z0-9_]{20,}/g, /github_pat_\w{20,}/g, /glpat-[\w-]{15,}/g]

export const SPLITTING_RUN = new RegExp(
  String.raw`(?:(?![\t\n\r${ESC}])[${INVISIBLE_CLASS}])+`,
  "gu",
)

type Span = readonly [start: number, end: number]

const literal = (secret: string): RegExp =>
  new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu")

function secretSpans(
  text: string,
  secrets: ReadonlyArray<string>,
  whole: ReadonlySet<string>,
): Span[] {
  const spans: Span[] = []
  for (const secret of secrets) {
    for (const found of text.matchAll(literal(secret)))
      spans.push([found.index, found.index + found[0].length])
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + secret.length))
      spans.push([at, at + secret.length])
  }
  const start = text.length - text.trimStart().length
  const end = text.trimEnd().length
  if (start < end && whole.has(text.slice(start, end).toLowerCase())) spans.push([start, end])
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

function merged(spans: ReadonlyArray<Span>): Span[] {
  const out: Array<[number, number]> = []
  for (const [start, end] of [...spans].sort(([a], [b]) => a - b)) {
    const last = out.at(-1)
    if (last !== undefined && start < last[1]) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

function withoutSplitting(text: string): {
  readonly visible: string
  readonly inText: (index: number) => number
} {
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
 * Replaces each secret in `input` with `mark`, whatever its case, split or not by a character a reader doesn't see. A value of `MIN_SECRET_LENGTH` characters or more, counted with the space around it, is replaced inside a text, a shorter one only where it is the whole text, less the space around it. Both match with and without that space, and a half of a surrogate pair at either end matches inside a whole pair.
 */
export function redactSecrets(
  input: string,
  values: Iterable<string> = [],
  { mark = "[REDACTED]" }: { readonly mark?: string } = {},
): string {
  const wanted = [...knownSecrets, ...values].map((value) => value.replace(SPLITTING_RUN, ""))
  const secrets = Array.from(
    new Set(
      wanted
        .filter((value) => value.length >= MIN_SECRET_LENGTH)
        .flatMap((value) => [value, value.trim()])
        .filter((value) => value !== ""),
    ),
  ).sort((a, b) => b.length - a.length)
  const whole = new Set(
    wanted
      .filter((value) => value.length < MIN_SECRET_LENGTH)
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value !== ""),
  )
  const { visible, inText } = withoutSplitting(input)
  let output = ""
  let kept = 0
  for (const [start, end] of merged(secretSpans(visible, secrets, whole))) {
    output += `${input.slice(kept, inText(start))}${mark}`
    kept = inText(end - 1) + 1
  }
  return output + input.slice(kept)
}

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

export const isSecretName = (name: string): boolean =>
  name !== "PWD" &&
  (name.toUpperCase().match(/[A-Z]+/g) ?? []).some(
    (word) => SECRET_WORDS.has(word) || SECRET_ENDINGS.some((ending) => word.endsWith(ending)),
  )

export function secretValues(environment: Readonly<Record<string, string>>): ReadonlyArray<string> {
  return Object.entries(environment).flatMap(([name, value]) => (isSecretName(name) ? [value] : []))
}
