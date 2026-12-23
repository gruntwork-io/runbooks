import { Schema } from "effect"

export const finishShape = {
  class: "task",
  props: Schema.Struct({
    successMessage: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'What the block says above the next steps once the runbook is finished, in place of "You finished this runbook!". Inline markdown.',
      }),
    ),
  }),
} as const
