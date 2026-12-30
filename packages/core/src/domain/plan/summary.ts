import { Predicate, Schema, Struct } from "effect"
import { cutText } from "../../cut-text.ts"
import { nestsTooDeeply, TOO_DEEP } from "./jsonLimits.ts"

/** Most destructive first, the order the summary sorts resources in and the window lists them. */
export const PLAN_ACTIONS = [
  "delete",
  "replace",
  "forget",
  "update",
  "create",
  "import",
  "move",
  "read",
] as const

export const PlanAction = Schema.Literals(PLAN_ACTIONS)
export type PlanAction = typeof PlanAction.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const PlanAttributeChange = Schema.Struct({
  path: Schema.String,
  before: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.String),
  changesPastCut: Schema.optionalKey(Schema.Literal(true)),
  unknownAfter: Schema.optionalKey(Schema.Literal(true)),
  sensitive: Schema.optionalKey(Schema.Literal(true)),
  forcesReplacement: Schema.optionalKey(Schema.Literal(true)),
  nullSide: Schema.optionalKey(Schema.Literals(["before", "after"])),
})
export type PlanAttributeChange = typeof PlanAttributeChange.Type

export const PlanResourceChange = Schema.Struct({
  address: Schema.String,
  action: PlanAction,
  previousAddress: Schema.optionalKey(Schema.String),
  importing: Schema.optionalKey(Schema.Literal(true)),
  actionReason: Schema.optionalKey(Schema.String),
  createBeforeDestroy: Schema.optionalKey(Schema.Literal(true)),
  attributes: Schema.Array(PlanAttributeChange),
  omittedAttributes: Schema.optionalKey(Count),
  /** OpenTofu's unchanged count can be lower: it always prints `id`, `name` and `tags`. */
  unchangedAttributes: Schema.optionalKey(Count),
})
export type PlanResourceChange = typeof PlanResourceChange.Type

export const PlanCounts = Schema.Struct({
  add: Count,
  change: Count,
  destroy: Count,
  replace: Count,
  import: Count,
  forget: Count,
  move: Count,
})
export type PlanCounts = typeof PlanCounts.Type

export const UnitResult = Schema.Literals(["succeeded", "failed", "early exit", "excluded"])
export type UnitResult = typeof UnitResult.Type

export const PlanOutputChange = Schema.Struct({ name: Schema.String, action: PlanAction })

export const UnitOutcome = Schema.Literals([
  "planned",
  "plannedOnRetry",
  "noChanges",
  "failed",
  "errorIgnored",
  "erroredPartway",
  "stoppedEarly",
  "excluded",
  "unreadable",
  "noPlan",
])
export type UnitOutcome = typeof UnitOutcome.Type

export const PlanUnit = Schema.Struct({
  name: Schema.String,
  planned: Schema.Boolean,
  outcome: UnitOutcome,
  errored: Schema.optionalKey(Schema.Literal(true)),
  error: Schema.optionalKey(Schema.String),
  counts: PlanCounts,
  resources: Schema.Array(PlanResourceChange),
  omittedResources: Schema.optionalKey(Count),
  outputs: Schema.Array(PlanOutputChange),
  omittedOutputs: Schema.optionalKey(Count),
  result: Schema.optionalKey(UnitResult),
  reason: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.String),
})
export type PlanUnit = typeof PlanUnit.Type

export const PlanSummary = Schema.Struct({
  units: Schema.Array(PlanUnit),
  totals: PlanCounts,
  omittedUnits: Schema.optionalKey(Count),
  unread: Schema.optionalKey(Schema.Literal(true)),
})
export type PlanSummary = typeof PlanSummary.Type

const SavedUnit = PlanUnit.mapFields(Struct.omit(["outcome"]))
type SavedUnit = typeof SavedUnit.Type

export const SavedPlan = Schema.Struct({ ...PlanSummary.fields, units: Schema.Array(SavedUnit) })
export type SavedPlan = typeof SavedPlan.Type

const MAX_RESOURCES = 500
const MAX_ATTRIBUTES = 100
const MAX_VALUE_CHARS = 300
const MAX_OUTPUTS = 500
const MAX_TEXT_CHARS = 4096

const bounded = (text: string): string =>
  text.length <= MAX_TEXT_CHARS ? text : `${cutText(text, MAX_TEXT_CHARS - 1)}…`

