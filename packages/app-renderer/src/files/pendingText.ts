import {
  type BlockView,
  type DiffLine,
  type EditedFiles,
  markedOneLine,
  type NextFile,
  type NextFiles,
  type NextFilesVersion,
} from "@runbooks/core/protocol"
import { plural } from "./words.ts"

export type BlockId = BlockView["block"]

export interface PendingGroup {
  readonly block: BlockId
  readonly title: string
  readonly next: NextFiles
}

export interface KeptFile {
  readonly block: BlockId
  readonly title: string
  readonly version: NextFilesVersion
  readonly file: NextFile
  readonly shown: string
}

export const isKept = (file: NextFile): boolean => file.state === "kept"

export const isHeld = (file: NextFile, choice: EditedFiles): boolean =>
  file.state === "held" || (choice === "ask" && file.edited !== undefined && file.state !== "kept")

export const waitingCount = (next: NextFiles): number => next.total - (next.kept ?? 0)

const slashed = (path: string): string => path.replace(/\\/g, "/").replace(/\/+$/, "")

export const within = (root: string, folder: string): string | undefined => {
  const base = slashed(root)
  const inside = slashed(folder)
  if (inside === base) return ""
  return inside.startsWith(`${base}/`) ? inside.slice(base.length + 1) : undefined
}

export const holdsFolder = (roots: ReadonlyArray<string>, folder: string): boolean =>
  roots.some((root) => within(root, folder) !== undefined)

export const keptWithin = (
  groups: ReadonlyArray<PendingGroup>,
  root: string,
): ReadonlyArray<KeptFile> =>
  groups.flatMap(({ block, title, next }) => {
    const rel = within(root, next.folder)
    return rel === undefined
      ? []
      : next.files.filter(isKept).map((file) => ({
          block,
          title,
          version: next.version,
          file,
          shown: rel === "" ? file.path : `${rel}/${file.path}`,
        }))
  })

export interface PendingSummary {
  readonly count: number
  readonly held: boolean
}

export const summaryOf = (
  groups: ReadonlyArray<PendingGroup>,
  choice: EditedFiles,
): PendingSummary => ({
  count: groups.reduce((sum, { next }) => sum + waitingCount(next), 0),
  held: groups.some(
    ({ next }) => (next.held ?? 0) > 0 || next.files.some((f) => isHeld(f, choice)),
  ),
})

type Kind = "changed" | "deleted" | "wasThere" | "untracked" | "removed" | "unreadable"

const kindOf = (file: NextFile): Kind =>
  file.diff._tag === "Unreadable"
    ? "unreadable"
    : file.change === "deleted"
      ? "removed"
      : (file.edited ?? "changed")

const HELD_BECAUSE: Readonly<Record<Kind, readonly [one: string, many: string]>> = {
  changed: [
    "you changed it since the block wrote it",
    "you changed them since the block wrote them",
  ],
  deleted: [
    "you deleted it since the block wrote it",
    "you deleted them since the block wrote them",
  ],
  wasThere: [
    "it was here before the block first wrote it",
    "they were here before the block first wrote them",
  ],
  untracked: [
    "the block lost its record of what it wrote, so it can't tell if you changed it",
    "the block lost its record of what it wrote, so it can't tell if you changed them",
  ],
  removed: [
    "you changed it, and the template no longer makes it",
    "you changed them, and the template no longer makes them",
  ],
  unreadable: ["Runbooks can't read it", "Runbooks can't read them"],
}

const nameList = (files: ReadonlyArray<NextFile>, count: number): string => {
  const names = files.slice(0, 2).map(({ path }) => markedOneLine(path))
  const more = count - names.length
  return more > 0
    ? `${names.join(", ")} and ${plural(more, "more file", "more files")}`
    : names.join(" and ")
}

const policyLine = (next: NextFiles, choice: EditedFiles): string | undefined => {
  const edited = next.files.filter((file) => file.edited !== undefined && !isKept(file))
  if (choice === "mine" || edited.length === 0) return undefined
  const names = nameList(edited, Math.max((next.edited ?? 0) - (next.kept ?? 0), edited.length))
  const anyDeleted = edited.some((file) => file.edited === "deleted")
  const which = edited.every((file) => file.edited === "changed" || file.edited === "deleted")
    ? anyDeleted
      ? "which you changed or deleted"
      : "which you changed"
    : anyDeleted
      ? "that you changed or deleted, or that were already there"
      : "that you changed or that were already there"
  return choice === "ask"
    ? `Accept all holds ${names}, ${which}, and asks you`
    : `Accept all writes the template's files over ${names}, ${which}`
}

export interface Status {
  readonly why: string | undefined
  readonly count: string
  readonly rest: string | undefined
  readonly heldOnly: boolean
}

const WHY = {
  autoAcceptOff: "Auto-accept is off, so the template's changes wait for you.",
  agentChange: "An AI agent changed the values this block reads.",
  noPersonChange:
    "No edit of the values caused these changes: the session opened again, or the runbook changed. They wait for you.",
} as const

const WAITS_BECAUSE = {
  autoAcceptOff: undefined,
  agentChange: "an agent's change never writes until you accept it",
  noPersonChange: "nothing writes until you accept it",
} as const

