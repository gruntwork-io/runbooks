import { Effect, Fiber, Function } from "effect"
import { RefreshCw } from "lucide-react"
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from "react"
import { fieldLabel, markedOneLine } from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"
import { listPlace } from "@runbooks/ui/list-place"
import { Popover, PopoverAnchor, PopoverContent } from "@runbooks/ui/popover"
import { ignoreStillPointer } from "@runbooks/ui/still-pointer"
import { type Said, StatusRegion } from "./announced.tsx"
import { goToBlock, PagesContext } from "./blockLink.tsx"
import { useListBasis } from "./following.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { ScriptText } from "./scriptText.tsx"
import { isHandedFocus } from "./stepFocus.ts"
import { heardName, type NameOf } from "./stepName.ts"
import type { Suggested } from "./suggest.ts"

const TYPED_AFTER_MILLIS = 150
const SLOW_AFTER_MILLIS = 300
const TALLEST = 300
/** The panel's `min-w`. */
const NARROWEST = 288
const EDGE = 8
const CARET_KEYS: ReadonlySet<string> = new Set([
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
])

type Item = Extract<Suggested, { readonly _tag: "Items" }>["items"][number]
type SignIn = Extract<Suggested, { readonly _tag: "SignIn" }>

type Row = { readonly _tag: "Item"; readonly item: Item } | { readonly _tag: "Refresh" } | SignIn

export interface Suggesting {
  readonly name: string
  readonly field: string
  readonly signIn: string
  readonly ask: (query: string, refresh: boolean) => Effect.Effect<Suggested>
  readonly onPage: ReadonlySet<string>
  readonly nameOf: NameOf
}

interface Asked {
  readonly query: string
  readonly typed?: true
  readonly refresh?: true
}

interface Mark {
  readonly row: Row
  readonly at: number | undefined
  readonly by: "keys" | "pointer"
}

interface Given {
  readonly rows: ReadonlyArray<Row>
  readonly notes: ReadonlyArray<string>
  readonly said: Said
  readonly offered: boolean
}

const REFRESH = { _tag: "Refresh" } as const
const READING = "Reading the list…"

const placeAt = (box: DOMRect) => {
  const width = Math.max(box.width, Math.min(NARROWEST, window.innerWidth - 2 * EDGE))
  const past = window.innerWidth - EDGE - box.left - width
  return { ...listPlace(box, TALLEST), alignOffset: Math.min(0, past) }
}

const signInWords = (name: string): string => `For suggestions, do this step first: ${name}`

const waitingFor = (read: string): string => (read.includes(".") ? read : fieldLabel(read))

function sameRow(one: Row, other: Row): boolean {
  switch (one._tag) {
    case "Item":
      return other._tag === "Item" && other.item.value === one.item.value
    case "Refresh":
      return other._tag === "Refresh"
    case "SignIn":
      return other._tag === "SignIn" && other.block === one.block
    default:
      return Function.absurd(one)
  }
}

function holds(rows: ReadonlyArray<Row>, at: number | undefined, row: Row): boolean {
  const there = at === undefined ? undefined : rows[at]
  return there !== undefined && sameRow(there, row)
}

function carried(mark: Mark | undefined, rows: ReadonlyArray<Row>): Mark | undefined {
  if (mark?.by !== "keys" || holds(rows, mark.at, mark.row)) return mark
  const at = rows.findIndex((row) => sameRow(row, mark.row))
  return at === -1 ? undefined : { ...mark, at }
}

function answered(
  reply: Suggested,
  query: string,
  onPage: ReadonlySet<string>,
  nameOf: NameOf,
): Pick<Given, "rows" | "notes"> {
  switch (reply._tag) {
    case "Items": {
      const none = query.trim() === "" ? "Nothing is listed." : "No match found."
      return {
        rows: [...reply.items.map((item) => ({ _tag: "Item", item }) as const), REFRESH],
        notes: [
          ...(reply.note === undefined ? [] : [reply.note]),
          ...(reply.items.length === 0 && !reply.more ? [none] : []),
          ...(reply.more ? ["Not all are listed. Type to find others, or enter your own."] : []),
        ],
      }
    }
    case "SignIn":
      return onPage.has(reply.block)
        ? { rows: [reply], notes: [] }
        : { rows: [], notes: [`${signInWords(nameOf(reply.block))}.`] }
    case "Waiting":
      return { rows: [], notes: [`Waiting for ${reply.on.map(waitingFor).join(", ")}.`] }
    case "Unavailable":
      return { rows: [REFRESH], notes: [reply.message] }
    case "Refused":
      return { rows: [REFRESH], notes: [reply.said] }
    case "NotOffered":
      return { rows: [], notes: [] }
    default:
      return Function.absurd(reply)
  }
}

