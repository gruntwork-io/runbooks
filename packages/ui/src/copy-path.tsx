import { Check as CheckIcon, Copy, type LucideIcon } from "lucide-react"
import {
  type ComponentProps,
  createContext,
  type KeyboardEvent,
  type MouseEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { useCopyToClipboard } from "./clipboard.ts"
import { cn } from "./cn.ts"
import { ignoreHeldKey } from "./held-key.ts"
import { openersOf, setOpeners } from "./openers.ts"
import { COVER, PressCover } from "./press-cover.tsx"
import { ignoreRepeatedClicks } from "./repeated-clicks.ts"

export type ShellForm =
  | { readonly _tag: "Word"; readonly word: string }
  | { readonly _tag: "Unsafe"; readonly reason: string }

export type PathCopying = (path: string) => ShellForm

export const PathCopyingContext = createContext<PathCopying>(() => ({
  _tag: "Unsafe",
  reason: "this window has not said which shell it copies for",
}))

const FEEDBACK = { notCopiedForMs: 6000 } as const

/** Copies the path as a shell reads it, or says why it can't be written so and what to do. */
export function copyShellForm(
  form: ShellForm,
  copy: (word: string) => void,
  notCopied: (reason: string) => void,
  toDo = "Right-click and choose Copy path.",
): void {
  if (form._tag === "Word") copy(form.word)
  else notCopied(`${form.reason}. ${toDo}`)
}

const MENU_ITEM =
  "w-full cursor-pointer rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-hidden"

interface Place {
  readonly top: number
  readonly left: number
}

interface PathMenuProps {
  readonly place: Place
  /** What gets the focus once the menu is gone, best first. */
  readonly openers: () => ReadonlyArray<Element>
  readonly onAsWritten: () => void
  readonly onForShell: () => void
  readonly onClose: (refocus: boolean) => void
}

/** Drawn while closed too, with no `place`: what lies under an open menu stays until the press that closed it is over. */
export function PathMenu({
  place,
  box,
  ...menu
}: Omit<PathMenuProps, "place"> & {
  readonly place: Place | undefined
  readonly box?: ComponentProps<"div">
}) {
  return (
    <>
      <PressCover open={place !== undefined} onPress={() => menu.onClose(true)} />
      {place === undefined
        ? null
        : createPortal(
            <div {...box}>
              <OpenPathMenu {...menu} place={place} />
            </div>,
            document.body,
          )}
    </>
  )
}

function OpenPathMenu({ place, openers, onAsWritten, onForShell, onClose }: PathMenuProps) {
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = list.current
    if (menu === null) return
    // By how far it sticks out, as an ancestor can be what `fixed` is measured from.
    const { right, bottom } = menu.getBoundingClientRect()
    const past = { right: right - window.innerWidth + 4, bottom: bottom - window.innerHeight + 4 }
    if (past.right > 0) menu.style.left = `${place.left - past.right}px`
    if (past.bottom > 0) menu.style.top = `${place.top - past.bottom}px`
  }, [place.left, place.top])
  useLayoutEffect(() => {
    if (list.current !== null) setOpeners(list.current, openers)
  }, [openers])
  useLayoutEffect(() => {
    ignoreRepeatedClicks()
    return ignoreRepeatedClicks
  }, [])
  // Once, so that a caller drawn again leaves the focus on the row it has reached.
  useEffect(() => list.current?.querySelector("button")?.focus(), [])
  useEffect(() => {
    const outside = (event: Event) => {
      const at = event.target
      if (at instanceof Element && (list.current?.contains(at) === true || at.matches(COVER)))
        return
      onClose(false)
    }
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return
      if (!event.repeat) ignoreHeldKey()
      onClose(true)
    }
    const away = () => onClose(false)
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("keydown", escape)
    window.addEventListener("resize", away)
    window.addEventListener("blur", away)
    document.addEventListener("scroll", away, true)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("keydown", escape)
      window.removeEventListener("resize", away)
      window.removeEventListener("blur", away)
      document.removeEventListener("scroll", away, true)
    }
  }, [onClose])
  const move = (event: KeyboardEvent) => {
    const items = Array.from(list.current?.querySelectorAll("button") ?? [])
    const at = items.findIndex((item) => item === document.activeElement)
    if (event.key === "ArrowDown") items[(at + 1) % items.length]?.focus()
    else if (event.key === "ArrowUp") items[(at - 1 + items.length) % items.length]?.focus()
    else if (event.key === "Tab") onClose(false)
    else return
    if (event.key !== "Tab") event.preventDefault()
  }
  return (
    <div
      ref={list}
      role="menu"
      aria-label="Copy path"
      onKeyDown={move}
      style={{ top: place.top, left: place.left }}
      className="fixed z-50 flex w-max max-w-[calc(100vw-8px)] flex-col gap-0.5 rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
    >
      <button type="button" role="menuitem" className={MENU_ITEM} onClick={onAsWritten}>
        Copy path
      </button>
      <button type="button" role="menuitem" className={MENU_ITEM} onClick={onForShell}>
        Copy path quoted for a shell
      </button>
    </div>
  )
}

