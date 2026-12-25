import { afterAll, afterEach, describe, expect, it, jest } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "./engine.ts"
import { fails, fakeMain, type FakeMain } from "./fakeMain.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { Welcome } = await import("./welcome.tsx")
const { makeSessionRequests } = await import("./sessions/requests.ts")

const scopes: Scope.Closeable[] = []
afterEach(() => {
  cleanup()
  jest.useRealTimers()
  for (const scope of scopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void))
})

const userAgent = globalThis.navigator.userAgent
afterEach(() =>
  Object.defineProperty(globalThis.navigator, "userAgent", {
    value: userAgent,
    configurable: true,
  }),
)

const SESSION = "0199a5c2-7e3b-7c4d-9a1f-000000000001"

const saved = (fields: Record<string, unknown> = {}) => ({
  session: SESSION,
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  createdAt: new Date(Date.now() - 7_200_000).toISOString(),
  usedAt: new Date(Date.now() - 3_600_000).toISOString(),
  runbookFound: true,
  ...fields,
})

const listed = (...sessions: unknown[]) => ({ sessions, more: false })

const drawn = (main: FakeMain) => {
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
  const requests = makeSessionRequests()
  const asked = { toSwitch: 0 }
  requests.onSwitchSession(() => asked.toSwitch++)
  const { container } = render(
    <Welcome
      engine={engine}
      requests={requests}
      openFromUrl={() => {}}
      onOpened={() => {}}
      version="0.34.0"
    />,
  )
  return { container, asked }
}

const mainListing = (
  plain: () => unknown,
  details: () => unknown = plain,
  other: (tag: string) => unknown = () => undefined,
) =>
  fakeMain((tag, payload) => {
    if (tag !== "ListSavedSessions") return other(tag)
    return (payload as { details?: boolean }).details === true ? details() : plain()
  })

const later = () => {
  let answer: (value: unknown) => void = () => {}
  const promise = new Promise((resolve) => {
    answer = resolve
  })
  return { promise, answer }
}

const pass = async (millis: number) => {
  for (let passed = 0; passed < millis; passed++)
    await act(async () => void jest.advanceTimersByTime(1))
}

const FIRST = { name: "Open a runbook to get started." }
const buttons = () => screen.queryAllByRole("button").map((button) => button.textContent)
const headings = () => screen.queryAllByRole("heading").map((heading) => heading.textContent)

