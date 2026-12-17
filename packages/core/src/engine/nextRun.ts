import { Redacted, Result, Schema } from "effect"
import type { BlockId, RunbookPath } from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import { ContentHash } from "../document/contentHash.ts"
import { invisibleCharactersIn } from "../document/invisible.ts"
import {
  ENV_POLICY,
  evaluate,
  largestArm,
  type Looked,
  type Lookup,
  parseTemplate,
  type Piece,
  type Reference,
  references,
} from "../document/valueTemplate.ts"
import { exportLines, unsafeShellWord } from "../domain/exec/blockEnv.ts"
import { variableBytes } from "./env.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"
import {
  type EnvPart,
  type EnvVariable,
  isHidden,
  LIMITS,
  type NextRun,
  type NextRunScript,
  NextRunVersion,
  type EnteredValue,
  type ReferenceSource,
  type ReferenceState,
} from "./protocol.ts"

export type ReferenceRead =
  | { readonly _tag: "Value" | "Entered"; readonly value: FieldValue; readonly sensitive: boolean }
  | { readonly _tag: "Waiting" | "Missing"; readonly sensitive: boolean }

export type HeldSource =
  | { readonly _tag: "Prop"; readonly prop: string }
  | { readonly _tag: "File"; readonly path: RunbookPath }

export type NextRunScripts = readonly [NextRunScript, ...Array<NextRunScript>]

export function nextRunScript(source: HeldSource, text: string, language: string): NextRunScript {
  const invisible: Array<NextRunScript["invisible"][number]> = []
  let found = 0
  for (const at of invisibleCharactersIn(text)) {
    found++
    if (invisible.length < LIMITS.maxInvisibleCharacters) invisible.push(at)
  }
  let lines = 1
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lines++
  const cut = found - invisible.length
  return {
    source: source._tag === "Prop" ? { _tag: "Prop", prop: source.prop } : source,
    language,
    lines,
    invisible,
    ...(cut > 0 ? { invisibleCut: cut } : {}),
  }
}

export interface NextRunDraft {
  readonly view: Omit<NextRun, "version">
  readonly hidden: ReadonlyArray<Redacted.Redacted<string>>
}

interface ToShow {
  readonly value: string
  readonly parts: Array<EnvPart>
  readonly at: number
  readonly entered: boolean
}

interface Drafted {
  readonly env: ReadonlyArray<EnvVariable>
  readonly toShow: ReadonlyArray<ToShow>
  readonly hidden: ReadonlyArray<Redacted.Redacted<string>>
}

const SKIPPED = { _tag: "Skipped" } as const

const stateOf = (entered: boolean, value: EnteredValue): ReferenceState =>
  entered ? { _tag: "Entered", value } : value

const sourceOf = (reference: Reference): ReferenceSource =>
  reference._tag === "Input"
    ? { _tag: "Input", path: [reference.path[0]!, ...reference.path.slice(1)] }
    : { _tag: "Output", block: reference.block, key: reference.key }

const fingerprint = (got: ReferenceRead): Redacted.Redacted<string> =>
  Redacted.make(
    got._tag === "Value"
      ? `=${templateText(got.value)}`
      : got._tag === "Entered"
        ? `Entered=${templateText(got.value)}`
        : got._tag,
  )

const looked = (got: ReferenceRead): Looked =>
  got._tag === "Value" || got._tag === "Entered"
    ? { value: got.value, sensitive: got.sensitive }
    : got._tag === "Waiting"
      ? "waiting"
      : "missing"

const measure = (piece: Piece, reads: ReadonlyMap<Reference, ReferenceRead>): string => {
  if (piece._tag === "Text") return piece.text
  const got = reads.get(piece.ref.source)
  return got !== undefined && !got.sensitive && (got._tag === "Value" || got._tag === "Entered")
    ? templateText(got.value)
    : ""
}

export type ReadReference = (source: ReferenceSource, decides: boolean) => ReferenceRead

export const lookupFrom =
  (read: ReadReference): Lookup =>
  (reference, decides) =>
    looked(read(sourceOf(reference), decides))

