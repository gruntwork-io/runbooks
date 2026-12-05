/**
 * TemplateInline's view: the file the block shows, under a bar that names
 * it, as today's app draws it (web/src/components/artifacts/code/
 * CodeFile.tsx): its lines numbered, in mono, with no highlighting. The
 * engine renders it (the block's view data, `RenderedFile`), so the view
 * draws what the engine last sent:
 *
 * - before trust, nothing is rendered: the box says so. Instruction mode
 *   asks for no trust, so there it says the file renders only in a
 *   session trusted before, and draws the template as written, each
 *   invisible character marked as the engine marks a rendered file's;
 * - waiting, it says what for, each block a link to it (`blockers`);
 * - rendering, and failed, with the template's error, the boxes today's
 *   app shows;
 * - rendered, the file, and under it how much a cut left out. Its bar
 *   has today's two copy buttons (CodeFileHeader.tsx): Copy local path,
 *   beside the name, and Copy raw file, at the right, for a file shown
 *   whole. Each copies what the block shows, a sensitive value
 *   `<redacted>`;
 * - took too long, too large to render or to show, or a fault in the
 *   render, a box that says so.
 *
 * A display block's view is its whole body. A task's (`generateFile`)
 * draws above its Generate button and the files it wrote. Everything it
 * shows of the file is in `viewData`: of its props, it reads only the
 * template, to draw as written in instruction mode.
 */
import { CheckIcon, CopyIcon } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { markedInvisible } from "@runbooks/core/document/invisible"
import { LIMITS, type ViewDataDecoded } from "@runbooks/core/protocol"
import { type DisplayProps, MAX_PREVIEW_CHARS, type RenderedFile } from "./block.ts"

type Shown = ViewDataDecoded<RenderedFile>
type Blockers = Extract<Shown, { readonly _tag: "Waiting" }>["by"]

/** The width of a line number's column, in digits of the last one, as today's Prism gives it. */
const NUMBER_WIDTH = [
  "min-w-[1.25em]",
  "min-w-[2.25em]",
  "min-w-[3.25em]",
  "min-w-[4.25em]",
  "min-w-[5.25em]",
  "min-w-[6.25em]",
  "min-w-[7.25em]",
] as const

/** Today's LoadingDisplay: a muted box that says what is under way. */
function Note({ children }: { readonly children: ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-muted p-6">
      <div className="text-center text-muted-foreground">{children}</div>
    </div>
  )
}

/** Today's ErrorDisplay: a red box with the error, and under it what to know. */
function Failure({ message, details }: { readonly message: string; readonly details?: string }) {
  return (
    <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive-muted p-6">
      <div className="mb-2 font-semibold text-destructive">Error: {message}</div>
      {details === undefined ? null : (
        <div className="mb-3 text-sm whitespace-pre-wrap text-destructive">{details}</div>
      )}
    </div>
  )
}

/** What a copy button's click came to: copied, or not, and why. */
type Copied = { readonly _tag: "Copied" } | { readonly _tag: "NotCopied"; readonly why: string }

/**
 * How long a copy button says what its click came to: today's two seconds
 * (useCopyToClipboard(2000)) that it copied, and long enough to read why
 * it did not.
 */
const SAID_FOR_MS: Record<Copied["_tag"], number> = { Copied: 2000, NotCopied: 6000 }

/**
 * One of the bar's copy buttons, as today's: a click copies `text`, and for
 * two seconds its icon is a check mark and its tip says "Copied!". Where
 * today's says nothing when the clipboard takes nothing, its tip says why.
 */
