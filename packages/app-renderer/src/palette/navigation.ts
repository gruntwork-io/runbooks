import type { Pages } from "../blockLink.tsx"
import { isDrawn } from "../find/matches.ts"
import { tellJumped } from "../jumps.ts"
import type { PageMoves } from "../pages.tsx"
import type { Navigation } from "./commands.ts"
import type { Section } from "./sections.ts"

function drawn(id: string): boolean {
  const heading = globalThis.document.getElementById(id)
  return heading === null || isDrawn(heading)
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
      heading.scrollIntoView({ behavior: "smooth", block: "start" })
      tellJumped(heading)
    },
    pages: moves,
    showHidden: pages.show,
  }
}
