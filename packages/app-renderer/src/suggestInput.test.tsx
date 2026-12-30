import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { type ReactNode, useContext, useEffect, useState } from "react"
import { BlockId, type BlockView, DocumentView, FieldView } from "@runbooks/core/protocol"
import type { FieldValue } from "./formView.tsx"
import type { SuggestAsk, Suggested } from "./suggest.ts"
import { installDom, scrolledTo } from "./testDom.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { secondClickArrives } from "./test-utils/secondClick.ts"

const uninstall = installDom()
afterAll(uninstall)
const {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within: inside,
} = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { PagesContext } = await import("./blockLink.tsx")
const { FormView } = await import("./formView.tsx")
const { FollowingContext } = await import("./following.ts")
const { makeLiveStore } = await import("./live.ts")
const { followStepFocus } = await import("./stepFocus.ts")
quickTimers()
afterEach(cleanup)

const LOGIN = Schema.decodeSync(BlockId)("login")
const OVERRIDE = String.fromCodePoint(0x202e)
const ZERO_WIDTH = String.fromCodePoint(0x200b)
const HIDDEN = `${OVERRIDE}${ZERO_WIDTH}\n`
const DRAWN = "U+202EU+200BU+000A"

type Values = Readonly<Record<string, FieldValue>>

const SUGGEST = { suggest: { block: "login", list: "region", value: "id" } }

const fieldOf = (name: string, type: "string" | "list", rest: object = SUGGEST) =>
  Schema.decodeUnknownSync(FieldView)(
    {
      name,
      type,
      description: { type: "root", children: [] },
      required: false,
      sensitive: false,
      validations: [],
      reviewed: false,
      linkedDefault: false,
      unresolved: [],
      ...rest,
    },
    { onExcessProperty: "error" },
  )

const listOf = (
  ...items: ReadonlyArray<readonly [value: string, label: string, detail?: string]>
) =>
  ({
    _tag: "Items",
    more: false,
    items: items.map(([value, label, detail]) => ({
      value,
      label,
      ...(detail === undefined ? {} : { detail }),
    })),
  }) as const

const REGIONS = listOf(
  ["us-east-1", "us-east-1", "US East (N. Virginia)"],
  ["eu-west-1", "eu-west-1", "Europe (Ireland)"],
)
const ACCOUNTS = listOf(["111", "production", "111"], ["222", "staging", "222"])

const valued = (field: FieldView, value: FieldValue | undefined): FieldView => {
  if (value === undefined) return field
  const { parts, ...rest } = field
  const linked = parts !== undefined && value === field.default
  return { ...rest, ...(linked ? { parts } : {}), value: { _tag: "Shown", value } } as FieldView
}

type Answer = Suggested | Promise<Suggested>

function Following({
  live,
  children,
}: {
  readonly live: ReturnType<typeof makeLiveStore>
  readonly children: ReactNode
}) {
  const following = useContext(FollowingContext)
  return <FollowingContext value={{ ...following, live }}>{children}</FollowingContext>
}

function form(
  fields: ReadonlyArray<FieldView>,
  answer: (ask: SuggestAsk) => Answer = () => REGIONS,
  {
    offers = true,
    onPage = [],
    live = makeLiveStore(),
    inStep = false,
  }: {
    offers?: boolean
    onPage?: ReadonlyArray<string>
    live?: ReturnType<typeof makeLiveStore>
    inStep?: boolean
  } = {},
) {
  const asked: SuggestAsk[] = []
  const stopped: SuggestAsk[] = []
  const sent: Values[] = []
  const left: string[] = []
  const suggest = (ask: SuggestAsk) =>
    Effect.suspend(() => {
      asked.push(ask)
      const given = answer(ask)
      return given instanceof Promise ? Effect.promise(() => given) : Effect.succeed(given)
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => stopped.push(ask))))
  let setRunning: (locked: boolean) => void = () => {}
  function Page() {
    const [values, setValues] = useState<Values>({})
    const [locked, setLocked] = useState(false)
    useEffect(() => {
      setRunning = setLocked
    }, [])
    return (
      <>
        <FormView
          shownErrors={{ _tag: "Left", fields: new Set() }}
          onLeave={(name) => left.push(name)}
          fields={fields.map((field) => valued(field, values[field.name]))}
          sections={[]}
          sequence={undefined}
          locked={locked}
          enter={(entered) =>
            Effect.sync(() => {
              sent.push(entered)
              setValues((before) => ({ ...before, ...entered }))
              return undefined
            })
          }
          pick={() => Effect.succeed({ _tag: "Cancelled" })}
          preview={() => Effect.succeed({ _tag: "Failed", said: "" })}
          suggest={offers ? suggest : undefined}
          runbook="/work/runbook.mdx"
          session="s-1"
          onPage={new Set(onPage)}
        />
        <button type="button">After</button>
      </>
    )
  }
  render(
    <Following live={live}>
      {inStep ? (
        <section data-block-index="0" data-class="form">
          <Page />
        </section>
      ) : (
        <Page />
      )}
    </Following>,
  )
  const lock = (locked: boolean) => act(() => setRunning(locked))
  return { asked, stopped, sent, left, lock, user: userEvent.setup() }
}

const box = (name = "Region") => screen.getByRole<HTMLInputElement>("combobox", { name })
const list = () => screen.queryByRole("listbox")
const rows = async () => {
  await waitFor(() => expect(list()).not.toBeNull())
  return screen.getAllByRole("option").map((row) => row.textContent)
}
const row = (text: string) => screen.getByRole("option", { name: new RegExp(text) })
const active = () => {
  const id = box().getAttribute("aria-activedescendant")
  return id === null ? undefined : document.getElementById(id)?.textContent
}
const shaded = () =>
  screen
    .getAllByRole("option")
    .filter((each) => [...each.classList].some((name) => name.endsWith("bg-accent")))
    .map((each) => each.textContent)
const selected = () =>
  screen
    .getAllByRole("option")
    .filter((each) => each.getAttribute("aria-selected") === "true")
    .map((each) => each.textContent)
function pointerMove(element: Element, movementX = 1) {
  const event = createEvent.pointerMove(element, { pointerType: "mouse" })
  Object.defineProperties(event, { movementX: { value: movementX }, movementY: { value: 0 } })
  fireEvent(element, event)
}
const arrow = (key: "ArrowDown" | "ArrowUp", held: object = {}) => {
  let unprevented = false
  act(() => {
    unprevented = fireEvent.keyDown(box(), { key, ...held })
  })
  return !unprevented
}
const later = (millis: number) =>
  act(async () => {
    await Bun.sleep(millis)
  })
const popup = () => document.querySelector('[data-slot="popover-content"]')?.textContent ?? ""

