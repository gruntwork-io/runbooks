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
import { ScriptCode, ScriptText } from "./scriptText.tsx"

type RunbookPath = ScriptFile["path"]
type NextRunScript = NextRun["scripts"][number]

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

export function SourceView({
  block,
  path,
  factsAbove = false,
}: {
  readonly block: BlockView["block"]
  readonly path: RunbookPath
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

export function SourceCode({
  path,
  open,
  shown,
  onToggle,
  factsAbove = false,
}: {
  readonly path: RunbookPath
  readonly open: boolean
  readonly shown: ScriptFilesShown | undefined
  readonly onToggle: () => void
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
          <ScriptCode
            text={script.text}
            language={script.language}
            className="source-view-code"
            label="Source code"
          />
        </>
      )
    }
    default: {
      const unhandled: never = shown
      throw new Error(`The source view has nothing to show for ${JSON.stringify(unhandled)}.`)
    }
  }
}

export function linesIn(text: string): number {
  if (text === "") return 0
  const breaks = text.split("\n").length - 1
  return text.endsWith("\n") ? breaks : breaks + 1
}
