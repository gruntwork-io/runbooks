import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { type EngineClient, SessionId, SessionSummary, SessionView } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain, type FakeMain } from "../fakeMain.ts"
import { type Following, FollowingContext } from "../following.ts"
import { type Live, makeLiveStore, type Opened } from "../live.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_NEXT_FILES } from "../nextFiles.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { makeSettingsStore } from "../settings.ts"
import { makeTrustingStore } from "../trust.ts"
import type { SessionRequests } from "./requests.ts"
import { installDom } from "../testDom.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { SessionBar } = await import("./sessionBar.tsx")
const { makeSessionRequests } = await import("./requests.ts")
const { act, cleanup, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

// The open session's bar, over a main that answers the engine's commands
// as JSON, and the session as the window follows it (`live`).

const SESSION = Schema.decodeSync(SessionId)("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")
const summary = Schema.decodeUnknownSync(SessionSummary)({
  session: SESSION,
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  blocks: 0,
  openedBy: "person",
})

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const clientOf = async (main: FakeMain): Promise<EngineClient> => {
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  return Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
}

/** The bar over `main`, the window following a session it shows as `live`, with its own requests. */
const barOf = async (main: FakeMain, live: Partial<Live> = {}) => {
  const store = makeLiveStore()
  store.set({ blocks: new Map(), ...live })
  const following: Following = {
    live: store,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    act: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
  }
  const engine = await clientOf(main)
  const requests = makeSessionRequests()
  const shown = render(
    <FollowingContext value={following}>
      <SessionBar engine={engine} session={summary} requests={requests} />
    </FollowingContext>,
  )
  return { store, shown, requests }
}

/** A main that answers each `RenameSession` with `answer`, and nothing else. */
const renaming = (answer: (name: string) => unknown = (name) => ({ _tag: "Renamed", name })) =>
  fakeMain((tag, payload) =>
    tag === "RenameSession" ? answer((payload as { name: string }).name) : undefined,
  )

const renames = (main: FakeMain) =>
  main.asked.filter(({ tag }) => tag === "RenameSession").map(({ payload }) => payload)

const field = () => screen.getByRole("textbox", { name: "Session name" })
const nameButton = () => screen.getByTestId("session-name")

/** `opened` as the engine sends it in a session's view. */
const openedFrom = (fields: Record<string, unknown>): Opened => {
  const view = Schema.decodeUnknownSync(Schema.toCodecJson(SessionView))({
    session: SESSION,
    name: "brave-badger",
    path: summary.path,
    trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
    blocks: [],
    shown: [],
    warnings: [],
    ...fields,
  })
  return {
    ...(view.resumed === undefined ? {} : { resumed: view.resumed }),
    ...(view.previousFinished === undefined ? {} : { previousFinished: view.previousFinished }),
    ...(view.finished === undefined ? {} : { finished: view.finished }),
  }
}

describe("the session's name", () => {
  it("shows the name the window opened with, then the engine's, and titles the window with it", async () => {
    document.title = "Runbooks"
    const { store, shown } = await barOf(renaming())
    expect(nameButton().textContent).toBe("brave-badger")
    expect(nameButton().getAttribute("aria-label")).toBe("Rename session brave-badger")
    expect(document.title).toBe("brave-badger - Gruntwork Runbooks")
    act(() => store.set({ blocks: new Map(), name: "prod-deploy" }))
    expect(nameButton().textContent).toBe("prod-deploy")
    expect(document.title).toBe("prod-deploy - Gruntwork Runbooks")
    shown.unmount()
    expect(document.title).toBe("Runbooks")
  })

  it("turns into a field on a click, lowercases what is typed, and refuses a name it can check without asking", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await user.click(nameButton())
    expect(document.activeElement).toBe(field())
    // Typed over the selected name.
    await user.keyboard("Prod Deploy")
    expect(field()).toHaveProperty("value", "prod deploy")
    await user.keyboard("{Enter}")
    expect(screen.getByRole("alert").textContent).toBe(
      "Use lowercase letters, digits and hyphens, with a letter or digit at each end and no two hyphens in a row.",
    )
    expect(field().getAttribute("aria-invalid")).toBe("true")
    expect(renames(main)).toEqual([])
    // Typing again clears what was refused.
    await user.keyboard("{Backspace}")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("asks the engine to rename the session on Enter, and closes the field once it did", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await user.click(nameButton())
    await user.keyboard("prod-deploy{Enter}")
    expect(await screen.findByTestId("session-name")).toBeDefined()
    expect(renames(main)).toEqual([{ session: SESSION, name: "prod-deploy" }])
  })

  it("keeps the name on Escape, on a click elsewhere, and on Enter with the name unchanged, asking nothing", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await user.click(nameButton())
    await user.keyboard("other{Escape}")
    expect(nameButton().textContent).toBe("brave-badger")
    await user.click(nameButton())
    await user.keyboard("other")
    await user.click(document.body)
    expect(nameButton().textContent).toBe("brave-badger")
    await user.click(nameButton())
    await user.keyboard("{Enter}")
    expect(nameButton().textContent).toBe("brave-badger")
    expect(renames(main)).toEqual([])
  })

  it("says why the engine refused a name, and keeps the field open with it", async () => {
    const user = userEvent.setup()
    const answers: Record<string, unknown> = {
      "prod-deploy": { _tag: "NameTaken" },
      "x-y": { _tag: "NameInvalid", problem: "The engine's own reason." },
      gone: fails({ _tag: "UnknownSession", session: SESSION }),
    }
    await barOf(
      renaming((name) => answers[name]),
      { name: "brave-badger" },
    )
    await user.click(nameButton())
    for (const [name, said] of [
      ["prod-deploy", "Another session is already named prod-deploy."],
      ["x-y", "The engine's own reason."],
      ["gone", "This runbook's session closed, so the session keeps its name."],
    ] as const) {
      await user.clear(field())
      await user.keyboard(`${name}{Enter}`)
      expect((await screen.findByRole("alert")).textContent).toBe(said)
      expect(document.activeElement).toBe(field())
    }
  })

  it("takes the focus back to say why the engine refused a name, after a click elsewhere while it asked", async () => {
    const user = userEvent.setup()
    let answer: (value: unknown) => void = () => {}
    await barOf(
      renaming(
        () =>
          new Promise((resolve) => {
            answer = resolve
          }),
      ),
      { name: "brave-badger" },
    )
    await user.click(nameButton())
    await user.keyboard("prod-deploy{Enter}")
    // Saving: a click elsewhere neither closes the field nor keeps the focus in it.
    await user.click(document.body)
    expect(document.activeElement).not.toBe(field())
    await act(async () => answer({ _tag: "NameTaken" }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Another session is already named prod-deploy.",
    )
    expect(document.activeElement).toBe(field())
  })

  it("turns into a field, focused, when its window's menu asks, and only while a session is open", async () => {
    const { shown, requests } = await barOf(renaming(), { name: "brave-badger" })
    // Another window's Rename Session… is not this one's.
    act(() => makeSessionRequests().renameSession())
    expect(screen.queryByRole("textbox")).toBeNull()
    act(() => requests.renameSession())
    expect(document.activeElement).toBe(field())
    expect(field()).toHaveProperty("value", "brave-badger")
    shown.unmount()
    // No session's bar is listening: nothing happens.
    act(() => requests.renameSession())
    expect(screen.queryByRole("textbox")).toBeNull()
  })
})

describe("the notice of how the session opened", () => {
  const notice = () => screen.queryByRole("status")

  it("says the engine resumed a session, when it was last used and finished, and what it did not take back", async () => {
    const lastUsed = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
    await barOf(renaming(), {
      name: "brave-badger",
      opened: openedFrom({
        resumed: {
          lastUsed,
          problems: [
            { _tag: "RunbookChanged", blocks: ["greet", "deploy"] },
            { _tag: "OlderVersion", version: 1, blocks: ["greet"] },
            { _tag: "NewerVersion", version: 9, blocks: ["login"] },
            { _tag: "Unreadable", blocks: ["form", "login", "deploy"] },
            { _tag: "RunbookChanged", blocks: [] },
          ],
        },
        finished: { at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), block: "done" },
      }),
    })
    expect(screen.getByText("Resumed session brave-badger")).toBeDefined()
    expect(notice()?.textContent).toContain(
      "Last used 3 hours ago. Its blocks, files and environment are as you left them. You finished this runbook in it (2 hours ago), so opening the runbook again won't resume it.",
    )
    expect(
      Array.from(
        screen.getByRole("list", { name: "Not resumed" }).querySelectorAll("li"),
        (item) => item.textContent,
      ),
    ).toEqual([
      "The runbook changed since then, so the runs of greet and deploy were not kept.",
      "An older Runbooks saved the runs of greet, so they were not kept. Their values and sign-ins were.",
      "A newer Runbooks saved what login held, which this one can't read, so they start over.",
      "What form, login, and deploy held could not be decrypted, so they start over.",
      "The runbook changed since then.",
    ])
  })

  it("names the resumed session by its name now, and says nothing of a finish or problems it does not have", async () => {
    const { store } = await barOf(renaming(), {
      name: "brave-badger",
      opened: openedFrom({ resumed: { lastUsed: new Date().toISOString(), problems: [] } }),
    })
    expect(notice()?.textContent).not.toContain("You finished")
    expect(screen.queryByRole("list")).toBeNull()
    act(() => store.set({ ...store.get(), name: "prod-deploy" }))
    expect(screen.getByText("Resumed session prod-deploy")).toBeDefined()
    expect(notice()?.textContent).toContain("Last used just now.")
  })

  it("says the runbook opened in a new session in place of a finished one, naming both", async () => {
    await barOf(renaming(), {
      name: "calm-cedar",
      opened: openedFrom({
        previousFinished: {
          at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
          name: "brave-badger",
        },
      }),
    })
    expect(screen.getByText("New session calm-cedar")).toBeDefined()
    expect(notice()?.textContent).toContain(
      "You finished this runbook in session brave-badger (2 days ago), so it opened in a new one. The finished session is still saved.",
    )
  })

  it("says a resumed session was finished when it was saved so, with no run of it since", async () => {
    await barOf(renaming(), {
      name: "brave-badger",
      opened: openedFrom({
        resumed: {
          lastUsed: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
          problems: [],
          finishedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(),
        },
      }),
    })
    expect(notice()?.textContent).toContain(
      "You finished this runbook in it (4 days ago), so opening the runbook again won't resume it.",
    )
  })

  it("starts the runbook over from a resumed session's notice, and opens the Sessions dialog from a new one's", async () => {
    const user = userEvent.setup()
    const heard: string[] = []
    const listen = ({ requests }: { readonly requests: SessionRequests }) => {
      requests.onResetSession(() => heard.push("reset"))
      requests.onSwitchSession(() => heard.push("switch"))
    }
    listen(
      await barOf(renaming(), {
        name: "brave-badger",
        opened: openedFrom({ resumed: { lastUsed: new Date().toISOString(), problems: [] } }),
      }),
    )
    expect(screen.queryByRole("button", { name: "Switch session…" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Start new session" }))
    expect(heard).toEqual(["reset"])
    cleanup()
    listen(
      await barOf(renaming(), {
        name: "calm-cedar",
        opened: openedFrom({
          previousFinished: { at: new Date().toISOString(), name: "brave-badger" },
        }),
      }),
    )
    expect(screen.queryByRole("button", { name: "Start new session" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Switch session…" }))
    expect(heard).toEqual(["reset", "switch"])
  })

  it("goes when dismissed, and is not there for a session that opened new, or before the window read it", async () => {
    const user = userEvent.setup()
    await barOf(renaming(), {
      opened: openedFrom({ resumed: { lastUsed: new Date().toISOString(), problems: [] } }),
    })
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(notice()).toBeNull()
    cleanup()
    await barOf(renaming(), { name: "brave-badger", opened: {} })
    expect(notice()).toBeNull()
    cleanup()
    await barOf(renaming())
    expect(notice()).toBeNull()
  })
})

describe("the copy buttons", () => {
  const FOLDER = `/data/v0/sessions/${SESSION}`
  /** The clipboard the window writes to: jsdom has none. Each write takes `answer`. */
  const clipboardOf = (answer: () => Promise<void> = () => Promise.resolve()) => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: (text: string) => {
          written.push(text)
          return answer()
        },
      },
      configurable: true,
    })
    return written
  }
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard")
  })

  /** A main that answers `GetSessionFolder` with `answer`. */
  const folderMain = (answer: unknown = { folder: FOLDER }) =>
    fakeMain((tag) => (tag === "GetSessionFolder" ? answer : undefined))
  const button = (name: string) => screen.getByRole("button", { name })
  /** What the button named `name` says: the tooltip that describes it. */
  const saying = (name: string) => {
    const tooltip = button(name).getAttribute("aria-describedby")
    return tooltip === null ? undefined : document.getElementById(tooltip)?.textContent
  }
  const says = (name: string, text: string) => waitFor(() => expect(saying(name)).toBe(text))

  it("copies the session's name, and its folder, which it asks the engine for, saying so for a moment", async () => {
    const user = userEvent.setup()
    const written = clipboardOf()
    const main = folderMain()
    await barOf(main, { name: "prod-deploy" })
    // Focused, each says what it copies.
    act(() => button("Copy session name").focus())
    await says("Copy session name", "Copy session name")
    await user.click(button("Copy session name"))
    await says("Copy session name", "Session name copied")
    expect(written).toEqual(["prod-deploy"])

    await user.click(button("Copy session directory"))
    await says("Copy session directory", "Session directory copied")
    expect(written).toEqual(["prod-deploy", FOLDER])
    expect(main.asked.filter(({ tag }) => tag === "GetSessionFolder")).toEqual([
      { tag: "GetSessionFolder", payload: { session: SESSION } },
    ])
    // Then each says nothing until asked again.
    act(() => button("Copy session directory").blur())
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull(), { timeout: 3_000 })
  })

  it("says why the folder was not copied when the session closed, writing nothing", async () => {
    const user = userEvent.setup()
    const written = clipboardOf()
    await barOf(folderMain(fails({ _tag: "UnknownSession", session: SESSION })))
    await user.click(button("Copy session directory"))
    await says(
      "Copy session directory",
      "This runbook's session closed, so the session directory was not copied.",
    )
    expect(written).toEqual([])
  })

  it("says why the clipboard did not take what it copied", async () => {
    const user = userEvent.setup()
    clipboardOf(() => Promise.reject(new Error("Write permission denied.")))
    await barOf(folderMain())
    await user.click(button("Copy session name"))
    await says("Copy session name", "The session name was not copied: Write permission denied.")
  })
})
