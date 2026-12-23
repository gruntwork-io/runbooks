import { PanelRight } from "lucide-react"
import { useSyncExternalStore } from "react"
import { usePassesFocusOn } from "../headerFocus.ts"
import type { WindowCommands } from "../palette/windowCommands.ts"
import { Tipped } from "../progress.tsx"
import { badgeNumber, filesWords } from "./badge.ts"
import type { GeneratedFilesShown } from "./commands.ts"

export function FilesButton({ commands }: { readonly commands: WindowCommands }) {
  const { files } = useSyncExternalStore(commands.published.subscribe, commands.published.get)
  return files === undefined ? null : <Button files={files} />
}

function Button({ files }: { readonly files: GeneratedFilesShown }) {
  const button = usePassesFocusOn(".header-files")
  const { shown, badge, press } = files
  const words = filesWords(shown, badge)
  return (
    <Tipped tip={words}>
      <button
        ref={button}
        type="button"
        className="header-files"
        data-shown={shown ? "" : undefined}
        aria-label={words}
        onClick={press}
      >
        <PanelRight aria-hidden />
        <span className="header-files-word">Files</span>
        {badge === undefined ? null : (
          <span className="header-files-badge" data-tone={badge.tone} aria-hidden>
            {badgeNumber(badge)}
          </span>
        )}
      </button>
    </Tipped>
  )
}
