import { Schema } from "effect"
import { CheckFindings } from "./results.ts"
import { ToolListYaml } from "./toolList.ts"

export const prerequisitesShape = {
  class: "task",
  props: Schema.Struct({
    yaml: ToolListYaml,
    successMessage: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'What the result line says once every tool is found, in place of "The tools this runbook needs are installed.". Inline markdown.',
      }),
    ),
    warnMessage: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'How the result line begins once only optional tools didn\'t pass, in place of "You can go on.". The names of those tools follow it. Inline markdown.',
      }),
    ),
    failMessage: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "How the result line begins once a required tool didn't pass, in place of \"Fix these, then check again:\". The names of the tools follow it. It doesn't show when the check is stopped or can't run. Inline markdown.",
      }),
    ),
    runningMessage: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'What the result line says while the check runs, in place of "Checking the tools…". Inline markdown.',
      }),
    ),
  }),
  findings: CheckFindings,
} as const
