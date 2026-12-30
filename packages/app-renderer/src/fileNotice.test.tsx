import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { History } from "lucide-react"
import type { ReactNode } from "react"
import { DocumentView, SessionSummary, SessionView } from "@runbooks/core/protocol"
import { FollowingContext } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { RunbookFileNotice } = await import("./fileNotice.tsx")
const { SessionNotice } = await import("./sessions/notices.tsx")
const { openerLeft, openersOf } = await import("@runbooks/ui/openers")
const { RunbookColumn } = await import("./runbookColumn.tsx")
const { makeStore } = await import("./store.ts")
const { HeaderMenu } = await import("./palette/headerMenu.tsx")
const { WindowCommandsContext, makeWindowCommands } = await import("./palette/windowCommands.ts")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
quickTimers()
afterEach(() => {
  fireEvent.keyDown(window, { key: "Tab" })
  cleanup()
})

const RUNBOOK = "/work/demo/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 3, column: 20 } }
const hashOf = (digit: number) => `sha256:${String(digit).repeat(64)}`

const document = Schema.decodeUnknownSync(DocumentView)({
  hash: hashOf(0),
  tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
  blocks: [
    {
      _tag: "Configured",
      index: 0,
      tag: "Example",
      block: "Example",
      class: "task",
      id: "deploy",
      span: SPAN,
      step: true,
      effects: [],
    },
  ],
  warnings: [],
})

const decoded = Schema.decodeUnknownSync(
  Schema.Struct({
    runbookOnDisk: SessionView.fields.runbookOnDisk,
    reloadHeld: SessionView.fields.reloadHeld,
    unwatched: SessionView.fields.unwatched,
    trust: Schema.optionalKey(SessionView.fields.trust),
  }),
)

interface Shown {
  readonly runbookOnDisk?: unknown
  readonly reloadHeld?: unknown
  readonly unwatched?: { readonly message: string }
  readonly trust?: unknown
  readonly reloadsOnSave?: true
  readonly instructionMode?: boolean
  readonly deployHidden?: boolean
  readonly ended?: string
}

const liveOf = ({ reloadsOnSave, instructionMode, deployHidden, ended, ...view }: Shown): Live => ({
  blocks: new Map(),
  ...decoded(view),
  ...(reloadsOnSave === undefined ? {} : { reloadsOnSave }),
  ...(instructionMode === undefined ? {} : { instructionMode }),
  ...(ended === undefined ? {} : { ended }),
  ...(deployHidden === true ? { shown: new Map([[0, { index: 0, hidden: true }]]) } : {}),
})

const changed = (version: number) => ({ _tag: "Changed", hash: hashOf(version) })
const GONE = { _tag: "Gone", path: RUNBOOK }
const running = (...blocks: ReadonlyArray<string>) => ({ _tag: "Running", blocks })
const unreadable = (message: string) => ({ _tag: "Unreadable", message })
const configError = (file: string, line: number, message: string, suggestion?: string) => ({
  _tag: "ConfigError",
  code: "syntax",
  message,
  location: { file, span: { start: { line, column: 1 }, end: { line, column: 9 } } },
  ...(suggestion === undefined ? {} : { suggestion }),
})
const invalid = (count: 1 | 2) => ({
  _tag: "Invalid",
  errors: [
    configError(RUNBOOK, 7, "First."),
    ...(count === 1 ? [] : [configError(RUNBOOK, 9, "Second.")]),
  ],
  warnings: [],
})

