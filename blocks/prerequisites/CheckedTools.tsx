import { ChevronDown, ChevronRight } from "lucide-react"
import { useContext, useId } from "react"
import { markedOneLineWithin, MAX_SHELL_WORD } from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { cn } from "@runbooks/ui/cn"
import { PathCopyingContext } from "@runbooks/ui/copy-path"
import type { Entry, FaultyTool, Folder, GroupName, ToolGroup } from "./groups.ts"
import { rowOf } from "./line.tsx"
import {
  AnyOf,
  CODE,
  Hint,
  LINK,
  type Markdown,
  type Row,
  ROW,
  rowId,
  SignIcon,
  ToolHead,
} from "./toolParts.tsx"

const HEADINGS: Record<GroupName, string> = {
  fix: "Fix these",
  without: "You can do without",
  fine: "Nothing to do",
}

const NAME = cn(CODE, "text-sm font-semibold text-foreground")

function PathText({ path, className }: { readonly path: string; readonly className?: string }) {
  return (
    <code className={cn(CODE, "text-muted-foreground", className)}>
      {markedOneLineWithin(path, MAX_SHELL_WORD)}
    </code>
  )
}

function CopyFolder({ folder }: { readonly folder: Folder }) {
  const shellForm = useContext(PathCopyingContext)
  const { result, copy, notCopied } = useCopyToClipboard({ notCopiedForMs: 6000 })
  const press = () => {
    const form = shellForm(folder.path)
    if (form._tag === "Word") void copy(form.word)
    else notCopied(form.reason)
  }
  return (
    <div className="mt-1">
      <button type="button" className={LINK} onClick={press}>
        {result?._tag === "Copied" ? "Copied" : folder.label}
      </button>
      <span role="status" className={result?._tag === "NotCopied" ? "text-destructive" : "sr-only"}>
        {result === undefined
          ? null
          : result._tag === "Copied"
            ? "Copied"
            : ` Not copied: ${result.reason}`}
      </span>
    </div>
  )
}

function FaultyItem({
  faulty,
  group,
  markdown,
  rows,
  row,
}: {
  readonly faulty: FaultyTool
  readonly group: GroupName
  readonly markdown: Markdown
  readonly rows: string
  readonly row?: Row | undefined
}) {
  const { tool, place, status, words, path, error, printed, more, advice } = faulty
  return (
    <li
      id={rowId(rows, place)}
      data-testid={`tool-${tool.name}`}
      data-status={status}
      {...row}
      className={ROW}
    >
      <SignIcon sign={group === "fix" ? "fix" : "without"} />
      <div className="min-w-0 flex-1">
        <ToolHead tool={tool} place={place} markdown={markdown} />
        <div
          className={cn(
            "text-foreground [overflow-wrap:anywhere]",
            group === "fix" && "font-semibold",
          )}
        >
          {words}
        </div>
        {path === undefined ? null : (
          <div>
            <PathText path={path} />
          </div>
        )}
        {error === undefined ? null : (
          <div className="text-foreground [overflow-wrap:anywhere]">{error}</div>
        )}
        {printed === undefined ? null : (
          <pre
            data-testid={`tool-error-${tool.name}`}
            className="my-1.5 rounded border border-border bg-card px-2 py-1.5 font-mono text-xs whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"
          >
            {printed}
          </pre>
        )}
        {more === undefined ? null : (
          <div className="text-xs text-muted-foreground">The log has more.</div>
        )}
        {advice?.paragraphs.map((paragraph) => (
          <p key={paragraph} className="m-0 mt-1 text-foreground">
            {paragraph}
          </p>
        ))}
        {advice?.folder === undefined ? null : <CopyFolder folder={advice.folder} />}
        <Hint
          tool={tool}
          place={place}
          markdown={markdown}
          label={status === "missing" ? "How to install: " : "The runbook's install hint: "}
        />
      </div>
    </li>
  )
}

