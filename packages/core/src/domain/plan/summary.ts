/**
 * Plan summaries: what a script's OpenTofu or Terraform plans will change,
 * read from the JSON a plan's `show -json` prints, for a task's View Plan.
 * Ported from today's src/domain/exec/planSummary.ts.
 *
 * Every run of a task that runs commands gets a folder named by
 * `$RUNBOOK_PLAN_DIR` (runFiles.ts). A script writes plans there as JSON:
 * Terragrunt does it for every unit of a `run --all plan` given
 * `--json-out-dir "$RUNBOOK_PLAN_DIR"`, and a single plan can be written
 * with `tofu show -json`. A Terragrunt run report written there in JSON
 * (`--report-file "$RUNBOOK_PLAN_DIR/report.json"`) adds each unit's
 * result, so a unit that failed before it planned still shows.
 *
 * Pure: the engine reads the folder (planDir.ts) and every client gets the
 * summary through the protocol, which re-exports its schema. Sensitive
 * values never leave it: a value the plan marks sensitive is summarized as
 * `sensitive: true` with no value, so the summary can go to every client
 * and be saved with the session.
 */
import { Predicate, Schema } from "effect"
import { cutText } from "../../cut-text.ts"
import { nestsTooDeeply, TOO_DEEP } from "./jsonLimits.ts"

/** What a plan does to one resource. */
export const PlanAction = Schema.Literals([
  "create",
  "update",
  "delete",
  "replace",
  "import",
  "forget",
  "move",
  "read",
])
export type PlanAction = typeof PlanAction.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * One attribute of a resource change. Values are JSON, cut to MAX_VALUE_CHARS
 * with … where cut: from the start, or where two long values first differ
 * past that, both from the same place ahead of the first difference.
 */
export const PlanAttributeChange = Schema.Struct({
  /** e.g. `tags.Name`, `ingress[0].cidr_blocks[1]` */
  path: Schema.String,
  /** The value before, absent for a create, or when it was null */
  before: Schema.optionalKey(Schema.String),
  /** The value after, absent for a delete, when it was null, or when it's unknown */
  after: Schema.optionalKey(Schema.String),
  /** The values differ again past where they're cut */
  changesPastCut: Schema.optionalKey(Schema.Literal(true)),
  /** The value is only known after apply */
  unknownAfter: Schema.optionalKey(Schema.Literal(true)),
  /** The plan marks the value sensitive. Its values are left out. */
  sensitive: Schema.optionalKey(Schema.Literal(true)),
  /** A change to this attribute is why the resource is replaced */
  forcesReplacement: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Set on an entry of its own for an object or list that is null on one side,
   * ahead of the entries for its leaves: `before` when it appears from null,
   * `after` when it becomes null. OpenTofu writes the first as a create and the
   * second as a delete, `-> null`, where a value emptied to `{}` is an update.
   */
  nullSide: Schema.optionalKey(Schema.Literals(["before", "after"])),
})
export type PlanAttributeChange = typeof PlanAttributeChange.Type

