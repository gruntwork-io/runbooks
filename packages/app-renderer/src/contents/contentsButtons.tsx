import { List } from "lucide-react"
import {
  cloneElement,
  type ComponentProps,
  type ReactElement,
  useContext,
  useSyncExternalStore,
} from "react"
import { usePassesFocusOn } from "../headerFocus.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { OVER_THE_PAGE } from "../nextStep.tsx"
import { shortcutOf, useShortcut } from "../palette/shortcut.ts"
import { type WindowCommands, WindowCommandsContext } from "../palette/windowCommands.ts"
import { Tipped } from "../progress.tsx"
import { type ContentsPlace, contentsWay, toggleContents, useContentsPanel } from "./open.ts"

export const contentsTip = (open: boolean): string =>
  `${open ? "Hide" : "Show"} contents (${shortcutOf("B")})`

interface DataContents {
  readonly "data-contents"?: ContentsPlace
}
type ContentsButton = ReactElement<ComponentProps<"button"> & DataContents>

export function OpensContents({
  place,
  children,
}: {
  readonly place: ContentsPlace
  readonly children: ContentsButton
}) {
  const commands = useContext(WindowCommandsContext)
  const panel = useContentsPanel(commands?.published)
  return (
    <Tipped tip={contentsWay(panel) === "Show" ? contentsTip(false) : "Go to contents"}>
      {cloneElement(children, {
        "data-contents": place,
        onClick: () => commands?.published.get().contentsPanel?.open("press"),
      })}
    </Tipped>
  )
}

/** The header's Contents, where the count would be on a runbook with no steps and no chapter bar. */
export function HeaderContentsButton() {
  const commands = useContext(WindowCommandsContext)
  const wanted = () => {
    const contents = commands?.published.get().contents
    return contents !== undefined && !contents.rows.some((row) => row.kind === "chapter")
  }
  const shown = useSyncExternalStore(commands?.published.subscribe ?? NEVER, wanted)
  return shown ? <WordsButton /> : null
}

function WordsButton() {
  const button = usePassesFocusOn(".header-contents")
  return (
    <OpensContents place="header">
      <button
        ref={button}
        type="button"
        className="progress-count header-contents"
        aria-label="Contents"
      >
        <List aria-hidden />
        <span className="header-contents-word">Contents</span>
      </button>
    </OpensContents>
  )
}

export function HeaderContents({ children }: { readonly children: ContentsButton }) {
  return <OpensContents place="header">{children}</OpensContents>
}

const NEVER = () => () => {}

export function useContentsShortcut({ published }: Pick<WindowCommands, "published">): void {
  useShortcut("B", () => {
    // A "b" still down after ⌘ came up would type into the list.
    ignoreHeldKey()
    if (globalThis.document.querySelector(OVER_THE_PAGE) === null)
      toggleContents(published.get().contentsPanel)
  })
}