export const askedForMenu = (event: KeyboardEvent): boolean =>
  event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")

/** A click copies the path as a shell reads it, or runs `onPress`. A right-click, the menu key or Shift+F10 offers both copies. */
export function CopyPath({
  path,
  shown,
  label = "Copy path",
  tooltip,
  icon: Icon = Copy,
  onPress,
  className,
  iconClassName,
}: {
  readonly path: string
  /** The path as the window draws one: the caller marks its invisible characters. */
  readonly shown: string
  readonly label?: string
  readonly tooltip?: string
  readonly onPress?: () => void
  readonly icon?: LucideIcon
  readonly className?: string
  readonly iconClassName?: string
}) {
  const shellForm = useContext(PathCopyingContext)
  const { result, copy, notCopied } = useCopyToClipboard(FEEDBACK)
  const [menu, setMenu] = useState<Place | undefined>(undefined)
  const button = useRef<HTMLButtonElement>(null)
  const drawn = useRef<HTMLDivElement>(null)
  const form = shellForm(path)
  const copyForShell = () => copyShellForm(form, (word) => void copy(word), notCopied)
  const close = (refocus: boolean) => {
    if (refocus || drawn.current?.contains(document.activeElement) === true)
      button.current?.focus({ preventScroll: true })
    setMenu(undefined)
  }
  const chosen = () => {
    ignoreHeldKey()
    close(true)
  }
  const openMenu = (event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>) => {
    event.preventDefault()
    const { bottom, left } = event.currentTarget.getBoundingClientRect()
    setMenu({ top: bottom + 4, left })
  }
  const copied = result?._tag === "Copied"
  const forClick =
    form._tag === "Word"
      ? (tooltip ?? `Copy for a shell. As written: ${shown}`)
      : `Can't copy for a shell, as ${form.reason}. As written: ${shown}`
  const title =
    onPress === undefined ? forClick : `${label}. Right-click to copy it. As written: ${shown}`
  return (
    <>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        title={title}
        onClick={onPress ?? copyForShell}
        onContextMenu={openMenu}
        onKeyDown={(event) => {
          if (askedForMenu(event)) openMenu(event)
        }}
      >
        {copied ? (
          <CheckIcon aria-hidden data-copied="" className={cn(iconClassName, "text-success")} />
        ) : (
          <Icon aria-hidden className={iconClassName} />
        )}
      </button>
      <PathMenu
        place={menu}
        box={{ ref: drawn }}
        openers={() => (button.current === null ? [] : openersOf(button.current))}
        onAsWritten={() => {
          chosen()
          void copy(path)
        }}
        onForShell={() => {
          chosen()
          copyForShell()
        }}
        onClose={close}
      />
      {result === undefined ? null : copied ? (
        <span role="status" className="sr-only">
          Copied
        </span>
      ) : (
        <span role="status" className="text-xs text-destructive">
          {`Not copied: ${result.reason}`}
        </span>
      )}
    </>
  )
}
