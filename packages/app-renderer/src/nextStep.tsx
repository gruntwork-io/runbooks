import { ArrowRight } from "lucide-react"
import { useContext } from "react"
import {
  type CountedStep,
  type DocumentView,
  markedOneLine,
  type StepCount,
  stepNameOf,
} from "@runbooks/core/protocol"
import { useEnded, useShownViews, useTrust } from "./following.ts"
import { usePassesFocusOn } from "./headerFocus.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { tellSaid } from "./jumps.ts"
import { shortcutOf, useShortcut } from "./palette/shortcut.ts"
import { usePublished, WindowCommandsContext } from "./palette/windowCommands.ts"
import { Tipped } from "./progress.tsx"
import { landOnStep, landOnTrust } from "./step.ts"
import { useTrustAsked } from "./trustPrompt.tsx"

const NONE = "No step can be done now"

// A dialog, a menu or the palette, for as long as it isn't on its way out.
export const OVER_THE_PAGE =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"]):not([data-state="closed"])'

type Next =
  | { readonly _tag: "Trust" }
  | { readonly _tag: "Unknown" }
  | { readonly _tag: "None" }
  | { readonly _tag: "Step"; readonly step: CountedStep }

/** Where Next step would go, while a step is left. */
export function useNext(document: DocumentView, progress: StepCount): Next | undefined {
  const asked = useTrustAsked(document)
  const known = useShownViews() !== undefined
  const trust = useTrust()
  const ended = useEnded()
  if (progress.done === progress.total) return undefined
  if (asked !== undefined) return { _tag: "Trust" }
  if (!known || trust === undefined) return { _tag: "Unknown" }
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
        return
      default: {
        const unhandled: never = next
        throw new Error(`Next step has no way to go to ${JSON.stringify(unhandled)}.`)
      }
    }
  }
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
        name: "Next step: go to the trust notice",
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
    markedOneLine(stepNameOf(block, shown?.get(index))),
  )
  return (
    <Tipped tip={tip}>
      <button
        ref={button}
        type="button"
        className="header-next"
        aria-label={name}
        aria-disabled={next._tag === "None" ? true : undefined}
        onClick={run}
      >
        Next step
        <ArrowRight aria-hidden />
      </button>
    </Tipped>
  )
}
