import { createContext, useSyncExternalStore } from "react"
import type { Store } from "../store.ts"

export type ContentsPlace = "bar" | "header" | "files"

export type PanelStands = "beside" | "over" | "away"

export type PanelAsked = "key" | "press"

export interface PanelState {
  readonly stands: PanelStands
  /** Goes into it where it is open already. */
  readonly open: (by: PanelAsked) => void
  readonly close: (by: PanelAsked) => void
}

/** What a press on a button does to the panel, which it never closes. */
export const contentsWay = (panel: PanelState | undefined): "Show" | "Go to" =>
  panel === undefined || panel.stands === "away" ? "Show" : "Go to"

/** None where the runbook has no list. */
export const PanelStandsContext = createContext<PanelStands | undefined>(undefined)

export const buttonAt = (place: ContentsPlace): HTMLElement | null =>
  globalThis.document.querySelector<HTMLElement>(`[data-contents="${place}"]`)

export const inFoot = (element: Element | null): boolean =>
  element?.closest(".contents-foot") != null

export const liesOverThePage = (): boolean =>
  globalThis.document.querySelector(".contents-panel[data-over]") !== null

export function toggleContents(panel: PanelState | undefined): void {
  if (panel?.stands === "away") panel.open("key")
  else panel?.close("key")
}

export function useContentsPanel(
  published: Store<{ readonly contentsPanel: PanelState | undefined }> | undefined,
): PanelState | undefined {
  const panel = () => published?.get().contentsPanel
  return useSyncExternalStore(published?.subscribe ?? NEVER, panel, panel)
}

const NEVER = () => () => {}