describe("a field with suggestions", () => {
  it("lists all of them when it is focused, before anything is typed, with none taken and the caret still in it", async () => {
    const { asked, sent, user } = form([fieldOf("Region", "string")])
    expect(list()).toBeNull()
    await user.tab()
    expect(await rows()).toEqual([
      "us-east-1US East (N. Virginia)",
      "eu-west-1Europe (Ireland)",
      "Refresh the list",
    ])
    expect(asked).toEqual([{ field: "Region", query: "", refresh: false }])
    expect(screen.getByRole("listbox", { name: "Suggestions for Region" })).toBeDefined()
    expect(document.activeElement).toBe(box())
    expect(box().getAttribute("aria-expanded")).toBe("true")
    expect(active()).toBeUndefined()
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("2 suggestions."))
    expect(sent).toEqual([])
  })

  it("ties the box to the list and the row it is on, in a panel that is no dialog", async () => {
    const { user } = form([fieldOf("Region", "string")], () => listOf(["eu-west-1", "Ireland"]))
    expect(box().getAttribute("aria-autocomplete")).toBe("list")
    expect(box().getAttribute("aria-expanded")).toBe("false")
    expect(box().hasAttribute("aria-controls")).toBe(false)
    await user.tab()
    await rows()
    await user.keyboard("{ArrowDown}")
    expect(box().getAttribute("aria-controls")).toBe(list()!.id)
    expect(box().getAttribute("aria-activedescendant")).toBe(row("Ireland").id)
    expect(screen.queryByRole("dialog")).toBeNull()
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 suggestion."))
  })

  it("is a plain text box once no list is offered, until a later opening is answered", async () => {
    const answers: Suggested[] = [{ _tag: "NotOffered" }, REGIONS]
    const { asked, user } = form([fieldOf("Region", "string")], () => answers.shift()!)
    await user.tab()
    const plain = screen.getByRole<HTMLInputElement>("textbox", { name: "Region" })
    for (const name of ["role", "aria-autocomplete", "aria-expanded", "aria-controls"])
      expect(plain.hasAttribute(name)).toBe(false)
    await user.tab()
    await user.tab({ shift: true })
    expect(await rows()).toHaveLength(3)
    expect(box()).toBe(plain)
    expect(asked).toHaveLength(2)
  })

  it("gives the field the value of the one clicked, closes, keeps the caret in the field and marks it as chosen the next time", async () => {
    const { asked, left, sent, user } = form([fieldOf("Account", "string")], () => ACCOUNTS)
    await user.click(box("Account"))
    expect(await rows()).toEqual(["production111", "staging222", "Refresh the list"])
    await user.click(row("staging"))
    expect(sent).toEqual([{ Account: "222" }])
    expect(box("Account").value).toBe("222")
    expect(list()).toBeNull()
    expect(secondClickArrives()).toBe(false)
    expect(document.activeElement).toBe(box("Account"))
    expect(left).toEqual([])
    await user.click(box("Account"))
    await rows()
    expect(asked.map(({ query }) => query)).toEqual(["", ""])
    expect(row("staging").getAttribute("aria-checked")).toBe("true")
    expect(row("staging").textContent).toStartWith("✓")
    expect(row("production").getAttribute("aria-checked")).toBeNull()
  })

  it("asks once for what was typed, once typing pauses, no longer than the engine takes, and stops asking for what it no longer needs", async () => {
    const held = Promise.withResolvers<Suggested>()
    const { asked, stopped, user } = form([fieldOf("Region", "string")], ({ query }) =>
      query === "" ? held.promise : listOf([`${query.slice(0, 9)}-1`, "found"]),
    )
    await user.click(box())
    await user.type(box(), "eu-")
    expect(await rows()).toEqual(["foundeu--1", "Refresh the list"])
    expect(asked.map(({ query }) => query)).toEqual(["", "eu-"])
    expect(stopped.map(({ query }) => query)).toEqual([""])
    held.resolve(REGIONS)
    await later(20)
    expect(await rows()).toEqual(["foundeu--1", "Refresh the list"])
  })

  it("moves through the list with Down and Up, around both ends, and takes the one it is on with Enter", async () => {
    const { sent, user } = form([fieldOf("Region", "string")])
    await user.tab()
    await rows()
    await user.keyboard("{ArrowUp}")
    expect(active()).toBe("Refresh the list")
    await user.keyboard("{ArrowDown}")
    expect(active()).toStartWith("us-east-1")
    await user.keyboard("{ArrowDown}")
    expect(active()).toStartWith("eu-west-1")
    expect(row("eu-west-1").getAttribute("aria-selected")).toBe("true")
    expect(row("us-east-1").getAttribute("aria-selected")).toBe("false")
    await user.keyboard("{Enter}")
    expect(sent).toEqual([{ Region: "eu-west-1" }])
    expect(list()).toBeNull()
    await user.keyboard("{ArrowDown}")
    await rows()
    expect(active()).toBeUndefined()
    await user.keyboard("{Escape}x")
    await rows()
  })

  it("keeps what was typed on Enter and on Escape, which close the list, and goes on to the next control with Tab", async () => {
    const { asked, left, sent, user } = form([fieldOf("Region", "string")])
    for (const key of ["{Enter}", "{Escape}"]) {
      await user.type(box(), "x")
      await rows()
      await user.keyboard(key)
      expect(list()).toBeNull()
      expect(document.activeElement).toBe(box())
    }
    expect(sent.at(-1)).toEqual({ Region: "xx" })
    await user.keyboard("{ArrowDown}")
    await rows()
    expect(asked.at(-1)?.query).toBe("")
    await user.tab()
    expect(list()).toBeNull()
    expect(document.activeElement?.textContent).toBe("After")
    expect(left).toEqual(["Region"])
    expect(sent).toHaveLength(2)
  })

  it("leaves the keys of an unfinished composition to it", async () => {
    const { sent, user } = form([fieldOf("Region", "string")])
    await user.tab()
    await rows()
    await user.keyboard("{ArrowDown}")
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true })
    fireEvent.keyDown(box(), { key: "ArrowDown", isComposing: true })
    expect(active()).toStartWith("us-east-1")
    expect(sent).toEqual([])
  })

  it.each([{ isComposing: true }, { shiftKey: true }, { ctrlKey: true }, { metaKey: true }])(
    "leaves Escape to the box with %j",
    async (held) => {
      const { user } = form([fieldOf("Region", "string")])
      await user.click(box())
      await rows()
      await user.keyboard("{ArrowDown}")
      fireEvent.keyDown(box(), { key: "Escape", ...held })
      await later(20)
      expect(list()).not.toBeNull()
      expect(active()).toStartWith("us-east-1")
    },
  )

  it("closes when a click lands elsewhere, and doesn't open again as the window takes the focus back", async () => {
    const { user } = form([fieldOf("Region", "string")])
    await user.click(box())
    await rows()
    await user.click(document.body)
    expect(list()).toBeNull()
    await user.click(box())
    await rows()
    await user.keyboard("{Escape}")
    fireEvent.blur(box())
    fireEvent.focus(box())
    await later(20)
    expect(list()).toBeNull()
  })

  it("opens no list that comes once the field was left or Escape was pressed", async () => {
    for (const leave of ["{Escape}", "{Tab}", "click"]) {
      const held = Promise.withResolvers<Suggested>()
      const { user } = form([fieldOf("Region", "string")], () => held.promise)
      await user.click(box())
      if (leave === "click") await user.click(document.body)
      else await user.keyboard(leave)
      held.resolve(REGIONS)
      await later(20)
      expect(list()).toBeNull()
      cleanup()
    }
  })

  it("stops asking once the form is gone", async () => {
    const held = Promise.withResolvers<Suggested>()
    const { stopped, user } = form([fieldOf("Region", "string")], () => held.promise)
    await user.click(box())
    cleanup()
    await Bun.sleep(20)
    expect(stopped).toHaveLength(1)
  })

  it("keeps the list it has when the box is clicked again", async () => {
    const { asked, user } = form([fieldOf("Region", "string")])
    await user.type(box(), "eu")
    await waitFor(() => expect(asked).toHaveLength(2))
    await rows()
    await user.click(box())
    await later(20)
    expect(list()).not.toBeNull()
    expect(asked).toHaveLength(2)
  })

  it("takes what was typed on an Enter pressed before the new list comes, not the row the old one was on", async () => {
    const { sent, user } = form([fieldOf("Region", "string")])
    await user.click(box())
    await rows()
    await user.keyboard("{ArrowDown}e{Enter}")
    expect(sent).toEqual([{ Region: "e" }])
  })

  it("shows no row of an earlier opening while the next list is on its way", async () => {
    const answers = [REGIONS, Promise.withResolvers<Suggested>().promise]
    const { user } = form([fieldOf("Region", "string")], () => answers.shift()!)
    await user.click(box())
    await rows()
    await user.keyboard("{Escape}{ArrowDown}")
    await later(20)
    expect(list()).toBeNull()
  })

  it("lists over a value the sign-in filled in once its link is cleared, and draws a link typed there as one once the field is left", async () => {
    const link = "{{ .outputs.login.AWS_REGION }}"
    const state = { _tag: "Ready", value: { _tag: "Shown", value: "us-east-1" } }
    const part = { _tag: "Part", key: "k", label: "login", written: link, sensitive: false, state }
    const { sent, user } = form([
      fieldOf("Region", "string", {
        suggest: { ...SUGGEST.suggest, prefill: "current" },
        default: link,
        linkedDefault: true,
        value: { _tag: "Shown", value: link },
        parts: [{ value: [part] }],
      }),
    ])
    expect(screen.queryByRole("combobox")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Clear linked value" }))
    expect(document.activeElement).toBe(box())
    await rows()
    await user.click(row("eu-west-1"))
    expect(sent).toEqual([{ Region: "" }, { Region: "eu-west-1" }])
    fireEvent.change(box(), { target: { value: link } })
    expect(box().value).toBe(link)
    await user.tab()
    await screen.findByRole("button", { name: "Clear linked value" })
  })

  it("reads the list again from its last row, for what is typed", async () => {
    const { asked, user } = form([fieldOf("Region", "string")])
    await user.type(box(), "eu")
    await rows()
    await user.click(row("Refresh the list"))
    await waitFor(() => expect(asked).toHaveLength(2))
    expect(asked.at(-1)).toEqual({ field: "Region", query: "eu", refresh: true })
    expect(await rows()).toHaveLength(3)
  })

  it("draws no list, and no role of one, where none can be given: a field no one can type in, a window that asks for none, and a field without one", async () => {
    const { asked, user } = form([
      fieldOf("Locked", "string", { ...SUGGEST, readOnly: "locked" }),
      fieldOf("Plain", "string", {}),
    ])
    await user.click(screen.getByRole("textbox", { name: "Plain" }))
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(asked).toEqual([])
    cleanup()
    form([fieldOf("Region", "string")], undefined, { offers: false })
    expect(screen.queryByRole("combobox")).toBeNull()
  })

  it("draws a cloud's own text with the characters a reader doesn't see marked, in a row, in a note and in what is announced", async () => {
    const { user } = form([fieldOf("Region", "string")], () => ({
      ...listOf([`a${HIDDEN}b`, `label${HIDDEN}`, `detail${HIDDEN}`]),
      note: `note${HIDDEN}`,
    }))
    await user.click(box())
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "1 suggestion. note[U+202E][U+200B][U+000A]",
      ),
    )
    expect(popup()).toStartWith(`note${DRAWN}`)
    expect((await rows())[0]).toBe(`label${DRAWN}a${DRAWN}bdetail${DRAWN}`)
    for (const hidden of [OVERRIDE, ZERO_WIDTH])
      expect(document.body.innerHTML).not.toContain(hidden)
    expect(popup()).not.toContain("\n")
    expect(screen.getByRole("status").textContent).not.toContain("\n")
  })
})

