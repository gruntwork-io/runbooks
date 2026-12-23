import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@radix-ui/react-tooltip"
import { CircleCheck } from "lucide-react"
import { type ReactElement, useContext, useEffect, useState } from "react"
import {
  countSteps,
  type DocumentView,
  markedOneLine,
  type StepCount,
} from "@runbooks/core/protocol"
import { type Said, StatusRegion } from "./announced.tsx"
import { elementOf, goToStep } from "./blockLink.tsx"
import { useBlockViews, useDocument, useInstructionMode, useShownViews } from "./following.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { flash } from "./issues.tsx"
import { onJumped } from "./jumps.ts"
import { WindowCommandsContext } from "./palette/windowCommands.ts"
import { nextStepAfter } from "./step.ts"

export function useProgress(opened: DocumentView): StepCount {
  const document = useDocument() ?? opened
  const views = useBlockViews()
  const shown = useShownViews()
  const instructionMode = useInstructionMode()
  return countSteps(document, views, (index) => shown?.get(index)?.hidden === true, instructionMode)
}

const progressText = ({ done, total }: StepCount) =>
  `${done} of ${total} ${total === 1 ? "step" : "steps"} done`

const cantRunText = ({ cantRun }: StepCount) => `${cantRun} can't run`

function Tipped({ tip, children }: { readonly tip: string; readonly children: ReactElement }) {
  return (
    <TooltipProvider delayDuration={400}>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipPortal>
          <TooltipContent side="bottom" className="session-tooltip">
            {tip}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  )
}

function useShowHidden() {
  const commands = useContext(WindowCommandsContext)
  return () => commands?.published.get().navigation?.showHidden ?? (() => false)
}

export function ProgressCount({ progress }: { readonly progress: StepCount }) {
  const showHidden = useShowHidden()
  const [last, setLast] = useState<number | undefined>(undefined)
  if (progress.done === progress.total)
    return (
      <span className="progress-count" data-testid="runbook-progress-count" data-finished="">
        <CircleCheck aria-hidden />
        {progressText(progress)}
      </span>
    )
  return (
    <Tipped tip="Go to the next step not done">
      <button
        type="button"
        className="progress-count"
        data-testid="runbook-progress-count"
        onClick={(event) => {
          const next = nextStepAfter(progress.steps, last)
          if (next === undefined) return
          setLast(next.index)
          goToStep(showHidden(), event.currentTarget.ownerDocument, next.index, false)
        }}
      >
        {progressText(progress)}
      </button>
    </Tipped>
  )
}

export function CantRun({ progress }: { readonly progress: StepCount }) {
  const showHidden = useShowHidden()
  if (progress.cantRun === 0) return null
  const tip = progress.cantRun === 1 ? "Go to that step" : "Go to the first one"
  return (
    <Tipped tip={tip}>
      <button
        type="button"
        className="progress-cant-run"
        aria-label={`${cantRunText(progress)}. ${tip}.`}
        onClick={(event) => {
          const first = progress.steps.find(({ state }) => state === "cantRun")
          if (first === undefined) return
          ignoreHeldKey()
          const { ownerDocument } = event.currentTarget
          const frame = goToStep(showHidden(), ownerDocument, first.index, true)
          if (frame !== null) flash(frame, true)
        }}
      >
        {cantRunText(progress)}
      </button>
    </Tipped>
  )
}

interface Named {
  readonly index: number
  readonly title: string
}

export function stepPlaceOf(landed: Element, counted: ReadonlyArray<Named>): string {
  const total = counted.length
  for (const [number, { index, title }] of counted.entries()) {
    const frame = elementOf(landed.ownerDocument, index)
    if (frame === null) continue
    if (frame.contains(landed)) return `At step ${number + 1} of ${total}: ${title}`
    if (landed.compareDocumentPosition(frame) & landed.DOCUMENT_POSITION_FOLLOWING)
      return `Before step ${number + 1} of ${total}`
  }
  return `After step ${total} of ${total}`
}

/** Drawn beside the count, which hides below 1250px: a hidden live region announces nothing. */
export function StepPlace({ progress }: { readonly progress: StepCount }) {
  const [said, setSaid] = useState<Said>()
  const shown = useShownViews()
  const counted = JSON.stringify(
    progress.steps.map(({ index, block }): Named => {
      const title = shown?.get(index)?.title ?? block.title
      const named = title?.trim() ? title : (block.idAsWritten ?? block.id ?? "Untitled step")
      return { index, title: markedOneLine(named) }
    }),
  )
  useEffect(
    () =>
      onJumped((landed) => {
        const steps: ReadonlyArray<Named> = JSON.parse(counted)
        if (steps.length > 0) setSaid({ words: stepPlaceOf(landed, steps) })
      }),
    [counted],
  )
  return <StatusRegion said={said} />
}

export function ProgressBar({ progress }: { readonly progress: StepCount }) {
  return (
    <div
      role="progressbar"
      aria-label="Runbook progress"
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={progress.done}
      aria-valuetext={
        progress.cantRun === 0
          ? progressText(progress)
          : `${progressText(progress)}, ${cantRunText(progress)}`
      }
      data-testid="runbook-progress-bar"
      className="progress-bar"
    >
      <div style={{ width: `${(progress.done / progress.total) * 100}%` }} />
    </div>
  )
}
