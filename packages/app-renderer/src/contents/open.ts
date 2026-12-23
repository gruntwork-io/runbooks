import { createContext, useSyncExternalStore } from "react"
import { isDrawn } from "../find/matches.ts"
import type { Store } from "../store.ts"
import type { Contents } from "./rows.ts"

/** The button the list is under. "menu" is the header's Menu, for when the others aren't drawn. */
export type ContentsPlace = "bar" | "header" | "menu"

/** How the panel was asked to open or close: by ⌘B or the palette, a button, or its own icon. */
export type PanelToggle = "key" | "button" | "icon"

export interface PanelState {
  readonly shown: boolean
  /** Whether there is room for it, so the contents open in it and not in the menu. */
  readonly fits: boolean
  readonly toggle: (by: PanelToggle) => void
}

/** Whether the panel shows, for what stands beside the runbook. */
export const PanelShownContext = createContext(false)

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
function showContents(store: ContentsMenuStore, contents: Contents | undefined): void {
  const place = (["bar", "header"] as const).find((each) => {
    const button = buttonAt(each)
    return button !== null && isDrawn(button)
  })
  const active = globalThis.document.activeElement
  const from = active instanceof HTMLElement && active !== document.body ? active : undefined
  openContents(store, contents, place ?? "menu", from)
}

/** Opens or closes the contents, in the panel or the menu. `at`: the button pressed. */
export function toggleContents(
  {
    contentsMenu,
    published,
  }: {
    readonly contentsMenu: ContentsMenuStore
    readonly published: Store<{
      readonly contents: Contents | undefined
      readonly contentsPanel: PanelState | undefined
    }>
  },
  at?: ContentsPlace,
): void {
  if (at === undefined && contentsMenu.get().place !== undefined)
    return closeContents(contentsMenu, true)
  const { contents, contentsPanel } = published.get()
  if (contentsPanel?.fits === true) contentsPanel.toggle(at === undefined ? "key" : "button")
  else if (at === undefined) showContents(contentsMenu, contents)
  else openContents(contentsMenu, contents, at)
}

export function useContentsOpen(
  store: ContentsMenuStore | undefined,
  place: ContentsPlace,
): boolean {
  const open = () => store?.get().place === place
  return useSyncExternalStore(store?.subscribe ?? NEVER, open, open)
}

export function useContentsPanel(
  published: Store<{ readonly contentsPanel: PanelState | undefined }> | undefined,
): PanelState | undefined {
  const panel = () => published?.get().contentsPanel
  return useSyncExternalStore(published?.subscribe ?? NEVER, panel, panel)
}

const NEVER = () => () => {}
