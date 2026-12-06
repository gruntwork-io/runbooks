/**
 * What the View Plan panel shows of a plan summary: each unit's result, its
 * counts in words, and its resources grouped by action, a tab for each.
 */
import {
  hasChanges,
  type PlanAction,
  type PlanCounts,
  type PlanResourceChange,
  type PlanUnit,
} from "@runbooks/core/protocol"

/** The word for an action, as an output's sign says it to a screen reader. */
export const ACTION_WORD: Record<PlanAction, string> = {
  create: "Create",
  update: "Update",
  replace: "Replace",
  delete: "Destroy",
  forget: "Forget",
  import: "Import",
  move: "Move",
  read: "Read",
}

/** Most destructive first, as the plan summary sorts resources. */
const ACTION_ORDER: readonly PlanAction[] = [
  "delete",
  "replace",
  "forget",
  "update",
  "create",
  "import",
  "move",
  "read",
]

type CountKey = keyof PlanCounts

/** Each count's action and phrase, most destructive first. */
const COUNT_PHRASES: readonly { key: CountKey; action: PlanAction; phrase: string }[] = [
  { key: "destroy", action: "delete", phrase: "to destroy" },
  { key: "replace", action: "replace", phrase: "to replace" },
  { key: "forget", action: "forget", phrase: "to forget" },
  { key: "change", action: "update", phrase: "to change" },
  { key: "add", action: "create", phrase: "to create" },
  { key: "import", action: "import", phrase: "to import" },
  { key: "move", action: "move", phrase: "to move" },
]

/** Why the panel's replace count differs from the one OpenTofu's log prints. */
export const REPLACE_HINT = "OpenTofu's own log counts each replace as 1 to add + 1 to destroy"

export interface CountPhrase {
  action: PlanAction
  count: number
  /** The count in words: "2 to destroy" */
  text: string
}

/** The counts `keep` keeps, most destructive first, in words. */
const phrasesOf = (
  counts: PlanCounts,
  keep: (count: number, action: PlanAction) => boolean,
): CountPhrase[] =>
  COUNT_PHRASES.filter(({ key, action }) => keep(counts[key], action)).map(
    ({ key, action, phrase }) => ({ action, count: counts[key], text: `${counts[key]} ${phrase}` }),
  )

/** The counts that aren't zero, most destructive first, in words: "2 to destroy", "1 to replace", .... */
export const countPhrases = (counts: PlanCounts): CountPhrase[] =>
  phrasesOf(counts, (count) => count > 0)

/** The actions the header's bar always shows. The rest show where the plan has them. */
const MAIN_ACTIONS: ReadonlySet<PlanAction> = new Set(["create", "update", "replace", "delete"])

/**
 * The stack's counts as the header's bar shows them: its main four actions
 * even at zero, and the rest where the plan has any.
 */
export const legendPhrases = (counts: PlanCounts): CountPhrase[] =>
  phrasesOf(counts, (count, action) => count > 0 || MAIN_ACTIONS.has(action))

/** A unit bar's segments: the counts that aren't zero, least destructive first, so a destroy ends it. */
export const barPhrases = (counts: PlanCounts): CountPhrase[] => countPhrases(counts).reverse()

export type ResultKind = "planned" | "unchanged" | "failed" | "early" | "excluded"

/**
 * Whether an ignore block let the run go on past the unit's error. The run
 * report has the unit succeed, but its plan failed.
 */
export const errorIgnored = (unit: PlanUnit): boolean => unit.reason === "error ignored"

/** How a unit's run went, in a word or two. */
export function unitResult(unit: PlanUnit): { kind: ResultKind; text: string } {
  if (unit.result === "failed" || unit.error || unit.errored || errorIgnored(unit))
    return { kind: "failed", text: "Failed" }
  if (unit.result === "early exit") return { kind: "early", text: "Stopped early" }
  if (unit.result === "excluded") return { kind: "excluded", text: "Excluded" }
  if (!unit.planned) return { kind: "failed", text: "No plan" }
  if (!hasChanges(unit.counts) && unit.outputs.length === 0) {
    return { kind: "unchanged", text: "No changes" }
  }
  return {
    kind: "planned",
    text: unit.reason === "retry succeeded" ? "Planned on retry" : "Planned",
  }
}

/** Whether a unit planned and changes nothing, not even an output, so the overview folds it away. */
export const isQuiet = (unit: PlanUnit): boolean => unitResult(unit).kind === "unchanged"

