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
import { type Said, StatusRegion } from "./announced.tsx"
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

export interface RunbookProgress extends Progress {
  readonly steps: ReadonlyArray<Step>
  readonly counted: ReadonlyArray<Step>
  readonly left: ReadonlyArray<Step>
}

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
                "never",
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

/** Drawn beside the count, which hides below 1250px: a hidden live region announces nothing. */
export function StepPlace({ progress }: { readonly progress: RunbookProgress }) {
  const [said, setSaid] = useState<Said>()
  const counted = progress.counted.map(({ id }) => id).join("\n")
  useEffect(
    () =>
      onJumped((landed) => {
        if (counted !== "") setSaid({ words: stepPlaceOf(landed, counted.split("\n")) })
      }),
    [counted],
  )
  return <StatusRegion said={said} />
}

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