export const PlanResourceChange = Schema.Struct({
  address: Schema.String,
  action: PlanAction,
  /** Where a moved resource was before */
  previousAddress: Schema.optionalKey(Schema.String),
  /** The resource is also imported */
  importing: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Why the plan takes this action, as the plan's `action_reason` gives it,
   * e.g. `delete_because_count_index` or `replace_because_tainted`
   */
  actionReason: Schema.optionalKey(Schema.String),
  /**
   * A replace creates the new object before it destroys the old one, as
   * `create_before_destroy` does, which the plan writes as `+/-`. Absent, a
   * replace destroys first: `-/+`.
   */
  createBeforeDestroy: Schema.optionalKey(Schema.Literal(true)),
  /** The attributes that change. A delete lists none. */
  attributes: Schema.Array(PlanAttributeChange),
  /** How many changed attributes were left out past MAX_ATTRIBUTES */
  omittedAttributes: Schema.optionalKey(Count),
  /**
   * How many top-level attributes the change leaves as they were. Only a change
   * with a value before and after has any: an update, a replace, an import or a
   * move. OpenTofu's own "(N unchanged attributes hidden)" can be lower, since
   * it always prints the attributes that identify a resource, such as id, name
   * and tags. The panel prints none of them.
   */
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

/** A Terragrunt run report's result for a unit. */
export const UnitResult = Schema.Literals(["succeeded", "failed", "early exit", "excluded"])
export type UnitResult = typeof UnitResult.Type

export const PlanOutputChange = Schema.Struct({ name: Schema.String, action: PlanAction })

export const PlanUnit = Schema.Struct({
  /** The unit's path relative to the plan folder, or the plan file's name */
  name: Schema.String,
  /** Whether a plan was found for the unit */
  planned: Schema.Boolean,
  /** The plan says planning errored partway */
  errored: Schema.optionalKey(Schema.Literal(true)),
  /** Why the unit's plan file couldn't be read */
  error: Schema.optionalKey(Schema.String),
  counts: PlanCounts,
  /** The resources that change, most destructive first */
  resources: Schema.Array(PlanResourceChange),
  /** How many changed resources were left out past MAX_RESOURCES */
  omittedResources: Schema.optionalKey(Count),
  /** The outputs that change, by name */
  outputs: Schema.Array(PlanOutputChange),
  /** How many changed outputs were left out past MAX_OUTPUTS */
  omittedOutputs: Schema.optionalKey(Count),
  /** From the run report, when there is one */
  result: Schema.optionalKey(UnitResult),
  reason: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.String),
})
export type PlanUnit = typeof PlanUnit.Type

export const PlanSummary = Schema.Struct({
  units: Schema.Array(PlanUnit),
  /** Every unit's counts added up, those left out too */
  totals: PlanCounts,
  /** How many units `fitPlan` left out, from the end, to fit a size */
  omittedUnits: Schema.optionalKey(Count),
  /**
   * The folder held more than Runbooks reads (planDir.ts), so some of it
   * was left unread: its units may be missing.
   */
  unread: Schema.optionalKey(Schema.Literal(true)),
})
export type PlanSummary = typeof PlanSummary.Type

const MAX_RESOURCES = 500
const MAX_ATTRIBUTES = 100
const MAX_VALUE_CHARS = 300
/** A unit's outputs listed; the rest are counted. */
const MAX_OUTPUTS = 500
/**
 * Each text a plan or a run report gives that nothing else bounds: a unit's
 * name, a resource's address, an attribute's path, an output's name, a
 * reason, a cause. Values are cut to MAX_VALUE_CHARS.
 */
const MAX_TEXT_CHARS = 4096

/** `text`, cut to MAX_TEXT_CHARS with … in the last place, as a value is cut. */
const bounded = (text: string): string =>
  text.length <= MAX_TEXT_CHARS ? text : `${cutText(text, MAX_TEXT_CHARS - 1)}…`

/** Counts are built up as a plan is read, then given as `PlanCounts`. */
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

/** Whether `counts` has any change in it. */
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

/** A unit with no plan to show. */
const unplannedUnit = (name: string): PlanUnit => ({
  name,
  planned: false,
  counts: emptyCounts(),
  resources: [],
  outputs: [],
})

/** A unit whose plan file wasn't read, or couldn't be: `error` says why. */
const unreadUnit = (name: string, error: string): PlanUnit => ({ ...unplannedUnit(name), error })

// ---------------------------------------------------------------------------
// Reading a plan
// ---------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

const isObject = Predicate.isObject

/** Whether `value` is the JSON a plan's `show -json` prints. */
export function isPlanJson(value: unknown): value is { readonly [key: string]: unknown } {
  return (
    isObject(value) &&
    typeof value["format_version"] === "string" &&
    ("resource_changes" in value || "planned_values" in value)
  )
}

/**
 * The action a change's `actions` list stands for, or null for a no-op.
 * OpenTofu lists a replace as delete and create, in either order.
 */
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

/** Most destructive first, so a delete is never below the fold. */
const ACTION_ORDER: Record<PlanAction, number> = {
  delete: 0,
  replace: 1,
  forget: 2,
  update: 3,
  create: 4,
  import: 5,
  move: 6,
  read: 7,
}

/**
 * Whether the mask (`before_sensitive`, `after_unknown`, ...) marks `path`:
 * the mask mirrors the value, with `true` where it applies, at a leaf or over
 * a whole subtree.
 */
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

/** Whether a mask marks anything in it. */
function marksAny(mask: unknown): boolean {
  if (mask === true) return true
  if (Array.isArray(mask)) return mask.some(marksAny)
  if (isObject(mask)) return Object.values(mask).some(marksAny)
  return false
}

/**
 * Whether the value at `path` is, or has in it, something the mask marks.
 * A value shown whole (one only known after apply on the other side, say) is
 * hidden whole when any part of it is sensitive.
 */
const marksAnyAt = (mask: unknown, path: readonly (string | number)[]): boolean =>
  marked(mask, path) || marksAny(maskAt(mask, path))

/** The part of a mask at `path`, or undefined when it has none there. */
function maskAt(mask: unknown, path: readonly (string | number)[]): unknown {
  let node = mask
  for (const key of path) {
    if (Array.isArray(node) && typeof key === "number") node = node[key]
    else if (isObject(node) && typeof key === "string") node = node[key]
    else return undefined
  }
  return node
}

/** A key that can follow a dot in a path, as an attribute or a plain map key can. */
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/

/**
 * `tags.Name`, `ingress[0].cidr_blocks[1]`. A map key that isn't a plain name
 * is quoted, so a dot in it doesn't read as nesting: `tags["k8s.io/role"]`.
 */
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

/** How much of a long value a cut keeps ahead of its first difference from the other side. */
const CUT_LEAD = 60

/** Where two texts first differ, or 0 when there's only one. */
function firstDifference(a: string | undefined, b: string | undefined): number {
  if (a === undefined || b === undefined) return 0
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return i
}

/**
 * Where each text's change ends, past `from`: the texts are the same from
 * there to the end.
 */
function changeEnds(a: string, b: string, from: number): [number, number] {
  let i = a.length
  let j = b.length
  while (i > from && j > from && a[i - 1] === b[j - 1]) {
    i--
    j--
  }
  return [i, j]
}

/**
 * `at`, or the nearest place before it where a cut keeps an escape such as
 * `\n` or `é`, and a character outside the BMP, whole.
 */
function cutPoint(text: string, at: number): number {
  if (at >= text.length) return text.length
  for (let i = text.indexOf("\\"); i !== -1 && i < at;) {
    const end = i + (text[i + 1] === "u" ? 6 : 2)
    if (at < end) return i
    i = text.indexOf("\\", end)
  }
  // A low surrogate: its high one is just before it.
  const code = text.charCodeAt(at)
  return code >= 0xdc00 && code <= 0xdfff ? at - 1 : at
}

/** `text` from `start`, MAX_VALUE_CHARS of it at most, with … where it's cut, and where it ends. */
function cutFrom(text: string, start: number): { text: string; end: number } {
  if (start === 0 && text.length <= MAX_VALUE_CHARS) return { text, end: text.length }
  const from = cutPoint(text, start)
  const to = cutPoint(text, from + MAX_VALUE_CHARS)
  return {
    text: `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`,
    end: to,
  }
}

/**
 * A value's JSON before and after, cut to MAX_VALUE_CHARS where either is
 * longer, with … where cut. Both are cut from the start, unless they first
 * differ too far in for that to show it: then both are cut from the same
 * place, CUT_LEAD characters ahead of the difference, so they line up.
 * `changesPastCut` says they differ again past what the cut shows.
 */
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

/**
 * The leaves of `before` and `after` that differ, by path. An object or array
 * on one side only, or an empty one, is a leaf. A sensitive subtree is one
 * leaf, so nothing in it is compared or kept.
 */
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
    before !== undefined &&
    after !== undefined &&
    before !== null &&
    after !== null &&
    typeof before === "object" &&
    typeof after === "object" &&
    Array.isArray(before) === Array.isArray(after)
  // A container on one side only is compared by its leaves too, against nothing.
  const unknownPart = maskAt(masks.afterUnknown, path) as Json | undefined
  const oneSidedContainer =
    !sensitive &&
    !unknownAfter &&
    ((isNonEmptyContainer(before) && (after === undefined || after === null)) ||
      ((isNonEmptyContainer(after) || isNonEmptyContainer(unknownPart)) &&
        (before === undefined || before === null)))

  if (bothContainers || oneSidedContainer) {
    // An object or list that is null on one side is a create or a delete as a
    // whole, not an update of its parts.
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
    // A value only known after apply is missing from `after`; its key is
    // only in the after_unknown mask.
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
            : typeof key === "string" && typeof side === "object"
              ? side[key]
              : undefined
      diffLeaves(child(before), child(after), masks, [...path, key], out, replacePaths)
    }
    return
  }

  // This value is shown whole. If any part of it is sensitive, all of it is
  // hidden.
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

  // Compared whole: two long values can differ only past where they're cut.
  const beforeJson = before === undefined || before === null ? undefined : JSON.stringify(before)
  const afterJson =
    unknownAfter || after === undefined || after === null ? undefined : JSON.stringify(after)
  if (!unknownAfter && beforeJson === afterJson) return
  // A value the plan doesn't mark can still hold a sensitive one: OpenTofu
  // loses the mark when a resource copies it into another attribute.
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

