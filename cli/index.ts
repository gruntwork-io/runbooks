/**
 * CLI entry point for the runbooks test runner and MCP server.
 * Standalone Node.js binary that reuses src/ modules directly (no IPC, no Electron).
 */
import { Command } from "commander"
import { registerTestCommand } from "./commands/test.ts"
import { registerMcpCommand } from "./commands/mcp.ts"
import { RUNBOOKS_VERSION } from "../src/runbooks-version.ts"
import { interruptAll } from "./runtime.ts"

// The spawner starts each child in its own process group, so a Ctrl-C at the
// terminal reaches only this process. Interrupting the running effects kills
// each child's group before the CLI exits.
for (const [signal, exitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.once(signal, () => {
    void interruptAll().finally(() => process.exit(exitCode))
  })
}

const program = new Command()

program.name("runbooks-cli").description("Gruntwork Runbooks CLI tools").version(RUNBOOKS_VERSION)

registerTestCommand(program)
registerMcpCommand(program)

await program.parseAsync()
