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

/**
 * The welcome over a main that gives `answer` to SendAppCommand, and what
 * `installed` gives to each InstallCli.
 */
const welcome = (answer: unknown = null, installed: () => unknown = () => null) => {
  openedFromUrl = 0
  const main = fakeMain((tag) =>
    tag === "SendAppCommand" ? answer : tag === "InstallCli" ? installed() : undefined,
  )
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
  render(<Welcome engine={engine} openFromUrl={() => openedFromUrl++} version="0.31.0" />)
  return main
}

/** Waits a turn at a time until `holds`, as main's answers arrive on later turns. */
const until = async (holds: () => boolean) => {
  for (let i = 0; i < 200 && !holds(); i++) await act(() => Bun.sleep(5))
  if (!holds()) throw new Error("It did not happen within a second.")
}

const sent = (main: ReturnType<typeof fakeMain>) =>
  main.asked.filter(({ tag }) => tag === "SendAppCommand").map(({ payload }) => payload)

const installs = (main: ReturnType<typeof fakeMain>) =>
  main.asked.filter(({ tag }) => tag === "InstallCli").length

/** The development build's reason, as main gives it (cliInstall.ts). */
const DEVELOPMENT_BUILD =
  "The 'runbooks' command can only be installed from an installed copy of Runbooks, not a development build."

const installButton = () => screen.getByRole("button", { name: /^Install command line tool/ })

describe("the welcome screen's buttons", () => {
  it("Open Runbook asks main to run the menu's action, and Install command line tool asks main to install, saying nothing once it has", async () => {
    const user = userEvent.setup()
    const main = welcome()
    await user.click(screen.getByRole("button", { name: /^Open Runbook/ }))
    await user.click(installButton())
    await until(() => sent(main).length === 1 && installs(main) === 1)
    await until(() => !installButton().hasAttribute("disabled"))
    expect(sent(main)).toEqual([{ command: "openRunbook" }])
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says under Install command line tool, as an alert, why main couldn't install, and offers it again", async () => {
    const user = userEvent.setup()
    const failed = fails({ _tag: "CliInstallError", message: DEVELOPMENT_BUILD })
    let answer: (value: unknown) => void = () => {}
    const answers = [
      failed,
      new Promise((resolve) => {
        answer = resolve
      }),
    ]
    const main = welcome(null, () => answers.shift())
    await user.click(installButton())
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(DEVELOPMENT_BUILD)
    expect(installButton()).toHaveProperty("disabled", false)
    expect(sent(main)).toEqual([])
    // A second click asks again, and clears what the first said until main answers.
    await user.click(installButton())
    await until(() => installs(main) === 2)
    expect(screen.queryByRole("alert")).toBeNull()
    answer(failed)
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(DEVELOPMENT_BUILD)
  })

  it("waits for main's answer: Install command line tool is disabled until it comes", async () => {
    const user = userEvent.setup()
    let answer: (value: unknown) => void = () => {}
    const main = welcome(
      null,
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    await user.click(installButton())
    await until(() => installs(main) === 1)
    expect(installButton()).toHaveProperty("disabled", true)
    await user.click(installButton())
    answer(null)
    await until(() => !installButton().hasAttribute("disabled"))
    expect(installs(main)).toBe(1)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says under Install command line tool when the engine did not take it", async () => {
    const user = userEvent.setup()
    welcome(null, () =>
      fails({ _tag: "Forbidden", command: "InstallCli", origin: "agent", reason: "personOnly" }),
    )
    await user.click(installButton())
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(
      "The engine doesn't take InstallCli from this window, so nothing was installed.",
    )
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

  it("says under Open Runbook when the engine did not take its command, and still offers it", async () => {
    const user = userEvent.setup()
    welcome(
      fails({
        _tag: "Forbidden",
        command: "SendAppCommand",
        origin: "agent",
        reason: "personOnly",
      }),
    )
    const open = screen.getByRole("button", { name: /^Open Runbook/ })
    await user.click(open)
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(
      "The engine doesn't take SendAppCommand from this window, so nothing was asked of Runbooks.",
    )
    expect(open).toHaveProperty("disabled", false)
  })
})
