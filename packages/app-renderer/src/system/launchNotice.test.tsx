import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { StrictMode } from "react"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

// What the window says of the runbook the app's own launch named when it
// did not open (`TakeLaunchNotice`), in a jsdom page (testDom.ts), over the
// real engine client and a main at the bridge that answers it. Each value
// is the JSON main sends.
const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { App } = await import("../app.tsx")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { makeDialogOpener } = await import("./customCaDialog.tsx")

/** As main keeps it for a path with nothing there (packages/app-main/src/launch.ts `noticeOf`). */
const MISSING = {
  type: "error",
  message: "Runbooks could not open /work/missing",
  detail: "There is no file or folder there.",
}

let scope: Scope.Closeable | undefined
afterEach(async () => {
  cleanup()
  if (scope !== undefined) await Effect.runPromise(Scope.close(scope, Exit.void))
  scope = undefined
})

/** The window, drawn as main.tsx draws it, over a main with no session open that answers `TakeLaunchNotice` with `notice`. */
async function launched(notice: unknown) {
  const main = fakeMain(
    (tag) => (tag === "ListSessions" ? [] : tag === "TakeLaunchNotice" ? notice : undefined),
    new Set(["Events", "WatchSettings", "WatchAgentListener", "WatchWindowCommands"]),
  )
  const opened = Effect.runSync(Scope.make())
  scope = opened
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), opened))
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  render(
    <StrictMode>
      <App engine={engine} commands={commands} version="0.31.0" />
    </StrictMode>,
  )
  await screen.findByRole("heading", { name: "Open a runbook to get started." })
  return main
}

const taken = (main: ReturnType<typeof fakeMain>) =>
  main.asked.filter(({ tag }) => tag === "TakeLaunchNotice").length

describe("why the runbook the app's launch named did not open", () => {
  it("shows at the top of the welcome screen, in main's words for a later launch's box, until the person dismisses it", async () => {
    const main = await launched(MISSING)
    const notice = await within(screen.getByRole("main")).findByRole("alert", {
      name: "Runbooks could not open /work/missing",
    })
    expect(notice.textContent).toContain("There is no file or folder there.")
    // React draws the window twice in development: main is asked once, as a second ask gets none.
    expect(taken(main)).toBe(1)
    await userEvent.setup().click(within(notice).getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says each line of main's detail on a line of its own", async () => {
    await launched({
      ...MISSING,
      message: "Runbooks could not open /work/refused.mdx",
      detail: "/work/refused.mdx:3:1: one\n/work/refused.mdx:5:1: two\n…and 2 more.",
    })
    const notice = await screen.findByRole("alert", {
      name: "Runbooks could not open /work/refused.mdx",
    })
    expect([...notice.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
      "Runbooks could not open /work/refused.mdx",
      "/work/refused.mdx:3:1: one",
      "/work/refused.mdx:5:1: two",
      "…and 2 more.",
    ])
  })

  it("shows nothing when the launch's runbook opened, or the launch named none", async () => {
    const main = await launched(null)
    await waitFor(() => expect(taken(main)).toBe(1))
    expect(screen.queryByRole("alert")).toBeNull()
  })
})
