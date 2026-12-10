import { agentAccessCommands } from "./agentAccess/agentAccess.tsx"
import type { AgentAccessControl } from "./agentAccess/control.ts"
import { COMMAND_SOURCES, type CommandSource } from "./palette/commands.ts"
import { versionCommands } from "./system/commands.ts"
import { customCaCommands, type DialogOpener } from "./system/customCaDialog.tsx"

export const pageSources = (page: {
  readonly customCa: DialogOpener
  readonly agentAccess: AgentAccessControl
  readonly version: string
}): ReadonlyArray<CommandSource> => [
  ...COMMAND_SOURCES,
  customCaCommands(page.customCa),
  agentAccessCommands(page.agentAccess),
  versionCommands(page.version),
]
