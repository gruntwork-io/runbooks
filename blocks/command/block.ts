/**
 * Command: runs a script, written in its `command` prop or in the file its
 * `path` names, and ends by the script's exit code. It is a script task
 * (`@runbooks/core/domain/exec/scriptTask`), which says how the script runs.
 */
import { Schema } from "effect"
import { defineTask } from "@runbooks/blocks-core/contract"
import {
  declaredOutputs,
  oneScript,
  runScript,
  scriptFiles,
  scriptInstruction,
  scriptLanguage,
  scriptProps,
  scriptSources,
  scriptTimeLimit,
} from "@runbooks/core/domain/exec/scriptTask"

const CommandProps = Schema.Struct({
  ...scriptProps,
  /** Shown by the view. */
  successMessage: Schema.optionalKey(Schema.String),
  failMessage: Schema.optionalKey(Schema.String),
  runningMessage: Schema.optionalKey(Schema.String),
}).check(oneScript)

export const command = defineTask({
  name: "Command",
  since: "0.1.0",
  class: "task",
  props: CommandProps,
  children: { kind: "markdown" },
  references: { repository: "repository" },
  runbookFiles: scriptFiles,
  scripts: scriptSources,
  scriptLanguage: (_p, script) => scriptLanguage(script),
  timeLimit: scriptTimeLimit,
  exclusive: (p) => p.exclusive === true,
  provides: ["run", "env"],
  effects: ["process"],
  outputs: declaredOutputs,
  run: runScript,
  // The old app's wording: "Run this command:" for an inline one, "Run this script:" for a file.
  instruction: (p, reads) =>
    scriptInstruction(p, reads, { inline: "Run this command:", file: "Run this script:" }),
  plugins: [],
})
