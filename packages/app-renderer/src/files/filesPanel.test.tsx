import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { BlockView, SessionId, Settings } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { type Following, FollowingContext } from "../following.ts"
import { makeLiveStore } from "../live.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { makeSettingsStore } from "../settings.ts"
import { makeTrustingStore } from "../trust.ts"
import { installDom } from "../testDom.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { FilesSplit, lineCount } = await import("./filesPanel.tsx")
const { sizeText } = await import("./words.ts")
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

// The Files panel beside a runbook's pane, against a main that answers
// `GetGeneratedFiles` and `ChangeSettings` as a test says. Each value is the
// JSON main sends. jsdom lays nothing out, so a test gives the pane and the
// split their widths, and the divider the pointer capture a browser has.

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
const FOLDER = "/work/3fa85f64/generated"
const SETTINGS = {
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  recentGitHubHosts: [],
  lastSelectedGitHubHost: null,
  recentGitLabHosts: [],
  lastSelectedGitLabHost: null,
  hiddenInRunbooks: [],
}

const text = (path: string, body: string) => ({
  path,
  size: body.length,
  content: { _tag: "Text", text: body },
})

/** The Template's three files, as the engine reads them. */
const TEMPLATE = [
  text("README.md", "# alpha\n\nThis line stays the same.\n"),
  text("config/app.yaml", "name: alpha\nport: 8080\n"),
  text("config/static.txt", "unchanged\n"),
]

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

interface Main {
  /** The files `GetGeneratedFiles` gives, or its answer. */
  generated?: unknown
  /** What `ChangeSettings` answers, given its changes: by default, the settings changed. */
  change?: (changes: Record<string, unknown>) => unknown
  settings?: Record<string, unknown>
}

/** The split around a pane, following a main that answers as `given` says. */
const shown = async (given: Main = {}) => {
  const settingsNow = { ...SETTINGS, ...given.settings }
  const main = fakeMain((tag, payload) => {
    if (tag === "GetGeneratedFiles") return given.generated ?? { folder: FOLDER, files: [] }
    if (tag === "ChangeSettings") {
      const { changes } = payload as { changes: Record<string, unknown> }
      return (
        given.change?.(changes) ?? {
          _tag: "Changed",
          settings: { settings: { ...settingsNow, ...changes }, file: "/s.json", problems: [] },
        }
      )
    }
    return undefined
  })
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  const live = makeLiveStore()
  const settings = makeSettingsStore(Schema.decodeUnknownSync(Settings)(settingsNow))
  const following: Following = {
    live,
    settings,
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    act: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
  }
  const { container } = render(
    <FollowingContext value={following}>
      <FilesSplit engine={engine} session={SESSION}>
        <main className="app-main">The runbook</main>
      </FilesSplit>
    </FollowingContext>,
  )
  const split = container.querySelector<HTMLElement>(".files-split")
  if (split === null) throw new Error("no split")
  const changes = () =>
    main.asked.flatMap(({ tag, payload }) =>
      tag === "ChangeSettings" ? [(payload as { changes: unknown }).changes] : [],
    )
  const reads = () => main.asked.filter(({ tag }) => tag === "GetGeneratedFiles").length
  return { split, live, settings, changes, reads, main }
}

const tree = () => screen.getByRole("tree", { name: "Generated files" })
const items = () =>
  within(tree())
    .queryAllByRole("treeitem")
    .map((item) => `${item.getAttribute("aria-label")}@${item.getAttribute("aria-level")}`)