function givenBy(
  reply: Suggested,
  query: string,
  onPage: ReadonlySet<string>,
  nameOf: NameOf,
): Given {
  const { rows, notes } = answered(reply, query, onPage, nameOf)
  const heard = answered(reply, query, onPage, (block) => heardName(nameOf(block))).notes
  const count = rows.filter(({ _tag }) => _tag === "Item").length
  const words = [
    ...(count === 0 ? [] : [`${count} ${count === 1 ? "suggestion" : "suggestions"}.`]),
    ...rows.flatMap((row) =>
      row._tag === "SignIn" ? [markedOneLine(`${signInWords(heardName(nameOf(row.block)))}.`)] : [],
    ),
    ...heard.map(markedOneLine),
  ].join(" ")
  return { rows, notes, said: { words }, offered: reply._tag !== "NotOffered" }
}

const textsOf = ({ label, value, detail }: Item): ReadonlyArray<string> => [
  label,
  ...(value === label || value === detail ? [] : [value]),
  ...(detail === undefined || detail === label ? [] : [detail]),
]

function RowText({ row, nameOf }: { readonly row: Row; readonly nameOf: NameOf }): ReactNode {
  switch (row._tag) {
    case "Item": {
      const [label = "", ...others] = textsOf(row.item)
      return (
        <>
          <span className="min-w-0 wrap-anywhere">
            <ScriptText text={label} oneLine />
          </span>
          {others.map((text, index) => (
            <span key={index} className="min-w-0 wrap-anywhere text-muted-foreground">
              <ScriptText text={text} oneLine />
            </span>
          ))}
        </>
      )
    }
    case "Refresh":
      return (
        <>
          <RefreshCw aria-hidden="true" className="size-3.5 shrink-0" />
          Refresh the list
        </>
      )
    case "SignIn":
      return (
        <span className="min-w-0 wrap-anywhere">
          <ScriptText text={signInWords(nameOf(row.block))} oneLine />
        </span>
      )
    default:
      return Function.absurd(row)
  }
}

