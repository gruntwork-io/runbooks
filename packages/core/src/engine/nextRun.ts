/**
 * A task's next run (`NextRun` in the protocol), drafted from what the
 * session holds: its scripts, each with its invisible characters found, and
 * its `env` filled as a run started now would fill it, a sensitive value
 * `Hidden` whatever it reads. The session gives a draft its version
 * (`NextRunVersion`) and decides when a new one is due; this module reads
 * nothing itself.
 */
import { Redacted, Result, Schema } from "effect"
import type { RunbookPath } from "@runbooks/blocks-core/contract"
import { ContentHash } from "../document/contentHash.ts"
import { invisibleCharactersIn } from "../document/invisible.ts"
import { parseValueTemplate } from "../document/valueTemplate.ts"
import { variableBytes } from "./env.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"
import {
  type EnvPart,
  type EnvVariable,
  LIMITS,
  type NextRun,
  type NextRunScript,
  NextRunVersion,
  type ReferenceSource,
} from "./protocol.ts"

/** What a reference reads now, as the session resolves it for a run started now. */
export type ReferenceRead =
  | { readonly _tag: "Value"; readonly value: string; readonly sensitive: boolean }
  | { readonly _tag: "Waiting" | "Missing"; readonly sensitive: boolean }

/** Where a script is, as its block gives it (`ScriptSource` in the block contract). */
export type HeldSource =
  | { readonly _tag: "Prop"; readonly prop: string }
  | { readonly _tag: "File"; readonly path: RunbookPath }

/** The scripts of a next run, in its block's order. */
export type NextRunScripts = readonly [NextRunScript, ...Array<NextRunScript>]

/**
 * One script of a next run, from its text as the session holds it: its
 * lines, and the first `LIMITS.maxInvisibleCharacters` invisible characters
 * in it, the rest counted.
 */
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

/** A next run but its version, and what the session compares of it but never sends. */
export interface NextRunDraft {
  readonly view: Omit<NextRun, "version">
  /**
   * What each `Hidden` reference reads, in order, which the session holds
   * to tell one draft from another and never sends.
   */
  readonly hidden: ReadonlyArray<Redacted.Redacted<string>>
}

/** A value a draft holds as `Skipped` until it is shown: the parts it is in, and its place there. */
interface ToShow {
  readonly value: string
  readonly parts: Array<EnvPart>
  readonly at: number
}

/** `env` read with `read`, every value `Skipped`, and the values to show in order. */
interface Drafted {
  readonly env: ReadonlyArray<EnvVariable>
  readonly toShow: ReadonlyArray<ToShow>
  readonly hidden: ReadonlyArray<Redacted.Redacted<string>>
}

/**
 * The block's `env` prop read with `read`, each value held `Skipped`, a
 * sensitive one `Hidden`. A variable that reads no `Hidden` value is
 * `tooLarge` when a run would refuse it, counted with what it reads now,
 * a value it waits for or misses as empty. Undefined for a template the
 * parser refuses.
 */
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
      if (got.sensitive) {
        readsHidden = true
        hidden.push(Redacted.make(got._tag === "Value" ? `=${got.value}` : got._tag))
        parts.push({ _tag: "Reference", source, state: { _tag: "Hidden" } })
      } else if (got._tag === "Value") {
        toShow.push({ value: got.value, parts, at: parts.length })
        parts.push({ _tag: "Reference", source, state: { _tag: "Skipped" } })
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

/**
 * The names in `env` whose value reads a sensitive value, read with `read`:
 * those a next run shows with a `Hidden` part. A run refused for its size
 * tells no number that counts one (engine/env.ts `RunEnvLayers.sensitive`).
 * None for a template the parser refuses: the run fails before it counts.
 */
export function sensitiveNames(
  env: Readonly<Record<string, string>>,
  read: (source: ReferenceSource) => ReferenceRead,
): ReadonlySet<string> {
  const names = new Set<string>()
  for (const { name, parts } of drafted(env, read)?.env ?? [])
    if (parts.some((part) => part._tag === "Reference" && part.state._tag === "Hidden"))
      names.add(name)
  return names
}

/** A version's characters, for measuring a next run before it has one. */
const MEASURING_VERSION = "0".repeat(32)

/** What `{"_tag":"Skipped"}` takes as JSON, which a value replaces once shown. */
const SKIPPED_CHARS = JSON.stringify({ _tag: "Skipped" }).length

/**
 * The next run of `scripts`, from the document `document`, with the block's
 * `env` prop read with `read` (`drafted`). Each value is `Shown` while the
 * next run stays within `LIMITS.maxNextRunChars` as JSON, in the order
 * written; from the first that would take it past, each is `Skipped`.
 * Undefined for a template the parser refuses, or a next run past the
 * limit with every value `Skipped`, which the session refuses when the
 * runbook opens (`nextRunProblems`).
 */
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
  for (const { value, parts, at } of draft.toShow) {
    const state = { _tag: "Shown", value } as const
    const more = JSON.stringify(state).length - SKIPPED_CHARS
    if (chars + more > LIMITS.maxNextRunChars) break
    chars += more
    const part = parts[at]
    if (part?._tag === "Reference") parts[at] = { ...part, state }
  }
  return { view, hidden: draft.hidden }
}

/** A document hash, for measuring a next run before the session holds one. */
const MEASURING_DOCUMENT = Schema.decodeSync(ContentHash)(`sha256:${"0".repeat(64)}`)

/** Why a task's next run cannot be shown: a configuration error, at its `env` prop or at the block. */
export interface NextRunProblem {
  readonly message: string
  readonly prop?: "env"
}

/**
 * Why a task's next run cannot be shown, each a configuration error when
 * the runbook opens: more scripts, variables or parts than a next run holds
 * (`LIMITS.maxNextRunScripts`, `maxNextRunEnv`, `maxEnvParts`), or scripts
 * and an `env` that pass `LIMITS.maxNextRunChars` as JSON at their largest,
 * every value `Skipped` and every variable `tooLarge`. A reference reads
 * `Skipped` or less (`Hidden`, `Waiting`, `Missing`), so no next run of
 * these passes the limit once this holds. Each names a limit, never a value.
 */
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
  const draft = drafted(env, () => ({ _tag: "Value", value: "", sensitive: false }))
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

/** A new version: 128 random bits, as 32 lowercase hex digits (`NextRunVersion`). */
export const newNextRunVersion = (): NextRunVersion =>
  toVersion(
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  )

/** A next run's version, with what it was drafted from: the view as JSON, and what its `Hidden` references read, never sent. */
export interface Versioned {
  readonly version: NextRunVersion
  readonly key: string
  readonly hidden: NextRunDraft["hidden"]
}

/**
 * The version `draft` goes out with, given the one before (`NextRunVersion`):
 * the same while nothing the next run reads moved (`moved`: a SetValues to a
 * form it reads, an output published or withdrawn by a block it reads,
 * equal or not) and it drafts the same, its `Hidden` values too; else a new
 * one. A next run that drafts the same with nothing moved keeps its version
 * however often it is drafted.
 */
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

/**
 * Whether two drafts' `Hidden` references read the same: compared here, and
 * never sent. Only drafts with the same view are compared, which hold as
 * many.
 */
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
