import { Effect, Fiber } from "effect"
import {
  type ComponentProps,
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from "react"
import { cn } from "@runbooks/ui/cn"
import { Popover, PopoverAnchor, PopoverContent } from "@runbooks/ui/popover"
import { type Said, StatusRegion } from "./announced.tsx"
import { ScriptText } from "./scriptText.tsx"
import type { Suggested } from "./suggest.ts"

const TYPED_AFTER_MILLIS = 150
const NONE = -1

type Item = Extract<Suggested, { readonly _tag: "Items" }>["items"][number]
export interface Suggesting {
  readonly name: string
  readonly ask: (query: string) => Effect.Effect<Suggested>
}

interface Asked {
  readonly query: string
  readonly typed?: true
}

interface Given {
  readonly items: ReadonlyArray<Item>
  readonly said: Said
  readonly offered: boolean
}

function givenBy(reply: Suggested): Given {
  const items = reply._tag === "Items" ? reply.items : []
  const words =
    items.length === 0
      ? ""
      : `${items.length} ${items.length === 1 ? "suggestion" : "suggestions"}.`
  return { items, said: { words }, offered: reply._tag !== "NotOffered" }
}

const textsOf = ({ label, value, detail }: Item): ReadonlyArray<string> => [
  label,
  ...(value === label || value === detail ? [] : [value]),
  ...(detail === undefined || detail === label ? [] : [detail]),
]

function ItemText({ item }: { readonly item: Item }) {
  const [label = "", ...others] = textsOf(item)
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

export function SuggestInput({
  suggesting: { name, ask },
  chosen,
  onText,
  onPick,
  onBlur,
  ...input
}: Omit<ComponentProps<"input">, "onChange" | "onKeyDown"> & {
  readonly suggesting: Suggesting
  readonly chosen: ReadonlyArray<unknown>
  readonly onText: (text: string) => void
  readonly onPick: (value: string) => void
}) {
  const id = useId()
  const [asked, setAsked] = useState<Asked | undefined>(undefined)
  const [given, setGiven] = useState<Given | undefined>(undefined)
  const [active, setActive] = useState(NONE)
  const [offered, setOffered] = useState(true)
  const field = useRef<HTMLInputElement>(null)
  const away = useRef(false)

  const answer = useEffectEvent(({ query, typed }: Asked) =>
    Effect.gen(function* () {
      if (typed) yield* Effect.sleep(TYPED_AFTER_MILLIS)
      const next = givenBy(yield* ask(query))
      setGiven(next)
      setOffered(next.offered)
      setActive(NONE)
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
    if (active !== NONE)
      globalThis.document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" })
  }, [id, active])

  const close = () => {
    setAsked(undefined)
    setGiven(undefined)
    setActive(NONE)
  }
  const open = () => {
    if (asked === undefined) setAsked({ query: "" })
  }
  const items = given?.items ?? []
  const lists = asked !== undefined && items.length > 0

  const choose = (item: Item) => {
    onPick(item.value)
    close()
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.shiftKey) return
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        if (!offered) return
        event.preventDefault()
        if (asked === undefined) open()
        else if (items.length > 0)
          setActive(
            event.key === "ArrowDown"
              ? (active + 1) % items.length
              : active <= 0
                ? items.length - 1
                : active - 1,
          )
        return
      case "Escape":
        close()
        return
      case "Enter": {
        const item = items[active]
        if (item !== undefined) {
          event.preventDefault()
          choose(item)
        } else close()
      }
    }
  }
  return (
    <>
      <Popover
        open={lists}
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
                  "aria-activedescendant": lists && active !== NONE ? `${id}-${active}` : undefined,
                }
              : {})}
            ref={field}
            type="text"
            autoComplete="off"
            onChange={(event) => {
              onText(event.target.value)
              setAsked({ query: event.target.value, typed: true })
              setActive(NONE)
            }}
            onFocus={() => {
              if (!away.current) open()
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
          className="w-(--radix-popover-trigger-width) max-w-[calc(100vw-2rem)] min-w-72 p-1 data-[state=closed]:animate-none"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            if (event.target === field.current) event.preventDefault()
          }}
          onMouseDown={(event) => event.preventDefault()}
        >
          <div
            role="listbox"
            id={`${id}-list`}
            aria-label={`Suggestions for ${name}`}
            className="max-h-[300px] overflow-x-hidden overflow-y-auto dark:scheme-dark"
          >
            {items.map((item, index) => {
              const picked = chosen.includes(item.value)
              return (
                <div
                  key={index}
                  role="option"
                  id={`${id}-${index}`}
                  aria-selected={index === active}
                  aria-checked={picked ? true : undefined}
                  className={cn(
                    "flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm select-none hover:bg-accent",
                    index === active && "bg-accent text-accent-foreground",
                  )}
                  onClick={() => choose(item)}
                >
                  <span className="form-choices-mark" aria-hidden="true">
                    {picked ? "✓" : ""}
                  </span>
                  <ItemText item={item} />
                </div>
              )
            })}
          </div>
        </PopoverContent>
      </Popover>
      <StatusRegion said={given?.said} />
    </>
  )
}
