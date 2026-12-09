import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import {
  BlockView,
  DocumentView,
  type EngineClient,
  SessionId,
  SessionSummary,
  type ShownView,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fails, fakeMain, type FakeMain } from "./fakeMain.ts"
import { type Following, FollowingContext } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installDom } from "./testDom.ts"
import { makeNotKeptStore } from "./hidden.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { RunbookTitle, TitleBar } = await import("./titleBar.tsx")
const { makeSessionRequests } = await import("./sessions/requests.ts")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands, WindowCommandsContext } = await import("./palette/windowCommands.ts")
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

const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }

/** A runbook of `blocks`, each at the top in its order, or as `children` place them. */
const documentOf = (
  blocks: ReadonlyArray<Record<string, unknown>> = [],
  children: ReadonlyArray<Record<string, unknown>> = blocks.map((block) => ({
    type: "block",
    index: block["index"],
    children: [],
  })),
) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children },
    blocks,
    warnings: [],
  })

/**
 * The title bar over `main`, the window following a session of the runbook
 * at `path`, opened as `document`, that it shows as `live`, with its own
 * requests and commands, as the window's.
 */
const barOf = async (
  main: FakeMain,
  live: Partial<Live> = {},
  { path = summary.path, document = documentOf() }: { path?: string; document?: DocumentView } = {},
) => {
  const store = makeLiveStore()
  store.set({ blocks: new Map(), ...live })
  const following: Following = {
    live: store,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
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
    <WindowCommandsContext value={commands}>
      <FollowingContext value={following}>
        <TitleBar commands={commands}>
          <RunbookTitle
            engine={engine}
            session={{ ...summary, path }}
            document={document}
            requests={requests}
          />
        </TitleBar>
      </FollowingContext>
    </WindowCommandsContext>,
  )
  return { store, shown, requests, commands }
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
    await barOf(renaming(), {}, { path: "C:\\work\\deploy-the-vpc\\runbook.mdx" })
    const name = screen.getByTestId("runbook-name")
    expect(name.textContent).toBe("deploy-the-vpc")
    expect(name.getAttribute("title")).toBe("deploy-the-vpc")
  })

  it("marks each invisible character, line break and tab in the name, where it is and in its tooltip, and draws none", async () => {
    // Right-to-left override and pop, a left-to-right isolate, a zero-width space, a newline, a tab.
    await barOf(
      renaming(),
      {},
      { path: "/work/a\u202Eb\u202C\u2066c\u200B\u200Bd\ne\tf/runbook.mdx" },
    )
    const name = screen.getByTestId("runbook-name")
    const marks = Array.from(name.querySelectorAll("mark"), (mark) => [
      mark.textContent,
      mark.getAttribute("title"),
    ])
    expect(marks).toEqual([
      ["U+202E", "An invisible character, U+202E, at column 2"],
      ["U+202C", "An invisible character, U+202C, at column 4"],
      ["U+2066", "An invisible character, U+2066, at column 5"],
      ["U+200B ×2", "2 invisible characters, each U+200B, from column 7"],
      ["U+000A", "An invisible character, U+000A, at column 10"],
      ["U+0009", "An invisible character, U+0009, at column 12"],
    ])
    expect(name.textContent).toBe("aU+202EbU+202CU+2066cU+200B ×2dU+000AeU+0009f")
    expect(name.getAttribute("title")).toBe(
      "a[U+202E]b[U+202C][U+2066]c[U+200B ×2]d[U+000A]e[U+0009]f",
    )
  })

  it("marks a run of one character once, with its count, in the tooltip and the window's title, as the name draws it", async () => {
    // Two tabs, then three zero-width spaces.
    await barOf(
      renaming(),
      { name: "brave-badger" },
      { document: { ...documentOf(), title: "a\t\tb\u200B\u200B\u200Bc" } },
    )
    const name = screen.getByTestId("runbook-name")
    expect(Array.from(name.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual([
      "U+0009 ×2",
      "U+200B ×3",
    ])
    expect(name.getAttribute("title")?.split("\n")[0]).toBe("a[U+0009 ×2]b[U+200B ×3]c")
    expect(document.title).toBe("brave-badger - a[U+0009 ×2]b[U+200B ×3]c - Gruntwork Runbooks")
  })

  it("names the runbook by its front matter's title, with its folder and path in the tooltip, as the session's runbook changes", async () => {
    const titled = (title: string) => ({ ...documentOf(), title })
    const { store } = await barOf(renaming(), {}, { document: titled("Deploy the VPC") })
    const name = screen.getByTestId("runbook-name")
    expect(name.textContent).toBe("Deploy the VPC")
    expect(name.getAttribute("title")).toBe(
      "Deploy the VPC\nFolder: deploy\nPath: /work/deploy/runbook.mdx",
    )
    // A runbook edited to a new title, or to none, as the window reads it.
    act(() => store.set({ blocks: new Map(), document: titled("Tear down the VPC") }))
    expect(name.textContent).toBe("Tear down the VPC")
    act(() => store.set({ blocks: new Map(), document: titled(" \t") }))
    expect(name.textContent).toBe("deploy")
    expect(name.getAttribute("title")).toBe("deploy")
    act(() => store.set({ blocks: new Map(), document: documentOf() }))
    expect(name.textContent).toBe("deploy")
  })

  it("marks each invisible character, line break and tab in a title, where it is and in its tooltip", async () => {
    await barOf(
      renaming(),
      {},
      {
        path: "/work/a\u200Bb/runbook.mdx",
        document: { ...documentOf(), title: "Up\u202Edown\nnext" },
      },
    )
    const name = screen.getByTestId("runbook-name")
    expect(Array.from(name.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual([
      "U+202E",
      "U+000A",
    ])
    expect(name.textContent).toBe("UpU+202EdownU+000Anext")
    expect(name.getAttribute("title")).toBe(
      "Up[U+202E]down[U+000A]next\nFolder: a[U+200B]b\nPath: /work/a[U+200B]b/runbook.mdx",
    )
  })

  it("shows no runbook name, copy button or divider for a runbook at the root with no title, as today's", async () => {
    await barOf(renaming(), { name: "brave-badger" }, { path: "/runbook.mdx" })
    expect(screen.queryByTestId("runbook-name")).toBeNull()
    expect(screen.queryByRole("button", { name: "Copy runbook path" })).toBeNull()
    expect(screen.getByRole("banner").querySelector(".title-bar-divider")).toBeNull()
    // The session's part shows as ever.
    expect(screen.getByTestId("session-name").textContent).toBe("brave-badger")
    cleanup()
    // On Windows, a drive's root names the drive, as today's.
    await barOf(renaming(), {}, { path: "C:\\runbook.mdx" })
    expect(screen.getByTestId("runbook-name").textContent).toBe("C:")
    cleanup()
    // A title names it, with no folder in its tooltip.
    await barOf(
      renaming(),
      {},
      { path: "/runbook.mdx", document: { ...documentOf(), title: "Root" } },
    )
    expect(screen.getByTestId("runbook-name").textContent).toBe("Root")
    expect(screen.getByTestId("runbook-name").getAttribute("title")).toBe(
      "Root\nPath: /runbook.mdx",
    )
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
  it("shows the name the window opened with, then the engine's, and titles the window with it and the runbook's", async () => {
    document.title = "Gruntwork Runbooks"
    const { store, shown } = await barOf(renaming())
    expect(nameButton().textContent).toBe("brave-badger")
    expect(nameButton().getAttribute("aria-label")).toBe("Rename session brave-badger")
    expect(document.title).toBe("brave-badger - deploy - Gruntwork Runbooks")
    act(() => store.set({ blocks: new Map(), name: "prod-deploy" }))
    expect(nameButton().textContent).toBe("prod-deploy")
    expect(document.title).toBe("prod-deploy - deploy - Gruntwork Runbooks")
    // The runbook named as the title bar names it: by its title, once it has one.
    act(() =>
      store.set({
        blocks: new Map(),
        name: "prod-deploy",
        document: { ...documentOf(), title: "Deploy the VPC" },
      }),
    )
    expect(document.title).toBe("prod-deploy - Deploy the VPC - Gruntwork Runbooks")
    shown.unmount()
    expect(document.title).toBe("Gruntwork Runbooks")
  })

  it("titles the window with the runbook's name marked as its tooltip is, and with none for a runbook at the root with no title", async () => {
    await barOf(
      renaming(),
      { name: "brave-badger" },
      { document: { ...documentOf(), title: "Up\u202Edown\nnext" } },
    )
    expect(document.title).toBe("brave-badger - Up[U+202E]down[U+000A]next - Gruntwork Runbooks")
    cleanup()
    await barOf(renaming(), { name: "brave-badger" }, { path: "/runbook.mdx" })
    expect(document.title).toBe("brave-badger - Gruntwork Runbooks")
  })

  it("says it renames the session, on hover", async () => {
    const user = userEvent.setup()
    await barOf(renaming(), { name: "brave-badger" })
    await user.hover(nameButton())
    expect((await screen.findByRole("tooltip")).textContent).toBe("Rename session")
    // Closed before the test ends, so no tooltip work is left for after the page is gone.
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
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
      "The session directory was not copied: This runbook's session closed.",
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

describe("the step count and the progress bar", () => {
  /** A block the engine placed at `index`, configured as `fields` say. */
  const placed = (index: number, fields: Record<string, unknown>) => ({
    _tag: "Configured",
    index,
    tag: "Example",
    block: "Example",
    span: SPAN,
    effects: [],
    ...fields,
  })
  const DONE = { _tag: "Done", outcome: "success" }
  const WARNED = { _tag: "Done", outcome: "warning" }
  const EXPIRED = {
    _tag: "Failed",
    error: { _tag: "CredentialError", kind: "expired", message: "The credential has expired." },
  }

  /**
   * A runbook of each kind of block, as the engine says which are steps
   * (`DocumentBlock.step`): a check, a finish, a form with its own Submit,
   * a task holding a form of its own, a sign-in, a misconfigured block, a
   * note, and a task last.
   */
  const RUNBOOK = documentOf(
    [
      placed(0, { class: "task", id: "check", step: true }),
      placed(1, { class: "task", id: "finish", step: true, finishesSession: true }),
      placed(2, { class: "form", id: "inputs", step: true }),
      placed(3, { class: "task", id: "deploy", step: true }),
      placed(4, { class: "form", id: "opts", step: false, nestedIn: 3 }),
      placed(5, { class: "credential", id: "login", step: true }),
      {
        _tag: "Misconfigured",
        index: 6,
        tag: "Example",
        block: "Example",
        class: "task",
        id: "broken",
        span: SPAN,
        errors: [
          {
            _tag: "ConfigError",
            code: "badProp",
            message: "<Example> needs the `command` prop.",
            location: { file: summary.path, span: SPAN },
          },
        ],
      },
      placed(7, { class: "display", id: "note", step: false }),
      placed(8, { class: "task", id: "later", step: true }),
    ],
    [0, 1, 2, [3, 4], 5, 6, 7, 8].map((each) =>
      Array.isArray(each)
        ? {
            type: "block",
            index: each[0],
            children: [{ type: "block", index: each[1], children: [] }],
          }
        : { type: "block", index: each, children: [] },
    ),
  )

  /** Each block's view as the engine sends it, Idle but those `statuses` name. */
  const viewsOf = (statuses: Record<string, unknown> = {}): Live["blocks"] =>
    new Map(
      ["check", "finish", "inputs", "deploy", "opts", "login", "later"].map((block) => [
        block,
        Schema.decodeUnknownSync(BlockView)({
          block,
          tag: "Example",
          class: block === "login" ? "credential" : "task",
          status: statuses[block] ?? { _tag: "Idle" },
          actions: [],
          outputs: {},
        }),
      ]),
    )

  const count = () => screen.queryByTestId("runbook-progress-count")?.textContent
  const bar = () => {
    const shown = screen.queryByRole("progressbar", { name: "Runbook progress" })
    return shown === null
      ? undefined
      : {
          now: shown.getAttribute("aria-valuenow"),
          max: shown.getAttribute("aria-valuemax"),
          text: shown.getAttribute("aria-valuetext"),
          width: shown.querySelector("div")?.style.width,
        }
  }

  it("counts a task, a sign-in and a form with its own Submit, and no form a task holds, nor a note or a misconfigured block", async () => {
    await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
    expect(count()).toBe("0 of 6 steps done")
    expect(bar()).toEqual({ now: "0", max: "6", text: "0 of 6 steps done", width: "0%" })
  })

  it("counts a check that warned as done, and a step that finishes the session only after a clean success", async () => {
    const { store } = await barOf(
      renaming(),
      { blocks: viewsOf({ check: WARNED, finish: WARNED }) },
      { document: RUNBOOK },
    )
    expect(count()).toBe("1 of 6 steps done")
    act(() => store.set({ ...store.get(), blocks: viewsOf({ check: WARNED, finish: DONE }) }))
    expect(count()).toBe("2 of 6 steps done")
  })

  it("counts a sign-in as done only while it is signed in, not once it is about to expire", async () => {
    const { store } = await barOf(
      renaming(),
      { blocks: viewsOf({ login: DONE }) },
      { document: RUNBOOK },
    )
    expect(count()).toBe("1 of 6 steps done")
    // The engine says a sign-in in its last five minutes has Failed, as expired.
    act(() => store.set({ ...store.get(), blocks: viewsOf({ login: EXPIRED }) }))
    expect(count()).toBe("0 of 6 steps done")
  })

  it("counts a form with its own Submit once it is submitted, and a task with a form of its own once it ran", async () => {
    await barOf(
      renaming(),
      { blocks: viewsOf({ inputs: DONE, deploy: DONE, opts: DONE }) },
      { document: RUNBOOK },
    )
    expect(count()).toBe("2 of 6 steps done")
  })

  it("counts a step the engine hides in neither done nor total, until it shows, and in instruction mode, where nothing hides", async () => {
    const hidden = new Map<number, ShownView>([[8, { index: 8, hidden: true }]])
    const { store } = await barOf(
      renaming(),
      { blocks: viewsOf({ later: DONE }), shown: hidden },
      { document: RUNBOOK },
    )
    expect(count()).toBe("0 of 5 steps done")
    act(() => store.set({ ...store.get(), instructionMode: true }))
    expect(count()).toBe("1 of 6 steps done")
    act(() => store.set({ ...store.get(), instructionMode: false, shown: new Map() }))
    expect(count()).toBe("1 of 6 steps done")
  })

  it("counts a step the person marked done in instruction mode, whatever its status, and no mark out of it, nor one on a block that is no step", async () => {
    // A finish that warned and a sign-in that expired, marked, a form with its own Submit, and a form a task holds.
    const marked = new Map(
      [...viewsOf({ finish: WARNED, login: EXPIRED })].map(([id, shown]) => [
        id,
        ["finish", "inputs", "login", "opts"].includes(id)
          ? { ...shown, markedDone: true as const }
          : shown,
      ]),
    )
    const { store } = await barOf(renaming(), { blocks: marked }, { document: RUNBOOK })
    expect(count()).toBe("0 of 6 steps done")
    act(() => store.set({ ...store.get(), instructionMode: true }))
    expect(count()).toBe("3 of 6 steps done")
    act(() => store.set({ ...store.get(), instructionMode: false }))
    expect(count()).toBe("0 of 6 steps done")
  })

  it("fills the bar in proportion, and once every step is done says so in green, with a check", async () => {
    const one = documentOf([placed(0, { class: "task", id: "check", step: true })])
    const { store } = await barOf(renaming(), { blocks: viewsOf() }, { document: one })
    expect(count()).toBe("0 of 1 step done")
    const counted = screen.getByTestId("runbook-progress-count")
    expect([counted.hasAttribute("data-finished"), counted.querySelector("svg")]).toEqual([
      false,
      null,
    ])
    act(() => store.set({ ...store.get(), blocks: viewsOf({ check: DONE }) }))
    expect(count()).toBe("1 of 1 step done")
    expect(bar()).toEqual({ now: "1", max: "1", text: "1 of 1 step done", width: "100%" })
    // The stylesheet colors it green (`.progress-count[data-finished]`).
    const finished = screen.getByTestId("runbook-progress-count")
    expect(finished.hasAttribute("data-finished")).toBe(true)
    expect(finished.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true")
    // From 1250px up (`.title-bar-steps`), after the session's folder button.
    expect(finished.parentElement?.className).toBe("title-bar-steps")
    expect(finished.parentElement?.previousElementSibling?.getAttribute("aria-label")).toBe(
      "Copy session directory",
    )
  })

  describe("as a button to the next step not done", () => {
    /** Each scroll to a block's frame, as `scrollToBlock` makes it: the block and where it lands. */
    const scrolled: string[] = []
    /** The frames of `blocks`, as the runbook draws them, each recording a scroll to it. */
    const drawFrames = (blocks: ReadonlyArray<string>) => {
      for (const block of blocks) {
        const frame = document.createElement("div")
        frame.id = `runbook-block-${block}`
        frame.scrollIntoView = (options) => {
          scrolled.push(`${block} ${typeof options === "object" ? options.block : options}`)
        }
        document.body.append(frame)
      }
    }
    afterEach(() => {
      scrolled.length = 0
      for (const frame of document.querySelectorAll("[id^='runbook-block-']")) frame.remove()
    })
    const STEPS = ["check", "finish", "inputs", "deploy", "login", "later"]
    const button = () => screen.getByRole("button", { name: /steps? done$/ })

    it("goes to the next step not done at each click, after the one it went to last, and from the last back to the first", async () => {
      const user = userEvent.setup()
      drawFrames(STEPS)
      const { store } = await barOf(
        renaming(),
        { blocks: viewsOf({ check: DONE, deploy: DONE }) },
        { document: RUNBOOK },
      )
      expect(button().textContent).toBe("2 of 6 steps done")
      for (let click = 0; click < 5; click++) await user.click(button())
      expect(scrolled.splice(0)).toEqual([
        "finish center",
        "inputs center",
        "login center",
        "later center",
        "finish center",
      ])
      // Focus stays on it, so Enter goes on.
      expect(document.activeElement).toBe(button())
      // A step done since is passed over, and one after it is next.
      act(() =>
        store.set({ ...store.get(), blocks: viewsOf({ check: DONE, deploy: DONE, inputs: DONE }) }),
      )
      await user.keyboard("{Enter}")
      expect(scrolled.splice(0)).toEqual(["login center"])
      // A step the engine hides is no step to go to: the last is passed over, back to the first.
      act(() =>
        store.set({
          ...store.get(),
          shown: new Map<number, ShownView>([[8, { index: 8, hidden: true }]]),
        }),
      )
      await user.click(button())
      expect(scrolled.splice(0)).toEqual(["finish center"])
    })

    it("passes over a step the person marked done in instruction mode, whatever its status, and not out of that mode", async () => {
      const user = userEvent.setup()
      drawFrames(STEPS)
      // A finish that warned, which a clean success alone counts done, and a form with its own Submit.
      const views = new Map(
        [...viewsOf({ check: DONE, finish: WARNED })].map(([id, shown]) => [
          id,
          ["finish", "inputs"].includes(id) ? { ...shown, markedDone: true as const } : shown,
        ]),
      )
      const { store } = await barOf(renaming(), { blocks: views }, { document: RUNBOOK })
      await user.click(button())
      expect(scrolled.splice(0)).toEqual(["finish center"])

      act(() => store.set({ ...store.get(), instructionMode: true }))
      expect(button().textContent).toBe("3 of 6 steps done")
      for (let click = 0; click < 4; click++) await user.click(button())
      expect(scrolled.splice(0)).toEqual([
        "deploy center",
        "login center",
        "later center",
        "deploy center",
      ])
    })

    it("shows the page the window hides that holds the step, as a link to it does, and scrolls to nothing itself", async () => {
      const user = userEvent.setup()
      drawFrames(STEPS)
      const { commands } = await barOf(
        renaming(),
        { blocks: viewsOf({ check: DONE }) },
        { document: RUNBOOK },
      )
      const shownPages: unknown[] = []
      // As the runbook publishes its places, which the Header menu reads too.
      act(() =>
        commands.publish("navigation", {
          sections: () => [],
          jump: () => undefined,
          pages: undefined,
          showHidden: (...asked) => {
            shownPages.push(asked)
            return true
          },
        }),
      )
      await user.click(button())
      expect(shownPages).toEqual([["runbook-block-finish", "center", false]])
      expect(scrolled).toEqual([])
    })

    it("says where it goes, on hover", async () => {
      const user = userEvent.setup()
      await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
      await user.hover(button())
      expect((await screen.findByRole("tooltip")).textContent).toBe("Go to the next step not done")
      // Closed before the test ends, so no tooltip work is left for after the page is gone.
      await user.keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
    })

    it("is no button once every step is done", async () => {
      const { store } = await barOf(
        renaming(),
        { blocks: viewsOf({ check: DONE, finish: DONE, inputs: DONE, deploy: DONE, login: DONE }) },
        { document: RUNBOOK },
      )
      expect(button().textContent).toBe("5 of 6 steps done")
      act(() =>
        store.set({
          ...store.get(),
          blocks: viewsOf({
            check: DONE,
            finish: DONE,
            inputs: DONE,
            deploy: DONE,
            login: DONE,
            later: DONE,
          }),
        }),
      )
      expect(count()).toBe("6 of 6 steps done")
      expect(screen.queryByRole("button", { name: /steps? done$/ })).toBeNull()
    })
  })

  it("counts the runbook as the session holds it once the window read it, and shows neither for one with no steps", async () => {
    const { store } = await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
    expect(count()).toBe("0 of 6 steps done")
    act(() =>
      store.set({
        ...store.get(),
        document: documentOf([placed(0, { class: "display", id: "note", step: false })]),
      }),
    )
    expect(count()).toBeUndefined()
    expect(bar()).toBeUndefined()
  })
})