function EntryItem({
  entry,
  group,
  markdown,
  rows,
}: {
  readonly entry: Entry
  readonly group: GroupName
  readonly markdown: Markdown
  readonly rows: string
}) {
  switch (entry._tag) {
    case "Passed":
      return (
        <li
          id={rowId(rows, entry.place)}
          data-testid={`tool-${entry.tool.name}`}
          data-status="found"
          className="m-0 flex items-start gap-2"
        >
          <SignIcon sign="passed" />
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
            <code className={cn(NAME, "min-w-[4.5rem]")}>{entry.tool.name}</code>
            <span className="min-w-[6.5rem]">
              {entry.ran ? <span className="sr-only">OK: </span> : null}
              {entry.words}
            </span>
            <PathText path={entry.path} className="min-w-0 flex-[1_1_14rem]" />
          </div>
        </li>
      )
    case "NotNeeded":
      return (
        <li
          id={rowId(rows, entry.place)}
          data-testid={`tool-${entry.tool.name}`}
          data-status="notNeeded"
          className="m-0 flex items-start gap-2"
        >
          <SignIcon sign="notNeeded" />
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 text-muted-foreground">
            <code className={cn(NAME, "min-w-[4.5rem] text-muted-foreground")}>
              {entry.tool.name}
            </code>
            <span>{entry.words}</span>
          </div>
        </li>
      )
    case "Faulty":
      return (
        <FaultyItem
          faulty={entry}
          group={group}
          markdown={markdown}
          rows={rows}
          row={group === "fix" ? rowOf(entry) : undefined}
        />
      )
    case "AnyOf":
      return (
        <AnyOf
          requirement={entry.requirement}
          at={entry.at}
          rows={rows}
          markdown={markdown}
          sign={group === "fix" ? "fix" : "without"}
          status="unmet"
          row={group === "fix" ? rowOf(entry) : undefined}
        >
          {entry.tools.map((faulty) => (
            <FaultyItem
              key={faulty.tool.name}
              faulty={faulty}
              group={group}
              markdown={markdown}
              rows={rows}
            />
          ))}
        </AnyOf>
      )
  }
}

function NothingToDoButton({
  entries,
  opened,
  onToggle,
}: {
  readonly entries: ReadonlyArray<Entry>
  readonly opened: boolean
  readonly onToggle: () => void
}) {
  const Chevron = opened ? ChevronDown : ChevronRight
  const passed = entries.flatMap((entry) => (entry._tag === "Passed" ? [entry.tool.name] : []))
  return (
    <button
      type="button"
      aria-expanded={opened}
      onClick={onToggle}
      className="flex w-full cursor-pointer items-baseline gap-2 text-left"
    >
      <Chevron aria-hidden className="size-4 flex-none self-center" />
      {HEADINGS.fine}
      {opened ? null : (
        <>
          {" "}
          <span className="min-w-0 font-mono text-xs font-normal [overflow-wrap:anywhere]">
            {passed.join(", ")}
          </span>
        </>
      )}
    </button>
  )
}

function Group({
  group: { name, entries },
  markdown,
  rows,
  closes,
  opened,
  onToggle,
}: {
  readonly group: ToolGroup
  readonly markdown: Markdown
  readonly rows: string
  readonly closes: boolean
  readonly opened: boolean
  readonly onToggle: () => void
}) {
  const id = useId()
  const closable = closes && name === "fine"
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-2.5 [&+section]:border-t [&+section]:border-border [&+section]:pt-3">
      <div role="heading" aria-level={2} id={id} className="font-semibold text-foreground">
        {closable ? (
          <NothingToDoButton entries={entries} opened={opened} onToggle={onToggle} />
        ) : (
          HEADINGS[name]
        )}
      </div>
      {closable && !opened ? null : (
        <ul
          aria-labelledby={id}
          className={cn("m-0 grid list-none pl-0", name === "fine" ? "gap-1" : "gap-4")}
        >
          {entries.map((entry) => (
            <EntryItem
              key={entry._tag === "AnyOf" ? entry.at : entry.tool.name}
              entry={entry}
              group={name}
              markdown={markdown}
              rows={rows}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

export function CheckedTools({
  groups,
  markdown,
  rows,
  running,
  earlier,
  opened,
  onToggle,
}: {
  readonly groups: ReadonlyArray<ToolGroup>
  readonly markdown: Markdown
  readonly rows: string
  readonly running: boolean
  readonly earlier: boolean
  readonly opened: boolean
  readonly onToggle: () => void
}) {
  const closes = groups.some(({ name }) => name === "fix")
  return (
    <div
      data-testid="checked-tools"
      data-earlier={earlier || undefined}
      aria-busy={running || undefined}
      className={cn(
        "grid grid-cols-[minmax(0,1fr)] gap-3",
        earlier && "[&_*]:text-muted-foreground! [&_a]:underline",
      )}
    >
      {groups.map((group) => (
        <Group
          key={group.name}
          group={group}
          markdown={markdown}
          rows={rows}
          closes={closes}
          opened={opened}
          onToggle={onToggle}
        />
      ))}
    </div>
  )
}
