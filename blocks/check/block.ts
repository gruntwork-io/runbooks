/**
 * Check: runs a script that checks something, written in its `command` prop
 * or in the file its `path` names, and ends by the script's exit code: 0
 * passes, 2 is a warning, any other fails (`endWithExitCode`). It is a
 * script task (`@runbooks/core/domain/exec/scriptTask`), which says how the
 * script runs, as Command is; a Check differs from a Command only in its
 * words and its `warnMessage`.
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

const CheckProps = Schema.Struct({
  ...scriptProps,
  ...azureTenantsProp,
  /** Its messages (`messages`): the window's status line says each in its status. */
  successMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the block\'s status line says once the check exits 0, in place of "Done". Inline markdown.',
    }),
  ),
  warnMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the status line says once the check exits 2, a warning, in place of "Done, with warnings". Inline markdown.',
    }),
  ),
  failMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the status line says once the check exits with any other code, in place of "Failed:" and the exit code. Inline markdown.',
    }),
  ),
  runningMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the status line says while the check runs, in place of "Checking...". Inline markdown.',
    }),
  ),
}).check(oneScript)

/** Its props, which `scripts` names so that they, not the script task props it shares, are the block's. */
type CheckProps = typeof CheckProps.Type

export const check = defineTask({
  name: "Check",
  since: "0.1.0",
  class: "task",
  props: CheckProps,
  children: { kind: "markdown" },
  references: { repository: "repository" },
  // Nothing besides its script file, which the engine reads through `scripts`.
  runbookFiles: () => [],
  runbookFileNoun: SCRIPT_FILE_NOUN,
  scripts: (p: CheckProps): ReadonlyArray<ScriptSource<CheckProps>> => scriptSources(p),
  scriptLanguage: (_p, script) => scriptLanguage(script),
  timeLimit: scriptTimeLimit,
  exclusive: (p) => p.exclusive === true,
  provides: ["run", "env"],
  effects: ["process"],
  icon: "circle-question-mark",
  outputs: declaredOutputs,
  run: runScript,
  // The old app's wording: "Run this check:" for an inline one, "Run this check script:" for a file.
  instruction: (p, reads) =>
    scriptInstruction(p, reads, { inline: "Run this check:", file: "Run this check script:" }),
  // Today's button and running line. The frame's status line has no ellipsis, as Command's "Running" has none.
  // Its Reset is the one the window draws once a run has ended, as Command's is.
  labels: { run: "Check", running: "Checking", reset: "Reset" },
  shown: {
    props: ["successMessage", "warnMessage", "failMessage", "runningMessage"],
    markdown: ["successMessage", "warnMessage", "failMessage", "runningMessage"],
  },
  messages: {
    success: "successMessage",
    warning: "warnMessage",
    failure: "failMessage",
    running: "runningMessage",
  },
  reaches: azureTenantsNeeds,
  cosmetic: ["successMessage", "warnMessage", "failMessage", "runningMessage"],
})
