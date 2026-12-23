import type { DocumentView } from "@runbooks/core/protocol"
import { frameId, type Pages } from "../blockLink.tsx"
import { pageOf } from "../byClass.ts"
import type { PageMoves } from "../pages.tsx"
import type { Navigation } from "./commands.ts"
import type { Sections } from "./sections.ts"

export function navigationOf(
  moves: PageMoves | undefined,
  pages: Pages,
  { blocks }: Pick<DocumentView, "blocks">,
  spots: Sections["blocks"],
): Navigation {
  return {
    pages: moves,
    showHidden: pages.show,
    blockAt: (index) => {
      const block = blocks[index]
      // Only a step's frame and a chapter's are found by their index.
      const byId = block?.step === false && block.id !== undefined && pageOf(block) === undefined
      return { target: byId ? frameId(block.id) : index, ...spots.get(index) }
    },
  }
}
