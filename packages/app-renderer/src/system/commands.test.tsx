import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

// The system package's palette commands (commands.ts) in the window
// (app.tsx), over a main with no runbook open that records each app command
// the window sends (`SendAppCommand`).
const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
})

const welcomeMain = () =>
  fakeMain(
    (tag) => (tag === "ListSessions" ? [] : undefined),
    new Set(["Events", "WatchSettings", "WatchWindowCommands"]),
  )

/** The window over `main`, with no runbook open, and the palette open. */
async function paletteOver(main: FakeMain) {
  const user = userEvent.setup()
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  render(<App engine={engine} commands={makeWindowCommands(engine)} />)
  await screen.findByRole("heading", { name: "Open a runbook to get started." })
  await user.keyboard("{Control>}k{/Control}")
  return user
}

/** The rows of the palette's group `heading`, as their text says them. */
const groupRows = (heading: string) => {
  const palette = screen.getByRole("dialog", { name: "Command Palette" })
  const group = [...palette.querySelectorAll("[cmdk-group]")].find(
    (each) => each.querySelector("[cmdk-group-heading]")?.textContent === heading,
  )
  return group === undefined
    ? []
    : within(group as HTMLElement)
        .queryAllByRole("option")
        .map((option) => option.textContent)
}

/** The app commands the window sent main, in order. */
const sent = (main: FakeMain) =>
  main.asked.flatMap(({ tag, payload }) =>
    tag === "SendAppCommand" ? [(payload as { readonly command: string }).command] : [],
  )

const palette = () => screen.queryByRole("dialog", { name: "Command Palette" })

describe("the palette's commands that main runs", () => {
  it("list Open Runbook… under Runbook with its shortcut, which asks main for a runbook as File > Open Runbook… does", async () => {
    const main = welcomeMain()
    const user = await paletteOver(main)
    expect(groupRows("Runbook")).toEqual(["Open Runbook…Ctrl+O"])
    await user.keyboard("folder{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(sent(main)).toEqual(["openRunbook"]))
  })

  it("list installing and uninstalling the runbooks command under Command line, each sent to main as the menu's item", async () => {
    const main = welcomeMain()
    const user = await paletteOver(main)
    expect(groupRows("Command line")).toEqual([
      "Install 'runbooks' command in PATH",
      "Uninstall 'runbooks' command from PATH",
    ])
    await user.keyboard("install 'runbooks'{Enter}")
    await waitFor(() => expect(sent(main)).toEqual(["installCli"]))
    await user.keyboard("{Control>}k{/Control}")
    await user.keyboard("uninstall{Enter}")
    await waitFor(() => expect(sent(main)).toEqual(["installCli", "uninstallCli"]))
  })
})
