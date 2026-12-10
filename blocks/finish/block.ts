import { Schema, Stream } from "effect"
import { defineTask, requiredTitle, type ScriptSource } from "@runbooks/blocks-core/contract"
import {
  declaredOutputs,
  runScript,
  SCRIPT_FILE_NOUN,
  scriptInstruction,
  scriptLanguage,
  scriptProps,
  type ScriptProps,
  scriptSources,
  scriptTimeLimit,
} from "@runbooks/core/domain/exec/scriptTask"

const atMostOneScript = Schema.makeFilter((p: ScriptProps) =>
  p.command !== undefined && p.path !== undefined
    ? { path: ["path"], issue: "set `command` or `path`, not both" }
    : undefined,
)

const hasFinalCheck = (p: ScriptProps): boolean => p.command !== undefined || p.path !== undefined

const FinishProps = Schema.Struct({
  ...scriptProps,
  title: requiredTitle('name it, such as title="Finish this runbook"'),
  successMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the block says above the next steps once the runbook is finished, in place of "You finished this runbook!". Inline markdown.',
    }),
  ),
  warnMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the block\'s status line says once the final check exits 2, in place of "Done, with warnings". Inline markdown.',
    }),
  ),
  failMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the status line says once the final check exits with any other code, in place of "Failed:" and the exit code. A check that is stopped, runs past `timeoutMs` or fails before its script starts says what happened in Runbooks\' words. Inline markdown.',
    }),
  ),
  runningMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the status line says while the final check runs, in place of "Running the final check...". Inline markdown.',
    }),
  ),
}).check(atMostOneScript)

type FinishProps = typeof FinishProps.Type

export const finish = defineTask({
  name: "Finish",
  since: "0.28.0",
  class: "task",
  props: FinishProps,
  children: { kind: "markdown", ownForm: false },
  references: { repository: "repository" },
  runbookFiles: () => [],
  runbookFileNoun: SCRIPT_FILE_NOUN,
  scripts: (p: FinishProps): ReadonlyArray<ScriptSource<FinishProps>> => scriptSources(p),
  scriptLanguage: (_p, script) => scriptLanguage(script),
  timeLimit: scriptTimeLimit,
  exclusive: (p) => p.exclusive === true,
  provides: ["run", "env"],
  effects: ["process"],
  icon: "flag",
  outputs: declaredOutputs,
  run: (p, input) => (hasFinalCheck(p) ? runScript(p, input) : Stream.empty),
  instruction: (p, reads) =>
    hasFinalCheck(p)
      ? scriptInstruction(p, reads, {
          inline: "Run this final check:",
          file: "Run this final check script:",
        })
      : [],
  // The running label has no ellipsis: the frame adds none to its status line.
  labels: (p) => ({
    run: "Finish",
    running: "Running the final check",
    ...(hasFinalCheck(p) ? {} : { reset: "Reset" }),
  }),
  finishesSession: true,
  staysDone: (p) => !hasFinalCheck(p),
  shown: {
    props: ["successMessage", "warnMessage", "failMessage", "runningMessage"],
    markdown: ["successMessage", "warnMessage", "failMessage", "runningMessage"],
  },
  messages: { warning: "warnMessage", failure: "failMessage", running: "runningMessage" },
  cosmetic: ["title", "successMessage", "warnMessage", "failMessage", "runningMessage"],
})
