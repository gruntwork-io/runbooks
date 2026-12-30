import {
  type BlockView,
  type DiffLine,
  type EditedFiles,
  markedOneLine,
  type NextFile,
  NEXT_FILE_UNREADABLE,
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

export const willHold = (file: NextFile, choice: EditedFiles): boolean =>
  choice === "ask" && file.edited !== undefined && file.state === undefined

export const isHeld = (file: NextFile, choice: EditedFiles): boolean =>
  file.state === "held" || willHold(file, choice)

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

export interface KeptCount {
  readonly block: BlockId
  readonly next: { readonly folder: string; readonly kept?: number }
}

export const keptCountWithin = (counts: ReadonlyArray<KeptCount>, root: string): number =>
  counts.reduce(
    (sum, { next }) => (within(root, next.folder) === undefined ? sum : sum + (next.kept ?? 0)),
    0,
  )

export interface PendingSummary {
  readonly count: number
  readonly held: number
  readonly toHold: number
}

export const heldTitle = ({ held, toHold }: PendingSummary): string | undefined =>
  held === 0 && toHold === 0
    ? undefined
    : [...(held > 0 ? [`${held} held`] : []), ...(toHold > 0 ? [`${toHold} to hold`] : [])].join(
        ", ",
      )

export const summaryOf = (
  groups: ReadonlyArray<PendingGroup>,
  choice: EditedFiles,
): PendingSummary => ({
  count: groups.reduce((sum, { next }) => sum + waitingCount(next), 0),
  held: groups.reduce((sum, { next }) => sum + (next.held ?? 0), 0),
  toHold: groups.reduce(
    (sum, { next }) => sum + next.files.filter((file) => willHold(file, choice)).length,
    0,
  ),
})

type Edited = "changed" | "deleted" | "wasThere" | "untracked"

const editedKindOf = (file: NextFile): Edited => file.edited ?? "changed"

const removes = (file: NextFile): boolean => file.change === "deleted"

const HELD_BECAUSE: Readonly<Record<Edited, readonly [one: string, many: string]>> = {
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
}

const HELD_UNREADABLE = ["Runbooks can't read it", "Runbooks can't read them"] as const

const HELD_REMOVED_CHANGED = [
  "you changed it, and the template no longer makes it",
  "you changed them, and the template no longer makes them",
] as const

const HELD_REMOVED_TAIL = [
  "and the template no longer makes it",
  "and the template no longer makes them",
] as const

const heldBecauseOf = (file: NextFile, many: boolean): string => {
  const at = many ? 1 : 0
  if (file.diff._tag === "Unreadable") return HELD_UNREADABLE[at]
  const kind = editedKindOf(file)
  if (!removes(file)) return HELD_BECAUSE[kind][at]
  return kind === "changed"
    ? HELD_REMOVED_CHANGED[at]
    : `${HELD_BECAUSE[kind][at]}, ${HELD_REMOVED_TAIL[at]}`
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
  instructionMode: "Instruction mode is on, so nothing is written.",
  lastRunFailed: "The block's last run failed, so auto-accept doesn't write these changes.",
  autoAcceptOff: "Auto-accept is off, so the template's changes wait for you.",
  agentChange: "An AI agent may have changed something this block uses.",
  blockReset: "The block was reset, so its changes wait until you run it or accept them.",
  noPersonChange:
    "You didn't change its inputs: a repository or sign-in it uses changed, a file it wrote changed on disk, the runbook changed, or the session opened again.",
} as const

const WAITS_BECAUSE = {
  instructionMode: "turn instruction mode off to accept them",
  lastRunFailed: undefined,
  autoAcceptOff: undefined,
  agentChange: "an agent's change never writes until you accept it",
  blockReset: undefined,
  noPersonChange: "it writes with your next change, or when you accept it",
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
    const reasons = new Set(
      next.files
        .filter((file) => isHeld(file, choice))
        .map((file) => heldBecauseOf(file, waiting !== 1)),
    )
    const [only] = reasons
    return {
      why: undefined,
      count: `${plural(waiting, "file", "files")} held`,
      rest:
        reasons.size === 1 && only !== undefined ? only : "each is not as the block last wrote it",
      heldOnly,
    }
  }
  const because = next.waits === undefined ? undefined : WAITS_BECAUSE[next.waits]
  return {
    why: next.waits === undefined ? undefined : WHY[next.waits],
    count: plural(waiting, "change waits", "changes wait"),
    rest:
      [because, next.waits === "instructionMode" ? undefined : policyLine(next, choice)]
        .filter((line) => line !== undefined)
        .join(". ") || undefined,
    heldOnly,
  }
}

