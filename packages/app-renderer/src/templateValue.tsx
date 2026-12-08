/**
 * A field that holds a template (`FieldView.parts`), its linked default as
 * written or a value typed with `{{ }}` in it, drawn as today's form draws
 * one (TemplateValue.tsx's LinkedValueChip, ValueChip.tsx): in a box the
 * size of a text box, its text, and a chip for each part, with an X at the
 * right that clears the field for a value of the person's own. The
 * template as written shows on hover, as today's does.
 *
 * A chip is today's: mono text, grey with a link icon while the part comes
 * to a value, which it shows ("(empty)", in italics, for an empty one);
 * yellow, naming the `block.output` it reads, while that block has not
 * run; red while it can't come to one; blue with a pencil once a value is
 * entered in its place. A part that reads a secret shows its label, never
 * its value, and a box for it is a password box that starts empty.
 * Clicking a chip types over that part alone, in a box in its place, which
 * keeps what is typed on Enter or on leaving it and drops it on Escape. A
 * part with a value entered in its place stays that box, blue, with a
 * reset icon that links the part again; a locked field's is the blue chip.
 * Each part of the field that reads the same shows the one value entered
 * for them (`ValuePart.key`). A part the engine is still working out
 * (`Rendering`) is grey with its label, busy (`aria-busy`), as no part of
 * today's is: its render ends within a preview's 2 seconds.
 *
 * A waiting chip is a link to the block it waits for: clicked, or Enter,
 * it scrolls to the block's frame and focuses it (`BlockLink`'s `focus`),
 * this app's own choice. A pencil beside it types over the part, as
 * clicking the waiting chip of 0.35 and earlier did.
 *
 * A task's next run draws each output its `env` reads with this chip too
 * (nextRun.tsx), as today's EnvVars.tsx drew it with today's ValueChip.
 *
 * A chip a person presses shows this app's focus ring (`ring-2`), as
 * its other controls do, where the chip of 0.35 and earlier had the
 * browser's outline.
 *
 * Its look is Tailwind's classes here, with the theme's tokens, which dark
 * mode sets again (packages/ui/src/theme.css), not app.css's, as the
 * blocks' views draw theirs.
 */
import { Equal } from "effect"
import { Link2, Pencil, RotateCcw, X } from "lucide-react"
import { type ReactNode, useRef, useState } from "react"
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
import { ValueNote } from "./valueNote.tsx"

type FieldValue = NonNullable<FieldView["default"]>
type Part = Extract<ValuePart, { readonly _tag: "Part" }>

/** Whether `field` holds its linked default as written, `value` being what it holds now. */
export const holdsLinkedDefault = (field: FieldView, value: FieldValue | undefined): boolean =>
  field.linkedDefault &&
  field.default !== undefined &&
  value !== undefined &&
  Equal.equals(value, field.default)

/** Whether a value is entered in place of a part of the template `field` holds. */
export const holdsEnteredPart = (field: FieldView): boolean =>
  (field.parts ?? []).some((line) =>
    [...(line.key ?? []), ...line.value].some(
      (piece) => piece._tag === "Part" && piece.state._tag === "Entered",
    ),
  )

/** How a chip looks: today's ValueChip states, with `failed` in its `missing` colours. */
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

/** Today's ValueChip's classes, as they are. */
const CHIP =
  "mx-0.5 inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-px align-middle font-mono text-xs text-left"
const CHIP_LOOK: Readonly<Record<Look, string>> = {
  entered: "border-info/40 bg-info-muted text-foreground",
  linked: "border-border bg-muted text-foreground",
  waiting: "border-warning/40 bg-warning-muted text-warning-foreground",
  failed: "border-destructive/40 bg-destructive-muted text-destructive",
}
const ICON_LOOK: Readonly<Record<Look, string>> = {
  entered: "text-info",
  linked: "text-muted-foreground",
  waiting: "text-warning",
  failed: "text-destructive",
}
/** A chip a person presses: today's, and a focus ring. */
const PRESSED =
  "cursor-pointer outline-none hover:border-ring focus-visible:ring-2 focus-visible:ring-ring"
