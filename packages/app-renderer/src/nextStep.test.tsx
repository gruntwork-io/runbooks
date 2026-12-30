import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import { BlockView, DocumentView, SessionSummary, type ShownView } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { withCanRun } from "./test-utils/canRun.ts"

// jsdom's platform is not macOS, so the shortcut is Ctrl+J.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext, OpeningContext } = await import("./following.ts")
const { ViewsContext } = await import("./frame.tsx")
const { makeOpening, SETTLED } = await import("./opening.ts")
const { Runbook } = await import("./runbook.tsx")
const { RunbookTitle } = await import("./titleBar.tsx")
const { makeSessionRequests } = await import("./sessions/requests.ts")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { CommandPalette } = await import("./palette/palette.tsx")
const { makeWindowCommands, WindowCommandsContext } = await import("./palette/windowCommands.ts")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")
quickTimers()

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  document.body.replaceChildren()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const HASH = `sha256:${"0".repeat(64)}`
const RUNBOOK = "/work/steps/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
  name: "steps",
  path: RUNBOOK,
  blocks: 0,
  openedBy: "person",
})

const step = (index: number, id: string, title: string) => ({
  _tag: "Configured",
  props: {},
  index,
  tag: "Step",
  block: "Step",
  class: "task",
  id,
  title,
  step: true,
  span: SPAN,
  effects: ["process"],
})

const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
  hash: HASH,
  tree: {
    type: "root",
    children: [0, 1, 2].map((index) => ({ type: "block", index, children: [] })),
  },
  blocks: [step(0, "one", "First"), step(1, "two", "Second\u200B"), step(2, "three", "Third")],
  warnings: [],
})

const broken = {
  _tag: "Misconfigured",
  index: 2,
  tag: "Step",
  block: "Step",
  class: "task",
  id: "three",
  step: true,
  span: SPAN,
  errors: [
    {
      _tag: "ConfigError",
      code: "badProp",
      message: "broken",
      location: { file: RUNBOOK, span: SPAN },
    },
  ],
}
const withBroken = Schema.decodeUnknownSync(DocumentView)({
  ...Schema.encodeSync(DocumentView)(DOCUMENT),
  blocks: [...Schema.encodeSync(DocumentView)(DOCUMENT).blocks.slice(0, 2), broken],
})

const DONE = { _tag: "Done", outcome: "success" }
const FAILED = { _tag: "Failed", error: { _tag: "TaskFailed", message: "Exit 1.", exitCode: 1 } }
const WAITS = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: "elsewhere", capability: "values" }],
}
const TRUSTED = { trusted: true, hash: DOCUMENT.hash } as const

const viewsOf = (statuses: Readonly<Record<string, unknown>> = {}): Live["blocks"] =>
  new Map(
    ["one", "two", "three"].map((block) => [
      block,
      Schema.decodeUnknownSync(BlockView)(
        withCanRun({
          block,
          tag: "Step",
          class: "task",
          status: statuses[block] ?? { _tag: "Idle" },
          actions: [],
          outputs: {},
        }),
      ),
    ]),
  )

const Drawn: View<Schema.Json, Schema.Json, Schema.Json> = () => <button type="button">Run</button>

const READ: Partial<Live> = { shown: new Map<number, ShownView>(), trust: TRUSTED }

async function page(live: Partial<Live> = READ, fresh = false, drawn = DOCUMENT) {
  const store = makeLiveStore()
  const opening = fresh ? makeOpening({ live: store, place: undefined }) : SETTLED
  store.set({ blocks: viewsOf(), document: drawn, ...live })
  const following = fakeFollowing({ live: store })
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  render(
    <WindowCommandsContext value={commands}>
      <FollowingContext value={following}>
        <OpeningContext value={opening}>
          <RunbookTitle
            commands={commands}
            engine={engine}
            session={session}
            document={drawn}
            requests={makeSessionRequests()}
          />
          <ViewsContext value={{ Step: Drawn }}>
            <Runbook session={session} document={drawn} />
          </ViewsContext>
          <CommandPalette commands={commands} />
        </OpeningContext>
      </FollowingContext>
    </WindowCommandsContext>,
  )
  const set = (next: Partial<Live>) => act(() => store.set({ ...store.get(), ...next }))
  return { commands, set }
}

const next = () => screen.queryByRole("button", { name: /next step|trust notice/i })
const menu = () => screen.getByRole("button", { name: "Menu" })
const frame = (id: string) => document.getElementById(`runbook-block-${id}`)!
const notice = () => screen.getByRole("region", { name: "Trust this runbook" })
const focused = () => document.activeElement
const press = (init: KeyboardEventInit = {}) => {
  let taken = false
  act(() => {
    taken = !fireEvent.keyDown(focused() ?? document.body, { key: "j", ctrlKey: true, ...init })
  })
  return taken
}
const said = () =>
  [...document.querySelectorAll("header > [role='status']")].map((each) => each.textContent)

