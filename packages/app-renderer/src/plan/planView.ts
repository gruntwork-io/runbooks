import {
  PLAN_ACTIONS,
  type PlanAction,
  type PlanCounts,
  type PlanResourceChange,
  type PlanUnit,
} from "@runbooks/core/protocol"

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

type CountKey = keyof PlanCounts

const COUNT_PHRASES: readonly { key: CountKey; action: PlanAction; phrase: string }[] = [
  { key: "destroy", action: "delete", phrase: "to destroy" },
  { key: "replace", action: "replace", phrase: "to replace" },
  { key: "forget", action: "forget", phrase: "to forget" },
  { key: "change", action: "update", phrase: "to change" },
  { key: "add", action: "create", phrase: "to create" },
  { key: "import", action: "import", phrase: "to import" },
  { key: "move", action: "move", phrase: "to move" },
]

export const REPLACE_HINT = "OpenTofu's own log counts each replace as 1 to add + 1 to destroy"

export interface CountPhrase {
  action: PlanAction
  count: number
  text: string
}

const phrasesOf = (
  counts: PlanCounts,
  keep: (count: number, action: PlanAction) => boolean,
): CountPhrase[] =>
  COUNT_PHRASES.filter(({ key, action }) => keep(counts[key], action)).map(
    ({ key, action, phrase }) => ({ action, count: counts[key], text: `${counts[key]} ${phrase}` }),
  )

export const countPhrases = (counts: PlanCounts): CountPhrase[] =>
  phrasesOf(counts, (count) => count > 0)

const MAIN_ACTIONS: ReadonlySet<PlanAction> = new Set(["create", "update", "replace", "delete"])

export const legendPhrases = (counts: PlanCounts): CountPhrase[] =>
  phrasesOf(counts, (count, action) => count > 0 || MAIN_ACTIONS.has(action))

export const barPhrases = (counts: PlanCounts): CountPhrase[] => countPhrases(counts).reverse()

export type ResultKind = "planned" | "unchanged" | "failed" | "early" | "excluded"

export function unitResult(unit: PlanUnit): { kind: ResultKind; text: string; note: string } {
  switch (unit.outcome) {
    case "planned":
      return { kind: "planned", text: "Planned", note: "Only outputs change" }
    case "plannedOnRetry":
      return { kind: "planned", text: "Planned on retry", note: "Only outputs change" }
    case "noChanges":
      return { kind: "unchanged", text: "No changes", note: "Nothing changes" }
    case "failed":
      return {
        kind: "failed",
        text: "Failed",
        note: `Plan failed: ${unit.reason || "error"}. Open it to see why.`,
      }
    case "errorIgnored":
      return {
        kind: "failed",
        text: "Failed",
        note: unit.cause
          ? `Plan failed; error ignored by ${unit.cause}`
          : "Plan failed; error ignored",
      }
    case "erroredPartway":
      return {
        kind: "failed",
        text: "Failed",
        note:
          unit.resources.length > 0
            ? "The plan errored partway. Open it to see what it got to."
            : "The plan errored before it got to any change.",
      }
    case "unreadable":
      return {
        kind: "failed",
        text: "Failed",
        note: unit.error || "The plan file could not be read",
      }
    case "noPlan":
      return { kind: "failed", text: "No plan", note: "No plan was written" }
    case "stoppedEarly":
      return {
        kind: "early",
        text: "Stopped early",
        note: unit.cause ? `Skipped: ${unit.cause} failed first` : unit.reason || "Stopped early",
      }
    case "excluded":
      return {
        kind: "excluded",
        text: "Excluded",
        note: `Left out by an ${unit.reason || "exclude"}, not planned`,
      }
  }
}

export const isQuiet = (unit: PlanUnit): boolean => unitResult(unit).kind === "unchanged"

export const changedOutputs = (unit: PlanUnit): number =>
  unit.outputs.length + (unit.omittedOutputs ?? 0)

export function unitCrumb(name: string): { parent: string; leaf: string } {
  const slash = name.lastIndexOf("/")
  if (slash < 0) return { parent: "", leaf: name }
  return {
    parent: `${name.slice(0, slash).split("/").join(" / ")} / `,
    leaf: name.slice(slash + 1),
  }
}

export interface AddressParts {
  prefix: string
  type: string
  name: string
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

const LONG_WORD = 24

export function wrapParts(text: string): string[] {
  const parts: string[] = []
  let current = ""
  for (const word of text.split(/(\s+)/)) {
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

export const naturalCompare = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { numeric: true })

const FOLD_AT = 3

export interface ResourceItem {
  resource: PlanResourceChange
  parts: AddressParts
  also?: string
}

export type ResourceListItem =
  | ({ kind: "resource" } & ResourceItem)
  | { kind: "run"; id: string; members: ResourceItem[] }

export interface ResourceGroup {
  action: PlanAction
  items: ResourceListItem[]
  count: number
}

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

function actionsOf(resource: PlanResourceChange): PlanAction[] {
  const actions = [resource.action]
  if (resource.importing && resource.action !== "import") actions.push("import")
  if (resource.previousAddress && resource.action !== "move") actions.push("move")
  return actions
}

export function resourceGroups(resources: readonly PlanResourceChange[]): ResourceGroup[] {
  const groups: ResourceGroup[] = []
  for (const action of PLAN_ACTIONS) {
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

export function rovingMove(key: string, index: number, count: number): number | null {
  const last = count - 1
  if (key === "ArrowRight") return index === last ? 0 : index + 1
  if (key === "ArrowLeft") return index === 0 ? last : index - 1
  if (key === "Home") return 0
  if (key === "End") return last
  return null
}

export type TabKey = PlanAction | "outputs"

export interface UnitTab {
  key: TabKey
  text: string
  count: number
  unlisted?: boolean
}

export function unitTabs(unit: PlanUnit): UnitTab[] {
  const groups = resourceGroups(unit.resources)
  const tabs: UnitTab[] = []
  for (const action of PLAN_ACTIONS) {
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
  const outputs = changedOutputs(unit)
  if (outputs > 0) {
    tabs.push({
      key: "outputs",
      count: outputs,
      text: `${outputs} output${outputs === 1 ? "" : "s"}`,
    })
  }
  return tabs
}

export const groupAddresses = (group: ResourceGroup): string[] =>
  group.items.flatMap((item) =>
    item.kind === "resource"
      ? [item.resource.address]
      : item.members.map((m) => m.resource.address),
  )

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

export function firstResource(
  resources: readonly PlanResourceChange[],
  action?: PlanAction,
): string | null {
  const groups = resourceGroups(resources)
  const group = action ? groups.find((g) => g.action === action) : groups[0]
  return (group && groupAddresses(group)[0]) ?? null
}
