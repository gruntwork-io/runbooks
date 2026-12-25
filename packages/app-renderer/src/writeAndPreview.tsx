import { Effect, Function } from "effect"
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react"
import { CodeMarkdown } from "./markdown.tsx"
import type { Previewed } from "./previewMarkdown.ts"

function Answer({ previewed }: { readonly previewed: Previewed }) {
  switch (previewed._tag) {
    case "Previewed":
      return <CodeMarkdown tree={previewed.tree} />
    case "Refused":
      return <p className="form-preview-note">{previewed.said}</p>
    case "Failed":
      return (
        <p role="alert" className="form-error" data-testid="form-error">
          {previewed.said}
        </p>
      )
    default:
      return Function.absurd<ReactNode>(previewed)
  }
}

function Preview({
  id,
  tab,
  text,
  preview,
  height,
}: {
  readonly id: string
  readonly tab: string
  readonly text: string
  readonly preview: (text: string) => Effect.Effect<Previewed>
  readonly height: number | undefined
}) {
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
  readonly text: string
  readonly preview: (text: string) => Effect.Effect<Previewed>
  readonly children: ReactNode
}) {
  const id = useId()
  const [previewing, setPreviewing] = useState(false)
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
