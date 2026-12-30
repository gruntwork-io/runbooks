import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { DateTime, Effect, Exit, Schema, Scope } from "effect"
import {
  type EngineClient,
  type SavedSessionSummary,
  SessionId,
  SessionName,
  SessionSummary,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import type { SessionRequests } from "./requests.ts"
import { fails, fakeMain, type FakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"
import { secondClickArrives } from "../test-utils/secondClick.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
import { withCanRun } from "../test-utils/canRun.ts"

const uninstall = installDom()
afterAll(uninstall)
const { Sessions } = await import("./sessionsDialog.tsx")
const { findTextRanges } = await import("../find/matches.ts")
const { makeSessionRequests } = await import("./requests.ts")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { flushSync } = await import("react-dom")
quickTimers()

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
  runbookFound: true,
  ...fields,
})

const LISTED = {
  sessions: [
    saved(SHOWN, "brave-badger", DEPLOY, { openedBy: "person", usedAt: hoursAgo(0) }),
    saved(OTHER, "calm-cedar", "/work/network/runbook.mdx", { usedAt: hoursAgo(2) }),
    saved(OLDER, "quiet-otter", DEPLOY, { usedAt: hoursAgo(3), finishedAt: hoursAgo(4) }),
    saved(GONE, "swift-heron", "/work/moved/runbook.mdx", {
      runbookFound: false,
      usedAt: hoursAgo(5),
    }),
    saved(AGENTS, "lucky-comet", "/work/network/runbook.mdx", {
      openedBy: "agent",
      usedAt: hoursAgo(6),
    }),
  ],
  more: false,
}

const viewWith = (running: boolean) => ({
  session: SHOWN,
  name: "brave-badger",
  path: DEPLOY,
  trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
  blocks: [
    withCanRun({
      block: "deploy",
      tag: "Example",
      class: "task",
      status: { _tag: running ? "Running" : "Idle" },
      actions: [],
      outputs: {},
    }),
  ],
  shown: [],
  warnings: [],
})

const viewOf = (...classes: ReadonlyArray<"task" | "credential">) => ({
  ...viewWith(true),
  blocks: classes.map((cls, n) =>
    withCanRun({
      block: `b${n}`,
      tag: "Example",
      class: cls,
      status: { _tag: "Running" },
      actions: [],
      outputs: {},
    }),
  ),
})

const openedAs = (session: string) => ({ _tag: "Opened", session: { ...viewWith(false), session } })

const deleteAsk = (name: string, bin = "Trash") =>
  `Delete ${name}? Its files and cloned repositories go to the ${bin}. Its progress and sign-ins are deleted for good.`

type Answers = Readonly<Record<string, (payload: unknown) => unknown>>

const DEFAULTS: Answers = {
  ListSavedSessions: () => LISTED,
  GetSession: () => viewWith(false),
  ResumeSession: (payload) => openedAs((payload as { session: string }).session),
  ResetSession: () => openedAs(FRESH),
  DeleteSavedSession: () => ({ _tag: "Deleted" }),
}

// Chromium commits React's state after each click listener; jsdom commits after all, hiding what Radix reads.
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
  const open = async () => {
    act(() => requests.switchSession())
    await within(dialog()).findByText("brave-badger")
  }
  const show = (session: SessionSummary) => rerender(showing(session))
  return { main, opened, requests, open, show }
}

const asked = (main: FakeMain, tag: string) =>
  main.asked.filter((sent) => sent.tag === tag).map(({ payload }) => payload)

const nothingFollows = () =>
  act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  })

const dialog = () => screen.getByRole("dialog", { name: "Sessions" })
const headingsOf = (group: HTMLElement) =>
  Array.from(group.querySelectorAll("h3, p"), (heading) => heading.textContent)
const row = (name: string) => within(dialog()).getByRole("button", { name: new RegExp(`^${name}`) })