type Counting = { -readonly [K in keyof PlanCounts]: number }

export const emptyCounts = (): Counting => ({
  add: 0,
  change: 0,
  destroy: 0,
  replace: 0,
  import: 0,
  forget: 0,
  move: 0,
})

export function hasChanges(counts: PlanCounts): boolean {
  return Object.values(counts).some((n) => n > 0)
}

const addCounts = (a: PlanCounts, b: PlanCounts): Counting => ({
  add: a.add + b.add,
  change: a.change + b.change,
  destroy: a.destroy + b.destroy,
  replace: a.replace + b.replace,
  import: a.import + b.import,
  forget: a.forget + b.forget,
  move: a.move + b.move,
})

function outcomeOf(unit: SavedUnit): UnitOutcome {
  if (unit.reason === "error ignored") return "errorIgnored"
  if (unit.result === "failed") return "failed"
  if (unit.errored) return "erroredPartway"
  if (unit.error) return "unreadable"
  if (unit.result === "early exit") return "stoppedEarly"
  if (unit.result === "excluded") return "excluded"
  if (!unit.planned) return "noPlan"
  if (!hasChanges(unit.counts) && unit.outputs.length + (unit.omittedOutputs ?? 0) === 0) {
    return "noChanges"
  }
  return unit.reason === "retry succeeded" ? "plannedOnRetry" : "planned"
}

const decided = (unit: SavedUnit): PlanUnit => ({ ...unit, outcome: outcomeOf(unit) })

export const decidedPlan = (saved: SavedPlan): PlanSummary => ({
  ...saved,
  units: saved.units.map(decided),
})

const unplannedUnit = (name: string): SavedUnit => ({
  name,
  planned: false,
  counts: emptyCounts(),
  resources: [],
  outputs: [],
})

const unreadUnit = (name: string, error: string): PlanUnit =>
  decided({ ...unplannedUnit(name), error })

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

const isObject = Predicate.isObject

export function isPlanJson(value: unknown): value is { readonly [key: string]: unknown } {
  return (
    isObject(value) &&
    typeof value["format_version"] === "string" &&
    ("resource_changes" in value || "planned_values" in value)
  )
}

function actionOf(actions: unknown): PlanAction | null {
  if (!Array.isArray(actions)) return null
  const set = new Set(actions)
  if (set.has("delete") && set.has("create")) return "replace"
  if (set.has("create")) return "create"
  if (set.has("delete")) return "delete"
  if (set.has("update")) return "update"
  if (set.has("forget")) return "forget"
  if (set.has("read")) return "read"
  return null
}

function marked(mask: unknown, path: readonly (string | number)[]): boolean {
  let node = mask
  for (const key of path) {
    if (node === true) return true
    if (Array.isArray(node) && typeof key === "number") node = node[key]
    else if (isObject(node) && typeof key === "string") node = node[key]
    else return false
  }
  return node === true
}

function marksAny(mask: unknown): boolean {
  if (mask === true) return true
  if (Array.isArray(mask)) return mask.some(marksAny)
  if (isObject(mask)) return Object.values(mask).some(marksAny)
  return false
}

const marksAnyAt = (mask: unknown, path: readonly (string | number)[]): boolean =>
  marked(mask, path) || marksAny(maskAt(mask, path))

function maskAt(mask: unknown, path: readonly (string | number)[]): unknown {
  let node = mask
  for (const key of path) {
    if (Array.isArray(node) && typeof key === "number") node = node[key]
    else if (isObject(node) && typeof key === "string") node = node[key]
    else return undefined
  }
  return node
}

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/

const formatPath = (path: readonly (string | number)[]): string => bounded(formatPathWhole(path))

const formatPathWhole = (path: readonly (string | number)[]): string =>
  path
    .map((key, i) =>
      typeof key === "number"
        ? `[${key}]`
        : !PLAIN_KEY.test(key)
          ? `[${JSON.stringify(key)}]`
          : i === 0
            ? key
            : `.${key}`,
    )
    .join("")

const CUT_LEAD = 60

function firstDifference(a: string | undefined, b: string | undefined): number {
  if (a === undefined || b === undefined) return 0
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return i
}

