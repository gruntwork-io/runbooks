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

let knownVersion = 0

export function registerSecret(value: string | undefined): void {
  if (value && value.length >= MIN_SECRET_LENGTH && !knownSecrets.has(value)) {
    knownSecrets.add(value)
    knownVersion += 1
  }
}

export function clearRegisteredSecrets(): void {
  knownSecrets.clear()
  knownVersion += 1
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

interface Compiled {
  readonly version: number
  readonly valuesOnly: boolean
  readonly secrets: ReadonlyArray<{ readonly text: string; readonly pattern: RegExp }>
  readonly whole: ReadonlySet<string>
}

const literal = (secret: string): RegExp =>
  new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu")

function secretSpans(text: string, { secrets, whole, valuesOnly }: Compiled): Span[] {
  const spans: Span[] = []
  for (const { text: secret, pattern } of secrets) {
    for (const found of text.matchAll(pattern))
      spans.push([found.index, found.index + found[0].length])
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + secret.length))
      spans.push([at, at + secret.length])
  }
  const start = text.length - text.trimStart().length
  const end = text.trimEnd().length
  if (start < end && whole.has(text.slice(start, end).toLowerCase())) spans.push([start, end])
  if (valuesOnly) return spans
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

function compile(values: ReadonlyArray<string>, valuesOnly: boolean): Compiled {
  const wanted = [...(valuesOnly ? [] : knownSecrets), ...values].map((value) =>
    value.replace(SPLITTING_RUN, ""),
  )
  const long = wanted.filter((value) => value.length >= MIN_SECRET_LENGTH)
  const secrets = Array.from(
    new Set(
      long
        .flatMap((value) => {
          const trimmed = value.trim()
          return trimmed.length >= MIN_SECRET_LENGTH ? [value, trimmed] : [value]
        })
        .filter((value) => value !== ""),
    ),
  )
    .sort((a, b) => b.length - a.length)
    .map((text) => ({ text, pattern: literal(text) }))
  const whole = new Set(
    wanted
      .filter((value) => value.trim().length < MIN_SECRET_LENGTH)
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value !== ""),
  )
  return { version: knownVersion, valuesOnly, secrets, whole }
}

const MAX_COMPILED_LISTS = 32
const MAX_COMPILED_KEY_CHARS = 262_144

const compiledLists = new Map<string, Compiled>()

/** The patterns of `values` and the known secrets, compiled once per list of values until a known secret is registered or cleared. A list over `MAX_COMPILED_KEY_CHARS` characters is compiled each time, and the least recently used of more than `MAX_COMPILED_LISTS` is dropped. */
function compiledFor(values: ReadonlyArray<string>, valuesOnly: boolean): Compiled {
  const key = `${valuesOnly ? "values" : "all"} ${JSON.stringify(values)}`
  const hit = compiledLists.get(key)
  if (hit !== undefined && hit.version === knownVersion) {
    compiledLists.delete(key)
    compiledLists.set(key, hit)
    return hit
  }
  const made = compile(values, valuesOnly)
  compiledLists.delete(key)
  if (key.length <= MAX_COMPILED_KEY_CHARS) {
    compiledLists.set(key, made)
    const oldest = compiledLists.keys().next()
    if (compiledLists.size > MAX_COMPILED_LISTS && !oldest.done) compiledLists.delete(oldest.value)
  }
  return made
}

/**
 * Replaces each secret in a text with `mark`, whatever its case, split or not by a character a reader doesn't see. A value of `MIN_SECRET_LENGTH` characters or more, counted with the space around it, is replaced inside a text as given, and without that space too when that leaves `MIN_SECRET_LENGTH` or more. What is shorter without the space is replaced only where it is the whole text, less the space around it, as is a value that was shorter to begin with. A half of a surrogate pair at either end matches inside a whole pair. A secret registered after it is made applies to the texts it is given from then on. With `valuesOnly`, only `values` are replaced: no registered secret and no token, URL credential or header.
 */
export function redactor(
  values: Iterable<string> = [],
  {
    mark = "[REDACTED]",
    valuesOnly = false,
  }: { readonly mark?: string; readonly valuesOnly?: boolean } = {},
): (input: string) => string {
  const given = [...values]
  let compiled = compiledFor(given, valuesOnly)
  return (input) => {
    if (compiled.version !== knownVersion) compiled = compiledFor(given, valuesOnly)
    const { visible, inText } = withoutSplitting(input)
    let output = ""
    let kept = 0
    for (const [start, end] of merged(secretSpans(visible, compiled))) {
      output += `${input.slice(kept, inText(start))}${mark}`
      kept = inText(end - 1) + 1
    }
    return output + input.slice(kept)
  }
}

export function redactSecrets(
  input: string,
  values: Iterable<string> = [],
  options: { readonly mark?: string } = {},
): string {
  return redactor(values, options)(input)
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
