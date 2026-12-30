import { Effect } from "effect"
import { Info } from "lucide-react"
import { type ReactNode, useContext, useState } from "react"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import { type EditedFiles, markedOneLine, type NextFile } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { FollowingContext, useEditedFiles, useInstructionMode } from "../following.ts"
import { MoreLinesNote, MoreNextFiles, NextFileBody, NextFileCard } from "../nextFilesView.tsx"
import { ScriptText } from "../scriptText.tsx"
import { heardName } from "../stepName.ts"
import { FolderPath } from "./copy.tsx"
import { FileTree } from "./fileTree.tsx"
import { KeptCountContext, PendingContext } from "./pendingStore.ts"
import {
  type BlockId,
  heldNote,
  holdsFolder,
  isHeld,
  isKept,
  type KeptFile,
  keptNote,
  keptCountWithin,
  keptWithin,
  overwriteNote,
  type PendingGroup,
  type PendingSummary,
  plainNote,
  reasonPhrase,
  type SideLine,
  sidesOf,
  statusOf,
  summaryOf,
  waitingCount,
  willHold,
} from "./pendingText.ts"
import { keptGroupId, pendingGroupId } from "./reveal.ts"
import { filesInTreeOrder, rowsOf, type TreeNode, treeOf } from "./tree.ts"
import { TreeSplit } from "./treeSplit.tsx"
import { plural } from "./words.ts"

export function usePendingSummary(): PendingSummary {
  const groups = useContext(PendingContext)
  return summaryOf(groups, useEditedFiles())
}

export function useKeptWithin(root: string): ReadonlyArray<KeptFile> {
  return keptWithin(useContext(PendingContext), root)
}

export function useKeptCountWithin(root: string): number {
  return keptCountWithin(useContext(KeptCountContext), root)
}

function useSends(block: BlockId) {
  const { act } = useContext(FollowingContext)
  const [said, setSaid] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const send = (request: ViewRequest) => {
    ignoreRepeatedClicks()
    setBusy(true)
    Effect.runFork(
      Effect.flatMap(act(block, request), (line) =>
        Effect.sync(() => {
          setSaid(line)
          setBusy(false)
        }),
      ),
    )
  }
  return { said, busy, send }
}

const entryId = (block: BlockId, shown: string) => `pending-file-${block}-${markedOneLine(shown)}`

function Tag({ tone, children }: { readonly tone: string; readonly children: ReactNode }) {
  return (
    <span className="pending-tag" data-tone={tone}>
      {children}
    </span>
  )
}

const MARKS = { created: "A", modified: "M", deleted: "D" } as const

function Mark({ change }: { readonly change: NextFile["change"] }) {
  return (
    <span className="pending-mark" data-change={change} aria-hidden>
      {MARKS[change]}
    </span>
  )
}

const folderToggle = (
  node: TreeNode,
  open: ReadonlySet<string>,
  folders: ReadonlyMap<string, boolean>,
): ReadonlyMap<string, boolean> => new Map(folders).set(node.path, !open.has(node.path))

const openFolders = (
  tree: ReadonlyArray<TreeNode>,
  folders: ReadonlyMap<string, boolean>,
): ReadonlySet<string> =>
  new Set(
    rowsOf(tree, "all").flatMap(({ node }) =>
      node._tag === "Folder" && (folders.get(node.path) ?? true) ? [node.path] : [],
    ),
  )

export function PendingTab({ roots }: { readonly roots: ReadonlyArray<string> }) {
  const groups = useContext(PendingContext)
  const choice = useEditedFiles()
  const shown = groups.filter(
    ({ next }) => waitingCount(next) > 0 || !holdsFolder(roots, next.folder),
  )
  if (shown.length === 0)
    return (
      <p className="files-note" role="status">
        Nothing waits. Changes a block has not written yet, and files held for you, appear here.
      </p>
    )
  return (
    <div className="pending-groups" data-testid="filetree-pending">
      {shown.map((group) => (
        <PendingGroupView
          key={group.block}
          group={group}
          choice={choice}
          showsKept={!holdsFolder(roots, group.next.folder)}
        />
      ))}
    </div>
  )
}

