import { useSyncExternalStore } from "react"
import { isDrawn } from "../find/matches.ts"
import type { Store } from "../store.ts"
import type { Contents } from "./rows.ts"

/** The button the list is under. "menu" is the header's Menu, for when the others aren't drawn. */
export type ContentsPlace = "bar" | "header" | "menu"

export interface ContentsMenuState {
  /** Where the list is open. */
  readonly place: ContentsPlace | undefined
  /** What gets the focus back when nothing is chosen. None: the button. */
  readonly from?: HTMLElement | undefined
  /** The row the reader was at when it opened. */
  readonly here?: string | undefined
  /** Whether a key closed it, so what gets the focus shows its ring. */
  readonly ringed?: boolean
  /** What choosing a row does. */
  readonly chosen?: (() => void) | undefined
}

export type ContentsMenuStore = Store<ContentsMenuState> & {
  readonly set: (next: ContentsMenuState) => void
}

export function openContents(
  store: ContentsMenuStore,
  contents: Contents | undefined,
  place: ContentsPlace,
  from?: HTMLElement,
): void {
  if (contents !== undefined) store.set({ place, from, here: contents.here() })
}

export function closeContents(store: ContentsMenuStore, ringed = false): void {
  store.set({ ...store.get(), place: undefined, ringed })
}

export const buttonAt = (place: ContentsPlace): HTMLElement | null =>
  globalThis.document.querySelector<HTMLElement>(`[data-contents="${place}"]`)

/** Opens under the bar's button or the header's, whichever is drawn, or else at the Menu. */
export function showContents(store: ContentsMenuStore, contents: Contents | undefined): void {
  const place = (["bar", "header"] as const).find((each) => {
    const button = buttonAt(each)
    return button !== null && isDrawn(button)
  })
  const active = globalThis.document.activeElement
  const from = active instanceof HTMLElement && active !== document.body ? active : undefined
  openContents(store, contents, place ?? "menu", from)
}

export function useContentsOpen(
  store: ContentsMenuStore | undefined,
  place: ContentsPlace,
): boolean {
  const open = () => store?.get().place === place
  return useSyncExternalStore(store?.subscribe ?? NEVER, open, open)
}

const NEVER = () => () => {}
