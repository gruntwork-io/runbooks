import type { CommandName } from "./contract.ts"

/**
 * What the entry point needs of the command that runs, to end the process
 * on a second Ctrl-C or SIGTERM, which no finalizer outlives.
 */
export interface AtOnce {
  /** The command that runs, set as it starts: what the entry point says it stopped. */
  command: CommandName | undefined
  /** The folder the command opens runbooks in and each running test case's folder, which it removes as it ends. The entry point removes those still there. */
  readonly folders: Set<string>
}
