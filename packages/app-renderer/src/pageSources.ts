/**
 * The window's command sources, as the page gives them (main.tsx): every
 * package's (`COMMAND_SOURCES`), then those of the page's two dialogs of
 * the app's settings, which show over the window, in the order the Header
 * menu lists them, Custom CA Certificate… then AI Agent Access…, then the
 * palette's version row, last under Help.
 */
import { agentAccessCommands } from "./agentAccess/agentAccess.tsx"
import type { AgentAccessControl } from "./agentAccess/control.ts"
import { COMMAND_SOURCES, type CommandSource } from "./palette/commands.ts"
import { versionCommands } from "./system/commands.ts"
import { customCaCommands, type DialogOpener } from "./system/customCaDialog.tsx"

export const pageSources = (page: {
  /** Opens the Custom CA Certificate dialog. */
  readonly customCa: DialogOpener
  /** The AI Agent Access dialog's. */
  readonly agentAccess: AgentAccessControl
  /** The app's version, which the page is built with. */
  readonly version: string
}): ReadonlyArray<CommandSource> => [
  ...COMMAND_SOURCES,
  customCaCommands(page.customCa),
  agentAccessCommands(page.agentAccess),
  versionCommands(page.version),
]
