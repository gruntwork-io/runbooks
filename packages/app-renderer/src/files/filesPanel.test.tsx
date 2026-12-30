import { afterAll, afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { Fragment, type ReactNode, useContext } from "react"
import { Effect, Exit, Schema, Scope } from "effect"
import {
  BlockView,
  DocumentView,
  LIMITS,
  MAX_MARKS,
  markedOneLine,
  NextFiles,
  type NextFilesState,
  NextFilesVersion,
  SessionId,
  SessionSummary,
  Settings,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { CARD_TIME_MS, type Colourer, PAGE_TIME_MS } from "./colourer.ts"
import { type FakeMain, fails, fakeMain } from "../fakeMain.ts"
import type { BlockId } from "./pendingText.ts"
import type { WindowCommands } from "../palette/windowCommands.ts"
import type { GeneratedFilesShown } from "./commands.ts"
import { type Following, FollowingContext, followingOf, OpeningContext } from "../following.ts"
import { makeLiveStore } from "../live.ts"
import type { FilesKept } from "../place.ts"
import { type OpeningStore, SETTLED } from "../opening.ts"
import { PathCopyingContext } from "@runbooks/ui/copy-path"
import { installClipboard, installDom, scrolledTo } from "../testDom.ts"
import { marksIn, partIn, saysItIsCut } from "../test-utils/parts.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import { secondClickArrives } from "../test-utils/secondClick.ts"
import { quickTimers, realTimers } from "../test-utils/quickTimers.ts"
import { withCanRun } from "../test-utils/canRun.ts"

const uninstall = installDom()
afterAll(uninstall)
const { FilesSplit } = await import("./filesPanel.tsx")
const { FilesRevealContext } = await import("./reveal.ts")
const { useWaiting, useWaitingBlocks } = await import("./pendingStore.ts")
const { FilesButton } = await import("./filesButton.tsx")
const { RunbookColumn } = await import("../runbookColumn.tsx")
const { makeStore } = await import("../store.ts")
const { pathCopying } = await import("../system/pathCopying.ts")
const { ColourerContext, makeWindowColourer } = await import("./syntax.tsx")
const { NextFilesView } = await import("../nextFilesView.tsx")
const { lineCount } = await import("./fileCard.tsx")
const { sizeText } = await import("./words.ts")
const { RunbookFileNotice } = await import("../fileNotice.tsx")
const { find } = await import("../find/commands.ts")
const { tellJumped } = await import("../jumps.ts")
const { WindowCommandsContext } = await import("../palette/windowCommands.ts")
const { keepHeight } = await import("../keptHeight.ts")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
quickTimers()

const MAX_CHARS = 8192
const MAX_LINE = 1000
const BUDGET = 32 * 1024

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-7562-b3fc-2c963f66afa6")
const FOLDER = "/work/3fa85f64/generated"
const text = (path: string, body: string) => ({
  path,
  size: body.length,
  content: { _tag: "Text", text: body },
})

const TEMPLATE = [
  text("README.md", "# alpha\n\nThis line stays the same.\n"),
  text("config/app.yaml", "name: alpha\nport: 8080\n"),
  text("config/static.txt", "unchanged\n"),
]

const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [],
  warnings: [],
})

const ownMatchMedia = window.matchMedia
const narrow = () => {
  window.matchMedia = () =>
    ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList
}

const SUMMARY = Schema.decodeUnknownSync(SessionSummary)({
  session: SESSION,
  name: "demo",
  path: "/work/demo/runbook.mdx",
  blocks: 0,
  openedBy: "person",
})

const windowColourer = makeWindowColourer()
/** For tests that aren't about a card's colours, which come from another thread at no fixed time. */
const NO_COLOURS: Colourer = { colour: () => () => {} }

const scopes: Scope.Closeable[] = []
const stops: Array<() => void> = []
afterEach(async () => {
  window.matchMedia = ownMatchMedia
  cleanup()
  for (const stop of stops.splice(0)) stop()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

interface Main {
  generated?: unknown
  repositories?: unknown
  changes?: unknown
  info?: (block: string) => unknown
  folder?: (path: string | undefined) => unknown
  file?: (path: string) => unknown
  change?: (changes: Record<string, unknown>) => unknown
  review?: (files: unknown) => unknown
  next?: unknown
  settings?: Record<string, unknown>
  colourer?: Colourer
  runbook?: ReactNode
  palette?: (files: GeneratedFilesShown) => void
  opening?: OpeningStore
  kept?: FilesKept
  /** Draws the notice about the runbook's file around the split, as the app does. */
  fileNotice?: boolean
}

const shown = async (given: Main = {}) => {
  const settingsNow = { ...SETTINGS, ...given.settings }
  const main = fakeMain((tag, payload) => {
    if (tag === "GetGeneratedFiles") return given.generated ?? { folder: FOLDER, files: [] }
    if (tag === "GetRepositories") return given.repositories ?? []
    if (tag === "GetRepositoryChanges")
      return typeof given.changes === "function"
        ? (given.changes as (block: string) => unknown)((payload as { block: string }).block)
        : given.changes
    if (tag === "GetRepositoryFolder") {
      const { path } = payload as { path?: string }
      return given.folder?.(path) ?? { folder: "/work/3fa85f64/infra", entries: [] }
    }
    if (tag === "GetRepositoryFile") return given.file?.((payload as { path: string }).path)
    if (tag === "ReviewGeneratedFiles") return given.review?.((payload as { files: unknown }).files)
    if (tag === "GetNextFiles") return given.next
    if (tag === "GetRepositoryInfo") {
      const { block } = payload as { block: string }
      const listed = Array.isArray(given.repositories) ? given.repositories : []
      const folder = (listed as ReadonlyArray<{ block: string; folder: string }>).find(
        (one) => one.block === block,
      )?.folder
      return given.info?.(block) ?? { folder: folder ?? "/gone", ref: "main", refType: "branch" }
    }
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
  const followed = followingOf(engine, SESSION, {
    document: OPENED,
    settings: Schema.decodeUnknownSync(Settings)(settingsNow),
  })
  stops.push(followed.start())
  const live = makeLiveStore()
  const { settings } = followed
  const following: Following = { ...followed, live }
  const published = makeStore<{ files: GeneratedFilesShown | undefined }>({ files: undefined })
  const commands = {
    published,
    contentsChoice: makeStore({}),
    publish: (key: string, files: GeneratedFilesShown | undefined) => {
      if (key !== "files") return
      published.set({ files })
      if (files !== undefined) given.palette?.(files)
    },
  } as unknown as WindowCommands
  const columns = (notice?: ReactNode) => (
    <FilesSplit engine={engine} session={SESSION} document={OPENED} kept={given.kept}>
      <RunbookColumn findWords={makeStore("")} notice={notice}>
        The runbook{given.runbook}
      </RunbookColumn>
    </FilesSplit>
  )
  const { container } = render(
    <PathCopyingContext value={pathCopying("linux")}>
      <FollowingContext value={following}>
        <ColourerContext value={given.colourer ?? windowColourer}>
          <WindowCommandsContext value={commands}>
            <FilesButton commands={commands} />
            <OpeningContext value={given.opening ?? SETTLED}>
              {given.fileNotice === true ? (
                <RunbookFileNotice document={OPENED} session={SUMMARY}>
                  {columns}
                </RunbookFileNotice>
              ) : (
                columns()
              )}
            </OpeningContext>
          </WindowCommandsContext>
        </ColourerContext>
      </FollowingContext>
    </PathCopyingContext>,
  )
  const split = partIn(container, "files-split")
  if (split === null) throw new Error("no split")
  const changes = () =>
    main.asked.flatMap(({ tag, payload }) =>
      tag === "ChangeSettings" ? [(payload as { changes: unknown }).changes] : [],
    )
  const reads = () => main.asked.filter(({ tag }) => tag === "GetGeneratedFiles").length
  const reviews = () =>
    main.asked.flatMap(({ tag, payload }) =>
      tag === "ReviewGeneratedFiles" ? [(payload as { files: unknown }).files] : [],
    )
  return { split, live, settings, changes, reads, reviews, main }
}

const headerButton = () => {
  const button = screen.queryByText("Files", { selector: "button > span" })?.closest("button")
  if (!button) throw new Error("no Files button")
  return button
}
const hideIcon = () =>
  within(screen.getByRole("complementary", { name: "Files" })).getByRole("button", {
    name: "Hide files",
  })
const tab = (name: RegExp) =>
  within(screen.getByRole("complementary", { name: "Files" })).getByRole("button", { name })
const fileOf = (path: string, state?: "kept" | "held") => ({
  path,
  change: "modified",
  additions: 1,
  deletions: 0,
  diff: { _tag: "Lines", lines: [{ kind: "addition", text: "x" }] },
  ...(state === undefined ? {} : { edited: "changed", state }),
})
const blockOf = (next: unknown, state: NextFilesState) => (
  <NextFilesView
    heard={(word) => word}
    block={"vpc" as BlockId}
    written={undefined}
    state={state}
    shown={{ _tag: "Read", next: Schema.decodeUnknownSync(NextFiles)(next) }}
    act={() => {}}
  />
)

const APPEAR = "No files. Files that steps make, and repositories they clone, show here."

const fileText = (path: string) => partIn(screen.getByTestId(`code-file-${path}`), "files-text")

const tree = () => screen.getByRole("tree", { name: "Generated files" })
const items = () =>
  within(tree())
    .queryAllByRole("treeitem")
    .map((item) => `${item.getAttribute("aria-label")}@${item.getAttribute("aria-level")}`)

describe("the Files panel", () => {
  it("starts hidden while there are no files, and shows on asking, saying where files will come", async () => {
    const { split } = await shown()
    await screen.findByText(APPEAR)
    expect(split.dataset.files).toBe("hidden")
    expect(screen.queryAllByRole("treeitem")).toEqual([])
    const show = headerButton()
    expect(show.getAttribute("aria-label")).toBe("Show files")
    expect([...(show.querySelector("svg")?.classList ?? [])]).toContain("lucide-panel-right")
    expect(show.querySelector("span + span")).toBeNull()
    await userEvent.click(show)
    expect(split.dataset.files).toBe("shown")
    expect(show.getAttribute("aria-label")).toBe("Hide files")
    expect(show.hasAttribute("data-shown")).toBe(true)
    expect(show.hasAttribute("aria-pressed") || show.hasAttribute("aria-expanded")).toBe(false)
    await userEvent.click(hideIcon())
    expect(split.dataset.files).toBe("hidden")
  })

  it("shows itself once there are files: their count, folder, tree, folders closed at first, and text", async () => {
    const { split } = await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    await screen.findByText("3 files generated")
    expect(split.dataset.files).toBe("shown")
    expect(screen.getByRole("button", { name: "Copy folder path" })).toBeDefined()
    expect(screen.getByTitle(FOLDER).textContent).toBe("Generated files folder")
    expect(items()).toEqual(["config@1", "README.md@1"])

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
    expect(card.querySelector("header")?.textContent).toBe("README.md3 lines")
    expect(card.querySelector("pre")?.textContent).toBe("# alpha\n\nThis line stays the same.\n")
    expect(within(tree()).queryByText("app.yaml")).toBeNull()
    expect(screen.getByTestId("filetree-generated").contains(card)).toBe(true)
  })

  it("heads each file's card with a chevron that folds it, a file icon, its path, a button that copies the path, its line count", async () => {
    const written = installClipboard()
    await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    const card = await screen.findByTestId("code-file-README.md")
    const fold = within(card).getByRole("button", { name: "README.md" })
    expect(fold.getAttribute("aria-expanded")).toBe("true")
    expect(Array.from(fold.querySelectorAll("svg"), (icon) => icon.classList[1])).toEqual([
      "lucide-chevron-right",
      "lucide-file-code",
    ])
    const copy = within(card).getByRole("button", { name: "Copy full path" })
    expect(copy.previousElementSibling).toBe(fold)
    expect(copy.parentElement?.children).toHaveLength(2)
    expect(copy.parentElement?.parentElement).toBe(card.querySelector("header"))
    await userEvent.click(copy)
    expect(written).toEqual([`${FOLDER}/README.md`])
    expect(card.querySelector("header")?.textContent).toContain("3 lines")

    const words = card.querySelector("pre")!.textContent
    await userEvent.click(fold)
    expect(fold.getAttribute("aria-expanded")).toBe("false")
    expect(card.querySelector("pre")).toBeNull()
    await userEvent.click(fold)
    expect(card.querySelector("pre")?.textContent).toBe(words)
  })

  it("draws a file's text with each hidden character in it as a mark, and says why a file can't be shown in words that hold none", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("a.txt", "echo \u202Ehi\u200B\n"),
          {
            ...text("b.sh", ""),
            content: { _tag: "Unreadable", reason: "No such file: b\u202E.sh" },
          },
        ],
      },
    })
    const card = await screen.findByTestId("code-file-a.txt")
    expect(marksIn(card).map((mark) => mark.textContent)).toEqual(["U+202E", "U+200B"])
    expect(partIn(card, "files-text")?.textContent).toBe("echo U+202EhiU+200B\n")
    expect(screen.getByTestId("code-file-b.sh").textContent).toContain(
      "Can't show this file: No such file: b[U+202E].sh",
    )
    expect(document.body.innerHTML).not.toMatch(/[\u202E\u200B]/u)
  })

  it("marks each invisible character, tab and line break in a file's name, in its card's header and in the tree, and copies the name as it is", async () => {
    const written = installClipboard()
    const odd = "in\u202Efra\u200Bx\ty\nz.sh"
    const long = "a\u200B".repeat(2 * MAX_MARKS)
    await shown({ generated: { folder: FOLDER, files: [text(odd, "echo\n"), text(long, "x\n")] } })
    const card = await screen.findByTestId(`code-file-${markedOneLine(odd)}`, {
      normalizer: (id) => id,
    })
    const path = partIn(card, "files-card-path")
    const item = within(tree()).getAllByRole("treeitem")[1]
    const name = item?.querySelector(":scope > span")
    expect([
      [path?.textContent, marksIn(path).length],
      [name?.textContent, item?.getAttribute("aria-label")],
    ]).toEqual([
      ["inU+202EfraU+200BxU+0009yU+000Az.sh", 4],
      ["inU+202EfraU+200BxU+0009yU+000Az.sh", "in[U+202E]fra[U+200B]x[U+0009]y[U+000A]z.sh"],
    ])
    const copy = within(card).getByRole("button", { name: "Copy full path" })
    await userEvent.click(copy)
    expect(written).toEqual([])
    fireEvent.contextMenu(copy)
    await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }))
    expect(written).toEqual([`${FOLDER}/${odd}`])
    const longCard = screen.getByTestId(`code-file-${markedOneLine(long)}`, {
      normalizer: (id) => id,
    })
    const longItem = within(tree()).getAllByRole("treeitem")[0]
    expect(
      [partIn(longCard, "files-card-path"), longItem?.querySelector(":scope > span")].map(
        (drawn) => [marksIn(drawn).length, saysItIsCut(drawn)],
      ),
    ).toEqual([
      [MAX_MARKS, true],
      [MAX_MARKS, true],
    ])
    const named = Array.from(document.querySelectorAll("[aria-label], [title]"), (element) => [
      element.getAttribute("aria-label") ?? "",
      element.getAttribute("title") ?? "",
    ]).flat()
    expect(named.filter((said) => /[\u202E\u200B\t\n]/u.test(said))).toEqual([])
  })

  it("numbers each line of a file's text for the stylesheet's gutter, the text itself holding no number", async () => {
    const long = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n")
    await shown({ generated: { folder: FOLDER, files: [...TEMPLATE, text("long.txt", long)] } })
    await screen.findByTestId("code-file-long.txt")
    const code = (path: string) => screen.getByTestId(`code-file-${path}`).querySelector("code")
    expect(code("README.md")?.dataset.numbers).toBe("1\n2\n3")
    expect(code("README.md")?.textContent).toBe("# alpha\n\nThis line stays the same.\n")
    expect(code("long.txt")?.dataset.numbers?.split("\n")).toEqual(
      Array.from({ length: 12 }, (_, i) => String(i + 1)),
    )
  })

  it("draws a file's text in as many elements whatever its lines, as one text, so a copy gives the file", async () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join("")
    await shown({
      generated: {
        folder: FOLDER,
        files: [text("short.txt", lines(3)), text("long.txt", lines(3_000))],
      },
    })
    const card = (path: string) => screen.getByTestId(`code-file-${path}`)
    const elements = (path: string) => card(path).getElementsByTagName("*").length
    await screen.findByTestId("code-file-long.txt")
    expect(elements("long.txt")).toBe(elements("short.txt"))
    expect(card("long.txt").querySelector("pre")?.textContent).toBe(lines(3_000))
  })

  it("keeps every card open at 25 files", async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      text(`f${String(i).padStart(2, "0")}.txt`, "x\n"),
    )
    await shown({ generated: { folder: FOLDER, files: many } })
    await screen.findByTestId("code-file-f24.txt")
    expect(
      many.filter(
        ({ path }) => screen.getByTestId(`code-file-${path}`).querySelector("pre") === null,
      ),
    ).toHaveLength(0)
  })

  it("starts each card folded past 25 files, and opens the one picked in the tree", async () => {
    const many = Array.from({ length: 26 }, (_, i) =>
      text(`f${String(i).padStart(2, "0")}.txt`, "x\n"),
    )
    await shown({ generated: { folder: FOLDER, files: many } })
    const card = await screen.findByTestId("code-file-f07.txt")
    expect(card.querySelector("pre")).toBeNull()
    await userEvent.click(screen.getByRole("treeitem", { name: "f07.txt" }))
    expect(card.querySelector("pre")).not.toBeNull()
    expect(screen.getByTestId("code-file-f08.txt").querySelector("pre")).toBeNull()
  })

  it("says the folder line is the generated files', with a folder icon", async () => {
    await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    const folder = await screen.findByTitle(FOLDER)
    expect(folder.textContent).toBe("Generated files folder")
    expect(folder.previousElementSibling?.classList.contains("lucide-folder")).toBe(true)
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
      screen.getByText("Showing the first 4 files. Open the folder to see the rest."),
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
    await userEvent.click(hideIcon())
    generated.files = TEMPLATE
    act(() =>
      live.set({
        blocks: new Map([
          [
            "app",
            Schema.decodeUnknownSync(BlockView)(
              withCanRun({
                block: "app",
                tag: "Example",
                class: "task",
                status: { _tag: "Running" },
                actions: ["run"],
                outputs: {},
                files: [{ path: `${FOLDER}/README.md`, change: "created" }],
              }),
            ),
          ],
        ]),
      }),
    )
    await screen.findByText("3 files generated")
    await act(() => Bun.sleep(100))
    expect(reads()).toBe(2)
    expect(split.dataset.files).toBe("hidden")
  })

  it("copies the folder's path, and says whether it did", async () => {
    let refuse = false
    const written = installClipboard(() =>
      refuse ? Promise.reject(new Error("denied")) : Promise.resolve(),
    )
    await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    const copy = await screen.findByRole("button", { name: "Copy folder path" })
    await userEvent.click(copy)
    expect(written).toEqual([FOLDER])
    expect((await screen.findByRole("status")).textContent).toBe("Copied")
    refuse = true
    await userEvent.click(copy)
    await screen.findByText("Not copied: denied")
  })

  it("stays open through a double click on the header's Files", async () => {
    const { split } = await shown()
    await screen.findByText(APPEAR)
    await userEvent.dblClick(headerButton())
    expect(split.dataset.files).toBe("shown")
  })

  it("opens and closes on each of two separate presses of the header's Files, by mouse or key", async () => {
    const user = userEvent.setup()
    const { split } = await shown()
    await screen.findByText(APPEAR)
    await user.click(headerButton())
    await user.click(headerButton())
    expect(split.dataset.files).toBe("hidden")
    headerButton().focus()
    await user.keyboard("{Enter}")
    expect(split.dataset.files).toBe("shown")
    await user.keyboard("{Enter}")
    expect(split.dataset.files).toBe("hidden")
  })

  it("shows the runbook or its files, one at a time, when narrow", async () => {
    narrow()
    const { split } = await shown()
    expect(split.dataset.narrow).toBe("runbook")
    await userEvent.click(headerButton())
    expect(split.dataset.narrow).toBe("files")
    expect(headerButton().getAttribute("aria-label")).toBe("Hide files")
    expect(screen.queryByRole("button", { name: "Hide files", description: "" })).toBe(
      headerButton(),
    )
    await userEvent.click(screen.getByRole("button", { name: "Back to runbook" }))
    expect(split.dataset.narrow).toBe("runbook")
    expect(secondClickArrives()).toBe(false)
  })

  it("goes from the runbook's match to one in Files, names Files in the count, and closes on the file's text", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          { ...text("config.txt", "port 8080\n"), review: { _tag: "Added" }, hash: hashOf("a") },
        ],
      },
      colourer: NO_COLOURS,
      runbook: (
        <div className="runbook-body">
          <p>port 8080</p>
        </div>
      ),
    })
    const card = await screen.findByTestId("code-file-config.txt")
    await act(async () => find("open"))
    const field = screen.getByRole("textbox", { name: "Find in runbook" })
    const count = () => screen.getByTestId("find-status").textContent
    fireEvent.change(field, { target: { value: "port 8080" } })
    await waitFor(() => expect(count()).toBe("1 of 2"))
    fireEvent.keyDown(field, { key: "Enter" })
    expect(count()).toBe("2 of 2 · Files")
    fireEvent.keyDown(field, { key: "Escape" })
    const body = card.querySelector("pre")!
    expect(document.activeElement).toBe(body)
    await userEvent.tab({ shift: true })
    expect(document.activeElement).toBe(
      within(card).getByRole("button", { name: "Mark as reviewed: config.txt" }),
    )
    expect(body.hasAttribute("tabindex")).toBe(false)
  })

  it("has a change of the runbook's file heard while Files covers the runbook, each time it comes", async () => {
    narrow()
    const { split, live } = await shown({ fileNotice: true })
    await userEvent.click(headerButton())
    expect(split.dataset.narrow).toBe("files")
    const column = split.querySelector("main")!.parentElement!
    const heard = () =>
      screen.queryAllByRole("status").filter((one) => one.textContent.startsWith("Runbook changed"))
    for (const letter of ["a", "b"]) {
      const hash = DocumentView.fields.hash.make(`sha256:${letter.repeat(64)}`)
      act(() => live.set({ ...live.get(), runbookOnDisk: { _tag: "Changed", hash } }))
      await waitFor(() => expect(heard()).toHaveLength(1))
      expect(column.contains(heard()[0]!)).toBe(false)
      act(() => live.set({ blocks: new Map() }))
      await waitFor(() => expect(heard()).toHaveLength(0))
    }
  })

  it("has a runbook that is still opening drawn for a jump", async () => {
    let palette: GeneratedFilesShown | undefined
    let asked = 0
    await shown({
      palette: (published) => (palette = published),
      opening: { ...SETTLED, ask: () => asked++ },
    })
    expect(asked).toBe(0)
    act(() => palette!.revealRunbook())
    expect(asked).toBe(1)
  })
})