describe("the Sessions dialog", () => {
  it("lists every saved session by runbook, the shown one's first, with when each was used and which finished", async () => {
    const { main, open } = await sessionsOf()
    expect(screen.queryByRole("dialog")).toBeNull()
    await open()
    await act(() => Bun.sleep(100))
    expect(asked(main, "ListSavedSessions")).toHaveLength(1)
    const groups = within(dialog()).getAllByRole("group")
    expect(groups.map(headingsOf)).toEqual([
      ["deploy", DEPLOY],
      ["network", "/work/network/runbook.mdx"],
      ["moved", "/work/moved/runbook.mdx"],
    ])
    expect(
      within(groups[0]!)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["brave-badgerOn screenUsed just now", "quiet-otterFinishedUsed 3 hours ago"])
    expect(row("lucky-comet").textContent).toBe("lucky-cometOpen in an AI agentUsed 6 hours ago")
    expect(row("calm-cedar").textContent).toBe("calm-cedarUsed 2 hours ago")
    expect(row("swift-heron").textContent).toContain(
      "Can't open: /work/moved/runbook.mdx isn't there any more.",
    )
    expect(findTextRanges(document.body, "calm-cedar")).toEqual([])
    for (const name of ["brave-badger", "lucky-comet", "swift-heron"])
      expect(row(name)).toHaveProperty("disabled", true)
    for (const name of ["calm-cedar", "quiet-otter"])
      expect(row(name)).toHaveProperty("disabled", false)
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Filter sessions" }))
  })

  it("is as wide as the kit dialog's 32rem from a small window up", async () => {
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
    expect(within(dialog()).getAllByRole("group").map(headingsOf)).toEqual([
      ["network", "/work/network/runbook.mdx"],
    ])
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
    expect(secondClickArrives()).toBe(false)
    expect(confirm.textContent).toContain("Stop the running script?")
    expect(confirm.textContent).toContain("A script is still running. Switching sessions stops it.")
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
    await waitFor(() => expect(document.activeElement).toBe(row("calm-cedar")))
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

  it("asks about several running scripts in the plural", async () => {
    const user = userEvent.setup()
    const { open } = await sessionsOf({ GetSession: () => viewOf("task", "task") })
    await open()
    await user.click(row("calm-cedar"))
    const confirm = await screen.findByRole("alertdialog")
    expect(confirm.textContent).toContain("Stop the running scripts?")
    expect(confirm.textContent).toContain(
      "2 scripts are still running. Switching sessions stops them.",
    )
  })

  it("switches without asking while only a sign-in is at work", async () => {
    const user = userEvent.setup()
    const { opened, open } = await sessionsOf({ GetSession: () => viewOf("credential") })
    await open()
    await user.click(row("calm-cedar"))
    await waitFor(() => expect(opened).toEqual([OTHER]))
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("switches without asking when the shown session has already closed, as no script is left to stop", async () => {
    const user = userEvent.setup()
    const { main, opened, open } = await sessionsOf({
      GetSession: () => fails({ _tag: "UnknownSession", session: SHOWN }),
    })
    await open()
    await user.click(row("calm-cedar"))
    await waitFor(() => expect(opened).toEqual([OTHER]))
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(asked(main, "ResumeSession")).toEqual([{ session: OTHER, replacing: SHOWN }])
  })

  it("asks, saying Runbooks couldn't check, when it can't tell whether a script runs in the shown session, and switches only once told to", async () => {
    const user = userEvent.setup()
    const { main, opened, open } = await sessionsOf({
      GetSession: () =>
        fails({ _tag: "Forbidden", command: "GetSession", origin: "person", reason: "personOnly" }),
    })
    await open()
    await user.click(row("calm-cedar"))
    const confirm = await screen.findByRole("alertdialog")
    expect(confirm.textContent).toContain("Stop a script that may be running?")
    expect(confirm.textContent).toContain(
      "Runbooks couldn't check whether a script is running. Switching sessions stops one that is.",
    )
    expect(
      within(confirm)
        .getAllByRole("button")
        .map((each) => each.textContent),
    ).toEqual(["Keep running", "Stop and switch"])
    await user.click(within(confirm).getByRole("button", { name: "Keep running" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(asked(main, "ResumeSession")).toEqual([])
    expect(opened).toEqual([])
    expect(row("calm-cedar")).toHaveProperty("disabled", false)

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
    await open()
    await user.click(row("quiet-otter"))
    await waitFor(() => expect(answerResume).toBeDefined())
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    await open()
    act(() => answerResume?.())
    await nothingFollows()
    expect(within(dialog()).queryByRole("alert")).toBeNull()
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
      within(dialog()).getByRole("group", { name: "ev[U+200B]il /work/ev[U+200B]il/runbook.mdx" }),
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
      [OTHER2]: fails({ _tag: "UnknownSession", session: SHOWN }),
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
    const says = (sentence: string) =>
      waitFor(() => expect(within(dialog()).getByRole("alert").textContent).toBe(sentence))
    await user.click(row("quiet-otter"))
    await says("quiet-otter is no longer saved, so it can't be opened.")
    await user.click(row("steady-heron"))
    await says("The session on screen is already closed, so nothing was switched.")
    await user.click(row("bold-falcon"))
    await says("An agent has bold-falcon open, so it can't be opened here.")
    expect(opened).toEqual([])
  })

  it("says which session is still opening or closing when a switch finds one busy, and keeps the shown one", async () => {
    const user = userEvent.setup()
    const answers: Record<string, unknown> = {
      [OLDER]: fails({ _tag: "SessionBusy", session: OLDER }),
      [OTHER]: fails({ _tag: "SessionBusy", session: SHOWN }),
    }
    const { opened, open } = await sessionsOf({
      ResumeSession: (payload) => answers[(payload as { session: string }).session],
    })
    await open()
    const says = (sentence: string) =>
      waitFor(() => expect(within(dialog()).getByRole("alert").textContent).toBe(sentence))
    await user.click(row("quiet-otter"))
    await says("quiet-otter is still opening or closing. Try again in a moment.")
    await user.click(row("calm-cedar"))
    await says("brave-badger is still opening or closing. Try again in a moment.")
    expect(opened).toEqual([])
  })

  it("presses nothing with the second click of a double click on a bin, or on the one that confirms it", async () => {
    const { main, open } = await sessionsOf({})
    await open()
    await userEvent.click(within(dialog()).getByRole("button", { name: "Delete quiet-otter" }))
    expect(secondClickArrives()).toBe(false)
    expect(asked(main, "DeleteSavedSession")).toEqual([])
    await userEvent.click(within(dialog()).getByRole("button", { name: "Delete" }))
    expect(secondClickArrives()).toBe(false)
  })

  it("deletes a session once the delete is confirmed, and leaves it listed when the trash refuses it", async () => {
    const user = userEvent.setup()
    const results: Record<string, unknown> = {
      [OTHER]: { _tag: "NotTrashed", message: "The session was kept: the trash is full." },
      [GONE]: fails({ _tag: "UnknownSession", session: GONE }),
    }
    const { main, open } = await sessionsOf({
      DeleteSavedSession: (payload) =>
        results[(payload as { session: string }).session] ?? { _tag: "Deleted" },
    })
    await open()
    for (const name of ["brave-badger", "lucky-comet"])
      expect(within(dialog()).getByRole("button", { name: `Delete ${name}` })).toHaveProperty(
        "disabled",
        true,
      )
    await user.click(within(dialog()).getByRole("button", { name: "Delete quiet-otter" }))
    expect(within(dialog()).getByText(deleteAsk("quiet-otter"))).toBeDefined()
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
    await act(() => Bun.sleep(100))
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
      "Runbooks can't do that from this window, so the sessions can't be listed. This is a fault in Runbooks: please report it. Details: ListSavedSessions",
    )
    cleanup()
    const none = await sessionsOf({ ListSavedSessions: () => ({ sessions: [], more: false }) })
    act(() => none.requests.switchSession())
    expect(await within(dialog()).findByText("No saved sessions yet.")).toBeDefined()
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Filter sessions" }))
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
    expect(dialog().getAttribute("aria-modal")).toBe("true")
    expect(document.querySelectorAll("style").length).toBe(styles)
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    await open()
    fireEvent.pointerDown(within(dialog()).getByRole("button", { name: "Close" }))
    expect(dialog()).toBeDefined()
    await user.click(within(dialog()).getByRole("button", { name: "Close" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    await open()
    await user.click(screen.getByTestId("sessions-backdrop"))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByTestId("sessions-backdrop")).toBeNull()
    await act(() => Bun.sleep(100))
    expect(asked(main, "ListSavedSessions")).toHaveLength(3)
    expect([...asked(main, "ResetSession"), ...asked(main, "ResumeSession")]).toEqual([])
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
      act(() => elsewhere.focus())
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
      await nothingFollows()
      expect(document.activeElement).toBe(opener)
    } finally {
      opener.remove()
      elsewhere.remove()
    }
  })

  it("hears its own window's Switch Session… and Start New Session, not another window's", async () => {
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

describe("a row in the Sessions dialog", () => {
  const ON_SCREEN = "Switch to another session to delete this one"
  const BEHIND = "Switch to this session, then to another, to delete it"
  const AGENT = "An AI agent has this session open, so it can't be deleted"
  const GONE_LINE = `Can't open: ${DEPLOY} isn't there any more.`

  const only = async (
    session: string,
    fields: Record<string, unknown>,
    shown: SessionSummary | null = current,
  ) => {
    const listed = { sessions: [saved(session, "brave-badger", DEPLOY, fields)], more: false }
    const dialogOf = await sessionsOf({ ListSavedSessions: () => listed }, shown)
    await dialogOf.open()
    const bin = within(dialog()).getByRole("button", { name: "Delete brave-badger" })
    return { ...dialogOf, bin }
  }

  it.each([
    ["on screen", SHOWN, { openedBy: "person" }, "On screen", false, false, ON_SCREEN],
    ["closed while on screen", SHOWN, {}, "", true, true, "Delete session"],
    ["open behind", OTHER, { openedBy: "person" }, "", true, false, BEHIND],
    [
      "open behind with its runbook file gone",
      OTHER,
      { openedBy: "person", runbookFound: false },
      "",
      true,
      false,
      BEHIND,
    ],
    ["open in an agent", AGENTS, { openedBy: "agent" }, "Open in an AI agent", false, false, AGENT],
    [
      "open in an agent with its runbook file gone",
      AGENTS,
      { openedBy: "agent", runbookFound: false },
      "Open in an AI agent",
      false,
      false,
      AGENT,
    ],
    ["not open", OTHER, {}, "", true, true, "Delete session"],
    [
      "not open with its runbook file gone",
      GONE,
      { runbookFound: false },
      "",
      false,
      true,
      "Delete session",
    ],
  ])(
    "for a session %s has its tag, whether it can be chosen and what its bin says",
    async (_, session, fields, tag, chosen, deletable, says) => {
      const { bin } = await only(session, fields)
      const gone = "runbookFound" in fields && !("openedBy" in fields)
      expect(row("brave-badger").textContent).toBe(
        `brave-badger${tag}Used 1 hour ago${gone ? GONE_LINE : ""}`,
      )
      expect(row("brave-badger")).toHaveProperty("disabled", !chosen)
      expect(bin).toHaveProperty("disabled", !deletable)
      expect(bin.getAttribute("title")).toBe(says)
    },
  )

  it.each([
    ["on screen", SHOWN, { openedBy: "person" }, "On screen"],
    ["open in an agent", AGENTS, { openedBy: "agent" }, "Open in an AI agent"],
    ["open behind", OTHER, { openedBy: "person" }, ""],
  ])("keeps Finished beside the tag of a session %s", async (_, session, fields, tag) => {
    await only(session, { ...fields, finishedAt: hoursAgo(4) })
    expect(row("brave-badger").textContent).toBe(`brave-badger${tag}FinishedUsed 1 hour ago`)
  })

  it("is not on screen while the start screen shows", async () => {
    await only(SHOWN, { openedBy: "person" }, null)
    expect(row("brave-badger").textContent).toBe("brave-badgerUsed 1 hour ago")
    expect(row("brave-badger")).toHaveProperty("disabled", false)
  })

  it("can't be chosen or deleted while another is being opened", async () => {
    const user = userEvent.setup()
    const { open } = await sessionsOf({
      ListSavedSessions: () => ({
        ...LISTED,
        sessions: [...LISTED.sessions, saved(OTHER2, "steady-owl", DEPLOY, { openedBy: "person" })],
      }),
      ResumeSession: () => new Promise(() => {}),
    })
    await open()
    await user.click(row("steady-owl"))
    for (const name of ["steady-owl", "calm-cedar", "quiet-otter"])
      expect(row(name)).toHaveProperty("disabled", true)
    expect(within(dialog()).getByRole("button", { name: "Delete calm-cedar" })).toHaveProperty(
      "disabled",
      true,
    )
  })
})

describe("what the Sessions dialog says of each runbook and session", () => {
  const TITLE = "Launch a new service"
  const progressing = (done: number, cantRun: number, next?: string) => ({
    done,
    total: 15,
    cantRun,
    ...(next === undefined ? {} : { next }),
  })
  const listing = (
    sessions: ReadonlyArray<ReturnType<typeof saved>>,
    answers: Answers = {},
  ): Answers => ({ ListSavedSessions: () => ({ sessions, more: false }), ...answers })
  const named = () =>
    sessionsOf(
      listing([
        saved(SHOWN, "brave-badger", DEPLOY, {
          title: TITLE,
          progress: progressing(4, 0, "Staging manifests"),
        }),
        saved(OTHER, "calm-cedar", DEPLOY, { title: TITLE, progress: progressing(9, 1, "Verify") }),
        saved(OLDER, "quiet-otter", DEPLOY, { title: TITLE, progress: progressing(15, 0) }),
      ]),
    )

  it("asks for the details, and groups under the runbook's title and path", async () => {
    const { main, open } = await named()
    await open()
    expect(asked(main, "ListSavedSessions")).toEqual([{ details: true }])
    expect(within(dialog()).getAllByRole("group").map(headingsOf)).toEqual([[TITLE, DEPLOY]])
    expect(within(dialog()).getByRole("group", { name: `${TITLE} ${DEPLOY}` })).toBeDefined()
  })

  it.each([
    ["brave-badger", "4 of 15 steps done · next: Staging manifests"],
    ["calm-cedar", "9 of 15 steps done · 1 can't run"],
    ["quiet-otter", "15 of 15 steps done"],
  ])("leads the row of %s with its progress, over its name", async (name, line) => {
    const { open } = await named()
    await open()
    const item = within(dialog())
      .getByRole("button", { name: `Delete ${name}` })
      .closest("li")!
    expect(within(item).getByTitle(line).textContent).toBe(line)
    expect(within(item).getByTestId("sessions-row-used").textContent).toBe(
      `${name} · used 1 hour ago`,
    )
  })

  it("narrows to a runbook's sessions as its title is typed", async () => {
    const user = userEvent.setup()
    const { open } = await sessionsOf(
      listing([
        saved(SHOWN, "brave-badger", DEPLOY, { title: TITLE }),
        saved(OTHER, "calm-cedar", "/work/network/runbook.mdx"),
      ]),
    )
    await open()
    await user.type(screen.getByRole("searchbox", { name: "Filter sessions" }), "new serv")
    expect(within(dialog()).getAllByRole("group").map(headingsOf)).toEqual([[TITLE, DEPLOY]])
  })

  it("writes each character a reader doesn't see in a title and a next step as its code point", async () => {
    const { open } = await sessionsOf(
      listing([
        saved(SHOWN, "brave-badger", DEPLOY, {
          title: "Launch\u202E",
          progress: progressing(0, 0, "Stag\u200Bing"),
        }),
      ]),
    )
    await open()
    expect(within(dialog()).getByText("Launch[U+202E]")).toBeDefined()
    expect(within(dialog()).getByText("0 of 15 steps done · next: Stag[U+200B]ing")).toBeDefined()
    expect(dialog().innerHTML).not.toMatch(/[\u202E\u200B]/u)
  })
})

describe("the keyboard in the Sessions dialog", () => {
  const button = (name: string) => within(dialog()).getByRole("button", { name })
  const bin = (name: string) => button(`Delete ${name}`)
  const focused = () => document.activeElement
  const heldDoesNothing = () =>
    expect(fireEvent.keyDown(focused()!, { key: "Enter", repeat: true })).toBe(false)
  const later = () => {
    let answer: (value: unknown) => void = () => {}
    const promise = new Promise((resolve) => {
      answer = resolve
    })
    return { promise, answer }
  }
  const opening = async (answers: Answers = {}) => {
    const user = userEvent.setup()
    const session = await sessionsOf(answers)
    act(() => session.requests.switchSession())
    await within(dialog()).findAllByRole("listitem")
    const confirm = async (name: string) => {
      act(() => bin(name).focus())
      await user.keyboard("{Enter}")
      act(() => button("Delete").focus())
      await user.keyboard("{Enter}")
    }
    return { ...session, user, confirm }
  }

  it("is on Cancel, which is described by the question, once the bin is pressed, and on the bin again after Cancel", async () => {
    const { user } = await opening()
    act(() => bin("quiet-otter").focus())
    await user.keyboard("{Enter}")
    expect(focused()).toBe(button("Cancel"))
    const question = document.getElementById(focused()!.getAttribute("aria-describedby") ?? "")
    expect(question?.textContent).toBe(deleteAsk("quiet-otter"))
    heldDoesNothing()
    await user.keyboard("{Enter}")
    expect(focused()).toBe(bin("quiet-otter"))
    heldDoesNothing()
  })

  it("stays on the row while the session is deleted, then goes to the row that takes its place", async () => {
    const deletion = later()
    const { user, confirm, main } = await opening({ DeleteSavedSession: () => deletion.promise })
    await confirm("calm-cedar")
    expect(focused()).toBe(button("Deleting…"))
    await user.keyboard("{Enter}")
    await user.click(button("Cancel"))
    expect(button("Deleting…")).toBeDefined()
    expect(asked(main, "DeleteSavedSession")).toEqual([{ session: OTHER }])
    act(() => button("Deleting…").focus())
    deletion.answer({ _tag: "Deleted" })
    await waitFor(() => expect(within(dialog()).queryByText("calm-cedar") === null).toBe(true))
    expect(focused()).toBe(bin("swift-heron"))
    heldDoesNothing()
  })

  it("goes to the filter once no row is left that takes it", async () => {
    const { confirm } = await opening()
    await confirm("swift-heron")
    await waitFor(() => expect(focused() === row("calm-cedar")).toBe(true))
    cleanup()
    const only = await opening({
      ListSavedSessions: () => ({ sessions: [LISTED.sessions[1]], more: false }),
    })
    await only.confirm("calm-cedar")
    await waitFor(() =>
      expect(focused() === screen.getByRole("searchbox", { name: "Filter sessions" })).toBe(true),
    )
    expect(within(dialog()).getByText("No saved sessions yet.")).toBeDefined()
  })

  it("goes to the row's bin when the delete fails", async () => {
    const { confirm } = await opening({
      DeleteSavedSession: () => ({ _tag: "NotTrashed", message: "The trash is full." }),
    })
    await confirm("calm-cedar")
    await within(dialog()).findByRole("alert")
    expect(focused()).toBe(bin("calm-cedar"))
    heldDoesNothing()
  })

  it.each([
    ["deleted", { _tag: "Deleted" }],
    ["kept", { _tag: "NotTrashed", message: "The trash is full." }],
  ])("stays where the person put it meanwhile when the session is %s", async (_, result) => {
    const deletion = later()
    const { confirm } = await opening({ DeleteSavedSession: () => deletion.promise })
    await confirm("calm-cedar")
    const filter = screen.getByRole("searchbox", { name: "Filter sessions" })
    act(() => filter.focus())
    deletion.answer(result)
    await nothingFollows()
    expect(within(dialog()).queryByRole("button", { name: "Deleting…" })).toBeNull()
    expect(focused()).toBe(filter)
  })

  it("leaves a session being deleted out of the dialog opened again, and brings it back with why once that fails", async () => {
    const deletion = later()
    const { user, confirm, requests, open } = await opening({
      DeleteSavedSession: () => deletion.promise,
    })
    await confirm("calm-cedar")
    await user.keyboard("{Escape}")
    await open()
    expect(within(dialog()).queryByText("calm-cedar")).toBeNull()
    deletion.answer({ _tag: "NotTrashed", message: "The trash is full." })
    await waitFor(() => expect(row("calm-cedar")).toBeDefined())
    expect(within(dialog()).getByRole("alert").textContent).toBe("The trash is full.")
    await user.keyboard("{Escape}")
    act(() => requests.switchSession())
    await within(dialog()).findByText("calm-cedar")
    expect(within(dialog()).queryByRole("alert")).toBeNull()
  })

  it.each([
    ["its row", { _tag: "RowKept" }],
    ["its state folder", { _tag: "FolderKept", path: "/data/state/s", message: "Device busy" }],
  ])(
    "keeps a session whose delete left %s listed, the keyboard on its bin, to be deleted again",
    async (_, answer) => {
      const deletion = later()
      const { user, confirm, requests, main } = await opening({
        DeleteSavedSession: () => deletion.promise,
      })
      const deletions: SessionId[] = []
      requests.onSessionDeleted((session) => deletions.push(session))
      await confirm("calm-cedar")
      deletion.answer(answer)
      await waitFor(() => expect(focused() === bin("calm-cedar")).toBe(true))
      expect(within(dialog()).getByRole("alert").textContent).toContain("still listed")
      expect(deletions).toEqual([])
      await user.keyboard("{Escape}")
      act(() => requests.switchSession())
      await within(dialog()).findByText("calm-cedar")
      await confirm("calm-cedar")
      await act(() => Bun.sleep(100))
      expect(asked(main, "DeleteSavedSession")).toHaveLength(2)
    },
  )

  it("keeps why a delete failed for the next opening when the dialog is closed at that moment", async () => {
    const deletion = later()
    const { user, confirm, open } = await opening({ DeleteSavedSession: () => deletion.promise })
    await confirm("calm-cedar")
    await user.keyboard("{Escape}")
    deletion.answer({ _tag: "NotTrashed", message: "The trash is full." })
    await nothingFollows()
    await open()
    expect(within(dialog()).getByRole("alert").textContent).toBe("The trash is full.")
  })

  it("doesn't list a session deleted after the dialog opened again, though the engine still listed it", async () => {
    const deletion = later()
    const { user, confirm, open } = await opening({ DeleteSavedSession: () => deletion.promise })
    await confirm("calm-cedar")
    await user.keyboard("{Escape}")
    await open()
    deletion.answer({ _tag: "Deleted" })
    await nothingFollows()
    expect(within(dialog()).queryByText("calm-cedar")).toBeNull()
  })
})

/** A promise that rejects with nothing to catch it fails the test it rejects in. */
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

describe("a session chosen outside the dialog", () => {
  const CHOSEN: SavedSessionSummary = {
    session: OTHER,
    name: Schema.decodeSync(SessionName)("calm-cedar"),
    path: "/work/network/runbook.mdx",
    createdAt: DateTime.makeUnsafe(0),
    usedAt: DateTime.makeUnsafe(0),
    runbookFound: true,
  }

  it("opens in place of the shown one", async () => {
    const { main, opened, requests } = await sessionsOf()
    act(() => requests.openSession(CHOSEN))
    await waitFor(() => expect(opened).toEqual([OTHER]))
    expect(asked(main, "ResumeSession")).toEqual([{ session: OTHER, replacing: SHOWN }])
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("asks before it stops a running script, and Keep running gives the focus back to what had it", async () => {
    const user = userEvent.setup()
    const button = document.body.appendChild(document.createElement("button"))
    const { main, opened, requests } = await sessionsOf({ GetSession: () => viewWith(true) })
    button.focus()
    act(() => requests.openSession(CHOSEN))
    const confirm = await screen.findByRole("alertdialog")
    expect(confirm.textContent).toContain("A script is still running. Switching sessions stops it.")
    await user.click(within(confirm).getByRole("button", { name: "Keep running" }))
    await waitFor(() => expect(document.activeElement).toBe(button))
    expect(asked(main, "ResumeSession")).toEqual([])
    act(() => requests.openSession(CHOSEN))
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Stop and switch",
      }),
    )
    await waitFor(() => expect(opened).toEqual([OTHER]))
    button.remove()
  })

  it.each([
    ["Start New Session", (requests: SessionRequests) => requests.resetSession()],
    ["a chosen session", (requests: SessionRequests) => requests.openSession(CHOSEN)],
  ])(
    "closes the question %s asked when Switch Session… opens the list, which takes the keyboard",
    async (_, ask) => {
      const user = userEvent.setup()
      const { main, requests } = await sessionsOf({ GetSession: () => viewWith(true) })
      act(() => ask(requests))
      await screen.findByRole("alertdialog")
      act(() => requests.switchSession())
      await within(dialog()).findByText("brave-badger")
      await nothingFollows()
      expect(screen.queryByRole("alertdialog")).toBeNull()
      expect(document.activeElement).toBe(
        screen.getByRole("searchbox", { name: "Filter sessions" }),
      )
      await user.tab()
      await user.keyboard("{Enter}")
      await nothingFollows()
      expect(asked(main, "ResetSession")).toEqual([])
      expect(asked(main, "ResumeSession")).toEqual([])
    },
  )

  it("says why it did not open above the runbook, until dismissed or another is chosen", async () => {
    const user = userEvent.setup()
    let answers = 0
    const { opened, requests } = await sessionsOf({
      ResumeSession: () =>
        answers++ < 2 ? fails({ _tag: "UnknownSession", session: OTHER }) : openedAs(OTHER),
    })
    const why = "calm-cedar is no longer saved, so it can't be opened."
    act(() => requests.openSession(CHOSEN))
    expect((await screen.findByRole("alert")).textContent).toBe(why)
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByRole("alert")).toBeNull()
    act(() => requests.openSession(CHOSEN))
    await screen.findByRole("alert")
    act(() => requests.openSession(CHOSEN))
    await waitFor(() => expect(opened).toEqual([OTHER]))
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

describe("Start New Session", () => {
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
      "A script is still running. Starting a new session stops it.",
    )
    await user.click(within(confirm).getByRole("button", { name: "Stop and start new session" }))
    await waitFor(() => expect(opened).toEqual([FRESH]))
    expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }])
  })

  it("asks first, saying Runbooks couldn't check, when it can't tell whether a script runs in it", async () => {
    const user = userEvent.setup()
    const { main, opened, requests } = await sessionsOf({
      GetSession: () =>
        fails({ _tag: "Forbidden", command: "GetSession", origin: "person", reason: "personOnly" }),
    })
    act(() => requests.resetSession())
    const confirm = await screen.findByRole("alertdialog")
    expect(confirm.textContent).toContain("Stop a script that may be running?")
    expect(confirm.textContent).toContain(
      "Runbooks couldn't check whether a script is running. Starting a new session stops one that is.",
    )
    expect(asked(main, "ResetSession")).toEqual([])
    await user.click(within(confirm).getByRole("button", { name: "Keep running" }))
    expect(asked(main, "ResetSession")).toEqual([])
    act(() => requests.resetSession())
    await screen.findByRole("alertdialog")
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(asked(main, "ResetSession")).toEqual([])
    act(() => requests.resetSession())
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Stop and start new session",
      }),
    )
    await waitFor(() => expect(opened).toEqual([FRESH]))
    expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }])
  })

  it("says why no new session was started, above the runbook, until dismissed", async () => {
    const user = userEvent.setup()
    const { opened, requests } = await sessionsOf({
      ResetSession: () =>
        fails({ _tag: "RunbookUnreadable", path: DEPLOY, message: "It was deleted." }),
    })
    act(() => requests.resetSession())
    expect((await screen.findByRole("alert")).textContent).toBe(
      `The runbook ${DEPLOY} could not be read, so no new session was started: It was deleted.`,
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
      "The runbook /work/ev[U+200B]il/runbook.mdx could not be read, so no new session was started: It was [U+202E]deleted.",
    )
  })

  it("says the session is still opening or closing when a reset finds it busy", async () => {
    const { opened, requests } = await sessionsOf({
      ResetSession: () => fails({ _tag: "SessionBusy", session: SHOWN }),
    })
    act(() => requests.resetSession())
    expect((await screen.findByRole("alert")).textContent).toBe(
      "brave-badger is still opening or closing. Try again in a moment.",
    )
    expect(opened).toEqual([])
  })

  it("sends one at a time: Start New Session again before the window shows the new session does nothing, and says nothing", async () => {
    let open: string = SHOWN
    const fresh = [FRESH, OTHER2]
    let answer: (() => void) | undefined
    const { main, opened, requests, show } = await sessionsOf({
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
    act(() => requests.resetSession())
    act(() => requests.resetSession())
    await waitFor(() => expect(answer).toBeDefined())
    act(() => requests.resetSession())
    await nothingFollows()
    act(() => answer?.())
    await waitFor(() => expect(opened).toEqual([FRESH]))
    act(() => requests.resetSession())
    await nothingFollows()
    expect(screen.queryByRole("alert")?.textContent).toBeUndefined()
    expect(asked(main, "ResetSession")).toEqual([{ session: SHOWN }])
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
      ResetSession: () => fails({ _tag: "SessionBusy", session: SHOWN }),
    })
    await open()
    await user.click(row("calm-cedar"))
    await waitFor(() => expect(answer).toBeDefined())
    act(() => requests.resetSession())
    await nothingFollows()
    act(() => answer?.())
    await waitFor(() => expect(opened).toEqual([OTHER]))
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
    expect(screen.queryByRole("alert")).toBeNull()
  })
})
