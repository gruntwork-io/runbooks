/**
 * Admonition: a callout box for a note, info, a warning or a danger, which
 * its view draws (`View.tsx`). A display block: it gives the runbook
 * nothing, is never a progress step, and the session saves nothing of it.
 *
 * - `type` is one of the four, and every Admonition sets it.
 * - Its `title` and `description` are its own props as well as the shared
 *   ones, since its view draws all of it (the frame's `drawsItself`).
 *   They are inline markdown (`markdown`), as today's app draws them; its
 *   `confirmationText` is plain text. A description takes the place of
 *   the markdown written inside it, as today's.
 * - It takes `inputsId`, and the engine fills its props from the forms
 *   that names and other blocks' outputs, as a display block's (the block
 *   contract's Filling), a filled value text in its markdown.
 * - `closable` adds a close button, and `confirmationText` a button that
 *   disables itself once pressed. Either fades it out over a second, and
 *   it stays hidden until the runbook is drawn again.
 * - `allowPermanentHide` adds "Don't show me this again" under the
 *   confirmation, which hides it for good under `storageKey`, in its own
 *   runbook only (the view's `hidden`). The two go together, with
 *   `confirmationText`: each without the others would do nothing, so it is
 *   a configuration error.
 */
import { Schema } from "effect"
import { defineDisplay } from "@runbooks/blocks-core/contract"
import { HIDDEN_LIMITS, HiddenKey } from "@runbooks/core/protocol"

/** The kinds of callout, each drawn in its own colors. */
export const AdmonitionType = Schema.Literals(["note", "info", "warning", "danger"])
export type AdmonitionType = typeof AdmonitionType.Type

const AdmonitionProps = Schema.Struct({
  type: AdmonitionType.annotate({
    description: "The kind of callout, each drawn in its own colors, with its own icon.",
  }),
  /** The callout's heading. Absent or empty: the type's name, as "Warning". */
  title: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'The callout\'s heading, in inline markdown. Without one, or with an empty one, it is the type\'s name: "Note", "Info", "Warning" or "Danger". It can read inputs and outputs, as `{{ .inputs.name }}`.',
    }),
  ),
  /** Its message, shown in place of the markdown written inside it. */
  description: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The message, in inline markdown, shown in place of the markdown written inside the block. It can read inputs and outputs, as `title` can.",
    }),
  ),
  closable: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the callout has a close button, which fades it out over a second. It stays hidden until the runbook is shown again.",
      default: false,
    }),
  ),
  /** The label of a button that dismisses it. */
  confirmationText: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "The label of a button that hides the callout once pressed, as plain text: markdown in it isn't formatted. It stays hidden until the runbook is shown again.",
    }),
  ),
  allowPermanentHide: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Whether a "Don\'t show me this again" box shows under the `confirmationText` button. Ticked when the button is pressed, it hides the callout for good in this runbook, under `storageKey`. It needs both.',
      default: false,
    }),
  ),
  /** The name its hide is kept under, within its runbook. */
  storageKey: Schema.optionalKey(
    HiddenKey.annotate({
      description: `The name the hide is kept under, up to ${HIDDEN_LIMITS.keyLength} characters: within a runbook, callouts with the same key hide together. It needs \`allowPermanentHide\`.`,
    }),
  ),
}).check(
  Schema.makeFilter((p) => {
    const issues: Array<{ readonly path: ReadonlyArray<string>; readonly issue: string }> = []
    if (p.allowPermanentHide === true) {
      if (p.confirmationText === undefined)
        issues.push({
          path: ["allowPermanentHide"],
          issue:
            'it needs `confirmationText`: its "Don\'t show me this again" box is under that button',
        })
      if (p.storageKey === undefined)
        issues.push({
          path: ["allowPermanentHide"],
          issue:
            'it needs `storageKey`, the name the hide is kept under, such as storageKey="welcome"',
        })
    } else if (p.storageKey !== undefined)
      issues.push({
        path: ["storageKey"],
        issue: "it names a hide, so it does nothing without allowPermanentHide={true}",
      })
    return issues
  }),
)
export type AdmonitionProps = typeof AdmonitionProps.Type

export const admonition = defineDisplay({
  name: "Admonition",
  since: "0.1.0",
  class: "display",
  props: AdmonitionProps,
  children: { kind: "markdown" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  markdown: ["title", "description"],
})