describe("the Files panel's repository", () => {
  const INFRA = { block: "repo", folder: "/work/3fa85f64/infra" }
  const changed = (paths: ReadonlyArray<string>) => ({
    folder: INFRA.folder,
    files: paths.map((path) => ({
      path,
      change: "modified",
      additions: 1,
      deletions: 1,
      diff: {
        _tag: "Lines",
        lines: [
          { kind: "deletion", text: "a" },
          { kind: "addition", text: "b" },
        ],
      },
    })),
    total: paths.length,
  })
  const pressed = (name: string) =>
    screen.getByRole("button", { name }).getAttribute("aria-pressed")
  const ran = (
    live: ReturnType<typeof makeLiveStore>,
    status: unknown = { _tag: "Done", outcome: "success" },
  ) =>
    act(() =>
      live.set({
        blocks: new Map([
          [
            "repo",
            Schema.decodeUnknownSync(BlockView)(
              withCanRun({
                block: "repo",
                tag: "Example",
                class: "task",
                status,
                actions: ["run"],
                outputs: {},
              }),
            ),
          ],
        ]),
      }),
    )

  it("shows itself once a block registers a repository, with what changed in it", async () => {
    const given: Main = { repositories: [], changes: changed(["main.tf", "old.txt"]) }
    const { split, live, main } = await shown(given)
    await screen.findByText(APPEAR)
    expect(split.dataset.files).toBe("hidden")
    expect(main.asked.filter(({ tag }) => tag === "GetRepositoryChanges")).toEqual([])

    given.repositories = [INFRA]
    ran(live)
    await screen.findByText("2 changed files")
    expect(split.dataset.files).toBe("shown")
    expect(pressed("Changed files 2")).toBe("true")
    expect(screen.getByTitle(INFRA.folder).textContent).toBe("./infra")
    expect(screen.getByRole("button", { name: "Copy folder path" }).getAttribute("title")).toBe(
      `Copy folder path: ${INFRA.folder}`,
    )
    expect(screen.getByTestId("diff-file-main.tf")).toBeDefined()
    expect(screen.queryByRole("button", { name: "Repository" })).toBeNull()
    expect(main.asked.filter(({ tag }) => tag === "GetRepositoryChanges").at(-1)?.payload).toEqual({
      session: SESSION,
      block: "repo",
    })

    const header = within(screen.getByTestId("diff-file-main.tf")).getByRole("button", {
      name: /^main\.tf/,
    })
    await userEvent.click(header)
    given.changes = changed(["added.txt", "main.tf", "old.txt"])
    ran(live, { _tag: "Running" })
    await screen.findByText("3 changed files")
    expect(header.isConnected).toBe(true)
    expect(header.getAttribute("aria-expanded")).toBe("false")
  })

  it("switches between the repository, first, and the generated files, until the repository is gone", async () => {
    const given: Main = {
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [INFRA],
      changes: changed([]),
    }
    const { live } = await shown(given)
    await screen.findByRole("button", { name: "Repository" })
    expect(pressed("Repository")).toBe("true")
    expect(pressed("Generated files 3")).toBe("false")
    expect(pressed("All files")).toBe("true")
    expect(pressed("Changed files")).toBe("false")
    await screen.findByText("The repository has no files.")
    expect(screen.queryByText("3 files generated")).toBeNull()

    await userEvent.click(screen.getByRole("button", { name: "Generated files 3" }))
    expect(screen.getByText("3 files generated")).toBeDefined()
    expect(screen.queryByTestId("filetree-repository")).toBeNull()
    expect(pressed("Generated files 3")).toBe("true")
    await userEvent.click(screen.getByRole("button", { name: "Repository" }))
    expect(screen.getByTestId("filetree-repository")).toBeDefined()
    expect(screen.queryByText("3 files generated")).toBeNull()

    given.repositories = []
    ran(live)
    await screen.findByText("3 files generated")
    expect(screen.queryByRole("button", { name: "Repository" })).toBeNull()
  })

  it("says why it shows no changes, and why it can't list the repositories", async () => {
    await shown({
      repositories: [INFRA],
      changes: fails({
        _tag: "RepositoryUnreadable",
        folder: INFRA.folder,
        message: `git could not list the changes in ${INFRA.folder}.`,
      }),
    })
    await userEvent.click(await screen.findByRole("button", { name: "Changed files" }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      `git could not list the changes in ${INFRA.folder}.`,
    )
    expect(pressed("Changed files")).toBe("true")
    cleanup()

    await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: fails({ _tag: "UnknownSession", session: SESSION }),
    })
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This session is closed, so the panel can't show the repositories. Open it again with Switch Session.",
    )
    expect(screen.getByText("3 files generated")).toBeDefined()
  })

  const entry = (name: string, kind: "file" | "folder", ignored = false) => ({
    name,
    kind,
    ...(ignored ? { ignored: true } : {}),
  })
  const listed = (path: string | undefined) =>
    path === undefined
      ? {
          folder: INFRA.folder,
          entries: [
            entry("README.md", "file"),
            entry("debug.log", "file", true),
            entry("main.tf", "file"),
            entry("modules", "folder"),
            entry("old.txt", "file"),
          ],
        }
      : { folder: INFRA.folder, path, entries: [entry("vpc", "folder")] }
  const allItems = () =>
    within(screen.getByRole("tree", { name: "All files" }))
      .queryAllByRole("treeitem")
      .map((item) => `${item.getAttribute("aria-label")}@${item.getAttribute("aria-level")}`)

  it("lists the repository's files on All files first, folders closed and listed as opened, what git ignores dimmed, and shows the file picked", async () => {
    realTimers()
    const { main } = await shown({
      repositories: [INFRA],
      changes: changed([]),
      folder: listed,
      file: (path) => text(path, 'provider "aws" {\n  region = "us-east-1"\n}\n'),
    })
    await screen.findByRole("tree", { name: "All files" })
    expect(pressed("All files")).toBe("true")
    expect(allItems()).toEqual([
      "modules@1",
      "debug.log@1",
      "main.tf@1",
      "old.txt@1",
      "README.md@1",
    ])
    const log = screen.getByRole("treeitem", { name: "debug.log" })
    expect(log.dataset.dimmed).toBe("")
    expect(log.getAttribute("aria-description")).toBe("Ignored by git")
    expect(screen.getByRole("treeitem", { name: "main.tf" }).dataset.dimmed).toBeUndefined()
    expect(screen.getByText("Select a file to view its contents.")).toBeDefined()

    const mainTf = screen.getByRole("treeitem", { name: "main.tf" })
    await userEvent.click(mainTf)
    expect((await screen.findByTestId("code-file-main.tf")).textContent).toContain(
      'region = "us-east-1"',
    )
    expect(mainTf.getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("code-file-main.tf").textContent).toContain("3 lines")
    await waitFor(() =>
      expect(
        Array.from(
          screen.getByTestId("code-file-main.tf").querySelectorAll("pre .token.string"),
          (token) => token.textContent,
        ),
      ).toEqual(['"us-east-1"']),
    )

    const modules = screen.getByRole("treeitem", { name: "modules" })
    await userEvent.click(modules)
    await screen.findByRole("treeitem", { name: "vpc" })
    expect(allItems().slice(0, 2)).toEqual(["modules@1", "vpc@2"])
    await userEvent.click(modules)
    expect(screen.queryByRole("treeitem", { name: "vpc" })).toBeNull()
    await userEvent.click(modules)
    expect(screen.getByRole("treeitem", { name: "vpc" })).toBeDefined()
    const folders = main.asked.filter(({ tag }) => tag === "GetRepositoryFolder")
    expect(folders.map(({ payload }) => payload)).toEqual([
      { session: SESSION, block: "repo" },
      { session: SESSION, block: "repo", path: "modules" },
    ])
    expect(main.asked.filter(({ tag }) => tag === "GetRepositoryFile").at(-1)?.payload).toEqual({
      session: SESSION,
      block: "repo",
      path: "main.tf",
    })
  })

  it("switches to Changed files as changes appear, and reads the file picked on All files again as they change", async () => {
    const given: Main = {
      repositories: [INFRA],
      changes: changed([]),
      folder: listed,
      file: (path) => text(path, "# first\n"),
    }
    const { live } = await shown(given)
    await screen.findByRole("tree", { name: "All files" })

    given.changes = changed(["main.tf"])
    ran(live)
    await screen.findByText("1 changed file")
    expect(pressed("Changed files 1")).toBe("true")
    expect(pressed("All files")).toBe("false")

    await userEvent.click(screen.getByRole("button", { name: "All files" }))
    await userEvent.click(await screen.findByRole("treeitem", { name: "main.tf" }))
    expect((await screen.findByTestId("code-file-main.tf")).textContent).toContain("# first")
    given.file = (path) => text(path, "# second\n")
    given.changes = changed(["main.tf", "old.txt"])
    ran(live, { _tag: "Running" })
    await screen.findByText("# second", { exact: false })
    expect(pressed("All files")).toBe("true")
    expect(pressed("Changed files 2")).toBe("false")

    given.changes = fails({
      _tag: "RepositoryUnreadable",
      folder: INFRA.folder,
      message: "git could not list the changes.",
    })
    ran(live)
    await screen.findByRole("button", { name: "Changed files" })
    given.changes = changed(["main.tf", "old.txt"])
    ran(live, { _tag: "Running" })
    await screen.findByRole("button", { name: "Changed files 2" })
    expect(pressed("All files")).toBe("true")
  })

  it("switches from the generated files to the repository's changes as they appear", async () => {
    const given: Main = {
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [INFRA],
      changes: changed([]),
    }
    const { live } = await shown(given)
    await userEvent.click(await screen.findByRole("button", { name: "Generated files 3" }))
    expect(screen.getByText("3 files generated")).toBeDefined()
    given.changes = changed(["main.tf"])
    ran(live)
    await screen.findByText("1 changed file")
    expect(pressed("Repository")).toBe("true")
    expect(pressed("Changed files 1")).toBe("true")
  })

  it("shows what the repository has checked out above its folder: its name, linked to its page, its branch and commit", async () => {
    await shown({
      repositories: [INFRA],
      changes: changed([]),
      info: () => ({
        folder: INFRA.folder,
        ref: "main",
        refType: "branch",
        commit: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
        remoteUrl: "https://github.com/acme/infra.git",
      }),
    })
    const link = await screen.findByRole("link", { name: "acme/infra" })
    expect(link.getAttribute("href")).toBe("https://github.com/acme/infra")
    expect(link.getAttribute("target")).toBe("_blank")
    const line = link.closest("p")
    expect(line?.textContent).toBe("acme/inframain4b825dc")
    expect(within(line as HTMLElement).getByRole("img", { name: "Branch" })).toBeDefined()
    expect(screen.queryByRole("combobox")).toBeNull()
  })

  it("says a tag, or the commit when detached, and why it can't say", async () => {
    const checkout: { value: unknown } = {
      value: { folder: INFRA.folder, ref: "v1.0.0", refType: "tag", commit: "4b825dc642cb" },
    }
    const given: Main = { repositories: [INFRA], changes: changed([]), info: () => checkout.value }
    const { live } = await shown(given)
    const tag = await screen.findByRole("img", { name: "Tag" })
    expect(tag.closest("p")?.textContent).toBe("infrav1.0.04b825dc")

    checkout.value = {
      folder: INFRA.folder,
      ref: "HEAD",
      refType: "detached",
      commit: "4b825dc642cb",
    }
    ran(live)
    const detached = await screen.findByRole("img", { name: "Detached at" })
    expect(detached.closest("p")?.textContent).toBe("infra4b825dc")

    checkout.value = fails({
      _tag: "RepositoryUnreadable",
      folder: INFRA.folder,
      message: `git could not say what ${INFRA.folder} has checked out.`,
    })
    ran(live, { _tag: "Running" })
    await screen.findByText(`git could not say what ${INFRA.folder} has checked out.`)
    expect(screen.getByTitle(INFRA.folder).textContent).toBe("./infra")
  })

  it("shows another of two or more repositories as the person picks it in a dropdown", async () => {
    const MODULES = { block: "modules", folder: "/work/3fa85f64/modules" }
    const { main } = await shown({
      repositories: [INFRA, MODULES],
      changes: (block: string) => (block === "repo" ? changed([]) : changed(["vpc.tf"])),
      info: (block) => ({
        folder: block === "repo" ? INFRA.folder : MODULES.folder,
        ref: "main",
        refType: "branch",
        remoteUrl: `git@github.com:acme/${block === "repo" ? "infra" : "modules"}.git`,
      }),
    })
    const choice = await screen.findByRole("combobox", { name: "Repository shown" })
    await screen.findByRole("option", { name: "acme/modules (main) in ./modules" })
    expect(
      within(choice)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["acme/infra (main) in ./infra", "acme/modules (main) in ./modules"])
    expect((choice as HTMLSelectElement).value).toBe("repo")
    expect(screen.queryByRole("img", { name: "Branch" })).toBeNull()
    expect(screen.getByTitle(INFRA.folder).textContent).toBe("./infra")

    await userEvent.selectOptions(choice, "modules")
    await screen.findByText("1 changed file")
    expect(screen.getByTitle(MODULES.folder).textContent).toBe("./modules")
    expect((choice as HTMLSelectElement).value).toBe("modules")
    const asked = (command: string) =>
      main.asked
        .filter(({ tag }) => tag === command)
        .map(({ payload }) => (payload as { block: string }).block)
    expect(asked("GetRepositoryChanges")).toContain("modules")
    expect(asked("GetRepositoryFolder")).toEqual(["repo", "modules"])
    expect(pressed("Changed files 1")).toBe("true")
  })

  it("says why it can't list the repository's files, or show the file picked", async () => {
    await shown({
      repositories: [INFRA],
      changes: changed([]),
      folder: () =>
        fails({
          _tag: "RepositoryUnreadable",
          folder: INFRA.folder,
          message: `${INFRA.folder} is no longer there.`,
        }),
    })
    expect((await screen.findByRole("alert")).textContent).toBe(
      `${INFRA.folder} is no longer there.`,
    )
    cleanup()

    await shown({
      repositories: [INFRA],
      changes: changed([]),
      folder: listed,
      file: () => fails({ _tag: "NoRepository", session: SESSION, block: "repo" }),
    })
    await userEvent.click(await screen.findByRole("treeitem", { name: "main.tf" }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      "repo has no repository now: it was reset, or runs again.",
    )
    cleanup()

    await shown({
      repositories: [INFRA],
      changes: changed([]),
      folder: (path) =>
        path === undefined
          ? { ...listed(undefined), truncated: true }
          : fails({
              _tag: "RepositoryUnreadable",
              folder: INFRA.folder,
              message: "modules is no longer there.",
            }),
    })
    expect(
      await screen.findByText(
        "The repository's top folder holds more: the panel lists its first 5 entries.",
      ),
    ).toBeDefined()
    expect(screen.queryByRole("alert")).toBeNull()
    await userEvent.click(screen.getByRole("treeitem", { name: "modules" }))
    expect((await screen.findByRole("alert")).textContent).toBe("modules is no longer there.")
    await userEvent.click(screen.getByRole("treeitem", { name: "modules" }))
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

const ADDED = "Added since you last reviewed it"
const MODIFIED = "Modified since you last reviewed it"
const HOLDS = "Has files you haven't reviewed"
const hashOf = (letter: string) => letter.repeat(64)

const reviewing = () => ({
  folder: FOLDER,
  files: [
    { ...text("README.md", "# beta\n"), hash: hashOf("a"), review: { _tag: "Added" } },
    {
      ...text("config/app.yaml", "name: beta\nport: 9090\nlog: on\n"),
      hash: hashOf("b"),
      review: {
        _tag: "Modified",
        lines: { additions: 1, deletions: 2, changed: [{ from: 2, to: 2 }], removedBefore: [3, 4] },
      },
    },
    { ...text("config/static.txt", "unchanged\n"), hash: hashOf("c") },
  ],
})

const marks = (card: HTMLElement) => ({
  changed: Array.from(
    card.querySelectorAll<HTMLElement>("pre [data-changed]"),
    (mark) => mark.dataset.changed,
  ),
  removedBefore: Array.from(
    card.querySelectorAll<HTMLElement>("pre [data-removed-before]"),
    (mark) => mark.dataset.removedBefore,
  ),
})

const described = (name: string) =>
  screen.getByRole("treeitem", { name }).getAttribute("aria-description")

const badges = () =>
  within(tree())
    .getAllByRole("treeitem")
    .map((item) => [item.getAttribute("aria-label"), item.querySelector("i")?.textContent ?? null])

describe("the Files panel as the generated folder is read again", () => {
  const INFRA = { block: "repo", folder: "/work/3fa85f64/infra" }
  const UNREADABLE = `The generated folder ${FOLDER}, or a folder in it, could not be listed.`
  const unreadable = () =>
    fails({ _tag: "GeneratedFolderUnreadable", folder: FOLDER, message: UNREADABLE })
  const readAgain = async (live: ReturnType<typeof makeLiveStore>, reads: () => number) => {
    const before = reads()
    const running = live.get().blocks.size === 0
    act(() =>
      live.set({
        blocks: new Map(
          running
            ? [
                [
                  "app",
                  Schema.decodeUnknownSync(BlockView)(
                    withCanRun({
                      block: "app",
                      tag: "Example",
                      class: "task",
                      status: { _tag: "Running" },
                      actions: ["run"],
                      outputs: {},
                    }),
                  ),
                ],
              ]
            : [],
        ),
      }),
    )
    await waitFor(() => expect(reads()).toBe(before + 1))
    await act(() => Effect.runPromise(Effect.sleep("20 millis")))
  }
  const pressed = (name: RegExp) =>
    screen.getByRole("button", { name }).getAttribute("aria-pressed")

  const side = (name: string | RegExp) =>
    within(screen.getByRole("group", { name: "Files to show" })).getByRole("button", { name })
  const GONE = { folder: FOLDER, files: [] }
  const BACK = { folder: FOLDER, files: TEMPLATE }
  const aways = () =>
    [
      ["a read fails", unreadable(), UNREADABLE],
      ["every file is gone", GONE, APPEAR],
    ] as const
  const readmeFold = () =>
    within(screen.getByTestId("code-file-README.md")).getByRole("button", { name: "README.md" })
  const arrange = async () => {
    await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
    await userEvent.click(screen.getByRole("treeitem", { name: "static.txt" }))
    await userEvent.click(readmeFold())
  }
  const asArranged = () => {
    expect(items()).toEqual(["config@1", "app.yaml@2", "static.txt@2", "README.md@1"])
    expect(screen.getByRole("treeitem", { name: "static.txt" }).getAttribute("aria-selected")).toBe(
      "true",
    )
    expect(readmeFold().getAttribute("aria-expanded")).toBe("false")
  }
  const nothingOfTheList = (said: string) => {
    expect(screen.getByText(said)).toBeDefined()
    expect(screen.queryAllByRole("treeitem")).toEqual([])
    expect(screen.queryByRole("button", { name: "Mark all as reviewed" })).toBeNull()
    expect(screen.queryByRole("button", { name: /^Copy (full|folder) path/ })).toBeNull()
  }

  it.each(aways())(
    "keeps the open folder, the selected file and a folded card while %s, and moves no focus as they come back",
    async (_what, away, said) => {
      const given: Main = { generated: BACK }
      const { split, live, reads } = await shown(given)
      await screen.findByText("3 files generated")
      await arrange()
      const scrollers = () => [
        partIn(split, "files-viewer-scroll")!,
        screen.getByRole("tree", { name: "Generated files" }).parentElement!,
      ]
      const [cardsBox, treeBox] = scrollers()
      cardsBox!.scrollTop = 70
      treeBox!.scrollTop = 50
      const hide = hideIcon()
      hide.focus()
      given.generated = away
      await readAgain(live, reads)
      await readAgain(live, reads)
      nothingOfTheList(said)
      given.generated = BACK
      await readAgain(live, reads)
      asArranged()
      expect(scrollers().map((box) => box.scrollTop)).toEqual([70, 50])
      expect(split.dataset.files).toBe("shown")
      expect(document.activeElement).toBe(hide)
    },
  )

  it.each(aways())(
    "keeps them while %s with a repository open, on Generated files before and after",
    async (_what, away) => {
      const given: Main = {
        generated: BACK,
        repositories: [INFRA],
        changes: { folder: INFRA.folder, files: [], total: 0 },
      }
      const { live, reads } = await shown(given)
      await userEvent.click(await screen.findByRole("button", { name: "Generated files 3" }))
      await arrange()
      given.generated = away
      await readAgain(live, reads)
      expect(screen.queryByRole("treeitem", { name: "static.txt" })).toBeNull()
      given.generated = BACK
      await readAgain(live, reads)
      expect(side(/^Generated files/).getAttribute("aria-pressed")).toBe("true")
      asArranged()
    },
  )

  it("draws the list again as today once the person switches sides by hand", async () => {
    const given: Main = {
      generated: BACK,
      repositories: [INFRA],
      changes: { folder: INFRA.folder, files: [], total: 0 },
    }
    await shown(given)
    await userEvent.click(await screen.findByRole("button", { name: "Generated files 3" }))
    const tabNamed = (name: RegExp) =>
      within(screen.getByRole("group", { name: "Generated files" })).getByRole("button", { name })
    const ways = [
      [() => side("Repository"), () => side(/^Generated files/)],
      [() => tabNamed(/^Pending/), () => tabNamed(/^Generated files/)],
    ] as const
    for (const [away, back] of ways) {
      await arrange()
      asArranged()
      await userEvent.click(away())
      await userEvent.click(back())
      expect(items()).toEqual(["config@1", "README.md@1"])
      expect(readmeFold().getAttribute("aria-expanded")).toBe("true")
    }
  })

  it("stays closed where the person closed it, through every file gone and back", async () => {
    const given: Main = { generated: BACK }
    const { split, live, reads } = await shown(given)
    await screen.findByText("3 files generated")
    await userEvent.click(hideIcon())
    for (const generated of [GONE, BACK]) {
      given.generated = generated
      await readAgain(live, reads)
      expect(split.dataset.files).toBe("hidden")
    }
  })

  it("has no file selected once the selected one is gone for good", async () => {
    const given: Main = { generated: BACK }
    const { live, reads } = await shown(given)
    await screen.findByText("3 files generated")
    await arrange()
    given.generated = { folder: FOLDER, files: TEMPLATE.slice(0, 2) }
    await readAgain(live, reads)
    expect(items()).toEqual(["config@1", "app.yaml@2", "README.md@1"])
    expect(
      screen.queryAllByRole("treeitem").filter((item) => item.ariaSelected === "true"),
    ).toEqual([])
  })

  it("stays on Generated files after a block asks for its changes while a read fails", async () => {
    const given: Main = { generated: BACK }
    const Asks = () => {
      const reveals = useContext(FilesRevealContext)
      return (
        <button type="button" onClick={() => reveals.request("app" as BlockId, "changed")}>
          Show in Files
        </button>
      )
    }
    given.runbook = <Asks />
    const { live, reads } = await shown(given)
    await screen.findByText("3 files generated")
    given.generated = unreadable()
    await readAgain(live, reads)
    await userEvent.click(screen.getByRole("button", { name: "Show in Files" }))
    given.generated = BACK
    given.repositories = [INFRA]
    given.changes = { folder: INFRA.folder, files: [], total: 0 }
    await readAgain(live, reads)
    await waitFor(() => expect(side(/^Generated files/).getAttribute("aria-pressed")).toBe("true"))
  })

  it("stays open with the error after a read that fails once files showed, until one works", async () => {
    const given: Main = { generated: { folder: FOLDER, files: TEMPLATE } }
    const { split, live, reads } = await shown(given)
    await screen.findByText("3 files generated")
    given.generated = unreadable()
    await readAgain(live, reads)
    await readAgain(live, reads)
    expect(split.dataset.files).toBe("shown")
    expect(screen.getByRole("alert").textContent).toBe(UNREADABLE)
    expect(headerButton().getAttribute("aria-label")).toBe("Hide files. 3 files")
    given.generated = { folder: FOLDER, files: TEMPLATE }
    await readAgain(live, reads)
    expect(screen.getByText("3 files generated")).toBeDefined()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("stays on Generated files with the error, and still switches to the repository", async () => {
    const given: Main = {
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [INFRA],
      changes: { folder: INFRA.folder, files: [], total: 0 },
    }
    const { live, reads } = await shown(given)
    await userEvent.click(await screen.findByRole("button", { name: /^Generated files \d/ }))
    given.generated = unreadable()
    await readAgain(live, reads)
    expect(screen.getByRole("alert").textContent).toBe(UNREADABLE)
    expect(side("Generated files").getAttribute("aria-pressed")).toBe("true")
    expect(side("Generated files").textContent).toBe("Generated files")
    await userEvent.click(side("Repository"))
    expect(side("Repository").getAttribute("aria-pressed")).toBe("true")
    expect(screen.queryByRole("alert")).toBeNull()
    await userEvent.click(side("Generated files"))
    expect(screen.getByRole("alert").textContent).toBe(UNREADABLE)
    await userEvent.click(side("Repository"))
    given.generated = { folder: FOLDER, files: TEMPLATE }
    await readAgain(live, reads)
    expect(side(/^Generated files/).textContent).toBe("Generated files 3")
  })

  it("stays hidden, with no switch to Generated files, when no read ever gave a file", async () => {
    const { split } = await shown({
      generated: unreadable(),
      repositories: [],
    })
    await screen.findByRole("alert")
    expect(split.dataset.files).toBe("hidden")
    expect(screen.queryByRole("group", { name: "Files to show" })).toBeNull()
  })

  it("changes nothing it shows for an answer that says the same", async () => {
    const { split, live, reads } = await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      colourer: NO_COLOURS,
    })
    await screen.findByText("3 files generated")
    await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
    const picked = screen.getByRole("treeitem", { name: "app.yaml" })
    await userEvent.click(picked)
    picked.focus()
    const panel = within(split).getByRole("complementary", { name: "Files" })
    panel.scrollTop = 40
    await act(() => Effect.runPromise(Effect.sleep("20 millis")))
    const changed: MutationRecord[] = []
    const observer = new MutationObserver((records) => changed.push(...records))
    observer.observe(panel, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    })
    await readAgain(live, reads)
    changed.push(...observer.takeRecords())
    observer.disconnect()
    expect(changed).toEqual([])
    expect(items()).toHaveLength(4)
    expect(picked.getAttribute("aria-selected")).toBe("true")
    expect(document.activeElement).toBe(picked)
    expect(panel.scrollTop).toBe(40)
  })

  it("keeps the open folder, the focus, the scrolling and each other file's text as one file changes and another goes", async () => {
    const given: Main = { generated: { folder: FOLDER, files: TEMPLATE }, colourer: NO_COLOURS }
    const { split, live, reads, reviews } = await shown(given)
    await screen.findByText("3 files generated")
    await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
    await userEvent.click(screen.getByRole("treeitem", { name: "static.txt" }))
    const focused = screen.getByRole("treeitem", { name: "app.yaml" })
    focused.focus()
    const panel = within(split).getByRole("complementary", { name: "Files" })
    panel.scrollTop = 40
    const readme = fileText("README.md")!
    getSelection()?.selectAllChildren(readme)
    const selected = getSelection()?.toString()
    expect(selected).toContain("This line stays the same.")

    given.generated = {
      folder: FOLDER,
      files: [TEMPLATE[0], text("config/app.yaml", "name: beta\n")],
    }
    await readAgain(live, reads)
    expect(items()).toEqual(["config@1", "app.yaml@2", "README.md@1"])
    expect(fileText("config/app.yaml")?.textContent).toBe("name: beta\n")
    expect(document.activeElement).toBe(focused)
    expect(panel.scrollTop).toBe(40)
    expect(fileText("README.md")).toBe(readme)
    expect(getSelection()?.toString()).toBe(selected)

    await userEvent.click(focused)
    expect(focused.getAttribute("aria-selected")).toBe("true")
    expect(reviews()).toEqual([])
  })

  it("follows the folder every 3 seconds behind the repository, and has no timer once the runbook closes", async () => {
    const every: Array<{ readonly turn: () => void; readonly timer: unknown }> = []
    const set = globalThis.setInterval
    const clear = globalThis.clearInterval
    const setting = spyOn(globalThis, "setInterval").mockImplementation(((
      ...args: Parameters<typeof set>
    ) => {
      const timer = set(...args)
      if (args[1] === 3000) every.push({ turn: args[0] as () => void, timer })
      return timer
    }) as typeof set)
    const cleared = new Set<unknown>()
    const clearing = spyOn(globalThis, "clearInterval").mockImplementation(((
      timer: Parameters<typeof clear>[0],
    ) => {
      cleared.add(timer)
      clear(timer)
    }) as typeof clear)
    try {
      const given: Main = {
        generated: { folder: FOLDER, files: TEMPLATE },
        repositories: [INFRA],
        changes: { folder: INFRA.folder, files: [], total: 0 },
        colourer: NO_COLOURS,
      }
      const { reads } = await shown(given)
      await screen.findByRole("button", { name: "Generated files 3" })
      expect(pressed(/^Repository$/)).toBe("true")
      expect(every).toHaveLength(2)
      await userEvent.click(screen.getByRole("button", { name: "Generated files 3" }))
      const list = screen.getByRole("tree", { name: "Generated files" })
      act(() => every.forEach(({ turn }) => turn()))
      expect(screen.queryByRole("tree", { name: "Generated files" })).toBe(list)
      await act(() => Effect.runPromise(Effect.sleep("20 millis")))
      await userEvent.click(screen.getByRole("button", { name: /^Repository$/ }))
      given.generated = { folder: FOLDER, files: [...TEMPLATE, text("new.txt", "new\n")] }
      act(() => every.forEach(({ turn }) => turn()))
      await screen.findByRole("button", { name: "Generated files 4" })
      await userEvent.click(hideIcon())
      given.generated = {
        folder: FOLDER,
        files: [...TEMPLATE, text("new.txt", "new\n"), text("later.txt", "later\n")],
      }
      act(() => void jest.advanceTimersByTime(3000))
      await screen.findByRole("button", { name: "Generated files 5" })
      expect(screen.getByTestId("files-split").dataset.files).toBe("hidden")
      cleanup()
      expect(every.map(({ timer }) => cleared.has(timer))).toEqual([true, true])
      expect(reads()).toBe(4)
    } finally {
      setting.mockRestore()
      clearing.mockRestore()
    }
  })
})

describe("the generated files' review marks", () => {
  it("marks each file changed since the person reviewed it, its folders, and how many, until Mark all as reviewed reviews them", async () => {
    const generated = reviewing()
    let answer: ((value: unknown) => void) | undefined
    const { reviews } = await shown({
      generated,
      review: () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    })
    await screen.findByText("2 not reviewed")
    expect(screen.getByText("3 files generated").tagName).toBe("SPAN")
    expect(described("README.md")).toBe(ADDED)
    expect(described("config")).toBe(HOLDS)
    await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
    expect(described("app.yaml")).toBe(MODIFIED)
    expect(described("static.txt")).toBeNull()
    expect(badges()).toEqual([
      ["config", ""],
      ["app.yaml", "M"],
      ["static.txt", null],
      ["README.md", "A"],
    ])

    await userEvent.click(screen.getByRole("button", { name: "Mark all as reviewed" }))
    expect(screen.getByTestId("code-file-README.md").dataset.change).toBeUndefined()
    expect(reviews()).toEqual([
      [
        { path: "README.md", hash: hashOf("a") },
        { path: "config/app.yaml", hash: hashOf("b") },
      ],
    ])
    expect(screen.queryByText("2 not reviewed")).toBeNull()
    expect(described("README.md")).toBeNull()
    expect(described("config")).toBeNull()
    expect(screen.queryByRole("button", { name: "Mark all as reviewed" })).toBeNull()

    generated.files = generated.files.map((file) => ({ ...file, review: undefined }))
    await act(async () => answer?.(undefined))
    expect(described("README.md")).toBeNull()
  })

  it("reviews the file picked once another is picked, as it is then, and a file by its card's Dismiss", async () => {
    const generated = reviewing()
    const { reviews, live, reads } = await shown({ generated })
    await screen.findByText("2 not reviewed")
    await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
    await userEvent.click(screen.getByRole("treeitem", { name: "README.md" }))
    expect(reviews()).toEqual([])
    expect(described("README.md")).toBe(ADDED)
    generated.files = [{ ...generated.files[0]!, hash: hashOf("d") }, ...generated.files.slice(1)]
    act(() =>
      live.set({
        ...live.get(),
        blocks: new Map([
          [
            "app",
            Schema.decodeUnknownSync(BlockView)(
              withCanRun({
                block: "app",
                tag: "Example",
                class: "task",
                status: { _tag: "Running" },
                actions: ["run"],
                outputs: {},
                files: [{ path: `${FOLDER}/README.md`, change: "modified" }],
              }),
            ),
          ],
        ]),
      }),
    )
    await waitFor(() => expect(reads()).toBe(2))
    await act(async () => {})
    await userEvent.click(screen.getByRole("treeitem", { name: "static.txt" }))
    await userEvent.click(screen.getByRole("treeitem", { name: "app.yaml" }))
    await act(() => Bun.sleep(100))
    expect(reviews()).toEqual([[{ path: "README.md", hash: hashOf("d") }]])

    const card = screen.getByTestId("code-file-config/app.yaml")
    await userEvent.click(
      within(card).getByRole("button", { name: "Mark as reviewed: config/app.yaml" }),
    )
    expect(reviews().at(-1)).toEqual([{ path: "config/app.yaml", hash: hashOf("b") }])
  })

  it("shows a changed file's summary and lines in its card, and a file the engine marks again keeps its mark", async () => {
    const generated = reviewing()
    await shown({ generated, review: () => fails({ _tag: "UnknownSession", session: SESSION }) })
    await screen.findByText("2 not reviewed")
    const card = (path: string) => screen.getByTestId(`code-file-${path}`)
    expect(card("README.md").dataset.change).toBe("Added")
    expect(card("README.md").querySelector("header")?.textContent).toBe(
      "README.mdAddedMark as reviewed1 line",
    )
    expect(card("config/app.yaml").dataset.change).toBe("Modified")
    expect(card("config/app.yaml").querySelector("header [data-change]")?.textContent).toBe(
      "Modified +1 -2",
    )
    expect(card("config/static.txt").dataset.change).toBeUndefined()
    expect(card("config/app.yaml").querySelector("pre")?.textContent).toBe(
      "name: beta\nport: 9090\nlog: on\n",
    )
    expect(marks(card("config/app.yaml"))).toEqual({ changed: ["2-2"], removedBefore: ["3", "4"] })
    expect(marks(card("README.md"))).toEqual({ changed: [], removedBefore: [] })

    const tick = within(card("README.md"))
      .getByRole("button", { name: "Mark as reviewed: README.md" })
      .querySelector("svg")
    expect(tick?.classList.contains("size-3")).toBe(true)
    await userEvent.click(
      within(card("README.md")).getByRole("button", { name: "Mark as reviewed: README.md" }),
    )
    await screen.findByText("2 not reviewed")
    expect(card("README.md").dataset.change).toBe("Added")
  })

  it("presses nothing with the second click of a double click, after either button that marks files reviewed", async () => {
    for (const name of ["Mark as reviewed: README.md", "Mark all as reviewed"]) {
      await shown({ generated: reviewing() })
      await userEvent.click(await screen.findByRole("button", { name }))
      expect(secondClickArrives()).toBe(false)
      cleanup()
    }
  })

  it("marks each line of a run of changed lines, and no other", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          {
            ...text("runs.txt", "a\nb\nc\nd\ne\n"),
            hash: hashOf("e"),
            review: {
              _tag: "Modified",
              lines: {
                additions: 3,
                deletions: 0,
                changed: [
                  { from: 2, to: 3 },
                  { from: 5, to: 5 },
                ],
                removedBefore: [],
              },
            },
          },
        ],
      },
    })
    await screen.findByText("1 not reviewed")
    expect(marks(screen.getByTestId("code-file-runs.txt"))).toEqual({
      changed: ["2-3", "5-5"],
      removedBefore: [],
    })
    for (const line of [2, 3, 5])
      expect(document.getElementById(`generated-file-runs.txt:${line}`)).not.toBeNull()
    expect(screen.getByRole("button", { name: "Mark as reviewed: runs.txt" }).textContent).toBe(
      "Mark as reviewed",
    )
  })

  it("says beside Generated files that some changed, with a repository shown first", async () => {
    const folder = "/work/3fa85f64/infra"
    await shown({
      generated: reviewing(),
      repositories: [{ block: "repo", folder }],
      changes: { folder, files: [], total: 0 },
    })
    const button = await screen.findByRole("button", { name: "Generated files 3" })
    expect(button.getAttribute("aria-description")).toBe("Some files aren't reviewed")
    expect(within(button).queryByTitle("Some files aren't reviewed")).not.toBeNull()
    await userEvent.click(button)
    await userEvent.click(screen.getByRole("button", { name: "Mark all as reviewed" }))
    expect(button.getAttribute("aria-description")).toBeNull()
    expect(within(button).queryByTitle("Some files aren't reviewed")).toBeNull()
  })

  it("brings a modified file's first change into view as it is picked, and an added file's card", async () => {
    const generated = reviewing()
    await shown({ generated })
    await screen.findByText("2 not reviewed")
    const scrolled = await scrolledTo(async () => {
      await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
      await userEvent.click(screen.getByRole("treeitem", { name: "app.yaml" }))
      await userEvent.click(screen.getByRole("treeitem", { name: "README.md" }))
      await userEvent.click(screen.getByRole("treeitem", { name: "static.txt" }))
    })
    expect(scrolled).toEqual([
      "generated-file-config/app.yaml:2",
      "generated-file-README.md",
      "generated-file-config/static.txt",
    ])
  })
})

