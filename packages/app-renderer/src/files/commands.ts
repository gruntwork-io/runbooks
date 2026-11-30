/**
 * The files package's palette command, as today's has it
 * (web/src/components/layout/CommandPalette.tsx): "Show generated files"
 * or "Hide generated files", under Navigate while a runbook is open,
 * whichever the layout calls for. From 1250px wide it shows or hides the
 * Files panel beside the runbook; narrower, it shows the files in place
 * of the runbook, or the runbook back, as the Code and Markdown toggle
 * does (filesPanel.tsx).
 */
import { Code } from "lucide-react"
import type { CommandSource } from "../palette/commands.ts"

/** The shown runbook's generated files, which its Files split publishes (`usePublished`). */
export interface GeneratedFilesShown {
  /** Whether the files are on screen in the window's layout now. */
  readonly shown: boolean
  /** Shows them when they aren't, and hides them when they are. */
  readonly toggle: () => void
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
