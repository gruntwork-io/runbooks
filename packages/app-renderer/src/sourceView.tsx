/**
 * A block's source view, "View Source Code", as the old app's Command
 * showed it for a script file (`web/src/components/mdx/_shared/components/
 * ScriptBlock.tsx`, `ViewSourceCode.tsx`): a full-width bar at the block's
 * foot with a toggle and the file's path, closed at first, and once open
 * the script's language, its lines and its text. The frame draws one for
 * each script file a block names (`DocumentBlock.scriptFiles`); an inline
 * script has none, as in the old app.
 *
 * The text is what the session holds, the text a run runs, as the author
 * wrote it: a `{{ }}` in it is text. A closed view reads nothing, so the
 * language and the lines show once it is open (`scriptFiles.ts`), but for
 * a file the block's next run runs (`nextRun.tsx`): today's metadata line
 * above the buttons says them from the next run (`ScriptFacts`), and the
 * open view doesn't again. Its text marks each invisible character, a next
 * run's file or not (`scriptText.tsx`), and so does its path, in the bar,
 * its label and the next run's facts, as one line.
 */
import { ChevronDown, ChevronRight, FileText } from "lucide-react"
import { useContext, useEffect, useState } from "react"
import {
  type BlockView,
  markedOneLine,
  type NextRun,
  type ScriptFile,
} from "@runbooks/core/protocol"
import { FollowingContext, useScriptFiles } from "./following.ts"
import type { ScriptFilesShown } from "./scriptFiles.ts"
import { ScriptText } from "./scriptText.tsx"

type RunbookPath = ScriptFile["path"]
type NextRunScript = NextRun["scripts"][number]

/**
 * What a next run says of a file it runs (`NextRunScript`), as today's
 * metadata line over its buttons says it: its language, its lines and its
 * path, before the window reads the file.
 */
export function ScriptFacts({
  path,
  language,
  lines,
}: {
  readonly path: RunbookPath
  readonly language: NextRunScript["language"]
  readonly lines: NextRunScript["lines"]
}) {
  return (
    <dl className="source-view-facts">
      <dt>Language:</dt>
      <dd>
        <code>{language}</code>
      </dd>
      <dt>Lines:</dt>
      <dd>{lines}</dd>
      <dt>Path:</dt>
      <dd>
        <code>
          <ScriptText text={path} oneLine />
        </code>
      </dd>
    </dl>
  )
}

/** The source view of the script file at `path` that `block` names. */
export function SourceView({
  block,
  path,
  factsAbove = false,
}: {
  readonly block: BlockView["block"]
  readonly path: RunbookPath
  /** Whether the next run says its language and lines above the buttons (`ScriptFacts`), so the open view doesn't. */
  readonly factsAbove?: boolean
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
      factsAbove={factsAbove}
    />
  )
}

/** The view itself, as `SourceView` draws it: closed, or open with what the window read. */
export function SourceCode({
  path,
  open,
  shown,
  onToggle,
  factsAbove = false,
}: {
  readonly path: RunbookPath
  readonly open: boolean
  /** What the window read of the block's script files; nothing until it reads them. */
  readonly shown: ScriptFilesShown | undefined
  readonly onToggle: () => void
  /** Whether its language and lines are said above the buttons already (`ScriptFacts`). */
  readonly factsAbove?: boolean
}) {
  return (
    <section className="source-view" aria-label={`Source of ${markedOneLine(path)}`}>
      <div className="source-view-head">
        <button type="button" aria-expanded={open} onClick={onToggle}>
          {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
          <FileText aria-hidden="true" />
          View Source Code
        </button>
        <span className="source-view-path">
          Path:{" "}
          <code>
            <ScriptText text={path} oneLine />
          </code>
        </span>
      </div>
      {open ? <Source path={path} shown={shown} factsShown={factsAbove} /> : null}
    </section>
  )
}

function Source({
  path,
  shown,
  factsShown,
}: {
  readonly path: RunbookPath
  readonly shown: ScriptFilesShown | undefined
  /** Whether the next run says the language and the lines already, above the buttons. */
  readonly factsShown: boolean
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
              <ScriptText text={script.text} />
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