function changeEnds(a: string, b: string, from: number): [number, number] {
  let i = a.length
  let j = b.length
  while (i > from && j > from && a[i - 1] === b[j - 1]) {
    i--
    j--
  }
  return [i, j]
}

function cutPoint(text: string, at: number): number {
  if (at >= text.length) return text.length
  for (let i = text.indexOf("\\"); i !== -1 && i < at;) {
    const end = i + (text[i + 1] === "u" ? 6 : 2)
    if (at < end) return i
    i = text.indexOf("\\", end)
  }
  const code = text.charCodeAt(at)
  return code >= 0xdc00 && code <= 0xdfff ? at - 1 : at
}

function cutFrom(text: string, start: number): { text: string; end: number } {
  if (start === 0 && text.length <= MAX_VALUE_CHARS) return { text, end: text.length }
  const from = cutPoint(text, start)
  const to = cutPoint(text, from + MAX_VALUE_CHARS)
  return {
    text: `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`,
    end: to,
  }
}

function cutValues(
  before: string | undefined,
  after: string | undefined,
): { before: string | undefined; after: string | undefined; changesPastCut: boolean } {
  const longest = Math.max(before?.length ?? 0, after?.length ?? 0)
  if (longest <= MAX_VALUE_CHARS) return { before, after, changesPastCut: false }
  const differsAt = firstDifference(before, after)
  const start = differsAt > MAX_VALUE_CHARS - CUT_LEAD ? differsAt - CUT_LEAD : 0
  const cutBefore = before === undefined ? undefined : cutFrom(before, start)
  const cutAfter = after === undefined ? undefined : cutFrom(after, start)
  let changesPastCut = false
  if (before !== undefined && after !== undefined && cutBefore && cutAfter) {
    const [beforeEnd, afterEnd] = changeEnds(before, after, differsAt)
    changesPastCut = beforeEnd > cutBefore.end || afterEnd > cutAfter.end
  }
  return { before: cutBefore?.text, after: cutAfter?.text, changesPastCut }
}

function diffLeaves(
  before: Json | undefined,
  after: Json | undefined,
  masks: {
    beforeSensitive: unknown
    afterSensitive: unknown
    afterUnknown: unknown
    secrets: readonly string[]
  },
  path: (string | number)[],
  out: PlanAttributeChange[],
  replacePaths: readonly (readonly (string | number)[])[],
): void {
  const sensitive = marked(masks.beforeSensitive, path) || marked(masks.afterSensitive, path)
  const unknownAfter = marked(masks.afterUnknown, path)
  const forcesReplacement = replacePaths.some(
    (p) => p.length > 0 && p.length <= path.length && p.every((key, i) => key === path[i]),
  )

  const bothContainers =
    !sensitive &&
    !unknownAfter &&
    isContainer(before) &&
    isContainer(after) &&
    Array.isArray(before) === Array.isArray(after)
  const unknownPart = maskAt(masks.afterUnknown, path) as Json | undefined
  const oneSidedContainer =
    !sensitive &&
    !unknownAfter &&
    ((isNonEmptyContainer(before) && (after === undefined || after === null)) ||
      ((isNonEmptyContainer(after) || isNonEmptyContainer(unknownPart)) &&
        (before === undefined || before === null)))

  if (bothContainers || oneSidedContainer) {
    const nullSide =
      oneSidedContainer && path.length > 0
        ? before === null
          ? "before"
          : after === null
            ? "after"
            : undefined
        : undefined
    if (nullSide) {
      out.push({
        path: formatPath(path),
        nullSide,
        ...(forcesReplacement ? { forcesReplacement: true } : {}),
      })
    }
    const keys = new Set<string | number>()
    // A value only known after apply is missing from `after`: its key is only in after_unknown.
    for (const side of [before, after, unknownPart]) {
      if (Array.isArray(side)) side.forEach((_, i) => keys.add(i))
      else if (isObject(side)) Object.keys(side).forEach((k) => keys.add(k))
    }
    for (const key of keys) {
      const child = (side: Json | undefined): Json | undefined =>
        side === null || side === undefined
          ? undefined
          : Array.isArray(side)
            ? typeof key === "number"
              ? side[key]
              : undefined
            : typeof key === "string" && isObject(side) && Object.hasOwn(side, key)
              ? side[key]
              : undefined
      diffLeaves(child(before), child(after), masks, [...path, key], out, replacePaths)
    }
    return
  }

  if (
    !sensitive &&
    ((isContainer(before) && marksAnyAt(masks.beforeSensitive, path)) ||
      (isContainer(after) && marksAnyAt(masks.afterSensitive, path)))
  ) {
    out.push({
      path: formatPath(path),
      sensitive: true,
      ...(unknownAfter ? { unknownAfter: true } : {}),
      ...(forcesReplacement ? { forcesReplacement: true } : {}),
    })
    return
  }

  const beforeJson = before === undefined || before === null ? undefined : JSON.stringify(before)
  const afterJson =
    unknownAfter || after === undefined || after === null ? undefined : JSON.stringify(after)
  if (!unknownAfter && beforeJson === afterJson) return
  const holdsSecret = [beforeJson, afterJson].some(
    (text) => text !== undefined && masks.secrets.some((secret) => text.includes(secret)),
  )
  const { before: beforeText, after: afterText, changesPastCut } = cutValues(beforeJson, afterJson)

  const hidden = sensitive || holdsSecret
  out.push({
    path: formatPath(path),
    ...(hidden ? { sensitive: true } : {}),
    ...(!hidden && beforeText !== undefined ? { before: beforeText } : {}),
    ...(!hidden && afterText !== undefined ? { after: afterText } : {}),
    ...(!hidden && changesPastCut ? { changesPastCut: true } : {}),
    ...(unknownAfter ? { unknownAfter: true } : {}),
    ...(forcesReplacement ? { forcesReplacement: true } : {}),
  })
}