const EAST = "us-east-1US East (N. Virginia)"
const WEST = "eu-west-1Europe (Ireland)"

describe("the marked row of a list of suggestions", () => {
  const opened = async (type: "string" | "list" = "string", answer?: () => Answer) => {
    const page = form([fieldOf("Region", type)], answer)
    await page.user.click(box())
    await rows()
    return page
  }

  it("is one at a time, the one the keys or the pointer chose last, and the keys go on from it", async () => {
    await opened()
    expect(shaded()).toEqual([])
    pointerMove(row("eu-west-1"))
    expect(shaded()).toEqual([WEST])
    pointerMove(row("us-east-1"))
    expect(shaded()).toEqual([EAST])
    arrow("ArrowDown")
    expect(shaded()).toEqual([WEST])
    pointerMove(row("Refresh"))
    expect(shaded()).toEqual(["Refresh the list"])
    arrow("ArrowUp")
    expect(shaded()).toEqual([WEST])
    pointerMove(row("eu-west-1"), 0)
    expect(active()).toBe(WEST)
  })

  it("is none under a resting pointer, so an arrow key starts at the end and Enter takes the keys' row", async () => {
    const { sent, user } = await opened()
    pointerMove(row("eu-west-1"), 0)
    expect(shaded()).toEqual([])
    await user.keyboard("{ArrowDown}")
    pointerMove(row("eu-west-1"), 0)
    expect(shaded()).toEqual([EAST])
    await user.keyboard("{Enter}")
    expect(sent).toEqual([{ Region: "us-east-1" }])
  })

  it("isn't told to a screen reader, nor scrolled to, when the pointer marked it", async () => {
    await opened()
    const byPointer = await scrolledTo(async () => pointerMove(row("eu-west-1")))
    expect(shaded()).toEqual([WEST])
    expect(active()).toBeUndefined()
    expect(selected()).toEqual([])
    expect(byPointer).toEqual([])
    const byKeys = await scrolledTo(async () => arrow("ArrowDown"))
    expect(byKeys).toHaveLength(1)
    expect(selected()).toEqual([active()!])
    pointerMove(row("us-east-1"))
    expect(active()).toBeUndefined()
    expect(selected()).toEqual([])
  })

  it("is not taken by Enter when the pointer marked it: a text field keeps what was typed", async () => {
    const { sent, user } = await opened()
    await user.type(box(), "eu")
    await later(200)
    pointerMove(row("us-east-1"))
    await user.keyboard("{Enter}")
    expect(list()).toBeNull()
    expect(box().value).toBe("eu")
    expect(sent.at(-1)).toEqual({ Region: "eu" })
  })

  it("is not taken by Enter when the pointer marked it: a list field adds what was typed", async () => {
    const { sent, user } = await opened("list")
    await user.type(box(), "eu")
    await later(200)
    pointerMove(row("us-east-1"))
    await user.keyboard("{Enter}")
    expect(sent).toEqual([{ Region: ["eu"] }])
  })

  it("goes when the pointer that marked it leaves the list, and stays when the keys did", async () => {
    await opened()
    pointerMove(row("eu-west-1"))
    fireEvent.pointerLeave(list()!)
    expect(shaded()).toEqual([])
    arrow("ArrowDown")
    fireEvent.pointerLeave(list()!)
    expect(shaded()).toEqual([EAST])
    expect(active()).toBe(EAST)
  })

  it("is not moved by Alt: Alt+Down only opens a closed list and Alt+Up only closes an open one, with the caret left alone", async () => {
    const { sent, user } = await opened()
    await user.keyboard("{Escape}")
    await user.type(box(), "eu")
    await user.keyboard("{Escape}")
    expect(arrow("ArrowUp", { altKey: true })).toBe(true)
    expect(list()).toBeNull()
    expect(arrow("ArrowDown", { altKey: true })).toBe(true)
    await rows()
    expect(shaded()).toEqual([])
    expect(arrow("ArrowDown", { altKey: true })).toBe(true)
    expect(shaded()).toEqual([])
    arrow("ArrowDown")
    expect(arrow("ArrowDown", { altKey: true })).toBe(true)
    expect(active()).toBe(EAST)
    const before = sent.length
    expect(arrow("ArrowUp", { altKey: true })).toBe(true)
    expect(list()).toBeNull()
    expect(box().value).toBe("eu")
    expect(sent).toHaveLength(before)
  })

  it("leaves an arrow held with Shift, Ctrl or Command to the box, with Alt held too", async () => {
    await opened()
    for (const held of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }])
      for (const altKey of [false, true])
        for (const key of ["ArrowDown", "ArrowUp"] as const) {
          expect(arrow(key, { ...held, altKey })).toBe(false)
          expect(shaded()).toEqual([])
          expect(list()).not.toBeNull()
        }
    expect(arrow("ArrowDown")).toBe(true)
  })

  it.each(["typing", "closing"])("is cleared by %s", async (by) => {
    const { user } = await opened()
    pointerMove(row("eu-west-1"))
    if (by === "typing") fireEvent.change(box(), { target: { value: "e" } })
    else await user.keyboard("{Escape}{ArrowDown}")
    await rows()
    expect(shaded()).toEqual([])
  })

  const openedBeforeAnAnswer = async () => {
    const next = Promise.withResolvers<Suggested>()
    const answers: Answer[] = [REGIONS, next.promise]
    const page = await opened("string", () => answers.shift()!)
    const answerWith = async (reply: Suggested) => {
      await waitFor(() => expect(page.asked).toHaveLength(2))
      next.resolve(reply)
      await later(20)
    }
    return { ...page, answerWith }
  }

  it.each([
    {
      does: "stays on its row where a new answer puts it",
      reply: listOf(["eu-west-1", "Ireland"], ["us-east-1", "Virginia"]),
      marked: "Virginiaus-east-1",
      taken: "us-east-1",
    },
    {
      does: "goes when a new answer lacks its row",
      reply: listOf(["ap-south-1", "Mumbai"]),
      marked: undefined,
      taken: "e",
    },
  ])("$does, when the keys marked it, and Enter takes what is shown", async (answer) => {
    const { sent, user, answerWith } = await openedBeforeAnAnswer()
    await user.type(box(), "e")
    arrow("ArrowDown")
    await answerWith(answer.reply)
    expect(shaded()).toEqual(answer.marked === undefined ? [] : [answer.marked])
    expect(active()).toBe(answer.marked)
    await user.keyboard("{Enter}")
    expect(box().value).toBe(answer.taken)
    expect(sent.at(-1)).toEqual({ Region: answer.taken })
  })

  it("stays on Refresh when the keys read the list again and it has another length", async () => {
    const { user, answerWith } = await openedBeforeAnAnswer()
    await user.keyboard("{ArrowUp}{Enter}")
    await answerWith(listOf(["1", "one"]))
    expect(await rows()).toHaveLength(2)
    expect(shaded()).toEqual(["Refresh the list"])
    expect(active()).toBe("Refresh the list")
  })

  it("stays on the link to the sign-in when what is typed needs it too", async () => {
    const { asked, user } = form(
      [fieldOf("Region", "string")],
      () => ({ _tag: "SignIn", block: LOGIN }),
      { onPage: ["login"] },
    )
    await user.click(box())
    await rows()
    await user.type(box(), "e")
    arrow("ArrowDown")
    await waitFor(() => expect(asked).toHaveLength(2))
    await later(20)
    expect(active()).toBe("For suggestions, do this step first: login")
  })

  it("stays under a pointer that clicked Refresh, when the same rows come back", async () => {
    const { user, answerWith } = await openedBeforeAnAnswer()
    pointerMove(row("eu-west-1"))
    pointerMove(row("Refresh"))
    await user.click(row("Refresh"))
    await answerWith(REGIONS)
    expect(shaded()).toEqual(["Refresh the list"])
  })

  it("is none when a new answer puts another row under the pointer, until the pointer moves", async () => {
    const { user, answerWith } = await openedBeforeAnAnswer()
    await user.type(box(), "e")
    pointerMove(row("eu-west-1"))
    await answerWith(listOf(["us-east-1", "Virginia"], ["ap-south-1", "Mumbai"]))
    expect(shaded()).toEqual([])
    pointerMove(row("Mumbai"))
    expect(shaded()).toEqual(["Mumbaiap-south-1"])
  })

  it("shows only while its row is under the pointer, as the list moves under a resting one", async () => {
    const { user } = await openedBeforeAnAnswer()
    await user.type(box(), "e")
    pointerMove(row("eu-west-1"))
    await waitFor(() => expect(popup()).toContain("Reading the list…"))
    fireEvent.pointerEnter(row("us-east-1"))
    expect(shaded()).toEqual([])
    fireEvent.pointerEnter(row("eu-west-1"))
    expect(shaded()).toEqual([WEST])
    fireEvent.pointerLeave(list()!)
    expect(shaded()).toEqual([])
    fireEvent.pointerEnter(row("eu-west-1"))
    expect(shaded()).toEqual([WEST])
  })

  it("takes no click of a resting pointer on a row the list moved under it, until the pointer moves", async () => {
    const { sent } = await openedBeforeAnAnswer()
    pointerMove(row("Refresh"))
    fireEvent.click(row("Refresh"))
    await waitFor(() => expect(popup()).toContain("Reading the list…"))
    fireEvent.pointerEnter(row("eu-west-1"))
    fireEvent.click(row("eu-west-1"))
    expect(sent).toEqual([])
    expect(box().value).toBe("")
    expect(list()).not.toBeNull()
    pointerMove(row("eu-west-1"))
    fireEvent.click(row("eu-west-1"))
    expect(sent).toEqual([{ Region: "eu-west-1" }])
  })

  it("adds no row to a list's field that a new answer put under a resting pointer", async () => {
    const { asked, sent, user } = form([fieldOf("Region", "list")], ({ query }) =>
      query === "" ? REGIONS : listOf(["eu-west-1", "Ireland"]),
    )
    await user.type(box(), "e")
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2))
    pointerMove(row("Ireland"))
    fireEvent.click(row("Ireland"))
    await waitFor(() => expect(asked.at(-1)?.query).toBe(""))
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3))
    fireEvent.pointerEnter(row("us-east-1"))
    fireEvent.click(row("us-east-1"))
    expect(sent).toEqual([{ Region: ["eu-west-1"] }])
  })

  const listedAgainByAPress = () =>
    form([fieldOf("Region", "list")], ({ query }) =>
      query === "" ? REGIONS : listOf(["eu-west-1", "Ireland"]),
    )

  it("takes no quick second press on the row that a press put under the pointer", async () => {
    const { user } = listedAgainByAPress()
    await user.type(box(), "e")
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2))
    await user.click(row("Ireland"))
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3))
    pointerMove(row("us-east-1"))
    expect(secondClickArrives(row("us-east-1"))).toBe(false)
  })

  it("chooses an option of a list's field and takes it away again on a double click that leaves the list as it was", async () => {
    const { sent, user } = listedAgainByAPress()
    await user.click(box())
    await rows()
    await user.dblClick(row("us-east-1"))
    expect(sent).toEqual([{ Region: ["us-east-1"] }, { Region: [] }])
  })

  const movedTo = (name: string) => {
    fireEvent.pointerLeave(list()!)
    fireEvent.pointerEnter(row(name))
  }
  const wheeledTo = (name: string) => {
    fireEvent.wheel(list()!, { deltaY: 40 })
    movedTo(name)
  }

  it.each(["no mark", "the pointer's mark", "the keys' mark"])(
    "goes to the row the wheel brings under the pointer, from %s, and a click takes it",
    async (from) => {
      const { sent } = await opened()
      if (from === "the pointer's mark") pointerMove(row("us-east-1"))
      if (from === "the keys' mark") arrow("ArrowDown")
      wheeledTo("eu-west-1")
      expect(shaded()).toEqual([WEST])
      expect(active()).toBeUndefined()
      wheeledTo("Refresh")
      movedTo("eu-west-1")
      expect(shaded()).toEqual([WEST])
      fireEvent.click(row("eu-west-1"))
      expect(sent).toEqual([{ Region: "eu-west-1" }])
    },
  )

  it("leaves the keys' mark when the wheel brings no other row under the pointer", async () => {
    await opened()
    arrow("ArrowDown")
    fireEvent.wheel(list()!, { deltaY: 40 })
    expect(active()).toBe(EAST)
    arrow("ArrowDown")
    movedTo("us-east-1")
    expect(active()).toBe(WEST)
  })

  it.each(["a new answer", "the note of a slow read"])(
    "is none under a resting pointer when %s moves the list after the wheel",
    async (moved) => {
      const { user, answerWith } = await openedBeforeAnAnswer()
      await user.type(box(), "e")
      fireEvent.wheel(list()!, { deltaY: 40 })
      if (moved === "a new answer") await answerWith(REGIONS)
      else await waitFor(() => expect(popup()).toContain("Reading the list…"))
      movedTo("eu-west-1")
      expect(shaded()).toEqual([])
    },
  )

  it("takes no click on a row that Refresh moved under the pointer, after a wheel that moved nothing", async () => {
    const { sent, answerWith } = await openedBeforeAnAnswer()
    pointerMove(row("Refresh"))
    fireEvent.wheel(list()!, { deltaY: 40 })
    fireEvent.click(row("Refresh"))
    movedTo("eu-west-1")
    fireEvent.click(row("eu-west-1"))
    expect(shaded()).toEqual([])
    await answerWith(REGIONS)
    movedTo("eu-west-1")
    fireEvent.click(row("eu-west-1"))
    expect(sent).toEqual([])
  })

  it.each(["a move of the pointer", "a pick"])(
    "needs another wheel to follow a row the list moves under the pointer, after %s",
    async (after) => {
      const { sent } = await opened("list")
      wheeledTo("us-east-1")
      if (after === "a pick") fireEvent.click(row("us-east-1"))
      else pointerMove(row("us-east-1"))
      movedTo("eu-west-1")
      expect(shaded()).toEqual([])
      fireEvent.click(row("eu-west-1"))
      expect(sent).toEqual(after === "a pick" ? [{ Region: ["us-east-1"] }] : [])
    },
  )

  const NARROWED = listOf(["ap-south-1", "Mumbai"], ["eu-west-1", "eu-west-1", "Europe (Ireland)"])
  const narrowedAfterPointing = async (at: string, then: (answer: () => void) => Promise<void>) => {
    const next = Promise.withResolvers<Suggested>()
    const answers: Answer[] = [REGIONS, next.promise]
    const page = await opened("string", () => answers.shift()!)
    pointerMove(row(at))
    await then(() => next.resolve(NARROWED))
    await waitFor(() => row("Mumbai"))
    return page
  }

  it.each([
    { keys: [], between: "nothing" },
    { keys: [], between: "a leave and an enter" },
    { keys: ["ArrowDown"], between: "nothing" },
    { keys: ["ArrowUp"], between: "a leave and an enter" },
  ] as const)(
    "takes no click on a row that what was typed put under the pointer, with $keys pressed and $between before it",
    async ({ keys, between }) => {
      const { sent, user } = form([fieldOf("Region", "string")], ({ query }) =>
        query === "" ? REGIONS : NARROWED,
      )
      await user.click(box())
      await rows()
      pointerMove(row("us-east-1"))
      await user.type(box(), "a")
      for (const key of keys) arrow(key)
      await waitFor(() => row("Mumbai"))
      if (between === "a leave and an enter") movedTo("Mumbai")
      const before = sent.length
      fireEvent.click(row("Mumbai"))
      expect(sent).toHaveLength(before)
      expect(box().value).toBe("a")
      pointerMove(row("Mumbai"))
      fireEvent.click(row("Mumbai"))
      expect(box().value).toBe("ap-south-1")
    },
  )

  it("takes a click on the pointer's row when it is still there after a letter", async () => {
    await narrowedAfterPointing("eu-west-1", async (answer) => {
      fireEvent.change(box(), { target: { value: "e" } })
      answer()
    })
    fireEvent.click(row("eu-west-1"))
    expect(box().value).toBe("eu-west-1")
  })

  it("takes a click on the row of a list that opened under a resting pointer, until its rows change", async () => {
    const { sent, user } = form([fieldOf("Region", "list")], ({ query }) =>
      query === "" ? REGIONS : NARROWED,
    )
    await user.click(box())
    await rows()
    fireEvent.pointerEnter(row("us-east-1"))
    fireEvent.click(row("us-east-1"))
    expect(sent).toEqual([{ Region: ["us-east-1"] }])
    await user.type(box(), "a")
    await waitFor(() => row("Mumbai"))
    fireEvent.click(row("Mumbai"))
    expect(sent).toEqual([{ Region: ["us-east-1"] }])
  })

  it("takes a click that comes with no pointer once the pointer has left the list", async () => {
    await narrowedAfterPointing("us-east-1", async (answer) => {
      fireEvent.pointerLeave(list()!)
      fireEvent.change(box(), { target: { value: "a" } })
      answer()
    })
    fireEvent.click(row("Mumbai"))
    expect(box().value).toBe("ap-south-1")
  })

  it("takes a click on the row that is there once the list was closed and opened again", async () => {
    const answers = [REGIONS, NARROWED]
    const { user } = await opened("string", () => answers.shift()!)
    pointerMove(row("us-east-1"))
    await user.keyboard("{Escape}{ArrowDown}")
    await rows()
    fireEvent.pointerEnter(row("Mumbai"))
    fireEvent.click(row("Mumbai"))
    expect(box().value).toBe("ap-south-1")
  })

  it("takes no click on a row an arrow key scrolled under the pointer after the wheel", async () => {
    const { sent } = await opened()
    fireEvent.wheel(list()!, { deltaY: 40 })
    movedTo("us-east-1")
    arrow("ArrowDown")
    arrow("ArrowDown")
    movedTo("eu-west-1")
    fireEvent.click(row("eu-west-1"))
    expect(sent).toEqual([])
  })

  it("takes a second tap on another row, which comes with no pointer move", async () => {
    const { sent } = await opened("list")
    for (const name of ["us-east-1", "eu-west-1"]) {
      fireEvent.pointerEnter(row(name), { pointerType: "touch" })
      fireEvent.click(row(name))
    }
    expect(sent).toEqual([{ Region: ["us-east-1"] }, { Region: ["us-east-1", "eu-west-1"] }])
  })

  it("takes a click with no pointer move before it, and one on another row than the pointer's", async () => {
    const { sent } = await opened("list")
    fireEvent.click(row("us-east-1"))
    pointerMove(row("us-east-1"))
    fireEvent.click(row("eu-west-1"))
    expect(sent).toEqual([{ Region: ["us-east-1"] }, { Region: ["us-east-1", "eu-west-1"] }])
  })
})