function show(
  shown: Shown = {},
  {
    path = RUNBOOK,
    remote,
    resumed = false,
    body = <div data-block-index={0}>step 0</div>,
    inRunbookColumn = false,
  }: {
    readonly path?: string
    readonly remote?: true
    readonly resumed?: boolean
    readonly body?: ReactNode
    readonly inRunbookColumn?: boolean
  } = {},
) {
  const store = makeLiveStore()
  store.set(liveOf(shown))
  const reloads: Array<"reload"> = []
  const jumps: unknown[] = []
  /** What was pressed on the notice behind the one about the file. */
  const behind: Array<"started" | "dismissed"> = []
  const following = fakeFollowing({ live: store, reloadRunbook: () => void reloads.push("reload") })
  const commands = makeWindowCommands({} as never)
  commands.publish("navigation", {
    pages: undefined,
    showHidden: (target) => {
      jumps.push(target)
      return true
    },
  })
  const session = Schema.decodeUnknownSync(SessionSummary)({
    session: "0197a3c4-5d2e-7b1f-8a6c-3e9d0f4b7c21",
    name: "demo",
    path,
    blocks: 1,
    openedBy: "person",
    ...(remote === undefined ? {} : { remote }),
  })
  const words = makeStore("")
  const page = <div className="runbook-body">{body}</div>
  render(
    <WindowCommandsContext value={commands}>
      <FollowingContext value={following}>
        <RunbookFileNotice document={document} session={session}>
          {(notice) =>
            inRunbookColumn ? (
              <RunbookColumn findWords={words} notice={notice}>
                {page}
              </RunbookColumn>
            ) : (
              <div className="runbook-column">
                <div data-testid="above">
                  {notice ??
                    (!resumed ? (
                      <p data-notice="opened">Resumed</p>
                    ) : (
                      <SessionNotice
                        of="opened"
                        icon={History}
                        title="Resumed"
                        text="Next: step 0."
                        action={{ label: "Start new session", run: () => behind.push("started") }}
                        onDismiss={() => behind.push("dismissed")}
                      >
                        {null}
                      </SessionNotice>
                    ))}
                </div>
                <main className="app-main">{page}</main>
              </div>
            )
          }
        </RunbookFileNotice>
      </FollowingContext>
    </WindowCommandsContext>,
  )
  return {
    reloads,
    jumps,
    behind,
    becomes: (next: Shown) => act(() => store.set(liveOf(next))),
  }
}

const above = () => screen.getByTestId("above")
const region = () => within(above()).queryByRole("region")
const nameNow = () => region()?.getAttribute("aria-label") ?? undefined
const paragraphs = () =>
  [...(region()?.querySelectorAll("p") ?? [])].map((each) => each.textContent)
const listed = () => [...(region()?.querySelectorAll("li") ?? [])].map((each) => each.textContent)
const buttons = () =>
  [...(region()?.querySelectorAll("button") ?? [])].map(
    (each) => each.getAttribute("aria-label") ?? each.textContent,
  )
const button = (name: string) => within(above()).getByRole("button", { name })
const heard = () => screen.getByRole("status").textContent
const hears = (words: string) => waitFor(() => expect(heard()).toBe(words))
const dismiss = () => fireEvent.click(button("Dismiss"))

const CHANGED = "Runbook changed"
const CHANGED_TEXT =
  "runbook.mdx was saved after this window read it. Reload to see the new version. You may be asked to trust it again, and steps that changed may start over."
const IS_GONE = "This runbook's file is gone"
const STILL = `${RUNBOOK} was moved or deleted. You're still seeing the version this window read.`
const GONE_TEXT = `${STILL} To keep this session, put the file back in the same place, unchanged. If you close the session first, open it again with Switch Session.`
const HELD = "This runbook changed on disk"
const WAITS = `${HELD}. It reloads once this step stops running:`

