import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import { DocumentView, SessionSummary } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import type { Following } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { NOTHING_PRESSED } from "./pressed.ts"
import { makeSettingsStore } from "./settings.ts"
import { installDom } from "./testDom.ts"
import { makeTrustingStore } from "./trust.ts"
import { makeNotKeptStore } from "./hidden.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { ViewsContext } = await import("./frame.tsx")
const { Runbook } = await import("./runbook.tsx")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands, WindowCommandsContext } = await import("./palette/windowCommands.ts")
const { FindBar } = await import("./find/findBar.tsx")
const { find } = await import("./find/commands.ts")
const { landOnRow } = await import("./step.ts")
const { keepPlace, takePlace } = await import("./place.ts")
quickTimers()

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

// jsdom has no checkVisibility: this answers as Chromium does for `hidden`.
const ownCheckVisibility = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility")
beforeEach(() => {
  Element.prototype.checkVisibility = function (this: Element) {
    return this.closest("[hidden]") === null
  }
})
afterEach(() => {
  if (ownCheckVisibility === undefined) Reflect.deleteProperty(Element.prototype, "checkVisibility")
  else Object.defineProperty(Element.prototype, "checkVisibility", ownCheckVisibility)
})

type TreeNode = DocumentView["tree"]

const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
  name: "needle",
  path: "/work/needle/runbook.mdx",
  blocks: 0,
  openedBy: "person",
})

const text = (value: string): TreeNode => ({ type: "text", value })
const p = (...children: TreeNode[]): TreeNode => ({ type: "paragraph", children })
const words = (value: string) => p(text(value))
const heading = (depth: number, value: string): TreeNode => ({
  type: "heading",
  depth,
  children: [text(value)],
})
const link = (url: string, value: string): TreeNode => ({
  type: "link",
  url,
  children: [text(value)],
})
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

const block = (index: number, more: Record<string, unknown>) => ({
  _tag: "Configured",
  index,
  span: SPAN,
  step: false,
  effects: [],
  props: {},
  class: "display",
  ...more,
})
const part = (index: number, title: string) =>
  block(index, { tag: "Part", block: "Part", title, props: { title }, page: { noun: "part" } })

const documentOf = (children: ReadonlyArray<TreeNode>, title?: string) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children },
    ...(title === undefined ? {} : { title }),
    blocks: [part(0, "One"), part(1, "Two"), block(2, { tag: "Hint", block: "Hint" })],
    warnings: [],
  })

const INTRO: ReadonlyArray<TreeNode> = [
  { type: "definition", identifier: "d", url: "https://example.com" },
  heading(1, "Launch it"),
  words("Read this needle first."),
  {
    type: "list",
    children: [{ type: "listItem", checked: false, children: [words("Notes read")] }],
  },
  {
    type: "mdxJsxFlowElement",
    name: "details",
    props: {},
    children: [
      { type: "mdxJsxFlowElement", name: "summary", props: {}, children: [text("More")] },
      heading(3, "Shut away"),
    ],
  },
  at(2),
  { type: "list", children: [{ type: "listItem", children: [at(2)] }] },
  heading(2, "Who to ask"),
]

const CHAPTERS: ReadonlyArray<TreeNode> = [
  at(0, heading(2, "Plan"), p(link("#runbook-section-2", "Ask someone"))),
  words("Between."),
  at(1, heading(2, "Build"), p(link("#runbook-section-2", "Ask again"))),
  words("After."),
]

const DOCUMENT = documentOf([...INTRO, ...CHAPTERS], "Launch a service")
const chaptersAfter = (...intro: TreeNode[]) => documentOf([...intro, ...CHAPTERS], "Named")

const PartView: View<Schema.Json, Schema.Json, Schema.Json> = ({ children }) => (
  <section>{children}</section>
)
const HintView: View<Schema.Json, Schema.Json, Schema.Json> = () => <p>A block of its own</p>

async function page(
  shown: DocumentView = DOCUMENT,
  place?: ReturnType<typeof takePlace>,
): Promise<ReturnType<typeof makeWindowCommands>> {
  const live = makeLiveStore()
  live.set({ blocks: new Map(), document: shown, shown: new Map() })
  const following: Following = {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    pressed: NOTHING_PRESSED,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    tick: () => Effect.void,
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    reloadRunbook: () => {},
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
    suggest: () => Effect.succeed({ _tag: "NotOffered" }),
  }
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  const pane = document.body.appendChild(document.createElement("div"))
  pane.style.overflowY = "auto"
  render(
    <FollowingContext value={following}>
      <WindowCommandsContext value={commands}>
        <ViewsContext value={{ Part: PartView, Hint: HintView }}>
          <Runbook session={session} document={shown} place={place} />
        </ViewsContext>
        <FindBar />
      </WindowCommandsContext>
    </FollowingContext>,
    { container: pane },
  )
  return commands
}