describe("the welcome screen with no recent session", () => {
  const empty = async () => {
    drawn(mainListing(() => listed()))
    return screen.findByRole("region", FIRST)
  }

  it("shows the Runbooks logo above the line that says to open a runbook", async () => {
    const region = await empty()
    const logo = within(region).getByRole("img", { name: "Gruntwork Runbooks" })
    const line = within(region).getByRole("heading", FIRST)
    expect(logo.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("offers to open a runbook, a URL and to install the command, and no Recent sessions", async () => {
    await empty()
    expect(buttons()).toEqual([
      "Open Runbook…Choose a runbook file or its folder, or press Ctrl+O",
      "Open from URL…Paste a GitHub or GitLab URL to a runbook",
      "Install the runbooks commandOpen runbooks from your terminal",
    ])
    expect(headings()).toEqual(["Open a runbook to get started."])
  })

  it("names ⌘O on macOS", async () => {
    Object.defineProperty(globalThis.navigator, "userAgent", {
      value: "Macintosh",
      configurable: true,
    })
    await empty()
    expect(buttons()[0]).toEndWith("or press ⌘O")
  })

  it("says, in a card after the command's, that a runbook dropped onto the window opens", async () => {
    const region = await empty()
    const card = within(region).getByText("Drag & drop").closest('[data-testid="welcome-way"]')
    if (card === null) throw new Error("Drag & drop is in no card.")
    expect(card.textContent).toBe("Drag & dropDrop a runbook file or its folder onto this window")
    expect(card.tagName).not.toBe("BUTTON")
    const install = within(region).getByRole("button", { name: /^Install the runbooks command/ })
    expect(install.compareDocumentPosition(card)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it("says the app's version under the ways", async () => {
    const region = await empty()
    const version = within(region).getByText("Runbooks v0.34.0")
    const ways = within(region).getAllByRole("button")
    expect(ways.at(-1)?.compareDocumentPosition(version)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it("is what shows when none of the saved sessions has its runbook", async () => {
    drawn(mainListing(() => listed(saved({ runbookFound: false }))))
    expect(await screen.findByRole("region", FIRST)).toBeDefined()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says under the ways why the sessions can't be listed", async () => {
    drawn(mainListing(() => fails({ _tag: "SessionsUnreadable", message: "Locked." })))
    const said = await screen.findByRole("alert")
    expect(said.textContent).toBe(
      "The saved sessions could not be read, so the sessions can't be listed: Locked.",
    )
    const last = screen.getAllByRole("button").at(-1)
    expect(last?.compareDocumentPosition(said)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })
})

describe("the welcome screen with recent sessions", () => {
  const several = Array.from({ length: 7 }, (_, n) =>
    saved({
      session: SESSION.replace(/1$/, String(n + 1)),
      name: `session-${n + 1}`,
      path: `/work/r${n + 1}/runbook.mdx`,
    }),
  )
  const returning = async () => {
    const view = drawn(mainListing(() => listed(...several)))
    await screen.findByRole("heading", { name: "Recent sessions" })
    return view
  }

  it("has the logo, five sessions, All sessions…, the two ways, two plain lines and the version, in that order", async () => {
    const { container } = await returning()
    expect(headings()).toEqual(["Recent sessions", "Open a runbook"])
    expect(buttons().slice(0, 1)).toEqual(["All sessions…"])
    expect(
      within(screen.getByRole("region", { name: "Recent sessions" })).getAllByRole("button"),
    ).toHaveLength(5)
    expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(5)
    expect(buttons().slice(6)).toEqual([
      "Open Runbook…Choose a runbook file or its folder, or press Ctrl+O",
      "Open from URL…Paste a GitHub or GitLab URL to a runbook",
      "Install the runbooks command",
    ])
    const section = container.querySelector("section")
    expect([...(section?.children ?? [])].map((part) => part.textContent).slice(3)).toEqual([
      expect.stringContaining("Open Runbook…"),
      "Or drop a runbook file or its folder onto this window.",
      "Install the runbooks command to open runbooks from your terminal.",
      "Runbooks v0.34.0",
    ])
    expect(screen.queryByText("Drag & drop")).toBeNull()
  })

  it("asks for the Sessions dialog on All sessions…", async () => {
    const { asked } = await returning()
    fireEvent.click(screen.getByRole("button", { name: "All sessions…" }))
    expect(asked.toSwitch).toBe(1)
  })

  it("keeps every button in the Tab order while a session opens, and none does anything", async () => {
    const resumed = later()
    const main = mainListing(
      () => listed(several[0], several[1]),
      undefined,
      (tag) => (tag === "ResumeSession" ? resumed.promise : undefined),
    )
    const { asked } = drawn(main)
    const row = await screen.findByRole("button", { name: /session-1/ })
    row.focus()
    fireEvent.click(row)
    const all = screen.getAllByRole("button")
    expect(all.map((button) => button.getAttribute("aria-disabled"))).toEqual(all.map(() => "true"))
    expect(all.filter((button) => button.hasAttribute("disabled"))).toEqual([])
    expect(document.activeElement).toBe(row)
    for (const button of all) fireEvent.click(button)
    await act(() => Bun.sleep(10))
    expect(asked.toSwitch).toBe(0)
    expect(main.asked.map(({ tag }) => tag).filter((tag) => tag !== "ListSavedSessions")).toEqual([
      "ResumeSession",
    ])
    await act(async () => {
      resumed.answer({ _tag: "SessionOpen" })
      await Bun.sleep(10)
    })
    expect(all.map((button) => button.getAttribute("aria-disabled"))).toEqual(
      all.map(() => "false"),
    )
    expect(screen.getByRole("alert").textContent).toContain("An agent has session-1 open")
    expect(document.activeElement).toBe(row)
    expect(fireEvent.keyDown(row, { key: "Enter", repeat: true })).toBe(false)
  })
})

describe("the welcome screen's wait for its sessions", () => {
  const titled = () => listed(saved({ title: "Launch a new service" }))
  const plain = () => listed(saved())

  it("shows nothing until the list is there, and then every button at once", async () => {
    jest.useFakeTimers()
    const list = later()
    const { container } = drawn(mainListing(() => list.promise, titled))
    await pass(999)
    expect(container.textContent).toBe("")
    list.answer(plain())
    await pass(1)
    await pass(10)
    expect(headings()).toEqual(["Recent sessions", "Open a runbook"])
    expect(buttons()).toHaveLength(5)
  })

  it.each([
    ["never answer", () => new Promise(() => {})],
    ["answer without one", plain],
    ["fail", () => fails({ _tag: "SessionsUnreadable", message: "Locked." })],
  ])("shows the folders' names when the titles %s", async (_, details) => {
    jest.useFakeTimers()
    drawn(mainListing(plain, details))
    await pass(1100)
    expect(screen.getByRole("button", { name: /brave-badger/ }).textContent).toStartWith("deploy")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("waits a second for the titles, then draws the folders' names, which the titles replace", async () => {
    jest.useFakeTimers()
    const details = later()
    const { container } = drawn(mainListing(plain, () => details.promise))
    await pass(999)
    expect(container.textContent).toBe("")
    await pass(1)
    const row = screen.getByRole("button", { name: /brave-badger/ })
    expect(row.textContent).toStartWith("deploy")
    details.answer(titled())
    await pass(10)
    expect(screen.getByRole("button", { name: /brave-badger/ })).toBe(row)
    expect(row.textContent).toStartWith("Launch a new service")
  })

  it("shows the first-time form after a second with no list, and the list when it comes, leaving the focus", async () => {
    jest.useFakeTimers()
    const list = later()
    const { container } = drawn(mainListing(() => list.promise, titled))
    await pass(999)
    expect(container.textContent).toBe("")
    await pass(1)
    expect(headings()).toEqual(["Open a runbook to get started."])
    const open = screen.getByRole("button", { name: /^Open Runbook/ })
    open.focus()
    list.answer(plain())
    await pass(10)
    expect(headings()).toEqual(["Recent sessions", "Open a runbook"])
    expect(screen.getByRole("button", { name: /brave-badger/ }).textContent).toStartWith(
      "Launch a new service",
    )
    expect(document.activeElement).toBe(open)
  })
})
