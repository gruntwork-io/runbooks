/**
 * A changed repository file's card in the Files panel, as today's
 * (web/src/components/artifacts/workspace/ChangedFilesView.tsx and
 * code/DiffTable.tsx): a header that folds the card, with how the file
 * changed, its path, a button that copies the path, and its counts of
 * added and deleted lines; and under it the file's diff against the
 * commit, its unchanged runs folded behind "Expand N hidden lines", or why
 * it has none.
 */
import {
  ArrowDownToLine,
  ArrowUpToLine,
  ChevronRight,
  FileDiff,
  FileMinus,
  FilePlus,
  UnfoldVertical,
} from "lucide-react"
import { useState } from "react"
import {
  type DiffLine,
  LIMITS,
  markedOneLine,
  type RepositoryChange,
  type RepositoryDiff,
} from "@runbooks/core/protocol"
import { CopyButton } from "./copy.tsx"
import { type DiffSection, diffSections, type NumberedLine } from "./diff.ts"
import { sizeText } from "./words.ts"

type Change = RepositoryChange["change"]

/** How a file changed, as a word and the icon today's panel shows. */
const CHANGES = {
  created: { word: "Added", Icon: FilePlus },
  modified: { word: "Modified", Icon: FileDiff },
  deleted: { word: "Deleted", Icon: FileMinus },
} as const satisfies Record<Change, unknown>

export const changeWord = (change: Change): string => CHANGES[change].word

export function ChangeIcon({ change }: { readonly change: Change }) {
  const { Icon } = CHANGES[change]
  return <Icon aria-hidden className="files-change-icon" data-change={change} />
}

/** Each of the five boxes, by its place. */
const BOXES = ["first", "second", "third", "fourth", "fifth"] as const

/**
 * Today's five boxes of a file's or a repository's added and deleted
 * lines: each kind that has a line at least one box, and grey for none.
 */
export const proportionOf = (
  additions: number,
  deletions: number,
): ReadonlyArray<"addition" | "deletion" | "none"> => {
  const total = additions + deletions
  if (total === 0) return BOXES.map(() => "none")
  const added = Math.min(
    deletions > 0 ? BOXES.length - 1 : BOXES.length,
    Math.max(additions > 0 ? 1 : 0, Math.round((additions / total) * BOXES.length)),
  )
  return BOXES.map((_, box) => (box < added ? "addition" : "deletion"))
}

export function Proportion({
  additions,
  deletions,
}: {
  readonly additions: number
  readonly deletions: number
}) {
  const kinds = proportionOf(additions, deletions)
  return (
    <span className="files-proportion" aria-hidden>
      {BOXES.map((box, at) => (
        <span key={box} data-kind={kinds[at]} />
      ))}
    </span>
  )
}

/**
 * The id of a file's card, which a tree item scrolls to. An id is never
 * drawn, so none needs a mark for a reader (see `cardId` in filesPanel.tsx,
 * which marks its path the same way, for the same reasons).
 */
export const diffCardId = (path: string) => `diff-file-${markedOneLine(path)}`

export function DiffCard({
  file,
  folded,
  selected,
  onFold,
}: {
  readonly file: RepositoryChange
  readonly folded: boolean
  /** Picked in the tree: today's ring around the card. */
  readonly selected: boolean
  readonly onFold: () => void
}) {
  return (
    <article
      className="files-card files-diff"
      id={diffCardId(file.path)}
      data-testid={diffCardId(file.path)}
      data-selected={selected ? "" : undefined}
    >
      <header>
        <button
          type="button"
          className="files-diff-toggle"
          aria-expanded={!folded}
          aria-description={changeWord(file.change)}
          onClick={onFold}
        >
          <ChevronRight aria-hidden data-open={folded ? undefined : ""} />
          <ChangeIcon change={file.change} />
          <span className="files-card-path">{file.path}</span>
          {file.additions > 0 ? (
            <span className="files-additions">{` +${file.additions}`}</span>
          ) : null}
          {file.deletions > 0 ? (
            <span className="files-deletions">{` -${file.deletions}`}</span>
          ) : null}
        </button>
        <CopyButton text={file.path} label="Copy file path" />
        <Proportion additions={file.additions} deletions={file.deletions} />
      </header>
      {folded ? null : <DiffBody diff={file.diff} />}
    </article>
  )
}

function DiffBody({ diff }: { readonly diff: RepositoryDiff }) {
  switch (diff._tag) {
    case "Lines":
      return diff.lines.length === 0 ? (
        <p className="files-note">The file has no lines.</p>
      ) : (
        <DiffTable lines={diff.lines} />
      )
    case "Binary":
      return <p className="files-note">Binary file: its diff isn't shown.</p>
    case "TooLarge":
      return (
        <p className="files-note">
          {`A version of this file is larger than ${sizeText(LIMITS.maxRepositoryFileBytes)}, too large to diff inline.`}
        </p>
      )
    case "Skipped":
      return (
        <p className="files-note">
          {`The panel shows at most ${sizeText(LIMITS.maxRepositoryDiffChars)} of diffs at once, so this file's isn't shown.`}
        </p>
      )
    case "Unreadable":
      return <p className="files-note">{`Can't show this file's diff: ${diff.reason}`}</p>
    default: {
      const unhandled: never = diff
      throw new Error(`The panel has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** A folded run's place, which stays put as lines around it change: its first line's numbers. */
const foldKey = (section: DiffSection) => {
  const [first] = section.lines
  return `${first?.before ?? ""}:${first?.after ?? ""}`
}

const FOLD_ICONS = { start: ArrowUpToLine, between: UnfoldVertical, end: ArrowDownToLine } as const

/** The lines, each change with its context, and each other unchanged run folded until expanded. */
export function DiffTable({ lines }: { readonly lines: ReadonlyArray<DiffLine> }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  return (
    <div className="files-diff-scroll">
      <table className="files-diff-table">
        <tbody>
          {diffSections(lines).flatMap((section) => {
            const key = foldKey(section)
            if (section._tag === "Shown" || expanded.has(key))
              return section.lines.map((numbered) => (
                <LineRow
                  key={`${numbered.before ?? ""}:${numbered.after ?? ""}`}
                  numbered={numbered}
                />
              ))
            const Icon = FOLD_ICONS[section.at]
            const count = section.lines.length
            return [
              <tr key={`fold-${key}`} className="files-diff-fold">
                <td colSpan={4}>
                  <button type="button" onClick={() => setExpanded(new Set(expanded).add(key))}>
                    <Icon aria-hidden />
                    {`Expand ${count} hidden ${count === 1 ? "line" : "lines"}`}
                  </button>
                </td>
              </tr>,
            ]
          })}
        </tbody>
      </table>
    </div>
  )
}

const PREFIX = { addition: "+", deletion: "-", context: " " } as const

function LineRow({ numbered: { line, before, after } }: { readonly numbered: NumberedLine }) {
  return (
    <tr data-kind={line.kind}>
      <td className="files-diff-number">{before}</td>
      <td className="files-diff-number">{after}</td>
      <td className="files-diff-prefix">{PREFIX[line.kind]}</td>
      <td className="files-diff-text">{line.text}</td>
    </tr>
  )
}