/**
 * How many top-level attributes are the same before and after: set on both
 * sides, equal, and not only known after apply. The panel leaves these out
 * and says how many.
 */
function countUnchanged(before: unknown, after: unknown, afterUnknown: unknown): number {
  if (!isObject(before) || !isObject(after)) return 0
  let count = 0
  for (const [key, value] of Object.entries(before)) {
    const next = after[key]
    if (value === null || value === undefined || next === null || next === undefined) continue
    // Not an object with something in it that's only known after apply.
    if (marksAnyAt(afterUnknown, [key])) continue
    if (JSON.stringify(value) === JSON.stringify(next)) count++
  }
  return count
}

const isContainer = (value: Json | undefined): boolean =>
  value !== null && value !== undefined && typeof value === "object"

const isNonEmptyContainer = (value: Json | undefined): boolean =>
  (Array.isArray(value) && value.length > 0) || (isObject(value) && Object.keys(value).length > 0)

/** Shorter values aren't looked for in others: they'd match by chance. */
const MIN_SECRET_CHARS = 4

/** The scalar values in `value` that `mask` marks, as their JSON writes them, unquoted. */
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

/** `value[key]` when it is an object, else an empty one. */
const objectAt = (value: unknown, key: string): { readonly [key: string]: unknown } => {
  const at = isObject(value) ? value[key] : undefined
  return isObject(at) ? at : {}
}

