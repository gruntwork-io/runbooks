import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { StrictMode } from "react"
import { type EngineClient, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain, type FakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { RecentSessionsList } = await import("./recentSessions.tsx")
const { makeSessionRequests } = await import("./requests.ts")
const { Sessions } = await import("./sessionsDialog.tsx")
const { Welcome } = await import("../welcome.tsx")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

const TEN = 10

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const id = (n: number) =>
  Schema.decodeSync(SessionId)(`0199a5c2-7e3b-7c4d-9a1f-${String(n).padStart(12, "0")}`)

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

const saved = (n: number, name: string, path: string, fields: Record<string, unknown> = {}) => ({
  session: id(n),
  name,
  path,
  createdAt: hoursAgo(48),
  usedAt: hoursAgo(n),
  runbookFound: true,
  ...fields,
})

const view = (session: string) => ({
  session,
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
  blocks: [],
  shown: [],
  warnings: [],
})

const clientOf = async (main: FakeMain): Promise<EngineClient> => {
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  return Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
}

const listOf = (sessions: ReadonlyArray<unknown>, resume?: (payload: unknown) => unknown) =>
  fakeMain((tag, payload) => {
    if (tag === "ListSavedSessions") return { sessions, more: false }
    if (tag === "ResumeSession")
      return resume === undefined
        ? { _tag: "Opened", session: view((payload as { session: string }).session) }
        : resume(payload)
    return undefined
  })

const draw = async (main: FakeMain, onOpened: (session: SessionId) => void = () => {}) => {
  render(
    <RecentSessionsList
      engine={await clientOf(main)}
      requests={makeSessionRequests()}
      onOpened={onOpened}
    />,
  )
}

const rows = () => screen.queryAllByRole("button").map((button) => button.textContent ?? "")

describe("the welcome screen's recent sessions", () => {
  it("lists each saved session as its runbook's folder, its name and when it was used, last used first as the engine gives them", async () => {
    await draw(
      listOf([
        saved(1, "brave-badger", "/work/deploy/runbook.mdx"),
        saved(2, "calm-crane", "C:\\work\\network\\runbook.mdx"),
        saved(30, "keen-kiwi", "/work/notes.md"),
      ]),
    )
    await screen.findByRole("heading", { name: "Recent sessions" })
    expect(rows()).toEqual([
      "deploy (brave-badger)1 hour ago",
      "network (calm-crane)2 hours ago",
      "notes.md (keen-kiwi)yesterday",
    ])
  })

  it("leaves out a session whose runbook is gone, and lists no more than ten", async () => {
    const many = Array.from({ length: TEN + 4 }, (_, n) =>
      saved(n + 1, `session-${n + 1}`, `/work/r${n + 1}/runbook.mdx`),
    )
    await draw(
      listOf([
        saved(100, "swift-heron", "/work/moved/runbook.mdx", { runbookFound: false }),
        ...many,
      ]),
    )
    await screen.findByRole("heading", { name: "Recent sessions" })
    expect(rows()).toHaveLength(TEN)
    expect(rows().some((row) => row.includes("swift-heron"))).toBe(false)
  })

  it("draws nothing before the engine has answered, when there are no saved sessions, or when none has its runbook", async () => {
    await draw(listOf([]))
    await waitFor(() => expect(screen.queryByRole("heading")).toBeNull())
    cleanup()
    await draw(
      listOf([saved(1, "swift-heron", "/work/moved/runbook.mdx", { runbookFound: false })]),
    )
    await waitFor(() => expect(screen.queryByRole("heading")).toBeNull())
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("marks an invisible character in a runbook's name, and shows the whole path on hover", async () => {
    const path = "/work/in\u202Efra\u200Bx/runbook.mdx"
    await draw(listOf([saved(1, "brave-badger", path)]))
    const [button] = await screen.findAllByRole("button")
    expect(button?.textContent).toContain("U+202E")
    expect(button?.textContent).not.toMatch(/[\u202E\u200B]/u)
    expect(button?.getAttribute("title")).toBe(
      "in[U+202E]fra[U+200B]x (brave-badger)\n/work/in[U+202E]fra[U+200B]x/runbook.mdx",
    )
  })

  it("resumes the session of the row that was clicked, replacing nothing, and tells the window which opened", async () => {
    const main = listOf([
      saved(1, "brave-badger", "/work/deploy/runbook.mdx"),
      saved(2, "calm-crane", "/work/network/runbook.mdx"),
    ])
    const opened: string[] = []
    await draw(main, (session) => void opened.push(session))
    await userEvent.setup().click(await screen.findByRole("button", { name: /calm-crane/ }))
    await waitFor(() => expect(opened).toEqual([id(2)]))
    expect(main.asked.filter(({ tag }) => tag === "ResumeSession")).toEqual([
      { tag: "ResumeSession", payload: { session: id(2) } },
    ])
  })

  it("disables every row while one opens, and takes a second click for none", async () => {
    let finish: (value: unknown) => void = () => {}
    const pending = new Promise((resolve) => {
      finish = resolve
    })
    const main = listOf(
      [
        saved(1, "brave-badger", "/work/deploy/runbook.mdx"),
        saved(2, "calm-crane", "/work/n/runbook.mdx"),
      ],
      () => pending,
    )
    await draw(main)
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: /brave-badger/ }))
    await waitFor(() =>
      expect(screen.getAllByRole("button").every((button) => button.hasAttribute("disabled"))).toBe(
        true,
      ),
    )
    await user.click(screen.getByRole("button", { name: /calm-crane/ }))
    expect(main.asked.filter(({ tag }) => tag === "ResumeSession")).toHaveLength(1)
    finish({ _tag: "Opened", session: view(id(1)) })
    await waitFor(() =>
      expect(screen.getAllByRole("button")[0]?.hasAttribute("disabled")).toBe(false),
    )
  })

  it("says, as an alert under the list, why a session did not open, and keeps the list to try another", async () => {
    const opened: string[] = []
    const main = listOf([saved(1, "brave-badger", "/work/deploy/runbook.mdx")], () =>
      fails({ _tag: "UnknownSession", session: id(1) }),
    )
    await draw(main, (session) => void opened.push(session))
    await userEvent.setup().click(await screen.findByRole("button", { name: /brave-badger/ }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      "brave-badger is no longer saved, so it can't be opened.",
    )
    expect(opened).toEqual([])
    expect(
      within(screen.getByRole("region", { name: "Recent sessions" })).getAllByRole("button"),
    ).toHaveLength(1)
  })

  it("says an agent has the session open when it does", async () => {
    const main = listOf([saved(1, "brave-badger", "/work/deploy/runbook.mdx")], () => ({
      _tag: "SessionOpen",
    }))
    await draw(main)
    await userEvent.setup().click(await screen.findByRole("button", { name: /brave-badger/ }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      "An agent has brave-badger open, so it can't be opened here.",
    )
  })

  it("says why the sessions can't be listed, as an alert, and no heading", async () => {
    await draw(
      fakeMain((tag) =>
        tag === "ListSavedSessions"
          ? fails({ _tag: "SessionsUnreadable", message: "The database is locked." })
          : undefined,
      ),
    )
    expect((await screen.findByRole("alert")).textContent).toContain("The database is locked.")
    expect(screen.queryByRole("heading")).toBeNull()
  })

  it("clears an earlier alert when another session is tried", async () => {
    let answers = 0
    const main = listOf([saved(1, "brave-badger", "/work/deploy/runbook.mdx")], () =>
      answers++ === 0
        ? fails({ _tag: "UnknownSession", session: id(1) })
        : { _tag: "Opened", session: view(id(1)) },
    )
    await draw(main)
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: /brave-badger/ }))
    await screen.findByRole("alert")
    await user.click(screen.getByRole("button", { name: /brave-badger/ }))
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  })
})