describe("Next step", () => {
  it("goes to the first step that can be done, names it marked, and goes there again", async () => {
    const { set } = await page()
    const user = userEvent.setup()
    set({ blocks: viewsOf({ one: DONE }) })
    expect(next()!.getAttribute("aria-label")).toBe("Go to next step: Second[U+200B]")
    expect(next()!.textContent).toBe("Next step")
    for (let click = 0; click < 2; click++) {
      await user.click(next()!)
      expect(focused()).toBe(frame("two"))
    }
    await waitFor(() => expect(said()).toEqual(["At step 2 of 3: Second[U+200B]"]))
  })

  it("cuts a long step name at 80 characters where it is heard", async () => {
    const encoded = Schema.encodeSync(DocumentView)(DOCUMENT)
    const blocks = [step(0, "one", "a".repeat(300)), ...encoded.blocks.slice(1)]
    await page(READ, false, Schema.decodeUnknownSync(DocumentView)({ ...encoded, blocks }))
    expect(next()!.getAttribute("aria-label")).toBe(`Go to next step: ${"a".repeat(79)}…`)
  })

  it("names and goes to a step that stands in a closed <details>, not past it", async () => {
    const encoded = Schema.encodeSync(DocumentView)(DOCUMENT)
    const [first, second, third] = encoded.tree.children!
    const fold = { type: "mdxJsxFlowElement", name: "details", props: {}, children: [second!] }
    const tree = { type: "root", children: [first!, fold, third!] }
    const { set } = await page(
      READ,
      false,
      Schema.decodeUnknownSync(DocumentView)({ ...encoded, tree }),
    )
    frame("two").closest("details")!.open = false
    set({ blocks: viewsOf({ one: DONE }) })
    expect(next()!.getAttribute("aria-label")).toBe("Go to next step: Second[U+200B]")
    await userEvent.setup().click(next()!)
    expect(focused()).toBe(frame("two"))
  })

  it("stands beside a button that goes to the step that failed, not to the first", async () => {
    await page({ ...READ, blocks: viewsOf({ two: FAILED }) })
    expect(screen.queryByRole("button", { name: /can't run/ })).toBeNull()
    await userEvent.setup().click(screen.getByRole("button", { name: /^1 failed/ }))
    expect(focused()).toBe(frame("two"))
  })

  it("stops Tab in order at each button of the header, Next step before Menu, where one step failed and another can't run", async () => {
    const { commands } = await page({
      ...READ,
      document: withBroken,
      blocks: viewsOf({ one: FAILED }),
    })
    const files = { shown: false, press: () => undefined, badge: undefined }
    act(() => commands.publish("files", { ...files, revealRunbook: () => undefined }))
    const user = userEvent.setup()
    const stops: Array<string | null | undefined> = []
    for (const _ of document.querySelectorAll("header button")) {
      await user.tab()
      stops.push(focused()?.getAttribute("aria-label") ?? focused()?.textContent)
    }
    expect(stops).toEqual([
      "0 of 3 steps done. Show contents",
      "1 failed. Go to that step.",
      "1 can't run. Go to that step.",
      "Session steps",
      "Go to next step: First",
      "Show files",
      "Menu",
    ])
    await user.tab()
    expect(document.querySelector("header")!.contains(focused())).toBe(false)
  })

  it.each([
    ["Go to next step (Ctrl+J)", /next step/i, {}],
    [
      "Go to the trust notice (Ctrl+J)",
      "Go to trust notice",
      { trust: { trusted: false, hash: DOCUMENT.hash } },
    ],
    ["No step can be done now", /next step/i, { ended: "This session is closed." }],
    ["Go to that step", /^1 failed/, { blocks: viewsOf({ one: FAILED }) }],
    ["Go to the first one", /^2 failed/, { blocks: viewsOf({ one: FAILED, two: FAILED }) }],
  ])('says "%s" in a tooltip', async (tip, name, live) => {
    await page({ ...READ, ...live })
    act(() => screen.getByRole("button", { name }).focus())
    expect((await screen.findByRole("tooltip")).textContent).toBe(tip)
  })

  it("reads and is named Go to trust notice while the notice shows, goes there, and trusts nothing", async () => {
    await page({ ...READ, trust: { trusted: false, hash: DOCUMENT.hash } })
    expect(next()!.getAttribute("aria-label")).toBe("Go to trust notice")
    expect(next()!.textContent).toBe("Go to trust notice")
    await userEvent.setup().click(next()!)
    expect(focused()).toBe(notice())
    expect(next()!.textContent).toBe("Go to trust notice")
  })

  it("reads Next step once the runbook is trusted", async () => {
    const { set } = await page({ ...READ, trust: { trusted: false, hash: DOCUMENT.hash } })
    set({ trust: TRUSTED })
    expect(next()!.textContent).toBe("Next step")
    expect(next()!.getAttribute("aria-label")).toBe("Go to next step: First")
  })

  it("is named only Next step, and does nothing, before the steps' states are known", async () => {
    await page({})
    expect(next()!.textContent).toBe("Next step")
    expect(next()!.getAttribute("aria-label")).toBeNull()
    expect(next()!.hasAttribute("aria-disabled")).toBe(false)
    await userEvent.setup().click(next()!)
    expect(focused()).toBe(next())
    expect(press()).toBe(true)
    expect(focused()).toBe(next())
  })

  it.each([
    ["the next step", READ, () => frame("one")],
    [
      "the trust notice",
      { ...READ, trust: { trusted: false, hash: DOCUMENT.hash } },
      () => notice(),
    ],
  ] as const)(
    "asked for before the states are known, goes to %s once they are",
    async (_, live, to) => {
      const { set } = await page({}, true)
      press()
      expect(focused()).toBe(document.body)
      set(live)
      await waitFor(() => expect(focused()).toBe(to()))
      act(() => (focused() as HTMLElement).blur())
      set({ blocks: viewsOf({ one: DONE }) })
      await act(() => Bun.sleep(5))
      expect(focused()).toBe(document.body)
    },
  )

  it("asked for before the states are known, says that no step can be done if the session ends", async () => {
    const { set } = await page({}, true)
    press()
    set({ ended: "This session is closed." })
    await waitFor(() => expect(said()).toEqual(["No step can be done now"]))
  })

  it.each([
    ["no step can be done", { blocks: viewsOf({ one: WAITS, two: WAITS, three: WAITS }) }],
    ["the session has ended", { ended: "This session is closed." }],
  ])("stays where it is when %s, grey and still in the Tab order, and says so", async (_, live) => {
    await page({ ...READ, ...live })
    const button = next()!
    expect(button.getAttribute("aria-label")).toBe("Next step. No step can be done now")
    expect(button.getAttribute("aria-disabled")).toBe("true")
    expect(button.hasAttribute("disabled")).toBe(false)
    await userEvent.setup().click(button)
    expect(focused()).toBe(button)
    await waitFor(() => expect(said()).toEqual(["No step can be done now"]))
    expect(press()).toBe(true)
    expect(focused()).toBe(button)
  })

  it("goes in instruction mode to the first step not marked as done, waiting or not", async () => {
    const views = new Map(viewsOf({ two: WAITS }))
    views.set("one", { ...views.get("one")!, markedDone: true })
    await page({ ...READ, blocks: views, instructionMode: true })
    expect(next()!.getAttribute("aria-label")).toBe("Go to next step: Second[U+200B]")
  })

  it("isn't there once every step is done, and Ctrl+J and the palette have nothing to run", async () => {
    const { commands } = await page({
      ...READ,
      blocks: viewsOf({ one: DONE, two: DONE, three: DONE }),
    })
    expect(next()).toBeNull()
    press()
    expect(focused()).toBe(document.body)
    expect(commands.run("nextStep")).toBe(false)
  })

  it.each([
    [
      "the session has ended",
      { ended: "This session is closed." },
      ["done", "notDone", "notDone"],
      undefined,
    ],
    [
      "every step is done",
      { blocks: viewsOf({ one: DONE, two: DONE, three: DONE }) },
      ["done", "done", "done"],
      undefined,
    ],
    [
      "the session ended with a step warned, one stopped and one waiting",
      {
        ended: "This session is closed.",
        blocks: viewsOf({
          one: { _tag: "Done", outcome: "warning" },
          two: { _tag: "Failed", error: { _tag: "TaskCancelled" } },
          three: {
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: "one", capability: "values" }],
          },
        }),
      },
      ["warnings", "stopped", "waiting"],
      "Waits for First",
    ],
  ])(
    "leaves Contents each step's state and no next step when %s, its button still there",
    async (_, live, signs, why) => {
      const { commands } = await page({ ...READ, blocks: viewsOf({ one: DONE }), ...live })
      const rows = commands.published.get().contents!.rows.filter((row) => row.kind === "step")
      expect(rows.map((row) => [row.sign, row.next])).toEqual<unknown>(
        signs.map((sign) => [sign, false]),
      )
      expect(rows.at(-1)!.why).toBe(why)
      expect(screen.getByRole("button", { name: /Show contents$/ })).not.toBeNull()
    },
  )

  it("moves the focus on a press once, however long it is held", async () => {
    await page()
    const user = userEvent.setup()
    act(() => next()!.focus())
    await user.keyboard("{Enter>}")
    expect(focused()).toBe(frame("one"))
    let heard = 0
    frame("one").addEventListener("keydown", () => heard++)
    expect([fireEvent.keyDown(focused()!, { key: "Enter", repeat: true }), heard]).toEqual([
      false,
      0,
    ])
    await user.keyboard("{/Enter}")
  })
})

describe("Ctrl+J", () => {
  it("goes to the next step from anywhere, a field too, keeping what was typed", async () => {
    await page()
    const field = document.body.appendChild(document.createElement("input"))
    await userEvent.setup().type(field, "typed")
    expect(press()).toBe(true)
    expect(focused()).toBe(frame("one"))
    expect(field.value).toBe("typed")
  })

  it("asks for the focus ring, which a click does not", async () => {
    await page()
    const focus = spyOn(window.HTMLElement.prototype, "focus")
    await userEvent.setup().click(next()!)
    press()
    expect(focus.mock.calls.flatMap(([options]) => options ?? []).slice(-2)).toEqual([
      { preventScroll: true },
      { preventScroll: true, focusVisible: true } as FocusOptions,
    ])
    focus.mockRestore()
  })

  it("does nothing for a repeat, which it still takes, nor while text is composed", async () => {
    await page()
    expect(press({ repeat: true })).toBe(true)
    expect(focused()).toBe(document.body)
    expect(press({ isComposing: true })).toBe(false)
    expect(focused()).toBe(document.body)
    press()
    expect(focused()).toBe(frame("one"))
  })

  it("moves once while it is held", async () => {
    const { set } = await page()
    press()
    set({ blocks: viewsOf({ one: DONE }) })
    expect(press({ repeat: true })).toBe(true)
    expect(focused()).toBe(frame("one"))
    press()
    expect(focused()).toBe(frame("two"))
  })

  it.each(["dialog", "alertdialog", "menu"])("does nothing while a %s is open", async (role) => {
    await page()
    const open = document.body.appendChild(document.createElement("div"))
    open.setAttribute("role", role)
    press()
    expect(focused()).toBe(document.body)
    open.dataset["state"] = "closed"
    press()
    expect(focused()).toBe(frame("one"))
  })

  it("does nothing while the palette is open", async () => {
    const { commands } = await page()
    act(() => commands.setPalette(true))
    await waitFor(() => expect(focused()).toBe(screen.getByRole("combobox")))
    press()
    expect(focused()).toBe(screen.getByRole("combobox"))
  })
})

describe("the palette's Go to Next Step", () => {
  it("is listed with its shortcut, and runs once the palette is gone, so the step keeps the focus", async () => {
    const { commands } = await page()
    const user = userEvent.setup()
    act(() => menu().focus())
    act(() => commands.setPalette(true))
    await waitFor(() => expect(focused()).toBe(screen.getByRole("combobox")))
    const row = screen.getByRole("option", { name: /Go to Next Step/ })
    expect(row.textContent).toBe("Go to Next StepCtrl+J")
    await user.click(row)
    await waitFor(() => expect(focused()).toBe(frame("one")))
    await act(() => Bun.sleep(50))
    expect(focused()).toBe(frame("one"))
  })
})

describe("a button of the header that goes away with the focus", () => {
  const button = (name: RegExp) => screen.getByRole("button", { name })

  it("hands it to the one after it: failed, what can't run, the session, then Next step and Menu", async () => {
    const { set } = await page({ ...READ, document: withBroken, blocks: viewsOf({ one: FAILED }) })
    act(() => button(/^1 failed/).focus())
    set({ blocks: viewsOf() })
    await waitFor(() => expect(focused()).toBe(button(/^1 can't run/)))
    set({ document: DOCUMENT })
    await waitFor(() => expect(focused()).toBe(button(/^Session /)))
    act(() => next()!.focus())
    set({ blocks: viewsOf({ one: DONE, two: DONE, three: DONE }) })
    await waitFor(() => expect(focused()).toBe(menu()))
  })

  it("leaves the focus alone where it was somewhere else", async () => {
    const { set } = await page()
    act(() => frame("one").querySelector("button")!.focus())
    const at = focused()
    set({ blocks: viewsOf({ one: DONE, two: DONE, three: DONE }) })
    await act(() => Bun.sleep(20))
    expect(focused()).toBe(at)
  })
})