interface Says {
  readonly announced: string
  readonly shown?: string
  readonly options?: number
  readonly typed?: string
  readonly onPage?: ReadonlyArray<string>
}

const signInTitled = (title: string) => {
  const live = makeLiveStore()
  const document = Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
    blocks: [
      {
        _tag: "Configured",
        props: {},
        index: 0,
        tag: "SignIn",
        block: "SignIn",
        class: "credential",
        id: "login",
        title,
        step: true,
        effects: [],
        span: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
      },
    ],
    warnings: [],
  })
  live.set({ blocks: new Map(), document, shown: new Map() })
  return live
}

describe("a sign-in that suggestions wait for, with a title", () => {
  it.each<[string, ReadonlyArray<string>, number]>([
    ["on the page", ["login"], 1],
    ["not on the page", [], 0],
  ])("is named by its title where it is drawn and said, %s", async (_, onPage, options) => {
    const { user } = form([fieldOf("Region", "string")], () => ({ _tag: "SignIn", block: LOGIN }), {
      onPage,
      live: signInTitled(`Sign${ZERO_WIDTH}in to AWS`),
    })
    await user.click(box())
    const words = "For suggestions, do this step first: SignU+200Bin to AWS"
    const heard = "For suggestions, do this step first: Sign[U+200B]in to AWS."
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(heard))
    expect(popup()).toBe(options === 1 ? words : `${words}.`)
    expect(screen.queryAllByRole("option")).toHaveLength(options)
  })
})

