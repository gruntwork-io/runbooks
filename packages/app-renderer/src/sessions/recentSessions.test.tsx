import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { StrictMode } from "react"
import { type EngineClient, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain, type FakeMain } from "../fakeMain.ts"
import { partIn } from "../test-utils/parts.ts"
import { installDom } from "../testDom.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { makeSessionRequests } = await import("./requests.ts")
const { Sessions } = await import("./sessionsDialog.tsx")
const { Welcome } = await import("../welcome.tsx")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
quickTimers()

const SHOWN = 5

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

const draw = async (main: FakeMain, onOpened: () => void = () => {}) => {
  render(
    <Welcome
      engine={await clientOf(main)}
      requests={makeSessionRequests()}
      openFromUrl={() => {}}
      onOpened={onOpened}
      version="0.36.0"
    />,
  )
}

const sessionRows = () =>
  screen
    .queryAllByRole("region", { name: "Recent sessions" })
    .flatMap((list) => within(list).queryAllByRole("button"))

const rows = () => sessionRows().map((button) => button.textContent ?? "")

const firstRow = async () =>
  waitFor(() => {
    const [first] = sessionRows()
    if (first === undefined) throw new Error("No session is listed.")
    return first
  })

const later = () => {
  let answer: (value: unknown) => void = () => {}
  const promise = new Promise((resolve) => {
    answer = resolve
  })
  return { promise, answer }
}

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
      "deploy1 hour agobrave-badger",
      "network2 hours agocalm-crane",
      "notes.mdyesterdaykeen-kiwi",
    ])
  })

  it("says the runbook's folder last in a row's line, marked, where its name is not the folder's", async () => {
    const progress = { done: 1, total: 3, cantRun: 0, next: "Staging" }
    await draw(
      listOf([
        saved(1, "brave-badger", "/work/deploy/runbook.mdx", {
          title: "Launch a service",
          progress,
        }),
        saved(2, "calm-crane", "/work/net\u200Bwork/runbook.mdx", { title: "Open the network" }),
        saved(30, "keen-kiwi", "/work/launch/runbook.mdx", { title: "launch" }),
      ]),
    )
    await screen.findByRole("heading", { name: "Recent sessions" })
    expect(rows()).toEqual([
      "Launch a service1 hour ago1 of 3 steps done · brave-badger · deploy",
      "Open the network2 hours agocalm-crane · net[U+200B]work",
      "launchyesterdaykeen-kiwi",
    ])
  })

  it("leaves out a session whose runbook is gone, and lists no more than five", async () => {
    const many = Array.from({ length: SHOWN + 4 }, (_, n) =>
      saved(n + 1, `session-${n + 1}`, `/work/r${n + 1}/runbook.mdx`),
    )
    await draw(
      listOf([
        saved(100, "swift-heron", "/work/moved/runbook.mdx", { runbookFound: false }),
        ...many,
      ]),
    )
    await screen.findByRole("heading", { name: "Recent sessions" })
    expect(rows()).toHaveLength(SHOWN)
    expect(rows().some((row) => row.includes("swift-heron"))).toBe(false)
  })

  it.each([
    [{ done: 1, total: 3, cantRun: 0, next: "Staging" }, "1 of 3 steps done · "],
    [{ done: 0, total: 1, cantRun: 0 }, "0 of 1 step done · "],
    [{ done: 0, total: 6, cantRun: 4, next: "Staging" }, "0 of 6 steps done · 4 can't run · "],
  ])("says the progress %o before the session's name", async (progress, said) => {
    await draw(listOf([saved(1, "brave-badger", "/work/deploy/runbook.mdx", { progress })]))
    expect((await firstRow()).textContent).toBe(`deploy1 hour ago${said}brave-badger`)
  })

  it("marks an invisible character in a runbook's name, and shows the whole path on hover", async () => {
    const path = "/work/in\u202Efra\u200Bx/runbook.mdx"
    await draw(listOf([saved(1, "brave-badger", path)]))
    const button = await firstRow()
    expect(button.textContent).toContain("U+202E")
    expect(button.textContent).not.toMatch(/[\u202E\u200B]/u)
    expect(button.getAttribute("title")).toBe(
      "in[U+202E]fra[U+200B]x\nbrave-badger\n/work/in[U+202E]fra[U+200B]x/runbook.mdx",
    )
  })

  it("resumes the session of the row that was clicked, replacing nothing, and tells the window that one opened", async () => {
    const main = listOf([
      saved(1, "brave-badger", "/work/deploy/runbook.mdx"),
      saved(2, "calm-crane", "/work/network/runbook.mdx"),
    ])
    let opened = 0
    await draw(main, () => opened++)
    await userEvent.setup().click(await screen.findByRole("button", { name: /calm-crane/ }))
    await waitFor(() => expect(opened).toBe(1))
    expect(main.asked.filter(({ tag }) => tag === "ResumeSession")).toEqual([
      { tag: "ResumeSession", payload: { session: id(2) } },
    ])
  })

  it("turns every row off while one opens, and takes a second click for none", async () => {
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
      expect(sessionRows().map((button) => button.getAttribute("aria-disabled"))).toEqual([
        "true",
        "true",
      ]),
    )
    await user.click(screen.getByRole("button", { name: /calm-crane/ }))
    expect(main.asked.filter(({ tag }) => tag === "ResumeSession")).toHaveLength(1)
    finish({ _tag: "Opened", session: view(id(1)) })
    await waitFor(() => expect(sessionRows()[0]?.getAttribute("aria-disabled")).toBe("false"))
  })

  it("says, as an alert under the list, why a session did not open, and keeps the list to try another", async () => {
    let opened = 0
    const main = listOf([saved(1, "brave-badger", "/work/deploy/runbook.mdx")], () =>
      fails({ _tag: "UnknownSession", session: id(1) }),
    )
    await draw(main, () => opened++)
    await userEvent.setup().click(await screen.findByRole("button", { name: /brave-badger/ }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      "brave-badger is no longer saved, so it can't be opened.",
    )
    expect(opened).toBe(0)
    expect(
      within(screen.getByRole("region", { name: "Recent sessions" })).getAllByRole("button"),
    ).toHaveLength(1)
  })

  const PATH = "/work/deploy/runbook.mdx"
  const problem = (line: number, message: string) => ({
    _tag: "ConfigError",
    code: "badProp",
    message,
    location: { file: PATH, span: { start: { line, column: 1 }, end: { line, column: 2 } } },
  })
  const invalid = (...errors: ReadonlyArray<unknown>) => ({ _tag: "Invalid", errors, warnings: [] })
  const cannotOpen = () => screen.findByRole("dialog", { name: "Can't open deploy" })
  const resumes = (main: FakeMain) => main.asked.filter(({ tag }) => tag === "ResumeSession")

  it("shows the errors of a session's runbook in the dialog, each once, and Try again opens the same session", async () => {
    const answers: unknown[] = [
      invalid(problem(3, "No `a`."), problem(3, "No `a`."), problem(7, "No `b`.")),
      invalid(problem(7, "No `b`.")),
      { _tag: "Opened", session: view(id(2)) },
    ]
    const first = saved(1, "calm-crane", "/work/network/runbook.mdx")
    const titled = saved(2, "brave-badger", PATH, { title: "Launch a service" })
    const main = listOf([first, titled], () => answers.shift())
    let opened = 0
    await draw(main, () => opened++)
    const user = userEvent.setup()
    await firstRow()
    await user.click(sessionRows()[1]!)
    const dialog = await cannotOpen()
    expect(dialog.textContent).toContain(
      "This runbook has 2 errors. Fix them and save, then try again.",
    )
    const errors = () =>
      within(within(dialog).getByRole("list", { name: "Errors" }))
        .getAllByRole("listitem")
        .map((row) => row.textContent)
    expect(errors()).toEqual(["runbook.mdx, line 3No `a`.", "runbook.mdx, line 7No `b`."])
    expect(within(dialog).getByText(PATH)).toBeDefined()
    expect(screen.queryByRole("alert")).toBeNull()

    const again = within(dialog).getByRole("button", { name: "Try again" })
    await user.click(again)
    await waitFor(() => expect(errors()).toEqual(["runbook.mdx, line 7No `b`."]))
    expect(dialog.textContent).toContain(
      "This runbook has 1 error. Fix it and save the file, then try again.",
    )
    expect(opened).toBe(0)

    await user.click(again)
    await waitFor(() => expect(opened).toBe(1))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    await act(() => Bun.sleep(100))
    expect(resumes(main).map(({ payload }) => payload)).toEqual([
      { session: id(2) },
      { session: id(2) },
      { session: id(2) },
    ])
  })

  it.each([
    [{ path: PATH, message: "whole", said: "denied" }, `Runbooks can't read ${PATH}: denied`],
    [
      { path: PATH, message: "whole", missing: true },
      `Nothing is at ${PATH}. It may have been moved, renamed or deleted.`,
    ],
  ])("says in the dialog why a session's runbook can't be read: %j", async (failure, text) => {
    const main = listOf([saved(1, "brave-badger", PATH)], () =>
      fails({ _tag: "RunbookUnreadable", ...failure }),
    )
    await draw(main)
    await userEvent.setup().click(await firstRow())
    expect((await cannotOpen()).textContent).toContain(text)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("tries once at a time, and says under the list, without the dialog, that the session is gone", async () => {
    const second = later()
    const answers: unknown[] = [invalid(problem(3, "No `a`.")), second.promise]
    const main = listOf([saved(1, "brave-badger", PATH)], () => answers.shift())
    await draw(main)
    const user = userEvent.setup()
    const row = await firstRow()
    await user.click(row)
    const again = within(await cannotOpen()).getByRole("button", { name: "Try again" })
    await user.click(again)
    await user.click(again)
    expect(again.getAttribute("aria-disabled")).toBe("true")
    await act(() => Bun.sleep(100))
    expect(resumes(main)).toHaveLength(2)
    second.answer(fails({ _tag: "UnknownSession", session: id(1) }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.getByRole("alert").textContent).toBe(
      "brave-badger is no longer saved, so it can't be opened.",
    )
    await waitFor(() => expect(document.activeElement).toBe(row))
  })

  it.each([
    ["errors", invalid(problem(9, "No `c`."))],
    ["a session that is gone", fails({ _tag: "UnknownSession", session: id(1) })],
  ])("shows nothing when it is closed while it tries, and that ends in %s", async (_, end) => {
    const second = later()
    const third = invalid(problem(12, "No `d`."))
    const answers: unknown[] = [invalid(problem(3, "No `a`.")), second.promise, third]
    await draw(listOf([saved(1, "brave-badger", PATH)], () => answers.shift()))
    const user = userEvent.setup()
    await user.click(await firstRow())
    const dialog = await cannotOpen()
    await user.click(within(dialog).getByRole("button", { name: "Try again" }))
    await user.click(within(dialog).getByRole("button", { name: "Close" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    second.answer(end)
    const row = await firstRow()
    await waitFor(() => expect(row.getAttribute("aria-disabled")).not.toBe("true"))
    await act(() => Bun.sleep(100))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
    await user.click(row)
    expect((await cannotOpen()).textContent).toContain("runbook.mdx, line 12No `d`.")
  })

  it("says an agent has the session open when it does, under the list, after the session's row", async () => {
    const main = listOf([saved(1, "brave-badger", "/work/deploy/runbook.mdx")], () => ({
      _tag: "SessionOpen",
    }))
    await draw(main)
    const row = await screen.findByRole("button", { name: /brave-badger/ })
    await userEvent.setup().click(row)
    const said = await screen.findByRole("alert")
    expect(said.textContent).toBe("An agent has brave-badger open, so it can't be opened here.")
    expect(row.closest("ul")!.compareDocumentPosition(said)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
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

const several = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, n) =>
    saved(from + n, `session-${from + n}`, `/work/r${from + n}/runbook.mdx`),
  )

const named = (...numbers: number[]) => numbers.map((n) => `session-${n}`)

const recentNames = () =>
  sessionRows().map((button) => partIn(button, "welcome-recent-session")?.textContent)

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

  it("leaves five in Recent sessions, in the order they had, when more than five are saved", async () => {
    const { remove } = await startScreen(7)
    expect(recentNames()).toEqual(named(1, 2, 3, 4, 5))
    await remove(4)
    await waitFor(() => expect(recentNames()).toEqual(named(1, 2, 3, 5, 6)))
  })

  it("takes the Recent sessions heading with it when it was the last, and shows the first-time form", async () => {
    const { remove } = await startScreen(2)
    await remove(1)
    await waitFor(() => expect(recentNames()).toEqual(named(2)))
    await remove(2)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Recent sessions" })).toBeNull(),
    )
    await answersArrive()
    expect(screen.queryByText("All sessions…")).toBeNull()
    expect(
      screen.getByRole("heading", { name: "Open a runbook to get started.", hidden: true }),
    ).toBeDefined()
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
    await act(() => Bun.sleep(100))
    expect(recentNames()).toEqual(named(1, 2, 3))
    expect(dialogNames()).toEqual(named(1, 2, 3))
    expect(reads(main)).toBe(before)
  })
})

describe("the focus and what is said, around a deleted recent session", () => {
  const rowNamed = (n: number) =>
    within(screen.getByRole("region", { name: "Recent sessions" })).getByRole("button", {
      name: new RegExp(`session-${n}$`),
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

  const firstWay = () =>
    screen.getByRole("region", { name: "Open a runbook to get started." }).querySelector("button")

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

  it("goes from All sessions…, gone with the last session, to the first button of the start screen", async () => {
    const { user, requests, close, deleted } = await startScreen(1)
    act(() => screen.getByRole("button", { name: "All sessions…" }).focus())
    act(() => requests.switchSession())
    const dialog = screen.getByRole("dialog", { name: "Sessions" })
    await user.click(await within(dialog).findByRole("button", { name: "Delete session-1" }))
    await user.click(within(dialog).getByRole("button", { name: "Delete" }))
    await deleted()
    await close()
    expect(document.activeElement).toBe(firstWay())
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
    expect((await firstRow()).getAttribute("title")).toBe(
      `in[U+202E]fra\n${name}\n/work/in[U+202E]fra/runbook.mdx`,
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
      <Welcome
        engine={await clientOf(main)}
        requests={requests}
        openFromUrl={() => {}}
        onOpened={() => {}}
        version="0.36.0"
      />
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
    await answer(0, several(1, 7))
    deleted(1)
    expect(recentNames()).toEqual(named(2, 3, 4, 5, 6))
    await waitFor(() => expect(answers).toHaveLength(2))
  })

  it("show what is saved now once they are read again", async () => {
    const { answers, answer, deleted } = await readingInTurn()
    await answer(0, several(1, 5))
    deleted(3)
    expect(recentNames()).toHaveLength(SHOWN - 1)
    await waitFor(() => expect(answers).toHaveLength(2))
    await answer(1, [...several(1, 2), ...several(4, 6)])
    expect(recentNames()).toEqual(named(1, 2, 4, 5, 6))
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
      await act(() => Bun.sleep(100))
      expect(reads(main)).toBe(first + 1)
      expect(logging.flatMap((level) => level.mock.calls)).toEqual([])
    } finally {
      for (const level of logging) level.mockRestore()
    }
  })
})
