import { type KeyboardEvent, type PointerEvent, useState } from "react"
import { DRAG_THRESHOLD } from "./width.ts"

const measured = (divider: HTMLElement) => ({
  pane: divider.previousElementSibling?.getBoundingClientRect().width ?? 0,
  split: divider.parentElement?.clientWidth ?? 0,
})

export function Divider({
  className,
  label,
  title,
  width,
  range,
  clamp,
  keyed,
  onLive,
  onSave,
}: {
  readonly className: string
  readonly label: string
  readonly title: string
  readonly width: number | null
  readonly range?: { readonly min: number; readonly max: number }
  readonly clamp: (width: number, splitWidth: number) => number
  readonly keyed: (key: string, width: number, splitWidth: number) => number | undefined
  readonly onLive: (width: number) => void
  readonly onSave: (width: number | null) => void
}) {
  const [drag, setDrag] = useState<
    | {
        readonly x: number
        readonly pane: number
        readonly split: number
        readonly width?: number
      }
    | undefined
  >(undefined)
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setDrag({ x: event.clientX, ...measured(event.currentTarget) })
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === undefined) return
    const dx = event.clientX - drag.x
    if (drag.width === undefined && Math.abs(dx) <= DRAG_THRESHOLD) return
    const dragged = clamp(drag.pane + dx, drag.split)
    setDrag({ ...drag, width: dragged })
    onLive(dragged)
  }
  const up = (event: PointerEvent<HTMLDivElement>) => {
    if (drag === undefined) return
    setDrag(undefined)
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    if (drag.width !== undefined) onSave(drag.width)
  }
  // Workaround: under Xvfb a button-less mouse move drops pointer capture mid-drag, so lostpointercapture doesn't end a drag. https://github.com/chromium/chromium/blob/156.0.8078.100/third_party/blink/renderer/core/input/event_handler.cc#L1102-L1111
  const cancel = () => {
    if (drag === undefined) return
    setDrag(undefined)
    if (drag.width !== undefined) onSave(drag.width)
  }
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const { pane, split } = measured(event.currentTarget)
    const next = keyed(event.key, pane, split)
    if (next === undefined) return
    event.preventDefault()
    onSave(next)
  }
  return (
    <div
      className={className}
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuenow={width ?? undefined}
      aria-valuemin={range?.min}
      aria-valuemax={range?.max}
      title={title}
      tabIndex={0}
      data-dragging={drag === undefined ? undefined : ""}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={cancel}
      onKeyDown={key}
      onDoubleClick={() => onSave(null)}
    />
  )
}