export function statusOf(next: NextFiles, choice: EditedFiles): Status {
  const waiting = waitingCount(next)
  const heldOnly = next.waits === undefined && waiting > 0 && (next.held ?? 0) === waiting
  if (next.kept !== undefined && waiting === 0)
    return {
      why: undefined,
      count: `${plural(next.kept, "file", "files")} kept as you changed ${next.kept === 1 ? "it" : "them"}`,
      rest: undefined,
      heldOnly: false,
    }
  if (heldOnly) {
    const kinds = new Set(next.files.filter((file) => isHeld(file, choice)).map(kindOf))
    const [only] = kinds
    return {
      why: undefined,
      count: `${plural(waiting, "file", "files")} held`,
      rest:
        kinds.size === 1 && only !== undefined
          ? HELD_BECAUSE[only][waiting === 1 ? 0 : 1]
          : "each is not as the block last wrote it",
      heldOnly,
    }
  }
  const because = next.waits === undefined ? undefined : WAITS_BECAUSE[next.waits]
  return {
    why: next.waits === undefined ? undefined : WHY[next.waits],
    count: plural(waiting, "change waits", "changes wait"),
    rest:
      [because, policyLine(next, choice)].filter((line) => line !== undefined).join(". ") ||
      undefined,
    heldOnly,
  }
}

export interface Written {
  readonly files: number
  readonly truncated: boolean
}

export function writtenLine(written: Written, next: NextFiles | undefined): string {
  const files = plural(written.files, "file", "files")
  const held = next?.held ?? 0
  const kept = next?.kept ?? 0
  return [
    written.truncated ? `Wrote at least ${files}` : `Wrote ${files}`,
    ...(held > 0 ? [`${held} held`] : []),
    ...(kept > 0 ? [`kept ${kept} of yours`] : []),
  ].join(" · ")
}

export interface BlockNotice {
  readonly tone: "waits" | "held" | "kept"
  readonly text: string
  readonly action: "accept" | "pending" | "changed"
}

const WAITS_LINE = {
  autoAcceptOff: (count: string) => `${count}: Auto-accept is off.`,
  agentChange: (count: string) => `An AI agent changed the values: ${count} for you.`,
  noPersonChange: (count: string) =>
    `The runbook changed, or its session opened again: ${count} for you.`,
} as const

export function noticeOf(next: NextFiles, choice: EditedFiles): BlockNotice | undefined {
  const waiting = waitingCount(next)
  if (next.waits !== undefined)
    return {
      tone: "waits",
      text: WAITS_LINE[next.waits](plural(waiting, "change waits", "changes wait")),
      action: "accept",
    }
  const status = statusOf(next, choice)
  if (status.heldOnly && status.rest !== undefined)
    return { tone: "held", text: `${status.count}: ${status.rest}.`, action: "pending" }
  const kept = next.kept ?? 0
  if (waiting === 0 && kept > 0)
    return {
      tone: "kept",
      text: `Kept ${plural(kept, "file", "files")} you changed${choice === "mine" ? ", as Always use mine says" : ""}.`,
      action: "changed",
    }
  return undefined
}

const linesDiffer = (count: number): string =>
  `${count} ${count === 1 ? "line differs" : "lines differ"}.`

export function heldNote(file: NextFile): string | undefined {
  if (file.diff._tag === "Unreadable") return undefined
  if (file.change === "deleted") return "You changed it, and the template no longer makes it."
  if (file.edited === "deleted") return "You deleted it."
  if (file.edited === "wasThere") return "Was here before the block first wrote it."
  if (file.edited === "untracked")
    return "The block lost its record of what it wrote, so it can't tell if you changed this file."
  if (file.state !== "held") return "You changed it: held."
  const count = Math.max(file.additions, file.deletions)
  return count === 0 ? "You changed it." : linesDiffer(count)
}

export const plainNote = (file: NextFile): string =>
  file.change === "created"
    ? "The template adds this file."
    : file.change === "deleted"
      ? "The template removes this file."
      : "The template changes this file."

export const overwriteNote = (file: NextFile): string =>
  file.change === "deleted"
    ? "You changed it. Accept removes it."
    : file.edited === "deleted"
      ? "You deleted it. Accept writes the template's file again."
      : "You changed it. Accept writes the template's file over it."

export const keptNote = (file: NextFile): string =>
  file.change === "deleted"
    ? "Yours stays. The template no longer makes it."
    : file.edited === "deleted"
      ? "Yours stays deleted. The template's, not written:"
      : "Yours stays. The template's, not written:"

export interface SideLine {
  readonly text: string
  readonly differs: boolean
  readonly ruleAbove: boolean
  readonly ruleBelow: boolean
}

export interface Sides {
  readonly yours: ReadonlyArray<SideLine>
  readonly template: ReadonlyArray<SideLine>
}

export function sidesOf(lines: ReadonlyArray<DiffLine>): Sides {
  const yours: SideLine[] = []
  const template: SideLine[] = []
  let afterDeletion = false
  for (const { kind, text } of lines) {
    switch (kind) {
      case "deletion":
        yours.push({ text, differs: true, ruleAbove: false, ruleBelow: false })
        afterDeletion = true
        break
      case "addition":
        template.push({ text, differs: true, ruleAbove: afterDeletion, ruleBelow: false })
        afterDeletion = false
        break
      case "context":
        yours.push({ text, differs: false, ruleAbove: false, ruleBelow: false })
        template.push({ text, differs: false, ruleAbove: afterDeletion, ruleBelow: false })
        afterDeletion = false
        break
    }
  }
  const last = template.at(-1)
  if (afterDeletion && last !== undefined)
    template[template.length - 1] = { ...last, ruleBelow: true }
  return { yours, template }
}

export const reasonPhrase = (reason: string): string =>
  markedOneLine(
    reason.replace(/\.$/, "").replace(/^([A-Z])(?=[a-z])/, (first) => first.toLowerCase()),
  )