function drafted(env: Readonly<Record<string, string>>, read: ReadReference): Drafted | undefined {
  const variables: EnvVariable[] = []
  const toShow: ToShow[] = []
  const hidden: Array<Redacted.Redacted<string>> = []
  for (const [name, template] of Object.entries(env)) {
    const parsed = parseTemplate(template, ENV_POLICY)
    if (Result.isFailure(parsed)) return undefined
    const reads = new Map<Reference, ReferenceRead>()
    const held: Array<{ readonly source: ReferenceSource; readonly got: ReferenceRead }> = []
    const evaluated = evaluate(
      parsed.success,
      (reference, decides) => {
        const source = sourceOf(reference)
        const got = read(source, decides)
        reads.set(reference, got)
        if (got.sensitive) hidden.push(fingerprint(got))
        if (decides && (got.sensitive || got._tag === "Waiting" || got._tag === "Missing"))
          held.push({ source, got })
        return looked(got)
      },
      "use",
    )
    const [first] = held
    if (first !== undefined) {
      const { source, got } = first
      const state: ReferenceState = got.sensitive
        ? stateOf(got._tag === "Entered", { _tag: "Hidden" })
        : { _tag: got._tag === "Waiting" ? "Waiting" : "Missing" }
      const bytes = variableBytes(
        name,
        largestArm(parsed.success, (piece) => measure(piece, reads).length)
          .map((piece) => measure(piece, reads))
          .join(""),
      )
      variables.push({
        name,
        parts: [{ _tag: "Reference", source, state }],
        ...(!got.sensitive && bytes > RUN_ENV_LIMITS.variableBytes ? { tooLarge: bytes } : {}),
      })
      continue
    }
    const parts: EnvPart[] = []
    let readsHidden = false
    let text = ""
    for (const piece of evaluated.pieces) {
      if (piece._tag === "Text") {
        parts.push({ _tag: "Text", text: piece.text })
        text += piece.text
        continue
      }
      const got = reads.get(piece.ref.source)!
      const source = sourceOf(piece.ref.source)
      const entered = got._tag === "Entered"
      if (got.sensitive) {
        readsHidden = true
        parts.push({ _tag: "Reference", source, state: stateOf(entered, { _tag: "Hidden" }) })
      } else if (got._tag === "Value" || got._tag === "Entered") {
        const value = templateText(got.value)
        toShow.push({ value, parts, at: parts.length, entered })
        parts.push({ _tag: "Reference", source, state: stateOf(entered, SKIPPED) })
        text += value
      } else parts.push({ _tag: "Reference", source, state: { _tag: got._tag } })
    }
    const bytes = variableBytes(name, text)
    variables.push({
      name,
      parts,
      ...(!readsHidden && bytes > RUN_ENV_LIMITS.variableBytes ? { tooLarge: bytes } : {}),
    })
  }
  return { env: variables, toShow, hidden }
}

export function envOutputs(
  env: Readonly<Record<string, string>>,
): ReadonlyMap<BlockId, ReadonlySet<string>> {
  const outputs = new Map<BlockId, Set<string>>()
  for (const template of Object.values(env)) {
    const parsed = parseTemplate(template, ENV_POLICY)
    if (Result.isFailure(parsed)) continue
    for (const { reference } of references(parsed.success))
      if (reference._tag === "Output") {
        const { block, key } = reference
        outputs.set(block, (outputs.get(block) ?? new Set()).add(key))
      }
  }
  return outputs
}

export function sensitiveNames(
  env: Readonly<Record<string, string>>,
  read: ReadReference,
): ReadonlySet<string> {
  const names = new Set<string>()
  for (const { name, parts } of drafted(env, read)?.env ?? [])
    if (parts.some((part) => part._tag === "Reference" && isHidden(part.state))) names.add(name)
  return names
}

const MEASURING_VERSION = "0".repeat(32)

export function draftNextRun(
  document: ContentHash,
  scripts: NextRunScripts,
  env: Readonly<Record<string, string>>,
  read: ReadReference,
): NextRunDraft | undefined {
  const draft = drafted(env, read)
  if (draft === undefined) return undefined
  const view = { document, scripts, env: draft.env }
  const chars = JSON.stringify({ version: MEASURING_VERSION, ...view }).length
  if (chars > LIMITS.maxNextRunChars) return undefined
  showWithin(draft.toShow, chars)
  return { view, hidden: draft.hidden }
}

function showWithin(toShow: ReadonlyArray<ToShow>, drawn: number): void {
  let chars = drawn
  for (const { value, parts, at, entered } of toShow) {
    const state = stateOf(entered, { _tag: "Shown", value })
    const more = JSON.stringify(state).length - JSON.stringify(stateOf(entered, SKIPPED)).length
    if (chars + more > LIMITS.maxNextRunChars) break
    chars += more
    const part = parts[at]
    if (part?._tag === "Reference") parts[at] = { ...part, state }
  }
}

export function draftEnv(
  env: Readonly<Record<string, string>>,
  read: ReadReference,
): ReadonlyArray<EnvVariable> | undefined {
  const draft = drafted(env, read)
  if (draft === undefined) return undefined
  showWithin(draft.toShow, JSON.stringify({ version: MEASURING_VERSION, env: draft.env }).length)
  return draft.env
}

const shownValue = (state: ReferenceState): string | undefined =>
  state._tag === "Shown"
    ? state.value
    : state._tag === "Entered" && state.value._tag === "Shown"
      ? state.value.value
      : undefined

