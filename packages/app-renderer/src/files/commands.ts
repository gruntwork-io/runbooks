import { PanelRight } from "lucide-react"
import type { CommandSource } from "../palette/commands.ts"
import type { FilesBadge } from "./badge.ts"

export interface GeneratedFilesShown {
  readonly shown: boolean
  readonly press: () => void
  readonly badge: FilesBadge | undefined
  readonly revealRunbook: () => void
}

export const filesCommands: CommandSource = ({ files }) =>
  files === undefined
    ? []
    : [
        {
          _tag: "Action",
          id: "toggleGeneratedFiles",
          group: "Navigate",
          label: files.shown ? "Hide Files" : "Show Files",
          icon: PanelRight,
          keywords: [
            "artifacts",
            "panel",
            "code",
            "output",
            "generated",
            files.shown ? "hide generated files" : "show generated files",
          ],
          run: files.press,
        },
      ]
