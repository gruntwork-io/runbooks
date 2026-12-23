import type { Pages } from "../blockLink.tsx"
import { isDrawn } from "../find/matches.ts"
import { foldedAround } from "../introduction.tsx"
import { tellJumped } from "../jumps.ts"
import type { PageMoves } from "../pages.tsx"
import type { Navigation } from "./commands.ts"
import type { Section } from "./sections.ts"

function drawn(id: string): boolean {
  const heading = globalThis.document.getElementById(id)
  if (heading === null) return true
  if (foldedAround(heading) === null) return isDrawn(heading)
  // A jump opens the introduction, but no closed part in it.
  return heading.closest("details:not([open]) > :not(summary)") === null
}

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
      if (!pages.show(id, "start", false))
        heading.scrollIntoView({ behavior: "smooth", block: "start" })
      tellJumped(heading)
    },
    pages: moves,
    showHidden: pages.show,
  }
}