function countUnchanged(before: unknown, after: unknown, afterUnknown: unknown): number {
  if (!isObject(before) || !isObject(after)) return 0
  let count = 0
  for (const [key, value] of Object.entries(before)) {
    const next = after[key]
    if (value === null || value === undefined || next === null || next === undefined) continue
    if (marksAnyAt(afterUnknown, [key])) continue
    if (JSON.stringify(value) === JSON.stringify(next)) count++
  }
  return count
}

const isContainer = Predicate.isObjectOrArray

const isNonEmptyContainer = (value: Json | undefined): boolean =>
  (Array.isArray(value) && value.length > 0) || (isObject(value) && Object.keys(value).length > 0)

const MIN_SECRET_CHARS = 4

function collectMarked(value: unknown, mask: unknown, out: Set<string>): void {
  if (mask === true) {
    const walk = (v: unknown): void => {
      if (typeof v === "string" || typeof v === "number") {
        const text = JSON.stringify(String(v)).slice(1, -1)
        if (text.length >= MIN_SECRET_CHARS) out.add(text)
      } else if (Array.isArray(v)) v.forEach(walk)
      else if (isObject(v)) Object.values(v).forEach(walk)
    }
    walk(value)
  } else if (Array.isArray(mask) && Array.isArray(value)) {
    mask.forEach((m, i) => collectMarked(value[i], m, out))
  } else if (isObject(mask) && isObject(value)) {
    for (const [key, m] of Object.entries(mask)) collectMarked(value[key], m, out)
  }
}

const objectAt = (value: unknown, key: string): { readonly [key: string]: unknown } => {
  const at = isObject(value) ? value[key] : undefined
  return isObject(at) ? at : {}
}

const arrayAt = (value: { readonly [key: string]: unknown }, key: string): readonly unknown[] => {
  const at = value[key]
  return Array.isArray(at) ? at : []
}

function sensitiveValues(plan: { readonly [key: string]: unknown }): string[] {
  const out = new Set<string>()
  for (const rc of arrayAt(plan, "resource_changes")) {
    const change = objectAt(rc, "change")
    collectMarked(change["before"], change["before_sensitive"], out)
    collectMarked(change["after"], change["after_sensitive"], out)
  }
  const declared = objectAt(objectAt(plan, "configuration")["root_module"], "variables")
  const values = objectAt(plan, "variables")
  for (const [name, decl] of Object.entries(declared)) {
    const variable = values[name]
    if (isObject(decl) && decl["sensitive"] === true && isObject(variable)) {
      collectMarked(variable["value"], true, out)
    }
  }
  return [...out]
}