const wrappers = () => [...document.querySelectorAll(".runbook-intro")]
const folded = () => wrappers().map((each) => each.hasAttribute("hidden"))
const line = () => document.querySelector<HTMLElement>(".runbook-intro-line")
const button = () => screen.getByRole("button", { name: "Introduction" })
const goOn = () => fireEvent.click(screen.getByRole("button", { name: /^Next part/ }))
const goBack = () => fireEvent.click(screen.getByRole("button", { name: /^Previous part/ }))

async function scrolls(during: () => Promise<void> | void) {
  const asked: string[] = []
  const prototype = globalThis.window.Element.prototype
  const own = prototype.scrollIntoView
  prototype.scrollIntoView = function (this: Element) {
    asked.push(this.textContent ?? "")
  }
  try {
    await during()
  } finally {
    prototype.scrollIntoView = own
  }
  return asked
}

describe("the introduction of a runbook with chapters", () => {
  it("folds the text above the first chapter, and no block or anything that holds one", async () => {
    await page()
    expect(wrappers().map((each) => each.textContent)).toEqual([
      "Launch itRead this needle first.Notes readMoreShut away",
      "Who to ask",
    ])
    expect(folded()).toEqual([false, false])
    expect(line()).toBeNull()
    expect(document.querySelector(".runbook-intro-end")).toBeNull()

    goOn()
    expect(folded()).toEqual([true, true])
    for (const kept of screen.getAllByText("A block of its own"))
      expect(kept.closest("[hidden], .runbook-intro")).toBeNull()
    for (const shown of ["Between.", "After."])
      expect(screen.getByText(shown).closest("[hidden], .runbook-intro")).toBeNull()
    expect(line()!.nextElementSibling).toBe(wrappers()[0]!)
  })

  it("opens and folds from its line, which holds the page's first-level heading while the text's is folded", async () => {
    const user = userEvent.setup()
    await page()
    goOn()
    const title = () => line()!.querySelector(".runbook-intro-title")!
    expect(line()!.textContent).toBe("Launch a service›Introduction")
    expect(title().tagName).toBe("H1")
    expect(button().getAttribute("aria-expanded")).toBe("false")
    expect(button().title).toBe("Show the introduction")

    await user.click(button())
    expect(folded()).toEqual([false, false])
    expect(document.activeElement).toBe(button())
    expect(button().getAttribute("aria-expanded")).toBe("true")
    expect(button().title).toBe("Hide the introduction")
    expect(title().tagName).toBe("SPAN")
    expect(wrappers().at(-1)!.nextElementSibling!.className).toBe("runbook-intro-end")

    await user.click(button())
    expect(folded()).toEqual([true, true])
    expect(document.querySelector(".runbook-intro-end")).toBeNull()
  })

  it("opens once for Enter held down on its button, and folds at the next press", async () => {
    const user = userEvent.setup()
    await page()
    goOn()
    button().focus()
    await user.keyboard("{Enter}")
    expect(folded()).toEqual([false, false])
    expect(fireEvent.keyDown(button(), { key: "Enter", repeat: true })).toBe(false)
    expect(fireEvent.keyDown(button(), { key: "Enter" })).toBe(true)
  })

  it("stays as left in every later chapter, and keeps ticks and opened parts over moves", async () => {
    const user = userEvent.setup()
    await page()
    const tick = screen.getByRole<HTMLInputElement>("checkbox")
    const details = document.querySelector("details")!
    await user.click(tick)
    details.open = true

    goOn()
    await user.click(button())
    goBack()
    expect(line()).toBeNull()
    expect(folded()).toEqual([false, false])
    goOn()
    expect(folded()).toEqual([false, false])
    expect(screen.getByRole<HTMLInputElement>("checkbox")).toBe(tick)
    expect(tick.checked).toBe(true)
    expect(details.open).toBe(true)
  })

  it("is the title alone, with no button, where only a title stands there", async () => {
    await page(chaptersAfter(heading(1, "Only this")))
    goOn()
    expect(line()!.textContent).toBe("Named")
    expect(within(line()!).getByRole("heading", { level: 1 })).toBeDefined()
    expect(within(line()!).queryByRole("button")).toBeNull()
    expect(folded()).toEqual([true])
  })

  const MARKED_HEADING: TreeNode = {
    type: "heading",
    depth: 1,
    children: [text("Launch "), { type: "inlineCode", value: "it" }, text("\u202Enow")],
  }
  it.each<[string, string, TreeNode[], string | undefined]>([
    ["the front matter's title", "Named", [heading(1, "Heading")], "Named"],
    ["its first heading with text", "Heading", [heading(1, " "), heading(1, "Heading")], undefined],
    ["its heading where the title is blank", "Heading", [heading(1, "Heading")], " "],
    ["its heading as plain text, marked", "Launch itU+202Enow", [MARKED_HEADING], undefined],
    ["the folder's name", "needle", [heading(2, "A part")], undefined],
  ])("names the runbook on its line by %s", async (_, name, intro, title) => {
    await page(documentOf([...intro, words("Text."), ...CHAPTERS], title))
    goOn()
    expect(line()!.querySelector(".runbook-intro-title")!.textContent).toBe(name)
  })

  it.each([
    ["nothing", []],
    ["a definition alone", [{ type: "definition", identifier: "d", url: "https://example.com" }]],
    ["a block alone", [at(2)]],
  ])("has no line where %s stands above the first chapter", async (_, intro) => {
    await page(chaptersAfter(...intro))
    goOn()
    expect(line()).toBeNull()
    expect(wrappers()).toHaveLength(0)
  })

  it("has no wrapper in a runbook with one chapter", async () => {
    await page(documentOf([words("Text."), at(0)]))
    expect(wrappers()).toHaveLength(0)
  })

  it("keeps whether it is open with the place a reload of the window keeps", async () => {
    const user = userEvent.setup()
    await page()
    goOn()
    await user.click(button())
    window.dispatchEvent(new window.Event("pagehide"))
    const kept = takePlace("00000000-0000-7000-8000-000000000001")
    expect(kept).toMatchObject({ page: 1, introduction: true })

    cleanup()
    await page(DOCUMENT, kept)
    expect(folded()).toEqual([false, false])
    await user.click(button())
    window.dispatchEvent(new window.Event("pagehide"))
    expect(takePlace("00000000-0000-7000-8000-000000000001")).not.toHaveProperty(
      "introduction",
      true,
    )
  })

  it("reads a kept place that says nothing of it as folded", async () => {
    keepPlace({ session: "00000000-0000-7000-8000-000000000001", page: 1, at: { _tag: "Top" } })
    await page(DOCUMENT, takePlace("00000000-0000-7000-8000-000000000001"))
    expect(folded()).toEqual([true, true])
  })

  it("lists its headings in a later chapter, and opens for a jump to one", async () => {
    const commands = await page()
    goOn()
    const rows = () =>
      commands.now().allRows!().flatMap((row) => (row.kind === "section" ? [row] : []))
    expect(rows().map(({ section }) => section.text)).toEqual([
      "Shut away",
      "Who to ask",
      "Plan",
      "Build",
    ])

    const asked = await scrolls(() =>
      act(() => {
        landOnRow(commands.now(), rows()[1]!)
      }),
    )
    expect(folded()).toEqual([false, false])
    // As the introduction unfolds, and again by the landing.
    expect(asked).toEqual(["Who to ask", "Who to ask"])
    expect(screen.getByText("Part 2 of 2")).toBeDefined()
  })

  it("opens for a link in a chapter to a heading in it, and leaves the chapter", async () => {
    await page()
    goOn()
    const asked = await scrolls(() => {
      fireEvent.click(screen.getByRole("link", { name: "Ask again" }))
    })
    expect(folded()).toEqual([false, false])
    // As the introduction unfolds, and again by the landing.
    expect(asked).toEqual(["Who to ask", "Who to ask"])
    expect(screen.getByText("Part 2 of 2")).toBeDefined()
  })

  const status = () => screen.getByRole("search").querySelector(".find-status")!.textContent
  const type = async (value: string) => {
    await act(async () => {
      find("open")
    })
    fireEvent.change(screen.getByRole("textbox", { name: "Find in runbook" }), {
      target: { value },
    })
  }

  it("is searched while folded, and opens for Find to go to a match in it, not at once", async () => {
    await page()
    goOn()
    await type("needle")
    expect(status()).toBe("1 of 1")
    expect(folded()).toEqual([true, true])
    await waitFor(() => expect(folded()).toEqual([false, false]))
    expect(screen.getByText("Part 2 of 2")).toBeDefined()
  })

  it("is not searched by the words of its line, but by the title where the title is all there is", async () => {
    await page()
    goOn()
    await type("Introduction")
    expect(status()).toStartWith("Not found")

    cleanup()
    await page(chaptersAfter(heading(1, "Named")))
    goOn()
    await type("Named")
    expect(status()).toBe("1 of 1")
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Find in runbook" }), { key: "Enter" })
    expect(folded()).toEqual([true])

    goBack()
    await waitFor(() => expect(status()).toBe("1 of 1"))

    cleanup()
    await page(documentOf([heading(1, "Only words"), ...CHAPTERS]))
    goOn()
    await type("only words")
    expect(status()).toBe("1 of 1")
  })
})
