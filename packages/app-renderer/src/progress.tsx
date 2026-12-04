/**
 * How far through the runbook the session is, in the title bar, as today's
 * (web/src/components/layout/RunbookProgress.tsx): a count, such as
 * "2 of 5 steps done", green with a check once every step is, and a bar
 * along the header's bottom edge, filled in proportion. Which blocks are
 * steps, and when one is done, is `step.ts`'s, as Contents counts them per
 * page. A runbook with no steps shows neither.
 */
import { CircleCheck } from "lucide-react"
import type { DocumentView } from "@runbooks/core/protocol"
import { useBlockViews, useDocument, useInstructionMode, useShownViews } from "./following.ts"
import { framedBlocksIn } from "./markdown.tsx"
import { type Progress, progressOf, stepsAmong } from "./step.ts"

/**
 * The progress of the runbook the window follows, as the session holds it
 * now, or as the window opened it until it has read the session.
 */
export function useProgress(opened: DocumentView): Progress {
  const document = useDocument() ?? opened
  const views = useBlockViews()
  const shown = useShownViews()
  const instructionMode = useInstructionMode()
  const steps = stepsAmong(framedBlocksIn(document.tree, document.blocks))
  return progressOf(steps, views, shown, instructionMode)
}

const progressText = ({ done, total }: Progress) =>
  `${done} of ${total} ${total === 1 ? "step" : "steps"} done`

/** The count, which the title bar shows from 1024px up. */
export function ProgressCount({ progress }: { readonly progress: Progress }) {
  const finished = progress.done === progress.total
  return (
    <span
      className="progress-count"
      data-testid="runbook-progress-count"
      data-finished={finished ? "" : undefined}
    >
      {finished ? <CircleCheck aria-hidden /> : null}
      {progressText(progress)}
    </span>
  )
}

/** The bar along the bottom edge of the title bar, which places it. */
export function ProgressBar({ progress }: { readonly progress: Progress }) {
  return (
    <div
      role="progressbar"
      aria-label="Runbook progress"
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={progress.done}
      aria-valuetext={progressText(progress)}
      data-testid="runbook-progress-bar"
      className="progress-bar"
    >
      <div style={{ width: `${(progress.done / progress.total) * 100}%` }} />
    </div>
  )
}
