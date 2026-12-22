import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { type EngineClient, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain, type FakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { RecentSessionsList } = await import("./recentSessions.tsx")
const { makeSessionRequests } = await import("./requests.ts")
const { cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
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
  open: false,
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
    expect(button?.getAttribute("title")).toBe("/work/in[U+202E]fra[U+200B]x/runbook.mdx")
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
