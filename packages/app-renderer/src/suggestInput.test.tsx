import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { useState } from "react"
import { FieldView } from "@runbooks/core/protocol"
import type { FieldValue } from "./formView.tsx"
import type { SuggestAsk, Suggested } from "./suggest.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FormView } = await import("./formView.tsx")
afterEach(cleanup)

const OVERRIDE = String.fromCodePoint(0x202e)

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

function form(
  fields: ReadonlyArray<FieldView>,
  answer: (ask: SuggestAsk) => Answer = () => REGIONS,
  { offers = true }: { offers?: boolean } = {},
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
  function Page() {
    const [values, setValues] = useState<Values>({})
    return (
      <>
        <FormView
          shownErrors={{ _tag: "Left", fields: new Set() }}
          onLeave={(name) => left.push(name)}
          fields={fields.map((field) => valued(field, values[field.name]))}
          sections={[]}
          sequence={undefined}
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
          onPage={new Set()}
        />
        <button type="button">After</button>
      </>
    )
  }
  render(<Page />)
  return { asked, stopped, sent, left, user: userEvent.setup() }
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
const later = (millis: number) =>
  act(async () => {
    await Bun.sleep(millis)
  })

describe("a field with suggestions", () => {
  it("lists all of them when it is focused, before anything is typed, with none taken and the caret still in it", async () => {
    const { asked, sent, user } = form([fieldOf("Region", "string")])
    expect(list()).toBeNull()
    await user.tab()
    expect(await rows()).toEqual(["us-east-1US East (N. Virginia)", "eu-west-1Europe (Ireland)"])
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
    expect(box().getAttribute("aria-activedescendant")).toBe(screen.getByRole("option").id)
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
    expect(await rows()).toHaveLength(2)
    expect(box()).toBe(plain)
    expect(asked).toHaveLength(2)
  })

  it("gives the field the value of the one clicked, closes, keeps the caret in the field and marks it as chosen the next time", async () => {
    const { left, sent, user } = form([fieldOf("Account", "string")], () => ACCOUNTS)
    await user.click(box("Account"))
    expect(await rows()).toEqual(["production111", "staging222"])
    await user.click(row("staging"))
    expect(sent).toEqual([{ Account: "222" }])
    expect(box("Account").value).toBe("222")
    expect(list()).toBeNull()
    expect(document.activeElement).toBe(box("Account"))
    expect(left).toEqual([])
    await user.click(box("Account"))
    await rows()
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
    expect(await rows()).toEqual(["foundeu--1"])
    expect(asked.map(({ query }) => query)).toEqual(["", "eu-"])
    expect(stopped.map(({ query }) => query)).toEqual([""])
    held.resolve(REGIONS)
    await later(20)
    expect(await rows()).toEqual(["foundeu--1"])
  })

  it("moves through the list with Down and Up, around both ends, and takes the one it is on with Enter", async () => {
    const { sent, user } = form([fieldOf("Region", "string")])
    await user.tab()
    await rows()
    await user.keyboard("{ArrowUp}")
    expect(active()).toStartWith("eu-west-1")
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
  })

  it("keeps what was typed on Enter and on Escape, which close the list, and goes on to the next control with Tab", async () => {
    const { left, sent, user } = form([fieldOf("Region", "string")])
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

  it("draws a cloud's own text with the characters a reader doesn't see marked", async () => {
    const { user } = form([fieldOf("Region", "string")], () =>
      listOf([`a${OVERRIDE}b`, `label${OVERRIDE}`, `detail${OVERRIDE}\n`]),
    )
    await user.click(box())
    expect(await rows()).toEqual(["labelU+202EaU+202EbdetailU+202EU+000A"])
    expect(document.body.innerHTML).not.toContain(OVERRIDE)
  })
})
