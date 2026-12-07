import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "../engine.ts"
import { dies, type FakeMain, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

// The window's notice that main can't read PATH again, in a jsdom page
// (testDom.ts), over the real engine client and a main at the bridge that
// streams `WatchLoginPath` when a test sends. Each value is the JSON main
// sends.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { PathNotice, pathNoticeOf, sessionDismissals } = await import("./pathNotice.tsx")
const { App } = await import("../app.tsx")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { makeDialogOpener } = await import("./customCaDialog.tsx")

const NO_PATH = "Runbooks couldn't read PATH again from your login shell: /bin/zsh printed no PATH."
const SLOW =
  "Runbooks couldn't read PATH again from your login shell: /bin/zsh didn't finish within 10 seconds."
const READ = { _tag: "Read" }
/** Each reason main gives for a read that failed (app-main's shellEnvironment.ts), after its prefix. */
const REASONS = [
  "SHELL isn't set, so there's no login shell to read PATH from.",
  "Couldn't run /bin/zsh: spawn /bin/zsh ENOENT",
  "/bin/zsh printed no PATH.",
  "/bin/zsh didn't finish within 10 seconds.",
  "/bin/zsh printed more than 1048576 bytes, the most a read of PATH takes.",
].map((why) => `Runbooks couldn't read PATH again from your login shell: ${why}`)
/** What the notice says a read needs, true whichever reason it failed for. */
const NEEDS =
  "To read PATH again, SHELL must name a login shell that is installed, and in a terminal $SHELL -ilc env must finish soon and print your environment, PATH among it, without much else: the reason above says which of these failed."

const failure = (n: number, message = NO_PATH) => ({ _tag: "NotRead", failure: n, message })

let scope: Scope.Closeable | undefined
afterEach(async () => {
  cleanup()
  window.sessionStorage.clear()
  if (scope !== undefined) await Effect.runPromise(Scope.close(scope, Exit.void))
  scope = undefined
})

/** An engine client over a main that streams `streams`, and answers `ListSessions` with none. */
const engineOf = (streams: ReadonlyArray<string>) => {
  const main = fakeMain((tag) => (tag === "ListSessions" ? [] : undefined), new Set(streams))
  const opened = Effect.runSync(Scope.make())
  scope = opened
  return { main, engine: Effect.runSync(Scope.provide(makeEngineClient(main.bridge), opened)) }
}

/** The notice over a main that streams `WatchLoginPath`, once the page watches it. */
async function shown(dismissals = sessionDismissals()) {
  const { main, engine } = engineOf(["WatchLoginPath"])
  const control = pathNoticeOf(engine, dismissals)
  render(<PathNotice control={control} />)
  await waitFor(() => expect(main.asked.map(({ tag }) => tag)).toEqual(["WatchLoginPath"]))
  return { main, control }
}

/** Main streams `values` down `WatchLoginPath`, and the page takes them in. */
const streamed = (main: FakeMain, ...values: ReadonlyArray<unknown>) =>
  act(async () => {
    main.stream("WatchLoginPath", values)
    await Bun.sleep(10)
  })

const notice = () => screen.queryByRole("status", { name: "PATH wasn't read again" })

const dismiss = () =>
  userEvent.setup().click(within(notice()!).getByRole("button", { name: "Dismiss" }))

describe("the notice that main can't read PATH again", () => {
  it("shows nothing while the reads end well, and once one fails says what failed, that the PATH from before is kept, and what to do", async () => {
    const { main } = await shown()
    await streamed(main, READ)
    expect(notice()).toBeNull()
    await streamed(main, failure(1))
    const shownNotice = notice()
    expect(shownNotice).not.toBeNull()
    expect(shownNotice?.textContent).toContain(NO_PATH)
    expect(shownNotice?.textContent).toContain(
      "Runbooks keeps the PATH it had, so scripts and checks may not find a tool installed since.",
    )
    expect(shownNotice?.textContent).toContain(NEEDS)
    expect(shownNotice?.textContent).toContain(
      "Runbooks reads PATH again each time its window comes to the front, and before each Prerequisites check.",
    )
  })

  it("says under each reason main gives what a read needs, and nothing else", async () => {
    const { main } = await shown()
    for (const reason of REASONS) {
      await streamed(main, failure(1, reason))
      const paragraphs = [...(notice()?.querySelectorAll("p") ?? [])].map((p) => p.textContent)
      // Only the title, main's reason and the one footer: a fix for one reason would be
      // wrong for another (SHELL unset or missing has no file to edit).
      expect(paragraphs).toEqual([
        "PATH wasn't read again",
        reason,
        `Runbooks keeps the PATH it had, so scripts and checks may not find a tool installed since. ${NEEDS} Runbooks reads PATH again each time its window comes to the front, and before each Prerequisites check.`,
      ])
    }
  })

  it("says the latest why while the reads fail, and is gone once one ends well", async () => {
    const { main } = await shown()
    await streamed(main, failure(1))
    await streamed(main, failure(1, SLOW))
    expect(notice()?.textContent).toContain(SLOW)
    expect(notice()?.textContent).not.toContain(NO_PATH)
    await streamed(main, READ)
    expect(notice()).toBeNull()
  })

  it("shows once for each failure: one dismissed stays hidden while reads fail again, another way too, and a new failure shows again", async () => {
    const { main } = await shown()
    await streamed(main, failure(1))
    await dismiss()
    await waitFor(() => expect(notice()).toBeNull())
    // Each switch back to the app while the shell still fails.
    await streamed(main, failure(1, SLOW))
    await streamed(main, failure(1))
    expect(notice()).toBeNull()
    await streamed(main, READ, failure(2))
    expect(notice()?.textContent).toContain(NO_PATH)
  })

  it("keeps the failure dismissed for the window's life, so the page reloaded doesn't show it again", async () => {
    const first = await shown()
    await streamed(first.main, failure(3))
    await dismiss()
    await waitFor(() => expect(notice()).toBeNull())
    expect(window.sessionStorage.getItem("runbooks.pathNotice.dismissed")).toBe("3")
    cleanup()

    // The page again, as a reload makes it: main still says failure 3.
    const again = await shown()
    await streamed(again.main, failure(3))
    expect(notice()).toBeNull()
    await streamed(again.main, READ, failure(4))
    expect(notice()).not.toBeNull()
  })

  it("keeps a dismissal in the page's memory when its session storage can't be used", async () => {
    const storage = Object.getOwnPropertyDescriptor(window, "sessionStorage")
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get: () => {
        throw new Error("The page may not use storage.")
      },
    })
    try {
      const { main } = await shown()
      await streamed(main, failure(1))
      await dismiss()
      await waitFor(() => expect(notice()).toBeNull())
      await streamed(main, failure(1, SLOW))
      expect(notice()).toBeNull()
    } finally {
      if (storage === undefined) Reflect.deleteProperty(window, "sessionStorage")
      else Object.defineProperty(window, "sessionStorage", storage)
    }
  })

  it("keeps what it shows when the watch fails", async () => {
    const { main } = await shown()
    await streamed(main, failure(1))
    await act(async () => {
      main.end("WatchLoginPath", dies({ name: "Error", message: "main went away" }))
      await Bun.sleep(10)
    })
    expect(notice()?.textContent).toContain(NO_PATH)
  })

  it("stops watching once the page lets go of it", async () => {
    const { main } = await shown()
    cleanup()
    await waitFor(() => expect(main.interrupted).toEqual(["WatchLoginPath"]))
  })
})

describe("the window's PATH notice", () => {
  it("shows at the top of the welcome screen while main can't read PATH again", async () => {
    const { main, engine } = engineOf([
      "Events",
      "WatchSettings",
      "WatchAgentListener",
      "WatchWindowCommands",
      "WatchLoginPath",
    ])
    const commands = makeWindowCommands(
      engine,
      pageSources({
        customCa: makeDialogOpener(),
        agentAccess: agentAccessOf(engine),
        version: "0.31.0",
      }),
    )
    render(<App engine={engine} commands={commands} version="0.31.0" />)
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    await waitFor(() => expect(main.asked.map(({ tag }) => tag)).toContain("WatchLoginPath"))
    await streamed(main, failure(1))
    const pane = screen.getByRole("main")
    expect(within(pane).getByRole("status", { name: "PATH wasn't read again" })).toBeDefined()
    await streamed(main, READ)
    expect(notice()).toBeNull()
  })
})