function CopyButton({
  label,
  text,
  iconSize,
}: {
  readonly label: string
  readonly text: string
  readonly iconSize: string
}) {
  const [said, setSaid] = useState<Copied | undefined>(undefined)
  useEffect(() => {
    if (said === undefined) return
    const timer = setTimeout(() => setSaid(undefined), SAID_FOR_MS[said._tag])
    return () => clearTimeout(timer)
  }, [said])
  const copy = () => {
    window.navigator.clipboard.writeText(text).then(
      () => setSaid({ _tag: "Copied" }),
      (error: unknown) =>
        setSaid({
          _tag: "NotCopied",
          why: `Not copied: ${error instanceof Error ? error.message : String(error)}`,
        }),
    )
  }
  const tip = said === undefined ? label : said._tag === "Copied" ? "Copied!" : said.why
  return (
    <>
      <button
        type="button"
        aria-label={label}
        title={tip}
        onClick={copy}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:cursor-pointer hover:bg-accent hover:text-accent-foreground"
      >
        {said?._tag === "Copied" ? (
          <CheckIcon aria-hidden className="h-2 w-2" />
        ) : (
          <CopyIcon aria-hidden className={iconSize} />
        )}
      </button>
      {/* What the click came to, for a screen reader, as the tip shows it. */}
      <span role="status" aria-label={label} className="sr-only">
        {said === undefined ? "" : tip}
      </span>
    </>
  )
}

/**
 * The file's bar, as today's CodeFileHeader draws it: its name and Copy
 * local path, and at the right Copy raw file, which copies `text`. A file
 * cut to show has no Copy raw file: it would copy part of the file.
 */
function FileBar({ file, text }: { readonly file: string; readonly text: string | undefined }) {
  return (
    <div className="-mb-2 flex h-8 items-center justify-between border border-border bg-muted px-2 font-sans text-xs text-muted-foreground">
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 truncate">{file}</div>
        <CopyButton label="Copy local path" text={file} iconSize="h-4 w-4" />
      </div>
      {text === undefined ? null : (
        <CopyButton label="Copy raw file" text={text} iconSize="h-3 w-3" />
      )}
    </div>
  )
}

/**
 * The file's text, each line numbered, as today's Prism draws it with no
 * language: the empty line after a file's last line break among them.
 */
function FileText({ text }: { readonly text: string }) {
  const lines = text.split("\n")
  const width = NUMBER_WIDTH[Math.min(String(lines.length).length, NUMBER_WIDTH.length) - 1]
  return (
    <pre
      aria-label="File text"
      className="m-0 overflow-x-auto rounded-[2px] border border-border bg-background px-0 py-[14px] font-mono text-[12px] leading-normal text-foreground"
    >
      {/* Not the class `block`, which is the frame's: each line is a row of its own. */}
      <code className="flex min-w-max flex-col bg-transparent p-0 px-[1em] whitespace-pre">
        {lines.map((line, index) => (
          <span key={index} className="flex">
            <span
              aria-hidden="true"
              className={`mr-2 shrink-0 border-r border-border pr-3 text-right text-[11px] text-muted-foreground select-none ${width}`}
            >
              {index + 1}
            </span>
            <span>{line}</span>
          </span>
        ))}
      </code>
    </pre>
  )
}

/** What the file waits for: the frame's list, or each block's id where the view has none. */
function Waiting({
  by,
  blockers,
}: {
  readonly by: Blockers
  readonly blockers: ((by: Blockers) => ReactNode) | undefined
}) {
  return (
    <>
      {blockers === undefined ? (
        <p className="mb-3 text-sm text-warning-foreground">
          Waiting for:{" "}
          {by.map((blocker) => ("block" in blocker ? blocker.block : "trust")).join(", ")}
        </p>
      ) : (
        blockers(by)
      )}
      <Note>Waiting for template to render...</Note>
    </>
  )
}

