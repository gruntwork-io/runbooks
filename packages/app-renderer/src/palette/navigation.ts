/**
 * The open runbook's places, as the command palette moves to them: its
 * sections on screen, and its pages (`Navigation`). The runbook publishes
 * them to the window's commands while it is drawn (`usePublishedNavigation`).
 */
import { useContext, useEffect } from "react"
import { isDrawn } from "../find/matches.ts"
import type { PageMoves } from "../pages.tsx"
import type { Navigation } from "./commands.ts"
import type { Section } from "./sections.ts"
import { WindowCommandsContext } from "./windowCommands.ts"

/**
 * Whether the heading `id` names is drawn, by find in page's rule
 * (`isDrawn`), as today's palette leaves out a heading not shown
 * (CommandPalette.tsx, `collectHeadings`): one in an author's closed
 * `<details>`, or hidden any other way, is no place to jump to.
 */
function drawn(id: string): boolean {
  const heading = globalThis.document.getElementById(id)
  return heading === null || isDrawn(heading)
}

/**
 * The places of a runbook with `sections`, and the page moves `moves`,
 * when it has pages: the sections outside every page and on the page
 * shown, as only those show, that are drawn as the palette asks; a jump
 * scrolls to the heading, which is on the page shown.
 */
export function navigationOf(
  sections: ReadonlyArray<Section>,
  moves: PageMoves | undefined,
): Navigation {
  return {
    sections: () =>
      sections.filter(
        ({ id, page }) =>
          (moves === undefined || page === undefined || page === moves.shown) && drawn(id),
      ),
    jump: ({ id }) =>
      globalThis.document
        .getElementById(id)
        ?.scrollIntoView({ behavior: "smooth", block: "start" }),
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