export interface Written {
  readonly files: number
  readonly removed: number
  readonly truncated: boolean
  readonly firstFile?: string | undefined
}

export function writtenLine(written: Written, next: NextFiles | undefined, waits = false): string {
  const atLeast = written.truncated ? "at least " : ""
  const wrote = (count: number) => `${atLeast}${plural(count, "file", "files")}`
  const held = next?.held ?? 0
  const kept = next?.kept ?? 0
  const ran =
    next?.wroteNothing === true
      ? []
      : [
          ...(written.files > 0
            ? [`${waits ? "Last run wrote" : "Wrote"} ${wrote(written.files)}`]
            : []),
          ...(written.removed === 0
            ? []
            : [
                written.files > 0
                  ? `removed ${atLeast}${written.removed}`
                  : `${waits ? "Last run removed" : "Removed"} ${wrote(written.removed)}`,
              ]),
        ]
  return [
    ...ran,
    ...(held > 0 ? [`${held} held`] : []),
    ...(kept > 0 ? [`${ran.length === 0 && held === 0 ? "Kept" : "kept"} ${kept} of yours`] : []),
  ].join(" · ")
}

export interface BlockNotice {
  readonly tone: "waits" | "held" | "kept"
  readonly text: string
  readonly action?: "accept" | "pending" | "changed"
}

const WAITS_LINE = {
  instructionMode: (count: string) =>
    `Instruction mode is on: ${count}. Nothing is written until it is off.`,
  lastRunFailed: (count: string) => `The last run failed: ${count}.`,
  autoAcceptOff: (count: string) => `${count}: Auto-accept is off.`,
  agentChange: (count: string) =>
    `An AI agent may have changed something it uses: ${count} for you.`,
  blockReset: (count: string) => `The block was reset: ${count}.`,
  noPersonChange: (count: string) => `You didn't change its inputs: ${count} for you.`,
} as const

export function noticeOf(next: NextFiles, choice: EditedFiles): BlockNotice | undefined {
  const waiting = waitingCount(next)
  if (next.waits !== undefined)
    return {
      tone: "waits",
      text: WAITS_LINE[next.waits](plural(waiting, "change waits", "changes wait")),
      ...(next.waits === "instructionMode" ? {} : { action: "accept" as const }),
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

const EDITED_SENTENCE: Readonly<Record<Edited, string>> = {
  changed: "You changed it.",
  deleted: "You deleted it.",
  wasThere: "Was here before the block first wrote it.",
  untracked:
    "The block lost its record of what it wrote, so it can't tell if you changed this file.",
}

const editedSentenceOf = (file: NextFile): string => {
  const kind = editedKindOf(file)
  if (!removes(file)) return EDITED_SENTENCE[kind]
  return kind === "changed"
    ? "You changed it, and the template no longer makes it."
    : `${EDITED_SENTENCE[kind]} The template no longer makes it.`
}

export function heldNote(file: NextFile, instructionMode: boolean): string | undefined {
  if (file.diff._tag === "Unreadable") return undefined
  const sentence = editedSentenceOf(file)
  if (file.state !== "held")
    return instructionMode ? sentence : `${sentence} Accept all holds it for you.`
  if (removes(file) || editedKindOf(file) !== "changed") return sentence
  const count = Math.max(file.additions, file.deletions)
  return count === 0 ? EDITED_SENTENCE.changed : linesDiffer(count)
}

export const plainNote = (file: NextFile): string =>
  file.change === "created"
    ? "The template adds this file."
    : file.change === "deleted"
      ? "The template removes this file."
      : "The template changes this file."

const ACCEPT_SENTENCE: Readonly<Record<Edited, string>> = {
  changed: "Accept writes the template's file over it.",
  deleted: "Accept writes the template's file again.",
  wasThere: "Accept writes the template's file over it.",
  untracked: "Accept writes the template's file over it.",
}

export const overwriteNote = (file: NextFile): string =>
  `${file.diff._tag === "Unreadable" ? "Runbooks can't read it." : editedSentenceOf(file)} ${removes(file) ? "Accept removes it." : ACCEPT_SENTENCE[editedKindOf(file)]}`

export const keptNote = (file: NextFile): string =>
  removes(file)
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

const UNREADABLE_CAUSE: ReadonlyMap<string, string> = new Map([
  [NEXT_FILE_UNREADABLE.permissionDenied, "permission denied"],
  [NEXT_FILE_UNREADABLE.notAFile, "it is not a file"],
  [NEXT_FILE_UNREADABLE.outsideItsFolder, "it leads outside its folder"],
])

/** The words for why a next file can't be read, or none for a reason the window doesn't know. */
export const reasonPhrase = (reason: string): string | undefined => UNREADABLE_CAUSE.get(reason)