describe("the Files panel", () => {
  it("starts hidden while there are no files, and shows on asking, saying where files will come", async () => {
    const { split } = await shown()
    await screen.findByText("Files generated by blocks and cloned repositories will appear here.")
    expect(split.dataset.files).toBe("hidden")
    expect(screen.queryAllByRole("treeitem")).toEqual([])
    await userEvent.click(screen.getByRole("button", { name: "Show generated files" }))
    expect(split.dataset.files).toBe("shown")
    await userEvent.click(screen.getByRole("button", { name: "Hide files workspace" }))
    expect(split.dataset.files).toBe("hidden")
  })

  it("shows itself once there are files: their count, folder, tree, folders closed at first, and text", async () => {
    const { split } = await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    await screen.findByText("3 files generated")
    expect(split.dataset.files).toBe("shown")
    expect(screen.getByRole("button", { name: `Copy full path: ${FOLDER}` })).toBeDefined()
    // The folder as today's panel shows it, its full path on hover.
    expect(screen.getByTitle(FOLDER).textContent).toBe("./generated")
    expect(items()).toEqual(["config@1", "README.md@1"])

    // A folder opens to its files and closes again, by click or key.
    const config = screen.getByRole("treeitem", { name: "config" })
    expect(config.getAttribute("aria-expanded")).toBe("false")
    await userEvent.click(config)
    expect(items()).toEqual(["config@1", "app.yaml@2", "static.txt@2", "README.md@1"])
    expect(config.getAttribute("aria-expanded")).toBe("true")
    await userEvent.click(config)
    expect(items()).toEqual(["config@1", "README.md@1"])
    config.focus()
    await userEvent.keyboard("{ArrowRight}")
    expect(items()).toHaveLength(4)
    await userEvent.keyboard("{ArrowLeft}")
    expect(items()).toHaveLength(2)

    // A file picks itself, and each file's card holds its text.
    const readme = screen.getByRole("treeitem", { name: "README.md" })
    await userEvent.click(readme)
    expect(readme.getAttribute("aria-selected")).toBe("true")
    const cards = screen.getAllByTestId(/^code-file-/).map((card) => card.dataset.testid)
    expect(cards).toEqual([
      "code-file-config/app.yaml",
      "code-file-config/static.txt",
      "code-file-README.md",
    ])
    const card = screen.getByTestId("code-file-README.md")
    expect(card.textContent).toBe("README.md3 lines# alpha\n\nThis line stays the same.\n")
    expect(within(tree()).queryByText("app.yaml")).toBeNull()
    expect(screen.getByTestId("filetree-generated").contains(card)).toBe(true)
  })

  it("says why a file shows no text, and that the folder holds more than it lists", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        truncated: true,
        files: [
          { path: "logo.png", size: 2048, content: { _tag: "Binary" } },
          { path: "big.log", size: 900_000, content: { _tag: "TooLarge" } },
          { path: "late.txt", size: 3, content: { _tag: "Skipped" } },
          {
            path: "gone.txt",
            size: 3,
            content: { _tag: "Unreadable", reason: "It is no longer there." },
          },
        ],
      },
    })
    await screen.findByText("4 files generated")
    expect(
      screen.getByText("The folder holds more files: the panel lists the first 4."),
    ).toBeDefined()
    const said = (path: string) =>
      screen.getByTestId(`code-file-${path}`).querySelector("p")?.textContent
    expect(said("logo.png")).toBe("Binary file (2.0 KB), not shown.")
    expect(said("big.log")).toBe("File too large to display inline (878.9 KB).")
    expect(said("late.txt")).toBe(
      "The panel shows at most 4.0 MB of text at once, so this file's isn't shown.",
    )
    expect(said("gone.txt")).toBe("Can't show this file: It is no longer there.")
  })

  it("says why it shows nothing when the engine refuses the read", async () => {
    await shown({
      generated: fails({
        _tag: "GeneratedFolderUnreadable",
        folder: FOLDER,
        message: `The generated folder ${FOLDER}, or a folder in it, could not be listed.`,
      }),
    })
    expect((await screen.findByRole("alert")).textContent).toBe(
      `The generated folder ${FOLDER}, or a folder in it, could not be listed.`,
    )
  })

  it("stays hidden once the person hides it, as more files come", async () => {
    const generated = { folder: FOLDER, files: TEMPLATE.slice(0, 1) }
    const { split, live, reads } = await shown({ generated })
    await screen.findByText("1 file generated")
    await userEvent.click(screen.getByRole("button", { name: "Hide files workspace" }))
    generated.files = TEMPLATE
    act(() =>
      live.set({
        blocks: new Map([
          [
            "app",
            Schema.decodeUnknownSync(BlockView)({
              block: "app",
              tag: "Example",
              class: "task",
              status: { _tag: "Running" },
              actions: ["run"],
              outputs: {},
              files: [{ path: `${FOLDER}/README.md`, change: "created" }],
            }),
          ],
        ]),
      }),
    )
    await screen.findByText("3 files generated")
    expect(reads()).toBe(2)
    expect(split.dataset.files).toBe("hidden")
  })

  it("copies the folder's path, and says whether it did", async () => {
    const written: string[] = []
    let refuse = false
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (copied: string) => {
          written.push(copied)
          return refuse ? Promise.reject(new Error("denied")) : Promise.resolve()
        },
      },
    })
    await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    const copy = await screen.findByRole("button", { name: `Copy full path: ${FOLDER}` })
    await userEvent.click(copy)
    expect(written).toEqual([FOLDER])
    expect((await screen.findByRole("status")).textContent).toBe("Copied")
    refuse = true
    await userEvent.click(copy)
    await screen.findByText("Not copied")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("shows the runbook or its files, one at a time, when narrow", async () => {
    const { split } = await shown()
    expect(split.dataset.narrow).toBe("runbook")
    await userEvent.click(screen.getByRole("button", { name: "Code" }))
    expect(split.dataset.narrow).toBe("files")
    expect(screen.getByRole("button", { name: "Code" }).getAttribute("aria-pressed")).toBe("true")
    await userEvent.click(screen.getByRole("button", { name: "Markdown" }))
    expect(split.dataset.narrow).toBe("runbook")
  })
})