const pathsIn = (value: unknown): (readonly (string | number)[])[] =>
  Array.isArray(value)
    ? value.filter(
        (p): p is (string | number)[] =>
          Array.isArray(p) && p.every((key) => typeof key === "string" || typeof key === "number"),
      )
    : []

function resourceChange(
  rc: { readonly [key: string]: unknown },
  secrets: readonly string[],
): PlanResourceChange | null {
  const change = objectAt(rc, "change")
  const whole = typeof rc["address"] === "string" ? rc["address"] : "(unknown resource)"
  const address = bounded(whole)
  const previousAddress =
    typeof rc["previous_address"] === "string" && rc["previous_address"] !== whole
      ? bounded(rc["previous_address"])
      : undefined
  const importing = isObject(change["importing"])
  const actions = change["actions"]
  let action = actionOf(actions)
  // A data source read is how OpenTofu refreshes it, not a change.
  if (action === "read") return null
  if (action === null) {
    if (importing) action = "import"
    else if (previousAddress) action = "move"
    else return null
  }

  const attributes: PlanAttributeChange[] = []
  if (action !== "delete" && action !== "forget") {
    diffLeaves(
      asJson(change["before"]),
      asJson(change["after"]),
      {
        beforeSensitive: change["before_sensitive"],
        afterSensitive: change["after_sensitive"],
        afterUnknown: change["after_unknown"],
        secrets,
      },
      [],
      attributes,
      pathsIn(change["replace_paths"]),
    )
  }
  attributes.sort((a, b) => Number(!!b.forcesReplacement) - Number(!!a.forcesReplacement))
  const actionReason =
    typeof rc["action_reason"] === "string" && rc["action_reason"]
      ? bounded(rc["action_reason"])
      : undefined
  // OpenTofu lists a replace's actions in its order: `create` first is create_before_destroy.
  const createBeforeDestroy =
    action === "replace" && Array.isArray(actions) && actions[0] === "create"
  const unchangedAttributes = countUnchanged(
    change["before"],
    change["after"],
    change["after_unknown"],
  )

  const shown = withinMaxAttributes(attributes)
  return {
    address,
    action,
    ...(previousAddress ? { previousAddress } : {}),
    ...(importing && action !== "import" ? { importing: true } : {}),
    ...(actionReason ? { actionReason } : {}),
    ...(createBeforeDestroy ? { createBeforeDestroy: true } : {}),
    attributes: shown,
    ...(attributes.length > shown.length
      ? { omittedAttributes: attributes.length - shown.length }
      : {}),
    ...(unchangedAttributes > 0 ? { unchangedAttributes } : {}),
  }
}

const asJson = (value: unknown): Json => (value === undefined ? null : (value as Json))

const isInside = (path: string, parent: string): boolean =>
  path.startsWith(`${parent}.`) || path.startsWith(`${parent}[`)

function withinMaxAttributes(
  attributes: readonly PlanAttributeChange[],
): readonly PlanAttributeChange[] {
  const kept = attributes.slice(0, MAX_ATTRIBUTES)
  if (kept.length === attributes.length) return kept
  const cut = attributes.slice(MAX_ATTRIBUTES)
  return kept.filter(
    (a) =>
      !a.nullSide ||
      kept.some((other) => isInside(other.path, a.path)) ||
      !cut.some((other) => isInside(other.path, a.path)),
  )
}

function countsOf(resources: readonly PlanResourceChange[]): PlanCounts {
  const counts = emptyCounts()
  for (const r of resources) {
    if (r.action === "create") counts.add++
    else if (r.action === "update") counts.change++
    else if (r.action === "delete") counts.destroy++
    else if (r.action === "replace") counts.replace++
    else if (r.action === "forget") counts.forget++
    if (r.action === "import" || r.importing) counts.import++
    if (r.action === "move" || r.previousAddress) counts.move++
  }
  return counts
}

