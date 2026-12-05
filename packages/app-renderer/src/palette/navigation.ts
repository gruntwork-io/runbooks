/**
 * The open runbook's places, as the command palette moves to them: its
 * sections on screen, and its pages (`Navigation`). The runbook publishes
 * them to the window's commands while it is drawn (`usePublished`).
 */
import type { Pages } from "../blockLink.tsx"
import { isDrawn } from "../find/matches.ts"
import { tellJumped } from "../jumps.ts"
import type { PageMoves } from "../pages.tsx"
import type { Navigation } from "./commands.ts"
import type { Section } from "./sections.ts"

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
 * scrolls to the heading, which is on the page shown, and tells the window
 * it jumped there (`tellJumped`). `pages` is what a link sees of its pages.
 */
export function navigationOf(
  sections: ReadonlyArray<Section>,
  moves: PageMoves | undefined,
  pages: Pages,
): Navigation {
  return {
    sections: () =>
      sections.filter(
        ({ id, page }) =>
          (moves === undefined || page === undefined || page === moves.shown) && drawn(id),
      ),
    jump: ({ id }) => {
      const heading = globalThis.document.getElementById(id)
      if (heading === null) return
      heading.scrollIntoView({ behavior: "smooth", block: "start" })
      tellJumped(heading)
    },
    pages: moves,
    showHidden: pages.show,
  }
}
