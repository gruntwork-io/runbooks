/**
 * The files package's palette command, as today's has it
 * (web/src/components/layout/CommandPalette.tsx): "Show generated files"
 * or "Hide generated files", under Navigate while a runbook is open,
 * whichever the layout calls for. From 1250px wide it shows or hides the
 * Files panel beside the runbook; narrower, it shows the files in place
 * of the runbook, or the runbook back, as the Code and Markdown toggle
 * does (filesPanel.tsx). The palette's moves to a place in the runbook
 * bring it back first (`revealRunbook`).
 */
import { Code } from "lucide-react"
import type { CommandSource } from "../palette/commands.ts"

/** The shown runbook's generated files, which its Files split publishes (`usePublished`). */
export interface GeneratedFilesShown {
  /** Whether the files are on screen in the window's layout now. */
  readonly shown: boolean
  /** Shows them when they aren't, and hides them when they are. */
  readonly toggle: () => void
  /**
   * Brings the runbook back into view, and returns once it is on screen:
   * narrow, the Code toggle shows the files in its place, and this is
   * Markdown's; wide, the runbook stays in view. Go to a page and Jump to
   * section call it first (palette/commands.ts), as today's palette calls
   * `onRevealRunbook`.
   */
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