describe("the Generated files header's count of files kept as the person changed them", () => {
  const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
  const BLOCK = {
    _tag: "Configured",
    index: 0,
    id: "vpc",
    tag: "Example",
    block: "Example",
    class: "task",
    span: { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } },
    step: true,
    effects: ["files"],
  }
  const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
    ...Schema.encodeSync(DocumentView)(OPENED),
    blocks: [BLOCK],
  })
  const showing = (nextFiles?: NextFilesState) => ({
    blocks: new Map(),
    document: DOCUMENT,
    shown: new Map([[0, { index: 0, ...(nextFiles === undefined ? {} : { nextFiles }) }]]),
  })
  const header = () => screen.getByText("3 files generated").parentElement?.textContent

  it.each([
    [0, ""],
    [1, " · 1 kept as you changed it"],
    [2, " · 2 kept as you changed them"],
  ])("says, for %i kept, %j, before how many changed", async (kept, said) => {
    const files = [
      fileOf("plain.tf"),
      ...["a.tf", "b.tf"].slice(0, kept).map((path) => fileOf(path, "kept")),
    ]
    const { live } = await shown({
      generated: reviewing(),
      next: {
        version: V1,
        folder: `${FOLDER}/vpc`,
        files,
        total: files.length,
        ...(kept === 0 ? {} : { edited: kept, kept }),
        waits: "autoAcceptOff",
      },
    })
    act(() => live.set(showing({ _tag: "Rendered", version: V1 })))
    if (kept > 0) await screen.findByText(said.slice(3))
    await screen.findByText("2 not reviewed")
    expect(header()).toBe(`3 files generated${said} · 2 not reviewedMark all as reviewed`)
  })

  it("tells the runbook which blocks' changes wait, and redraws only who reads one of them", async () => {
    let drawsOfAnother = 0
    const Another = () => {
      useWaiting("db")
      drawsOfAnother++
      return null
    }
    const Reader = () => <output>waiting: {[...useWaitingBlocks().keys()].join()}</output>
    const { live } = await shown({
      next: {
        version: V1,
        folder: FOLDER,
        files: [fileOf("a.tf")],
        total: 1,
        waits: "autoAcceptOff",
      },
      runbook: (
        <>
          <Reader />
          <Another />
        </>
      ),
    })
    const drawn = drawsOfAnother
    const done = Schema.decodeUnknownSync(BlockView)(
      withCanRun({
        block: "vpc",
        tag: "Example",
        class: "task",
        status: { _tag: "Done", outcome: "success" },
        actions: ["run"],
        outputs: {},
      }),
    )
    act(() =>
      live.set({
        ...showing({ _tag: "Rendered", version: V1 }),
        blocks: new Map([["vpc", done]]),
      }),
    )
    await screen.findByText("waiting: vpc")
    expect(drawsOfAnother).toBe(drawn)
  })

  it("keeps the count while the block renders again, and drops it once the block is reset", async () => {
    const files = [fileOf("a.tf", "kept"), fileOf("b.tf", "kept")]
    const { live } = await shown({
      generated: reviewing(),
      next: { version: V1, folder: FOLDER, files, total: 2, edited: 2, kept: 2 },
    })
    act(() => live.set(showing({ _tag: "Rendered", version: V1 })))
    await screen.findByText("2 kept as you changed them")
    await screen.findByText("2 not reviewed")
    act(() => live.set(showing({ _tag: "Rendering" })))
    const rendering = header()
    act(() => live.set(showing()))
    expect([rendering, header()]).toEqual([
      "3 files generated · 2 kept as you changed them · 2 not reviewedMark all as reviewed",
      "3 files generated · 2 not reviewedMark all as reviewed",
    ])
  })

  it("lists a kept file under its block in Generated files, where See them goes from Pending", async () => {
    const next = { version: V1, folder: FOLDER, files: [fileOf("a.tf", "kept")], total: 1 }
    const { live } = await shown({
      generated: reviewing(),
      next: { ...next, edited: 1, kept: 1 },
      settings: { editedFiles: "mine" },
      runbook: blockOf({ ...next, edited: 1, kept: 1 }, { _tag: "Rendered", version: V1 }),
    })
    act(() => live.set(showing({ _tag: "Rendered", version: V1 })))
    await screen.findByText("1 kept as you changed it")
    await userEvent.click(tab(/^Pending/))
    expect(screen.queryByTestId("pending-file-vpc-a.tf")).toBeNull()
    const scrolled = await scrolledTo(() =>
      userEvent.click(screen.getByRole("button", { name: "See them" })),
    )
    expect(scrolled).toEqual(["kept-group-vpc"])
    expect(tab(/^Generated files/).getAttribute("aria-pressed")).toBe("true")
    expect(document.querySelectorAll('[id="kept-group-vpc"]')).toHaveLength(1)
    const file = within(screen.getByTestId("filetree-generated")).getByTestId(
      "pending-file-vpc-a.tf",
    )
    expect(partIn(file, "pending-file-note")?.textContent).toBe(
      "Yours stays. The template's, not written:",
    )
  })
})