/** Why a unit that didn't plan didn't, in a line for its overview row. */
export function unplannedNote(unit: PlanUnit): string {
  if (errorIgnored(unit)) {
    return unit.cause ? `Plan failed; error ignored by ${unit.cause}` : "Plan failed; error ignored"
  }
  if (unit.result === "early exit") {
    return unit.cause ? `Skipped: ${unit.cause} failed first` : unit.reason || "Stopped early"
  }
  if (unit.result === "excluded") return `Left out by an ${unit.reason || "exclude"}, not planned`
  if (unit.result === "failed") return `Plan failed: ${unit.reason || "error"}. Open it to see why.`
  // A row has a note only where it has no counts.
  if (unit.errored) {
    return unit.resources.length > 0
      ? "The plan errored partway. Open it to see what it got to."
      : "The plan errored before it got to any change."
  }
  return unit.error || "No plan was written"
}

/** A unit's path as a breadcrumb: everything up to the last part, and the last part. */
export function unitCrumb(name: string): { parent: string; leaf: string } {
  const slash = name.lastIndexOf("/")
  if (slash < 0) return { parent: "", leaf: name }
  return {
    parent: `${name.slice(0, slash).split("/").join(" / ")} / `,
    leaf: name.slice(slash + 1),
  }
}

/** A resource address split up: `module.a.` `aws_iam_role` `admin` `["x"]`. */
export interface AddressParts {
  /** Any `module.<name>.` and `data.` before the type */
  prefix: string
  type: string
  name: string
  /** The instance key with its brackets, e.g. `[0]` or `["eastus"]` */
  key: string
}

export function splitAddress(address: string): AddressParts {
  const parts: string[] = []
  let current = ""
  let depth = 0
  let inString = false
  let escaped = false
  for (const ch of address) {
    if (inString) {
      current += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      current += ch
      continue
    }
    if (ch === "[") depth++
    if (ch === "]") depth--
    if (ch === "." && depth === 0) {
      parts.push(current)
      current = ""
      continue
    }
    current += ch
  }
  parts.push(current)

  let i = 0
  let prefix = ""
  while (parts[i] === "module" && i + 1 < parts.length) {
    prefix += `module.${parts[i + 1]}.`
    i += 2
  }
  if (parts[i] === "data") {
    prefix += "data."
    i++
  }
  const type = parts[i] ?? ""
  let name = parts.slice(i + 1).join(".")
  let key = ""
  const bracket = name.indexOf("[")
  if (bracket >= 0) {
    key = name.slice(bracket)
    name = name.slice(0, bracket)
  }
  return { prefix, type, name, key }
}

/** A word at least this long may wrap inside, where it can't fit on a line of its own. */
const LONG_WORD = 24

/**
 * Text in parts, each ending where it may wrap: after a , / . - _ or : in a
 * long word. A path, address, ID or JSON held in a string then wraps at its
 * separators, and no word is cut in the middle. A short word has none, so it
 * moves to the next line whole.
 */
