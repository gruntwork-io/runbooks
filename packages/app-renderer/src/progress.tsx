/**
 * How far through the runbook the session is, in the title bar, as today's
 * (web/src/components/layout/RunbookProgress.tsx): a count, such as
 * "2 of 5 steps done", green with a check once every step is, and a bar
 * along the header's bottom edge, filled in proportion. Which blocks are
 * steps, and when one is done, is `step.ts`'s, as Contents counts them per
 * page. A runbook with no steps shows neither. While a step is left, the
 * count is a button that goes to the next one not done. After a jump in the
 * runbook (`jumps.ts`), it tells a screen reader where the person is among
 * the steps (`StepPlace`).
 */
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@radix-ui/react-tooltip"
import { CircleCheck } from "lucide-react"
import { useContext, useEffect, useState } from "react"
import type { DocumentView } from "@runbooks/core/protocol"
import { Announced } from "./announced.tsx"
import { frameId, goToBlock } from "./blockLink.tsx"
import { useBlockViews, useDocument, useInstructionMode, useShownViews } from "./following.ts"
import { onJumped } from "./jumps.ts"
import { framedBlocksIn } from "./markdown.tsx"
import { WindowCommandsContext } from "./palette/windowCommands.ts"
import {
  countedAmong,
  nextStepAfter,
  type Progress,
  progressOf,
  type Step,
  stepsAmong,
  stepsLeft,
} from "./step.ts"

/** The runbook's progress, with its steps, for the count to go to those not done. */
export interface RunbookProgress extends Progress {
  /** Every step, in the runbook's order. */
  readonly steps: ReadonlyArray<Step>
  /** The steps counted now, in that order (`countedAmong`): those `total` counts. */
  readonly counted: ReadonlyArray<Step>
  /** The steps counted that are not done, in that order (`stepsLeft`). */
  readonly left: ReadonlyArray<Step>
}

/**
 * The progress of the runbook the window follows, as the session holds it
 * now, or as the window opened it until it has read the session.
 */
export function useProgress(opened: DocumentView): RunbookProgress {
  const document = useDocument() ?? opened
  const views = useBlockViews()
  const shown = useShownViews()
  const instructionMode = useInstructionMode()
  const steps = stepsAmong(framedBlocksIn(document.tree, document.blocks))
  return {
    ...progressOf(steps, views, shown, instructionMode),
    steps,
    counted: countedAmong(steps, shown, instructionMode),
    left: stepsLeft(steps, views, shown, instructionMode),
  }
}

const progressText = ({ done, total }: Progress) =>
  `${done} of ${total} ${total === 1 ? "step" : "steps"} done`

/**
 * The count, which the title bar shows from 1250px up. Once every step is
 * done it is only text; before, it is a button that scrolls to the next
 * step not done: each click to the one after the step the last went to,
 * and from the last back to the first, as today's runbook-issues bar goes
 * from issue to issue. A step on a page the window hides shows its page
 * first, as a link to it does (`Navigation.showHidden`). The button keeps
 * focus, so Enter goes on to the next.
 */
export function ProgressCount({ progress }: { readonly progress: RunbookProgress }) {
  const commands = useContext(WindowCommandsContext)
  const [last, setLast] = useState<string | undefined>(undefined)
  if (progress.done === progress.total)
    return (
      <span className="progress-count" data-testid="runbook-progress-count" data-finished="">
        <CircleCheck aria-hidden />
        {progressText(progress)}
      </span>
    )
  return (
    <TooltipProvider delayDuration={400}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="progress-count"
            data-testid="runbook-progress-count"
            onClick={(event) => {
              const next = nextStepAfter(progress.steps, progress.left, last)
              if (next === undefined) return
              setLast(next.id)
              goToBlock(
                commands?.published.get().navigation?.showHidden ?? (() => false),
                event.currentTarget.ownerDocument,
                next.id,
                false,
              )
            }}
          >
            {progressText(progress)}
          </button>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent side="bottom" className="session-tooltip">
            Go to the next step not done
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  )
}

/**
 * Where `landed` is among the frames of the steps `counted` names, in the
 * page's order: at a step when it is the step's frame or in it, before the
 * first step after it, or after the last.
 */
export function stepPlaceOf(landed: Element, counted: ReadonlyArray<string>): string {
  const total = counted.length
  for (const [number, id] of counted.entries()) {
    const frame = landed.ownerDocument.getElementById(frameId(id))
    if (frame === null) continue
    if (frame.contains(landed)) return `At step ${number + 1} of ${total}`
    if (landed.compareDocumentPosition(frame) & landed.DOCUMENT_POSITION_FOLLOWING)
      return `Before step ${number + 1} of ${total}`
  }
  return `After step ${total} of ${total}`
}

/**
 * What the count says after a jump (`onJumped`): where it landed among the
 * steps counted (`stepPlaceOf`), in a polite status region (`Announced`),
 * drawn again for each jump, so a jump to the same place says it again.
 * Only a screen reader has it. It is drawn beside the count, not in it, as
 * the count shows only from 1250px up and a hidden region says nothing.
 */
export function StepPlace({ progress }: { readonly progress: RunbookProgress }) {
  const [said, setSaid] = useState<{ readonly jump: number; readonly place: string }>()
  // A jump is placed among the steps as they are counted when it lands.
  const counted = progress.counted.map(({ id }) => id).join("\n")
  useEffect(
    () =>
      onJumped((landed) =>
        setSaid((last) => ({
          jump: (last?.jump ?? 0) + 1,
          place: stepPlaceOf(landed, counted === "" ? [] : counted.split("\n")),
        })),
      ),
    [counted],
  )
  return said === undefined ? null : <Announced key={said.jump}>{said.place}</Announced>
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
