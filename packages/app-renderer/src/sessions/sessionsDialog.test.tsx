import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { type EngineClient, SessionId, SessionSummary } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain, type FakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { Sessions } = await import("./sessionsDialog.tsx")
const { findTextRanges } = await import("../find/matches.ts")
const { makeSessionRequests } = await import("./requests.ts")
const { act, cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { flushSync } = await import("react-dom")

// The Sessions dialog and Reset Session, over a main that answers the
// engine's commands as JSON.

const id = Schema.decodeSync(SessionId)
const SHOWN = id("0199a5c2-7e3b-7c4d-9a1f-000000000001")
const OLDER = id("0199a5c2-7e3b-7c4d-9a1f-000000000002")
const OTHER = id("0199a5c2-7e3b-7c4d-9a1f-000000000003")
const GONE = id("0199a5c2-7e3b-7c4d-9a1f-000000000004")
const AGENTS = id("0199a5c2-7e3b-7c4d-9a1f-000000000005")
const FRESH = id("0199a5c2-7e3b-7c4d-9a1f-000000000006")
const OTHER2 = id("0199a5c2-7e3b-7c4d-9a1f-000000000007")
const TAKEN = id("0199a5c2-7e3b-7c4d-9a1f-000000000008")
const DEPLOY = "/work/deploy/runbook.mdx"

const current = Schema.decodeUnknownSync(SessionSummary)({
  session: SHOWN,
  name: "brave-badger",
  path: DEPLOY,
  blocks: 1,
  openedBy: "person",
})

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

/** A saved session as `ListSavedSessions` sends it. */
const saved = (
  session: string,
  name: string,
  path: string,
  fields: Record<string, unknown> = {},
) => ({
  session,
  name,
  path,
  createdAt: hoursAgo(48),
  usedAt: hoursAgo(1),
  open: false,
  runbookFound: true,
  ...fields,
})

/** The engine lists these, the most recently used first. */
const LISTED = {
  sessions: [
    saved(SHOWN, "brave-badger", DEPLOY, { open: true, usedAt: hoursAgo(0) }),
    saved(OTHER, "calm-cedar", "/work/network/runbook.mdx", { usedAt: hoursAgo(2) }),
    saved(OLDER, "quiet-otter", DEPLOY, { usedAt: hoursAgo(3), finishedAt: hoursAgo(4) }),
    saved(GONE, "swift-heron", "/work/moved/runbook.mdx", {
      runbookFound: false,
      usedAt: hoursAgo(5),
    }),
    saved(AGENTS, "lucky-comet", "/work/network/runbook.mdx", { open: true, usedAt: hoursAgo(6) }),
  ],
  more: false,
}

/** The session view `GetSession` sends: one block, running when `running`. */
const viewWith = (running: boolean) => ({
  session: SHOWN,
  name: "brave-badger",
  path: DEPLOY,
  trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
  blocks: [
    {
      block: "deploy",
      tag: "Example",
      class: "task",
      status: { _tag: running ? "Running" : "Idle" },
      actions: [],
      outputs: {},
    },
  ],
  shown: [],
  warnings: [],
})

/** An answer that opened `session`. */
const openedAs = (session: string) => ({ _tag: "Opened", session: { ...viewWith(false), session } })

type Answers = Readonly<Record<string, (payload: unknown) => unknown>>

const DEFAULTS: Answers = {
  ListSavedSessions: () => LISTED,
  GetSession: () => viewWith(false),
  ResumeSession: (payload) => openedAs((payload as { session: string }).session),
  ResetSession: () => openedAs(FRESH),
  DeleteSavedSession: () => ({ _tag: "Deleted" }),
}

// As Chromium does for a click the person makes, the page commits what a
// click's handler changed before `document` hears the click: it runs the
// microtasks, where React commits, after each listener, and React's
// listener is on `body`, under `html`. jsdom runs every listener of a click
// a test dispatches first, which hides a dialog that reads, as `document`
// hears the click, state the click changed (Radix decides there whether a
// press began outside it).
const commitClick = () => flushSync(() => {})
beforeEach(() => document.documentElement.addEventListener("click", commitClick))

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  document.documentElement.removeEventListener("click", commitClick)
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const clientOf = async (main: FakeMain): Promise<EngineClient> => {
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  return Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
}

/** The dialog over a main that answers as `answers` say, `DEFAULTS` otherwise, the window showing `shown`. */
const sessionsOf = async (answers: Answers = {}, shown: SessionSummary | null = current) => {
  const all = { ...DEFAULTS, ...answers }
  const main = fakeMain((tag, payload) => all[tag]?.(payload))
  const engine = await clientOf(main)
  const opened: SessionId[] = []
  const requests = makeSessionRequests()
  const showing = (session: SessionSummary | undefined) => (
    <Sessions
      engine={engine}
      current={session}
      onOpened={(next) => opened.push(next)}
      requests={requests}
    />
  )
  const { rerender } = render(showing(shown ?? undefined))
  /** Opens the dialog, as File > Switch Session… does, and waits for its list. */
  const open = async () => {
    act(() => requests.switchSession())
    await within(dialog()).findByText("brave-badger")
  }
  /** Has the window show `session`, as it does once it asks again after a switch or a reset. */
  const show = (session: SessionSummary) => rerender(showing(session))
  return { main, opened, requests, open, show }
}

const asked = (main: FakeMain, tag: string) =>
  main.asked.filter((sent) => sent.tag === tag).map(({ payload }) => payload)

/**
 * Gives the window a moment to do what it must not: a test of something
 * that happens waits for it instead (`waitFor`, `find*`), however long the
 * page takes to draw.
 */
const nothingFollows = () =>
  act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  })