describe("the id of a generated file's card", () => {
  it("holds the file's path as one line with each hidden character marked, which its tree item scrolls to", async () => {
    const odd = "in\u202Efra\u200Bx\ty\nz.sh"
    await shown({
      generated: { folder: FOLDER, files: [text(odd, "echo\n"), text("plain.txt", "x\n")] },
    })
    const id = `generated-file-${markedOneLine(odd)}`
    expect(id).toBe("generated-file-in[U+202E]fra[U+200B]x[U+0009]y[U+000A]z.sh")
    const card = await screen.findByTestId(`code-file-${markedOneLine(odd)}`, {
      normalizer: (name) => name,
    })
    expect(card.id).toBe(id)
    expect(document.getElementById(id)).toBe(card)
    expect(document.getElementById("generated-file-plain.txt")).not.toBeNull()
    const scrolled = await scrolledTo(() =>
      userEvent.click(screen.getByRole("treeitem", { name: markedOneLine(odd) })),
    )
    expect(scrolled).toEqual([id])
  })
})

describe("scrolling down past the generated files' marks", () => {
  const laidOut = async (ends: Readonly<Record<string, number>>) => {
    const generated = reviewing()
    const split = await shown({
      generated,
      review: (files) => {
        const paths = new Set((files as ReadonlyArray<{ path: string }>).map(({ path }) => path))
        generated.files = generated.files.map((file) =>
          paths.has(file.path) ? { ...file, review: undefined } : file,
        )
        return undefined
      },
    })
    await screen.findByText("2 not reviewed")
    const panel = partIn(
      screen.getByRole("complementary", { name: "Files" }),
      "files-viewer-scroll",
    )
    if (panel === null) throw new Error("the Files panel drew no viewer to scroll")
    // jsdom lays nothing out: the viewer's top is at 100, and each element ends where `ends` says.
    Object.defineProperty(panel, "scrollTop", { value: 0, writable: true, configurable: true })
    panel.getBoundingClientRect = () => DOMRect.fromRect({ y: 100, height: 600 })
    for (const [id, end] of Object.entries(ends)) {
      const element = document.getElementById(id)
      if (element === null) throw new Error(`nothing is ${id}`)
      element.getBoundingClientRect = () =>
        DOMRect.fromRect({ y: 100 + end - 10 - panel.scrollTop, height: 10 })
    }
    const scrollTo = async (top: number, { byWheel = true } = {}) => {
      if (byWheel) fireEvent.wheel(panel)
      panel.scrollTop = top
      fireEvent.scroll(panel)
      await act(async () => {})
    }
    return { ...split, panel, scrollTo }
  }

  it("reviews a changed file past its last change, or past its card when the engine gives no lines", async () => {
    const { reviews, panel, scrollTo } = await laidOut({
      "generated-file-README.md": 300,
      "generated-file-config/app.yaml:2": 500,
      "generated-file-config/app.yaml:4": 700,
      "generated-file-config/app.yaml": 800,
      "generated-file-config/static.txt": 900,
    })
    expect(partIn(panel, "files-review-room") === null).toBe(false)

    await scrollTo(400, { byWheel: false })
    await scrollTo(250, { byWheel: false })
    expect(reviews()).toEqual([])

    await scrollTo(350)
    expect(reviews()).toEqual([[{ path: "README.md", hash: hashOf("a") }]])
    await scrollTo(650)
    expect(reviews()).toHaveLength(1)
    await scrollTo(750)
    expect(reviews().at(-1)).toEqual([{ path: "config/app.yaml", hash: hashOf("b") }])
    // Not an element: printing one hangs bun's diff.
    await waitFor(() => expect(screen.queryByText(/^\d+ not reviewed$/) === null).toBe(true))
    expect(partIn(panel, "files-review-room") === null).toBe(true)
    expect(reviews()).toHaveLength(2)
  })

  it("reviews no file whose card the person folded, as it shows no change", async () => {
    const { reviews, scrollTo } = await laidOut({
      "generated-file-README.md": 300,
      "generated-file-config/app.yaml:4": 700,
    })
    const readme = screen.getByTestId("code-file-README.md")
    await userEvent.click(within(readme).getByRole("button", { name: "README.md" }))
    expect(readme.querySelector("pre")).toBeNull()
    await scrollTo(350)
    expect(reviews()).toEqual([])
    await scrollTo(750)
    expect(reviews()).toEqual([[{ path: "config/app.yaml", hash: hashOf("b") }]])
  })

  it("reviews none on a scroll up, nor a file already past", async () => {
    const { reviews, scrollTo } = await laidOut({
      "generated-file-README.md": 300,
      "generated-file-config/app.yaml:4": 700,
    })
    await scrollTo(800, { byWheel: false })
    await scrollTo(200)
    await scrollTo(250)
    expect(reviews()).toEqual([])
    await scrollTo(700)
    expect(reviews()).toEqual([
      [
        { path: "README.md", hash: hashOf("a") },
        { path: "config/app.yaml", hash: hashOf("b") },
      ],
    ])
  })
})

/** jsdom lays nothing out and has no pointer capture: this gives the split widths and the divider capture. */
const laidOut = async (given: Main = {}, pane = 637, width = 1280) => {
  const split = await shown(given)
  const runbook = split.split.querySelector("main")?.parentElement ?? null
  const divider = screen.getByRole("separator", { name: "Resize the runbook" })
  if (runbook === null) throw new Error("no pane")
  runbook.getBoundingClientRect = () => {
    const sized = split.split.style.getPropertyValue("--runbook-width")
    return DOMRect.fromRect({ width: sized === "" ? pane : Number.parseFloat(sized), height: 900 })
  }
  Object.defineProperty(split.split, "clientWidth", { configurable: true, value: width })
  let captured = false
  Object.assign(divider, {
    setPointerCapture: () => (captured = true),
    hasPointerCapture: () => captured,
    releasePointerCapture: () => (captured = false),
  })
  await waitFor(() =>
    expect(split.main.asked.some(({ tag }) => tag === "WatchSettings")).toBe(true),
  )
  const down = (x: number) =>
    fireEvent.pointerDown(divider, { button: 0, pointerId: 1, clientX: x })
  const move = (x: number) => fireEvent.pointerMove(divider, { pointerId: 1, clientX: x })
  const up = (x: number) => fireEvent.pointerUp(divider, { pointerId: 1, clientX: x })
  const cancel = () => fireEvent.pointerCancel(divider, { pointerId: 1, clientX: 0 })
  const drag = (from: number, to: number) => {
    down(from)
    if (to !== from) move(to)
    up(to)
  }
  const shownWidth = () =>
    split.split.dataset.sized === undefined
      ? null
      : split.split.style.getPropertyValue("--runbook-width")
  return { ...split, divider, down, move, up, cancel, drag, shownWidth }
}

type Laid = Awaited<ReturnType<typeof laidOut>>

const landed = () =>
  act(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, 15)
      }),
  )

describe("the divider beside the Files panel", () => {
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

  it("keeps the width dragged to when the drag is cancelled, as when it ends", async () => {
    const { down, move, cancel, changes, shownWidth } = await laidOut()
    down(637)
    move(757)
    cancel()
    expect(shownWidth()).toBe("757px")
    expect(await sent(changes, 1)).toEqual([{ runbookWidth: 757 }])
    down(757)
    cancel()
    expect(shownWidth()).toBe("757px")
    await act(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, 30)
        }),
    )
    expect(changes()).toEqual([{ runbookWidth: 757 }])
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
    await act(() => Bun.sleep(100))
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

describe("the divider's presses", () => {
  it("takes a press that moves 4px or less as a click: the divider stays, and nothing is saved", async () => {
    const { down, move, up, cancel, changes, shownWidth } = await laidOut()
    for (const jitter of [1, 2, -2, 4]) {
      down(637)
      move(637 + jitter)
      expect(shownWidth()).toBeNull()
      up(637 + jitter)
    }
    down(637)
    move(639)
    cancel()
    await landed()
    expect(shownWidth()).toBeNull()
    expect(changes()).toEqual([])
  })

  it("saves only the reset of a double-click whose presses jitter", async () => {
    const { down, move, up, divider, changes, shownWidth } = await laidOut()
    down(637)
    move(638)
    up(638)
    down(637)
    move(635)
    up(635)
    fireEvent.doubleClick(divider)
    expect(shownWidth()).toBeNull()
    await landed()
    expect(changes()).toEqual([{ runbookWidth: null }])
  })

  it("drags once a press moves past 4px, and keeps dragging back within it, saving once, on release", async () => {
    const { down, move, up, changes, shownWidth } = await laidOut()
    down(637)
    move(641)
    expect(shownWidth()).toBeNull()
    move(642)
    expect(shownWidth()).toBe("642px")
    move(638)
    expect(shownWidth()).toBe("638px")
    await landed()
    expect(changes()).toEqual([])
    up(638)
    expect(shownWidth()).toBe("638px")
    await landed()
    expect(changes()).toEqual([{ runbookWidth: 638 }])
  })
})

const settingsWith = (width: number | null) => ({
  settings: { ...SETTINGS, runbookWidth: width },
  file: "/s.json",
  problems: [],
})

const askedWidth = Schema.decodeUnknownSync(Settings.fields.runbookWidth)

const settingsEngine = (initial: number | null) => {
  let holds = initial
  const asks: Array<{ readonly width: number | null; readonly answer: (value: unknown) => void }> =
    []
  const answer = async (which: "oldest" | "newest", outcome: "applied" | "refused" = "applied") => {
    const ask = which === "oldest" ? asks.shift() : asks.pop()
    if (ask === undefined) throw new Error("No width is asked for.")
    if (outcome === "refused")
      ask.answer(fails({ _tag: "SettingsNotSaved", file: "/s.json", message: "The disk is full." }))
    else {
      holds = ask.width
      ask.answer({ _tag: "Changed", settings: settingsWith(holds) })
    }
    await landed()
  }
  const echo = async (main: FakeMain) => {
    main.stream("WatchSettings", [settingsWith(holds)])
    await landed()
  }
  const settle = async (
    main: FakeMain,
    which: "oldest" | "newest",
    outcome: "applied" | "refused" = "applied",
  ) => {
    await answer(which, outcome)
    await echo(main)
  }
  return {
    given: {
      settings: { runbookWidth: initial },
      change: (changes: Record<string, unknown>) =>
        new Promise((resolve) => {
          asks.push({ width: askedWidth(changes.runbookWidth), answer: resolve })
        }),
    } satisfies Main,
    asked: () => asks.map(({ width }) => width),
    holds: () => holds,
    answer,
    settle,
    settleAll: async (main: FakeMain, which: "oldest" | "newest") => {
      await landed()
      while (asks.length > 0) {
        await settle(main, which)
        await landed()
      }
    },
    changeElsewhere: async (main: FakeMain, width: number | null) => {
      holds = width
      await echo(main)
    },
  }
}

describe("the divider's saves", () => {
  const dragTo450 = ({ drag }: Laid) => drag(600, 450)
  const cancelledAt450 = ({ down, move, cancel }: Laid) => {
    down(600)
    move(450)
    cancel()
  }
  const reset = ({ divider }: Laid) => fireEvent.doubleClick(divider)
  const arrowRight = ({ divider }: Laid) => fireEvent.keyDown(divider, { key: "ArrowRight" })
  const arrowLeft = ({ divider }: Laid) => fireEvent.keyDown(divider, { key: "ArrowLeft" })

  it.each([
    ["a drag, then a reset", [dragTo450, reset], null],
    ["a reset, then a drag", [reset, dragTo450], "450px"],
    ["a cancelled drag, then an arrow key", [cancelledAt450, arrowRight], "466px"],
  ] as const)(
    "has the engine keep the width asked for last, after %s, and shows it, whatever order the engine answers in",
    async (_, gestures, last) => {
      const engine = settingsEngine(600)
      const laid = await laidOut(engine.given, 600)
      for (const gesture of gestures) gesture(laid)
      await engine.settleAll(laid.main, "newest")
      expect(engine.holds()).toBe(last === null ? null : Number.parseFloat(last))
      expect(laid.shownWidth()).toBe(last)
    },
  )

  it("shows the reset while it is out once the engine refused the drag before it, then the width the engine keeps", async () => {
    const engine = settingsEngine(600)
    const laid = await laidOut(engine.given, 600)
    dragTo450(laid)
    reset(laid)
    await landed()
    await engine.settle(laid.main, "oldest", "refused")
    expect(laid.shownWidth()).toBeNull()
    await engine.settleAll(laid.main, "oldest")
    expect(engine.holds()).toBeNull()
    expect(laid.shownWidth()).toBeNull()
  })

  it("shows the reset while it is out, then the drag's width the engine kept once it refuses the reset", async () => {
    const engine = settingsEngine(600)
    const laid = await laidOut(engine.given, 600)
    dragTo450(laid)
    reset(laid)
    await landed()
    await engine.settle(laid.main, "oldest")
    expect(laid.shownWidth()).toBeNull()
    await landed()
    await engine.settle(laid.main, "oldest", "refused")
    expect(engine.holds()).toBe(450)
    expect(laid.shownWidth()).toBe("450px")
  })

  it("shows the width asked for last while it is out, though an answer before it was for the same width", async () => {
    const engine = settingsEngine(600)
    const laid = await laidOut(engine.given, 600)
    arrowRight(laid)
    arrowRight(laid)
    arrowLeft(laid)
    expect(laid.shownWidth()).toBe("616px")
    await engine.settle(laid.main, "oldest")
    expect(laid.shownWidth()).toBe("616px")
    await engine.settle(laid.main, "oldest")
    expect(engine.holds()).toBe(632)
    expect(engine.asked()).toEqual([616])
    expect(laid.shownWidth()).toBe("616px")
    await engine.settle(laid.main, "oldest")
    expect(laid.changes()).toEqual([
      { runbookWidth: 616 },
      { runbookWidth: 632 },
      { runbookWidth: 616 },
    ])
    expect(engine.holds()).toBe(616)
    expect(laid.shownWidth()).toBe("616px")
  })

  it("shows what the engine holds once it answered, though that is the width the window showed before it asked", async () => {
    const engine = settingsEngine(450)
    const laid = await laidOut(engine.given, 450)
    reset(laid)
    await landed()
    expect(engine.asked()).toEqual([null])
    await engine.answer("oldest")
    expect(laid.shownWidth()).toBeNull()
    await engine.changeElsewhere(laid.main, 450)
    expect(engine.holds()).toBe(450)
    expect(laid.shownWidth()).toBe("450px")
  })
})

describe("a card's syntax colours", () => {
  beforeEach(realTimers)
  const HCL = [
    "# The VPC module, pinned",
    "terraform {",
    '  source = "git::git@github.com:acme/modules.git//vpc?ref=v1.2.0"',
    "}",
    "",
    "inputs = {",
    '  name    = "main"',
    "  num_azs = 3",
    "  enabled = true",
    "}",
    "",
  ].join("\n")
  const YAML = "# The app's settings\nname: main\nport: 8080\ndebug: false\n"
  const longLine = (length: number) => `v = "${"QUJD".repeat(length).slice(0, length - 6)}"`
  const hclOf = (length: number) => HCL.repeat(Math.ceil(length / HCL.length)).slice(0, length)
  const colours = () =>
    waitFor(
      () => expect(document.querySelectorAll('pre [data-colour="colouring"]')).toHaveLength(0),
      { timeout: 5000 },
    )
  const tokens = (path: string, kind = "token") =>
    Array.from(
      screen.getByTestId(`code-file-${path}`).querySelectorAll(`pre .token.${kind}`),
      (token) => token.textContent,
    )

  it("colours an HCL and a YAML file by its language, and keeps its text as it is", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [text("live/terragrunt.hcl", HCL), text("app.yml", YAML)],
      },
    })
    await screen.findByTestId("code-file-live/terragrunt.hcl")
    await colours()
    expect(tokens("live/terragrunt.hcl", "comment")).toEqual(["# The VPC module, pinned"])
    expect(tokens("live/terragrunt.hcl", "string")).toEqual([
      '"git::git@github.com:acme/modules.git//vpc?ref=v1.2.0"',
      '"main"',
    ])
    expect(tokens("live/terragrunt.hcl", "number")).toEqual(["3"])
    expect(tokens("live/terragrunt.hcl", "boolean")).toEqual(["true"])
    expect(tokens("app.yml", "comment")).toEqual(["# The app's settings"])
    expect(tokens("app.yml", "number")).toEqual(["8080"])
    const code = screen.getByTestId("code-file-live/terragrunt.hcl").querySelector("code")
    expect(code?.dataset.numbers?.split("\n")).toHaveLength(10)
    expect(code?.textContent).toBe(HCL)
    const shownText = fileText("live/terragrunt.hcl")
    expect(
      Array.from(shownText?.querySelectorAll("*") ?? [], (element) => element.className).filter(
        (name) => !name.startsWith("token "),
      ),
    ).toEqual([])
    expect(shownText?.querySelectorAll("[style]")).toHaveLength(0)
    expect(
      Array.from(shownText?.childNodes ?? [], (node) => [node.nodeName, node.textContent]).slice(
        0,
        4,
      ),
    ).toEqual([
      ["SPAN", "# The VPC module, pinned"],
      ["#text", "\n"],
      ["SPAN", "terraform"],
      ["#text", " "],
    ])
  })

  it("colours each language runbooks generate, by the file's extension", async () => {
    const coloured: Record<string, readonly [string, string, ReadonlyArray<string>]> = {
      "main.tf": ["terraform {}\n", "keyword", ["terraform"]],
      "prod.tfvars": ['region = "us-east-1"\n', "property", ["region"]],
      "state.tfstate": ['{"version": 4}\n', "property", ['"version"']],
      "data.json": ['{"a": 1}\n', "property", ['"a"']],
      "k8s/deploy.yaml": ["replicas: 2\n", "key", ["replicas"]],
      "run.sh": ['echo "hi"\n', "builtin", ["echo"]],
      "prod.env": ['export A="1"\n', "assign-left", ["A"]],
      "NOTES.MD": ["# Notes\n", "title", ["#", " Notes"]],
      "index.ts": ["let a: string = 1\n", "builtin", ["string"]],
      "main.go": ["package main\n", "keyword", ["package"]],
      "app.py": ["def f(): pass\n", "keyword", ["def", "pass"]],
      "web.eslintrc": ['{"root": true}\n', "property", ['"root"']],
      "web.prettierrc": ['{"semi": false}\n', "property", ['"semi"']],
      "web.babelrc": ['{"presets": []}\n', "property", ['"presets"']],
      "base.tsconfig": ['{"files": []}\n', "property", ['"files"']],
      "base.jsconfig": ['{"include": []}\n', "property", ['"include"']],
      "app.package": ['{"name": "app"}\n', "property", ['"name"']],
    }
    await shown({
      generated: {
        folder: FOLDER,
        files: Object.entries(coloured).map(([path, [body]]) => text(path, body)),
      },
    })
    await screen.findByTestId("code-file-main.tf")
    await colours()
    for (const [path, [, kind, want]] of Object.entries(coloured))
      expect([path, tokens(path, kind)]).toEqual([path, [...want]])
  })

  const drawnTokens = (path: string) =>
    Array.from(screen.getByTestId(`code-file-${path}`).querySelectorAll("pre .token"), (token) => [
      token.className,
      token.textContent,
    ])

  it("colours .tofu as HCL, and .bash, .zsh and .fish as shell, each token as that grammar gives it", async () => {
    const hcl = [
      ["token keyword", "terraform"],
      ["token punctuation", "{"],
      ["token property", "required_version"],
      ["token punctuation", "="],
      ["token string", '"1.6"'],
      ["token punctuation", "}"],
    ]
    const shell = [
      ["token builtin class-name", "echo"],
      ["token string", '"hi"'],
    ]
    const echo = 'echo "hi"\n'
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("main.tofu", 'terraform {\n  required_version = "1.6"\n}\n'),
          text("run.bash", echo),
          text("run.zsh", echo),
          text("run.fish", echo),
        ],
      },
    })
    await screen.findByTestId("code-file-main.tofu")
    await colours()
    expect(drawnTokens("main.tofu")).toEqual(hcl)
    for (const path of ["run.bash", "run.zsh", "run.fish"])
      expect([path, drawnTokens(path)]).toEqual([path, shell])
  })

  it("colours each of the JSON extensions as JSON: a null, and a colon, which HCL's grammar doesn't give", async () => {
    const json = [
      ["token punctuation", "{"],
      ["token property", '"a"'],
      ["token operator", ":"],
      ["token null keyword", "null"],
      ["token punctuation", "}"],
    ]
    const paths = [
      "a.json",
      "a.tfstate",
      "web.eslintrc",
      "web.prettierrc",
      "web.babelrc",
      "base.tsconfig",
      "base.jsconfig",
      "app.package",
    ]
    await shown({
      generated: { folder: FOLDER, files: paths.map((path) => text(path, '{"a": null}\n')) },
    })
    await screen.findByTestId("code-file-a.json")
    await colours()
    for (const path of paths) expect([path, drawnTokens(path)]).toEqual([path, json])
  })

  it("shows a file in no language it colours as plain text, as one text", async () => {
    const plain = {
      ".gitignore": "dist/\n",
      "notes.txt": "a: 1\n",
      Dockerfile: "FROM alpine\n",
      "app.tsx": "const a = <b />\n",
      "page.mdx": "# Page\n",
      ".env": "A=1\n",
      ".eslintrc": '{"root": true}\n',
      "config/.env": "A=1\n",
      "config/.json": '{"a": 1}\n',
      "dir.json/file": '{"a": 1}\n',
    }
    await shown({
      generated: {
        folder: FOLDER,
        files: Object.entries(plain).map(([path, body]) => text(path, body)),
      },
    })
    await screen.findByTestId("code-file-notes.txt")
    await colours()
    for (const [path, body] of Object.entries(plain)) {
      const shownText = fileText(path)
      expect([path, shownText?.childNodes.length, shownText?.textContent]).toEqual([path, 1, body])
    }
  })

  it("colours a text at its limit, and shows a longer one plain, as the docs say", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [text("at.tf", hclOf(MAX_CHARS)), text("past.tf", hclOf(MAX_CHARS + 1))],
      },
    })
    await screen.findByTestId("code-file-past.tf")
    await colours()
    expect(tokens("at.tf").length).toBeGreaterThan(0)
    expect(tokens("past.tf")).toEqual([])
  })

  it("counts its limit in characters, as the docs do, not bytes", async () => {
    const line = "# café, naïve, über\n"
    const atLimit = line.repeat(Math.ceil(MAX_CHARS / line.length)).slice(0, MAX_CHARS)
    expect(new TextEncoder().encode(atLimit).length).toBeGreaterThan(MAX_CHARS)
    await shown({ generated: { folder: FOLDER, files: [text("accents.tf", atLimit)] } })
    await screen.findByTestId("code-file-accents.tf")
    await colours()
    expect(tokens("accents.tf", "comment").length).toBeGreaterThan(0)
  })

  it("shows a text with a line longer than its limit plain, as the docs say", async () => {
    // A long run in a line costs Prism the square of its length.
    expect(longLine(MAX_LINE)).toHaveLength(MAX_LINE)
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("at.tf", `${HCL}${longLine(MAX_LINE)}\n`),
          text("past.tf", `${HCL}${longLine(MAX_LINE + 1)}\n`),
        ],
      },
    })
    await screen.findByTestId("code-file-past.tf")
    await colours()
    expect(tokens("at.tf", "comment")).toEqual(["# The VPC module, pinned"])
    expect(tokens("past.tf")).toEqual([])
  })

  it("counts a last line with no newline after it as any other: at its limit it colours, one past it shows plain", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("at.tf", HCL + longLine(MAX_LINE)),
          text("past.tf", HCL + longLine(MAX_LINE + 1)),
        ],
      },
    })
    await screen.findByTestId("code-file-past.tf")
    await colours()
    expect(tokens("at.tf", "comment")).toEqual(["# The VPC module, pinned"])
    expect(tokens("past.tf")).toEqual([])
  })

  it("colours as far as the docs page says: the characters a card has, a line's, the open cards' in all, and the seconds a card and a page take", () => {
    const docs = readFileSync(
      new URL("../../../../docs/src/content/docs/intro/files_workspace.mdx", import.meta.url),
      "utf8",
    )
    const said = (count: number) => count.toLocaleString("en-US")
    const seconds: Record<number, string> = { 1: "a second", 3: "three seconds" }
    for (const stated of [
      `of more than ${said(MAX_CHARS)} characters`,
      `a line of more than ${said(MAX_LINE)} characters`,
      `up to ${said(BUDGET)} characters in all`,
      `take more than ${seconds[CARD_TIME_MS / 1000]} to find`,
      `at most ${seconds[PAGE_TIME_MS / 1000]} in all`,
    ])
      expect(docs).toContain(stated)
  })

  it("colours the open cards to a total of characters, in the panel's order, skipping a card that would pass it", async () => {
    const sizes = [
      ["1.tf", MAX_CHARS],
      ["2.tf", MAX_CHARS],
      ["3.tf", MAX_CHARS],
      ["4.tf", 8000],
      ["5.tf", MAX_CHARS],
      ["6.tf", 192],
      ["7.tf", 1],
    ] as const
    expect(3 * MAX_CHARS + 8000 + 192).toBe(BUDGET)
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("0-notes.txt", hclOf(MAX_CHARS)),
          ...sizes.map(([path, size]) => text(path, hclOf(size))),
        ],
      },
    })
    await screen.findByTestId("code-file-7.tf")
    await colours()
    expect(sizes.map(([path]) => [path, tokens(path).length > 0])).toEqual([
      ["1.tf", true],
      ["2.tf", true],
      ["3.tf", true],
      ["4.tf", true],
      ["5.tf", false],
      ["6.tf", true],
      ["7.tf", false],
    ])
  })

  it("counts a folded card for nothing: one opened past folded ones that would pass the total colours", async () => {
    const big = ["1.tf", "2.tf", "3.tf", "4.tf", "5.tf"]
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          ...big.map((path) => text(path, hclOf(MAX_CHARS))),
          text("6.tf", HCL),
          ...Array.from({ length: 20 }, (_, i) => text(`pad-${i}.txt`, "pad\n")),
        ],
      },
    })
    const open = async (path: string) => {
      const card = await screen.findByTestId(`code-file-${path}`)
      await userEvent.click(within(card).getByRole("button", { name: path }))
      await colours()
    }
    await open("6.tf")
    expect(tokens("6.tf").length).toBeGreaterThan(0)
    await open("5.tf")
    expect(tokens("5.tf").length).toBeGreaterThan(0)
    expect(tokens("6.tf").length).toBeGreaterThan(0)
  })

  it("shows the largest file the engine gives as plain text", async () => {
    const big = HCL.repeat(Math.ceil(LIMITS.maxGeneratedFileBytes / HCL.length)).slice(
      0,
      LIMITS.maxGeneratedFileBytes,
    )
    await shown({ generated: { folder: FOLDER, files: [text("big.tf", big)] } })
    await screen.findByTestId("code-file-big.tf")
    await colours()
    expect(tokens("big.tf")).toEqual([])
    expect(fileText("big.tf")?.textContent).toBe(big)
  })

  it("draws each hidden character in a coloured text as a mark that says where it is in the file, and keeps the colours around it", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [text("hidden.tf", 'name =\u200B "a\u202Eb" # note\u200B\u200B\nnum = 3\u2066\n')],
      },
    })
    await screen.findByTestId("code-file-hidden.tf")
    await colours()
    const card = screen.getByTestId("code-file-hidden.tf")
    expect(fileText("hidden.tf")?.dataset.colour).toBe("coloured")
    const drawnMarks = marksIn(card)
    expect(drawnMarks.map((mark) => mark.textContent)).toEqual([
      "U+200B",
      "U+202E",
      "U+200B ×2",
      "U+2066",
    ])
    expect(drawnMarks.map((mark) => mark.getAttribute("title"))).toEqual([
      "An invisible character, U+200B, at line 1, column 7",
      "An invisible character, U+202E, at line 1, column 11",
      "2 invisible characters, each U+200B, from line 1, column 21",
      "An invisible character, U+2066, at line 2, column 8",
    ])
    expect(tokens("hidden.tf", "string").join("")).toBe('"ab"')
    expect(tokens("hidden.tf", "comment").join("")).toBe("# note")
    expect(tokens("hidden.tf", "number")).toEqual(["3"])
    expect(fileText("hidden.tf")?.textContent).toBe(
      'name =U+200B "aU+202Eb" # noteU+200B ×2\nnum = 3U+2066\n',
    )
    expect(document.body.innerHTML).not.toMatch(/[\u200B\u202E\u2066]/u)
  })
})