/** `value[key]` when it is an array, else an empty one. */
const arrayAt = (value: { readonly [key: string]: unknown }, key: string): readonly unknown[] => {
  const at = value[key]
  return Array.isArray(at) ? at : []
}

/**
 * Every value the plan marks sensitive: in a resource's before or after, or
 * a root module variable declared sensitive.
 */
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

/** The elements of `value` that are paths: arrays of keys. */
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
  // An attribute that forces the replacement comes first.
  attributes.sort((a, b) => Number(!!b.forcesReplacement) - Number(!!a.forcesReplacement))
  const actionReason =
    typeof rc["action_reason"] === "string" && rc["action_reason"]
      ? bounded(rc["action_reason"])
      : undefined
  // A replace's actions are in the order OpenTofu takes them.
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

/**
 * A value of the parsed plan, as JSON: what `JSON.parse` gave, so nothing
 * in it is anything but JSON. An absent one is null, as the plan writes a
 * value that isn't there.
 */
const asJson = (value: unknown): Json => (value === undefined ? null : (value as Json))

/** Whether `path` is inside `parent`: `a.b` and `a[0]` are in `a`. */
const isInside = (path: string, parent: string): boolean =>
  path.startsWith(`${parent}.`) || path.startsWith(`${parent}[`)

/**
 * The first MAX_ATTRIBUTES attributes. A marker for a value that is null on
 * one side, whose parts were all cut, is left out with them, so the count of
 * those left out has it too: kept, it would print as nothing.
 */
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

