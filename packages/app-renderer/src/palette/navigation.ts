import type { Pages } from "../blockLink.tsx"
import type { PageMoves } from "../pages.tsx"
import { landOnHeading } from "../step.ts"
import type { Navigation } from "./commands.ts"
import type { Section } from "./sections.ts"

export function navigationOf(
  sections: ReadonlyArray<Section>,
  moves: PageMoves | undefined,
  pages: Pages,
): Navigation {
  const navigation: Navigation = {
    sections: () =>
      sections.filter(
        ({ page }) => moves === undefined || page === undefined || page === moves.shown,
      ),
    // The command that jumps has brought the runbook back already.
    jump: (section) => landOnHeading({ files: undefined, navigation }, section),
    pages: moves,
    showHidden: pages.show,
  }
  return navigation
}