const dialog = () => screen.getByRole("dialog", { name: "Sessions" })
const row = (name: string) => within(dialog()).getByRole("button", { name: new RegExp(`^${name}`) })

describe("the Sessions dialog", () => {
  it("lists every saved session by runbook, the shown one's first, with when each was used and which finished", async () => {
    const { main, open } = await sessionsOf()
    expect(screen.queryByRole("dialog")).toBeNull()
    await open()
    expect(asked(main, "ListSavedSessions")).toHaveLength(1)
    const groups = within(dialog()).getAllByRole("region")
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual([
      DEPLOY,
      "/work/network/runbook.mdx",
      "/work/moved/runbook.mdx",
    ])
    expect(
      within(groups[0]!)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["brave-badgerOpenUsed just now", "quiet-otterFinishedUsed 3 hours ago"])
    expect(row("calm-cedar").textContent).toBe("calm-cedarUsed 2 hours ago")
    expect(row("swift-heron").textContent).toContain("Its runbook is gone, so it can't be opened.")
    // Find in page leaves the dialog out, as the window's other dialogs.
    expect(findTextRanges(document.body, "calm-cedar")).toEqual([])
    // The shown one, one an agent has open, and one with no runbook can't be opened from here.
    for (const name of ["brave-badger", "lucky-comet", "swift-heron"])
      expect(row(name)).toHaveProperty("disabled", true)
    for (const name of ["calm-cedar", "quiet-otter"])
      expect(row(name)).toHaveProperty("disabled", false)
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Filter sessions" }))
  })

  it("is as wide as today's: the kit dialog's 32rem from a small window up", async () => {
    const { open } = await sessionsOf()
    await open()
    const classes = dialog().className.split(" ")
    expect(classes).toContain("sm:max-w-lg")
    expect(classes.filter((name) => name.includes("max-w-2xl"))).toEqual([])
  })

  it("narrows the list by session name or runbook as a filter is typed, ignoring case", async () => {
    const user = userEvent.setup()
    const { open } = await sessionsOf()
    await open()
    const filter = screen.getByRole("searchbox", { name: "Filter sessions" })
    await user.type(filter, "OTTER")
    expect(
      within(dialog())
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["quiet-otterFinishedUsed 3 hours ago"])
    await user.clear(filter)
    await user.type(filter, "network")
    expect(
      within(dialog())
        .getAllByRole("region")
        .map((g) => g.getAttribute("aria-label")),
    ).toEqual(["/work/network/runbook.mdx"])
    await user.type(filter, "-nothing")
    expect(within(dialog()).getByText("No sessions match network-nothing.")).toBeDefined()
  })

  it("opens a session in place of the shown one, and has the window show it", async () => {
    const user = userEvent.setup()
    const { main, opened, open } = await sessionsOf()
    await open()
    await user.click(row("quiet-otter"))
    await waitFor(() => expect(opened).toEqual([OLDER]))
    expect(asked(main, "GetSession")).toEqual([{ session: SHOWN }])
    expect(asked(main, "ResumeSession")).toEqual([{ session: OLDER, replacing: SHOWN }])
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("opens a session with no session shown, replacing none", async () => {
    const user = userEvent.setup()
    const { main, opened, open } = await sessionsOf({}, null)
    await open()
    await user.click(row("calm-cedar"))
    await waitFor(() => expect(opened).toEqual([OTHER]))
    expect(asked(main, "GetSession")).toEqual([])
    expect(asked(main, "ResumeSession")).toEqual([{ session: OTHER }])
  })

  it("asks before a switch stops a script running in the shown session, and switches only once told to", async () => {
    const user = userEvent.setup()
    const { main, opened, open } = await sessionsOf({ GetSession: () => viewWith(true) })
    await open()
    await user.click(row("calm-cedar"))
    const confirm = await screen.findByRole("alertdialog")
    expect(confirm.textContent).toContain("Stop the running script?")
    expect(confirm.textContent).toContain(
      "A script is still running. Switching to calm-cedar stops it.",
    )
    // Its two answers, and no Close beside them, as today's AlertDialog.
    expect(
      within(confirm)
        .getAllByRole("button")
        .map((each) => each.textContent),
    ).toEqual(["Keep running", "Stop and switch"])
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(confirm).getByRole("button", { name: "Keep running" }),
      ),
    )
    await user.click(within(confirm).getByRole("button", { name: "Keep running" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(asked(main, "ResumeSession")).toEqual([])
    expect(row("calm-cedar")).toHaveProperty("disabled", false)
    // The Sessions dialog stays, and its row has the focus back.
    await waitFor(() => expect(document.activeElement).toBe(row("calm-cedar")))
    // Escape and a click beside the ask keep the script running too, and only close the ask.
    for (const keeping of [
      () => user.keyboard("{Escape}"),
      () => user.click(screen.getByTestId("sessions-confirm-backdrop")),
    ]) {
      await user.click(row("calm-cedar"))
      await screen.findByRole("alertdialog")
      await keeping()
      expect(screen.queryByRole("alertdialog")).toBeNull()
      expect(dialog()).toBeDefined()
      await waitFor(() => expect(document.activeElement).toBe(row("calm-cedar")))
    }
    expect(asked(main, "ResumeSession")).toEqual([])

    await user.click(row("calm-cedar"))
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Stop and switch",
      }),
    )
    await waitFor(() => expect(opened).toEqual([OTHER]))
    expect(asked(main, "ResumeSession")).toEqual([{ session: OTHER, replacing: SHOWN }])
  })

  it("stays open over Stop and switch while the engine opens the session, then has the window show it", async () => {
    const user = userEvent.setup()
    let answer: (() => void) | undefined
    const { opened, open } = await sessionsOf({
      GetSession: () => viewWith(true),
      ResumeSession: (payload) =>
        new Promise((resolve) => {
          answer = () => resolve(openedAs((payload as { session: string }).session))
        }),
    })
    await open()
    await user.click(row("calm-cedar"))
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Stop and switch",
      }),
    )
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(within(dialog()).getByText("Opening…")).toBeDefined()
    await waitFor(() => expect(answer).toBeDefined())
    act(() => answer?.())
    await waitFor(() => expect(opened).toEqual([OTHER]))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("has the window show the session the engine switched to, though the list closed while it opened it", async () => {
    const user = userEvent.setup()
    let answer: (() => void) | undefined
    const { opened, open } = await sessionsOf({
      ResumeSession: (payload) =>
        new Promise((resolve) => {
          answer = () => resolve(openedAs((payload as { session: string }).session))
        }),
    })
    await open()
    await user.click(row("calm-cedar"))
    expect(within(dialog()).getByText("Opening…")).toBeDefined()
    await waitFor(() => expect(answer).toBeDefined())
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    act(() => answer?.())
    await waitFor(() => expect(opened).toEqual([OTHER]))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("shows nothing of an answer that switched nothing once the list it was asked from closed: why a session did not open, or the ask to stop a script", async () => {
    const user = userEvent.setup()
    let answerResume: (() => void) | undefined
    let answerRunning: (() => void) | undefined
    let checks = 0
    const { main, opened, open } = await sessionsOf({
      // No script running at the first switch; the second waits to say one is.
      GetSession: () =>
        ++checks === 1
          ? viewWith(false)
          : new Promise((resolve) => {
              answerRunning = () => resolve(viewWith(true))
            }),
      ResumeSession: () =>
        new Promise((resolve) => {
          answerResume = () => resolve(fails({ _tag: "UnknownSession", session: OLDER }))
        }),
    })
    // Why it did not open, said once the list closed and opened again: the new list shows none.
    await open()
    await user.click(row("quiet-otter"))
    await waitFor(() => expect(answerResume).toBeDefined())
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    await open()
    act(() => answerResume?.())
    await nothingFollows()
    expect(within(dialog()).queryByRole("alert")).toBeNull()
    // A script running, said once the list closed: the person left the switch, so nothing asks.
    await user.click(row("calm-cedar"))
    await waitFor(() => expect(answerRunning).toBeDefined())
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    act(() => answerRunning?.())
    await nothingFollows()
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(asked(main, "ResumeSession")).toEqual([{ session: OLDER, replacing: SHOWN }])
    expect(opened).toEqual([])
  })

  it("gives the focus back to the session the person picked, after the ask, however long the engine took to say a script is running", async () => {
    const user = userEvent.setup()
    // Past a frame, at which the page moves the focus off the row, disabled while it asks.
    const later = <A,>(answer: A) =>
      new Promise<A>((resolve) => {
        setTimeout(() => resolve(answer), 50)
      })
    const { main, open } = await sessionsOf({ GetSession: () => later(viewWith(true)) })
    await open()
    for (const keeping of [
      () => user.click(screen.getByRole("button", { name: "Keep running" })),
      () => user.keyboard("{Escape}"),
      () => user.click(screen.getByTestId("sessions-confirm-backdrop")),
    ]) {
      await user.click(row("calm-cedar"))
      await screen.findByRole("alertdialog")
      await keeping()
      await waitFor(() => expect(document.activeElement).toBe(row("calm-cedar")))
    }
    expect(asked(main, "ResumeSession")).toEqual([])
  })

  it("writes each character a reader doesn't see in a runbook's path and the words of why a session did not open as its code point", async () => {
    const user = userEvent.setup()
    const { open } = await sessionsOf({
      ListSavedSessions: () => ({
        ...LISTED,
        sessions: [
          ...LISTED.sessions,
          saved(OTHER2, "steady-owl", "/work/ev\u200Bil/runbook.mdx", { usedAt: hoursAgo(9) }),
        ],
      }),
      ResumeSession: () => ({
        _tag: "Invalid",
        errors: [
          {
            _tag: "ConfigError",
            code: "syntax",
            message: "Unexpected `\u202E`.",
            location: {
              file: "/work/ev\u200Bil/runbook.mdx",
              span: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
            },
          },
        ],
        warnings: [],
      }),
    })
    await open()
    expect(
      within(dialog()).getByRole("region", { name: "/work/ev[U+200B]il/runbook.mdx" }),
    ).toBeDefined()
    await user.click(row("steady-owl"))
    expect((await within(dialog()).findByRole("alert")).textContent).toContain(
      "Unexpected `[U+202E]`.",
    )
    expect(dialog().innerHTML).not.toMatch(/[\u202E\u200B]/u)
  })

  it("says in the dialog why a session did not open, and keeps the shown one", async () => {
    const user = userEvent.setup()
    const answers: Record<string, unknown> = {
      [OTHER]: {
        _tag: "Invalid",
        errors: [
          {
            _tag: "ConfigError",
            code: "syntax",
            message: "Unexpected end of file.",
            location: {
              file: "/work/network/runbook.mdx",
              span: { start: { line: 3, column: 1 }, end: { line: 3, column: 1 } },
            },
          },
        ],
        warnings: [],
      },
      [OLDER]: fails({ _tag: "UnknownSession", session: OLDER }),
      // The shown session closed meanwhile.
      [OTHER2]: fails({ _tag: "UnknownSession", session: SHOWN }),
      // An agent opened it since the dialog listed it.
      [TAKEN]: { _tag: "SessionOpen" },
    }
    const { opened, open } = await sessionsOf({
      ListSavedSessions: () => ({
        ...LISTED,
        sessions: [
          ...LISTED.sessions,
          saved(OTHER2, "steady-heron", DEPLOY, { usedAt: hoursAgo(9) }),
          saved(TAKEN, "bold-falcon", DEPLOY, { usedAt: hoursAgo(10) }),
        ],
      }),
      ResumeSession: (payload) => answers[(payload as { session: string }).session],
    })
    await open()
    await user.click(row("calm-cedar"))
    expect((await within(dialog()).findByRole("alert")).textContent).toBe(
      "The runbook has errors, so calm-cedar can't be opened: Unexpected end of file.",
    )
    // Each answer replaces the one before it.
    const says = (sentence: string) =>
      waitFor(() => expect(within(dialog()).getByRole("alert").textContent).toBe(sentence))
    await user.click(row("quiet-otter"))
    await says("quiet-otter is no longer saved, so it can't be opened.")
    await user.click(row("steady-heron"))
    await says("This runbook's session closed, so the window shows the session it had.")
    await user.click(row("bold-falcon"))
    await says("An agent has bold-falcon open, so it can't be opened here.")
    expect(opened).toEqual([])
  })

  it("says which session is being opened or closed elsewhere when a switch finds one busy, and keeps the shown one", async () => {
    const user = userEvent.setup()
    const answers: Record<string, unknown> = {
      // Another window is opening it.
      [OLDER]: fails({ _tag: "SessionBusy", session: OLDER }),
      // Another window is resetting the shown session.
      [OTHER]: fails({ _tag: "SessionBusy", session: SHOWN }),
    }
    const { opened, open } = await sessionsOf({
      ResumeSession: (payload) => answers[(payload as { session: string }).session],
    })
    await open()
    const says = (sentence: string) =>
      waitFor(() => expect(within(dialog()).getByRole("alert").textContent).toBe(sentence))
    await user.click(row("quiet-otter"))
    await says("quiet-otter is being opened or closed elsewhere. Try again.")
    await user.click(row("calm-cedar"))
    await says("brave-badger is being opened or closed elsewhere. Try again.")
    expect(opened).toEqual([])
  })

  it("deletes a session once the delete is confirmed, and leaves it listed when the trash refuses it", async () => {
    const user = userEvent.setup()
    const results: Record<string, unknown> = {
      [OTHER]: { _tag: "NotTrashed", message: "The session was kept: the trash is full." },
      // Already gone from the engine: gone from the list too.
      [GONE]: fails({ _tag: "UnknownSession", session: GONE }),
    }
    const { main, open } = await sessionsOf({
      DeleteSavedSession: (payload) =>
        results[(payload as { session: string }).session] ?? { _tag: "Deleted" },
    })
    await open()
    // An open session can't be deleted.
    for (const name of ["brave-badger", "lucky-comet"])
      expect(within(dialog()).getByRole("button", { name: `Delete ${name}` })).toHaveProperty(
        "disabled",
        true,
      )
    await user.click(within(dialog()).getByRole("button", { name: "Delete quiet-otter" }))
    expect(within(dialog()).getByText("Delete it? Its files go to the trash.")).toBeDefined()
    await user.click(within(dialog()).getByRole("button", { name: "Cancel" }))
    expect(asked(main, "DeleteSavedSession")).toEqual([])

    await user.click(within(dialog()).getByRole("button", { name: "Delete quiet-otter" }))
    await user.click(within(dialog()).getByRole("button", { name: "Delete" }))
    await waitFor(() => expect(within(dialog()).queryByText("quiet-otter")).toBeNull())

    await user.click(within(dialog()).getByRole("button", { name: "Delete calm-cedar" }))
    await user.click(within(dialog()).getByRole("button", { name: "Delete" }))
    expect((await within(dialog()).findByRole("alert")).textContent).toBe(
      "The session was kept: the trash is full.",
    )
    expect(row("calm-cedar")).toBeDefined()

    await user.click(within(dialog()).getByRole("button", { name: "Delete swift-heron" }))
    await user.click(within(dialog()).getByRole("button", { name: "Delete" }))
    await waitFor(() => expect(within(dialog()).queryByText("swift-heron")).toBeNull())
    expect(within(dialog()).queryByRole("alert")).toBeNull()
    expect(asked(main, "DeleteSavedSession")).toEqual([
      { session: OLDER },
      { session: OTHER },
      { session: GONE },
    ])
  })

  it("says why it lists nothing when the engine refuses, and that there are none when there are none", async () => {
    const first = await sessionsOf({
      ListSavedSessions: () =>
        fails({
          _tag: "Forbidden",
          command: "ListSavedSessions",
          origin: "agent",
          reason: "personOnly",
        }),
    })
    act(() => first.requests.switchSession())
    expect((await within(dialog()).findByRole("alert")).textContent).toBe(
      "The engine doesn't take ListSavedSessions from this window, so the sessions can't be listed.",
    )
    cleanup()
    const none = await sessionsOf({ ListSavedSessions: () => ({ sessions: [], more: false }) })
    act(() => none.requests.switchSession())
    expect(await within(dialog()).findByText("No saved sessions yet.")).toBeDefined()
  })

  it("writes each character a reader doesn't see in why the saved sessions could not be read as its code point", async () => {
    const first = await sessionsOf({
      ListSavedSessions: () =>
        fails({ _tag: "SessionsUnreadable", message: "The store \u202Eis broken\u200B" }),
    })
    act(() => first.requests.switchSession())
    expect((await within(dialog()).findByRole("alert")).textContent).toBe(
      "The saved sessions could not be read, so the sessions can't be listed: The store [U+202E]is broken[U+200B]",
    )
  })

  it("says the saved sessions could not be read, and why, when the engine can't list them, open one or find one to delete, and keeps its row", async () => {
    const user = userEvent.setup()
    const unreadable = (action: string) =>
      fails({
        _tag: "SessionsUnreadable",
        message: `The session store could not ${action}: disk I/O error`,
      })
    const first = await sessionsOf({ ListSavedSessions: () => unreadable("list the sessions") })
    act(() => first.requests.switchSession())
    expect((await within(dialog()).findByRole("alert")).textContent).toBe(
      "The saved sessions could not be read, so the sessions can't be listed: The session store could not list the sessions: disk I/O error",
    )
    cleanup()
    const { open, opened } = await sessionsOf({
      ResumeSession: () => unreadable("read a session"),
      DeleteSavedSession: () => unreadable("find a session"),
    })
    await open()
    await user.click(row("calm-cedar"))
    expect((await within(dialog()).findByRole("alert")).textContent).toBe(
      "The saved sessions could not be read, so calm-cedar can't be opened: The session store could not read a session: disk I/O error",
    )
    expect(opened).toEqual([])
    await user.click(within(dialog()).getByRole("button", { name: "Delete calm-cedar" }))
    await user.click(within(dialog()).getByRole("button", { name: "Delete" }))
    await waitFor(() =>
      expect(within(dialog()).getByRole("alert").textContent).toBe(
        "The saved sessions could not be read, so calm-cedar was not deleted: The session store could not find a session: disk I/O error",
      ),
    )
    expect(row("calm-cedar")).toBeDefined()
  })

  it("says when the engine has more saved than it listed", async () => {
    const { open } = await sessionsOf({ ListSavedSessions: () => ({ ...LISTED, more: true }) })
    await open()
    expect(
      within(dialog()).getByText("These are the 5 sessions you used most recently."),
    ).toBeDefined()
  })

  it("closes on Escape, on Close and beside it, and lists afresh when it opens again", async () => {
    const user = userEvent.setup()
    const { main, open } = await sessionsOf()
    const styles = document.querySelectorAll("style").length
    await open()
    // Modal to the person and to assistive technology, with no <style>, which the CSP refuses.
    expect(dialog().getAttribute("aria-modal")).toBe("true")
    expect(document.querySelectorAll("style").length).toBe(styles)
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    await open()
    await user.click(within(dialog()).getByRole("button", { name: "Close" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    await open()
    await user.click(screen.getByTestId("sessions-backdrop"))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByTestId("sessions-backdrop")).toBeNull()
    expect(asked(main, "ListSavedSessions")).toHaveLength(3)
  })

  it("takes the focus as it opens, and gives it back to what had it, closed each way", async () => {
    const user = userEvent.setup()
    const { open } = await sessionsOf()
    const opener = document.body.appendChild(document.createElement("button"))
    try {
      for (const closing of [
        () => user.keyboard("{Escape}"),
        () => user.click(within(dialog()).getByRole("button", { name: "Close" })),
        () => user.click(screen.getByTestId("sessions-backdrop")),
      ]) {
        act(() => opener.focus())
        await open()
        expect(document.activeElement).toBe(
          screen.getByRole("searchbox", { name: "Filter sessions" }),
        )
        await closing()
        await waitFor(() => expect(document.activeElement).toBe(opener))
      }
    } finally {
      opener.remove()
    }
  })

  it("closes when focus leaves it for the page behind its backdrop, and gives the focus back to what had it, as the window's other dialogs do", async () => {
    const { open } = await sessionsOf()
    const opener = document.body.appendChild(document.createElement("button"))
    const elsewhere = document.body.appendChild(document.createElement("input"))
    try {
      act(() => opener.focus())
      await open()
      // As Shift+Tab from the dialog itself sends it: a click there lands on the backdrop.
      act(() => elsewhere.focus())
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
      await nothingFollows()
      expect(document.activeElement).toBe(opener)
    } finally {
      opener.remove()
      elsewhere.remove()
    }
  })

  it("hears its own window's Switch Session… and Reset Session, not another window's", async () => {
    const { main } = await sessionsOf()
    const other = makeSessionRequests()
    act(() => {
      other.switchSession()
      other.resetSession()
    })
    await nothingFollows()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(main.asked).toEqual([])
  })
})

/**
 * Closes the window, and the engine under it, with a call it made still
 * unanswered, as a window does when it closes mid-call. A promise that
 * rejects with nothing to catch it fails the test it rejects in.
 */
const closeMidCall = async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  await nothingFollows()
}

describe("a window that closes while the engine has not answered", () => {
  it("leaves nothing unhandled from the list it asked for", async () => {
    const { main, requests } = await sessionsOf({ ListSavedSessions: () => undefined })
    act(() => requests.switchSession())
    await waitFor(() => expect(asked(main, "ListSavedSessions")).toHaveLength(1))
    await closeMidCall()
  })

  it("leaves nothing unhandled from a switch", async () => {
    const user = userEvent.setup()
    const { main, open } = await sessionsOf({ ResumeSession: () => undefined })
    await open()
    await user.click(row("quiet-otter"))
    await waitFor(() => expect(asked(main, "ResumeSession")).toHaveLength(1))
    await closeMidCall()
  })

  it("leaves nothing unhandled from a delete", async () => {
    const user = userEvent.setup()
    const { main, open } = await sessionsOf({ DeleteSavedSession: () => undefined })
    await open()
    await user.click(within(dialog()).getByRole("button", { name: "Delete quiet-otter" }))
    await user.click(within(dialog()).getByRole("button", { name: "Delete" }))
    await waitFor(() => expect(asked(main, "DeleteSavedSession")).toHaveLength(1))
    await closeMidCall()
  })

  it("leaves nothing unhandled from a reset", async () => {
    const { main, requests } = await sessionsOf({ ResetSession: () => undefined })
    act(() => requests.resetSession())
    await waitFor(() => expect(asked(main, "ResetSession")).toHaveLength(1))
    await closeMidCall()
  })
})

describe("Reset Session", () => {
  it("starts the shown session's runbook over in a new session, and has the window show it", async () => {
    const { main, opened, requests } = await sessionsOf()
    act(() => requests.resetSession())
    await waitFor(() => expect(opened).toEqual([FRESH]))
    expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }])
  })

  it("asks first while a script is running in it", async () => {
    const user = userEvent.setup()
    const { main, opened, requests } = await sessionsOf({ GetSession: () => viewWith(true) })
    act(() => requests.resetSession())
    const confirm = await screen.findByRole("alertdialog")
    expect(confirm.textContent).toContain(
      "A script is still running. Starting the runbook over stops it.",
    )
    await user.click(within(confirm).getByRole("button", { name: "Stop and start over" }))
    await waitFor(() => expect(opened).toEqual([FRESH]))
    expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }])
  })

  it("says why the session was not reset, above the runbook, until dismissed", async () => {
    const user = userEvent.setup()
    const { opened, requests } = await sessionsOf({
      ResetSession: () =>
        fails({ _tag: "RunbookUnreadable", path: DEPLOY, message: "It was deleted." }),
    })
    act(() => requests.resetSession())
    expect((await screen.findByRole("alert")).textContent).toBe(
      `The runbook ${DEPLOY} could not be read, so the session was not reset: It was deleted.`,
    )
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByRole("alert")).toBeNull()
    expect(opened).toEqual([])
  })

  it("writes each character a reader doesn't see in the runbook's path and why it could not be read as its code point", async () => {
    const { requests } = await sessionsOf({
      ResetSession: () =>
        fails({
          _tag: "RunbookUnreadable",
          path: "/work/ev\u200Bil/runbook.mdx",
          message: "It was \u202Edeleted.",
        }),
    })
    act(() => requests.resetSession())
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The runbook /work/ev[U+200B]il/runbook.mdx could not be read, so the session was not reset: It was [U+202E]deleted.",
    )
  })

  it("says the session is being opened or closed elsewhere when a reset finds it busy", async () => {
    const { opened, requests } = await sessionsOf({
      ResetSession: () => fails({ _tag: "SessionBusy", session: SHOWN }),
    })
    act(() => requests.resetSession())
    expect((await screen.findByRole("alert")).textContent).toBe(
      "brave-badger is being opened or closed elsewhere. Try again.",
    )
    expect(opened).toEqual([])
  })

  it("sends one reset at a time: Reset Session again before the window shows the new session does nothing, and says nothing", async () => {
    let open: string = SHOWN
    const fresh = [FRESH, OTHER2]
    let answer: (() => void) | undefined
    const { main, opened, requests, show } = await sessionsOf({
      // As the engine does, it refuses a reset of a session that is not open, or that
      // another reset is replacing.
      ResetSession: (payload) => {
        const { session } = payload as { session: string }
        if (session !== open) return fails({ _tag: "UnknownSession", session })
        if (answer !== undefined) return fails({ _tag: "SessionBusy", session })
        return new Promise((resolve) => {
          answer = () => {
            answer = undefined
            open = fresh.shift()!
            resolve(openedAs(open))
          }
        })
      },
    })
    // A double click on Start new session.
    act(() => requests.resetSession())
    act(() => requests.resetSession())
    await waitFor(() => expect(answer).toBeDefined())
    // Again while the engine starts the new session.
    act(() => requests.resetSession())
    await nothingFollows()
    act(() => answer?.())
    await waitFor(() => expect(opened).toEqual([FRESH]))
    // Again before the window has asked what is shown now.
    act(() => requests.resetSession())
    await nothingFollows()
    expect(screen.queryByRole("alert")?.textContent).toBeUndefined()
    expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }])
    // Once the window shows the new session, Reset Session starts that one over.
    show({ ...current, session: FRESH })
    act(() => requests.resetSession())
    await waitFor(() => expect(answer).toBeDefined())
    act(() => answer?.())
    await waitFor(() => expect(opened).toEqual([FRESH, OTHER2]))
    expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }, { session: FRESH }])
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("does nothing while a switch replaces the shown session", async () => {
    const user = userEvent.setup()
    let answer: (() => void) | undefined
    const { main, opened, open, requests } = await sessionsOf({
      ResumeSession: (payload) =>
        new Promise((resolve) => {
          answer = () => resolve(openedAs((payload as { session: string }).session))
        }),
      // As the engine does, it refuses a reset of the session a switch is replacing.
      ResetSession: () => fails({ _tag: "SessionBusy", session: SHOWN }),
    })
    await open()
    await user.click(row("calm-cedar"))
    await waitFor(() => expect(answer).toBeDefined())
    act(() => requests.resetSession())
    await nothingFollows()
    act(() => answer?.())
    await waitFor(() => expect(opened).toEqual([OTHER]))
    // Again before the window shows the session the switch opened.
    act(() => requests.resetSession())
    await nothingFollows()
    expect(screen.queryByRole("alert")?.textContent).toBeUndefined()
    expect(asked(main, "ResetSession")).toEqual([])
  })

  it("opens no session from the list while a reset replaces the shown one", async () => {
    const user = userEvent.setup()
    let answer: (() => void) | undefined
    const { main, opened, open, requests } = await sessionsOf({
      ResetSession: () =>
        new Promise((resolve) => {
          answer = () => resolve(openedAs(FRESH))
        }),
      // As the engine does, it refuses a switch from the session a reset is replacing.
      ResumeSession: () => fails({ _tag: "SessionBusy", session: SHOWN }),
    })
    await open()
    act(() => requests.resetSession())
    await waitFor(() => expect(answer).toBeDefined())
    await user.click(row("calm-cedar"))
    await nothingFollows()
    act(() => answer?.())
    await waitFor(() => expect(opened).toEqual([FRESH]))
    await nothingFollows()
    expect(within(dialog()).queryByRole("alert")?.textContent).toBeUndefined()
    expect(asked(main, "ResumeSession")).toEqual([])
  })

  it("starts over when asked again after the engine refused a reset", async () => {
    let refuse = true
    const { main, opened, requests } = await sessionsOf({
      ResetSession: () =>
        refuse
          ? fails({ _tag: "RunbookUnreadable", path: DEPLOY, message: "It was deleted." })
          : openedAs(FRESH),
    })
    act(() => requests.resetSession())
    await screen.findByRole("alert")
    refuse = false
    act(() => requests.resetSession())
    await waitFor(() => expect(opened).toEqual([FRESH]))
    expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }, { session: SHOWN }])
  })

  it("starts over a session a reset replaced, once the window shows it again", async () => {
    const { main, opened, requests, show } = await sessionsOf()
    act(() => requests.resetSession())
    await waitFor(() => expect(opened).toEqual([FRESH]))
    // The window shows the new session, then the old one again, as opening the runbook
    // resumes it once the new one is closed and deleted.
    show({ ...current, session: FRESH })
    show(current)
    act(() => requests.resetSession())
    await waitFor(() =>
      expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }, { session: SHOWN }]),
    )
  })

  it("asks nothing with no session shown", async () => {
    const { main, requests } = await sessionsOf({}, null)
    act(() => requests.resetSession())
    await nothingFollows()
    expect(main.asked).toEqual([])
    // Nor does it say anything: there was nothing to reset.
    expect(screen.queryByRole("alert")).toBeNull()
  })
})