/** Today's small icon button beside a chip. */
const ICON_BUTTON =
  "cursor-pointer rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"

/** What a part stands for, as text: undefined while it is not known, or not shown. */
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

/** What a part reads, from its key (`ValuePart.key`): a field, a block's output, or values it works out. */
function sourceOf(part: Part): {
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
    // Safe: a key that starts with "outputs." splits at that dot, so it has a second piece.
    const block = part.key.split(".")[1]!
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

/**
 * A value a chip stands for, as `ValueChip` draws it: a form field's part
 * (`chipOf`), or an output a task's next run reads (nextRun.tsx).
 */
export interface Chip {
  readonly look: Look
  /** What it reads, as its template names it. */
  readonly label: string
  /** The value it stands for, when that is known and shown. */
  readonly value: string | undefined
  /** It reads a secret: it shows no value, and its box is a password box that starts empty. */
  readonly secret: boolean
  /** Where its value comes from, which shows on hover. */
  readonly description: string
  /** The block it waits for, which a waiting chip links to. */
  readonly waitsFor: string | undefined
  /** What its reset does, which shows on hover. */
  readonly reset: string
  /** Its value is still being worked out. */
  readonly busy: boolean
}

/** A field's part as a chip. */
const chipOf = (part: Part): Chip => ({
  look: lookOf(part.state),
  label: part.label,
  value: valueOf(part.state),
  secret: part.sensitive,
  description: describe(part),
  waitsFor: part.state._tag === "Waiting" ? part.state.block : undefined,
  reset: sourceOf(part).reset,
  busy: part.state._tag === "Rendering",
})

/** Where a part's value comes from, which shows on hover. */
function describe(part: Part): string {
  const source = sourceOf(part)
  switch (part.state._tag) {
    case "Ready":
      return source.linked
    case "Entered":
      return source.entered
    case "Waiting":
      return `Waiting for ${part.state.block} to run.`
    case "Rendering":
      return "Being worked out."
    case "Failed":
      return "It has no value: the field's error says why."
  }
}

/**
 * One value as today's ValueChip: a chip that shows its value when that is
 * known and shown, else what it links to; pressed, a box in its place for
 * a value to use instead. A waiting chip is a link to its block, and its
 * pencil puts the box in its place. A value that can't be entered
 * (`refuse`) stays in the box, with why under it. A box whose value holds
 * a character a reader doesn't see has the form's note under it
 * (`ValueNote`), but a password box.
 */
export function ValueChip({
  chip: { look, label, value, secret, description, waitsFor, reset, busy },
  disabled,
  onPage,
  refuse,
  onEnter,
  onReset,
}: {
  readonly chip: Chip
  readonly disabled: boolean
  /** The ids of the blocks the page draws a frame for, which a waiting chip links to. */
  readonly onPage: ReadonlySet<string>
  /** Why `value` can't be entered, or undefined when it can. */
  readonly refuse: (value: string) => string | undefined
  readonly onEnter: (value: string) => void
  readonly onReset: () => void
}) {
  // What's in the box while the person is in it, or null when they aren't.
  const [draft, setDraft] = useState<string | null>(null)
  // Why what's in the box wasn't entered.
  const [refused, setRefused] = useState<string>()
  // How the person is leaving the box: Enter keeps what's in it, Escape drops it.
  const leaving = useRef<"enter" | "escape" | null>(null)
  // A value that reads a secret shows none, and its box starts empty.
  const initial = value === undefined || secret ? "" : value
  const text = value === undefined ? label : value === "" ? "(empty)" : value
  // As a name, a tooltip or a placeholder says the label: no mark can be drawn there.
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
  // A link to the block it waits for, a chip that reads as one where the page has its frame.
  const link =
    waitsFor !== undefined && draft === null ? (
      <BlockLink
        block={waitsFor}
        onPage={onPage}
        focus
        // No underline on hover, as the runbook's prose gives a link (github-markdown.css).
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
  // The pencil types over the part, as clicking today's waiting chip does; a locked field has none.
  if (link !== undefined)
    return (
      <span data-state={look} className="inline-flex max-w-full items-center align-middle">
        {link}
        {disabled ? null : (
          <button
            type="button"
            onClick={() => setDraft(initial)}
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
  const leave = () => {
    const how = leaving.current
    leaving.current = null
    const entered = draft ?? initial
    // Enter keeps the value even as it was, so a part can be given that value,
    // or an empty one. Leaving the box otherwise keeps a change.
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
          // Only when it has just taken the chip's place.
          autoFocus={look !== "entered"}
          onFocus={(event) => {
            if (draft === null) setDraft(initial)
            event.currentTarget.select()
          }}
          onChange={(event) => {
            setDraft(event.target.value)
            setRefused(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== "Escape") return
            event.preventDefault()
            leaving.current = event.key === "Enter" ? "enter" : "escape"
            event.currentTarget.blur()
          }}
          onBlur={leave}
          className={`mx-0.5 field-sizing-content max-w-full min-w-[12ch] rounded border px-1.5 py-px align-middle font-mono text-xs text-foreground outline-none focus:ring-2 focus:ring-ring ${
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
          onClick={() => setDraft(initial)}
          className={`${chip} ${PRESSED}`}
        >
          {content}
        </button>
      )}
      {look === "entered" ? (
        <button
          type="button"
          onClick={onReset}
          aria-label={`Reset ${named}`}
          title={reset}
          className={ICON_BUTTON}
        >
          <RotateCcw aria-hidden="true" className="size-3" />
        </button>
      ) : null}
      {refused === undefined ? null : (
        <span className="form-error basis-full font-sans" role="alert">
          {refused}
        </span>
      )}
      {secret || (look !== "entered" && draft === null) ? null : (
        <ValueNote value={boxed} className="basis-full font-sans" />
      )}
    </span>
  )
}

/** One line's pieces: its text as text, each part a chip. */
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
  labelId,
  field,
  lines,
  onPage,
  onClear,
  onPart,
}: {
  /** The id of the field's label, which names the value. */
  readonly labelId: string
  readonly field: FieldView
  /** The ids of the blocks the page draws a frame for, which a waiting chip links to. */
  readonly onPage: ReadonlySet<string>
  /** The template's lines (`FieldView.parts`): none while the engine has not sent them. */
  readonly lines: ReadonlyArray<ValueLine>
  /** Empties the field for a value of the person's own; absent for one nobody may change. */
  readonly onClear: (() => void) | undefined
  /** Enters `value` in place of the parts with `key`, or links them again (`null`). */
  readonly onPart: (key: string, value: string | null) => void
}) {
  const disabled = onClear === undefined
  const chip = (part: Part, index: number) => (
    <ValueChip
      key={`${index}-${part.key}`}
      chip={chipOf(part)}
      disabled={disabled}
      onPage={onPage}
      refuse={(value) => tooLongToEnter({ [field.name]: [{ key: part.key, value }] })}
      onEnter={(value) => onPart(part.key, value)}
      onReset={() => onPart(part.key, null)}
    />
  )
  const written = field.value?._tag === "Shown" ? field.value.value : field.default
  return (
    <div
      role="group"
      aria-labelledby={labelId}
      title={
        written === undefined
          ? undefined
          : markedInvisible(typeof written === "string" ? written : JSON.stringify(written))
      }
      className={`flex w-full items-center gap-2 rounded-md border px-3 py-2 ${
        field.error === undefined ? "border-input" : "border-destructive"
      } ${disabled ? "cursor-not-allowed bg-muted text-muted-foreground" : "bg-card text-foreground"}`}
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
          className="shrink-0 cursor-pointer rounded-sm text-muted-foreground outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onClear}
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      )}
    </div>
  )
}