export function summarizePlan(name: string, plan: { readonly [key: string]: unknown }): PlanUnit {
  if (nestsTooDeeply(plan)) return unreadUnit(name, TOO_DEEP)
  const secrets = sensitiveValues(plan)
  const all = arrayAt(plan, "resource_changes")
    .filter(isObject)
    .map((rc) => resourceChange(rc, secrets))
    .filter((r): r is PlanResourceChange => r !== null)
    .sort(
      (a, b) =>
        PLAN_ACTIONS.indexOf(a.action) - PLAN_ACTIONS.indexOf(b.action) ||
        a.address.localeCompare(b.address),
    )

  const outputs = Object.entries(objectAt(plan, "output_changes"))
    .map(([outputName, oc]) => ({
      name: bounded(outputName),
      action: isObject(oc) ? actionOf(oc["actions"]) : null,
    }))
    .filter((o): o is { name: string; action: PlanAction } => o.action !== null)
    .sort((a, b) => a.name.localeCompare(b.name))

  return decided({
    name,
    planned: true,
    ...(plan["errored"] === true ? { errored: true } : {}),
    counts: countsOf(all),
    resources: all.slice(0, MAX_RESOURCES),
    ...(all.length > MAX_RESOURCES ? { omittedResources: all.length - MAX_RESOURCES } : {}),
    outputs: outputs.slice(0, MAX_OUTPUTS),
    ...(outputs.length > MAX_OUTPUTS ? { omittedOutputs: outputs.length - MAX_OUTPUTS } : {}),
  })
}

export interface ReportEntry {
  readonly name: string
  readonly result: UnitResult
  readonly reason?: string
  readonly cause?: string
}

const isUnitResult = Schema.is(UnitResult)

interface ReportItem {
  readonly Name: string
  readonly Result: UnitResult
  readonly Reason?: unknown
  readonly Cause?: unknown
}

const isReportItem = (item: unknown): item is ReportItem =>
  isObject(item) && typeof item["Name"] === "string" && isUnitResult(item["Result"])

const entryOf = ({ Name, Result, Reason, Cause }: ReportItem): ReportEntry => ({
  name: bounded(Name),
  result: Result,
  ...(typeof Reason === "string" && Reason ? { reason: bounded(Reason) } : {}),
  ...(typeof Cause === "string" && Cause ? { cause: bounded(Cause) } : {}),
})

function reportEntries(items: () => Iterable<unknown>): Iterable<ReportEntry> | null {
  let any = false
  let allEntries = true
  for (const item of items()) {
    if (!isReportItem(item)) allEntries = false
    any = true
  }
  if (!any || !allEntries) return null
  return {
    *[Symbol.iterator]() {
      for (const item of items()) if (isReportItem(item)) yield entryOf(item)
    },
  }
}

export interface PlanDirFile {
  readonly relativePath: string
  readonly content:
    | { readonly json: unknown }
    | { readonly items: () => Iterable<unknown> }
    | { readonly error: string }
}

export const NOT_JSON = "The file isn't valid JSON."

export function unitNameOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/")
  return bounded(slash >= 0 ? relativePath.slice(0, slash) : relativePath.replace(/\.json$/i, ""))
}

export type FileSummary =
  | { readonly _tag: "Unit"; readonly unit: PlanUnit }
  | { readonly _tag: "Report"; readonly entries: Iterable<ReportEntry> }
  | { readonly _tag: "Neither" }

export function summarizeFile(file: PlanDirFile): FileSummary {
  const name = unitNameOf(file.relativePath)
  const { content } = file
  if ("error" in content) return { _tag: "Unit", unit: unreadUnit(name, content.error) }
  if ("items" in content) {
    try {
      const entries = reportEntries(content.items)
      return entries === null ? { _tag: "Neither" } : { _tag: "Report", entries }
    } catch {
      return { _tag: "Unit", unit: unreadUnit(name, NOT_JSON) }
    }
  }
  const { json } = content
  if (isPlanJson(json)) return { _tag: "Unit", unit: summarizePlan(name, json) }
  const entries = Array.isArray(json) ? reportEntries(() => json) : null
  return entries === null ? { _tag: "Neither" } : { _tag: "Report", entries }
}

interface Sized<U extends SavedUnit> {
  readonly unit: U
  readonly size: number
}

const sized = <U extends SavedUnit>(unit: U): Sized<U> => ({
  unit,
  size: JSON.stringify(unit).length,
})

export interface FileMerge {
  readonly add: (part: FileSummary) => void
  readonly finish: () => PlanSummary | null
}

interface FromReport {
  readonly result?: UnitResult
  readonly reason?: string
  readonly cause?: string
}