const placeholderOf = (source: ReferenceSource): string =>
  `<${source._tag === "Input" ? source.path[0] : source.key}>`

const exportedValue = (parts: ReadonlyArray<EnvPart>, filled: boolean): string =>
  parts
    .map((part) =>
      part._tag === "Text"
        ? part.text
        : ((filled ? shownValue(part.state) : undefined) ?? placeholderOf(part.source)),
    )
    .join("")

export interface EnvExports {
  readonly code: string
  readonly notes: ReadonlyArray<string>
}

export function envExports(variables: ReadonlyArray<EnvVariable>): EnvExports | undefined {
  if (variables.length === 0) return undefined
  const values: Record<string, string> = {}
  const notes: string[] = []
  for (const { name, parts } of variables) {
    const filled = exportedValue(parts, true)
    const why = unsafeShellWord(filled, { lines: true })
    if (why === undefined) {
      values[name] = filled
      continue
    }
    notes.push(`The export of ${name} leaves out its value, as it can't be pasted: ${why}.`)
    const bare = exportedValue(parts, false)
    values[name] = unsafeShellWord(bare, { lines: true }) === undefined ? bare : `<${name}>`
  }
  return { code: exportLines(values), notes }
}

const MEASURING_DOCUMENT = Schema.decodeSync(ContentHash)(`sha256:${"0".repeat(64)}`)

export interface NextRunProblem {
  readonly message: string
  readonly prop?: "env"
}

export function nextRunProblems(
  scripts: ReadonlyArray<NextRunScript>,
  env: Readonly<Record<string, string>>,
): ReadonlyArray<NextRunProblem> {
  const problems: NextRunProblem[] = []
  if (scripts.length > LIMITS.maxNextRunScripts)
    problems.push({
      message: `It runs ${scripts.length} scripts, more than the ${LIMITS.maxNextRunScripts} Runbooks shows before a run.`,
    })
  const names = Object.keys(env).length
  if (names > LIMITS.maxNextRunEnv)
    problems.push({
      message: `Its \`env\` sets ${names} variables, more than the ${LIMITS.maxNextRunEnv} Runbooks shows before a run.`,
      prop: "env",
    })
  const parsed = Object.entries(env).map(([name, template]) => ({
    name,
    template: parseTemplate(template, ENV_POLICY),
  }))
  const variables: EnvVariable[] = []
  for (const { name, template } of parsed) {
    if (Result.isFailure(template)) continue
    const parts = largestArm(template.success, (piece) => JSON.stringify(partOf(piece)).length).map(
      partOf,
    )
    if (parts.length > LIMITS.maxEnvParts)
      problems.push({
        message: `Its \`env\` writes ${name} in ${parts.length} parts, text and \`{{ }}\` values, more than the ${LIMITS.maxEnvParts} Runbooks shows before a run.`,
        prop: "env",
      })
    variables.push({ name, parts, tooLarge: Number.MAX_SAFE_INTEGER })
  }
  if (problems.length > 0 || parsed.some(({ template }) => Result.isFailure(template)))
    return problems
  const largest = {
    version: MEASURING_VERSION,
    document: MEASURING_DOCUMENT,
    scripts,
    env: variables,
  }
  const chars = JSON.stringify(largest).length
  if (chars > LIMITS.maxNextRunChars)
    problems.push({
      message: `What Runbooks shows before a run, its scripts' details and its \`env\` with every value left out, comes to ${chars} characters, more than the ${LIMITS.maxNextRunChars} it holds. Write \`env\` shorter.`,
      prop: "env",
    })
  return problems
}

const partOf = (piece: Piece): EnvPart =>
  piece._tag === "Text"
    ? { _tag: "Text", text: piece.text }
    : {
        _tag: "Reference",
        source: sourceOf(piece.ref.source),
        state: stateOf(piece.ref.source._tag === "Output", SKIPPED),
      }

const toVersion = Schema.decodeSync(NextRunVersion)

export const newNextRunVersion = (): NextRunVersion =>
  toVersion(
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  )

export interface Versioned {
  readonly version: NextRunVersion
  readonly key: string
  readonly hidden: NextRunDraft["hidden"]
}

export function versioned(
  before: Versioned | undefined,
  draft: NextRunDraft,
  moved: boolean,
): Versioned {
  const key = JSON.stringify(draft.view)
  const kept =
    before !== undefined && !moved && before.key === key && sameHidden(before.hidden, draft.hidden)
  return { version: kept ? before.version : newNextRunVersion(), key, hidden: draft.hidden }
}

function sameHidden(
  a: ReadonlyArray<Redacted.Redacted<string>>,
  b: ReadonlyArray<Redacted.Redacted<string>>,
): boolean {
  for (const [at, value] of a.entries()) {
    const other = b[at]
    if (other === undefined || Redacted.value(value) !== Redacted.value(other)) return false
  }
  return true
}
