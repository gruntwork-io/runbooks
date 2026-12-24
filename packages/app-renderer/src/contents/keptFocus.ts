import { type RefObject, useLayoutEffect, useRef } from "react"
import type { ContentsRow } from "./rows.ts"

export const rowIn = (list: HTMLElement, key: string | undefined): HTMLElement | undefined =>
  [...list.querySelectorAll<HTMLElement>("[data-key]")].find((row) => row.dataset["key"] === key)

interface Focused {
  readonly key: string
  readonly keys: ReadonlyArray<string>
}

/** A row that goes while it has the focus gives it to the nearest one above, or the first. */
export function useKeptFocus(
  list: RefObject<HTMLElement | null>,
  rows: ReadonlyArray<ContentsRow> | undefined,
): RefObject<Focused | undefined> {
  const focusedRef = useRef<Focused>(undefined)
  useLayoutEffect(() => {
    const box = list.current
    const last = focusedRef.current
    if (box === null || last === undefined || rows === undefined) return
    const keys = rows.map(({ key }) => key)
    focusedRef.current = { key: last.key, keys }
    const active = box.ownerDocument.activeElement
    if (keys.includes(last.key) || (active !== box.ownerDocument.body && active !== box)) return
    const gone = last.keys.slice(0, last.keys.indexOf(last.key))
    const above = gone.reverse().find((key) => keys.includes(key))
    rowIn(box, above ?? keys[0])?.focus()
  }, [list, rows])
  return focusedRef
}