/**
 * The summary of one unit's plan, given the JSON `show -json` printed for
 * it: a unit with an error when the plan nests deeper than `MAX_JSON_DEPTH`,
 * which the reading below recurses through.
 */
export function summarizePlan(name: string, plan: { readonly [key: string]: unknown }): PlanUnit {
  if (nestsTooDeeply(plan)) return unreadUnit(name, TOO_DEEP)
  const secrets = sensitiveValues(plan)
  const all = arrayAt(plan, "resource_changes")
    .filter(isObject)
    .map((rc) => resourceChange(rc, secrets))
    .filter((r): r is PlanResourceChange => r !== null)
    .sort(
      (a, b) =>
        ACTION_ORDER[a.action] - ACTION_ORDER[b.action] || a.address.localeCompare(b.address),
    )

  const outputs = Object.entries(objectAt(plan, "output_changes"))
    .map(([outputName, oc]) => ({
      name: bounded(outputName),
      action: isObject(oc) ? actionOf(oc["actions"]) : null,
    }))
    .filter((o): o is { name: string; action: PlanAction } => o.action !== null)
    .sort((a, b) => a.name.localeCompare(b.name))

  return {
    name,
    planned: true,
    ...(plan["errored"] === true ? { errored: true } : {}),
    counts: countsOf(all),
    resources: all.slice(0, MAX_RESOURCES),
    ...(all.length > MAX_RESOURCES ? { omittedResources: all.length - MAX_RESOURCES } : {}),
    outputs: outputs.slice(0, MAX_OUTPUTS),
    ...(outputs.length > MAX_OUTPUTS ? { omittedOutputs: outputs.length - MAX_OUTPUTS } : {}),
  }
}

// ---------------------------------------------------------------------------
// The run report
// ---------------------------------------------------------------------------

export interface ReportEntry {
  readonly name: string
  readonly result: UnitResult
  readonly reason?: string
  readonly cause?: string
}

const isUnitResult = Schema.is(UnitResult)

/** An entry of a Terragrunt run report, as it is written. */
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

/**
 * The entries of a Terragrunt run report in JSON (schema run/report), made
 * one at a time as they are read, or null when `items` aren't one: each
 * is read before the first is made, and none is kept.
 */
function reportEntries(items: () => Iterable<unknown>): Iterable<ReportEntry> | null {
  let any = false
  let allEntries = true
  // Every item is read, a chunk at a time, though one that isn't an entry settles it: a list
  // that isn't JSON past it throws, and is shown as not JSON, as one parsed whole is.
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

/**
 * The entries of a Terragrunt run report in JSON (schema run/report), or null
 * when `value` isn't one.
 */
export function parseRunReport(value: unknown): ReportEntry[] | null {
  const entries = Array.isArray(value) ? reportEntries(() => value) : null
  return entries === null ? null : [...entries]
}

// ---------------------------------------------------------------------------
// The whole folder
// ---------------------------------------------------------------------------

/** A JSON file found in the plan folder. */
export interface PlanDirFile {
  /** Its path relative to the plan folder, with `/` separators */
  readonly relativePath: string
  /**
   * Its parsed JSON; its items, for a JSON list too long to parse whole
   * (jsonList.ts), which a run report is; or why it couldn't be read
   */
  readonly content:
    | { readonly json: unknown }
    | { readonly items: () => Iterable<unknown> }
    | { readonly error: string }
}

/** Why a file that is not JSON couldn't be read. */
export const NOT_JSON = "The file isn't valid JSON."

/**
 * The name a plan file stands for: the folder it's in, as Terragrunt's
 * `--json-out-dir` mirrors each unit's path, or for a file at the top, its
 * name without `.json`.
 */
export function unitNameOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/")
  return bounded(slash >= 0 ? relativePath.slice(0, slash) : relativePath.replace(/\.json$/i, ""))
}

