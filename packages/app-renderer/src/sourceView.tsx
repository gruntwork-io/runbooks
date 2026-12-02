/**
 * A block's source view, "View Source Code", as the old app's Command
 * showed it for a script file (`web/src/components/mdx/_shared/components/
 * ScriptBlock.tsx`, `ViewSourceCode.tsx`): the file's path and a toggle,
 * closed at first, and once open the script's language, its lines and its
 * text. The frame draws one for each script file a block names
 * (`DocumentBlock.scriptFiles`); an inline script has none, as in the old app.
 *
 * The text is what the session holds, the text a run runs, as the author
 * wrote it: a `{{ }}` in it is text. A closed view reads nothing, so the
 * language and the lines show once it is open (`scriptFiles.ts`), but for
 * a file the block's next run runs (`nextRun.tsx`): its head says them
 * from the next run before the view is opened, as today's metadata line
 * does, and its text marks each invisible character the next run lists
 * (`scriptText.tsx`).
 */
import { useContext, useEffect, useState } from "react"
import type { BlockView, NextRun, ScriptFile } from "@runbooks/core/protocol"
import { FollowingContext, useScriptFiles } from "./following.ts"
import type { ScriptFilesShown } from "./scriptFiles.ts"
import { ScriptText } from "./scriptText.tsx"

type RunbookPath = ScriptFile["path"]
type NextRunScript = NextRun["scripts"][number]

/** What a next run says of a file it runs (`NextRunScript`), which a view shows before it reads the file. */
export interface Facts {
  readonly language: NextRunScript["language"]
  readonly lines: NextRunScript["lines"]
}

/** The invisible characters a next run lists in a file it runs, which the view marks. */
type Invisible = NextRunScript["invisible"]

/** The source view of the script file at `path` that `block` names. */
export function SourceView({
  block,
  path,
  facts,
  invisible = [],
}: {
  readonly block: BlockView["block"]
  readonly path: RunbookPath
  /** For a file the block's next run runs: its language and lines, which the head shows. */
  readonly facts?: Facts
  readonly invisible?: Invisible
}) {
  const [open, setOpen] = useState(false)
  const { scriptFiles } = useContext(FollowingContext)
  useEffect(() => (open ? scriptFiles.open(block) : undefined), [open, block, scriptFiles])
  const shown = useScriptFiles(block)
  return (
    <SourceCode
      path={path}
      open={open}
      shown={shown}
      onToggle={() => setOpen(!open)}
      {...(facts === undefined ? {} : { facts })}
      invisible={invisible}
    />
  )
}

/** The view itself, as `SourceView` draws it: closed, or open with what the window read. */
export function SourceCode({
  path,
  open,
  shown,
  onToggle,
  facts,
  invisible = [],
}: {
  readonly path: RunbookPath
  readonly open: boolean
  /** What the window read of the block's script files; nothing until it reads them. */
  readonly shown: ScriptFilesShown | undefined
  readonly onToggle: () => void
  readonly facts?: Facts
  readonly invisible?: Invisible
}) {
  return (
    <section className="source-view" aria-label={`Source of ${path}`}>
      <div className="source-view-head">
        <button type="button" aria-expanded={open} onClick={onToggle}>
          View Source Code
        </button>
        <span className="source-view-path">
          Path: <code>{path}</code>
        </span>
        {facts === undefined ? null : (
          <dl className="source-view-facts">
            <dt>Language:</dt>
            <dd>
              <code>{facts.language}</code>
            </dd>
            <dt>Lines:</dt>
            <dd>{facts.lines}</dd>
          </dl>
        )}
      </div>
      {open ? (
        <Source path={path} shown={shown} factsShown={facts !== undefined} invisible={invisible} />
      ) : null}
    </section>
  )
}

function Source({
  path,
  shown,
  factsShown,
  invisible,
}: {
  readonly path: RunbookPath
  readonly shown: ScriptFilesShown | undefined
  /** Whether the head says the language and the lines already, from the next run. */
  readonly factsShown: boolean
  readonly invisible: Invisible
}) {
  if (shown === undefined) return <p className="source-view-note">Reading the script.</p>
  switch (shown._tag) {
    case "Reading":
      return <p className="source-view-note">Reading the script.</p>
    case "Failed":
      return <p className="source-view-note">{shown.line}</p>
    case "Read": {
      const script = shown.files.find((file) => file.path === path)
      if (script === undefined)
        return <p className="source-view-note">The block no longer names this file.</p>
      return (
        <>
          {factsShown ? null : (
            <dl className="source-view-facts">
              <dt>Language</dt>
              <dd>
                <code>{script.language}</code>
              </dd>
              <dt>Lines</dt>
              <dd>{linesIn(script.text)}</dd>
            </dl>
          )}
          <pre className="source-view-code" aria-label="Source code">
            <code className={`language-${script.language}`}>
              <ScriptText text={script.text} invisible={invisible} />
            </code>
          </pre>
        </>
      )
    }
    default: {
      const unhandled: never = shown
      throw new Error(`The source view has nothing to show for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The lines in `text`: a line break ends a line, and text after the last one is a line too. */
export function linesIn(text: string): number {
  if (text === "") return 0
  const breaks = text.split("\n").length - 1
  return text.endsWith("\n") ? breaks : breaks + 1
}