describe("the recent sessions' runbook titles", () => {
  const sessions = [saved(1, "brave-badger", "/work/deploy/runbook.mdx")]
  const listingAs = (detailed: () => unknown) =>
    fakeMain((tag, payload) => {
      if (tag !== "ListSavedSessions") return undefined
      return (payload as { details?: boolean }).details === true
        ? detailed()
        : { sessions, more: false }
    })
  const titled = () => ({
    sessions: [{ ...sessions[0], title: "Launch a new\u202E service" }],
    more: false,
  })
  const row = () => screen.findByRole("button", undefined, { timeout: 3000 })

  it("are shown in place of the folders' names", async () => {
    await draw(listingAs(titled))
    expect((await row()).textContent).toStartWith("Launch a newU+202E service (brave-badger)")
    expect((await row()).getAttribute("title")).toBe(
      "Launch a new[U+202E] service (brave-badger)\n/work/deploy/runbook.mdx",
    )
  })

  it.each([
    ["never answer", () => new Promise(() => {})],
    ["answer without one", () => ({ sessions, more: false })],
    ["fail", () => fails({ _tag: "SessionsUnreadable", message: "Locked." })],
  ])("give way to the folders' names when the details %s", async (_, detailed) => {
    await draw(listingAs(detailed))
    expect((await row()).textContent).toStartWith("deploy (brave-badger)")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("replace the folders' names when the details answer late", async () => {
    const late = later()
    await draw(listingAs(() => late.promise))
    expect((await row()).textContent).toStartWith("deploy (brave-badger)")
    late.answer(titled())
    await waitFor(async () =>
      expect((await row()).textContent).toStartWith("Launch a newU+202E service"),
    )
  })
})

const several = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, n) =>
    saved(from + n, `session-${from + n}`, `/work/r${from + n}/runbook.mdx`),
  )