/**
 * What one file of the plan folder gives: a unit for a plan, or one that
 * couldn't be read; the entries of a run report; or nothing, for JSON that
 * is neither. A file is summarized as soon as it is read, so the folder
 * holds one file's parse at a time, and `mergeFileSummaries` joins what each gave.
 */
export type FileSummary =
  | { readonly _tag: "Unit"; readonly unit: PlanUnit }
  | { readonly _tag: "Report"; readonly entries: Iterable<ReportEntry> }
  | { readonly _tag: "Neither" }

/** What `file` gives (`FileSummary`). */
export function summarizeFile(file: PlanDirFile): FileSummary {
  const name = unitNameOf(file.relativePath)
  const { content } = file
  if ("error" in content) return { _tag: "Unit", unit: unreadUnit(name, content.error) }
  if ("items" in content) {
    try {
      const entries = reportEntries(content.items)
      return entries === null ? { _tag: "Neither" } : { _tag: "Report", entries }
    } catch {
      // A chunk of the list that isn't JSON: the list's text is checked here, not before.
      return { _tag: "Unit", unit: unreadUnit(name, NOT_JSON) }
    }
  }
  const { json } = content
  if (isPlanJson(json)) return { _tag: "Unit", unit: summarizePlan(name, json) }
  const entries = Array.isArray(json) ? reportEntries(() => json) : null
  return entries === null ? { _tag: "Neither" } : { _tag: "Report", entries }
}

/** A unit, and the length of its JSON. */
interface Sized {
  readonly unit: PlanUnit
  readonly size: number
}

const sized = (unit: PlanUnit): Sized => ({ unit, size: JSON.stringify(unit).length })

/**
 * The most JSON a folder's units hold while its files are read
 * (`mergingFileSummaries`): 4 MiB, four times the 1 MiB a run keeps
 * (`LIMITS.maxPlanChars`). A unit of 500 resources of 100 short attributes
 * is 1.6 MB of JSON and some 11 MB of heap, so a folder of 400 of them held
 * whole is 630 MB of JSON, more than a string can be (512 Mi characters),
 * and 4 GB of heap. What is cut at 4 MiB is what `fitPlan` cuts at 1 MiB,
 * made sooner and never more of it, so nothing is lost by it.
 */
export const HELD_PLAN_CHARS = 4 * 1024 * 1024

/** What a folder's files give, joined a file at a time (`mergingFileSummaries`). */
export interface FileMerge {
  /** Joins what one more file gave. */
  readonly add: (part: FileSummary) => void
  /** The summary of every file added, or null when none gave a plan or a report. */
  readonly finish: () => PlanSummary | null
}

/** What a report gives a unit: its result, and its reason and cause where it has them. */
interface FromReport {
  readonly result?: UnitResult
  readonly reason?: string
  readonly cause?: string
}

/** What `entry` gives a unit: its result, and its reason and cause where it has them. */
const fromReport = (entry: ReportEntry): FromReport => ({
  result: entry.result,
  ...(entry.reason ? { reason: entry.reason } : {}),
  ...(entry.cause ? { cause: entry.cause } : {}),
})

/** The shortest JSON a unit that only a report names can be, less its name. */
const REPORT_UNIT_CHARS = JSON.stringify({ ...unplannedUnit(""), result: "failed" }).length

/**
 * The summary of every plan and report in the plan folder, as each file
 * gave it: `add` each, then `finish`. A unit a later file names again
 * takes its place; a report gives each unit it names its result, and a unit
 * of its own where no plan was written.
 *
 * The units held are cut to `heldChars` of JSON as they come: from the
 * last unit back, as `fitPlan` cuts, each unit's attributes, then its
 * resources and outputs, then whole units. A unit left out is counted
 * (`omittedUnits`), and its changes are in the totals. A report's entries
 * are joined as they come and none is kept, so a report of millions of
 * entries costs no more than its units held: one for a unit held gives it
 * its result, one for a unit a plan names and left out gives nothing, and
 * one for a unit no plan names is a unit of no changes, held or counted as
 * left out (without being made, when it sorts after what is held and the
 * units are cut to their names). The units only a report names are counted
 * each time they are left out, as one named twice is, and a report read
 * before the plan of a unit it left out counts it again.
 *
 * `fitPlan` of the result is `fitPlan` of the whole when `heldChars` is at
 * least four times its size, which is how it is used. Nearer, they can
 * differ, because a unit cut while it was the last held stays cut, though a
 * unit that comes later and sorts after it is one `fitPlan` cuts first.
 */