describe("a list of suggestions, for the room the window has", () => {
  const size = (["innerHeight", "innerWidth"] as const).map(
    (name) => [name, Object.getOwnPropertyDescriptor(window, name)!] as const,
  )
  afterEach(() => {
    for (const [name, own] of size) Object.defineProperty(window, name, own)
  })

  const resize = (name: "innerHeight" | "innerWidth", value: number) =>
    Object.defineProperty(window, name, { configurable: true, value })
  const panel = () => document.querySelector<HTMLElement>('[data-slot="popover-content"]')!
  const placed = () => [panel().getAttribute("data-side"), panel().style.maxHeight]
  const HOWS = ["focus", "click", "key", "typing"] as const
  async function openAt(
    how: (typeof HOWS)[number],
    at: { top: number; left?: number; width?: number },
    answer?: (ask: SuggestAsk) => Answer,
  ) {
    resize("innerHeight", 600)
    const { user } = form([fieldOf("Region", "string")], answer)
    const drawn = { x: at.left ?? 0, y: at.top, width: at.width ?? 400, height: 36 }
    const move = (to: object) => {
      Object.assign(drawn, to)
    }
    box().getBoundingClientRect = () => DOMRect.fromRect(drawn)
    if (how === "focus") await user.tab()
    else if (how === "click") await user.click(box())
    else {
      move({ y: at.top < 300 ? 500 : 100 })
      await user.tab()
      await rows()
      await user.keyboard("{Escape}")
      move({ y: at.top })
      await user.keyboard(how === "key" ? "{ArrowDown}" : "u")
    }
    await rows()
    return { user, move }
  }

  describe.each(HOWS)("opened by %s", (how) => {
    it.each([
      ["room below", 100, "bottom", "300px"],
      ["room only above", 500, "top", "300px"],
      ["room on neither side, more above", 300, "top", "288px"],
      ["room on neither side, more below", 250, "bottom", "300px"],
      ["less room below than the tallest, and less above", 270, "bottom", "282px"],
    ])("with %s, opens on that side and fits its room", async (_room, top, side, height) => {
      await openAt(how, { top })
      expect(placed()).toEqual([side, height])
    })
  })

  it.each([
    [100, 500, "bottom", "300px"],
    [300, 100, "top", "288px"],
  ])(
    "keeps its side and height when a search leaves one row or none, and when it's cleared (top %i)",
    async (top, moved, side, height) => {
      const { user, move } = await openAt("click", { top }, ({ query }) =>
        query === ""
          ? REGIONS
          : query === "none"
            ? { ...listOf(), more: false }
            : listOf(["a", "a"]),
      )
      move({ y: moved })
      for (const [text, count] of [
        ["one", 2],
        ["none", 1],
        ["", 3],
      ] as const) {
        await user.clear(box())
        if (text !== "") await user.type(box(), text)
        await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(count))
        expect(placed()).toEqual([side, height])
      }
    },
  )

  it("chooses again when it is closed and opened after the box moved", async () => {
    const { user, move } = await openAt("click", { top: 100 })
    expect(placed()).toEqual(["bottom", "300px"])
    await user.keyboard("{Escape}")
    move({ y: 500 })
    await user.click(box())
    await rows()
    expect(placed()).toEqual(["top", "300px"])
  })

  it.each([
    ["a narrow box near the right edge", 1024, { left: 800, width: 100 }, 728],
    ["a narrow box with room to its right", 1024, { left: 700, width: 100 }, 700],
    ["a wide box", 1024, { left: 130, width: 764 }, 130],
    ["a window narrower than the panel", 256, { left: 66, width: 124 }, 8],
  ])("starts at the box's left edge, or 8px inside the window: %s", async (_of, wide, at, left) => {
    resize("innerWidth", wide)
    await openAt("click", { top: 100, ...at })
    const wrapper = panel().parentElement!
    await waitFor(() => expect(wrapper.style.transform).toStartWith(`translate(${left}px,`))
  })
})

