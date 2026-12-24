import { PanelLeftOpen } from "lucide-react"
import { useContext } from "react"
import { WindowCommandsContext } from "../palette/windowCommands.ts"
import { contentsTip } from "./contentsButtons.tsx"
import { PanelStandsContext } from "./open.ts"

/** Where the panel would be, while it isn't. It stays under the panel, for the focus to go back to. */
export function ContentsIcon() {
  const commands = useContext(WindowCommandsContext)
  const stands = useContext(PanelStandsContext)
  if (stands === undefined || stands === "beside") return null
  return (
    <button
      type="button"
      className="contents-show"
      hidden={stands === "over"}
      title={contentsTip(false)}
      aria-label="Show contents"
      onClick={() => commands?.published.get().contentsPanel?.open("press")}
    >
      <PanelLeftOpen aria-hidden />
    </button>
  )
}