describe("the notice about the runbook's file", () => {
  it("says that the runbook changed, with Reload, and what a screen reader hears of it", async () => {
    show({ runbookOnDisk: changed(1) })
    expect(nameNow()).toBe(CHANGED)
    expect(paragraphs()).toEqual([CHANGED, CHANGED_TEXT])
    expect(buttons()).toEqual(["Reload", "Dismiss"])
    expect(region()?.dataset["tone"]).toBe("info")
    expect(heard()).toBe("")
    await hears(`${CHANGED}. ${CHANGED_TEXT}`)
  })

  it("names the runbook's own file, with a character nobody sees shown", () => {
    show({ runbookOnDisk: changed(1) }, { path: "C:\\work\\de\u200bploy.mdx" })
    expect(paragraphs()[1]).toStartWith("de[U+200B]ploy.mdx was saved after")
  })

  it("says that the file is gone, with its whole path and no Reload", async () => {
    show({ runbookOnDisk: GONE })
    expect(nameNow()).toBe(IS_GONE)
    expect(paragraphs()).toEqual([IS_GONE, GONE_TEXT])
    expect(buttons()).toEqual(["Dismiss"])
    expect(region()?.dataset["tone"]).toBe("warning")
    await hears(`${IS_GONE}. ${GONE_TEXT}`)
  })

  it("promises nothing of the session for a runbook that came from a URL", () => {
    show({ runbookOnDisk: GONE }, { remote: true })
    expect(paragraphs()).toEqual([IS_GONE, STILL])
  })

  it("shows one at a time: the file is gone, then a reload held back, then the runbook changed", () => {
    const { becomes } = show({ runbookOnDisk: GONE, reloadHeld: unreadable("no file") })
    expect(nameNow()).toBe(IS_GONE)
    becomes({ runbookOnDisk: changed(1), reloadHeld: invalid(1) })
    expect(nameNow()).toBe(HELD)
    becomes({ runbookOnDisk: changed(1), reloadHeld: running("deploy") })
    expect(paragraphs()).toEqual([WAITS])
    becomes({ runbookOnDisk: changed(1) })
    expect(nameNow()).toBe(CHANGED)
    becomes({})
    expect(region()).toBeNull()
    expect(above().textContent).toBe("Resumed")
    expect(heard()).toBe("")
  })

  it("shows what is due beside a notice that the files aren't watched, and nothing in a session that ended", () => {
    const unwatched = { message: "Runbooks could not watch the rest." }
    const { becomes } = show({ runbookOnDisk: changed(1), unwatched })
    expect(nameNow()).toBe(CHANGED)
    becomes({ runbookOnDisk: GONE, reloadHeld: invalid(1), ended: "Closed." })
    expect(region()).toBeNull()
  })

  it.each([
    ["before trust", { trust: { trusted: false, hash: hashOf(0) } }],
    ["in instruction mode", { instructionMode: true }],
  ] as const)("shows the same %s", (_, more) => {
    const { becomes } = show({ runbookOnDisk: changed(1), ...more })
    expect(paragraphs()).toEqual([CHANGED, CHANGED_TEXT])
    becomes({ runbookOnDisk: GONE, ...more })
    expect(paragraphs()).toEqual([IS_GONE, GONE_TEXT])
  })

  it("is heard once for several saves", async () => {
    const { becomes } = show({ runbookOnDisk: changed(1) })
    await hears(`${CHANGED}. ${CHANGED_TEXT}`)
    const told: Array<string | null> = []
    const status = screen.getByRole("status")
    const seen = new MutationObserver(() => told.push(status.textContent))
    seen.observe(status, { childList: true, characterData: true, subtree: true })
    becomes({ runbookOnDisk: changed(2) })
    await act(() => Effect.runPromise(Effect.sleep("150 millis")))
    seen.disconnect()
    expect(told).toEqual([])
  })
})

describe("the × of the notice", () => {
  it("hides a change until the next save, also when that save is the same edit after an undo", async () => {
    const { becomes } = show({ runbookOnDisk: changed(1) })
    await hears(`${CHANGED}. ${CHANGED_TEXT}`)
    dismiss()
    expect(region()).toBeNull()
    expect(above().textContent).toBe("Resumed")
    expect(heard()).toBe("")
    becomes({ runbookOnDisk: changed(1) })
    expect(region()).toBeNull()
    becomes({ runbookOnDisk: changed(2) })
    expect(nameNow()).toBe(CHANGED)
    await hears(`${CHANGED}. ${CHANGED_TEXT}`)
    dismiss()
    becomes({})
    becomes({ runbookOnDisk: changed(2) })
    expect(nameNow()).toBe(CHANGED)
  })

  it("hides the errors of a held reload until the next edit, also once an undo ends that reload", async () => {
    const { becomes } = show({ reloadHeld: invalid(1), runbookOnDisk: changed(1) })
    expect(nameNow()).toBe(HELD)
    dismiss()
    becomes({})
    expect(region()).toBeNull()
    expect(heard()).toBe("")
    becomes({ runbookOnDisk: changed(2) })
    expect(nameNow()).toBe(CHANGED)
    await hears(`${CHANGED}. ${CHANGED_TEXT}`)
  })

  it("hides that the file is gone until it was back and goes again", () => {
    const { becomes } = show({ runbookOnDisk: GONE })
    dismiss()
    becomes({ runbookOnDisk: GONE, reloadHeld: unreadable("no file") })
    expect(region()).toBeNull()
    becomes({})
    becomes({ runbookOnDisk: GONE })
    expect(nameNow()).toBe(IS_GONE)
  })

  it("says that the file is gone after a change was hidden, and the change once the file is back", () => {
    const { becomes } = show({ runbookOnDisk: changed(1) })
    dismiss()
    becomes({ runbookOnDisk: GONE })
    expect(nameNow()).toBe(IS_GONE)
    dismiss()
    becomes({ runbookOnDisk: changed(1) })
    expect(nameNow()).toBe(CHANGED)
  })

  it.each([
    ["errors", invalid(1), invalid(2)],
    ["a file that can't be read", unreadable("EACCES"), unreadable("EIO")],
  ])(
    "hides a reload held back by %s, and brings up no other notice, until the next save or refusal",
    (_, held, other) => {
      const { becomes } = show({ runbookOnDisk: changed(1), reloadHeld: held })
      dismiss()
      expect(region()).toBeNull()
      becomes({ runbookOnDisk: changed(2), reloadHeld: held })
      expect(nameNow()).toBe(HELD)
      dismiss()
      becomes({ runbookOnDisk: changed(2), reloadHeld: other })
      expect(nameNow()).toBe(HELD)
    },
  )

  it("hides a reload that waits for a step until the step ends, through each save, and then says what is true", () => {
    const { becomes } = show({ runbookOnDisk: changed(1), reloadHeld: running("deploy", "other") })
    dismiss()
    expect(region()).toBeNull()
    becomes({ runbookOnDisk: changed(2), reloadHeld: running("deploy") })
    expect(region()).toBeNull()
    becomes({ runbookOnDisk: changed(2) })
    expect(nameNow()).toBe(CHANGED)
    becomes({ reloadHeld: running("deploy") })
    expect(nameNow()).toBe(HELD)
  })
})

