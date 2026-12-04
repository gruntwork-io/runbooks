/**
 * A block's id, as today's badge at a block's top right shows it
 * (web/src/components/mdx/_shared/components/BlockIdLabel.tsx): a small
 * "ID" that opens to "ID <id> [copy]" once the pointer rests on it, or the
 * keyboard focuses it, and copies the id on a click. The frame pins it to
 * the block's top right, so it opens leftward over the block without
 * moving anything. Where today's says nothing when the copy fails, this one
 * says why in its name.
 */
import { Effect } from "effect"
import { CheckIcon, Copy } from "lucide-react"
import { useEffect, useRef, useState } from "react"

/**
 * How long the pointer must rest on the badge before it opens: a pointer
 * only passing over it, on its way to the fold button beside it, leaves it
 * closed.
 */
const HOVER_INTENT_MS = 200

/** How long the check mark says the id was copied. */
const COPIED_FOR_MS = 2000

/** What the last click came to. */
type Copied =
  | { readonly _tag: "Copied" }
  | { readonly _tag: "NotCopied"; readonly why: string }
  | undefined

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export function BlockIdBadge({ id }: { readonly id: string }) {
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [copied, setCopied] = useState<Copied>(undefined)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const open = hovered || focused

  useEffect(() => () => clearTimeout(hoverTimer.current), [])
  useEffect(() => {
    if (copied?._tag !== "Copied") return
    const timer = setTimeout(() => setCopied(undefined), COPIED_FOR_MS)
    return () => clearTimeout(timer)
  }, [copied])

  const stopWaiting = () => {
    clearTimeout(hoverTimer.current)
    hoverTimer.current = undefined
  }
  const enter = () => {
    stopWaiting()
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = undefined
      setHovered(true)
    }, HOVER_INTENT_MS)
  }
  const leave = () => {
    stopWaiting()
    setHovered(false)
  }
  const copy = () => {
    // A click is deliberate: it opens the badge at once, so the check mark shows as the copy lands.
    if (hoverTimer.current !== undefined) {
      stopWaiting()
      setHovered(true)
    }
    Effect.runFork(
      Effect.tryPromise({
        try: () => navigator.clipboard.writeText(id),
        catch: reasonOf,
      }).pipe(
        Effect.match({
          onSuccess: (): Copied => ({ _tag: "Copied" }),
          onFailure: (why): Copied => ({ _tag: "NotCopied", why }),
        }),
        Effect.flatMap((next) => Effect.sync(() => setCopied(next))),
      ),
    )
  }

  return (
    <button
      type="button"
      className="block-id"
      data-open={open}
      onClick={copy}
      // A click doesn't focus it: focus opens it too, so a clicked badge would stay open after the pointer left.
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={enter}
      onMouseLeave={leave}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      // Its name stays fixed, so a name such as /run/i never matches an id such as "run-setup".
      aria-label={
        copied === undefined
          ? "Copy block ID"
          : copied._tag === "Copied"
            ? "Copied block ID"
            : `Block ID not copied: ${copied.why}`
      }
      aria-description={id}
    >
      ID
      {open ? (
        <>
          {/* A long id is cut short on screen; a click still copies all of it. */}
          <span className="block-id-text">{id}</span>
          {copied?._tag === "Copied" ? (
            <CheckIcon aria-hidden className="block-id-copied" />
          ) : (
            <Copy aria-hidden />
          )}
        </>
      ) : null}
    </button>
  )
}
