/**
 * Admonition's view: the callout box in its type's colors, with its
 * heading, its description or else the markdown written inside it, and the
 * buttons that dismiss it, as today's app draws it. The frame draws
 * nothing around it (`drawsItself`), so closing or confirming takes all of
 * it off the page once the box has faded out, until the runbook is drawn
 * again. Confirmed with "Don't show me this again" ticked, it asks the
 * window to keep its `storageKey` hidden in its runbook (`hidden`), and
 * draws nothing while it is.
 */
import { AlertCircle, AlertTriangle, CheckCircle, Info, type LucideIcon, X } from "lucide-react"
import { createElement, type ReactNode, useEffect, useState } from "react"
import type { AdmonitionProps, AdmonitionType } from "./block.ts"

/**
 * What the person hid in the block's runbook: `blocks/views.ts`'s `Hidden`,
 * which a block may not import (`no-import-between-blocks`). The view map's
 * type checks the view against it, so a change there that breaks this view
 * fails the build.
 */
interface Hidden {
  readonly has: (key: string) => boolean
  readonly hide: (key: string) => void
}

/**
 * Each type's name, its icon, and the theme's colors for its box, its icon
 * and its button, as today's (web/src/components/mdx/Admonition). A
 * warning's button is red, as a danger's is: white text on amber is hard
 * to read.
 */
const LOOK: {
  readonly [T in AdmonitionType]: {
    readonly name: string
    readonly icon: LucideIcon
    readonly box: string
    readonly mark: string
    readonly button: string
  }
} = {
  note: {
    name: "Note",
    icon: CheckCircle,
    box: "border-border bg-muted text-foreground",
    mark: "text-muted-foreground",
    button: "bg-primary text-primary-foreground hover:bg-primary/90",
  },
  info: {
    name: "Info",
    icon: Info,
    box: "border-info/40 bg-info-muted text-info",
    mark: "text-info",
    button: "bg-info text-info-foreground hover:bg-info/90",
  },
  warning: {
    name: "Warning",
    icon: AlertTriangle,
    box: "border-warning/30 bg-warning-muted text-warning-foreground",
    mark: "text-warning",
    button: "bg-destructive text-white hover:bg-destructive/90",
  },
  danger: {
    name: "Danger",
    icon: AlertCircle,
    box: "border-destructive/30 bg-destructive-muted text-destructive",
    mark: "text-destructive",
    button: "bg-destructive text-white hover:bg-destructive/90",
  },
}

/**
 * The markdown written inside it, as today's MarkdownChildren: its parts a
 * little apart, none spaced past the box's edges, and its lists with their
 * bullets and numbers.
 */
const CHILDREN =
  "space-y-2 [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_ol]:list-decimal [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:pl-6"

/**
 * Where a box is in its dismissal: shown; confirmed, its button disabled;
 * fading out, as a closed one does at once; or gone, until the runbook is
 * drawn again.
 */
type Phase = "shown" | "confirmed" | "fading" | "gone"

/** How long a confirmed box waits before it fades, and how long it fades for, as today's. */
const BEFORE_FADE_MS = 250
const FADE_MS = 1000

export function AdmonitionView({
  props,
  markdown,
  hidden,
  children,
}: {
  readonly props: AdmonitionProps
  /** Its title and description drawn as markdown, each where the window has a tree of it. */
  readonly markdown: { readonly title?: ReactNode; readonly description?: ReactNode }
  readonly hidden: Hidden
  /** The markdown written inside it, rendered. */
  readonly children?: ReactNode
}) {
  const [phase, setPhase] = useState<Phase>("shown")
  const [forGood, setForGood] = useState(false)
  useEffect(() => {
    if (phase !== "confirmed" && phase !== "fading") return
    const timer = setTimeout(
      () => setPhase(phase === "confirmed" ? "fading" : "gone"),
      phase === "confirmed" ? BEFORE_FADE_MS : FADE_MS,
    )
    return () => clearTimeout(timer)
  }, [phase])
  // Its props schema takes `storageKey` only with `allowPermanentHide` and
  // `confirmationText`, and the view map decodes the props with it.
  const key = props.storageKey
  // Hidden for good as it was confirmed, it fades out all the same.
  if (phase === "gone" || (phase === "shown" && key !== undefined && hidden.has(key))) return null
  const look = LOOK[props.type]
  const titled = props.title !== undefined && props.title !== ""
  const described = props.description !== undefined && props.description !== ""
  return (
    <div
      role="note"
      aria-label={look.name}
      className={`mb-5 flex items-start gap-2 rounded-md border p-3 text-sm transition-opacity duration-1000 ${look.box}${phase === "fading" ? " opacity-0" : ""}`}
    >
      {createElement(look.icon, {
        className: `mt-0.5 size-4 shrink-0 ${look.mark}`,
        "aria-hidden": "true",
      })}
      {/* A long path or URL, one long word, wraps inside the box. */}
      <div className="min-w-0 flex-1 break-words">
        <div className="mb-2 font-bold">{titled ? (markdown.title ?? props.title) : look.name}</div>
        {described ? (
          <div>{markdown.description ?? props.description}</div>
        ) : children === undefined || children === null ? null : (
          <div className={CHILDREN}>{children}</div>
        )}
        {props.confirmationText === undefined ? null : (
          <div className="mt-3">
            <button
              type="button"
              disabled={phase !== "shown"}
              className={`cursor-pointer rounded-md px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${look.button}`}
              onClick={() => {
                if (forGood && key !== undefined) hidden.hide(key)
                setPhase("confirmed")
              }}
            >
              {props.confirmationText}
            </button>
            {key === undefined ? null : (
              <label className="mt-3 flex cursor-pointer items-center gap-2 opacity-80 transition-opacity hover:opacity-80">
                <input
                  type="checkbox"
                  className="cursor-pointer"
                  checked={forGood}
                  onChange={(event) => setForGood(event.target.checked)}
                />
                <span className="text-sm text-muted-foreground">Don&apos;t show me this again</span>
              </label>
            )}
          </div>
        )}
      </div>
      {props.closable === true ? (
        <button
          type="button"
          aria-label="Close"
          className={`shrink-0 cursor-pointer transition-opacity hover:opacity-70 ${look.mark}`}
          onClick={() => setPhase("fading")}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}

/** This block's line in the view map (`blocks/views.ts`), under its tag. */
export const view = { Admonition: AdmonitionView }