const named = (...numbers: number[]) => numbers.map((n) => `session-${n}`)

const recentNames = () =>
  screen
    .queryAllByRole("region", { name: "Recent sessions" })
    .flatMap((list) => within(list).getAllByRole("button"))
    .map((button) => /\((.*)\)/.exec(button.textContent ?? "")?.[1])

const asksDetails = (payload: unknown) => (payload as { details?: boolean }).details === true

const reads = (main: FakeMain) =>
  main.asked.filter(({ tag, payload }) => tag === "ListSavedSessions" && !asksDetails(payload))
    .length

const answersArrive = () =>
  act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  })

const later = () => {
  let answer: (value: unknown) => void = () => {}
  const promise = new Promise((resolve) => {
    answer = resolve
  })
  return { promise, answer }
}

describe("a session deleted in the Sessions dialog over the start screen", () => {
  const dialog = () => screen.getByRole("dialog", { name: "Sessions" })
  const dialogNames = () =>
    within(dialog())
      .queryAllByRole("button", { name: /^Delete session-/ })
      .map((button) => button.getAttribute("aria-label")?.replace("Delete ", ""))

  const startScreen = async (
    count: number,
    deletion: () => unknown = () => ({ _tag: "Deleted" }),
  ) => {
    let left = several(1, count)
    const main = fakeMain((tag, payload) => {
      if (tag === "ListSavedSessions") return { sessions: left, more: false }
      if (tag !== "DeleteSavedSession") return undefined
      return Promise.resolve(deletion()).then((result) => {
        if ((result as { _tag?: string })._tag === "Deleted")
          left = left.filter(({ session }) => session !== (payload as { session: string }).session)
        return result
      })
    })
    const engine = await clientOf(main)
    const requests = makeSessionRequests()
    render(
      <>
        <Sessions engine={engine} current={undefined} onOpened={() => {}} requests={requests} />
        <Welcome
          engine={engine}
          requests={requests}
          openFromUrl={() => {}}
          onOpened={() => {}}
          version="0.36.0"
        />
      </>,
    )
    await screen.findByRole("heading", { name: "Recent sessions" })
    act(() => requests.switchSession())
    await within(dialog()).findByRole("button", { name: "Delete session-1" })
    const user = userEvent.setup()
    const remove = async (n: number) => {
      await user.click(within(dialog()).getByRole("button", { name: `Delete session-${n}` }))
      await user.click(within(dialog()).getByRole("button", { name: "Delete" }))
    }
    const close = async () => {
      await user.keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    }
    return { main, remove, close }
  }

  it("leaves Recent sessions while the dialog is open, and is still gone once it closes", async () => {
    const { remove, close } = await startScreen(3)
    await remove(2)
    await waitFor(() => expect(recentNames()).toEqual(named(1, 3)))
    expect(dialogNames()).toEqual(named(1, 3))
    await close()
    await answersArrive()
    expect(recentNames()).toEqual(named(1, 3))
  })

  it("leaves Recent sessions when the dialog closed before the engine had deleted it", async () => {
    const deletion = later()
    const { remove, close } = await startScreen(3, () => deletion.promise)
    await remove(2)
    await close()
    expect(recentNames()).toEqual(named(1, 2, 3))
    deletion.answer({ _tag: "Deleted" })
    await waitFor(() => expect(recentNames()).toEqual(named(1, 3)))
  })

  it("leaves ten in Recent sessions, in the order they had, when more than ten are saved", async () => {
    const { remove } = await startScreen(12)
    expect(recentNames()).toEqual(named(1, 2, 3, 4, 5, 6, 7, 8, 9, 10))
    await remove(4)
    await waitFor(() => expect(recentNames()).toEqual(named(1, 2, 3, 5, 6, 7, 8, 9, 10, 11)))
  })

  it("takes the Recent sessions heading with it when it was the last, and nothing else of the start screen", async () => {
    const { remove } = await startScreen(2)
    const heading = screen.getByRole("heading", { name: "Recent sessions" })
    const list = heading.closest("section")
    const page = list?.parentElement
    const others = () => [...(page?.children ?? [])].filter((part) => part !== list)
    const before = others().map((part) => part.outerHTML)
    expect(before.length).toBeGreaterThan(1)
    await remove(1)
    await waitFor(() => expect(recentNames()).toEqual(named(2)))
    await remove(2)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Recent sessions" })).toBeNull(),
    )
    await answersArrive()
    expect([...(page?.children ?? [])].map((part) => part.outerHTML)).toEqual(before)
  })

  it.each([
    [
      "the trash refuses it",
      { _tag: "NotTrashed", message: "The session was kept: the trash is full." },
      "The session was kept: the trash is full.",
    ],
    [
      "an agent has it open",
      { _tag: "SessionOpen" },
      "session-2 is open, so it can't be deleted. Switch to another session first.",
    ],
    [
      "the saved sessions can't be read",
      fails({ _tag: "SessionsUnreadable", message: "Locked." }),
      "The saved sessions could not be read, so session-2 was not deleted: Locked.",
    ],
  ])("stays in both lists when %s, and the dialog says why", async (_, result, why) => {
    const { main, remove } = await startScreen(3, () => result)
    const before = reads(main)
    await remove(2)
    expect((await within(dialog()).findByRole("alert")).textContent).toBe(why)
    await answersArrive()
    expect(recentNames()).toEqual(named(1, 2, 3))
    expect(dialogNames()).toEqual(named(1, 2, 3))
    expect(reads(main)).toBe(before)
  })
})

