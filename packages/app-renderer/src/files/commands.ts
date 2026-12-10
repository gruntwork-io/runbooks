import { Code } from "lucide-react"
import type { CommandSource } from "../palette/commands.ts"

export interface GeneratedFilesShown {
  readonly shown: boolean
  readonly toggle: () => void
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
          label: files.shown ? "Hide generated files" : "Show generated files",
          icon: Code,
          keywords: ["artifacts", "panel", "code", "output"],
          run: files.toggle,
        },
      ]