export function SuggestInput({
  suggesting: { name, field: fieldName, signIn, ask, onPage, nameOf },
  chosen,
  stays = false,
  onText,
  onPick,
  onEnter,
  onBlur,
  ...input
}: Omit<ComponentProps<"input">, "onChange" | "onKeyDown"> & {
  readonly suggesting: Suggesting
  readonly chosen: ReadonlyArray<unknown>
  readonly stays?: boolean
  readonly onText: (text: string) => void
  readonly onPick: (value: string) => void
  readonly onEnter?: () => void
}) {
  const id = useId()
  const pages = useContext(PagesContext)
  const [asked, setAsked] = useState<Asked | undefined>(undefined)
  const [given, setGiven] = useState<Given | undefined>(undefined)
  const [slow, setSlow] = useState(false)
  const [mark, setMark] = useState<Mark | undefined>(undefined)
  const rows = given?.rows ?? []
  const marked = mark !== undefined && holds(rows, mark.at, mark.row) ? mark.at : undefined
  const keyed = mark?.by === "keys" ? marked : undefined
  const [offered, setOffered] = useState(true)
  const [place, setPlace] = useState<ReturnType<typeof placeAt>>()
  const field = useRef<HTMLInputElement>(null)
  const away = useRef(false)
  const wheeled = useRef(false)
  const pointed = useRef<{ readonly row: Row; readonly at: number | undefined }>(undefined)

  const basis = useListBasis(asked !== undefined, fieldName, signIn)
  const [readUnder, setReadUnder] = useState(basis)
  // While it renders, so that no row of a list read under something else can be picked.
  if (basis !== readUnder) {
    setReadUnder(basis)
    if (basis !== "" && readUnder !== "" && asked !== undefined) {
      setAsked({ query: asked.query })
      setGiven(undefined)
      setMark(undefined)
      setSlow(true)
    }
  }

  const answer = useEffectEvent(({ query, typed, refresh }: Asked) =>
    Effect.gen(function* () {
      yield* Effect.forkChild(
        Effect.andThen(
          Effect.sleep(SLOW_AFTER_MILLIS),
          Effect.sync(() => {
            wheeled.current = false
            setSlow(true)
          }),
        ),
      )
      if (typed) yield* Effect.sleep(TYPED_AFTER_MILLIS)
      const next = givenBy(yield* ask(query, refresh === true), query, onPage, nameOf)
      setGiven(next)
      setOffered(next.offered)
      setSlow(false)
      setMark((before) => carried(before, next.rows))
      wheeled.current = false
    }),
  )
  useEffect(() => {
    if (asked === undefined) return
    const fiber = Effect.runFork(answer(asked))
    return () => {
      Effect.runFork(Fiber.interrupt(fiber))
    }
  }, [asked])
  useEffect(() => {
    if (keyed !== undefined)
      globalThis.document.getElementById(`${id}-${keyed}`)?.scrollIntoView({ block: "nearest" })
  }, [id, keyed])

  const close = () => {
    setAsked(undefined)
    setGiven(undefined)
    setSlow(false)
    setMark(undefined)
  }
  const { readOnly = false } = input
  if (readOnly && asked !== undefined) close()
  const openFor = (next: Asked) => {
    if (readOnly) return
    if (asked === undefined) {
      pointed.current = undefined
      wheeled.current = false
      if (field.current !== null) setPlace(placeAt(field.current.getBoundingClientRect()))
    }
    setAsked(next)
  }
  const open = () => {
    if (asked === undefined) openFor({ query: "" })
  }
  const listAll = () => {
    if (asked !== undefined && asked.query !== "") setAsked({ query: "" })
  }
  const notes = [...(given?.notes ?? []), ...(slow ? [READING] : [])]
  const lists = asked !== undefined && rows.length > 0

  const choose = (row: Row) => {
    wheeled.current = false
    switch (row._tag) {
      case "Item":
        onPick(row.item.value)
        if (stays) listAll()
        else close()
        return
      case "Refresh":
        setAsked({ query: asked?.query ?? "", refresh: true })
        return
      case "SignIn":
        close()
        goToBlock(pages.show, globalThis.document, row.block, "always")
        return
      default:
        Function.absurd<void>(row)
    }
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (readOnly) return
    const modified = event.metaKey || event.ctrlKey || event.shiftKey
    const adds = event.key === "Enter" && onEnter !== undefined
    if (keyed !== undefined && !event.nativeEvent.isComposing && CARET_KEYS.has(event.key))
      setMark(undefined)
    if (event.nativeEvent.isComposing || (modified && !adds)) return
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        if (!offered) return
        event.preventDefault()
        if (event.altKey) {
          if (event.key === "ArrowDown") open()
          else close()
        } else if (asked === undefined) open()
        else if (rows.length > 0) {
          const from = marked ?? (event.key === "ArrowDown" ? -1 : 0)
          const step = event.key === "ArrowDown" ? 1 : -1
          const at = (from + step + rows.length) % rows.length
          const row = rows[at]
          wheeled.current = false
          if (row !== undefined) setMark({ row, at, by: "keys" })
        }
        return
      case "Escape":
        close()
        return
      case "Enter": {
        const row = modified || keyed === undefined ? undefined : rows[keyed]
        if (row !== undefined) {
          event.preventDefault()
          ignoreHeldKey()
          choose(row)
        } else if (onEnter !== undefined) {
          event.preventDefault()
          onEnter()
          listAll()
        } else close()
      }
    }
  }
  return (
    <>
      <Popover
        open={asked !== undefined && (rows.length > 0 || notes.length > 0)}
        onOpenChange={(next) => {
          if (!next) close()
        }}
      >
        <PopoverAnchor asChild>
          <input
            {...input}
            {...(offered
              ? {
                  role: "combobox",
                  "aria-autocomplete": "list",
                  "aria-expanded": lists,
                  "aria-controls": lists ? `${id}-list` : undefined,
                  "aria-activedescendant":
                    lists && keyed !== undefined ? `${id}-${keyed}` : undefined,
                }
              : {})}
            ref={field}
            type="text"
            autoComplete="off"
            onChange={(event) => {
              if (readOnly) return
              onText(event.target.value)
              openFor({ query: event.target.value, typed: true })
              setMark(undefined)
            }}
            onFocus={() => {
              if (!away.current && !isHandedFocus()) open()
              away.current = false
            }}
            onClick={open}
            onBlur={(event) => {
              onBlur?.(event)
              away.current = globalThis.document.activeElement === event.currentTarget
              if (!away.current) close()
            }}
            onKeyDown={keyDown}
          />
        </PopoverAnchor>
        <PopoverContent
          role="presentation"
          align="start"
          alignOffset={place?.alignOffset}
          side={place?.side}
          avoidCollisions={false}
          className="flex w-(--radix-popover-trigger-width) max-w-[calc(100vw-2rem)] min-w-[min(18rem,calc(100vw-1rem))] flex-col overflow-y-auto p-1 data-[state=closed]:animate-none dark:scheme-dark"
          style={{ maxHeight: place?.height }}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey) event.preventDefault()
          }}
          onInteractOutside={(event) => {
            if (event.target === field.current) event.preventDefault()
          }}
          onMouseDown={(event) => event.preventDefault()}
        >
          {notes.map((note, index) => (
            <p key={index} className="px-2 py-1.5 text-sm wrap-anywhere text-muted-foreground">
              <ScriptText text={note} oneLine />
            </p>
          ))}
          {rows.length === 0 ? null : (
            <div
              role="listbox"
              id={`${id}-list`}
              aria-label={`Suggestions for ${name}`}
              className="min-h-8 overflow-x-hidden overflow-y-auto"
              onPointerMoveCapture={ignoreStillPointer()}
              onWheel={() => {
                wheeled.current = true
              }}
              // Chromium also sends a leave as the list moves under a resting pointer, then an enter.
              onPointerLeave={() => {
                if (pointed.current) pointed.current = { ...pointed.current, at: undefined }
                setMark((before) =>
                  before?.by === "pointer" ? { ...before, at: undefined } : before,
                )
              }}
            >
              {rows.map((row, index) => {
                const picked = row._tag === "Item" && chosen.includes(row.item.value)
                return (
                  <div
                    key={`${index} ${row._tag === "Item" ? row.item.value : row._tag}`}
                    role="option"
                    id={`${id}-${index}`}
                    aria-selected={index === keyed}
                    aria-checked={picked ? true : undefined}
                    className={cn(
                      "flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm select-none",
                      index === marked && "bg-accent text-accent-foreground",
                      row._tag === "Refresh" && "text-muted-foreground",
                      row._tag === "SignIn" && "underline underline-offset-2",
                    )}
                    onPointerEnter={(event) => {
                      // A tap comes with no move.
                      const put = wheeled.current || event.pointerType === "touch"
                      pointed.current = {
                        row: put ? row : (pointed.current?.row ?? row),
                        at: index,
                      }
                      if (wheeled.current) setMark({ row, at: index, by: "pointer" })
                      else
                        setMark((before) =>
                          before?.by === "pointer" ? { ...before, at: index } : before,
                        )
                    }}
                    onPointerMove={() => {
                      wheeled.current = false
                      pointed.current = { row, at: index }
                      if (mark?.by !== "pointer" || marked !== index)
                        setMark({ row, at: index, by: "pointer" })
                    }}
                    onClick={() => {
                      // A list that moved puts a row under a resting pointer that nobody pointed at.
                      const put = pointed.current
                      if (put?.at !== index || sameRow(put.row, row)) choose(row)
                    }}
                  >
                    {row._tag === "Item" ? (
                      <span className="form-choices-mark" aria-hidden="true">
                        {picked ? "✓" : ""}
                      </span>
                    ) : null}
                    <RowText row={row} nameOf={nameOf} />
                  </div>
                )
              })}
            </div>
          )}
        </PopoverContent>
      </Popover>
      <StatusRegion said={given?.said} />
    </>
  )
}
