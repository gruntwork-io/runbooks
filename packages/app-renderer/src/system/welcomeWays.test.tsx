import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { Welcome } = await import("../welcome.tsx")
const { makeSessionRequests } = await import("../sessions/requests.ts")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  // React's queued updates (an answer's alert) run while the page is there, not after afterAll takes `window`.
  await act(() => Bun.sleep(0))
  cleanup()
  for (const scope of scopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void))
})

let openedFromUrl = 0

const welcome = async (answer: unknown = null, installed: () => unknown = () => null) => {
  openedFromUrl = 0
  const main = fakeMain((tag) => {
    if (tag === "ListSavedSessions") return { sessions: [], more: false }
    return tag === "SendAppCommand" ? answer : tag === "InstallCli" ? installed() : undefined
  })
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
  render(
    <Welcome
      engine={engine}
      requests={makeSessionRequests()}
      openFromUrl={() => openedFromUrl++}
      onOpened={() => {}}
      version="0.31.0"
    />,
  )
  await screen.findByRole("heading", { name: "Open a runbook to get started." })
  return main
}

const until = async (holds: () => boolean) => {
  for (let i = 0; i < 200 && !holds(); i++) await act(() => Bun.sleep(5))
  if (!holds()) throw new Error("It did not happen within a second.")
}

const sent = (main: ReturnType<typeof fakeMain>) =>
  main.asked.filter(({ tag }) => tag === "SendAppCommand").map(({ payload }) => payload)

const installs = (main: ReturnType<typeof fakeMain>) =>
  main.asked.filter(({ tag }) => tag === "InstallCli").length

const DEVELOPMENT_BUILD =
  "The 'runbooks' command can only be installed from an installed copy of Runbooks, not a development build."

const installButton = () => screen.getByRole("button", { name: /^Install the runbooks command/ })

describe("the welcome screen's buttons", () => {
  it("Open Runbook asks main to run the menu's action, and Install the runbooks command asks main to install, saying nothing once it has", async () => {
    const user = userEvent.setup()
    const main = await welcome()
    await user.click(screen.getByRole("button", { name: /^Open Runbook/ }))
    await user.click(installButton())
    await until(() => sent(main).length === 1 && installs(main) === 1)
    await until(() => installButton().getAttribute("aria-disabled") === "false")
    expect(sent(main)).toEqual([{ command: "openRunbook" }])
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says under Install the runbooks command, as an alert, why main couldn't install, and offers it again", async () => {
    const user = userEvent.setup()
    const failed = fails({ _tag: "CliInstallError", message: DEVELOPMENT_BUILD })
    let answer: (value: unknown) => void = () => {}
    const answers = [
      failed,
      new Promise((resolve) => {
        answer = resolve
      }),
    ]
    const main = await welcome(null, () => answers.shift())
    await user.click(installButton())
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(DEVELOPMENT_BUILD)
    expect(installButton().getAttribute("aria-disabled")).toBe("false")
    expect(sent(main)).toEqual([])
    await user.click(installButton())
    await until(() => installs(main) === 2)
    expect(screen.queryByRole("alert")).toBeNull()
    answer(failed)
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(DEVELOPMENT_BUILD)
  })

  it("waits for main's answer: Install the runbooks command is disabled until it comes, with a spinner only meanwhile", async () => {
    const user = userEvent.setup()
    const marks = () => installButton().querySelectorAll(".welcome-way-title svg").length
    let answer: (value: unknown) => void = () => {}
    const main = await welcome(
      null,
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    expect(marks()).toBe(0)
    await user.click(installButton())
    await until(() => installs(main) === 1)
    expect(installButton().getAttribute("aria-disabled")).toBe("true")
    expect(marks()).toBe(1)
    await user.click(installButton())
    answer(null)
    await until(() => installButton().getAttribute("aria-disabled") === "false")
    expect(marks()).toBe(0)
    expect(installs(main)).toBe(1)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says under Install the runbooks command when the engine did not take it", async () => {
    const user = userEvent.setup()
    await welcome(null, () =>
      fails({ _tag: "Forbidden", command: "InstallCli", origin: "agent", reason: "personOnly" }),
    )
    await user.click(installButton())
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(
      "Runbooks can't do that from this window, so nothing was installed. This is a fault in Runbooks: please report it. Details: InstallCli",
    )
  })

  it("Open from URL, after Open Runbook, opens the window's dialog for a link, and asks main nothing", async () => {
    const user = userEvent.setup()
    const main = await welcome()
    const ways = screen.getAllByRole("button").map((button) => button.textContent)
    expect(ways.slice(0, 2)).toEqual([
      "Open Runbook…Choose a runbook file or its folder, or press Ctrl+O",
      "Open from URL…Paste a GitHub or GitLab URL to a runbook",
    ])
    await user.click(screen.getByRole("button", { name: /^Open from URL/ }))
    expect(openedFromUrl).toBe(1)
    await act(() => Bun.sleep(10))
    expect(main.asked.filter(({ tag }) => tag === "SendAppCommand")).toEqual([])
  })

  it("says under Open Runbook when the engine did not take its command, and still offers it", async () => {
    const user = userEvent.setup()
    await welcome(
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
      "Runbooks can't do that from this window, so nothing was asked of Runbooks. This is a fault in Runbooks: please report it. Details: SendAppCommand",
    )
    expect(open.getAttribute("aria-disabled")).toBe("false")
  })
})