describe("a double click in the notice", () => {
  it.each([
    ["Dismiss", "Dismiss", GONE],
    ["Reload", "Start new session", changed(1)],
  ])("on %s does one thing, and nothing to the notice behind it", (first, second, onDisk) => {
    const { becomes, behind } = show({ runbookOnDisk: onDisk }, { resumed: true })
    fireEvent.click(button(first), { detail: 1 })
    becomes({})
    fireEvent.click(button(second), { detail: 2 })
    expect(behind).toEqual([])
    fireEvent.click(button(second), { detail: 1 })
    expect(behind).toHaveLength(1)
  })
})

describe("the keyboard in the notice", () => {
  const focused = () => {
    const active = globalThis.document.activeElement
    return active?.getAttribute("aria-label") ?? active?.textContent
  }

  it("reloads once for a held key, and hides once", () => {
    const { reloads } = show({ runbookOnDisk: changed(1) })
    fireEvent.click(button("Reload"))
    expect(fireEvent.keyDown(window, { key: "Enter", repeat: true })).toBe(false)
    fireEvent.keyDown(window, { key: "Tab" })
    dismiss()
    expect(fireEvent.keyDown(window, { key: "Enter", repeat: true })).toBe(false)
    fireEvent.keyDown(window, { key: "Tab" })
    expect(reloads).toEqual(["reload"])
  })

  it("takes no focus as it comes, and gives it to what is in view when it is hidden or goes", async () => {
    const user = userEvent.setup()
    const { becomes } = show()
    becomes({ runbookOnDisk: changed(1) })
    expect(globalThis.document.activeElement).toBe(globalThis.document.body)
    await user.tab()
    expect(focused()).toBe("Reload")
    await user.tab()
    await user.keyboard("{Enter}")
    expect(focused()).toBe("step 0")

    becomes({ runbookOnDisk: changed(2) })
    button("Reload").focus()
    becomes({})
    await waitFor(() => expect(focused()).toBe("step 0"))
  })

  it("goes to what is in view when the notice takes the place of the one behind it", async () => {
    const { becomes, behind } = show({}, { resumed: true })
    button("Start new session").focus()
    becomes({ runbookOnDisk: GONE })
    await waitFor(() => expect(focused()).toBe("step 0"))
    expect(nameNow()).toBe(IS_GONE)

    button("Dismiss").focus()
    becomes({})
    await waitFor(() => expect(focused()).toBe("step 0"))
    expect(behind).toEqual([])
  })

  it("goes to the heading at the line, not to the frame of the whole chapter", async () => {
    show(
      { runbookOnDisk: changed(1) },
      {
        body: (
          <div data-runbook-page={0}>
            <section data-block-index={0} aria-label="Chapter block">
              <h2>Heading</h2>
            </section>
          </div>
        ),
      },
    )
    const drawnAt = (element: Element, y: number) => {
      element.getBoundingClientRect = () => DOMRect.fromRect({ y, height: 500 })
    }
    drawnAt(screen.getByRole("main"), 0)
    drawnAt(screen.getByRole("region", { name: "Chapter block" }), 0)
    drawnAt(screen.getByRole("heading", { name: "Heading" }), 40)
    button("Dismiss").focus()
    dismiss()
    await waitFor(() => expect(focused()).toBe("Heading"))
  })

  it.each(["Reload", "Dismiss"])(
    "stays on %s as a low window draws the notice in the page",
    async (name) => {
      const own = window.matchMedia
      let low = false
      const followers = new Set<() => void>()
      Reflect.set(window, "matchMedia", () => ({
        get matches() {
          return low
        },
        addEventListener: (_: string, listener: () => void) => followers.add(listener),
        removeEventListener: (_: string, listener: () => void) => followers.delete(listener),
      }))
      try {
        show({ runbookOnDisk: changed(1) }, { inRunbookColumn: true })
        const before = screen.getByRole("button", { name })
        before.focus()
        await act(async () => {
          low = true
          for (const listener of followers) listener()
        })
        const after = within(screen.getByRole("main")).getByRole("button", { name })
        expect(after).not.toBe(before)
        await waitFor(() => expect(globalThis.document.activeElement).toBe(after))
      } finally {
        Reflect.set(window, "matchMedia", own)
      }
    },
  )

  it("goes back to the Menu from a dialog whose opener on the notice is gone", () => {
    const { becomes } = show(
      { runbookOnDisk: changed(1) },
      { body: <HeaderMenu commands={makeWindowCommands({} as never)} /> },
    )
    const reload = button("Reload")
    const openers = openersOf(reload)
    expect(openerLeft(openers)).toBe(reload)
    becomes({})
    expect(openerLeft(openers)).toBe(screen.getByRole("button", { name: "Menu" }))
  })

  it("goes to the × when only the button with the focus goes", async () => {
    const { becomes } = show({ runbookOnDisk: changed(1) })
    button("Reload").focus()
    becomes({ runbookOnDisk: GONE })
    await waitFor(() => expect(focused()).toBe("Dismiss"))
    becomes({ runbookOnDisk: changed(1) })
    expect(focused()).toBe("Dismiss")
  })
})

