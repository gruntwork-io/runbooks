import type { DocumentView } from "@runbooks/core/protocol"
import { frameId, type Pages } from "../blockLink.tsx"
import { pageOf } from "../byClass.ts"
import type { PageMoves } from "../pages.tsx"
import { landOnHeading } from "../step.ts"
import type { Navigation } from "./commands.ts"
import type { Section, Sections } from "./sections.ts"

export function navigationOf(
  sections: ReadonlyArray<Section>,
  moves: PageMoves | undefined,
  pages: Pages,
  { blocks }: Pick<DocumentView, "blocks">,
  spots: Sections["blocks"],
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
    blockAt: (index) => {
      const block = blocks[index]
      // Only a step's frame and a chapter's are found by their index.
      const byId = block?.step === false && block.id !== undefined && pageOf(block) === undefined
      return { target: byId ? frameId(block.id) : index, ...spots.get(index) }
    },
  }
  return navigation
}
