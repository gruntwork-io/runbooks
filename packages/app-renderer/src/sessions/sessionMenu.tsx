import { Effect, type Fiber } from "effect"
import { ChevronDown, History } from "lucide-react"
import {
  Fragment,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { createPortal } from "react-dom"
import {
  type EngineClient,
  listedNameOf,
  markedOneLine,
  type SavedSessionSummary,
  type SessionId,
} from "@runbooks/core/protocol"
import { copyToClipboard } from "@runbooks/ui/clipboard"
import { askedForMenu, copyShellForm, PathCopyingContext, PathMenu } from "@runbooks/ui/copy-path"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@runbooks/ui/dropdown-menu"
import { KEEPS_FOCUS, setOpeners } from "@runbooks/ui/openers"
import { Popover, PopoverAnchor, PopoverContent } from "@runbooks/ui/popover"
import { StatusRegion } from "../announced.tsx"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import { useSessionFolder } from "../following.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import type { Action } from "../palette/commands.ts"
import { useAfterClose } from "../palette/headerMenu.tsx"
import { usePublished, type WindowCommands } from "../palette/windowCommands.ts"
import { progressText } from "../progress.tsx"
import { ScriptText } from "../scriptText.tsx"
import type { SessionAction, SessionRequests } from "./requests.ts"
import { listingRecent, sessionMenuRecent } from "./savedSessions.ts"
import { NameField } from "./sessionName.tsx"

const NOT_OPENED = failureLines(", so the folder was not opened")

const openSessionFolder = (
  engine: EngineClient,
  session: SessionId,
): Effect.Effect<string | undefined> =>
  engine.OpenSessionFolder({ session }).pipe(
    Effect.as(undefined),
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(NOT_OPENED.unanswered(error)),
      UnknownSession: () => Effect.succeed(NOT_OPENED.closed),
      Forbidden: (error) => Effect.succeed(NOT_OPENED.refused(error.command)),
      OpenFolderError: (error) => Effect.succeed(error.message),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(NOT_OPENED.failed(cause))),
  )

interface Said {
  readonly words: string
  readonly lasts: number
  readonly failed?: true
}

const NAME_COPIED_FOR_MS = 1500
const PATH_COPIED_FOR_MS = 2000
const FAILED_FOR_MS = 6000

const ROWS = [
  ["renameSession", "resetSession"],
  ["switchSession"],
  ["copySessionName", "openSessionFolder", "copySessionFolder", "copyRunbookPath"],
]

/** A narrow or zoomed header hides the session's button, and the Menu's stands in. */
const hangsFrom = (button: HTMLElement | null): HTMLElement | null =>
  button === null || getComputedStyle(button).display !== "none"
    ? button
    : (button.closest("header")?.querySelector<HTMLElement>(".header-menu") ?? null)

// The palette has no row to right-click, so it says where one is.
const inMenu = (
  button: HTMLElement | null,
  row: "Copy Session Folder Path" | "Copy Runbook Path",
) => {
  const hidden = hangsFrom(button) !== button
  const where = hidden ? "In a wider window, open the session menu" : "In the session menu"
  return `${where}, right-click ${row} and choose Copy path.`
}

const stay = (event: Event) => event.preventDefault()

/** A row that came later would move the rows under the pointer. */
const MENU_WAITS = "150 millis"

/** Ends on Escape, Tab, or a press beside the button. */
const leaving = (button: Element | null) =>
  Effect.callback<void>((resume) => {
    const leave = (event: Event) => {
      const gone =
        event instanceof KeyboardEvent
          ? event.key === "Escape" || event.key === "Tab"
          : !(event.target instanceof Node && button?.contains(event.target) === true)
      if (!gone) return
      stop()
      resume(Effect.void)
    }
    const stop = () => {
      document.removeEventListener("keydown", leave, true)
      document.removeEventListener("pointerdown", leave, true)
    }
    document.addEventListener("keydown", leave, true)
    document.addEventListener("pointerdown", leave, true)
    return Effect.sync(stop)
  })

function RecentRow({
  session,
  onSelect,
}: {
  readonly session: SavedSessionSummary
  readonly onSelect: () => void
}) {
  const { name, progress } = session
  const { name: title, folder } = listedNameOf(session)
  const done = progress === undefined ? "" : `${progressText(progress)} · `
  const line = `${done}${name}${folder === undefined ? "" : ` · ${markedOneLine(folder)}`}`
  return (
    <DropdownMenuItem onSelect={onSelect}>
      <span className="flex min-w-0 flex-col">
        <span className="truncate" title={markedOneLine(title)}>
          <ScriptText text={title} oneLine />
        </span>
        <span className="truncate text-xs text-muted-foreground" title={line}>
          {line}
        </span>
      </span>
    </DropdownMenuItem>
  )
}

