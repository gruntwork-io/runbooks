import { ArrowRight } from "lucide-react"
import { useContext, useEffect, useEffectEvent } from "react"
import {
  type CountedStep,
  type DocumentView,
  type StepCount,
  stepNameOf,
} from "@runbooks/core/protocol"
import { OpeningContext, useEnded, useOpening, useShownViews, useTrust } from "./following.ts"
import { usePassesFocusOn } from "./headerFocus.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { tellSaid } from "./jumps.ts"
import { shortcutOf, useShortcut } from "./palette/shortcut.ts"
import { usePublished, WindowCommandsContext } from "./palette/windowCommands.ts"
import { Tipped } from "./progress.tsx"
import { landOnStep, landOnTrust } from "./step.ts"
import { heardName } from "./stepName.ts"
import { useTrustAsked } from "./trustPrompt.tsx"

const NONE = "No step can be done now"
const TO_TRUST = "Go to trust notice"

// A dialog, a menu or the palette, for as long as it isn't on its way out.
export const OVER_THE_PAGE =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"]):not([data-state="closed"])'

type Next =
  | { readonly _tag: "Trust" }
  | { readonly _tag: "Unknown" }
  | { readonly _tag: "None" }
  | { readonly _tag: "Step"; readonly step: CountedStep }

export function useNext(document: DocumentView, progress: StepCount): Next | undefined {
  const asked = useTrustAsked(document)
  const known = useShownViews() !== undefined
  const trust = useTrust()
  const ended = useEnded()
  if (progress.done === progress.total) return undefined
  if (asked !== undefined) return { _tag: "Trust" }
  if (ended === undefined && (!known || trust === undefined)) return { _tag: "Unknown" }
  if (ended !== undefined || progress.next === undefined) return { _tag: "None" }
  return { _tag: "Step", step: progress.next }
}

export function NextStep({
  document,
  progress,
}: {
  readonly document: DocumentView
  readonly progress: StepCount
}) {
  const commands = useContext(WindowCommandsContext)
  const opening = useContext(OpeningContext)
  const { nextAsked } = useOpening()
  const next = useNext(document, progress)
  const run = (byShortcut: boolean) => {
    if (commands === undefined || next === undefined) return
    ignoreHeldKey()
    const published = commands.published.get()
    switch (next._tag) {
      case "Trust":
        return landOnTrust(published, byShortcut)
      case "Step":
        return landOnStep(published, next.step.index, "info", byShortcut)
      case "None":
        return tellSaid(NONE)
      case "Unknown":
        return opening.askNext(byShortcut)
      default: {
        const unhandled: never = next
        throw new Error(`Next step has no way to go to ${JSON.stringify(unhandled)}.`)
      }
    }
  }
  const goOn = useEffectEvent(() => {
    const asked = opening.takeNext()
    // Not from the effect itself: landing draws with flushSync.
    if (asked !== undefined) queueMicrotask(() => run(asked.byShortcut))
  })
  const waits = next?._tag === "Unknown"
  useEffect(() => {
    if (nextAsked !== undefined && !waits) goOn()
  }, [nextAsked, waits])
  useShortcut("J", () => {
    if (globalThis.document.querySelector(OVER_THE_PAGE) === null) run(true)
  })
  usePublished("nextStep", next === undefined ? undefined : { run })
  return next === undefined ? null : <NextButton next={next} run={() => run(false)} />
}

function wordsOf(next: Next, title: (step: CountedStep) => string) {
  const go = `Go to next step (${shortcutOf("J")})`
  switch (next._tag) {
    case "Trust":
      return {
        name: TO_TRUST,
        tip: `Go to the trust notice (${shortcutOf("J")})`,
      }
    case "Step":
      return { name: `Go to next step: ${title(next.step)}`, tip: go }
    case "None":
      return { name: `Next step. ${NONE}`, tip: NONE }
    case "Unknown":
      return { name: undefined, tip: go }
    default: {
      const unhandled: never = next
      throw new Error(`Next step has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function NextButton({ next, run }: { readonly next: Next; readonly run: () => void }) {
  const button = usePassesFocusOn(".header-next")
  const shown = useShownViews()
  const { name, tip } = wordsOf(next, ({ index, block }) =>
    heardName(stepNameOf(block, shown?.get(index))),
  )
  return (
    <Tipped tip={tip}>
      <button
        ref={button}
        type="button"
        className="header-next"
        data-to-trust={next._tag === "Trust" ? "" : undefined}
        aria-label={name}
        aria-disabled={next._tag === "None" ? true : undefined}
        onClick={run}
      >
        {next._tag === "Trust" ? TO_TRUST : "Next step"}
        <ArrowRight aria-hidden />
      </button>
    </Tipped>
  )
}