describe("the focus and what is said, around a deleted recent session", () => {
  const rowNamed = (n: number) =>
    within(screen.getByRole("region", { name: "Recent sessions" })).getByRole("button", {
      name: new RegExp(`\\(session-${n}\\)`),
    })

  const startScreen = async (count: number) => {
    let left = several(1, count)
    const deletion = later()
    const main = fakeMain((tag, payload) => {
      if (tag === "ListSavedSessions") return { sessions: left, more: false }
      if (tag === "ResumeSession") return { _tag: "SessionOpen" }
      if (tag !== "DeleteSavedSession") return undefined
      return deletion.promise.then((result) => {
        left = left.filter(({ session }) => session !== (payload as { session: string }).session)
        return result
      })
    })
    const engine = await clientOf(main)
    const requests = makeSessionRequests()
    render(
      <>
        <Sessions engine={engine} current={undefined} onOpened={() => {}} requests={requests} />
        <Welcome
          engine={engine}
          requests={requests}
          openFromUrl={() => {}}
          onOpened={() => {}}
          version="0.36.0"
        />
      </>,
    )
    await screen.findByRole("heading", { name: "Recent sessions" })
    const user = userEvent.setup()
    const deleteFrom = async (row: number, n = row) => {
      act(() => rowNamed(row).focus())
      act(() => requests.switchSession())
      const dialog = screen.getByRole("dialog", { name: "Sessions" })
      await user.click(await within(dialog).findByRole("button", { name: `Delete session-${n}` }))
      await user.click(within(dialog).getByRole("button", { name: "Delete" }))
    }
    const close = async () => {
      await user.keyboard("{Escape}")
      await answersArrive()
    }
    const deleted = async () => {
      deletion.answer({ _tag: "Deleted" })
      await answersArrive()
    }
    return { user, requests, deleteFrom, close, deleted }
  }

  const firstWay = () => document.querySelector(".welcome button")

  it.each([
    ["the row that took its place", 3, 2, () => rowNamed(3)],
    ["the row before it, for the last", 3, 3, () => rowNamed(2)],
    ["the first button of the start screen, for the only one", 1, 1, firstWay],
  ])("goes from a row that is gone as the dialog closes to %s", async (_, count, n, expected) => {
    const { deleteFrom, close, deleted } = await startScreen(count)
    await deleteFrom(n)
    await deleted()
    await close()
    expect(document.activeElement).toBe(expected())
    expect(fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true })).toBe(false)
  })

  it.each([
    ["the row that took its place", 3, 2, () => rowNamed(3)],
    ["the first button of the start screen, for the only one", 1, 1, firstWay],
  ])("goes on, when its row goes after the dialog closed, to %s", async (_, count, n, expected) => {
    const { deleteFrom, close, deleted } = await startScreen(count)
    await deleteFrom(n)
    await close()
    expect(document.activeElement).toBe(rowNamed(n))
    fireEvent.keyDown(rowNamed(n), { key: "Enter" })
    await deleted()
    expect(document.activeElement).toBe(expected())
    expect(fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true })).toBe(false)
  })

  it("stays on a row that wasn't deleted", async () => {
    const { deleteFrom, close, deleted } = await startScreen(3)
    await deleteFrom(1, 2)
    await deleted()
    await close()
    expect(document.activeElement).toBe(rowNamed(1))
  })

  it.each([
    ["goes with it", 2, false],
    ["stays when another is deleted", 3, true],
  ])("a message about a session %s", async (_, n, stays) => {
    const { user, deleteFrom, close, deleted } = await startScreen(3)
    await user.click(rowNamed(2))
    const said = "An agent has session-2 open, so it can't be opened here."
    expect((await screen.findByRole("alert")).textContent).toBe(said)
    await deleteFrom(n)
    await deleted()
    await close()
    expect(screen.queryByText(said) !== null).toBe(stays)
  })

  it("gives the whole of a session's name on hover, after its runbook's", async () => {
    const name = "w".repeat(63)
    await draw(listOf([saved(1, name, "/work/in\u202Efra/runbook.mdx")]))
    const [button] = await screen.findAllByRole("button")
    expect(button?.getAttribute("title")).toBe(
      `in[U+202E]fra (${name})\n/work/in[U+202E]fra/runbook.mdx`,
    )
  })
})