export function SessionMenu({
  commands,
  engine,
  session,
  name,
  path,
  requests,
}: {
  readonly commands: WindowCommands
  readonly engine: EngineClient
  readonly session: SessionId
  readonly name: string
  readonly path: string
  readonly requests: SessionRequests
}) {
  const published = useSyncExternalStore(commands.published.subscribe, commands.published.get)
  const folder = useSessionFolder()
  usePublished("sessionFolder", folder)
  const shellForm = useContext(PathCopyingContext)
  const [open, setOpen] = useState(false)
  const [offered, setOffered] = useState<
    { readonly path: string; readonly top: number; readonly left: number } | undefined
  >(undefined)
  const [naming, setNaming] = useState(false)
  const [said, setSaid] = useState<Said | undefined>(undefined)
  const [cut, setCut] = useState(false)
  const [recent, setRecent] = useState<ReadonlyArray<SavedSessionSummary>>([])
  const waiting = useRef<Fiber.Fiber<void> | undefined>(undefined)
  const recentHeading = useId()
  const button = useRef<HTMLButtonElement>(null)
  const nameText = useRef<HTMLSpanElement>(null)
  const anchor = useRef({
    getBoundingClientRect: () =>
      (hangsFrom(button.current) ?? globalThis.document.body).getBoundingClientRect(),
  })
  const after = useAfterClose(button, open)
  const about = useId()

  useEffect(
    () =>
      requests.onRenameSession(() => {
        setOffered(undefined)
        setSaid(undefined)
        setNaming(true)
      }),
    [requests],
  )
  useEffect(() => {
    if (said === undefined) return
    const timer = setTimeout(() => setSaid(undefined), said.lasts)
    return () => clearTimeout(timer)
  }, [said])

  const fail = (words: string) =>
    setSaid({ words: markedOneLine(words), lasts: FAILED_FOR_MS, failed: true })
  const copy = (text: string, lasts: number) =>
    void copyToClipboard(text).then((result) =>
      result._tag === "Copied"
        ? setSaid({ words: "Copied", lasts })
        : fail(`Not copied: ${result.reason}`),
    )
  const copyPath = (written: string, toDo?: string) =>
    copyShellForm(
      shellForm(written),
      (word) => copy(word, PATH_COPIED_FOR_MS),
      (reason) => fail(`Not copied: ${reason}`),
      toDo,
    )
  const act = useEffectEvent((action: SessionAction) => {
    setOffered(undefined)
    setSaid(undefined)
    switch (action) {
      case "copyName":
        return copy(name, NAME_COPIED_FOR_MS)
      case "openFolder":
        Effect.runFork(
          Effect.flatMap(openSessionFolder(engine, session), (why) =>
            Effect.sync(() => {
              if (why !== undefined) fail(why)
            }),
          ),
        )
        return
      case "copyFolder":
        if (folder !== undefined)
          copyPath(folder, inMenu(button.current, "Copy Session Folder Path"))
        return
      case "copyRunbook":
        return copyPath(path, inMenu(button.current, "Copy Runbook Path"))
      default: {
        const unhandled: never = action
        throw new Error(`The session menu has no way to do ${JSON.stringify(unhandled)}.`)
      }
    }
  })
  useEffect(() => requests.onSessionAction(act), [requests])

  const stopWaiting = () => {
    waiting.current?.interruptUnsafe()
    waiting.current = undefined
  }
  // Another session on screen, or none, ends the wait.
  useEffect(() => stopWaiting, [session])
  // Nothing is listed, and so no title decrypted, before the button is pressed.
  const openOnceListed = () => {
    if (waiting.current !== undefined) return
    let listed: ReadonlyArray<SavedSessionSummary> = []
    const listing = listingRecent(
      engine,
      (result) => {
        if (result !== undefined && !("_tag" in result)) listed = result.sessions
      },
      0,
    ).pipe(Effect.timeoutOption(MENU_WAITS), Effect.as(true))
    const left = leaving(button.current).pipe(Effect.as(false))
    waiting.current = Effect.runFork(
      Effect.flatMap(Effect.raceFirst(listing, left), (show) =>
        Effect.sync(() => {
          waiting.current = undefined
          if (!show) return
          setRecent(sessionMenuRecent(listed, session))
          setOpen(true)
        }),
      ),
    )
  }

  const closeBox = (refocus: boolean) => {
    setNaming(false)
    setSaid(undefined)
    if (!refocus) return
    ignoreHeldKey()
    hangsFrom(button.current)?.focus({ preventScroll: true })
  }
  const focusUnder = () => hangsFrom(button.current)?.focus({ preventScroll: true })
  const openersUnder = () => {
    const under = hangsFrom(button.current)
    return under === null ? [] : [under]
  }
  const offerBoth = (event: { readonly preventDefault: () => void }, written: string) => {
    event.preventDefault()
    ignoreHeldKey()
    after.later(() => {
      const under = hangsFrom(button.current)
      if (under === null) return
      const { bottom, left } = under.getBoundingClientRect()
      setOffered({ path: written, top: bottom + 4, left })
    })
    setOpen(false)
  }
  const chooseOffered = (copyIt: () => void) => {
    setOffered(undefined)
    // A held Enter would press what gets the focus.
    ignoreHeldKey()
    focusUnder()
    copyIt()
  }
  // Also with no `refocus`: Tab goes on from there, and a click moves the focus afterwards.
  const closeOffered = () => {
    setOffered(undefined)
    focusUnder()
  }
  const measure = () => {
    const shown = nameText.current
    if (shown === null) return
    setCut(getComputedStyle(shown).display === "none" || shown.scrollWidth > shown.clientWidth)
  }

  const actions = commands
    .commands({ ...commands.now(), ...published })
    .filter((command): command is Action => command._tag === "Action")

  return (
    <>
      <DropdownMenu
        modal={false}
        open={open}
        onOpenChange={(next) => {
          if (!next) {
            stopWaiting()
            return setOpen(false)
          }
          setOffered(undefined)
          setSaid(undefined)
          openOnceListed()
        }}
      >
        <DropdownMenuTrigger
          ref={button}
          className="title-bar-session"
          aria-label={`Session ${name}`}
          title={cut ? `Session ${name}` : "Session menu"}
          onPointerEnter={measure}
          onFocus={measure}
        >
          <span className="title-bar-session-label">Session</span>
          <span ref={nameText} className="title-bar-session-name" data-testid="session-name">
            {name}
          </span>
          <History aria-hidden className="title-bar-session-icon" />
          <ChevronDown aria-hidden className="title-bar-session-caret" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          collisionPadding={8}
          className="w-80 max-w-[calc(100vw-1rem)]"
          aria-describedby={about}
          onCloseAutoFocus={after.onCloseAutoFocus}
        >
          <p id={about} className="px-2 py-1.5 text-xs text-muted-foreground">
            A session is one run through a runbook, saved as you go.
          </p>
          {ROWS.map((ids, group) => (
            <Fragment key={ids.join()}>
              {group === 0 ? null : <DropdownMenuSeparator />}
              {ids.includes("switchSession") && recent.length > 0 ? (
                <DropdownMenuGroup aria-labelledby={recentHeading}>
                  <DropdownMenuLabel id={recentHeading}>Recent</DropdownMenuLabel>
                  {recent.map((each) => (
                    <RecentRow
                      key={each.session}
                      session={each}
                      onSelect={() => after.later(() => requests.openSession(each))}
                    />
                  ))}
                </DropdownMenuGroup>
              ) : null}
              {ids
                .flatMap((id) => actions.filter((action) => action.id === id))
                .map(({ id, label, icon: Icon, disabled, run }) => {
                  const written =
                    id === "copyRunbookPath"
                      ? path
                      : id === "copySessionFolder"
                        ? folder
                        : undefined
                  return (
                    <DropdownMenuItem
                      key={id}
                      disabled={disabled === true}
                      onSelect={() =>
                        after.later(written === undefined ? run : () => copyPath(written))
                      }
                      onContextMenu={(event) => {
                        if (written !== undefined) offerBoth(event, written)
                      }}
                      onKeyDown={(event) => {
                        if (written !== undefined && askedForMenu(event)) offerBoth(event, written)
                      }}
                    >
                      <Icon className="size-4" />
                      {label}
                    </DropdownMenuItem>
                  )
                })}
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Popover open={naming || said !== undefined}>
        <PopoverAnchor virtualRef={anchor} />
        <PopoverContent
          ref={(box) => {
            if (box !== null) setOpeners(box, openersUnder)
          }}
          // Next step's shortcut and Find treat a dialog as something over the page.
          role="group"
          align="start"
          collisionPadding={8}
          className="flex max-h-(--radix-popover-content-available-height) flex-col w-auto max-w-[calc(100vw-1rem)] overflow-y-auto p-2 text-xs wrap-anywhere data-[state=closed]:animate-none"
          onOpenAutoFocus={stay}
          onCloseAutoFocus={stay}
          onInteractOutside={stay}
          onEscapeKeyDown={(event) => {
            event.preventDefault()
            if (!event.repeat) ignoreHeldKey()
            closeBox(naming)
          }}
          // A press beside the field would blur it, which leaves the name as it was.
          onMouseDown={(event) => {
            if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
          }}
          {...FIND_IGNORE}
          {...KEEPS_FOCUS}
        >
          {naming ? (
            <NameField
              // Not by the name, which can change before the rename it asked for answers.
              key={session}
              engine={engine}
              session={session}
              name={name}
              onDone={closeBox}
            />
          ) : (
            <p className={said?.failed === true ? "text-destructive" : undefined}>{said?.words}</p>
          )}
        </PopoverContent>
      </Popover>
      {offered === undefined
        ? null
        : // Outside the header, whose container queries can frame what is fixed and hide it.
          createPortal(
            <div className="session-path-menu" {...FIND_IGNORE}>
              <PathMenu
                place={offered}
                openers={openersUnder}
                onAsWritten={() => chooseOffered(() => copy(offered.path, PATH_COPIED_FOR_MS))}
                onForShell={() => chooseOffered(() => copyPath(offered.path))}
                onClose={closeOffered}
              />
            </div>,
            globalThis.document.body,
          )}
      <StatusRegion said={said} />
    </>
  )
}