describe("what stands in place of suggestions", () => {
  const says = async (
    answer: Suggested,
    { announced, shown = announced, options = 0, typed = "", onPage = [] }: Says,
  ) => {
    const { user } = form([fieldOf("Region", "string")], () => answer, { onPage })
    await user.click(box())
    if (typed !== "") await user.type(box(), typed)
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(announced))
    expect(popup()).toBe(shown)
    expect(screen.queryAllByRole("option")).toHaveLength(options)
    cleanup()
  }

  it("says what the list waits for, why there is none, and that it is empty, holds no match or isn't whole", async () => {
    await says(
      { _tag: "Waiting", on: ["region", "login.AWS_ACCOUNT_ID"] },
      { announced: "Waiting for Region, login.AWS_ACCOUNT_ID." },
    )
    const denied = {
      announced: "Access denied.",
      shown: "Access denied.Refresh the list",
      options: 1,
    }
    await says({ _tag: "Unavailable", message: "Access denied." }, denied)
    await says({ _tag: "Refused", said: "Access denied." }, denied)
    await says(listOf(), {
      announced: "Nothing is listed.",
      shown: "Nothing is listed.Refresh the list",
      options: 1,
    })
    await says(listOf(), {
      typed: "zz",
      announced: "No match found.",
      shown: "No match found.Refresh the list",
      options: 1,
    })
    const more = "Not all are listed. Type to find others, or enter your own."
    for (const typed of ["", "zz"])
      await says(
        { ...listOf(), more: true },
        { typed, announced: more, shown: `${more}Refresh the list`, options: 1 },
      )
    await says(
      { ...listOf(["1", "one"]), more: true, note: "Only one." },
      {
        announced: `1 suggestion. Only one. ${more}`,
        shown: `Only one.${more}one1Refresh the list`,
        options: 2,
      },
    )
    await says(listOf(["1", "one"], ["2", "two"]), {
      announced: "2 suggestions.",
      shown: "one1two2Refresh the list",
      options: 3,
    })
  })

  it("goes to the sign-in it needs from its row, by keyboard too, and only names one that isn't on the page", async () => {
    const words = "For suggestions, do this step first: login"
    await says({ _tag: "SignIn", block: LOGIN }, { announced: `${words}.` })
    await says(
      { _tag: "SignIn", block: LOGIN },
      { announced: `${words}.`, shown: words, options: 1, onPage: ["login"] },
    )
    const shown: unknown[] = []
    const show = (target: unknown) => {
      shown.push(target)
      return false
    }
    const signIn = document.createElement("section")
    signIn.id = "runbook-block-login"
    document.body.append(signIn)
    render(
      <PagesContext value={{ show }}>
        <FormView
          shownErrors={{ _tag: "All" }}
          onLeave={() => undefined}
          fields={[fieldOf("Region", "string")]}
          sections={[]}
          sequence={undefined}
          enter={() => Effect.succeed(undefined)}
          pick={() => Effect.succeed({ _tag: "Cancelled" })}
          preview={() => Effect.succeed({ _tag: "Failed", said: "" })}
          suggest={() => Effect.succeed({ _tag: "SignIn", block: LOGIN })}
          runbook="/work/runbook.mdx"
          session="s-1"
          onPage={new Set(["login"])}
        />
      </PagesContext>,
    )
    const user = userEvent.setup()
    await user.tab()
    expect(await rows()).toEqual([words])
    await user.keyboard("{ArrowDown}{Enter}")
    expect(document.activeElement).toBe(signIn)
    expect(shown).toEqual(["runbook-block-login"])
    expect(list()).toBeNull()
    signIn.remove()
  })

  it("shows nothing at all for a list the sign-in doesn't have, not even that it is reading it, and drops the role", async () => {
    const { user } = form([fieldOf("Region", "string")], async () => {
      await Bun.sleep(50)
      return { _tag: "NotOffered" }
    })
    await user.click(box())
    expect(popup()).toBe("")
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull())
    expect(popup()).toBe("")
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Region" }))
    await user.keyboard("e")
    const plain = screen.getByRole<HTMLInputElement>("textbox", { name: "Region" })
    expect(plain.value).toBe("e")
    for (const altKey of [false, true])
      for (const key of ["ArrowDown", "ArrowUp"])
        expect(fireEvent.keyDown(plain, { key, altKey })).toBe(true)
  })

  it("says it is reading a list that takes a while, over the one it has, until it comes", async () => {
    const held = [Promise.withResolvers<Suggested>(), Promise.withResolvers<Suggested>()]
    let at = 0
    const { user } = form([fieldOf("Region", "string")], () => held[at++]!.promise)
    await user.click(box())
    await later(100)
    expect(popup()).toBe("")
    await waitFor(() => expect(popup()).toBe("Reading the list…"))
    await act(async () => held[0]!.resolve(REGIONS))
    await rows()
    expect(popup()).not.toContain("Reading")
    await user.click(row("Refresh"))
    await waitFor(() => expect(popup()).toContain("Reading the list…"))
    expect(await rows()).toHaveLength(3)
    await act(async () => held[1]!.resolve(listOf(["1", "one"])))
    await waitFor(() => expect(popup()).not.toContain("Reading"))
    expect(await rows()).toHaveLength(2)
  })

  it("stops saying it is reading once the list for a newer text comes, whether or not the older one had begun to say so", async () => {
    for (const before of [0, 400]) {
      const held = Promise.withResolvers<Suggested>()
      const { user } = form([fieldOf("Region", "string")], ({ query }) =>
        query === "" ? held.promise : REGIONS,
      )
      await user.click(box())
      await later(before)
      expect(popup().includes("Reading")).toBe(before > 0)
      await user.type(box(), "e")
      await rows()
      await later(400)
      expect(popup()).not.toContain("Reading")
      cleanup()
    }
  })

  it("doesn't go on saying it is reading a list once the box was closed on it and opened again", async () => {
    const { user } = form(
      [fieldOf("Region", "string")],
      () => Promise.withResolvers<Suggested>().promise,
    )
    await user.click(box())
    await waitFor(() => expect(popup()).toBe("Reading the list…"))
    await user.keyboard("{Escape}")
    expect(popup()).toBe("")
    await user.keyboard("{ArrowDown}")
    await later(100)
    expect(popup()).toBe("")
  })
})

