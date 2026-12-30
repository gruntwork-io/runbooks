/** A part still rendering ends within the preview time limit, `LIMITS.previewTimeLimitMillis`. */
import { Equal } from "effect"
import { Link2, Pencil, RotateCcw, X } from "lucide-react"
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react"
import {
  type FieldView,
  markedInvisible,
  markedOneLine,
  type ValueLine,
  type ValuePart,
} from "@runbooks/core/protocol"
import { BlockLink } from "./blockLink.tsx"
import { tooLongToEnter } from "./following.ts"
import { ScriptText } from "./scriptText.tsx"
import { heardName, type NameOf, useStepNames } from "./stepName.ts"
import { ValueNote } from "./valueNote.tsx"

type FieldValue = NonNullable<FieldView["default"]>
type Part = Extract<ValuePart, { readonly _tag: "Part" }>

export const holdsLinkedDefault = (field: FieldView, value: FieldValue | undefined): boolean =>
  field.linkedDefault &&
  field.default !== undefined &&
  value !== undefined &&
  Equal.equals(value, field.default)

export const holdsEnteredPart = (field: FieldView): boolean =>
  (field.parts ?? []).some((line) =>
    [...(line.key ?? []), ...line.value].some(
      (piece) => piece._tag === "Part" && piece.state._tag === "Entered",
    ),
  )

export type Look = "entered" | "linked" | "waiting" | "failed"

const lookOf = (state: Part["state"]): Look => {
  switch (state._tag) {
    case "Entered":
      return "entered"
    case "Waiting":
      return "waiting"
    case "Failed":
      return "failed"
    case "Ready":
    case "Rendering":
      return "linked"
  }
}

const CHIP =
  "mx-0.5 inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-px align-middle font-mono text-xs text-left"
const CHIP_LOOK: Readonly<Record<Look, string>> = {
  entered:
    "border-info/40 bg-info-muted text-foreground in-data-gray:cursor-not-allowed in-data-gray:bg-muted in-data-gray:text-muted-foreground in-data-gray:hover:border-info/40",
  linked:
    "border-border bg-muted text-foreground in-data-gray:cursor-not-allowed in-data-gray:text-muted-foreground in-data-gray:hover:border-border",
  waiting: "border-warning/40 bg-warning-muted text-warning-foreground",
  failed: "border-destructive/40 bg-destructive-muted text-destructive",
}
const ICON_LOOK: Readonly<Record<Look, string>> = {
  entered: "text-info",
  linked: "text-muted-foreground",
  waiting: "text-warning",
  failed: "text-destructive",
}
const PRESSED =
  "cursor-pointer outline-none hover:border-ring focus-visible:ring-2 focus-visible:ring-ring"
const ICON_BUTTON =
  "cursor-pointer rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring in-data-gray:cursor-not-allowed in-data-gray:opacity-50 in-data-gray:hover:text-muted-foreground"

function valueOf(state: Part["state"]): string | undefined {
  switch (state._tag) {
    case "Ready":
    case "Entered":
      return state.value._tag === "Shown" ? state.value.value : undefined
    case "Waiting":
    case "Rendering":
    case "Failed":
      return undefined
  }
}

function sourceOf(
  part: Part,
  nameOf: NameOf,
): {
  readonly linked: string
  readonly entered: string
  readonly reset: string
} {
  if (part.key.startsWith("inputs.")) {
    const label = markedOneLine(part.label)
    return {
      linked: `The value of ${label}.`,
      entered: `Entered by hand in place of ${label}.`,
      reset: `Use ${label} again`,
    }
  }
  if (part.key.startsWith("outputs.")) {
    const block = heardName(nameOf(part.key.split(".")[1]!))
    return {
      linked: `The output of ${block}.`,
      entered: `Entered by hand in place of the output of ${block}.`,
      reset: `Use the output of ${block} again`,
    }
  }
  return {
    linked: "Worked out from the values it links to.",
    entered: "Entered by hand in place of the linked value.",
    reset: "Use the linked value again",
  }
}

export interface Chip {
  readonly look: Look
  readonly label: string
  readonly value: string | undefined
  readonly secret: boolean
  readonly description: string
  readonly waitsFor: string | undefined
  readonly reset: string
  readonly busy: boolean
}

const chipOf = (part: Part, nameOf: NameOf): Chip => ({
  look: lookOf(part.state),
  label: part.label,
  value: valueOf(part.state),
  secret: part.sensitive,
  description: describe(part, nameOf),
  waitsFor: part.state._tag === "Waiting" ? part.state.block : undefined,
  reset: sourceOf(part, nameOf).reset,
  busy: part.state._tag === "Rendering",
})