describe("colouring a card off the window's thread", () => {
  beforeEach(realTimers)
  const CARD_TIME = CARD_TIME_MS
  const linesOf = (line: string, size: number) =>
    `${line}\n`.repeat(Math.ceil(size / (line.length + 1))).slice(0, size)
  /** Texts within a card's limits that Prism takes seconds on: its time grows with about the cube of their length. */
  const SLOW: Record<string, string> = {
    "slow.md": linesOf("~*~", MAX_CHARS),
    "slow.sh": linesOf("'`", MAX_CHARS),
  }
  const TERRAGRUNT = [
    'include "root" {',
    "  path = find_in_parent_folders()",
    "}",
    "",
    "terraform {",
    '  source = "git::git@github.com:acme/modules.git//vpc?ref=v1.2.0"',
    "}",
    "",
    "inputs = {",
    '  name    = "main"',
    '  cidr    = "10.0.0.0/16"',
    "  num_azs = 3",
    "}",
    "",
  ].join("\n")
  const MAIN_TF = [
    'variable "name" {',
    "  type = string",
    "}",
    "",
    'resource "aws_vpc" "main" {',
    "  cidr_block           = var.cidr",
    "  enable_dns_hostnames = true",
    "  tags = {",
    "    Name = var.name",
    "  }",
    "}",
    "",
    'output "vpc_id" {',
    "  value = aws_vpc.main.id",
    "}",
    "",
  ].join("\n")
  const REAL: Record<string, string> = {
    "live/terragrunt.hcl": TERRAGRUNT,
    "modules/vpc/main.tf": MAIN_TF,
    "k8s/deploy.yaml": [
      "apiVersion: apps/v1",
      "kind: Deployment",
      "metadata:",
      "  name: web",
      "  labels: { app: web }",
      "spec:",
      "  replicas: 2",
      "  template:",
      "    spec:",
      "      containers:",
      "        - name: web",
      '          image: "nginx:1.27"',
      "          ports:",
      "            - containerPort: 8080 # the app's",
      "",
    ].join("\n"),
    "package.json": `${JSON.stringify(
      {
        name: "web",
        version: "1.0.0",
        private: true,
        scripts: { build: "tsc -b", test: "bun test" },
        dependencies: { react: "^19.0.0" },
      },
      null,
      2,
    )}\n`,
    "scripts/deploy.sh": [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "",
      '# Deploys the stack named by $1, or "dev".',
      'stack="${1:-dev}"',
      'if [[ ! -d "stacks/$stack" ]]; then',
      '  echo "No stack $stack" >&2',
      "  exit 1",
      "fi",
      'cd "stacks/$stack" && terragrunt apply --non-interactive',
      "",
    ].join("\n"),
    "README.md": [
      "# Web",
      "",
      "The **web** service, as the [runbook](./runbook.mdx) set it up.",
      "",
      "- Build it: `bun run build`",
      "- Deploy it: `./scripts/deploy.sh prod`",
      "",
      "```bash",
      "bun install",
      "```",
      "",
    ].join("\n"),
    "src/index.ts": [
      'import { serve } from "bun"',
      "",
      "/** The port the service listens on. */",
      "const PORT = Number(process.env.PORT ?? 8080)",
      "",
      "export function handler(request: Request): Response {",
      "  const url = new URL(request.url)",
      "  return new Response(`Hello from ${url.pathname}`, { status: 200 })",
      "}",
      "",
      "serve({ port: PORT, fetch: handler })",
      "",
    ].join("\n"),
    "cmd/main.go": [
      "package main",
      "",
      "import (",
      '\t"fmt"',
      '\t"os"',
      ")",
      "",
      "// main greets whoever the first argument names.",
      "func main() {",
      '\tname := "world"',
      "\tif len(os.Args) > 1 {",
      "\t\tname = os.Args[1]",
      "\t}",
      '\tfmt.Printf("Hello, %s!\\n", name)',
      "}",
      "",
    ].join("\n"),
    "tools/report.py": [
      "import json",
      "import sys",
      "",
      "",
      "def main(path: str) -> int:",
      '    """Prints the stack outputs in a file."""',
      "    with open(path) as f:",
      "        outputs = json.load(f)",
      "    for name, value in sorted(outputs.items()):",
      '        print(f"{name}: {value}")',
      "    return 0",
      "",
      "",
      'if __name__ == "__main__":',
      "    sys.exit(main(sys.argv[1]))",
      "",
    ].join("\n"),
  }

  const shownText = (path: string) => {
    const found = fileText(path)
    if (found === null) throw new Error(`no text in ${path}'s card`)
    return found
  }
  const tokenCount = (path: string) => shownText(path).querySelectorAll(".token").length

  const wrote = (live: Awaited<ReturnType<typeof shown>>["live"], paths: ReadonlyArray<string>) =>
    act(() =>
      live.set({
        blocks: new Map([
          [
            "app",
            Schema.decodeUnknownSync(BlockView)(
              withCanRun({
                block: "app",
                tag: "Example",
                class: "task",
                status: { _tag: "Running" },
                actions: ["run"],
                outputs: {},
                files: paths.map((path) => ({ path: `${FOLDER}/${path}`, change: "created" })),
              }),
            ),
          ],
        ]),
      }),
    )

  for (const [path, body] of Object.entries(SLOW))
    it(`keeps the window answering while it colours ${path}, which Prism takes seconds on, and shows it plain past a card's time`, async () => {
      const generated = { folder: FOLDER, files: [text("first.tf", MAIN_TF)] }
      const { live } = await shown({ generated })
      await waitFor(() => expect(tokenCount("first.tf")).toBeGreaterThan(0))
      generated.files = [...generated.files, text(path, body), text("next.tf", TERRAGRUNT)]
      wrote(live, [path, "next.tf"])
      await screen.findByTestId(`code-file-${path}`)
      const shownAt = performance.now()
      expect(shownText(path).textContent).toBe(body)
      expect(shownText(path).dataset.colour).toBe("colouring")
      await userEvent.click(screen.getByRole("treeitem", { name: "first.tf" }))
      expect(screen.getByRole("treeitem", { name: "first.tf" }).getAttribute("aria-selected")).toBe(
        "true",
      )
      // Prism on the window's thread would have ended before the click could.
      expect(shownText(path).dataset.colour).toBe("colouring")
      await waitFor(() => expect(shownText(path).dataset.colour).toBe("plain"), {
        timeout: 2 * CARD_TIME,
      })
      expect(performance.now() - shownAt).toBeGreaterThan(0.9 * CARD_TIME)
      expect([tokenCount(path), shownText(path).textContent]).toEqual([0, body])
      await waitFor(() => expect(shownText("next.tf").dataset.colour).toBe("coloured"), {
        timeout: CARD_TIME,
      })
    })

  it("shows a file written again with its new text, plain, until its new colours come", async () => {
    const generated = { folder: FOLDER, files: [text("main.tf", MAIN_TF)] }
    const { live } = await shown({ generated })
    await waitFor(() => expect(shownText("main.tf").dataset.colour).toBe("coloured"))
    const seen: string[] = []
    const card = screen.getByTestId("code-file-main.tf")
    const look = () => {
      const now = `${shownText("main.tf").dataset.colour}: ${shownText("main.tf").textContent === MAIN_TF ? "as it was" : "as it is"}`
      if (seen.at(-1) !== now) seen.push(now)
    }
    const watching = new MutationObserver(look)
    watching.observe(card, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    })
    generated.files = [text("main.tf", TERRAGRUNT)]
    wrote(live, ["main.tf"])
    await waitFor(() => expect(seen.at(-1)).toBe("coloured: as it is"))
    watching.disconnect()
    expect(seen).toEqual(["colouring: as it is", "coloured: as it is"])
    expect(shownText("main.tf").textContent).toBe(TERRAGRUNT)
    expect(shownText("main.tf").querySelector(".token")?.textContent).toBe('"root"')
  })

  it("asks for the cards of one read of the generated files as one page, which shares a page's time, and for a card of the next read as another", async () => {
    const asked: Array<{ readonly page: object; readonly text: string }> = []
    const colourer: Colourer = {
      colour: (page, body, _language, answer) => {
        asked.push({ page, text: body })
        queueMicrotask(() => answer(undefined))
        return () => {}
      },
    }
    const generated = {
      folder: FOLDER,
      files: [text("first.tf", MAIN_TF), text("second.hcl", TERRAGRUNT)],
    }
    const { live } = await shown({ generated, colourer })
    await waitFor(() => expect(asked.map((ask) => ask.text)).toEqual([MAIN_TF, TERRAGRUNT]))
    expect(asked[0]?.page).toBe(asked[1]?.page)
    generated.files = [text("first.tf", MAIN_TF), text("second.hcl", MAIN_TF)]
    wrote(live, ["second.hcl"])
    await waitFor(() => expect(asked).toHaveLength(3))
    expect(asked[2]?.text).toBe(MAIN_TF)
    expect(asked[2]?.page).not.toBe(asked[0]?.page)
  })

  it("colours files as runbooks generate them, each within a card's time", async () => {
    const asked = performance.now()
    await shown({
      generated: {
        folder: FOLDER,
        files: Object.entries(REAL).map(([path, body]) => text(path, body)),
      },
    })
    for (const [path, body] of Object.entries(REAL)) {
      await waitFor(() => expect(tokenCount(path)).toBeGreaterThan(0), { timeout: CARD_TIME })
      expect(shownText(path).textContent).toBe(body)
    }
    expect(performance.now() - asked).toBeLessThan(CARD_TIME)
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

describe("copying from the Files panel", () => {
  const SPACED = "/work/my data/generated"
  const LISTED = "parcel-eta/staging/deployment.yaml"
  const FULL = `${SPACED}/${LISTED}`
  const INFRA = { block: "repo", folder: "/work/3fa85f64/infra" }
  const OVERRIDE = "\u202E"

  const generatedCard = async (path = LISTED) => {
    await shown({ generated: { folder: SPACED, files: [text(path, "kind: Deployment\n")] } })
    return screen.findByTestId(`code-file-${markedOneLine(path)}`, { normalizer: (id) => id })
  }
  const named = (scope: HTMLElement, name: string) => within(scope).getByRole("button", { name })
  const offered = () => screen.getAllByRole("menuitem").map((item) => item.textContent)
  const choose = (name: string) => userEvent.click(screen.getByRole("menuitem", { name }))
  const shellRead = (words: string) =>
    spawnSync("sh", ["-c", `printf %s ${words}`], { encoding: "utf8" }).stdout

  it("copies a generated file's full path as a shell reads it, which its button's name and tooltip say", async () => {
    const written = installClipboard()
    const copy = named(await generatedCard(), "Copy full path")
    expect(copy.getAttribute("title")).toBe(`Copy full path: ${FULL}`)
    await userEvent.click(copy)
    expect(written).toEqual([`'${FULL}'`])
    expect(shellRead(written[0] ?? "")).toBe(FULL)
  })

  it("offers the path and the path quoted for a shell on a right-click, the menu key and Shift+F10", async () => {
    const written = installClipboard()
    const copy = named(await generatedCard(), "Copy full path")
    fireEvent.contextMenu(copy)
    expect(offered()).toEqual(["Copy path", "Copy path quoted for a shell"])
    await choose("Copy path")
    fireEvent.keyDown(copy, { key: "ContextMenu" })
    await choose("Copy path quoted for a shell")
    expect(written).toEqual([FULL, `'${FULL}'`])
    fireEvent.keyDown(copy, { key: "F10", shiftKey: true })
    expect(offered()).toEqual(["Copy path", "Copy path quoted for a shell"])
  })

  it("says why a generated file's path wasn't copied", async () => {
    installClipboard(() => Promise.reject(new Error("Document is not focused.")))
    const card = await generatedCard()
    await userEvent.click(named(card, "Copy full path"))
    expect((await within(card).findByRole("status")).textContent).toBe(
      "Not copied: Document is not focused.",
    )
  })

  it("keeps saying why a path can't be written for a shell, and copies it as it is from the menu", async () => {
    const written = installClipboard()
    const odd = `a${OVERRIDE}b.txt`
    const copy = named(await generatedCard(odd), "Copy full path")
    const title = copy.getAttribute("title") ?? ""
    expect(title.startsWith("Can't copy for a shell, as it holds U+202E")).toBe(true)
    expect(title.endsWith(`. As written: ${SPACED}/a[U+202E]b.txt`)).toBe(true)
    await userEvent.click(copy)
    expect(written).toEqual([])
    fireEvent.contextMenu(copy)
    await choose("Copy path")
    expect(written).toEqual([`${SPACED}/${odd}`])
  })

  it("says what the generated files' folder line is, and copies the folder's full path", async () => {
    const written = installClipboard()
    await generatedCard()
    const line = screen.getByTitle(SPACED)
    expect(line.textContent).toBe("Generated files folder")
    const copy = screen.getByRole("button", { name: "Copy folder path" })
    expect(copy.getAttribute("title")).toBe(`Copy folder path: ${SPACED}`)
    await userEvent.click(copy)
    expect(written).toEqual([`'${SPACED}'`])
  })

  it("copies a repository's file by its path in the repository, and its folder line keeps its text", async () => {
    const written = installClipboard()
    await shown({
      repositories: [INFRA],
      changes: { folder: INFRA.folder, files: [], total: 0 },
      folder: () => ({ folder: INFRA.folder, entries: [{ name: "main.tf", kind: "file" }] }),
      file: (path) => text(path, "# main\n"),
    })
    await userEvent.click(await screen.findByRole("treeitem", { name: "main.tf" }))
    const card = await screen.findByTestId("code-file-main.tf")
    const copy = named(card, "Copy path in the repository")
    expect(copy.getAttribute("title")).toBe("Copy path in the repository: main.tf")
    await userEvent.click(copy)
    expect(screen.getByTitle(INFRA.folder).textContent).toBe("./infra")
    const folder = screen.getByRole("button", { name: "Copy folder path" })
    expect(folder.getAttribute("title")).toBe(`Copy folder path: ${INFRA.folder}`)
    await userEvent.click(folder)
    expect(written).toEqual(["main.tf", INFRA.folder])
  })

  it("draws a file's path as one text, read left to right and whole in its tooltip, to be cut at its start", async () => {
    const path = partIn(await generatedCard(), "files-card-path")
    expect(path?.classList.contains("files-card-cut")).toBe(true)
    expect(path?.getAttribute("title")).toBe(LISTED)
    const drawn = path?.querySelector(":scope > bdi[dir=ltr]")
    expect(Array.from(drawn?.childNodes ?? [], (node) => node.textContent)).toEqual([LISTED])
    expect(path?.textContent).toBe(LISTED)
  })

  it("keeps each name of a right-to-left path in its own place, the text itself in the path's order", async () => {
    const hebrew = "\u05D0/\u05D1/c.txt"
    const path = partIn(await generatedCard(hebrew), "files-card-path")
    expect(path?.textContent).toBe(hebrew)
    expect(Array.from(path?.querySelectorAll("bdi bdi") ?? [], (name) => name.textContent)).toEqual(
      ["\u05D0", "\u05D1", "c.txt"],
    )
  })
})

describe("a folder the Files panel draws", () => {
  const ODD = "/work/s/in\u202Efra\u001B[31m\nx"
  const LAST = "in[U+202E]fra[U+001B][31m[U+000A]x"
  const MARKED = `/work/s/${LAST}`
  const DRAWN = "inU+202EfraU+001B[31mU+000Ax"
  const hiddenIn = (html: string | undefined) =>
    Array.from(html ?? "").filter((one) => "\u202E\u001B\n".includes(one))

  it("marks each hidden character in the generated files' folder, in its hover and its copy button's tooltip, and copies the path as it is", async () => {
    const written = installClipboard()
    const { split } = await shown({ generated: { folder: ODD, files: TEMPLATE } })
    await screen.findByText("3 files generated")
    const path = partIn(split, "files-path")
    if (path === null) throw new Error("no folder")
    const name = path.querySelector("span[title]")
    expect([name?.getAttribute("title"), name?.textContent]).toEqual([
      MARKED,
      "Generated files folder",
    ])
    const copy = within(path).getByRole("button", { name: "Copy folder path" })
    expect(copy.getAttribute("title")).toContain(`As written: ${MARKED}`)
    expect(hiddenIn(path.innerHTML)).toEqual([])
    await userEvent.click(copy)
    expect(written).toEqual([])
    fireEvent.contextMenu(copy)
    await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }))
    expect(written).toEqual([ODD])
  })

  it("marks them in a repository's name, folder and checked-out branch, in its header", async () => {
    await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [{ block: "repo", folder: ODD }],
      changes: { folder: ODD, files: [], total: 0 },
      info: () => ({ folder: ODD, ref: "re\u202Elease", refType: "branch" }),
    })
    const section = await screen.findByTestId("filetree-repository")
    const branch = await within(section).findByRole("img", { name: "Branch" })
    const checkout = partIn(section, "files-checkout")
    const folder = partIn(section, "files-path")?.querySelector("span[title]")
    expect([
      checkout?.querySelector("span")?.textContent,
      branch.parentElement?.textContent,
      folder?.textContent,
      folder?.getAttribute("title"),
    ]).toEqual([DRAWN, "reU+202Elease", `./${DRAWN}`, MARKED])
    expect(within(section).getByRole("button", { name: "Copy folder path" })).toBeDefined()
    expect(hiddenIn(checkout?.innerHTML)).toEqual([])
    expect(hiddenIn(partIn(section, "files-path")?.innerHTML)).toEqual([])
  })

  it("marks them in the name of a repository linked to its web page", async () => {
    await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [{ block: "repo", folder: "/work/s/infra" }],
      changes: { folder: "/work/s/infra", files: [], total: 0 },
      info: () => ({
        folder: "/work/s/infra",
        ref: "main",
        refType: "branch",
        remoteUrl: "git@git.example.com:ac\u202Eme/in\u001B[31mfra.git",
      }),
    })
    const section = await screen.findByTestId("filetree-repository")
    const link = await within(section).findByRole("link")
    expect([link.textContent, marksIn(link).length]).toEqual(["acU+202Eme/inU+001B[31mfra", 2])
    expect(hiddenIn(link.textContent ?? undefined)).toEqual([])
    expect(link.getAttribute("href")).toBe("https://git.example.com/ac%E2%80%AEme/in%1B[31mfra")
  })

  it("marks them in the dropdown of a session's repositories", async () => {
    await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [
        { block: "repo", folder: ODD },
        { block: "other", folder: "/work/s/other" },
      ],
      changes: { folder: ODD, files: [], total: 0 },
      info: (block) => ({
        folder: block === "repo" ? ODD : "/work/s/other",
        ref: "main",
        refType: "branch",
      }),
    })
    const choice = await screen.findByRole("combobox", { name: "Repository shown" })
    await waitFor(() =>
      expect(Array.from(choice.querySelectorAll("option"), (option) => option.textContent)).toEqual(
        [`${LAST} (main) in ./${LAST}`, "other (main) in ./other"],
      ),
    )
    expect(hiddenIn(choice.innerHTML)).toEqual([])
  })
})

