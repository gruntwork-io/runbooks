import { createContext, type MouseEvent, type ReactNode, useContext } from "react"
import { markedInvisible } from "@runbooks/core/protocol"
import { useInstructionMode, useShownViews } from "../following.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import type { Published } from "../palette/commands.ts"
import type { Sections } from "../palette/sections.ts"
import { WindowCommandsContext } from "../palette/windowCommands.ts"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { ScriptText } from "../scriptText.tsx"
import { goToPage, landOn, landOnHeading, landOnStep, landOnTop } from "../step.ts"
import { blocksHiding, type LinkPlace } from "./names.ts"

export const PlacesContext = createContext<{
  readonly find: (written: string) => LinkPlace | undefined
  readonly sections: Sections
}>({
  find: () => undefined,
  sections: { list: [], all: [], ids: new Map(), blocks: new Map(), footnotes: new Map() },
})

/** A link's text, drawn as text, with why it isn't a link after it. */
export function Unlinked({
  reason,
  children,
}: {
  readonly reason: string
  readonly children: ReactNode
}) {
  return (
    <span className="unlinked">
      {children}
      {reason === "" ? null : (
        <span className="unlinked-url">
          {" ("}
          <ScriptText text={reason} oneLine />
          {")"}
        </span>
      )}
    </span>
  )
}

/** A press that moves the page and leaves the window's address, and its windows, alone. */
function pressing(land: (anchor: HTMLAnchorElement) => void) {
  const press = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    ignoreHeldKey()
    ignoreRepeatedClicks()
    land(event.currentTarget)
  }
  return {
    onClick: press,
    onAuxClick: (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.button === 1) press(event)
    },
  }
}

function go(published: Published, place: LinkPlace, sections: Sections): void {
  switch (place._tag) {
    case "Heading":
      return landOnHeading(published, place.heading)
    case "Block":
      return landOnStep(published, place.index, "info")
    case "Page":
      return published.navigation?.pages === undefined
        ? landOn(published, { target: place.index }, "info", false, "start")
        : goToPage(published, place.page)
    case "Footnote":
      return landOn(
        published,
        { target: place.id, ...sections.footnotes.get(place.id) },
        "info",
        false,
        "start",
      )
    case "Top":
      return landOnTop(published)
  }
}

/** Tells whether one of these blocks is hidden now, and what is in it. */
function useHidden(): (around: ReadonlyArray<number>) => boolean {
  const shownViews = useShownViews()
  const instructionMode = useInstructionMode()
  return (around) =>
    !instructionMode && around.some((index) => shownViews?.get(index)?.hidden === true)
}

/** A link whose address starts with `#`, in a runbook's text. */
export function PlaceLink({
  href,
  title,
  children,
}: {
  readonly href: string
  readonly title: string | null | undefined
  readonly children: ReactNode
}) {
  const places = useContext(PlacesContext)
  const commands = useContext(WindowCommandsContext)
  const isHidden = useHidden()
  const tooltip = typeof title === "string" ? markedInvisible(title) : undefined
  const place = places.find(href.slice(1))
  if (place === undefined) return <Unlinked reason={href}>{children}</Unlinked>
  if (isHidden(blocksHiding(place, places.sections)))
    return <Unlinked reason="not shown right now">{children}</Unlinked>
  return (
    <a
      href={href}
      title={tooltip}
      {...pressing(() => {
        if (commands !== undefined) go(commands.published.get(), place, places.sections)
      })}
    >
      {children}
    </a>
  )
}

/** The element of that id in the pressed number's own text, or in the nearest text around it. */
function nearest(anchor: Element, id: string): HTMLElement | undefined {
  const selector = `[id="${id.replace(/["\\]/g, "\\$&")}"]`
  for (let at = anchor.parentElement; at !== null; at = at.parentElement) {
    const found = at.querySelector<HTMLElement>(selector)
    if (found !== null) return found
  }
  return undefined
}

/** A footnote's number, in a runbook's text. */
export function FootnoteLink({
  id,
  own,
  children,
}: {
  readonly id: string
  /** Whether its note is in a text of its own with it, such as a field's description. */
  readonly own: boolean
  readonly children: ReactNode
}) {
  const places = useContext(PlacesContext)
  const commands = useContext(WindowCommandsContext)
  const isHidden = useHidden()
  if (!own && isHidden(places.sections.footnotes.get(id)?.around ?? [])) return children
  return (
    <a
      href={`#${id}`}
      {...pressing((anchor) => {
        if (commands === undefined) return
        const spot = places.sections.footnotes.get(id)
        const target = nearest(anchor, id) ?? id
        landOn(commands.published.get(), { target, ...spot }, "info", false, "start")
      })}
    >
      {children}
    </a>
  )
}