function PendingGroupView({
  group: { block, title, next },
  choice,
  showsKept,
}: {
  readonly group: PendingGroup
  readonly choice: EditedFiles
  readonly showsKept: boolean
}) {
  const { said, busy, send } = useSends(block)
  const instructionMode = useInstructionMode() || next.waits === "instructionMode"
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [folders, setFolders] = useState<ReadonlyMap<string, boolean>>(new Map())
  const status = statusOf(next, choice)
  const waiting = next.files.filter((file) => !isKept(file))
  const held = waiting.filter((file) => isHeld(file, choice))
  const [firstHeld, ...otherHeld] = held.map(({ path }) => path)
  const offersHeldAll = firstHeld !== undefined && otherHeld.length > 0
  const onlyHeldWait = offersHeldAll && held.length === waitingCount(next)
  const kept: ReadonlyArray<KeptFile> = showsKept
    ? next.files
        .filter(isKept)
        .map((file) => ({ block, title, version: next.version, file, shown: file.path }))
    : []
  const tree = treeOf(waiting.map(({ path }) => path))
  const open = openFolders(tree, folders)
  const byPath = new Map(waiting.map((file) => [file.path, file]))
  const pick = (node: TreeNode) => {
    if (node._tag === "Folder") return setFolders(folderToggle(node, open, folders))
    setSelected(node.path)
    document.getElementById(entryId(block, node.path))?.scrollIntoView({ block: "start" })
  }
  const more = next.total - next.files.length
  return (
    <section
      className="pending-group"
      id={pendingGroupId(block)}
      data-testid={pendingGroupId(block)}
      aria-label={`Pending in ${heardName(title)}`}
    >
      <h3>{markedOneLine(title)}</h3>
      {status.why === undefined ? null : (
        <div className="pending-why" role="status">
          <Info aria-hidden />
          <span>{status.why}</span>
          {onlyHeldWait || instructionMode ? null : (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => send({ _tag: "RunBlock", nextFilesVersion: next.version })}
            >
              Accept all
            </Button>
          )}
        </div>
      )}
      <div className="pending-status-row">
        <p
          className="pending-status"
          data-testid="pending-status"
          data-tone={status.heldOnly ? "held" : undefined}
        >
          <b>{status.count}</b>
          {status.rest === undefined ? null : (
            <>
              <span aria-hidden> · </span>
              <span>{status.rest}</span>
            </>
          )}
        </p>
        {offersHeldAll && !instructionMode ? (
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() =>
              send({
                _tag: "AcceptNextFiles",
                nextFilesVersion: next.version,
                files: [firstHeld, ...otherHeld],
              })
            }
          >
            Use the template's for all
          </Button>
        ) : null}
      </div>
      {said === undefined ? null : (
        <p className="files-note" role="alert">
          {said}
        </p>
      )}
      <FolderPath folder={next.folder} within="session" />
      <TreeSplit
        heading="Pending"
        tree={
          <>
            {waiting.length === 0 ? null : (
              <FileTree
                label="Pending"
                nodes={tree}
                open={open}
                selected={selected}
                onPick={pick}
                descriptions={new Map(waiting.map(({ path, change }) => [path, change]))}
                badges={
                  new Map(
                    waiting.map((file) => [
                      file.path,
                      isHeld(file, choice) ? (
                        <Tag tone="held">{willHold(file, choice) ? "Will be held" : "Held"}</Tag>
                      ) : (
                        <Mark change={file.change} />
                      ),
                    ]),
                  )
                }
              />
            )}
            {kept.length === 0 ? null : (
              <KeptTree kept={kept} selected={selected} onSelect={setSelected} />
            )}
          </>
        }
      >
        {filesInTreeOrder(tree).map((path) => {
          const file = byPath.get(path)
          return file === undefined ? null : (
            <NextFileEntry
              key={path}
              entry={{ block, title, version: next.version, file, shown: path }}
              choice={choice}
            />
          )
        })}
        {kept.length === 0 ? null : <KeptCards kept={kept} />}
        {more > 0 ? <MoreNextFiles more={more} /> : null}
      </TreeSplit>
    </section>
  )
}

export function KeptTree({
  kept,
  selected,
  onSelect,
}: {
  readonly kept: ReadonlyArray<KeptFile>
  readonly selected: string | undefined
  readonly onSelect: (path: string) => void
}) {
  const [folders, setFolders] = useState<ReadonlyMap<string, boolean>>(new Map())
  const tree = treeOf(kept.map(({ shown }) => shown))
  const open = openFolders(tree, folders)
  const pick = (node: TreeNode) => {
    if (node._tag === "Folder") return setFolders(folderToggle(node, open, folders))
    onSelect(node.path)
    const found = kept.find(({ shown }) => shown === node.path)
    if (found !== undefined)
      document.getElementById(entryId(found.block, found.shown))?.scrollIntoView({ block: "start" })
  }
  return (
    <>
      <p className="pending-kept-heading" aria-hidden>
        Kept as you changed them
      </p>
      <FileTree
        label="Kept as you changed them"
        nodes={tree}
        open={open}
        selected={selected}
        onPick={pick}
        badges={
          new Map(
            kept.map(({ shown }) => [
              shown,
              <Tag key={shown} tone="kept">
                Kept
              </Tag>,
            ]),
          )
        }
      />
    </>
  )
}

export function KeptCards({ kept }: { readonly kept: ReadonlyArray<KeptFile> }) {
  const choice = useEditedFiles()
  const blocks = Array.from(new Set(kept.map(({ block }) => block)))
  return blocks.map((block) => {
    const own = kept.filter((one) => one.block === block)
    const title = own[0]?.title
    return (
      <section key={block} id={keptGroupId(block)} className="pending-kept">
        <h3>
          {blocks.length > 1 && title !== undefined
            ? `Kept as you changed them: ${markedOneLine(title)}`
            : "Kept as you changed them"}
        </h3>
        {own.map((one) => (
          <NextFileEntry key={one.shown} entry={one} choice={choice} />
        ))}
      </section>
    )
  })
}