describe("where a step's Changed files link opens", () => {
  const SESSION_DIR = "/work/3fa85f64"
  const INFRA = { block: "infra", folder: `${SESSION_DIR}/infra` }
  const INFRA_2 = { block: "infra2", folder: `${SESSION_DIR}/infra-2` }
  const INNER = { block: "inner", folder: `${SESSION_DIR}/infra/modules/vpc` }
  const AROUND = { block: "around", folder: SESSION_DIR }
  const INSIDE = { block: "inside", folder: `${FOLDER}/checkout` }
  const BESIDE = { block: "beside", folder: `${FOLDER}-2` }
  const changes = (block: string) => {
    const repository = [INFRA, INFRA_2, INNER, AROUND, INSIDE, BESIDE].find(
      (one) => one.block === block,
    )
    return {
      folder: repository?.folder,
      files: [
        {
          path: `${block}.tf`,
          change: "modified",
          additions: 1,
          deletions: 0,
          diff: { _tag: "Lines", lines: [{ kind: "addition", text: "x" }] },
        },
      ],
      total: 1,
    }
  }
  const GENERATED = { folder: FOLDER, files: TEMPLATE }
  const link = (firstFile?: string) => (
    <NextFilesView
      heard={(word) => word}
      block={"vpc" as BlockId}
      written={{ files: 1, removed: 0, truncated: false, firstFile }}
      state={undefined}
      shown={undefined}
      act={() => {}}
    />
  )
  const follow = () =>
    userEvent.click(
      within(screen.getByRole("region", { name: "What the block wrote" })).getByRole("button", {
        name: "Changed files",
      }),
    )
  const place = () => {
    const list = screen.queryByTestId("filetree-generated")
    if (list !== null && !list.hidden) return "generated"
    return screen
      .queryAllByTestId(/^diff-file-/)
      .map((card) => card.dataset.testid)
      .join()
  }
  const inRepository = (block: string) => `diff-file-${block}.tf`
  const settle = () => act(() => Effect.runPromise(Effect.sleep("30 millis")))
  const startOn = async (where: "generated" | "repository") => {
    await screen.findByTestId(/^diff-file-/)
    if (where === "generated")
      await userEvent.click(screen.getByRole("button", { name: /^Generated files \d/ }))
  }

  const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
  const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
    ...Schema.encodeSync(DocumentView)(OPENED),
    blocks: [
      {
        _tag: "Configured",
        index: 0,
        id: "vpc",
        tag: "Example",
        block: "Example",
        class: "task",
        span: { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } },
        step: true,
        effects: ["files"],
      },
    ],
  })
  const waitingIn = (folder: string) => ({
    version: V1,
    folder,
    files: [
      {
        path: "a.tf",
        change: "created",
        additions: 1,
        deletions: 0,
        diff: { _tag: "Lines", lines: [{ kind: "addition", text: "x" }] },
      },
    ],
    total: 1,
    waits: "autoAcceptOff",
  })
  const nextFiles = (live: ReturnType<typeof makeLiveStore>, waiting: boolean) =>
    act(() =>
      live.set({
        blocks: new Map(),
        document: DOCUMENT,
        shown: new Map([
          [
            0,
            {
              index: 0,
              ...(waiting ? { nextFiles: { _tag: "Rendered" as const, version: V1 } } : {}),
            },
          ],
        ]),
      }),
    )

  it.each([
    ["wrote generated files with a repository open", `${FOLDER}/README.md`],
    ["ran a command that wrote generated files", `${FOLDER}/logs/run.log`],
    ["only deleted generated files", `${FOLDER}/gone.txt`],
  ])("opens the generated files for a step that %s", async (_, file) => {
    await shown({
      generated: GENERATED,
      repositories: [INFRA],
      changes,
      runbook: link(file),
    })
    await startOn("repository")
    await follow()
    await settle()
    expect(place()).toBe("generated")
    await follow()
    await settle()
    expect(place()).toBe("generated")
  })

  it("shows the empty view of generated files for a step that deleted the last one", async () => {
    await shown({
      generated: { folder: FOLDER, files: [] },
      repositories: [INFRA],
      changes,
      runbook: link(`${FOLDER}/gone.txt`),
    })
    await startOn("repository")
    expect(place()).toBe(inRepository("infra"))
    await follow()
    await settle()
    expect(place()).toBe("")
    screen.getByText(APPEAR)
    const contexts = within(screen.getByRole("group", { name: "Files to show" }))
    const generated = contexts.getByRole("button", { name: /^Generated files/ })
    expect(generated.getAttribute("aria-pressed")).toBe("true")
    await userEvent.click(contexts.getByRole("button", { name: "Repository" }))
    expect(place()).toBe(inRepository("infra"))
  })

  it("opens the generated files for a step with a file waiting there", async () => {
    const { live } = await shown({
      generated: GENERATED,
      repositories: [INFRA],
      changes,
      next: waitingIn(FOLDER),
      runbook: link(`${FOLDER}/README.md`),
    })
    await startOn("repository")
    nextFiles(live, true)
    await settle()
    await follow()
    await settle()
    expect(place()).toBe("generated")
  })

  it("opens the generated files once all that waited has been accepted", async () => {
    const { live } = await shown({
      generated: GENERATED,
      repositories: [INFRA],
      changes,
      next: waitingIn(FOLDER),
      runbook: link(`${FOLDER}/README.md`),
    })
    await startOn("repository")
    nextFiles(live, true)
    await settle()
    nextFiles(live, false)
    await settle()
    await follow()
    await settle()
    expect(place()).toBe("generated")
  })

  it("goes by the folder of what waits before the first file written", async () => {
    const { live } = await shown({
      generated: GENERATED,
      repositories: [INFRA],
      changes,
      next: waitingIn(INFRA.folder),
      runbook: link(`${FOLDER}/README.md`),
    })
    await startOn("generated")
    nextFiles(live, true)
    await settle()
    await follow()
    await settle()
    expect(place()).toBe(inRepository("infra"))
  })

  it("opens the generated files for a step that wrote them with no repository open", async () => {
    await shown({ generated: GENERATED, runbook: link(`${FOLDER}/README.md`) })
    await screen.findByText("3 files generated")
    await follow()
    await settle()
    expect(place()).toBe("generated")
  })

  it.each([
    ["wrote into the repository", [INFRA], `${INFRA.folder}/main.tf`, "infra"],
    ["wrote into the second repository", [INFRA, INFRA_2], `${INFRA_2.folder}/main.tf`, "infra2"],
    ["wrote into a repository inside another", [INFRA, INNER], `${INNER.folder}/main.tf`, "inner"],
    ["wrote into the repository around another", [INNER, INFRA], `${INFRA.folder}/a.tf`, "infra"],
    [
      "wrote into a repository inside the generated folder",
      [INFRA, INSIDE],
      `${INSIDE.folder}/main.tf`,
      "inside",
    ],
    [
      "wrote into a repository named like the generated folder",
      [INFRA, BESIDE],
      `${BESIDE.folder}/main.tf`,
      "beside",
    ],
  ])("opens that repository for a step that %s", async (_, repositories, file, block) => {
    await shown({ generated: GENERATED, repositories, changes, runbook: link(file) })
    await startOn("generated")
    await follow()
    await settle()
    expect(place()).toBe(inRepository(block))
  })

  it("opens the generated files for a step that wrote them inside a repository", async () => {
    await shown({
      generated: GENERATED,
      repositories: [AROUND],
      changes,
      runbook: link(`${FOLDER}/README.md`),
    })
    await startOn("repository")
    await follow()
    await settle()
    expect(place()).toBe("generated")
  })

  it.each([
    ["lists no file", undefined],
    ["wrote outside every folder listed", `${SESSION_DIR}/elsewhere/a.tf`],
  ])("opens the repository, as before, for a step that %s", async (_, file) => {
    await shown({ generated: GENERATED, repositories: [INFRA], changes, runbook: link(file) })
    await startOn("generated")
    await follow()
    await settle()
    expect(place()).toBe(inRepository("infra"))
  })

  it("opens the generated files, as before, for a step that lists no file with no repository open", async () => {
    await shown({ generated: GENERATED, runbook: link() })
    await screen.findByText("3 files generated")
    await follow()
    await settle()
    expect(place()).toBe("generated")
  })

  const held = () => {
    let answer: (value: unknown) => void = () => {}
    const promise = new Promise<unknown>((resolve) => {
      answer = resolve
    })
    return {
      promise,
      answer: async (value: unknown) => {
        answer(value)
        await settle()
      },
    }
  }
  const failedGenerated = fails({
    _tag: "GeneratedFolderUnreadable",
    folder: FOLDER,
    message: "The generated folder could not be listed.",
  })

  it.each([
    ["the generated files are read first", ["generated", "repositories"]],
    ["the repositories are read first", ["repositories", "generated"]],
  ] as const)(
    "waits for both first reads after a click, then opens the repository written, when %s",
    async (_, order) => {
      const reads = { generated: held(), repositories: held() }
      const answers = { generated: GENERATED, repositories: [INFRA, INFRA_2] }
      await shown({
        generated: reads.generated.promise,
        repositories: reads.repositories.promise,
        changes,
        runbook: link(`${INFRA_2.folder}/main.tf`),
      })
      await follow()
      for (const which of order) await reads[which].answer(answers[which])
      expect(place()).toBe(inRepository("infra2"))
    },
  )

  it("waits for the repositories after a click, then opens the generated files written", async () => {
    const repositories = held()
    await shown({
      generated: GENERATED,
      repositories: repositories.promise,
      changes,
      runbook: link(`${FOLDER}/README.md`),
    })
    await settle()
    await follow()
    await repositories.answer([INFRA])
    expect(place()).toBe("generated")
  })

  it("opens the repository written when the first read of the generated files fails", async () => {
    const generated = held()
    const repositories = held()
    await shown({
      generated: generated.promise,
      repositories: repositories.promise,
      changes,
      runbook: link(`${INFRA_2.folder}/main.tf`),
    })
    await follow()
    await generated.answer(failedGenerated)
    await repositories.answer([INFRA, INFRA_2])
    expect(place()).toBe(inRepository("infra2"))
  })

  it("forgets a click once the first reads answered, though the repositories' one failed", async () => {
    const repositories = held()
    const given: Main = {
      generated: GENERATED,
      repositories: repositories.promise,
      changes,
      runbook: link(`${INFRA_2.folder}/main.tf`),
    }
    const { live } = await shown(given)
    await follow()
    await repositories.answer(fails({ _tag: "UnknownSession", session: SESSION }))
    given.repositories = [INFRA, INFRA_2]
    act(() =>
      live.set({
        blocks: new Map([
          [
            "infra",
            Schema.decodeUnknownSync(BlockView)(
              withCanRun({
                block: "infra",
                tag: "Example",
                class: "task",
                status: { _tag: "Running" },
                actions: ["run"],
                outputs: {},
              }),
            ),
          ],
        ]),
      }),
    )
    await screen.findByTestId(/^diff-file-/)
    await settle()
    expect(place()).toBe(inRepository("infra"))
  })

  const stepRan = (live: ReturnType<typeof makeLiveStore>) =>
    act(() =>
      live.set({
        blocks: new Map([
          [
            "infra",
            Schema.decodeUnknownSync(BlockView)(
              withCanRun({
                block: "infra",
                tag: "Example",
                class: "task",
                status: { _tag: "Running" },
                actions: ["run"],
                outputs: {},
              }),
            ),
          ],
        ]),
      }),
    )
  const lands = (where: string) => waitFor(() => expect(place()).toBe(where))
  const openOn = async (repositories: ReadonlyArray<unknown>, file: string) => {
    const given: Main = { generated: GENERATED, repositories, changes, runbook: link(file) }
    const all = await shown(given)
    await screen.findByTestId(/^diff-file-/)
    return { ...all, given }
  }

  it("opens a repository that reaches the list after the click", async () => {
    const { given } = await openOn([INFRA], `${INFRA_2.folder}/main.tf`)
    const next = held()
    given.repositories = next.promise
    await follow()
    expect(place()).toBe(inRepository("infra"))
    await next.answer([INFRA, INFRA_2])
    await lands(inRepository("infra2"))
  })

  const GONE = "That repository is no longer there."
  const unlisted = async () => {
    const all = await openOn([INFRA, INFRA_2], `${INFRA_2.folder}/main.tf`)
    all.given.repositories = [INFRA]
    stepRan(all.live)
    await settle()
    return all
  }

  it("says a repository is gone, and opens it once it is listed again", async () => {
    const { given, live } = await unlisted()
    await follow()
    await waitFor(() => screen.getByText(GONE, { selector: "p" }))
    await waitFor(() =>
      expect(screen.getAllByRole("status").map((each) => each.textContent)).toContain(GONE),
    )
    expect(place()).toBe("")
    await userEvent.click(screen.getByRole("heading", { name: "Files" }))
    screen.getByText(GONE, { selector: "p" })
    await userEvent.click(screen.getByRole("button", { name: "Repository" }))
    expect(screen.queryByText(GONE)).toBeNull()
    expect(place()).toBe(inRepository("infra"))
    await follow()
    await waitFor(() => screen.getByText(GONE, { selector: "p" }))
    given.repositories = [INFRA, INFRA_2]
    ranApp(live)
    await lands(inRepository("infra2"))
    expect(screen.queryByText(GONE)).toBeNull()
  })

  it("shows the generated files when they are asked for over a repository that is gone", async () => {
    await unlisted()
    await follow()
    await waitFor(() => screen.getByText(GONE, { selector: "p" }))
    const tabs = within(screen.getByRole("group", { name: "Generated files" }))
    await userEvent.click(tabs.getByRole("button", { name: "Generated files" }))
    expect(screen.queryByText(GONE)).toBeNull()
    expect(place()).toBe("generated")
  })

  it("waits for a repository that left the list and is back in the answer to the click", async () => {
    const { given } = await unlisted()
    const next = held()
    given.repositories = next.promise
    await follow()
    expect(screen.queryByText(GONE)).toBeNull()
    expect(place()).toBe(inRepository("infra"))
    await next.answer([INFRA, INFRA_2])
    await lands(inRepository("infra2"))
    expect(screen.queryByText(GONE)).toBeNull()
  })

  it("opens a repository inside another at the next click, once the list has it", async () => {
    const { given } = await openOn([INFRA], `${INNER.folder}/main.tf`)
    const next = held()
    given.repositories = next.promise
    await follow()
    expect(place()).toBe(inRepository("infra"))
    await next.answer([INFRA, INNER])
    expect(place()).toBe(inRepository("infra"))
    await follow()
    await lands(inRepository("inner"))
  })

  it("isn't settled by a read that began before the click", async () => {
    const { given, live } = await openOn([INFRA], `${INFRA_2.folder}/main.tf`)
    await startOn("generated")
    const before = held()
    given.repositories = before.promise
    stepRan(live)
    await settle()
    const after = held()
    given.repositories = after.promise
    await follow()
    await before.answer([INFRA])
    expect(place()).toBe("generated")
    await after.answer([INFRA, INFRA_2])
    await lands(inRepository("infra2"))
  })

  it("settles on the first answer after the click, and no later one moves the panel", async () => {
    const { given, live } = await openOn([INFRA], `${INFRA_2.folder}/main.tf`)
    await startOn("generated")
    const next = held()
    given.repositories = next.promise
    await follow()
    expect(place()).toBe("generated")
    await next.answer([INFRA])
    expect(place()).toBe(inRepository("infra"))
    given.repositories = [INFRA, INFRA_2]
    stepRan(live)
    await settle()
    expect(place()).toBe(inRepository("infra"))
  })

  it("settles when the read after the click fails", async () => {
    const { given, live } = await openOn([INFRA], `${INFRA_2.folder}/main.tf`)
    const next = held()
    given.repositories = next.promise
    await follow()
    await next.answer(fails({ _tag: "UnknownSession", session: SESSION }))
    expect(place()).toBe("generated")
    given.repositories = [INFRA, INFRA_2]
    stepRan(live)
    await settle()
    expect(place()).toBe("generated")
  })

  const NONE = { folder: FOLDER, files: [] }
  const repositoryShown = () => {
    const panel = within(screen.getByRole("complementary", { name: "Files" }))
    panel.getByRole("button", { name: "All files" })
    expect(panel.queryByText(APPEAR)).toBeNull()
  }

  it.each([
    ["open", async () => {}, async () => {}],
    [
      "hidden and shown again",
      () => userEvent.click(hideIcon()),
      () => userEvent.click(headerButton()),
    ],
  ])(
    "shows a cloned repository when the generated files asked for are gone, the panel %s",
    async (_, hide, show) => {
      const given: Main = {
        generated: GENERATED,
        repositories: [],
        changes: { folder: INFRA.folder, files: [], total: 0 },
        runbook: link(`${FOLDER}/README.md`),
      }
      const { live } = await shown(given)
      await follow()
      await lands("generated")
      given.generated = NONE
      stepRan(live)
      await waitFor(() => screen.getByText(APPEAR))
      await hide()
      given.repositories = [INFRA]
      ranApp(live)
      await settle()
      await show()
      await waitFor(repositoryShown)
    },
  )

  it("shows a repository that is back after the generated files were asked for", async () => {
    const given: Main = {
      generated: NONE,
      repositories: [INFRA],
      changes,
      runbook: link(`${INFRA.folder}/main.tf`),
    }
    const { live } = await shown(given)
    await screen.findByTestId(/^diff-file-/)
    given.repositories = []
    stepRan(live)
    await settle()
    await follow()
    await waitFor(() => screen.getByText(GONE, { selector: "p" }))
    const tabs = within(screen.getByRole("group", { name: "Generated files" }))
    await userEvent.click(tabs.getByRole("button", { name: "Generated files" }))
    screen.getByText(APPEAR)
    given.repositories = [INFRA]
    ranApp(live)
    await waitFor(repositoryShown)
  })

  it("stays on the generated files the person chose as a repository is cloned", async () => {
    const { given, live } = await openOn([INFRA], `${INFRA.folder}/main.tf`)
    await startOn("generated")
    given.repositories = [INFRA, INFRA_2]
    ranApp(live)
    await settle()
    expect(place()).toBe("generated")
  })

  it("stays on the repository shown as another is cloned with no generated files", async () => {
    const given: Main = { generated: NONE, repositories: [INFRA], changes }
    const { live } = await shown(given)
    await screen.findByTestId(/^diff-file-/)
    given.repositories = [INFRA, INFRA_2]
    ranApp(live)
    await settle()
    expect(place()).toBe(inRepository("infra"))
  })

  const press = (name: string | RegExp) =>
    userEvent.click(
      within(screen.getByRole("complementary", { name: "Files" })).getByRole("button", { name }),
    )

  it.each([
    ["the other view", () => press(/^Generated files \d/), "generated"],
    ["a tab", () => press("All files"), ""],
    [
      "another repository",
      () =>
        userEvent.selectOptions(
          screen.getByRole("combobox", { name: "Repository shown" }),
          "beside",
        ),
      inRepository("beside"),
    ],
    [
      "to hide the panel",
      async () => {
        await press("Hide files")
        await userEvent.click(headerButton())
      },
      inRepository("infra"),
    ],
  ])("leaves the person who chose %s before the answer there", async (_, choose, there) => {
    const { given, split } = await openOn([INFRA, BESIDE], `${INFRA_2.folder}/main.tf`)
    const next = held()
    given.repositories = next.promise
    await follow()
    await choose()
    await next.answer([INFRA, BESIDE, INFRA_2])
    expect(place()).toBe(there)
    expect(split.dataset.files).toBe("shown")
  })

  it("leaves a panel hidden before the answer hidden", async () => {
    const { given, split } = await openOn([INFRA], `${INFRA_2.folder}/main.tf`)
    const next = held()
    given.repositories = next.promise
    await follow()
    await press("Hide files")
    await next.answer([INFRA, INFRA_2])
    expect(split.dataset.files).toBe("hidden")
    expect(place()).toBe(inRepository("infra"))
  })

  it("leaves a narrow window on the runbook when the person went back before the answer", async () => {
    narrow()
    const { given, split } = await openOn([INFRA], `${INFRA_2.folder}/main.tf`)
    const next = held()
    given.repositories = next.promise
    await follow()
    expect(split.dataset.narrow).toBe("files")
    await userEvent.click(screen.getByRole("button", { name: "Back to runbook" }))
    await next.answer([INFRA, INFRA_2])
    expect(split.dataset.narrow).toBe("runbook")
    expect(place()).toBe(inRepository("infra"))
  })

  it("leaves a choice made during the first reads", async () => {
    const generated = held()
    await shown({
      generated: generated.promise,
      repositories: [INFRA, INFRA_2],
      changes,
      runbook: link(`${INFRA_2.folder}/main.tf`),
    })
    await screen.findByTestId(/^diff-file-/)
    await follow()
    await press("All files")
    await generated.answer(GENERATED)
    expect(place()).toBe("")
  })

  it("follows only the newer of two clicks", async () => {
    const second = (
      <NextFilesView
        heard={(word) => word}
        block={"subnet" as BlockId}
        written={{
          files: 1,
          removed: 0,
          truncated: false,
          firstFile: `${BESIDE.folder}/main.tf`,
        }}
        state={undefined}
        shown={undefined}
        act={() => {}}
      />
    )
    const given: Main = {
      generated: GENERATED,
      repositories: [INFRA],
      changes,
      runbook: [
        <div key="1">{link(`${INFRA_2.folder}/main.tf`)}</div>,
        <div key="2">{second}</div>,
      ],
    }
    await shown(given)
    await screen.findByTestId(/^diff-file-/)
    const next = held()
    given.repositories = next.promise
    const links = screen.getAllByRole("button", { name: "Changed files" })
    await userEvent.click(links[0] as HTMLElement)
    await userEvent.click(links[1] as HTMLElement)
    await next.answer([INFRA, INFRA_2, BESIDE])
    await lands(inRepository("beside"))
  })
})

