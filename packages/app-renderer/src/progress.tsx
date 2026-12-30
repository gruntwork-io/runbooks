import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@radix-ui/react-tooltip"
import { CircleCheck, LoaderCircle, PanelLeft } from "lucide-react"
import {
  type ComponentProps,
  type ComponentType,
  type ReactElement,
  useContext,
  useEffect,
  useState,
} from "react"
import {
  countSteps,
  type DocumentView,
  ifClass,
  markedOneLine,
  type StepCount,
  stepNameOf,
  type StepProgress,
} from "@runbooks/core/protocol"
import { type Said, StatusRegion } from "./announced.tsx"
import { elementOf } from "./blockLink.tsx"
import { contentsWay, useContentsPanel } from "./contents/open.ts"
import { useBlockViews, useDocument, useInstructionMode, useShownViews } from "./following.ts"
import { usePassesFocusOn } from "./headerFocus.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { onJumped, onSaid } from "./jumps.ts"
import { WindowCommandsContext } from "./palette/windowCommands.ts"
import { landOnStep } from "./step.ts"

export function useProgress(opened: DocumentView): StepCount {
  const document = useDocument() ?? opened
  const views = useBlockViews()
  const shown = useShownViews()
  const instructionMode = useInstructionMode()
  const now = { document, views, shown, instructionMode }
  const [before, setBefore] = useState(now)
  // While a run that started by itself goes, the engine says that steps after it wait or are hidden.
  const goes = [...views.values()].some((view) => ifClass(view, "task")?.byItself === true)
  const kept =
    goes &&
    !instructionMode &&
    before.document === document &&
    before.instructionMode === instructionMode
  if (
    !kept &&
    (before.document !== document ||
      before.views !== views ||
      before.shown !== shown ||
      before.instructionMode !== instructionMode)
  )
    setBefore(now)
  const from = kept ? before : now
  return countSteps(
    from.document,
    from.views,
    (index) => from.shown?.get(index)?.hidden === true,
    from.instructionMode,
  )
}

export const progressText = ({ done, total }: Pick<StepCount, "done" | "total">) =>
  `${done} of ${total} ${total === 1 ? "step" : "steps"} done`

export const savedProgressText = ({ done, total, cantRun }: StepProgress) => {
  const count = progressText({ done, total })
  return cantRun > 0 ? `${count} · ${cantRun} can't run` : count
}

const cantRunText = ({ cantRun }: StepCount) => `${cantRun} can't run`

const failedText = ({ failed }: StepCount) => `${failed} failed`

export function Tipped({
  tip,
  children,
}: {
  readonly tip: string
  readonly children: ReactElement
}) {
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

export function ProgressCount({
  progress,
  within: Within,
}: {
  readonly progress: StepCount
  readonly within: ComponentType<{ readonly children: ReactElement<ComponentProps<"button">> }>
}) {
  const { done, total, running } = progress
  const finished = done === total
  const commands = useContext(WindowCommandsContext)
  const panel = useContentsPanel(commands?.published)
  const button = usePassesFocusOn(".header-contents")
  const words =
    running > 0 ? `${progressText(progress)}, ${running} running` : progressText(progress)
  return (
    <Within>
      <button
        ref={button}
        type="button"
        className="progress-count header-contents"
        aria-label={`${words}. ${contentsWay(panel)} contents`}
        data-testid="runbook-progress-count"
        data-finished={finished ? "" : undefined}
      >
        {running > 0 ? (
          <LoaderCircle aria-hidden className="progress-spinner" />
        ) : finished ? (
          <CircleCheck aria-hidden />
        ) : null}
        <span aria-hidden className="progress-count-long">
          {progressText(progress)}
        </span>
        <span aria-hidden className="progress-count-short">{`${done}/${total}`}</span>
        <span className="sr-only">{words}</span>
        <PanelLeft aria-hidden className="progress-count-panel" />
      </button>
    </Within>
  )
}

function ProblemButton({
  kind,
  words,
  count,
  first,
}: {
  readonly kind: "failed" | "cant-run"
  readonly words: string
  readonly count: number
  readonly first: number
}) {
  const commands = useContext(WindowCommandsContext)
  const button = usePassesFocusOn(`.header-${kind}`)
  const tip = count === 1 ? "Go to that step" : "Go to the first one"
  return (
    <Tipped tip={tip}>
      <button
        ref={button}
        type="button"
        className={`title-bar-problem header-${kind}`}
        aria-label={`${words}. ${tip}.`}
        onClick={() => {
          if (commands === undefined) return
          ignoreHeldKey()
          landOnStep(commands.published.get(), first, "destructive")
        }}
      >
        {words}
      </button>
    </Tipped>
  )
}

export function Problems({ progress }: { readonly progress: StepCount }) {
  const failed = progress.steps.find((step) => step.failed)
  const cantRun = progress.steps.find(({ state }) => state === "cantRun")
  return (
    <>
      {failed === undefined ? null : (
        <ProblemButton
          kind="failed"
          words={failedText(progress)}
          count={progress.failed}
          first={failed.index}
        />
      )}
      {cantRun === undefined ? null : (
        <ProblemButton
          kind="cant-run"
          words={cantRunText(progress)}
          count={progress.cantRun}
          first={cantRun.index}
        />
      )}
    </>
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

/** Drawn apart from what a narrow header hides: a hidden live region announces nothing. */
export function StepPlace({ progress }: { readonly progress: StepCount }) {
  const [said, setSaid] = useState<Said>()
  const shown = useShownViews()
  const counted = JSON.stringify(
    progress.steps.map(({ index, block }): Named => ({
      index,
      title: markedOneLine(stepNameOf(block, shown?.get(index))),
    })),
  )
  useEffect(
    () =>
      onJumped((landed, before, quiet) => {
        if (quiet) return
        const steps: ReadonlyArray<Named> = JSON.parse(counted)
        const at = steps.length > 0 ? stepPlaceOf(landed, steps) : undefined
        const words = [before, at].filter((part) => part !== undefined).join(". ")
        if (words !== "") setSaid({ words })
      }),
    [counted],
  )
  useEffect(() => onSaid((words) => setSaid({ words })), [])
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
      aria-valuetext={[
        progressText(progress),
        ...(progress.failed === 0 ? [] : [failedText(progress)]),
        ...(progress.cantRun === 0 ? [] : [cantRunText(progress)]),
      ].join(", ")}
      data-testid="runbook-progress-bar"
      className="progress-bar"
    >
      <div style={{ width: `${(progress.done / progress.total) * 100}%` }} />
    </div>
  )
}