/** The file as the engine last read it, in the state it is in. */
function ShownFile({
  viewData,
  blockers,
}: {
  readonly viewData: Shown
  readonly blockers: ((by: Blockers) => ReactNode) | undefined
}) {
  switch (viewData._tag) {
    case "Waiting":
      return <Waiting by={viewData.by} blockers={blockers} />
    case "Reading":
      return <Note>Rendering template...</Note>
    case "Read":
      return <Rendered preview={viewData.data} />
    case "TookTooLong":
      return (
        <Failure
          message="The template took too long to render."
          details={`Runbooks stops a render that takes over ${LIMITS.viewDataTimeLimitMillis / 1000} seconds. Check the template for a loop that doesn't end.`}
        />
      )
    case "TooLarge":
      return (
        <Failure
          message="The rendered file is too large to show."
          details={`Runbooks shows a block's data of up to ${LIMITS.maxViewDataChars.toLocaleString("en-US")} characters as JSON, which writes a quote, a backslash, a line break or a tab as two.`}
        />
      )
    case "SessionFull":
      return (
        <Failure
          message="The rendered file isn't shown: the runbook's other blocks hold all the data Runbooks keeps for them."
          details={`Runbooks keeps up to ${LIMITS.maxSessionViewDataChars.toLocaleString("en-US")} characters of the blocks' data, as JSON, in one session.`}
        />
      )
    case "Unencodable":
      return (
        <Failure message="The rendered file could not be shown: its data could not be encoded." />
      )
    case "ReadFailed":
      return <Failure message="The template could not be rendered: its render failed." />
    default: {
      const unhandled: never = viewData
      throw new Error(`TemplateInline's view has no drawing for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The file the engine rendered, or why it couldn't. */
function Rendered({ preview }: { readonly preview: RenderedFile }) {
  switch (preview._tag) {
    case "Rendered":
      return (
        <div data-file={preview.file}>
          <FileBar
            file={preview.file}
            text={preview.cut === undefined ? (preview.raw ?? preview.text) : undefined}
          />
          <FileText text={preview.text} />
          {preview.cut === undefined ? null : (
            <p className="mt-2 mb-0 text-xs text-muted-foreground">
              {`The file is too long to show whole: ${preview.cut.toLocaleString("en-US")} characters at its end are left out.`}
            </p>
          )}
        </div>
      )
    case "Failed":
      return <Failure message="The template could not be rendered." details={preview.message} />
    case "TookTooLong":
      return (
        <Failure
          message="The template took too long to render."
          details={`Runbooks stops a template that takes over ${LIMITS.previewTimeLimitMillis / 1000} seconds. Check it for a loop that doesn't end.`}
        />
      )
    case "TooLarge":
      return (
        <Failure
          message="The template is too large to render."
          details={`Runbooks renders a template of up to ${MAX_PREVIEW_CHARS.toLocaleString("en-US")} characters.`}
        />
      )
    default: {
      const unhandled: never = preview
      throw new Error(`TemplateInline's view has no drawing for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * Before trust: what to do to see the file, or in instruction mode, which
 * asks for no trust, its template, each invisible character marked
 * (`markedInvisible`), as `shownPreview` marks a rendered file's: the
 * runbook is not trusted, and U+202E would reorder what a line reads.
 */
function Untrusted({
  template,
  instructionMode,
}: {
  readonly template: string | undefined
  readonly instructionMode: boolean
}) {
  if (!instructionMode) return <Note>Trust this runbook to see this file rendered.</Note>
  return (
    <>
      <Note>
        Instruction mode renders this file only in a session you trusted before. Its template, as
        written:
      </Note>
      {template === undefined ? null : <FileText text={markedInvisible(template)} />}
    </>
  )
}

export function TemplateInlineView({
  props,
  viewData,
  blockers,
  instructionMode = false,
}: {
  /** The block's props, of which the view reads only the template (`ViewProps.props`). */
  readonly props?: Partial<Pick<DisplayProps, "template">>
  /** The file as the engine last rendered it: `blocks/viewMap.ts`'s `ViewProps.viewData`. Absent before trust. */
  readonly viewData?: Shown
  /** The frame's "Waiting for:" list: `ViewProps.blockers`. */
  readonly blockers?: (by: Blockers) => ReactNode
  /** Whether the window is in instruction mode: `ViewProps.instructionMode`. */
  readonly instructionMode?: boolean
}) {
  return (
    <div className="template-inline">
      {viewData === undefined ? (
        <Untrusted template={props?.template} instructionMode={instructionMode} />
      ) : (
        <ShownFile viewData={viewData} blockers={blockers} />
      )}
    </div>
  )
}