const LISTED = { block: "repo", folder: "/work/3fa85f64/infra" }

let ranTimes = 0
const ranApp = (live: ReturnType<typeof makeLiveStore>) =>
  act(() =>
    live.set({
      blocks: new Map([
        [
          `ran-${++ranTimes}`,
          Schema.decodeUnknownSync(BlockView)(
            withCanRun({
              block: `ran_${ranTimes}`,
              tag: "Example",
              class: "task",
              status: { _tag: "Running" },
              actions: ["run"],
              outputs: {},
            }),
          ),
        ],
      ]),
    }),
  )

const VIEW_TOP = 100
const VIEW_HEIGHT = 500
const BAR_HEIGHT = 40

const laidOutRunbook = (steps = 1) => (
  <>
    <nav className="page-bar" />
    <div data-runbook-page="1" data-at="0" data-tall="4000">
      <section className="block-frame" aria-label="First step" data-at="600" data-tall="300">
        <button type="button" data-at="640">
          Verify
        </button>
        <input aria-label="Name" data-at="700" />
      </section>
      {Array.from({ length: steps }, (_, at) => (
        <section key={at} className="block-frame" data-at={1500 + at * 200} data-tall="100">
          <p>A step</p>
        </section>
      ))}
    </div>
  </>
)

describe("what the person used last in the runbook, as the Files panel comes and goes", () => {
  const prototype = window.Element.prototype
  const rect = prototype.getBoundingClientRect
  const matchMedia = window.matchMedia
  const observer = globalThis.ResizeObserver
  let scrollTop = 0
  let end = { shown: 10_000, hidden: 10_000 }
  let measured = 0
  let wide = true
  const widthFollowers = new Set<() => void>()

  const split = () => screen.getByTestId("files-split")
  const files = () => split().dataset.files as "shown" | "hidden"
  // The narrower column wraps the text above a thing into more lines, so it stands a fifth lower.
  const down = (element: Element) =>
    Number(element.getAttribute("data-at")) * (files() === "shown" ? 1.2 : 1)

  beforeEach(() => {
    scrollTop = 0
    end = { shown: 10_000, hidden: 10_000 }
    wide = true
    prototype.getBoundingClientRect = function (this: Element) {
      measured++
      if (this.matches("main")) return DOMRect.fromRect({ y: VIEW_TOP, height: VIEW_HEIGHT })
      if (this.matches("nav")) return DOMRect.fromRect({ y: VIEW_TOP, height: BAR_HEIGHT })
      const tall = Number(this.getAttribute("data-tall") ?? 20)
      return DOMRect.fromRect({ y: VIEW_TOP + down(this) - scrollTop, height: tall })
    }
    window.matchMedia = () =>
      ({
        get matches() {
          return wide
        },
        addEventListener: (_: string, changed: () => void) => widthFollowers.add(changed),
        removeEventListener: (_: string, changed: () => void) => widthFollowers.delete(changed),
      }) as unknown as MediaQueryList
    Reflect.set(
      globalThis,
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
  })

  afterEach(() => {
    prototype.getBoundingClientRect = rect
    window.matchMedia = matchMedia
    Reflect.set(globalThis, "ResizeObserver", observer)
  })

  const opened = async (given: Main = {}, steps = 1, content = laidOutRunbook(steps)) => {
    const panel = await shown(Object.assign(given, { runbook: content }))
    const runbook = panel.split.querySelector("main")!
    Object.defineProperty(runbook, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (to: number) => {
        scrollTop = Math.max(0, Math.min(to, end[files()]))
      },
    })
    await screen.findByText(APPEAR)
    return { ...panel, runbook }
  }

  const scrollTo = (runbook: HTMLElement, to: number) => {
    scrollTop = to
    fireEvent.scroll(runbook)
  }
  const show = () => userEvent.click(headerButton())
  const hide = () => userEvent.click(hideIcon())
  const check = () => screen.getByRole("button", { name: "Verify" })
  const step = () => screen.getByRole("region", { name: "First step" })
  const topOf = (element: Element) => element.getBoundingClientRect().top - VIEW_TOP
  const bottomOf = (element: Element) => element.getBoundingClientRect().bottom - VIEW_TOP

  it.each<[string, () => unknown, () => Element]>([
    ["pressed", () => userEvent.click(check()), check],
    [
      "typed in",
      () => fireEvent.input(screen.getByRole("textbox", { name: "Name" })),
      () => screen.getByRole("textbox", { name: "Name" }),
    ],
    [
      "reached with Tab",
      () => {
        check().focus()
        fireEvent.keyUp(check(), { key: "Tab" })
      },
      check,
    ],
    ["jumped to", () => act(() => tellJumped(step())), step],
  ])("stays at its height, shown and hidden, once %s", async (_, use, element) => {
    const { runbook } = await opened()
    scrollTo(runbook, 400)
    await use()
    const before = topOf(element())
    await show()
    expect(files()).toBe("shown")
    expect(topOf(element())).toBeCloseTo(before)
    const focused = document.activeElement
    await hide()
    expect(topOf(element())).toBeCloseTo(before)
    expect(focused).not.toBe(element())
  })

  it("is the last one used", async () => {
    const { runbook } = await opened()
    scrollTo(runbook, 400)
    await userEvent.click(check())
    const name = screen.getByRole("textbox", { name: "Name" })
    await userEvent.click(name)
    const before = topOf(name)
    await show()
    expect(topOf(name)).toBeCloseTo(before)
  })

  it.each<[string, number, (element: Element) => number]>([
    ["its step's bottom edge", 400, bottomOf],
    ["its step's top edge, with the bottom out of view", 200, topOf],
  ])("gives way to %s once it has left the page", async (_, at, edge) => {
    const { runbook } = await opened()
    scrollTo(runbook, at)
    await userEvent.click(check())
    const button = check()
    const parent = button.parentElement!
    button.remove()
    const before = edge(step())
    await show()
    expect(edge(step())).toBeCloseTo(before)
    await hide()
    parent.prepend(button)
    await show()
    expect(edge(step())).toBeCloseTo(before)
  })

  it("gives way to its step once it is scrolled out of view", async () => {
    const { runbook } = await opened()
    scrollTo(runbook, 400)
    await userEvent.click(check())
    scrollTo(runbook, 660)
    const before = bottomOf(step())
    await show()
    expect(bottomOf(step())).toBeCloseTo(before)
  })

  it("gives way to its step once it is behind the chapter bar", async () => {
    const { runbook } = await opened()
    scrollTo(runbook, 400)
    await userEvent.click(check())
    scrollTo(runbook, 620)
    const before = bottomOf(step())
    await show()
    expect(bottomOf(step())).toBeCloseTo(before)
  })

  describe("with neither it nor its step in view", () => {
    const LONG = "abcdefghi ".repeat(60)
    const range = window.Range.prototype
    const rangeRect = range.getBoundingClientRect

    beforeEach(() => {
      const element = prototype.getBoundingClientRect
      // A paragraph's lines hold half as many characters in the narrower column.
      const perLine = () => (files() === "shown" ? 10 : 20)
      prototype.getBoundingClientRect = function (this: Element) {
        const laid = element.call(this)
        if (!this.hasAttribute("data-lines")) return laid
        const height = Math.ceil(this.textContent!.length / perLine()) * 20
        return DOMRect.fromRect({ y: laid.top, height })
      }
      range.getBoundingClientRect = function (this: Range) {
        const node = this.startContainer
        if (node instanceof Element)
          return node.firstElementChild?.getBoundingClientRect() ?? DOMRect.fromRect({})
        const whole = node.parentElement!.getBoundingClientRect()
        if (this.endOffset - this.startOffset !== 1) return whole
        measured++
        const line = Math.floor(this.startOffset / perLine())
        return DOMRect.fromRect({ y: whole.top + line * 20, height: 20 })
      }
    })

    afterEach(() => {
      range.getBoundingClientRect = rangeRect
    })

    const textAt = (label: string, offset: number) => {
      const found = document.createRange()
      const written = screen.getByTestId(label).firstChild!
      found.setStart(written, offset)
      found.setEnd(written, offset + 1)
      return found.getBoundingClientRect().top - VIEW_TOP
    }

    const paragraph = (label: string, at: number, content = LONG) => (
      <p data-testid={label} data-at={at} data-lines="">
        {content}
      </p>
    )

    const page = (...parts: ReadonlyArray<ReactNode>) => (
      <>
        <nav className="page-bar">Chapter 1 of 2</nav>
        <div data-runbook-page="1" data-at="0" data-tall="40000">
          {parts}
        </div>
      </>
    )

    const kept = async (label: string, offset: number) => {
      const before = textAt(label, offset)
      await show()
      expect(textAt(label, offset)).toBeCloseTo(before)
      await hide()
      expect(textAt(label, offset)).toBeCloseTo(before)
    }

    it("keeps the line under the chapter bar of a paragraph that starts above the view", async () => {
      const { runbook } = await opened({}, 1, page(paragraph("long", 300)))
      scrollTo(runbook, 400)
      expect(textAt("long", 140)).toBe(BAR_HEIGHT)
      await kept("long", 140)
    })

    it("keeps the same words through a hide and a show", async () => {
      const { runbook } = await opened({}, 1, page(paragraph("long", 300)))
      await show()
      scrollTo(runbook, 620)
      expect(textAt("long", 150)).toBe(BAR_HEIGHT)
      await hide()
      await show()
      expect(textAt("long", 150)).toBe(BAR_HEIGHT)
    })

    it.each<[string, ReactNode]>([
      [
        "a list",
        <ul key="list" data-at="300" data-tall="900">
          <li data-at="300" data-tall="900">
            {paragraph("found", 300)}
          </li>
        </ul>,
      ],
      [
        "a table, past a cell that ends above the view",
        <table key="table" data-at="300" data-tall="900">
          <tbody data-at="300" data-tall="900">
            <tr data-at="300" data-tall="900">
              <td data-at="300" data-tall="900">
                {paragraph("short", 300, "Name")}
              </td>
              <td data-at="300" data-tall="900">
                {paragraph("found", 300)}
              </td>
            </tr>
          </tbody>
        </table>,
      ],
      [
        "a code block whose copy button, after the code, is above the view",
        <div key="code" data-at="300" data-tall="900">
          <pre data-at="300" data-tall="900">
            {paragraph("found", 300)}
          </pre>
          <button type="button" data-at="300" data-tall="28">
            Copy
          </button>
        </div>,
      ],
      [
        "a part that has no box of its own",
        <div key="contents" data-tall="0">
          {paragraph("found", 300)}
        </div>,
      ],
    ])("keeps the text in %s", async (_, part) => {
      const { runbook } = await opened({}, 1, page(part))
      scrollTo(runbook, 400)
      await kept("found", 140)
    })

    it("keeps the first text in view under a picture", async () => {
      const picture = <img alt="" data-at="300" data-tall="400" />
      const { runbook } = await opened({}, 1, page(picture, paragraph("under", 700)))
      scrollTo(runbook, 400)
      await kept("under", 0)
    })

    it("leaves the scroll alone where no text is in view", async () => {
      const picture = <img alt="" data-at="300" data-tall="2000" />
      const { runbook } = await opened({}, 1, page(picture, paragraph("far", 2400)))
      scrollTo(runbook, 400)
      await show()
      expect(scrollTop).toBe(400)
    })

    it("stays at the top of the page", async () => {
      await opened({}, 1, page(paragraph("long", 100)))
      await show()
      expect(scrollTop).toBe(0)
    })

    it("measures few pieces of a long runbook", async () => {
      const reads: number[] = []
      for (const count of [10, 1000]) {
        const parts = Array.from({ length: count }, (_, at) => (
          <Fragment key={at}>{paragraph(`p${at}`, 300 + at * 1200)}</Fragment>
        ))
        const { runbook } = await opened({}, 1, page(...parts))
        scrollTo(runbook, 400 + 1200 * (count / 2))
        measured = 0
        await show()
        reads.push(measured)
        cleanup()
      }
      expect(reads[1]! - reads[0]!).toBeLessThan(20)
      expect(reads[1]).toBeLessThan(80)
    })
  })

  it("comes as close as the end of the page lets it", async () => {
    const { runbook } = await opened()
    end = { shown: 420, hidden: 10_000 }
    scrollTo(runbook, 400)
    await userEvent.click(check())
    await show()
    expect(scrollTop).toBe(420)
  })

  it("is measured from where the page was last scrolled to, whatever the browser moved since", async () => {
    const { runbook } = await opened()
    scrollTo(runbook, 400)
    await userEvent.click(check())
    const before = topOf(check())
    scrollTop = 380
    await show()
    expect(topOf(check())).toBeCloseTo(before)
  })

  it.each<[string, (main: Main) => void]>([
    ["the first generated file", (main) => (main.generated = { folder: FOLDER, files: TEMPLATE })],
    ["the first repository", (main) => (main.repositories = [LISTED])],
  ])("stays at its height as Files opens by itself with %s", async (_, arrive) => {
    const given: Main = { generated: { folder: FOLDER, files: [] }, changes: undefined }
    const { runbook, live } = await opened(given)
    scrollTo(runbook, 400)
    await userEvent.click(check())
    const before = topOf(check())
    arrive(given)
    given.changes = { folder: LISTED.folder, files: [], total: 0 }
    ranApp(live)
    await waitFor(() => expect(files()).toBe("shown"))
    expect(topOf(check())).toBeCloseTo(before)
  })

  it("shows Files at once after a reload that left it open, and keeps the page where it is as the files come", async () => {
    const listing = Promise.withResolvers<unknown>()
    const { split: drawn } = await shown({
      generated: listing.promise,
      kept: { session: SESSION, open: true, opens: "held" },
    })
    expect(drawn.dataset.files).toBe("shown")
    const runbook = drawn.querySelector("main")!
    Object.defineProperty(runbook, "scrollTop", { value: 400, writable: true, configurable: true })
    await act(async () => listing.resolve({ folder: FOLDER, files: TEMPLATE }))
    await screen.findByText("3 files generated")
    expect([drawn.dataset.files, runbook.scrollTop]).toEqual(["shown", 400])
  })

  it("stays at its height as the palette shows and hides Files", async () => {
    let palette: GeneratedFilesShown | undefined
    const { runbook } = await opened({ palette: (published) => (palette = published) })
    scrollTo(runbook, 400)
    await userEvent.click(check())
    const before = topOf(check())
    act(() => palette?.press())
    expect(files()).toBe("shown")
    expect(topOf(check())).toBeCloseTo(before)
    act(() => palette?.press())
    expect(files()).toBe("hidden")
    expect(topOf(check())).toBeCloseTo(before)
  })

  it("keeps a step's link at its height as the link opens Files", async () => {
    const Link = () => {
      const reveals = useContext(FilesRevealContext)
      return (
        <button
          type="button"
          data-at="650"
          onClick={() => reveals.request("app" as BlockId, "changed")}
        >
          Changed files
        </button>
      )
    }
    const panel = await shown({
      runbook: (
        <>
          {laidOutRunbook()}
          <Link />
        </>
      ),
    })
    const runbook = panel.split.querySelector("main")!
    Object.defineProperty(runbook, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (to: number) => {
        scrollTop = to
      },
    })
    scrollTo(runbook, 400)
    const link = screen.getByRole("button", { name: "Changed files" })
    const before = topOf(link)
    await userEvent.click(link)
    expect(files()).toBe("shown")
    expect(topOf(link)).toBeCloseTo(before)
  })

  it("leaves the page to a hold that is already keeping a place", async () => {
    const { runbook } = await opened()
    scrollTo(runbook, 400)
    await userEvent.click(check())
    const kept = keepHeight(runbook, step(), 200)
    await show()
    expect(scrollTop).toBe(400)
    kept.stop()
    await hide()
    expect(scrollTop).toBe(272)
  })

  it("keeps what a hold is keeping at its height at once, before any size is told", async () => {
    const { runbook } = await opened()
    Object.defineProperty(runbook, "clientHeight", { value: VIEW_HEIGHT })
    scrollTo(runbook, 400)
    const before = topOf(check())
    const kept = keepHeight(runbook, check(), before)
    await show()
    expect(topOf(check())).toBeCloseTo(before)
    kept.stop()
  })

  it("moves nothing below 1250 px, or as the window crosses it", async () => {
    const { runbook } = await opened()
    const resize = (next: boolean) =>
      act(() => {
        wide = next
        for (const changed of widthFollowers) changed()
      })
    resize(false)
    scrollTo(runbook, 400)
    await userEvent.click(check())
    await show()
    expect(scrollTop).toBe(400)
    resize(true)
    expect(scrollTop).toBe(400)
  })

  it("reads no more of a runbook of 1000 steps than of one", async () => {
    const reads: number[] = []
    for (const steps of [1, 1000]) {
      const { runbook } = await opened({}, steps)
      scrollTo(runbook, 400)
      await userEvent.click(check())
      measured = 0
      await show()
      reads.push(measured)
      cleanup()
    }
    expect(reads[0]).toBeGreaterThan(0)
    expect(reads[1]).toBe(reads[0]!)
    expect(reads[0]).toBeLessThan(12)
  })

  it("stops listening for jumps once the session's panel is gone", async () => {
    const listening = new Set<unknown>()
    const added = spyOn(window, "addEventListener")
    const removed = spyOn(window, "removeEventListener")
    try {
      await opened()
      cleanup()
      for (const [type, listener] of added.mock.calls)
        if (type === "runbooks:jumped") listening.add(listener)
      for (const [type, listener] of removed.mock.calls)
        if (type === "runbooks:jumped") listening.delete(listener)
      expect(added.mock.calls.some(([type]) => type === "runbooks:jumped")).toBe(true)
      expect(listening.size).toBe(0)
    } finally {
      added.mockRestore()
      removed.mockRestore()
    }
  })
})

