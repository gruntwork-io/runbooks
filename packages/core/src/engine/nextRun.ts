import { Redacted, Result, Schema } from "effect"
import type { BlockId, RunbookPath } from "@runbooks/blocks-core/contract"
import { ContentHash } from "../document/contentHash.ts"
import { invisibleCharactersIn } from "../document/invisible.ts"
import { parseValueTemplate } from "../document/valueTemplate.ts"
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
  | { readonly _tag: "Value" | "Entered"; readonly value: string; readonly sensitive: boolean }
  | { readonly _tag: "Waiting" | "Missing"; readonly sensitive: boolean }

export type HeldSource =
  | { readonly _tag: "Prop"; readonly prop: string }
  | { readonly _tag: "File"; readonly path: RunbookPath }

export type NextRunScripts = readonly [NextRunScript, ...Array<NextRunScript>]

/** Lists the first `LIMITS.maxInvisibleCharacters` invisible characters and counts the rest. */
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

function drafted(
  env: Readonly<Record<string, string>>,
  read: (source: ReferenceSource) => ReferenceRead,
): Drafted | undefined {
  const variables: EnvVariable[] = []
  const toShow: ToShow[] = []
  const hidden: Array<Redacted.Redacted<string>> = []
  for (const [name, template] of Object.entries(env)) {
    const parsed = parseValueTemplate(template)
    if (Result.isFailure(parsed)) return undefined
    const parts: EnvPart[] = []
    let readsHidden = false
    let text = ""
    for (const part of parsed.success) {
      if (part._tag === "Text") {
        parts.push({ _tag: "Text", text: part.text })
        text += part.text
        continue
      }
      const [first = "", ...keys] = part.source._tag === "Input" ? part.source.path : []
      const source: ReferenceSource =
        part.source._tag === "Input"
          ? { _tag: "Input", path: [first, ...keys] }
          : { _tag: "Output", block: part.source.block, key: part.source.key }
      const got = read(source)
      const entered = got._tag === "Entered"
      if (got.sensitive) {
        readsHidden = true
        hidden.push(
          Redacted.make(
            got._tag === "Value"
              ? `=${got.value}`
              : got._tag === "Entered"
                ? `Entered=${got.value}`
                : got._tag,
          ),
        )
        parts.push({ _tag: "Reference", source, state: stateOf(entered, { _tag: "Hidden" }) })
      } else if (got._tag === "Value" || got._tag === "Entered") {
        toShow.push({ value: got.value, parts, at: parts.length, entered })
        parts.push({ _tag: "Reference", source, state: stateOf(entered, SKIPPED) })
        text += got.value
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
    const parsed = parseValueTemplate(template)
    if (Result.isFailure(parsed)) continue
    for (const part of parsed.success)
      if (part._tag === "Reference" && part.source._tag === "Output") {
        const { block, key } = part.source
        outputs.set(block, (outputs.get(block) ?? new Set()).add(key))
      }
  }
  return outputs
}

export function sensitiveNames(
  env: Readonly<Record<string, string>>,
  read: (source: ReferenceSource) => ReferenceRead,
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
  read: (source: ReferenceSource) => ReferenceRead,
): NextRunDraft | undefined {
  const draft = drafted(env, read)
  if (draft === undefined) return undefined
  const view = { document, scripts, env: draft.env }
  let chars = JSON.stringify({ version: MEASURING_VERSION, ...view }).length
  if (chars > LIMITS.maxNextRunChars) return undefined
  for (const { value, parts, at, entered } of draft.toShow) {
    const state = stateOf(entered, { _tag: "Shown", value })
    const more = JSON.stringify(state).length - JSON.stringify(stateOf(entered, SKIPPED)).length
    if (chars + more > LIMITS.maxNextRunChars) break
    chars += more
    const part = parts[at]
    if (part?._tag === "Reference") parts[at] = { ...part, state }
  }
  return { view, hidden: draft.hidden }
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
  const draft = drafted(env, (source) => ({
    _tag: source._tag === "Output" ? "Entered" : "Value",
    value: "",
    sensitive: false,
  }))
  for (const variable of draft?.env ?? [])
    if (variable.parts.length > LIMITS.maxEnvParts)
      problems.push({
        message: `Its \`env\` writes ${variable.name} in ${variable.parts.length} parts, text and \`{{ }}\` values, more than the ${LIMITS.maxEnvParts} Runbooks shows before a run.`,
        prop: "env",
      })
  if (problems.length > 0 || draft === undefined) return problems
  const largest = {
    version: MEASURING_VERSION,
    document: MEASURING_DOCUMENT,
    scripts,
    env: draft.env.map((variable) => ({ ...variable, tooLarge: Number.MAX_SAFE_INTEGER })),
  }
  const chars = JSON.stringify(largest).length
  if (chars > LIMITS.maxNextRunChars)
    problems.push({
      message: `What Runbooks shows before a run, its scripts' details and its \`env\` with every value left out, comes to ${chars} characters, more than the ${LIMITS.maxNextRunChars} it holds. Write \`env\` shorter.`,
      prop: "env",
    })
  return problems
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
