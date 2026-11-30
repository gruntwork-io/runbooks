/**
 * The open runbook's places, as the command palette moves to them: its
 * sections on screen, and its pages (`Navigation`). The runbook publishes
 * them to the window's commands while it is drawn (`usePublishedNavigation`).
 */
import { useContext, useEffect } from "react"
import type { Pages } from "../blockLink.tsx"
import type { PageMoves } from "../pages.tsx"
import type { Navigation } from "./commands.ts"
import type { Section } from "./sections.ts"
import { WindowCommandsContext } from "./windowCommands.ts"

/**
 * The places of a runbook with `sections`, and pages as `pages` has them:
 * the sections outside every page and on the page shown, as only those
 * show; a jump scrolls to the heading, showing its page first if it is
 * hidden (`Pages.show`).
 */
export function navigationOf(
  sections: ReadonlyArray<Section>,
  pages: { readonly pages: Pages; readonly moves: PageMoves | undefined },
): Navigation {
  const { moves } = pages
  return {
    sections: sections.filter(
      ({ page }) => moves === undefined || page === undefined || page === moves.shown,
    ),
    jump: ({ id }) => {
      if (pages.pages.show(id, "start")) return
      globalThis.document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })
    },
    pages: moves,
  }
}

/** Publishes the runbook's places to the window's commands, if there are any, while mounted. */
export function usePublishedNavigation(navigation: Navigation): void {
  const commands = useContext(WindowCommandsContext)
  useEffect(() => {
    commands?.setNavigation(navigation)
  }, [commands, navigation])
  useEffect(() => () => commands?.setNavigation(undefined), [commands])
}