describe("a reload that is held back", () => {
  it("names the blocks it waits for, each linked to its frame, in whatever chapter that is", async () => {
    const { jumps } = show({ reloadHeld: running("deploy", "gone") })
    expect(nameNow()).toBe(HELD)
    expect(paragraphs()).toEqual([`${HELD}. It reloads once these steps stop running:`])
    expect(listed()).toEqual(["deploy", "gone"])
    expect(buttons()).toEqual(["Dismiss"])
    const link = within(above()).getByRole("link", { name: "deploy" })
    expect(link.getAttribute("href")).toBe("#runbook-block-deploy")
    expect(within(above()).queryByRole("link", { name: "gone" })).toBeNull()
    fireEvent.click(link)
    expect(jumps).toEqual(["runbook-block-deploy"])
  })

  it("names a block the engine hides as its id, and links it once it shows", () => {
    const reloadHeld = running("deploy")
    const { becomes } = show({ reloadHeld, deployHidden: true })
    expect(within(above()).queryByRole("link")).toBeNull()
    expect(listed()).toEqual(["deploy"])
    becomes({ reloadHeld })
    expect(within(above()).queryByRole("link", { name: "deploy" })).not.toBeNull()
  })

  it("lists the saved runbook's errors, each with its file, its line and the nearest name", () => {
    show({
      reloadHeld: {
        _tag: "Invalid",
        errors: [
          configError(RUNBOOK, 7, "Expected a closing tag for `<Run>`."),
          configError("/work/demo/scripts/setup.yml", 2, "The YAML does not parse."),
          configError(RUNBOOK, 8, "This runbook uses <Rn>.", "<Run>"),
        ],
        warnings: [],
      },
    })
    expect(listed()).toEqual([
      "Line 7: Expected a closing tag for `<Run>`.",
      "scripts/setup.yml, line 2: The YAML does not parse.",
      'Line 8: This runbook uses <Rn>. Did you mean "<Run>"?',
    ])
  })

  it("is heard without its list", async () => {
    show({ reloadHeld: running("deploy") })
    await hears(WAITS)
  })

  const NOT_WATCHED = { message: "Runbooks could not watch /work/demo/runbook.mdx." }
  const NEW_VERSION = `${HELD}, but the new version has`
  const EARLIER = "You're still seeing the earlier version."
  const FIX_ONE = `${NEW_VERSION} an error. ${EARLIER} Fix this, then reload:`
  const FIX_ALL = `${NEW_VERSION} errors. ${EARLIER} Fix these, then reload:`
  const ONCE_ONE = `${NEW_VERSION} an error. ${EARLIER} It reloads once this is fixed:`
  const ONCE_ALL = `${NEW_VERSION} errors. ${EARLIER} It reloads once these are fixed:`
  const CANNOT_READ = `${HELD}, but it can't be read: There is no file at ${RUNBOOK}. ${EARLIER}`
  const DENIED = `${HELD}, but it can't be read: EACCES: permission denied. ${EARLIER}`
  const NO_FILE = unreadable(`There is no file at ${RUNBOOK}.`)
  const EACCES = unreadable("EACCES: permission denied")
  const both = ["Reload", "Dismiss"]

  const STATES: ReadonlyArray<readonly [string, Shown, string, ReadonlyArray<string>]> = [
    ["errors", { reloadHeld: invalid(2) }, FIX_ALL, both],
    ["one error", { reloadHeld: invalid(1) }, FIX_ONE, both],
    [
      "errors, with --watch",
      { reloadHeld: invalid(2), reloadsOnSave: true },
      ONCE_ALL,
      ["Dismiss"],
    ],
    [
      "one error, with --watch",
      { reloadHeld: invalid(1), reloadsOnSave: true },
      ONCE_ONE,
      ["Dismiss"],
    ],
    [
      "errors, with --watch that watches nothing, or not every file",
      { reloadHeld: invalid(2), reloadsOnSave: true, unwatched: NOT_WATCHED },
      FIX_ALL,
      both,
    ],
    ["unreadable, its message ending in a full stop", { reloadHeld: NO_FILE }, CANNOT_READ, both],
    ["unreadable, its message without a full stop", { reloadHeld: EACCES }, DENIED, both],
    ["unreadable, with --watch", { reloadHeld: EACCES, reloadsOnSave: true }, DENIED, ["Dismiss"]],
    [
      "unreadable, with --watch that watches nothing",
      { reloadHeld: EACCES, reloadsOnSave: true, unwatched: NOT_WATCHED },
      DENIED,
      both,
    ],
    ["one step running", { reloadHeld: running("deploy") }, WAITS, ["Dismiss"]],
    [
      "a step running, with --watch",
      { reloadHeld: running("deploy"), reloadsOnSave: true },
      WAITS,
      ["Dismiss"],
    ],
  ]

  const WHERE: ReadonlyArray<readonly [string, Shown]> = [
    ["trusted", { trust: { trusted: true, hash: hashOf(0) } }],
    ["before trust", { trust: { trusted: false, hash: hashOf(0) } }],
    ["in instruction mode", { instructionMode: true }],
  ]

  describe.each(WHERE)("%s", (_, where) => {
    it.each(STATES)("says: %s", (_state, shown, says, has) => {
      show({ ...where, ...shown })
      expect(nameNow()).toBe(HELD)
      expect(paragraphs()).toEqual([says])
      expect(buttons()).toEqual([...has])
    })
  })

  it("keeps the notice with the errors as they are now after a reload, until one works", () => {
    const { reloads, becomes } = show({ reloadHeld: invalid(2) })
    fireEvent.click(button("Reload"))
    expect(fireEvent.keyDown(window, { key: "Enter", repeat: true })).toBe(false)
    fireEvent.keyDown(window, { key: "Tab" })
    becomes({ reloadHeld: invalid(1) })
    expect(listed()).toEqual(["Line 7: First."])
    fireEvent.click(button("Reload"))
    fireEvent.keyDown(window, { key: "Tab" })
    expect(reloads).toEqual(["reload", "reload"])
    becomes({})
    expect(region()).toBeNull()
  })
})
