import { CheckIcon, CopyIcon } from "lucide-react"
import type { ReactNode } from "react"
import { markedInvisible } from "@runbooks/core/document/invisible"
import { LIMITS, markedOneLine, type ViewDataDecoded } from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { CopyPath } from "@runbooks/ui/copy-path"
import { fileShape, MAX_PREVIEW_CHARS, previewShape, type RenderedFile } from "./shape.ts"

type Shown = ViewDataDecoded<RenderedFile>
type Blockers = Extract<Shown, { readonly _tag: "Waiting" }>["by"]

const NUMBER_WIDTH = [
  "min-w-[1.25em]",
  "min-w-[2.25em]",
  "min-w-[3.25em]",
  "min-w-[4.25em]",
  "min-w-[5.25em]",
  "min-w-[6.25em]",
  "min-w-[7.25em]",
] as const

function Note({ children }: { readonly children: ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-muted p-6">
      <div className="text-center text-muted-foreground">{children}</div>
    </div>
  )
}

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

const NOT_COPIED_FOR_MS = 6000

function CopyButton({
  label,
  text,
  iconSize,
}: {
  readonly label: string
  readonly text: string
  readonly iconSize: string
}) {
  const { result, copy } = useCopyToClipboard({ notCopiedForMs: NOT_COPIED_FOR_MS })
  const tip =
    result === undefined
      ? label
      : result._tag === "Copied"
        ? "Copied!"
        : `Not copied: ${result.reason}`
  return (
    <>
      <button
        type="button"
        aria-label={label}
        title={tip}
        onClick={() => void copy(text)}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:cursor-pointer hover:bg-accent hover:text-accent-foreground"
      >
        {result?._tag === "Copied" ? (
          <CheckIcon aria-hidden className="h-2 w-2" />
        ) : (
          <CopyIcon aria-hidden className={iconSize} />
        )}
      </button>
      <span role="status" aria-label={label} className="sr-only">
        {result === undefined ? "" : tip}
      </span>
    </>
  )
}

function FileBar({ file, text }: { readonly file: string; readonly text: string | undefined }) {
  return (
    <div className="-mb-2 flex h-8 items-center justify-between border border-border bg-panel px-2 font-sans text-xs text-panel-muted-foreground">
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 truncate">{file}</div>
        <CopyPath
          path={file}
          shown={markedOneLine(file)}
          label="Copy local path"
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:cursor-pointer hover:bg-accent hover:text-accent-foreground"
          iconClassName="h-4 w-4"
        />
      </div>
      {text === undefined ? null : (
        <CopyButton label="Copy raw file" text={text} iconSize="h-3 w-3" />
      )}
    </div>
  )
}

function FileText({ text }: { readonly text: string }) {
  const lines = text.split("\n")
  const width = NUMBER_WIDTH[Math.min(String(lines.length).length, NUMBER_WIDTH.length) - 1]
  return (
    <pre
      aria-label="File text"
      className="m-0 overflow-x-auto rounded-[2px] border border-border bg-background px-0 py-[14px] font-mono text-[12px] leading-normal text-foreground"
    >
      {/* Not the class `block`: app.css styles `.block` as a block's frame. */}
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
  readonly props?: Partial<typeof previewShape.props.Type>
  readonly viewData?: Shown
  readonly blockers?: (by: Blockers) => ReactNode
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

TemplateInlineView.shapes = [previewShape, fileShape] as const