export function wrapParts(text: string): string[] {
  const parts: string[] = []
  let current = ""
  for (const word of text.split(/(\s+)/)) {
    // After a comma always. After the others, not right after a quote or bracket,
    // `"/subscriptions/` wraps after `subscriptions/`, and not before a /, so
    // `https://` stays whole.
    const pieces = word.length >= LONG_WORD ? word.split(/(?<=,)|(?<=[^"[][/._:-])(?!\/)/) : [word]
    pieces.forEach((piece, i) => {
      if (i > 0) {
        parts.push(current)
        current = ""
      }
      current += piece
    })
  }
  parts.push(current)
  return parts
}

/** Compares strings with their numbers by value, so `[2]` comes before `[10]`. */
export const naturalCompare = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { numeric: true })

/** Runs of one resource's instances at least this long fold into one item. */
const FOLD_AT = 3

export interface ResourceItem {
  resource: PlanResourceChange
  parts: AddressParts
  /** What else happens to it, where it's in more than one list: "also updated" */
  also?: string
}

/** An item of the resource list: one resource, or a folded run of one resource's instances. */
export type ResourceListItem =
  | ({ kind: "resource" } & ResourceItem)
  | { kind: "run"; id: string; members: ResourceItem[] }

export interface ResourceGroup {
  action: PlanAction
  items: ResourceListItem[]
  count: number
}

/** What an action does to a resource, as a list says what else happens to one. */
const ACTION_DONE: Record<PlanAction, string> = {
  create: "created",
  update: "updated",
  replace: "replaced",
  delete: "destroyed",
  forget: "forgotten",
  import: "imported",
  move: "moved",
  read: "read",
}

/**
 * Every action a resource's change takes: its own, and an import or a move
 * that comes with it, which the counts count apart.
 */
function actionsOf(resource: PlanResourceChange): PlanAction[] {
  const actions = [resource.action]
  if (resource.importing && resource.action !== "import") actions.push("import")
  if (resource.previousAddress && resource.action !== "move") actions.push("move")
  return actions
}

/**
 * A unit's resources by action, most destructive first, each group listing
 * what its count counts. A resource imported or moved as well as changed is
 * in both groups, saying what else happens to it. Within a group, a resource
 * with FOLD_AT or more instances is one item holding them, in key order.
 */
export function resourceGroups(resources: readonly PlanResourceChange[]): ResourceGroup[] {
  const groups: ResourceGroup[] = []
  for (const action of ACTION_ORDER) {
    const ofAction = resources.filter((r) => actionsOf(r).includes(action))
    if (ofAction.length === 0) continue
    const families = new Map<string, ResourceItem[]>()
    for (const resource of ofAction) {
      const parts = splitAddress(resource.address)
      const id = `${parts.prefix}${parts.type}.${parts.name}`
      const others = actionsOf(resource).filter((a) => a !== action)
      const item: ResourceItem = {
        resource,
        parts,
        ...(others.length > 0
          ? { also: `also ${others.map((a) => ACTION_DONE[a]).join(" and ")}` }
          : {}),
      }
      const family = families.get(id)
      if (family) family.push(item)
      else families.set(id, [item])
    }
    const items: ResourceListItem[] = []
    for (const [id, members] of families) {
      if (members.length >= FOLD_AT && members.every((m) => m.parts.key)) {
        items.push({
          kind: "run",
          id: `${action}:${id}`,
          members: [...members].sort((a, b) => naturalCompare(a.parts.key, b.parts.key)),
        })
      } else {
        for (const member of members) items.push({ kind: "resource", ...member })
      }
    }
    groups.push({ action, items, count: ofAction.length })
  }
  return groups
}

/**
 * Where a key moves to along a row of `count`, as in a tablist or a
 * toolbar: the arrows go to the next or previous one, wrapping round, and
 * Home and End go to the ends. Null for any other key.
 */
export function rovingMove(key: string, index: number, count: number): number | null {
  const last = count - 1
  if (key === "ArrowRight") return index === last ? 0 : index + 1
  if (key === "ArrowLeft") return index === 0 ? last : index - 1
  if (key === "Home") return 0
  if (key === "End") return last
  return null
}

/** A tab of a unit's detail: an action it changes resources by, or its outputs. */
export type TabKey = PlanAction | "outputs"

export interface UnitTab {
  key: TabKey
  /** What it changes, as the unit's header says it: "24 to create", "1 output" */
  text: string
  /** How many it counts: the 24 of "24 to create" */
  count: number
  /** Whether the plan does this but the unit lists none of it: past the resource cap */
  unlisted?: boolean
}

/**
 * A unit's tabs: one for each action it changes resources by, most
 * destructive first, then one for its outputs. A tab counts what the plan
 * does, which can be more than the resources it lists. A unit past the
 * resource cap can list none of an action's, and that action still has its
 * tab, saying so.
 */
export function unitTabs(unit: PlanUnit): UnitTab[] {
  const groups = resourceGroups(unit.resources)
  const tabs: UnitTab[] = []
  for (const action of ACTION_ORDER) {
    const group = groups.find((g) => g.action === action)
    const phrase = COUNT_PHRASES.find((p) => p.action === action)
    const planned = phrase ? unit.counts[phrase.key] : 0
    if (!group && planned === 0) continue
    const count = planned || group?.count || 0
    tabs.push({
      key: action,
      count,
      text: phrase
        ? `${count} ${phrase.phrase}`
        : `${count} to ${ACTION_WORD[action].toLowerCase()}`,
      ...(group ? {} : { unlisted: true }),
    })
  }
  // Those left out to fit the plan's size count too, as a resource tab's do.
  const outputs = unit.outputs.length + (unit.omittedOutputs ?? 0)
  if (outputs > 0) {
    tabs.push({
      key: "outputs",
      count: outputs,
      text: `${outputs} output${outputs === 1 ? "" : "s"}`,
    })
  }
  return tabs
}

/** The addresses a group lists, in its order, a run's members included. */
export const groupAddresses = (group: ResourceGroup): string[] =>
  group.items.flatMap((item) =>
    item.kind === "resource"
      ? [item.resource.address]
      : item.members.map((m) => m.resource.address),
  )

/**
 * The resource a group lists at an address, a run's members included. Not
 * the unit's: one address can be in two groups as two different changes, as a
 * deposed delete and an update are.
 */
export function groupResource(group: ResourceGroup, address: string): PlanResourceChange | null {
  for (const item of group.items) {
    if (item.kind === "resource") {
      if (item.resource.address === address) return item.resource
    } else {
      const member = item.members.find((m) => m.resource.address === address)
      if (member) return member.resource
    }
  }
  return null
}

/** The resource a tab opens on: the first in its list. With no action, the first tab's. */
export function firstResource(
  resources: readonly PlanResourceChange[],
  action?: PlanAction,
): string | null {
  const groups = resourceGroups(resources)
  const group = action ? groups.find((g) => g.action === action) : groups[0]
  return (group && groupAddresses(group)[0]) ?? null
}