function describe(part: Part, nameOf: NameOf): string {
  const source = sourceOf(part, nameOf)
  switch (part.state._tag) {
    case "Ready":
      return source.linked
    case "Entered":
      return source.entered
    case "Waiting":
      return `Waiting for ${heardName(nameOf(part.state.block))} to be done.`
    case "Rendering":
      return "Being worked out."
    case "Failed":
      return "It has no value: the field's error says why."
  }
}

export function ValueChip({
  chip: { look, label, value, secret, description, waitsFor, reset, busy },
  disabled,
  locked = false,
  onPage,
  refuse,
  onEnter,
  onReset,
}: {
  readonly chip: Chip
  readonly disabled: boolean
  readonly locked?: boolean
  readonly onPage: ReadonlySet<string>
  readonly refuse: (value: string) => string | undefined
  readonly onEnter: (value: string) => void
  readonly onReset: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [refused, setRefused] = useState<string>()
  const leaving = useRef<"enter" | "escape" | null>(null)
  const leftWhileLocked = useRef(false)
  const initial = value === undefined || secret ? "" : value
  const leave = () => {
    if (locked && leaving.current !== "escape") {
      leftWhileLocked.current = true
      return
    }
    const how = leaving.current
    leaving.current = null
    const entered = draft ?? initial
    const keep =
      how === "enter"
        ? look !== "entered" || entered !== initial
        : how !== "escape" && entered !== initial
    const why = keep ? refuse(entered) : undefined
    setRefused(why)
    if (why !== undefined) return
    setDraft(null)
    if (keep) onEnter(entered)
  }
  const leaveNow = useEffectEvent(() => {
    if (!leftWhileLocked.current) return
    leftWhileLocked.current = false
    leave()
  })
  useEffect(() => {
    if (!locked) leaveNow()
  }, [locked])
  const text = value === undefined ? label : value === "" ? "(empty)" : value
  const named = markedOneLine(label)
  const Icon = look === "entered" ? Pencil : Link2
  const content = (
    <>
      <Icon aria-hidden="true" className={`size-3 shrink-0 ${ICON_LOOK[look]}`} />
      <span className={value === "" ? "min-w-0 italic" : "min-w-0"}>
        <ScriptText text={value === undefined ? label : text} oneLine />
      </span>
    </>
  )
  const chip = `${CHIP} ${CHIP_LOOK[look]}`
  const link =
    waitsFor !== undefined && draft === null ? (
      <BlockLink
        block={waitsFor}
        onPage={onPage}
        className={onPage.has(waitsFor) ? `${chip} ${PRESSED} hover:no-underline` : chip}
        title={
          onPage.has(waitsFor)
            ? `${named}: ${description} Click to go to it.`
            : `${named}: ${description} Its block is hidden.`
        }
        label={`${named}: ${description}`}
      >
        {content}
      </BlockLink>
    ) : undefined
  if (link !== undefined)
    return (
      <span data-state={look} className="inline-flex max-w-full items-center align-middle">
        {link}
        {disabled ? null : (
          <button
            key="enter"
            type="button"
            aria-disabled={locked || undefined}
            onClick={() => (locked ? undefined : setDraft(initial))}
            aria-label={`Enter a value in place of ${named}`}
            title={`Enter a value in place of ${named}`}
            className={ICON_BUTTON}
          >
            <Pencil aria-hidden="true" className="size-3" />
          </button>
        )}
      </span>
    )
  if (disabled)
    return (
      <span data-state={look} title={`${named}: ${description}`} className={chip}>
        {content}
      </span>
    )
  const boxed = draft ?? initial
  return (
    <span className="inline-flex max-w-full flex-wrap items-center align-middle">
      {look === "entered" || draft !== null ? (
        <input
          type={secret ? "password" : "text"}
          data-state={look}
          aria-label={`Value for ${named}`}
          title={`${named}: ${description}`}
          placeholder={secret ? "<redacted>" : named}
          value={boxed}
          aria-invalid={refused === undefined ? undefined : true}
          autoFocus={look !== "entered"}
          readOnly={locked}
          onFocus={(event) => {
            leftWhileLocked.current = false
            leaving.current = null
            if (!locked && draft === null) setDraft(initial)
            event.currentTarget.select()
          }}
          onChange={(event) => {
            setDraft(event.target.value)
            setRefused(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== "Escape") return
            if (event.nativeEvent.isComposing) return
            event.preventDefault()
            leaving.current = event.key === "Enter" ? "enter" : "escape"
            event.currentTarget.blur()
          }}
          onBlur={leave}
          className={`mx-0.5 field-sizing-content max-w-full min-w-[12ch] rounded border px-1.5 py-px align-middle font-mono text-xs text-foreground outline-none focus:ring-2 focus:ring-ring in-data-gray:cursor-not-allowed in-data-gray:bg-muted in-data-gray:text-muted-foreground ${
            look === "entered" && draft === null
              ? "border-info/40 bg-info-muted"
              : "border-input bg-card"
          }`}
        />
      ) : (
        <button
          type="button"
          data-state={look}
          title={`${named}: ${description} Click to enter a value.`}
          aria-label={`${named}: ${value === undefined ? description : markedOneLine(text)}`}
          aria-busy={busy ? true : undefined}
          aria-disabled={locked || undefined}
          onClick={() => (locked ? undefined : setDraft(initial))}
          className={`${chip} ${PRESSED}`}
        >
          {content}
        </button>
      )}
      {look === "entered" ? (
        <button
          key="reset"
          type="button"
          aria-disabled={locked || undefined}
          onClick={() => (locked ? undefined : onReset())}
          aria-label={`Reset ${named}`}
          title={reset}
          className={ICON_BUTTON}
        >
          <RotateCcw aria-hidden="true" className="size-3" />
        </button>
      ) : null}
      {refused === undefined ? null : (
        <span className="form-error basis-full font-sans" data-testid="form-error" role="alert">
          {refused}
        </span>
      )}
      {secret || (look !== "entered" && draft === null) ? null : (
        <ValueNote value={boxed} className="basis-full font-sans" />
      )}
    </span>
  )
}

function Pieces({
  pieces,
  chip,
}: {
  readonly pieces: ReadonlyArray<ValuePart>
  readonly chip: (part: Part, index: number) => ReactNode
}) {
  return pieces.map((piece, index) =>
    piece._tag === "Text" ? (
      <span key={index} className="whitespace-pre-wrap">
        <ScriptText text={piece.text} />
      </span>
    ) : (
      chip(piece, index)
    ),
  )
}

export function TemplateValue({
  id,
  labelId,
  field,
  lines,
  onPage,
  onClear,
  onPart,
  locked = false,
}: {
  readonly id: string
  readonly labelId: string
  readonly field: FieldView
  readonly onPage: ReadonlySet<string>
  readonly lines: ReadonlyArray<ValueLine>
  readonly onClear: (() => void) | undefined
  readonly onPart: (key: string, value: string | null) => void
  readonly locked?: boolean
}) {
  const disabled = onClear === undefined
  const nameOf = useStepNames()
  const chip = (part: Part, index: number) => (
    <ValueChip
      key={`${index}-${part.key}`}
      chip={chipOf(part, nameOf)}
      disabled={disabled}
      locked={locked}
      onPage={onPage}
      refuse={(value) => tooLongToEnter({ [field.name]: [{ key: part.key, value }] })}
      onEnter={(value) => onPart(part.key, value)}
      onReset={() => onPart(part.key, null)}
    />
  )
  const written = field.value?._tag === "Shown" ? field.value.value : field.default
  return (
    <div
      id={id}
      role="group"
      aria-labelledby={labelId}
      title={
        written === undefined
          ? undefined
          : markedInvisible(typeof written === "string" ? written : JSON.stringify(written))
      }
      className={`flex w-full items-center gap-2 rounded-md border px-3 py-2 ${
        field.error === undefined ? "border-input" : "border-destructive"
      } ${disabled ? "cursor-not-allowed bg-muted text-muted-foreground" : "bg-card text-foreground in-data-gray:cursor-not-allowed in-data-gray:bg-muted in-data-gray:text-muted-foreground"}`}
    >
      <div className="min-w-0 flex-1 break-words">
        {lines.map((line, index) => (
          <div key={index}>
            {line.key === undefined ? null : (
              <>
                <Pieces pieces={line.key} chip={chip} />
                <span>: </span>
              </>
            )}
            <Pieces pieces={line.value} chip={chip} />
          </div>
        ))}
      </div>
      {onClear === undefined ? null : (
        <button
          type="button"
          aria-label="Clear linked value"
          title="Clear linked value"
          aria-disabled={locked || undefined}
          className="shrink-0 cursor-pointer rounded-sm text-muted-foreground outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring in-data-gray:cursor-not-allowed in-data-gray:opacity-50 in-data-gray:hover:text-muted-foreground"
          onClick={() => (locked ? undefined : onClear())}
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      )}
    </div>
  )
}