describe("the divider beside the Files panel", () => {
  /** The split shown, its pane `pane` wide in a split `width` wide, and its divider. */
  const laidOut = async (given: Main = {}, pane = 637, width = 1280) => {
    const split = await shown(given)
    const runbook = split.split.querySelector<HTMLElement>(".app-main")
    const divider = screen.getByRole("separator", { name: "Resize the runbook" })
    if (runbook === null) throw new Error("no pane")
    runbook.getBoundingClientRect = () => DOMRect.fromRect({ width: pane, height: 900 })
    Object.defineProperty(split.split, "clientWidth", { configurable: true, value: width })
    let captured = false
    Object.assign(divider, {
      setPointerCapture: () => (captured = true),
      hasPointerCapture: () => captured,
      releasePointerCapture: () => (captured = false),
    })
    const drag = (from: number, to: number) => {
      fireEvent.pointerDown(divider, { button: 0, pointerId: 1, clientX: from })
      if (to !== from) fireEvent.pointerMove(divider, { pointerId: 1, clientX: to })
      fireEvent.pointerUp(divider, { pointerId: 1, clientX: to })
    }
    const shownWidth = () =>
      split.split.dataset.sized === undefined
        ? null
        : split.split.style.getPropertyValue("--runbook-width")
    return { ...split, divider, drag, shownWidth }
  }

  /** Until the window has sent `count` settings changes. */
  const sent = async (changes: () => ReadonlyArray<unknown>, count: number) => {
    for (let tries = 0; tries < 100 && changes().length < count; tries++)
      await act(
        () =>
          new Promise((resolve) => {
            setTimeout(resolve, 5)
          }),
      )
    return changes()
  }

  it("drags the runbook's width, which the engine keeps, and a click leaves it", async () => {
    const { drag, changes, shownWidth } = await laidOut()
    expect(shownWidth()).toBeNull()
    drag(637, 637)
    expect(shownWidth()).toBeNull()
    drag(637, 757)
    expect(shownWidth()).toBe("757px")
    expect(await sent(changes, 1)).toEqual([{ runbookWidth: 757 }])
  })

  it("keeps the runbook at least 400px and leaves the panel its room", async () => {
    const { drag, changes } = await laidOut()
    drag(637, -400)
    drag(637, 3000)
    expect(await sent(changes, 2)).toEqual([{ runbookWidth: 400 }, { runbookWidth: 848 }])
  })

  it("moves 16px for an arrow key, and gives the layout's width back on a double-click", async () => {
    const { divider, changes, shownWidth } = await laidOut({ settings: { runbookWidth: 757 } }, 757)
    expect(shownWidth()).toBe("757px")
    divider.focus()
    await userEvent.keyboard("{ArrowLeft}")
    expect(shownWidth()).toBe("741px")
    await userEvent.dblClick(divider)
    expect(shownWidth()).toBeNull()
    expect(await sent(changes, 2)).toEqual([{ runbookWidth: 741 }, { runbookWidth: null }])
  })

  it("goes back to the settings' width when the engine doesn't keep the new one", async () => {
    const { drag, changes, shownWidth } = await laidOut(
      {
        settings: { runbookWidth: 500 },
        change: () =>
          fails({ _tag: "SettingsNotSaved", file: "/s.json", message: "The disk is full." }),
      },
      500,
    )
    drag(500, 600)
    expect(shownWidth()).toBe("600px")
    await sent(changes, 1)
    await act(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, 30)
        }),
    )
    expect(shownWidth()).toBe("500px")
  })
})

describe("what a card says of a file", () => {
  it("counts lines as a text editor shows them", () => {
    expect([
      lineCount(""),
      lineCount("a"),
      lineCount("a\n"),
      lineCount("a\nb"),
      lineCount("a\n\n"),
    ]).toEqual([0, 1, 1, 2, 2])
  })

  it("writes a size in bytes, KB or MB", () => {
    expect([sizeText(512), sizeText(2048), sizeText(3 * 1024 * 1024)]).toEqual([
      "512 B",
      "2.0 KB",
      "3.0 MB",
    ])
  })
})
