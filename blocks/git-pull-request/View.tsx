/**
 * GitPullRequest's view: what its block's lookup (`lookup.ts`) gives its
 * form, drawn through the frame's slot for the form's field.
 *
 * Labels: once its block can run (it is not waiting, and not
 * misconfigured), and the window is not in instruction mode, which asks for
 * no trust and so lists nothing, it asks for the repository's labels, once,
 * and again when its block has waited and is ready again, as for a clone
 * made again. The form's Labels field is
 *
 * - while the answer is on its way, the box to type in, still usable, with
 *   "Loading labels..." in it;
 * - with names, a dropdown of them, "Select labels..." on it, and a note
 *   when the repository has more than the most listed;
 * - with none, no field at all, unless a label is chosen already (a
 *   `prefilledPullRequestLabels`): nothing is sent that the person can't see;
 * - when the lookup failed, the box to type in and the failure with Try
 *   again;
 * - where the lookup has nothing to ask the provider with (no `gitAuthId`,
 *   another provider's login, no repository or origin), the box to type in
 *   and nothing more, but for a token that is for another host, which says
 *   so in the run's words.
 *
 * The names, the provider's words and the run's are the repository's and the
 * host's, so each is drawn as the frame draws one line (`ViewProps.oneLine`),
 * its invisible characters marked.
 */
import { Info } from "lucide-react"
import { type ReactNode, useState } from "react"
import { type BlockStatus } from "@runbooks/blocks-core/status"
import { Button } from "@runbooks/ui/button"
import { LabelsReply, MAX_LABELS, type PullRequestAsk } from "./asks.ts"
import { type Lookup, useReply } from "./useLookup.ts"

/** What the box says while the labels are on their way, and when they are a dropdown. */
const LOADING = "Loading labels..."
const SELECT = "Select labels..."

/** What it asks for: the repository's labels. */
const LABELS: PullRequestAsk = { _tag: "Labels" }

/** The view's own note under a field: a muted line with an icon, then what it says and its action. */
function Note({ children, action }: { readonly children: ReactNode; readonly action?: ReactNode }) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <Info aria-hidden="true" className="size-3.5 shrink-0" />
      <span>{children}</span>
      {action}
    </div>
  )
}

export function GitPullRequestView({
  status,
  instructionMode,
  oneLine,
  lookup,
  slot,
}: {
  readonly status: BlockStatus | undefined
  /** Whether the window is in instruction mode: `ViewProps.instructionMode`. */
  readonly instructionMode: boolean
  /** The frame's drawing of one line of text (`ViewProps.oneLine`). */
  readonly oneLine: (text: string) => ReactNode
  /** Asks the block's lookup (`ViewProps.lookup`). */
  readonly lookup: Lookup
  /** Draws in the block's own form (`ViewProps.slot`). */
  readonly slot: (
    field: string,
    content: {
      readonly node?: ReactNode
      readonly placeholder?: string
      readonly options?: ReadonlyArray<string>
    },
  ) => ReactNode
}) {
  const [attempt, setAttempt] = useState(0)
  // Its lookup is refused while the block waits (for trust, a sign-in or its repository), and a misconfigured block never runs.
  const asks =
    status !== undefined &&
    status._tag !== "Blocked" &&
    status._tag !== "Misconfigured" &&
    !instructionMode
  const labels = useReply(lookup, asks ? LABELS : undefined, attempt, LabelsReply)
  switch (labels._tag) {
    case "Idle":
      return null
    case "Loading":
      return slot("labels", { placeholder: LOADING })
    case "Failed":
      return slot("labels", {
        node: (
          <Note
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={() => setAttempt(attempt + 1)}
              >
                Try again
              </Button>
            }
          >
            Couldn't list the repository's labels: {oneLine(labels.said)}
          </Note>
        ),
      })
    case "Listed": {
      const { reply } = labels
      switch (reply._tag) {
        case "Labels":
          return slot("labels", {
            options: reply.names,
            ...(reply.names.length > 0 ? { placeholder: SELECT } : {}),
            ...(reply.truncated
              ? {
                  node: (
                    <Note>
                      Only the first {MAX_LABELS.toLocaleString("en-US")} labels are listed.
                    </Note>
                  ),
                }
              : {}),
          })
        case "NoLabels":
          return reply.said === undefined
            ? null
            : slot("labels", { node: <Note>{oneLine(reply.said)}</Note> })
        default: {
          const unhandled: never = reply
          return unhandled
        }
      }
    }
    default: {
      const unhandled: never = labels
      return unhandled
    }
  }
}