type Treatment = "kept" | "held" | "overwrite" | "plain"

const treatmentOf = (file: NextFile, choice: EditedFiles): Treatment =>
  isKept(file)
    ? "kept"
    : isHeld(file, choice)
      ? "held"
      : file.edited === undefined
        ? "plain"
        : "overwrite"

const noteOf = (
  file: NextFile,
  treatment: Treatment,
  instructionMode: boolean,
): string | undefined => {
  switch (treatment) {
    case "kept":
      return keptNote(file)
    case "held":
      return heldNote(file, instructionMode)
    case "overwrite":
      return overwriteNote(file)
    case "plain":
      return plainNote(file)
  }
}

function NextFileEntry({
  entry,
  choice,
}: {
  readonly entry: KeptFile
  readonly choice: EditedFiles
}) {
  const { block, version, file, shown } = entry
  const { said, busy, send } = useSends(block)
  const instructionMode = useInstructionMode()
  const treatment = treatmentOf(file, choice)
  const named = { nextFilesVersion: version, files: [file.path] } as const
  const note = noteOf(file, treatment, instructionMode)
  const use =
    file.change === "deleted" ? "Remove it, as the template does" : "Use the template's file"
  return (
    <section
      className="pending-file"
      id={entryId(block, shown)}
      data-testid={entryId(block, shown)}
    >
      <div className="pending-file-row">
        <span className="pending-file-path" data-testid="pending-file-path">
          {markedOneLine(shown)}
        </span>
        {note === undefined ? null : (
          <span className="pending-file-note" data-testid="pending-file-note">
            {note}
          </span>
        )}
        <span className="pending-file-actions">
          {treatment === "held" ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => send({ _tag: "KeepNextFiles", ...named })}
            >
              Keep my file
            </Button>
          ) : null}
          {instructionMode ? null : (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => send({ _tag: "AcceptNextFiles", ...named })}
            >
              {treatment === "kept" || treatment === "held" ? use : "Accept"}
            </Button>
          )}
        </span>
      </div>
      {said === undefined ? null : (
        <p className="files-note" role="alert">
          {said}
        </p>
      )}
      {treatment === "kept" || treatment === "held" ? (
        <SidesBody file={file} yours={treatment === "held"} />
      ) : (
        <NextFileCard file={file} />
      )}
    </section>
  )
}

function SidesBody({ file, yours }: { readonly file: NextFile; readonly yours: boolean }) {
  const { diff } = file
  if (diff._tag === "Unreadable") {
    const cause = reasonPhrase(diff.reason)
    return (
      <p className="pending-unreadable">
        {`Runbooks can't read this file${cause === undefined ? "" : ` (${cause})`}, so it can't show how it differs.`}
      </p>
    )
  }
  if (diff._tag !== "Lines" || diff.lines.length === 0) return <NextFileBody diff={diff} />
  const sides = sidesOf(diff.lines)
  const more = diff.more === undefined ? null : <MoreLinesNote more={diff.more} />
  if (file.change === "deleted")
    return (
      <>
        {yours ? (
          <SideCard
            side="yours"
            lines={sides.yours.map((line) => ({ ...line, differs: false }))}
            legend=""
          />
        ) : null}
        <p className="pending-missing">
          {`The template's: no file. It no longer makes ${markedOneLine(file.path)}, so using the template's removes it.`}
        </p>
        {more}
      </>
    )
  return (
    <>
      {file.edited === "deleted" ? (
        <p className="pending-missing">Yours: no file. You deleted it.</p>
      ) : yours ? (
        <SideCard
          side="yours"
          lines={sides.yours}
          legend="Amber: lines that differ from the template's"
        />
      ) : null}
      <SideCard
        side="template"
        lines={sides.template}
        legend={
          sides.template.some((line) => line.ruleAbove || line.ruleBelow)
            ? "Green: lines that differ from yours. Red rule: where your lines go."
            : "Green: lines that differ from yours."
        }
      />
      {more}
    </>
  )
}

function SideCard({
  side,
  lines,
  legend,
}: {
  readonly side: "yours" | "template"
  readonly lines: ReadonlyArray<SideLine>
  readonly legend: string
}) {
  return (
    <article className="files-card pending-side" data-side={side}>
      <header>
        <Tag tone={side}>{side === "yours" ? "Yours, on disk" : "The template's"}</Tag>
        <span className="pending-legend">{legend}</span>
        <span className="files-card-lines">{plural(lines.length, "line", "lines")}</span>
      </header>
      <ol className="pending-lines" data-side={side}>
        {lines.map((line, at) => (
          <li
            key={at}
            data-differs={line.differs ? "" : undefined}
            data-rule-above={line.ruleAbove ? "" : undefined}
            data-rule-below={line.ruleBelow ? "" : undefined}
          >
            <span className="pending-number" aria-hidden>
              {at + 1}
            </span>
            <span className="pending-text">
              <ScriptText text={line.text} />
            </span>
          </li>
        ))}
      </ol>
    </article>
  )
}
