import { Schema } from "effect"
import { defineTask } from "@runbooks/blocks-core/contract"
import {
  declaredOutputs,
  oneScript,
  runScript,
  scriptInstruction,
  scriptProps,
  scripts,
  scriptTimeLimit,
} from "@runbooks/core/domain/exec/scriptTask"

const CheckProps = Schema.Struct({
  ...scriptProps,
  successMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the line under the buttons says once the check exits 0, in place of "Done". Inline markdown.',
    }),
  ),
  warnMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the line under the buttons says once the check exits 2, a warning, in place of "Done. You can go on, but read the log first: the script gave a warning.". Inline markdown.',
    }),
  ),
  failMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the line under the buttons says once the check exits with any other code, in place of "Failed:" and the exit code. Inline markdown.',
    }),
  ),
  runningMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the line under the buttons says while the check runs, in place of "Checking…". Inline markdown.',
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
  scripts,
  timeLimit: scriptTimeLimit,
  provides: ["env"],
  effects: ["process"],
  icon: "circle-question-mark",
  outputsProp: () => "outputs",
  outputs: declaredOutputs,
  run: runScript,
  instruction: (p, reads) =>
    scriptInstruction(p, reads, { inline: "Run this check:", file: "Run this check script:" }),
  labels: () => ({ run: "Check", running: "Checking", reset: "Reset" }),
  messages: {
    success: "successMessage",
    warning: "warnMessage",
    failure: "failMessage",
    running: "runningMessage",
  },
})