const fromReport = (entry: ReportEntry): FromReport => ({
  result: entry.result,
  ...(entry.reason ? { reason: entry.reason } : {}),
  ...(entry.cause ? { cause: entry.cause } : {}),
})

const REPORT_UNIT_CHARS = JSON.stringify(decided({ ...unplannedUnit(""), result: "failed" })).length

export function mergingFileSummaries(heldChars: number): FileMerge {
  const held: Sized<PlanUnit>[] = []
  const heldNames = new Set<string>()
  let size = 0
  let hasDetail = false
  const counts = new Map<string, PlanCounts>()
  const omittedPlans = new Set<string>()
  const omittedReports = new Set<string>()

  const placeOf = (name: string): number => {
    let low = 0
    let high = held.length
    while (low < high) {
      const middle = (low + high) >> 1
      if ((held[middle]?.unit.name ?? "").localeCompare(name) <= 0) low = middle + 1
      else high = middle
    }
    return low
  }

  const indexOf = (name: string): number => {
    for (let i = placeOf(name) - 1; i >= 0; i--) {
      const unit = held[i]?.unit
      if (unit === undefined || unit.name.localeCompare(name) !== 0) break
      if (unit.name === name) return i
    }
    return -1
  }

  const remove = (index: number): Sized<PlanUnit> | undefined => {
    const [entry] = held.splice(index, 1)
    if (entry !== undefined) {
      size -= entry.size
      heldNames.delete(entry.unit.name)
    }
    return entry
  }

  const shrink = (): void => {
    size = cutDetail(held, size, heldChars)
    if (size > heldChars) hasDetail = false
    while (size > heldChars) {
      const last = held.pop()
      if (last === undefined) return
      size -= last.size
      heldNames.delete(last.unit.name)
      if (counts.has(last.unit.name)) omittedPlans.add(last.unit.name)
      else omittedReports.add(last.unit.name)
    }
  }

  const hold = (unit: PlanUnit): void => {
    const entry = sized(unit)
    held.splice(placeOf(unit.name), 0, entry)
    heldNames.add(unit.name)
    size += entry.size
    if (unit.resources.length > 0 || unit.outputs.length > 0) hasDetail = true
    if (size > heldChars) shrink()
  }

  const fromReportOf = (unit: PlanUnit): FromReport => ({
    ...(unit.result === undefined ? {} : { result: unit.result }),
    ...(unit.reason === undefined ? {} : { reason: unit.reason }),
    ...(unit.cause === undefined ? {} : { cause: unit.cause }),
  })

  const addUnit = (unit: PlanUnit): void => {
    const earlier = indexOf(unit.name)
    const given = earlier < 0 ? {} : fromReportOf(held[earlier]?.unit ?? unit)
    if (earlier >= 0) remove(earlier)
    omittedPlans.delete(unit.name)
    omittedReports.delete(unit.name)
    counts.set(unit.name, unit.counts)
    hold(decided({ ...unit, ...given }))
  }

  const addEntry = (entry: ReportEntry): void => {
    const { name } = entry
    if (heldNames.has(name)) {
      const at = indexOf(name)
      const earlier = held[at]
      if (earlier === undefined) return
      const next = sized(decided({ ...earlier.unit, ...fromReport(entry) }))
      size += next.size - earlier.size
      held[at] = next
      if (size > heldChars) shrink()
      return
    }
    if (counts.has(name)) return
    const last = held.at(-1)?.unit.name
    if (
      !hasDetail &&
      last !== undefined &&
      name.localeCompare(last) >= 0 &&
      size + REPORT_UNIT_CHARS + name.length > heldChars
    ) {
      omittedReports.add(name)
      return
    }
    hold(decided({ ...unplannedUnit(name), ...fromReport(entry) }))
  }

  return {
    add: (part) => {
      if (part._tag === "Unit") addUnit(part.unit)
      else if (part._tag === "Report") for (const entry of part.entries) addEntry(entry)
    },
    finish: () => {
      const omittedUnits = omittedPlans.size + omittedReports.size
      if (counts.size === 0 && held.length === 0 && omittedUnits === 0) return null
      return {
        units: held.map((entry) => entry.unit),
        totals: [...counts.values()].reduce<PlanCounts>(addCounts, emptyCounts()),
        ...(omittedUnits > 0 ? { omittedUnits } : {}),
      }
    },
  }
}

