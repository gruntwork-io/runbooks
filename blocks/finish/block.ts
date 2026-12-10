/**
 * Finish: the end of a runbook. Its markdown children are the author's next
 * steps, and take no form of their own (`ownForm: false`): an `<Inputs>` in
 * them is a block of its own. Its first clean pass, or a person's mark that
 * it is done (`MarkDone`), finishes the session (`finishesSession`), so the
 * runbook's next open starts a new one; a warning does not. It is a script
 * task (`@runbooks/core/domain/exec/scriptTask`), as Command and Check are.
 */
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

/** At most one of `command` and `path`: a Finish with neither has no final check. */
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

/** Its props, which `scripts` names so that they, not the script task props it shares, are the block's. */
type FinishProps = typeof FinishProps.Type

export const finish = defineTask({
  name: "Finish",
  since: "0.28.0",
  class: "task",
  props: FinishProps,
  children: { kind: "markdown", ownForm: false },
  references: { repository: "repository" },
  // Nothing besides its script file, which the engine reads through `scripts`.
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
  // A Finish with no final check has nothing to say to run.
  instruction: (p, reads) =>
    hasFinalCheck(p)
      ? scriptInstruction(p, reads, {
          inline: "Run this final check:",
          file: "Run this final check script:",
        })
      : [],
  // The frame's status line has no ellipsis, as Check's "Checking" has none.
  // A Finish with no final check names a Reset: once it is done it has no Finish to press again.
  // With a final check, Finish runs it again.
  labels: (p) => ({
    run: "Finish",
    running: "Running the final check",
    ...(hasFinalCheck(p) ? {} : { reset: "Reset" }),
  }),
  finishesSession: true,
  // A Finish with no final check stays done once it passed: a run again would do nothing.
  staysDone: (p) => !hasFinalCheck(p),
  shown: {
    props: ["successMessage", "warnMessage", "failMessage", "runningMessage"],
    markdown: ["successMessage", "warnMessage", "failMessage", "runningMessage"],
  },
  // Not its successMessage, which its view draws with its next steps.
  messages: { warning: "warnMessage", failure: "failMessage", running: "runningMessage" },
  cosmetic: ["title", "successMessage", "warnMessage", "failMessage", "runningMessage"],
})