describe("Enter held down, and the keys that move the caret", () => {
  const repeat = () => fireEvent.keyDown(box(), { key: "Enter", repeat: true })

  it.each([
    { type: "list" as const, taken: ["us-east-1"] },
    { type: "string" as const, taken: "us-east-1" },
  ])("takes one row on a held Enter, and nothing above hears its repeats: $type", async (held) => {
    const { sent, user } = form([fieldOf("Region", held.type)])
    await user.click(box())
    await rows()
    await user.keyboard("{ArrowDown}")
    fireEvent.keyDown(box(), { key: "Enter" })
    const heard: string[] = []
    const hear = (event: Event) => heard.push((event as KeyboardEvent).key)
    document.body.addEventListener("keydown", hear)
    const unprevented = [repeat(), repeat(), repeat()]
    document.body.removeEventListener("keydown", hear)
    expect({ sent, heard, unprevented }).toEqual({
      sent: [{ Region: held.taken }],
      heard: [],
      unprevented: [false, false, false],
    })
  })

  it("acts on the next press, once the key was let go", async () => {
    const { sent, user } = form([fieldOf("Region", "list")])
    await user.click(box())
    await rows()
    await user.keyboard("{ArrowDown}")
    fireEvent.keyDown(box(), { key: "Enter" })
    repeat()
    fireEvent.keyDown(box(), { key: "Enter" })
    expect(sent).toEqual([{ Region: ["us-east-1"] }, { Region: [] }])
  })

  const CARET = ["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]

  it.each([
    ...CARET.map((key) => ({ key })),
    { key: "ArrowLeft", shiftKey: true },
    { key: "End", ctrlKey: true },
    { key: "Home", metaKey: true },
    { key: "ArrowRight", altKey: true },
  ])("unmarks the arrows' row on $key, which does what it does in a plain box", async (pressed) => {
    const { sent, user } = form([fieldOf("Region", "string")])
    await user.type(box(), "eu")
    await later(200)
    await user.keyboard("{ArrowDown}")
    expect(active()).not.toBeUndefined()
    let unprevented = false
    act(() => {
      unprevented = fireEvent.keyDown(box(), pressed)
    })
    expect({ unprevented, marked: active(), open: list() !== null }).toEqual({
      unprevented: true,
      marked: undefined,
      open: true,
    })
    await user.keyboard("{Enter}")
    expect(sent.at(-1)).toEqual({ Region: "eu" })
  })

  it.each([
    { key: "Shift", shiftKey: true },
    { key: "Control", ctrlKey: true },
    { key: "Alt", altKey: true },
    { key: "Meta", metaKey: true },
    { key: "ArrowLeft", isComposing: true },
  ])("keeps the mark on $key", async (pressed) => {
    const { user } = form([fieldOf("Region", "string")])
    await user.click(box())
    await rows()
    await user.keyboard("{ArrowDown}")
    fireEvent.keyDown(box(), pressed)
    expect(active()).toStartWith("us-east-1")
  })

  it("leaves the pointer's mark on a key that moves the caret", async () => {
    const { user } = form([fieldOf("Region", "string")])
    await user.click(box())
    await rows()
    pointerMove(row("eu-west-1"))
    for (const key of CARET) fireEvent.keyDown(box(), { key })
    expect(shaded()).toEqual(["eu-west-1Europe (Ireland)"])
  })
})

describe("a list's box with suggestions", () => {
  it("adds each one taken and stays open, ticks those it holds, and takes one out again", async () => {
    const { asked, sent, user } = form([fieldOf("Region", "list")])
    await user.click(box())
    await rows()
    await user.click(row("eu-west-1"))
    // user-event's own pointer moves report no movement.
    pointerMove(row("us-east-1"))
    await user.click(row("us-east-1"))
    fireEvent.pointerLeave(list()!)
    expect(sent).toEqual([{ Region: ["eu-west-1"] }, { Region: ["eu-west-1", "us-east-1"] }])
    expect(row("eu-west-1").getAttribute("aria-checked")).toBe("true")
    expect(asked).toHaveLength(1)
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}")
    expect(sent.at(-1)).toEqual({ Region: ["us-east-1"] })
    expect(document.activeElement).toBe(box())
  })

  it("adds what was typed on Enter, when no suggestion is taken, and then lists all again", async () => {
    const { asked, sent, user } = form([fieldOf("Region", "list")])
    await user.type(box(), "eu")
    await waitFor(() => expect(asked.at(-1)?.query).toBe("eu"))
    await rows()
    await user.keyboard("{Enter}")
    expect(sent).toEqual([{ Region: ["eu"] }])
    expect(box().value).toBe("")
    await waitFor(() => expect(asked.at(-1)?.query).toBe(""))
    await user.type(box(), "west")
    await waitFor(() => expect(asked.at(-1)?.query).toBe("west"))
    await user.click(row("eu-west-1"))
    expect(box().value).toBe("")
    expect(sent.at(-1)).toEqual({ Region: ["eu", "eu-west-1"] })
    expect(inside(document.body).getAllByRole("listbox")).toHaveLength(1)
  })

  it.each([
    { kind: "a box with suggestions", rest: SUGGEST },
    { kind: "a plain box", rest: {} },
  ])(
    "adds no text of spaces and adds an entry held already once more, by Enter, a modified Enter and Add, in $kind",
    async ({ rest }) => {
      const { sent, user } = form([fieldOf("Region", "list", rest)])
      const entry = screen.getByLabelText<HTMLInputElement>("Region", { selector: "input" })
      await user.type(entry, "   {Enter}")
      expect(sent).toEqual([])
      expect(entry.value).toBe("   ")
      await user.clear(entry)
      await user.type(entry, " eu {Enter}")
      await user.type(entry, "eu{Shift>}{Enter}{/Shift}")
      await user.type(entry, "eu")
      await user.click(screen.getByRole("button", { name: "Add" }))
      expect(sent).toEqual([
        { Region: ["eu"] },
        { Region: ["eu", "eu"] },
        { Region: ["eu", "eu", "eu"] },
      ])
    },
  )

  it("takes no marked row on a modified Enter, and adds what was typed", async () => {
    const { sent, user } = form([fieldOf("Region", "list")])
    await user.click(box())
    await user.keyboard("ap")
    await rows()
    await later(200)
    await user.keyboard("{ArrowDown}{Control>}{Enter}{/Control}")
    expect(sent).toEqual([{ Region: ["ap"] }])
  })
})

describe("a box with suggestions that is handed the focus", () => {
  it("opens no list until it is pressed", async () => {
    const { asked, user } = form([fieldOf("Region", "list")], undefined, { inStep: true })
    const unfollow = followStepFocus(document)
    await user.type(box(), "eu{Enter}{Escape}")
    await user.tab()
    const before = asked.length
    await user.click(screen.getByRole("button", { name: "Remove eu" }))
    await waitFor(() => expect(document.activeElement).toBe(box()))
    expect(list()).toBeNull()
    expect(asked).toHaveLength(before)
    await user.click(box())
    await rows()
    unfollow()
  })
})

describe("what a box with suggestions leaves as it is", () => {
  it.each([{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }])(
    "keeps the list and the text of a text field on Enter with %j, and takes no marked row",
    async (held) => {
      const { sent, user } = form([fieldOf("Region", "string")])
      await user.click(box())
      await rows()
      await user.keyboard("{ArrowDown}")
      expect(fireEvent.keyDown(box(), { key: "Enter", ...held })).toBe(true)
      expect(active()).toStartWith("us-east-1")
      expect(sent).toEqual([])
    },
  )

  it("adds no entry to a list on the Enter that ends a composition", async () => {
    const { sent, user } = form([fieldOf("Region", "list")])
    await user.type(box(), "eu")
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true })
    expect(sent).toEqual([])
    expect(box().value).toBe("eu")
  })

  it("keeps the list open while another window has the focus", async () => {
    const { asked, user } = form([fieldOf("Region", "string")])
    await user.click(box())
    await rows()
    fireEvent.blur(box())
    fireEvent.focus(box())
    await later(20)
    expect(list()).not.toBeNull()
    expect(asked).toHaveLength(1)
  })

  it("keeps the caret where it was typed when the list for the text comes", async () => {
    const { asked, user } = form([fieldOf("Region", "string")])
    await user.type(box(), "abcd")
    box().setSelectionRange(2, 2)
    await user.keyboard("x")
    await waitFor(() => expect(asked.at(-1)?.query).toBe("abxcd"))
    await rows()
    expect(box().value).toBe("abxcd")
    expect(box().selectionStart).toBe(3)
  })
})

