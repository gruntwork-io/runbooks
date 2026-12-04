import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { type EngineClient, SessionId, SessionSummary } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fails, fakeMain, type FakeMain } from "./fakeMain.ts"
import { type Following, FollowingContext } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installDom } from "./testDom.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { RunbookTitle, TitleBar } = await import("./titleBar.tsx")
const { makeSessionRequests } = await import("./sessions/requests.ts")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands } = await import("./palette/windowCommands.ts")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")
const { act, cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

// The title bar with an open runbook's part, over a main that answers the
// engine's commands as JSON, and the session as the window follows it
// (`live`).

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

/**
 * The title bar over `main`, the window following a session of the runbook
 * at `path` it shows as `live`, with its own requests.
 */
const barOf = async (main: FakeMain, live: Partial<Live> = {}, path = summary.path) => {
  const store = makeLiveStore()
  store.set({ blocks: new Map(), ...live })
  const following: Following = {
    live: store,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    act: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
    keepWidth: () => Effect.void,
  }
  const engine = await clientOf(main)
  const requests = makeSessionRequests()
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  const shown = render(
    <FollowingContext value={following}>
      <TitleBar commands={commands}>
        <RunbookTitle engine={engine} session={{ ...summary, path }} requests={requests} />
      </TitleBar>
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

describe("the title bar", () => {
  /** What the title bar shows, left to right: each control's name, and the text between them. */
  const shown = () =>
    Array.from(
      screen
        .getByRole("banner")
        .querySelectorAll(
          "[role='img'], button, [data-testid='runbook-name'], span:not([aria-hidden])",
        ),
      (each) => each.getAttribute("aria-label") ?? each.textContent,
    )

  it("shows, left to right, the logo, the runbook's name, the session's, and the Menu", async () => {
    await barOf(renaming(), { name: "brave-badger" })
    expect(shown()).toEqual([
      "Gruntwork Runbooks",
      "Copy runbook path",
      "deploy",
      "Session",
      "Copy session name",
      "Rename session brave-badger",
      "Copy session directory",
      "Menu",
    ])
  })

  it("names the runbook by its folder, which a name cut short shows whole in its tooltip, on Windows too", async () => {
    await barOf(renaming(), {}, "C:\\work\\deploy-the-vpc\\runbook.mdx")
    const name = screen.getByTestId("runbook-name")
    expect(name.textContent).toBe("deploy-the-vpc")
    expect(name.getAttribute("title")).toBe("deploy-the-vpc")
  })

  it("shows only the logo and the Menu with no runbook open", async () => {
    const engine = await clientOf(renaming())
    render(
      <TitleBar
        commands={makeWindowCommands(
          engine,
          pageSources({
            customCa: makeDialogOpener(),
            agentAccess: agentAccessOf(engine),
            version: "0.31.0",
          }),
        )}
      />,
    )
    const banner = screen.getByRole("banner")
    expect(within(banner).getByRole("img", { name: "Gruntwork Runbooks" })).toBeDefined()
    expect(
      within(banner)
        .getAllByRole("button")
        .map((each) => each.textContent),
    ).toEqual(["Menu"])
  })
})

describe("the session's name", () => {
  it("shows the name the window opened with, then the engine's, and titles the window with it", async () => {
    document.title = "Gruntwork Runbooks"
    const { store, shown } = await barOf(renaming())
    expect(nameButton().textContent).toBe("brave-badger")
    expect(nameButton().getAttribute("aria-label")).toBe("Rename session brave-badger")
    expect(document.title).toBe("brave-badger - Gruntwork Runbooks")
    act(() => store.set({ blocks: new Map(), name: "prod-deploy" }))
    expect(nameButton().textContent).toBe("prod-deploy")
    expect(document.title).toBe("prod-deploy - Gruntwork Runbooks")
    shown.unmount()
    expect(document.title).toBe("Gruntwork Runbooks")
  })

  it("says it renames the session, on hover", async () => {
    const user = userEvent.setup()
    await barOf(renaming(), { name: "brave-badger" })
    await user.hover(nameButton())
    expect((await screen.findByRole("tooltip")).textContent).toBe("Rename session")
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
    // No session's title is listening: nothing happens.
    act(() => requests.renameSession())
    expect(screen.queryByRole("textbox")).toBeNull()
  })
})

describe("the copy buttons", () => {
  const FOLDER = `/data/v1/sessions/${SESSION}`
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

  it("copies the runbook's path, saying so for a moment", async () => {
    const user = userEvent.setup()
    const written = clipboardOf()
    await barOf(folderMain())
    await user.click(button("Copy runbook path"))
    await says("Copy runbook path", "Runbook path copied")
    expect(written).toEqual(["/work/deploy/runbook.mdx"])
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