export function mergingFileSummaries(heldChars: number): FileMerge {
  /** The units held, in order by name. */
  const held: Sized[] = []
  /** The names of the units held. */
  const heldNames = new Set<string>()
  /** The length of the held units' JSON. */
  let size = 0
  /** Whether a held unit lists a resource or an output: if not, every cut but of whole units is made. */
  let hasDetail = false
  /** What each unit a plan names counted, those left out among them, by name: the totals are their sum. */
  const counts = new Map<string, PlanCounts>()
  /** The units a plan names that are left out. */
  const omittedPlans = new Set<string>()
  /** The units only a report names that are left out. */
  let omittedReports = 0

  /** Where a unit named `name` goes: after the held units that sort before it or with it. */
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

  /** Where the held unit named `name` is: the unit before the place a unit of that name goes. */
  const indexOf = (name: string): number => {
    for (let i = placeOf(name) - 1; i >= 0; i--) {
      const unit = held[i]?.unit
      if (unit === undefined || unit.name.localeCompare(name) !== 0) break
      if (unit.name === name) return i
    }
    return -1
  }

  /** Takes the unit at `index` out of what is held. */
  const remove = (index: number): Sized | undefined => {
    const [entry] = held.splice(index, 1)
    if (entry !== undefined) {
      size -= entry.size
      heldNames.delete(entry.unit.name)
    }
    return entry
  }

  /** Cuts the held units as `fitPlan` cuts them, until what is held is `heldChars` or less. */
  const shrink = (): void => {
    size = cutDetail(held, size, heldChars)
    // Past every cut but whole units: none lists a resource or an output.
    if (size > heldChars) hasDetail = false
    while (size > heldChars) {
      const last = held.pop()
      if (last === undefined) return
      size -= last.size
      heldNames.delete(last.unit.name)
      if (counts.has(last.unit.name)) omittedPlans.add(last.unit.name)
      else omittedReports++
    }
  }

  /** Holds `unit`, in its place by name, and cuts what is held if it is past `heldChars`. */
  const hold = (unit: PlanUnit): void => {
    const entry = sized(unit)
    held.splice(placeOf(unit.name), 0, entry)
    heldNames.add(unit.name)
    size += entry.size
    if (unit.resources.length > 0 || unit.outputs.length > 0) hasDetail = true
    if (size > heldChars) shrink()
  }

  /** What a report has given `unit` already, to give a unit that takes its place. */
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
    counts.set(unit.name, unit.counts)
    hold({ ...unit, ...given })
  }

  const addEntry = (entry: ReportEntry): void => {
    const { name } = entry
    if (heldNames.has(name)) {
      const at = indexOf(name)
      const earlier = held[at]
      if (earlier === undefined) return
      const given = { ...earlier.unit, ...fromReport(entry) }
      const next = sized(given)
      size += next.size - earlier.size
      held[at] = next
      if (size > heldChars) shrink()
      return
    }
    // A unit a plan names that was left out has no detail to give a result to.
    if (counts.has(name)) return
    // Once held units are cut to their names, one that sorts after the last is the first cut.
    const last = held.at(-1)?.unit.name
    if (
      !hasDetail &&
      last !== undefined &&
      name.localeCompare(last) >= 0 &&
      size + REPORT_UNIT_CHARS + name.length > heldChars
    ) {
      omittedReports++
      return
    }
    hold({ ...unplannedUnit(name), ...fromReport(entry) })
  }

  return {
    add: (part) => {
      if (part._tag === "Unit") addUnit(part.unit)
      else if (part._tag === "Report") for (const entry of part.entries) addEntry(entry)
    },
    finish: () => {
      const omittedUnits = omittedPlans.size + omittedReports
      if (counts.size === 0 && held.length === 0 && omittedUnits === 0) return null
      return {
        units: held.map((entry) => entry.unit),
        totals: [...counts.values()].reduce<PlanCounts>(addCounts, emptyCounts()),
        ...(omittedUnits > 0 ? { omittedUnits } : {}),
      }
    },
  }
}

