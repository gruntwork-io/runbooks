import { CheckIcon, Copy } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"

const HOVER_INTENT_MS = 200

export function BlockIdBadge({ id }: { readonly id: string }) {
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const { result: copied, copy: copyId } = useCopyToClipboard()
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const open = hovered || focused

  useEffect(() => () => clearTimeout(hoverTimer.current), [])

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
    if (hoverTimer.current !== undefined) {
      stopWaiting()
      setHovered(true)
    }
    return copyId(id)
  }

  return (
    <button
      type="button"
      className="block-id"
      data-open={open}
      onClick={copy}
      // No focus on press: a focused badge stays open after the pointer leaves.
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={enter}
      onMouseLeave={leave}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      aria-label={
        copied === undefined
          ? "Copy block ID"
          : copied._tag === "Copied"
            ? "Copied block ID"
            : `Block ID not copied: ${copied.reason}`
      }
      aria-description={id}
    >
      ID
      {open ? (
        <>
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
