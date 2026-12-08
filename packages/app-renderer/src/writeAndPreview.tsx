/**
 * A markdown field's Write and Preview (`FieldView.markdown`), as today's
 * description box draws them (MarkdownEditor.tsx): two tabs over one box.
 * Write is the field's own control, as the form draws it. Preview is the
 * text the run will send, as the engine reads it (`previewMarkdown.ts`) and
 * the walk draws a text that is no runbook's (`CodeMarkdown`): HTML shows
 * as text, an image as its alt text and address with nothing loaded, and a
 * link as the walk allows one, and a task's box can't be ticked. It is as
 * tall as the control it takes the place of and scrolls inside, as today's
 * does, so the form below doesn't jump.
 *
 * The tabs are a tablist: the arrow keys move between them, Home and End go
 * to the first and the last, and only the chosen one is in the tab order.
 *
 * Each click on Preview asks the engine once, and so does each change of
 * the text while Preview shows, so it never shows an older text. A text with
 * nothing in it says there is nothing to preview and asks nothing.
 */
import { Effect, Function } from "effect"
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react"
import { CodeMarkdown } from "./markdown.tsx"
import type { Previewed } from "./previewMarkdown.ts"

/** What Preview shows of one answer. */
function Answer({ previewed }: { readonly previewed: Previewed }) {
  switch (previewed._tag) {
    case "Previewed":
      return <CodeMarkdown tree={previewed.tree} />
    case "Refused":
      return <p className="form-preview-note">{previewed.said}</p>
    case "Failed":
      return (
        <p role="alert" className="form-error">
          {previewed.said}
        </p>
      )
    default:
      return Function.absurd<ReactNode>(previewed)
  }
}

/** The Preview panel: the preview of `text`, once the engine has answered for it. */
function Preview({
  id,
  tab,
  text,
  preview,
  height,
}: {
  readonly id: string
  /** The id of the Preview tab, which names the panel. */
  readonly tab: string
  readonly text: string
  readonly preview: (text: string) => Effect.Effect<Previewed>
  /** The height of the box Preview took the place of, when it had one. */
  readonly height: number | undefined
}) {
  // The answer comes with the text it is for, so one for an older text is never shown.
  const [answer, setAnswer] = useState<
    { readonly text: string; readonly previewed: Previewed } | undefined
  >(undefined)
  const empty = text.trim() === ""
  useEffect(() => {
    if (empty) return
    const fiber = Effect.runFork(
      Effect.flatMap(preview(text), (previewed) =>
        Effect.sync(() => setAnswer({ text, previewed })),
      ),
    )
    return () => {
      fiber.interruptUnsafe()
    }
  }, [empty, text, preview])
  const shown = answer?.text === text ? answer.previewed : undefined
  return (
    <div
      role="tabpanel"
      id={id}
      aria-labelledby={tab}
      aria-busy={!empty && shown === undefined}
      className="form-markdown-preview markdown-body"
      style={height === undefined ? undefined : { height }}
    >
      {empty ? (
        <p className="form-preview-empty">Nothing to preview</p>
      ) : shown === undefined ? null : (
        <Answer previewed={shown} />
      )}
    </div>
  )
}

export function WriteAndPreview({
  text,
  preview,
  children,
}: {
  /** What the run will send of the field, which Preview shows. */
  readonly text: string
  readonly preview: (text: string) => Effect.Effect<Previewed>
  /** Write: the field's control. */
  readonly children: ReactNode
}) {
  const id = useId()
  const [previewing, setPreviewing] = useState(false)
  // The write panel's height as Preview was chosen: the preview is as tall.
  const [height, setHeight] = useState<number | undefined>(undefined)
  const write = useRef<HTMLDivElement>(null)
  const writeButton = useRef<HTMLButtonElement>(null)
  const previewButton = useRef<HTMLButtonElement>(null)
  const writeTab = `${id}-write-tab`
  const previewTab = `${id}-preview-tab`
  const showPreview = () => {
    if (previewing) return
    const boxHeight = write.current?.offsetHeight ?? 0
    setHeight(boxHeight > 0 ? boxHeight : undefined)
    setPreviewing(true)
  }
  // With two tabs, either arrow goes to the other one, and from the last back to the first.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next =
      event.key === "Home"
        ? false
        : event.key === "End"
          ? true
          : event.key === "ArrowLeft" || event.key === "ArrowRight"
            ? !previewing
            : undefined
    if (next === undefined) return
    event.preventDefault()
    if (next) showPreview()
    else setPreviewing(false)
    ;(next ? previewButton : writeButton).current?.focus()
  }
  return (
    <div className="form-markdown">
      <div
        role="tablist"
        aria-label="Write or preview"
        className="form-markdown-tabs"
        onKeyDown={onKeyDown}
      >
        <button
          ref={writeButton}
          type="button"
          role="tab"
          id={writeTab}
          aria-selected={!previewing}
          aria-controls={previewing ? undefined : `${id}-write`}
          tabIndex={previewing ? -1 : 0}
          onClick={() => setPreviewing(false)}
        >
          Write
        </button>
        <button
          ref={previewButton}
          type="button"
          role="tab"
          id={previewTab}
          aria-selected={previewing}
          aria-controls={previewing ? `${id}-preview` : undefined}
          tabIndex={previewing ? 0 : -1}
          onClick={showPreview}
        >
          Preview
        </button>
      </div>
      {previewing ? (
        <Preview
          id={`${id}-preview`}
          tab={previewTab}
          text={text}
          preview={preview}
          height={height}
        />
      ) : (
        <div
          ref={write}
          role="tabpanel"
          id={`${id}-write`}
          aria-labelledby={writeTab}
          className="form-markdown-write"
        >
          {children}
        </div>
      )}
    </div>
  )
}