describe("a Files panel that opened by itself", () => {
  const NONE = { folder: FOLDER, files: [] }
  const SOME = { folder: FOLDER, files: TEMPLATE }

  it("stays open when the files go, says there are none, and shows them as they come back", async () => {
    const given: Main = { generated: SOME }
    const { split, live } = await shown(given)
    await screen.findByText("3 files generated")
    given.generated = NONE
    ranApp(live)
    await screen.findByText(APPEAR)
    expect(split.dataset.files).toBe("shown")
    given.generated = SOME
    ranApp(live)
    await screen.findByText("3 files generated")
    expect(split.dataset.files).toBe("shown")
  })

  it("stays open when its repository goes", async () => {
    const given: Main = {
      repositories: [LISTED],
      changes: { folder: LISTED.folder, files: [], total: 0 },
    }
    const { split, live } = await shown(given)
    await waitFor(() => expect(split.dataset.files).toBe("shown"))
    given.repositories = []
    ranApp(live)
    await screen.findByText(APPEAR)
    expect(split.dataset.files).toBe("shown")
  })

  it("starts closed in another session that has no files", async () => {
    const given: Main = { generated: SOME }
    await shown(given)
    await screen.findByText("3 files generated")
    cleanup()
    const { split } = await shown()
    await screen.findByText(APPEAR)
    expect(split.dataset.files).toBe("hidden")
  })
})

describe("hiding the Files panel", () => {
  const matchMedia = window.matchMedia
  const followers = new Set<() => void>()
  let wide = true

  beforeEach(() => {
    wide = true
    window.matchMedia = () =>
      ({
        get matches() {
          return wide
        },
        addEventListener: (_: string, changed: () => void) => followers.add(changed),
        removeEventListener: (_: string, changed: () => void) => followers.delete(changed),
      }) as unknown as MediaQueryList
  })

  afterEach(() => {
    window.matchMedia = matchMedia
  })

  const resize = (to: "wide" | "narrow") =>
    act(() => {
      wide = to === "wide"
      for (const changed of followers) changed()
    })
  const button = (name: string) => screen.getByRole("button", { name })
  const press = (name: string) => userEvent.click(button(name))
  const opened = async (given: Main = {}) => {
    const panel = await shown({ generated: { folder: FOLDER, files: TEMPLATE }, ...given })
    await screen.findByText("3 files generated")
    return panel
  }
  const at = (split: HTMLElement) => [split.dataset.files, split.dataset.narrow]
  const focused = () =>
    document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent

  const click = (element: HTMLElement) => userEvent.click(element)
  const back = () => button("Back to runbook")
  const heading = () => screen.getByRole("heading", { name: "Files" })
  const Asks = () => {
    const reveals = useContext(FilesRevealContext)
    return (
      <button type="button" onClick={() => reveals.request("app" as BlockId, "changed")}>
        Show in Files
      </button>
    )
  }

  it.each(["button", "back"] as const)(
    "goes back to the runbook by the %s, and gives the keyboard to the Files button",
    async (way) => {
      wide = false
      const { split } = await opened()
      await click(headerButton())
      expect(document.activeElement).toBe(heading())
      await click(way === "back" ? back() : headerButton())
      expect(split.dataset.narrow).toBe("runbook")
      expect(document.activeElement).toBe(headerButton())
    },
  )

  it.each(["button", "back"] as const)(
    "gives the keyboard back to the step's link that opened Files, by the %s",
    async (way) => {
      wide = false
      const { split } = await opened({ runbook: <Asks /> })
      await press("Show in Files")
      expect(split.dataset.narrow).toBe("files")
      expect(document.activeElement).toBe(heading())
      await click(way === "back" ? back() : headerButton())
      expect(document.activeElement).toBe(button("Show in Files"))
      await press("Show in Files")
      expect(split.dataset.narrow).toBe("files")
    },
  )

  it("gives it to the Files button when the link that opened Files is gone", async () => {
    wide = false
    await opened({ runbook: <Asks /> })
    await press("Show in Files")
    button("Show in Files").remove()
    await click(back())
    expect(document.activeElement).toBe(headerButton())
  })

  it("forgets the link once the Files button or the command opens Files", async () => {
    wide = false
    let palette: GeneratedFilesShown | undefined
    await opened({ runbook: <Asks />, palette: (published) => (palette = published) })
    await press("Show in Files")
    await click(back())
    act(() => palette?.press())
    expect(document.activeElement).toBe(heading())
    act(() => palette?.press())
    expect(document.activeElement).toBe(headerButton())
  })

  it("leaves the keyboard on a step's link from 1250 px up", async () => {
    const { split } = await opened({ runbook: <Asks /> })
    await press("Hide files")
    await press("Show in Files")
    expect(split.dataset.files).toBe("shown")
    expect(document.activeElement).toBe(button("Show in Files"))
  })

  it("has Back to runbook only below 1250 px, and the panel's Hide files only from there up", async () => {
    await opened()
    expect(screen.queryByRole("button", { name: "Back to runbook" })).toBeNull()
    expect(hideIcon()).toBeDefined()
    resize("narrow")
    expect(back().hasAttribute("data-find-ignore")).toBe(true)
    expect(heading().getAttribute("tabindex")).toBe("-1")
    expect(
      within(screen.getByRole("complementary", { name: "Files" })).queryByRole("button", {
        name: "Hide files",
      }),
    ).toBeNull()
  })

  it("keeps the keyboard on the Files button from 1250 px up, and takes it there from the panel", async () => {
    const { split } = await opened()
    await click(headerButton())
    expect(split.dataset.files).toBe("hidden")
    expect(document.activeElement).toBe(headerButton())
    await click(headerButton())
    expect(split.dataset.files).toBe("shown")
    expect(document.activeElement).toBe(headerButton())
    await click(hideIcon())
    expect(split.dataset.files).toBe("hidden")
    expect(document.activeElement).toBe(headerButton())
  })

  it.each([
    ["shown", "files"],
    ["shown", "runbook"],
    ["hidden", "files"],
    ["hidden", "runbook"],
  ] as const)("keeps %s when wide and %s when narrow across 1250 px", async (files, view) => {
    const { split } = await opened()
    if (files === "hidden") await click(hideIcon())
    resize("narrow")
    await click(headerButton())
    if (view === "runbook") await click(back())
    for (const width of ["wide", "narrow", "wide"] as const) {
      resize(width)
      expect(at(split)).toEqual([files, view])
    }
  })

  it.each(["shown", "hidden"] as const)(
    "leaves a narrow window on what it showed, with the wide one then %s",
    async (files) => {
      wide = false
      const { split } = await opened()
      await click(headerButton())
      resize("wide")
      if (files === "hidden") await click(hideIcon())
      resize("narrow")
      expect(at(split)).toEqual([files, "files"])
    },
  )

  it("in a window that was never wide, leaves the wide one to open by itself", async () => {
    wide = false
    const { split } = await opened()
    await click(headerButton())
    await click(back())
    resize("wide")
    expect(split.dataset.files).toBe("shown")
  })

  it("gives the Files button the keyboard when Back to runbook goes with the width", async () => {
    wide = false
    await opened()
    await click(headerButton())
    back().focus()
    resize("wide")
    expect(document.activeElement).toBe(headerButton())
  })

  it("gives the Files button the keyboard when Hide files goes with the width", async () => {
    const { split } = await opened()
    hideIcon().focus()
    resize("narrow")
    expect(split.dataset.narrow).toBe("runbook")
    expect(document.activeElement).toBe(headerButton())
  })

  it("takes no keyboard at the width when nothing had it", async () => {
    wide = false
    await opened()
    await click(headerButton())
    back().focus()
    back().blur()
    await click(document.body)
    resize("wide")
    expect(document.activeElement).toBe(document.body)
  })

  it.each([
    ["in the panel", () => hideIcon(), () => headerButton()],
    ["outside it", () => button("Show in Files"), () => button("Show in Files")],
  ])("hides by the command with the keyboard %s", async (_where, from, to) => {
    let palette: GeneratedFilesShown | undefined
    const { split } = await opened({
      runbook: <Asks />,
      palette: (published) => (palette = published),
    })
    from().focus()
    act(() => palette?.press())
    expect(split.dataset.files).toBe("hidden")
    expect(document.activeElement).toBe(to())
  })

  it.each(["wide", "narrow"] as const)(
    "does one thing while Enter is held on the Files button, %s",
    async (width) => {
      wide = width === "wide"
      const { split } = await opened()
      const was = at(split)
      headerButton().focus()
      await userEvent.keyboard("{Enter>3/}")
      expect(at(split)).toEqual(width === "wide" ? ["hidden", was[1]] : [was[0], "files"])
    },
  )

  it("does one thing while Enter is held on Back to runbook", async () => {
    wide = false
    const { split } = await opened()
    await click(headerButton())
    back().focus()
    await userEvent.keyboard("{Enter>3/}")
    expect(split.dataset.narrow).toBe("runbook")
    expect(document.activeElement).toBe(headerButton())
  })

  it("does one thing while Enter is held on the panel's Hide files", async () => {
    const { split } = await opened()
    hideIcon().focus()
    await userEvent.keyboard("{Enter>3/}")
    expect(split.dataset.files).toBe("hidden")
    expect(document.activeElement).toBe(headerButton())
  })

  it.each([
    ["Hide the file tree", "Show the file tree"],
    ["Show the file tree", "Hide the file tree"],
  ])("does one thing while Enter is held on %s", async (held, after) => {
    await opened()
    if (held === "Show the file tree") await press("Hide the file tree")
    button(held).focus()
    await userEvent.keyboard("{Enter>2/}")
    expect(focused()).toBe(after)
  })
})

describe("the Files button's badge, and where it opens Files", () => {
  const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
  const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
    ...Schema.encodeSync(DocumentView)(OPENED),
    blocks: [
      {
        _tag: "Configured",
        index: 0,
        id: "vpc",
        tag: "Example",
        block: "Example",
        class: "task",
        span: { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } },
        step: true,
        effects: ["files"],
      },
    ],
  })
  const WAITING = {
    version: V1,
    folder: FOLDER,
    files: [
      {
        path: "a.tf",
        change: "created",
        additions: 1,
        deletions: 0,
        diff: { _tag: "Lines", lines: [{ kind: "addition", text: "x" }] },
      },
    ],
    total: 1,
    waits: "autoAcceptOff",
  }
  const UNREVIEWED = {
    folder: FOLDER,
    files: TEMPLATE.map((file) => ({ ...file, review: { _tag: "Added" } })),
  }
  const template = (nextFiles?: NextFilesState, ran = 0) => ({
    blocks: new Map(
      ran === 0
        ? []
        : [
            [
              "app",
              Schema.decodeUnknownSync(BlockView)(
                withCanRun({
                  block: "app",
                  tag: "Example",
                  class: "task",
                  status: { _tag: "Running" },
                  actions: ["run"],
                  outputs: {},
                }),
              ),
            ],
          ],
    ),
    document: DOCUMENT,
    shown: new Map([[0, { index: 0, ...(nextFiles === undefined ? {} : { nextFiles }) }]]),
  })
  const RENDERED = { _tag: "Rendered", version: V1 } as const
  const said = () => headerButton().getAttribute("aria-label")
  const badge = () => headerButton().querySelector<HTMLElement>("span + span")
  const drawn = () => [badge()?.textContent, badge()?.dataset.tone]
  const hidden = async (given: Main) => {
    const panel = await shown(given)
    await screen.findByText("3 files generated")
    await userEvent.click(hideIcon())
    return panel
  }

  it("counts the generated files, blue until each is reviewed", async () => {
    await shown({ generated: UNREVIEWED })
    await screen.findByText("3 not reviewed")
    expect(drawn()).toEqual(["3", "unreviewed"])
    expect(badge()?.getAttribute("aria-hidden")).toBe("true")
    expect(said()).toBe("Hide files. 3 of 3 not reviewed")
    await userEvent.click(screen.getByRole("button", { name: "Mark all as reviewed" }))
    expect(drawn()).toEqual(["3", "reviewed"])
    expect(said()).toBe("Hide files. 3 files")
  })

  it("says the button's own words in its tooltip", async () => {
    await shown({ generated: UNREVIEWED })
    await screen.findByText("3 not reviewed")
    await userEvent.hover(headerButton())
    expect((await screen.findByRole("tooltip")).textContent).toBe(said()!)
  })

  it("says there are more files than it read, and stays blue once those are reviewed", async () => {
    await shown({ generated: { ...UNREVIEWED, truncated: true } })
    await screen.findByText("3 not reviewed")
    expect(drawn()).toEqual(["3+", "unreviewed"])
    expect(said()).toBe("Hide files. 3 of more than 3 not reviewed")
    await userEvent.click(screen.getByRole("button", { name: "Mark all as reviewed" }))
    expect(drawn()).toEqual(["3+", "unreviewed"])
    expect(said()).toBe("Hide files. more than 3 files")
  })

  it("keeps what waits while the template works out its next files, and a press still opens Pending", async () => {
    const { live } = await hidden({ generated: UNREVIEWED, next: WAITING })
    act(() => live.set(template(RENDERED)))
    await waitFor(() => expect(said()).toBe("Show files. 1 change waits"))
    act(() => live.set(template({ _tag: "Rendering" })))
    expect(drawn()).toEqual(["1", "pending"])
    await userEvent.click(headerButton())
    expect(tab(/^Pending/).getAttribute("aria-pressed")).toBe("true")
  })

  const HELD = {
    version: V1,
    folder: FOLDER,
    files: [fileOf("main.tf", "held")],
    total: 1,
    edited: 1,
    held: 1,
  }

  it.each([
    ["a change that waits", WAITING, {}, null, null],
    ["a file held", HELD, { editedFiles: "ask" }, "held", "1 held"],
  ])(
    "gives the Pending tab the Files button's number for %s",
    async (_, next, settings, tone, title) => {
      const { live } = await hidden({ generated: UNREVIEWED, next, settings })
      act(() => live.set(template(RENDERED)))
      await waitFor(() => expect(drawn()).toEqual(["1", tone ?? "pending"]))
      await userEvent.click(headerButton())
      const number = tab(/^Pending/).querySelector("span")
      expect([
        number?.textContent,
        number?.getAttribute("data-tone"),
        number?.getAttribute("title"),
      ]).toEqual(["1", tone, title])
      act(() => live.set(template()))
      const panel = within(screen.getByRole("complementary", { name: "Files" }))
      expect(panel.getByRole("status").textContent).toBe(
        "Nothing waits. Changes a block has not written yet, and files held for you, appear here.",
      )
      expect(tab(/^Pending/).getAttribute("aria-pressed")).toBe("true")
    },
  )

  it("opens Files at Pending from the block's Review in Pending, over the runbook when narrow, and from the Files button", async () => {
    narrow()
    const { split, live } = await shown({
      generated: UNREVIEWED,
      next: HELD,
      settings: { editedFiles: "ask" },
      runbook: blockOf(HELD, RENDERED),
    })
    act(() => live.set(template(RENDERED)))
    await waitFor(() => expect(drawn()).toEqual(["1", "held"]))
    await userEvent.click(screen.getByRole("button", { name: "Review in Pending" }))
    expect(secondClickArrives()).toBe(false)
    expect(split.dataset.narrow).toBe("files")
    expect(tab(/^Pending/).getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("pending-file-vpc-main.tf")).toBeDefined()
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Files" }))
    await userEvent.click(tab(/^Generated files/))
    await userEvent.click(screen.getByRole("button", { name: "Back to runbook" }))
    await userEvent.click(headerButton())
    expect(tab(/^Pending/).getAttribute("aria-pressed")).toBe("true")
  })

  it("opens at the generated files once nothing waits at the Pending tab it was left at", async () => {
    const { live } = await hidden({ generated: UNREVIEWED, next: WAITING })
    act(() => live.set(template(RENDERED)))
    await waitFor(() => expect(said()).toBe("Show files. 1 change waits"))
    await userEvent.click(headerButton())
    await userEvent.click(headerButton())
    act(() => live.set(template()))
    await waitFor(() => expect(drawn()).toEqual(["3", "unreviewed"]))
    await userEvent.click(headerButton())
    expect(tab(/^Generated files/).getAttribute("aria-pressed")).toBe("true")
    expect(tab(/^Pending/).getAttribute("aria-pressed")).toBe("false")
  })

  it("stays at Pending at a repository's first change while changes wait", async () => {
    const changes = {
      folder: LISTED.folder,
      files: [{ path: "main.tf", change: "created", additions: 1, deletions: 0 }],
      total: 1,
    }
    const given: Main = { generated: UNREVIEWED, next: WAITING }
    const { live } = await hidden(given)
    act(() => live.set(template(RENDERED)))
    await waitFor(() => expect(said()).toBe("Show files. 1 change waits"))
    await userEvent.click(headerButton())
    given.repositories = [LISTED]
    given.changes = {
      ...changes,
      files: changes.files.map((file) => ({ ...file, diff: { _tag: "Binary" } })),
    }
    act(() => live.set(template(RENDERED, 1)))
    await screen.findByRole("button", { name: "Changed files 1" })
    expect(tab(/^Pending/).getAttribute("aria-pressed")).toBe("true")
  })

  it("keeps the last number through a read that fails, and Files as it was", async () => {
    const given: Main = { generated: UNREVIEWED }
    const { split, live, reads } = await hidden(given)
    const before = reads()
    given.generated = fails({
      _tag: "GeneratedFolderUnreadable",
      folder: FOLDER,
      message: "Unreadable.",
    })
    ranApp(live)
    await waitFor(() => expect(reads()).toBeGreaterThan(before))
    await screen.findByText("Unreadable.")
    expect(drawn()).toEqual(["3", "unreviewed"])
    expect(split.dataset.files).toBe("hidden")
  })

  it("has no number, and Files stays closed, when the first read fails", async () => {
    const { split } = await shown({
      generated: fails({
        _tag: "GeneratedFolderUnreadable",
        folder: FOLDER,
        message: "Unreadable.",
      }),
    })
    await screen.findByText("Unreadable.")
    expect(badge()).toBeNull()
    expect(said()).toBe("Show files")
    expect(split.dataset.files).toBe("hidden")
  })

  it("has no number for a cloned repository, which opens Files all the same", async () => {
    const { split } = await shown({
      repositories: [LISTED],
      changes: { folder: LISTED.folder, files: [], total: 0 },
    })
    await waitFor(() => expect(split.dataset.files).toBe("shown"))
    expect(badge()).toBeNull()
    expect(said()).toBe("Hide files")
  })
})
