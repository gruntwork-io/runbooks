import type { CommandName } from "./contract.ts"

// No finalizer outlives a second Ctrl-C or SIGTERM, so the entry point removes these folders itself.
export interface AtOnce {
  command: CommandName | undefined
  readonly folders: Set<string>
}
