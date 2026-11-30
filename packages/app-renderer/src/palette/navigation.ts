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
 * Whether the heading `id` names is laid out, as today's palette asks
 * (CommandPalette.tsx, `collectHeadings`): one in an author's closed
 * `<details>`, or hidden any other way, has no box, and a jump to it
 * would scroll to nothing. Only while the runbook itself is laid out, as
 * today's: a runbook not laid out (jsdom) says nothing of any heading.
 */
function laidOut(id: string): boolean {
  const heading = globalThis.document.getElementById(id)
  const runbook = heading?.closest(".runbook-body")
  if (heading == null || runbook == null || runbook.getClientRects().length === 0) return true
  return heading.getClientRects().length > 0
}

/**
 * The places of a runbook with `sections`, and pages as `pages` has them:
 * the sections outside every page and on the page shown, as only those
 * show, that are laid out as the palette asks; a jump scrolls to the
 * heading, showing its page first if it is hidden (`Pages.show`).
 */
export function navigationOf(
  sections: ReadonlyArray<Section>,
  pages: { readonly pages: Pages; readonly moves: PageMoves | undefined },
): Navigation {
  const { moves } = pages
  return {
    sections: () =>
      sections.filter(
        ({ id, page }) =>
          (moves === undefined || page === undefined || page === moves.shown) && laidOut(id),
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
