import { INVISIBLE_CLASS } from "../../document/invisible.ts"

const knownSecrets = new Set<string>()

export const MIN_SECRET_LENGTH = 8

let knownVersion = 0

interface Patterns {
  readonly secrets: ReadonlyArray<{ readonly text: string; readonly pattern: RegExp }>
  readonly whole: ReadonlySet<string>
}

const MAX_COMPILED_LISTS = 32
const MAX_COMPILED_KEY_CHARS = 262_144

const compiledLists = new Map<string, Patterns>()

let compiledKnown: { readonly version: number; readonly patterns: Patterns } | undefined

export function registerSecret(value: string | undefined): void {
  if (value && value.length >= MIN_SECRET_LENGTH && !knownSecrets.has(value)) {
    knownSecrets.add(value)
    knownVersion += 1
  }
}

export function forgetCompiledLists(): void {
  compiledLists.clear()
}

export function compiledListCount(): number {
  return compiledLists.size
}

export function clearRegisteredSecrets(): void {
  knownSecrets.clear()
  knownVersion += 1
  compiledKnown = undefined
  forgetCompiledLists()
}

const ESC = "\u001B"

const URL_CREDENTIAL_PATTERN = /(?:x-access-token|oauth2):[^@\s]+@/g
const URL_PASSWORD_PATTERN = /(?<=\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#@:]*:[^\s/?#@]+@/g
/** ssh and git name the user of an ssh or git address as `user:password@host`, with no scheme before it. */
const LOGIN_PASSWORD_PATTERN =
  /(?<=^|\s)[^\s/:]*:\S+@(?=[^\s@/\\]+(?:: Permission denied \(| \(port \d+\)))/gm
const ASKED_USER_PATTERN = new RegExp(
  String.raw`(could not read Password for '[a-z][a-z0-9+.-]*:\/\/)(?![a-z]+(?:[-._][a-z]+)*@)\S{${MIN_SECRET_LENGTH},}(?=@[^\s@']+')`,
  "g",
)
const AUTHORIZATION_PATTERN = new RegExp(
  String.raw`((?:proxy-)?authorization["']?\s*[:=]\s*(?:\[\s*(?!REDACTED\]))?["']?(?:[A-Za-z][\w-]*[ \t]+)?)(?:\[REDACTED\]|[^\s"',;\]${ESC}]+)`,
  "gi",
)
const TOKEN_PARAMETER_PATTERN = new RegExp(
  String.raw`((?:(?<![A-Za-z0-9])|(?<=${ESC}\[[0-9;:]*m))token=)[^\s&#"',;${ESC}]+`,
  "gi",
)
const SHAPE_PATTERNS = [/gh[pousr]_[A-Za-z0-9_]{20,}/g, /github_pat_\w{20,}/g, /glpat-[\w-]{15,}/g]

export const SPLITTING_RUN = new RegExp(
  String.raw`(?:(?![\t\n\r${ESC}])[${INVISIBLE_CLASS}])+`,
  "gu",
)

const REMOTE_BREAK = /(?<![ \t\r])[ \t\r]*(?:\nremote:[ \t\r]*)+/g

type Span = readonly [start: number, end: number]

const literal = (secret: string): RegExp =>
  new RegExp(`(?=(${secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}))`, "giu")

function secretSpans(text: string, parts: ReadonlyArray<Patterns>, valuesOnly: boolean): Span[] {
  const spans: Span[] = []
  const start = text.length - text.trimStart().length
  const end = text.trimEnd().length
  for (const { secrets, whole } of parts) {
    for (const { text: secret, pattern } of secrets) {
      for (const found of text.matchAll(pattern))
        spans.push([found.index, found.index + (found[1] ?? "").length])
      for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1))
        spans.push([at, at + secret.length])
    }
    if (start < end && whole.has(text.slice(start, end).toLowerCase())) spans.push([start, end])
  }
  if (valuesOnly) return spans
  for (const pattern of [URL_CREDENTIAL_PATTERN, URL_PASSWORD_PATTERN, LOGIN_PASSWORD_PATTERN])
    for (const found of text.matchAll(pattern))
      spans.push([found.index, found.index + found[0].length - 1])
  for (const pattern of [ASKED_USER_PATTERN, AUTHORIZATION_PATTERN, TOKEN_PARAMETER_PATTERN])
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

function without(
  text: string,
  taken: RegExp,
): {
  readonly visible: string
  readonly inText: (index: number) => number
} {
  const runs: Array<readonly [at: number, shift: number]> = []
  let visible = ""
  let from = 0
  for (const found of text.matchAll(taken)) {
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

function patternsOf(values: ReadonlyArray<string>): Patterns {
  const wanted = values.map((value) => value.replace(SPLITTING_RUN, ""))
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
  return { secrets, whole }
}

function knownPatterns(): Patterns {
  if (compiledKnown?.version !== knownVersion)
    compiledKnown = { version: knownVersion, patterns: patternsOf([...knownSecrets]) }
  return compiledKnown.patterns
}

function patternsFor(values: ReadonlyArray<string>): Patterns {
  const key = JSON.stringify(values)
  const hit = compiledLists.get(key)
  if (hit !== undefined) {
    compiledLists.delete(key)
    compiledLists.set(key, hit)
    return hit
  }
  const made = patternsOf(values)
  if (key.length <= MAX_COMPILED_KEY_CHARS) {
    compiledLists.set(key, made)
    const oldest = compiledLists.keys().next()
    if (compiledLists.size > MAX_COMPILED_LISTS && !oldest.done) compiledLists.delete(oldest.value)
  }
  return made
}

/** Replaces each secret in a text with `mark`, whatever its case; a value under `MIN_SECRET_LENGTH` characters is masked only as the whole text. */
export function redactor(
  values: Iterable<string> = [],
  {
    mark = "[REDACTED]",
    valuesOnly = false,
  }: { readonly mark?: string; readonly valuesOnly?: boolean } = {},
): (input: string) => string {
  const own = patternsFor([...values])
  return (input) => {
    const { visible, inText } = without(input, SPLITTING_RUN)
    const parts = valuesOnly ? [own] : [own, knownPatterns()]
    const joined = without(visible, REMOTE_BREAK)
    const wrapped =
      joined.visible === visible
        ? []
        : secretSpans(joined.visible, parts, true).map(([start, end]): Span => [
            joined.inText(start),
            joined.inText(end - 1) + 1,
          ])
    let output = ""
    let kept = 0
    for (const [start, end] of merged([...secretSpans(visible, parts, valuesOnly), ...wrapped])) {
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

export const endsInPartOf = (values: Iterable<string>, text: string): boolean => {
  const { visible } = without(without(text, SPLITTING_RUN).visible, REMOTE_BREAK)
  const said = visible.trimEnd().toLowerCase()
  return patternsFor([...values]).secrets.some(({ text: secret }) => {
    const value = secret.toLowerCase()
    for (let length = Math.min(value.length - 1, said.length); length > 0; length -= 1)
      if (said.endsWith(value.slice(0, length))) return true
    return false
  })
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
  "KEYFILE",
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
