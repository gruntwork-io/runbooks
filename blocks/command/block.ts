/**
 * Command: runs a script, written in its `command` prop or in the file its
 * `path` names, and ends by the script's exit code. It is a script task
 * (`@runbooks/core/domain/exec/scriptTask`), which says how the script runs.
 */
import { Schema } from "effect"
import { defineTask, type ScriptSource } from "@runbooks/blocks-core/contract"
import {
  azureTenantsNeeds,
  azureTenantsProp,
  declaredOutputs,
  oneScript,
  runScript,
  SCRIPT_FILE_NOUN,
  scriptInstruction,
  scriptLanguage,
  scriptProps,
  scriptSources,
  scriptTimeLimit,
} from "@runbooks/core/domain/exec/scriptTask"

const CommandProps = Schema.Struct({
  ...scriptProps,
  ...azureTenantsProp,
  /** Its messages (`messages`): the window's status line says each in its status. */
  successMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the block\'s status line says once the script exits 0, in place of "Done". Inline markdown.',
    }),
  ),
  failMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the status line says once the script exits with any code but 0 or 2, in place of "Failed:" and the exit code. Inline markdown.',
    }),
  ),
  runningMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the status line says while the script runs, in place of "Running...". Inline markdown.',
    }),
  ),
}).check(oneScript)

/** Its props, which `scripts` names so that they, not the script task props it shares, are the block's. */
type CommandProps = typeof CommandProps.Type

export const command = defineTask({
  name: "Command",
  since: "0.1.0",
  class: "task",
  props: CommandProps,
  children: { kind: "markdown" },
  references: { repository: "repository" },
  // Nothing besides its script file, which the engine reads through `scripts`.
  runbookFiles: () => [],
  runbookFileNoun: SCRIPT_FILE_NOUN,
  scripts: (p: CommandProps): ReadonlyArray<ScriptSource<CommandProps>> => scriptSources(p),
  scriptLanguage: (_p, script) => scriptLanguage(script),
  timeLimit: scriptTimeLimit,
  exclusive: (p) => p.exclusive === true,
  provides: ["run", "env"],
  effects: ["process"],
  icon: "square-terminal",
  outputs: declaredOutputs,
  run: runScript,
  // The old app's wording: "Run this command:" for an inline one, "Run this script:" for a file.
  instruction: (p, reads) =>
    scriptInstruction(p, reads, { inline: "Run this command:", file: "Run this script:" }),
  // Run and Running, as the frame says them for a block with no words, and the Reset the window
  // draws once a run has ended: a task offers one only where its block names it.
  labels: { run: "Run", running: "Running", reset: "Reset" },
  shown: {
    props: ["successMessage", "failMessage", "runningMessage"],
    markdown: ["successMessage", "failMessage", "runningMessage"],
  },
  messages: { success: "successMessage", failure: "failMessage", running: "runningMessage" },
  reaches: azureTenantsNeeds,
  cosmetic: ["successMessage", "failMessage", "runningMessage"],
})
