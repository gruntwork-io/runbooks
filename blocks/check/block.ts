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

type CheckProps = typeof CheckProps.Type

export const check = defineTask({
  name: "Check",
  since: "0.1.0",
  class: "task",
  props: CheckProps,
  children: { kind: "markdown" },
  references: { repository: "repository" },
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
  instruction: (p, reads) =>
    scriptInstruction(p, reads, { inline: "Run this check:", file: "Run this check script:" }),
  // The running label has no ellipsis: the frame adds none to its status line.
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