describe("the recent sessions, told that one was deleted", () => {
  const readingInTurn = async (strict = false) => {
    const answers: Array<ReturnType<typeof later>> = []
    const main = fakeMain((tag, payload) => {
      if (tag !== "ListSavedSessions") return undefined
      if (asksDetails(payload)) return fails({ _tag: "SessionsUnreadable", message: "Locked." })
      const read = later()
      answers.push(read)
      return read.promise
    })
    const requests = makeSessionRequests()
    const list = (
      <RecentSessionsList engine={await clientOf(main)} requests={requests} onOpened={() => {}} />
    )
    const { unmount } = render(strict ? <StrictMode>{list}</StrictMode> : list)
    await waitFor(() => expect(answers).toHaveLength(strict ? 2 : 1))
    const answer = async (read: number, value: unknown) => {
      answers[read]?.answer(Array.isArray(value) ? { sessions: value, more: false } : value)
      await answersArrive()
    }
    const deleted = (n: number) => act(() => requests.sessionDeleted(id(n)))
    return { main, answers, answer, deleted, unmount }
  }

  it("drop it, and show the next in its place, before they are read again", async () => {
    const { answers, answer, deleted } = await readingInTurn()
    await answer(0, several(1, 12))
    deleted(1)
    expect(recentNames()).toEqual(named(2, 3, 4, 5, 6, 7, 8, 9, 10, 11))
    await waitFor(() => expect(answers).toHaveLength(2))
  })

  it("show what is saved now once they are read again", async () => {
    const { answers, answer, deleted } = await readingInTurn()
    await answer(0, several(1, 10))
    deleted(3)
    expect(recentNames()).toHaveLength(TEN - 1)
    await waitFor(() => expect(answers).toHaveLength(2))
    await answer(1, [...several(1, 2), ...several(4, 11)])
    expect(recentNames()).toEqual(named(1, 2, 4, 5, 6, 7, 8, 9, 10, 11))
  })

  it("keep the rest, and say nothing, when they can't be read again", async () => {
    const { answers, answer, deleted } = await readingInTurn()
    await answer(0, several(1, 3))
    deleted(1)
    await waitFor(() => expect(answers).toHaveLength(2))
    await answer(1, fails({ _tag: "SessionsUnreadable", message: "Locked." }))
    expect(recentNames()).toEqual(named(2, 3))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("don't show it again when a read from before the delete answers last", async () => {
    const { answers, answer, deleted } = await readingInTurn()
    deleted(1)
    await waitFor(() => expect(answers).toHaveLength(2))
    await answer(1, several(2, 3))
    await answer(0, several(1, 3))
    expect(recentNames()).toEqual(named(2, 3))
  })

  it("show neither of two deleted in a row, though the read after the first answers last", async () => {
    const { answers, answer, deleted } = await readingInTurn()
    await answer(0, several(1, 4))
    deleted(1)
    await waitFor(() => expect(answers).toHaveLength(2))
    deleted(2)
    await waitFor(() => expect(answers).toHaveLength(3))
    await answer(1, several(2, 4))
    expect(recentNames()).toEqual(named(3, 4))
    await answer(2, several(3, 4))
    await answer(1, several(2, 4))
    expect(recentNames()).toEqual(named(3, 4))
  })

  it.each([
    ["once", false],
    ["twice, as StrictMode mounts them", true],
  ])("listen no more and log nothing once taken off the page, mounted %s", async (_, strict) => {
    const logging = (["log", "warn", "error"] as const).map((level) => spyOn(console, level))
    try {
      const { main, answers, answer, deleted, unmount } = await readingInTurn(strict)
      const first = answers.length
      deleted(1)
      await waitFor(() => expect(reads(main)).toBe(first + 1))
      unmount()
      await waitFor(() => expect(main.interrupted).toHaveLength(first + 1))
      deleted(2)
      for (const read of answers.keys()) await answer(read, several(1, 3))
      expect(reads(main)).toBe(first + 1)
      expect(logging.flatMap((level) => level.mock.calls)).toEqual([])
    } finally {
      for (const level of logging) level.mockRestore()
    }
  })
})