describe("a suggestion and what the field takes of it", () => {
  it("gives the field the exact text of one drawn marked, however long", async () => {
    const value = `${"x".repeat(10_000)}${HIDDEN}end`
    const { sent, user } = form([fieldOf("Region", "string")], () => listOf([value, "one"]))
    await user.click(box())
    expect((await rows())[0]).toBe(`one${"x".repeat(10_000)}${DRAWN}end`)
    await user.keyboard("{ArrowDown}{Enter}")
    expect(sent).toEqual([{ Region: value }])
  })

  it("draws a detail that repeats the name once", async () => {
    const { user } = form([fieldOf("Region", "string")], () => listOf(["1", "one", "one"]))
    await user.click(box())
    expect((await rows())[0]).toBe("one1")
  })

  it("lists all again after one is taken from the matches of what was typed in a list's box", async () => {
    const { asked, user } = form([fieldOf("Region", "list")])
    await user.type(box(), "eu")
    await waitFor(() => expect(asked.at(-1)?.query).toBe("eu"))
    await rows()
    await user.click(row("eu-west-1"))
    await waitFor(() => expect(asked.at(-1)?.query).toBe(""))
  })

  it("has no list to name while it only says why there is none", async () => {
    const { user } = form([fieldOf("Region", "string")], () => ({ _tag: "Waiting", on: ["Zone"] }))
    await user.click(box())
    await waitFor(() => expect(popup()).toBe("Waiting for Zone."))
    await user.keyboard("{ArrowDown}")
    expect(box().getAttribute("aria-expanded")).toBe("false")
    expect(box().hasAttribute("aria-controls")).toBe(false)
    expect(box().hasAttribute("aria-activedescendant")).toBe(false)
  })
})

type Known = Readonly<Record<string, unknown>>

const part = (name: string) => ({
  value: [{ _tag: "Part", key: `inputs.${name}`, label: name, written: name, sensitive: false }],
})

const signedIn = (more: Known = {}, identity: Known = {}) => ({
  _tag: "Ready",
  identity: {
    principal: "ada",
    kind: "user",
    method: "sso",
    targets: { account: { id: "111", name: "production" } },
    ...identity,
  },
  ...more,
})

const blocksWith = ({
  account = "111",
  output = "111",
  typed = "",
  credential = signedIn() as Known,
} = {}) =>
  new Map(
    [
      { block: "login", credential, outputs: {} },
      {
        block: "form",
        outputs: {},
        fields: [
          { name: "Account", value: { _tag: "Shown", value: account }, unresolved: [] },
          { name: "Region", value: { _tag: "Shown", value: typed }, unresolved: [] },
          {
            name: "Path",
            resolvedValue: { _tag: "Shown", value: `s3://${typed}-logs` },
            unresolved: [],
            parts: [part("Bucket")],
          },
          {
            name: "Bucket",
            resolvedValue: { _tag: "Shown", value: `${typed}-logs` },
            unresolved: [],
            parts: [part("Region")],
          },
        ],
      },
      { block: "ids", outputs: { account: { _tag: "Shown", value: output } } },
    ].map((view) => [view.block, view as unknown as BlockView] as const),
  )

describe("an open list whose parent or sign-in changes", () => {
  const opened = async () => {
    const live = makeLiveStore()
    live.set({ blocks: blocksWith() })
    const next = Promise.withResolvers<Suggested>()
    const answers: Answer[] = [REGIONS, next.promise]
    const page = form([fieldOf("Region", "string")], () => answers.shift() ?? REGIONS, { live })
    await page.user.click(box())
    await rows()
    const change = (to: Parameters<typeof blocksWith>[0]) =>
      act(() => live.set({ blocks: blocksWith(to) }))
    return { ...page, live, next, change }
  }

  it.each([
    ["a field another is read under", { account: "222" }],
    ["an output a view shows", { output: "222" }],
    ["a switch", { credential: signedIn({}, { targets: { account: { id: "222" } } }) }],
    ["another person", { credential: signedIn({}, { principal: "bob" }) }],
    ["a sign-out", { credential: { _tag: "SignedOut" } }],
    ["a login that expired", { credential: signedIn({ _tag: "Expired" }) }],
  ])("drops its rows at once and asks again, for %s", async (_, to) => {
    const { asked, sent, next, change } = await opened()
    arrow("ArrowDown")
    const old = row("us-east-1")
    change(to)
    expect(screen.queryAllByRole("option")).toEqual([])
    expect(popup()).toBe("Reading the list…")
    expect(box().hasAttribute("aria-activedescendant")).toBe(false)
    fireEvent.click(old)
    expect(sent).toEqual([])
    await later(20)
    next.resolve(listOf(["ap-south-1", "Mumbai"]))
    expect(await rows()).toEqual(["Mumbaiap-south-1", "Refresh the list"])
    expect(asked).toEqual([
      { field: "Region", query: "", refresh: false },
      { field: "Region", query: "", refresh: false },
    ])
  })

  it("asks again with what was typed, which stays, and at once", async () => {
    const { asked, change, user } = await opened()
    await user.type(box(), "eu")
    await waitFor(() => expect(asked).toHaveLength(2))
    change({ account: "222", typed: "eu" })
    await later(20)
    expect(box().value).toBe("eu")
    expect(asked.map(({ query }) => query)).toEqual(["", "eu", "eu"])
  })

  it("keeps its rows while typing changes the field and the fields that read it", async () => {
    const { asked, change, user } = await opened()
    await user.type(box(), "e")
    change({ typed: "e" })
    expect(screen.queryAllByRole("option")).toHaveLength(3)
    await later(200)
    expect(asked.map(({ query }) => query)).toEqual(["", "e"])
  })

  it("keeps its rows through a renewal of the login", async () => {
    const { asked, change } = await opened()
    change({ credential: signedIn({ source: "renewed" }, { expiresAt: "later" }) })
    expect(screen.queryAllByRole("option")).toHaveLength(3)
    await later(20)
    expect(asked).toHaveLength(1)
  })

  it("asks nothing for a change once it is closed", async () => {
    const { asked, change, user } = await opened()
    await user.keyboard("{Escape}")
    change({ account: "222" })
    await later(20)
    expect(list()).toBeNull()
    expect(asked).toHaveLength(1)
  })
})

describe("a field with suggestions while its step runs", () => {
  const waitForAnswer = () => later(200)

  it.each([
    ["focus", null],
    ["a click", "click"],
    ["Arrow Down", "{ArrowDown}"],
    ["Alt and Arrow Down", "{Alt>}{ArrowDown}{/Alt}"],
    ["typing", "eu"],
  ])("opens no list, and asks for none, on %s", async (_, how) => {
    const { asked, sent, lock, user } = form([fieldOf("Region", "string")])
    lock(true)
    if (how === "click") await user.click(box())
    else {
      act(() => box().focus())
      if (how !== null) await user.keyboard(how)
    }
    await waitForAnswer()
    expect(list()).toBeNull()
    expect(box().getAttribute("aria-expanded")).toBe("false")
    expect([asked.length, sent.length, box().value]).toEqual([0, 0, ""])
  })

  it("shuts the open list when the run starts, leaves it shut when it ends, then opens and picks as before", async () => {
    const { sent, lock, user } = form([fieldOf("Region", "string")])
    await user.click(box())
    expect(await rows()).toHaveLength(3)
    lock(true)
    expect(list()).toBeNull()
    expect(screen.queryAllByRole("option")).toEqual([])
    expect(document.activeElement).toBe(box())
    await user.keyboard("{ArrowDown}{Enter}")
    expect(list()).toBeNull()
    lock(false)
    await waitForAnswer()
    expect(list()).toBeNull()
    expect(document.activeElement).toBe(box())
    expect(sent).toEqual([])
    await user.keyboard("{ArrowDown}")
    await rows()
    await user.click(row("eu-west-1"))
    expect(sent).toEqual([{ Region: "eu-west-1" }])
    expect(box().value).toBe("eu-west-1")
  })

  it("stops reading a list that the run started under, and draws it nowhere when the run ends", async () => {
    let give: (reply: Suggested) => void = () => {}
    const { asked, stopped, lock, user } = form(
      [fieldOf("Region", "string")],
      () =>
        new Promise<Suggested>((resolve) => {
          give = resolve
        }),
    )
    await user.click(box())
    await waitFor(() => expect(asked).toHaveLength(1))
    lock(true)
    await waitFor(() => expect(stopped).toHaveLength(1))
    await act(async () => give(REGIONS))
    lock(false)
    await waitForAnswer()
    expect(list()).toBeNull()
    expect(popup()).toBe("")
  })

  it("keeps what was typed in a list's add box, adds nothing, and adds it after the run", async () => {
    const { sent, lock, user } = form([fieldOf("Zones", "list")], () => listOf())
    await user.type(box("Zones"), "mine")
    lock(true)
    await user.keyboard("{Enter}")
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect([box("Zones").value, sent.length]).toEqual(["mine", 0])
    lock(false)
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(sent).toEqual([{ Zones: ["mine"] }])
  })
})
