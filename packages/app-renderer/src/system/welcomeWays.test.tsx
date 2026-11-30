import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

// The welcome screen's buttons over a main that answers as the test says,
// in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { Welcome } = await import("../welcome.tsx")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  // React's updates still queued (an answer's alert) run while the page is
  // there: after the last test, afterAll takes `window` away.
  await act(() => Bun.sleep(0))
  cleanup()
  for (const scope of scopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void))
})

/** How many times the welcome opened the Open from URL dialog. */
let openedFromUrl = 0

/** The welcome over a main that gives `answer` to SendAppCommand. */
const welcome = (answer: unknown = null) => {
  openedFromUrl = 0
  const main = fakeMain((tag) => (tag === "SendAppCommand" ? answer : undefined))
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
  render(<Welcome engine={engine} openFromUrl={() => openedFromUrl++} />)
  return main
}

/** Waits a turn at a time until `holds`, as main's answers arrive on later turns. */
const until = async (holds: () => boolean) => {
  for (let i = 0; i < 200 && !holds(); i++) await act(() => Bun.sleep(5))
  if (!holds()) throw new Error("It did not happen within a second.")
}

const sent = (main: ReturnType<typeof fakeMain>) =>
  main.asked.filter(({ tag }) => tag === "SendAppCommand").map(({ payload }) => payload)

describe("the welcome screen's buttons", () => {
  it("Open Runbook and Install command line tool ask main to run the menu's actions", async () => {
    const user = userEvent.setup()
    const main = welcome()
    await user.click(screen.getByRole("button", { name: /^Open Runbook/ }))
    await user.click(screen.getByRole("button", { name: /^Install command line tool/ }))
    await until(() => sent(main).length === 2)
    expect(sent(main)).toEqual([{ command: "openRunbook" }, { command: "installCli" }])
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("Open from URL, after Open Runbook, opens the window's dialog for a link, and asks main nothing", async () => {
    const user = userEvent.setup()
    const main = welcome()
    const ways = screen.getAllByRole("button").map((button) => button.textContent)
    expect(ways.slice(0, 2)).toEqual([
      "Open RunbookBrowse for a runbook file or directory, or press ⌘O",
      "Open from URLPaste a GitHub or GitLab URL to a runbook",
    ])
    await user.click(screen.getByRole("button", { name: /^Open from URL/ }))
    expect(openedFromUrl).toBe(1)
    await act(() => Bun.sleep(10))
    expect(main.asked.filter(({ tag }) => tag === "SendAppCommand")).toEqual([])
  })

  it("says under a button when the engine did not take its command, and still offers it", async () => {
    const user = userEvent.setup()
    welcome(
      fails({
        _tag: "Forbidden",
        command: "SendAppCommand",
        origin: "agent",
        reason: "personOnly",
      }),
    )
    const install = screen.getByRole("button", { name: /^Install command line tool/ })
    await user.click(install)
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(
      "The engine doesn't take SendAppCommand from this window, so nothing was asked of Runbooks.",
    )
    expect(install).toHaveProperty("disabled", false)
  })
})