/** The summary of the files `parts` give, all held (`mergingFileSummaries`). */
export function mergeFileSummaries(parts: Iterable<FileSummary>): PlanSummary | null {
  const merge = mergingFileSummaries(Number.POSITIVE_INFINITY)
  for (const part of parts) merge.add(part)
  return merge.finish()
}

/**
 * The summary of every plan and report in the plan folder, or null when
 * there's neither. JSON that is neither a plan nor a report is ignored.
 */
export const summarizePlanDir = (files: readonly PlanDirFile[]): PlanSummary | null =>
  mergeFileSummaries(files.map(summarizeFile))

// ---------------------------------------------------------------------------
// The size the summary is held at
// ---------------------------------------------------------------------------

/** `unit` with no resource's attributes listed, each counted. */
function withoutAttributes(unit: PlanUnit): PlanUnit {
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

/** `unit` with no resource or output listed, each counted. */
function withoutResources(unit: PlanUnit): PlanUnit {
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

/**
 * Cuts the detail of `units`, the length of whose JSON is `size`, from the
 * last unit back until it is `maxChars` or less: each unit's attributes
 * first, then, if that is not enough, each unit's resources and outputs.
 * Gives the length they come to. Each unit is measured again only when it is
 * cut.
 */
function cutDetail(units: Sized[], size: number, maxChars: number): number {
  for (const cut of [withoutAttributes, withoutResources]) {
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

/**
 * What stands for a summary that couldn't be measured or cut, because its
 * JSON was longer than a string can be: one unit that says so, the totals
 * whole, and each unit counted as left out.
 */
const unfitted = (summary: PlanSummary): PlanSummary => ({
  units: [unreadUnit("(all units)", "The plans are too large for Runbooks to summarize.")],
  totals: summary.totals,
  omittedUnits: summary.units.length + (summary.omittedUnits ?? 0),
  ...(summary.unread === true ? { unread: true as const } : {}),
})

/**
 * `summary`, its JSON at most `maxChars` characters long, as a run's view
 * and its saved run hold it. Past that, it leaves out detail from the last
 * unit back, least first: each resource's attributes, then the resources
 * and outputs, then whole units, and counts each where it went
 * (`omittedAttributes`, `omittedResources`, `omittedOutputs`,
 * `omittedUnits`). The counts and totals stay whole, so what each unit
 * changes is still told. With no room for even the totals, it gives them
 * and no unit.
 *
 * Each unit's JSON is measured once, and again only when it is cut: the
 * summary's size is theirs and the rest's, so no string is longer than one
 * unit's. A summary too large for even that gives `unfitted`.
 */
export function fitPlan(summary: PlanSummary, maxChars: number): PlanSummary {
  try {
    return fitted(summary, maxChars)
  } catch (error) {
    // JSON.stringify refuses a string past the engine's limit.
    if (error instanceof RangeError) return unfitted(summary)
    throw error
  }
}

function fitted(summary: PlanSummary, maxChars: number): PlanSummary {
  const units = summary.units.map(sized)
  const rest = JSON.stringify({ ...summary, units: [] }).length
  let size = units.reduce((sum, entry) => sum + entry.size, rest) + Math.max(units.length - 1, 0)
  if (size <= maxChars) return summary
  size = cutDetail(units, size, maxChars)
  if (size <= maxChars) return { ...summary, units: units.map((entry) => entry.unit) }

  // Whole units, from the end: each takes its JSON and a comma with it. The count of units left
  // out is a key of the summary's own, which its size has already, where it had one.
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