export function mergeFileSummaries(parts: Iterable<FileSummary>): PlanSummary | null {
  const merge = mergingFileSummaries(Number.POSITIVE_INFINITY)
  for (const part of parts) merge.add(part)
  return merge.finish()
}

export const summarizePlanDir = (files: readonly PlanDirFile[]): PlanSummary | null =>
  mergeFileSummaries(files.map(summarizeFile))

function withoutAttributes<U extends SavedUnit>(unit: U): U {
  if (!unit.resources.some((r) => r.attributes.length > 0)) return unit
  return {
    ...unit,
    resources: unit.resources.map((r) =>
      r.attributes.length === 0
        ? r
        : {
            ...r,
            attributes: [],
            omittedAttributes: (r.omittedAttributes ?? 0) + r.attributes.length,
          },
    ),
  }
}

function withoutResources<U extends SavedUnit>(unit: U): U {
  if (unit.resources.length === 0 && unit.outputs.length === 0) return unit
  const resources = (unit.omittedResources ?? 0) + unit.resources.length
  const outputs = (unit.omittedOutputs ?? 0) + unit.outputs.length
  return {
    ...unit,
    resources: [],
    ...(resources > 0 ? { omittedResources: resources } : {}),
    outputs: [],
    ...(outputs > 0 ? { omittedOutputs: outputs } : {}),
  }
}

function cutDetail<U extends SavedUnit>(units: Sized<U>[], size: number, maxChars: number): number {
  for (const cut of [withoutAttributes<U>, withoutResources<U>]) {
    for (let i = units.length - 1; i >= 0 && size > maxChars; i--) {
      const entry = units[i]
      if (entry === undefined) continue
      const unit = cut(entry.unit)
      if (unit === entry.unit) continue
      const next = sized(unit)
      size += next.size - entry.size
      units[i] = next
    }
  }
  return size
}

const unfitted = (summary: SavedPlan): PlanSummary => ({
  units: [unreadUnit("(all units)", "The plans are too large for Runbooks to summarize.")],
  totals: summary.totals,
  omittedUnits: summary.units.length + (summary.omittedUnits ?? 0),
  ...(summary.unread === true ? { unread: true as const } : {}),
})

export const fitPlan = (summary: PlanSummary, maxChars: number): PlanSummary =>
  fittedOrUnfitted(summary, maxChars)

export const fitSavedPlan = (summary: PlanSummary, maxChars: number): SavedPlan =>
  fittedOrUnfitted<SavedUnit>(
    { ...summary, units: summary.units.map(Struct.omit(["outcome"])) },
    maxChars,
  )

type PlanOf<U extends SavedUnit> = Omit<PlanSummary, "units"> & { readonly units: readonly U[] }

function fittedOrUnfitted<U extends SavedUnit>(
  summary: PlanOf<U>,
  maxChars: number,
): PlanOf<U> | PlanSummary {
  try {
    return fitted(summary, maxChars)
  } catch (error) {
    // JSON.stringify throws a RangeError for a string past the engine's length limit.
    if (error instanceof RangeError) return unfitted(summary)
    throw error
  }
}

function fitted<U extends SavedUnit>(summary: PlanOf<U>, maxChars: number): PlanOf<U> {
  const units = summary.units.map((unit) => sized(unit))
  const rest = JSON.stringify({ ...summary, units: [] }).length
  let size = units.reduce((sum, entry) => sum + entry.size, rest) + Math.max(units.length - 1, 0)
  if (size <= maxChars) return summary
  size = cutDetail(units, size, maxChars)
  if (size <= maxChars) return { ...summary, units: units.map((entry) => entry.unit) }

  const omittedKey = (count: number): number => `,"omittedUnits":${count}`.length
  const allowance =
    omittedKey(summary.units.length + (summary.omittedUnits ?? 0)) -
    (summary.omittedUnits === undefined ? 0 : omittedKey(summary.omittedUnits))
  let kept = units.length
  while (kept > 0 && size + allowance > maxChars) {
    kept--
    size -= (units[kept]?.size ?? 0) + (kept > 0 ? 1 : 0)
  }
  return {
    ...summary,
    units: units.slice(0, kept).map((entry) => entry.unit),
    omittedUnits: (summary.omittedUnits ?? 0) + summary.units.length - kept,
  }
}
