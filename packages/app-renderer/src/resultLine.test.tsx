import { afterAll, afterEach, describe, expect, it, jest } from "bun:test"
import { Effect, Schema } from "effect"
import { type ReactNode, useState } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { View } from "@runbooks/blocks/viewMap"
import {
  type BlockId,
  BlockView,
  DocumentBlock,
  DocumentView,
  NextFiles,
  NextFilesVersion,
  SessionSummary,
  type ShownView,
} from "@runbooks/core/protocol"
import { type Following, FollowingContext } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { NO_NEXT_FILES, type NextFilesShown, type NextFilesStore } from "./nextFiles.ts"
import { NOTHING_PRESSED } from "./pressed.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeStore } from "./store.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { partIn, partsIn } from "./test-utils/parts.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { installDom } from "./testDom.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { ViewsContext } = await import("./frame.tsx")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")
const { Runbook } = await import("./runbook.tsx")
const { act: inReact, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)
quickTimers()

const RUNBOOK = "/work/demo/runbook.mdx"
const SESSION = "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const FOLDER = "/work/s1/generated"
const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
const REFUSAL = "It didn't reset: the block was running."

const placed = (fields: Record<string, unknown> = {}): DocumentBlock =>
  Schema.decodeUnknownSync(DocumentBlock)({
    _tag: "Configured",
    index: 0,
    id: "setup",
    tag: "Example",
    block: "Example",
    class: "task",
    span: SPAN,
    step: true,
    effects: ["process"],
    ...fields,
  })

const view = (status: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block: "setup",
      tag: "Example",
      class: "task",
      status,
      actions: ["run", "reset"],
      outputs: {},
      ...fields,
    }),
  )

const IDLE = { _tag: "Idle" }
const RUNNING = { _tag: "Running", run: "r-1" }
const DONE = { _tag: "Done", outcome: "success" }
const WARNING = { _tag: "Done", outcome: "warning" }
const FAILED = { _tag: "Failed", error: { _tag: "TaskFailed", message: "no", exitCode: 1 } }
const BLOCKED = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: "producer", capability: "run" }],
}
const NEEDS_INPUT = { _tag: "NeedsInput", fields: ["region"] }

const REGION = {
  name: "region",
  type: "string",
  description: { type: "root", children: [] },
  required: true,
  sensitive: false,
  validations: [],
  reviewed: false,
  linkedDefault: false,
  unresolved: [],
}

const chapter = (index: number, title: string): DocumentBlock =>
  Schema.decodeUnknownSync(DocumentBlock)({
    _tag: "Configured",
    index,
    tag: "Part",
    block: "Part",
    class: "display",
    span: SPAN,
    title,
    props: { title },
    step: false,
    effects: [],
    page: { noun: "part" },
  })

const summary = Schema.decodeUnknownSync(SessionSummary)({
  session: SESSION,
  name: "demo",
  path: RUNBOOK,
  blocks: 0,
  openedBy: "person",
})

interface Options {
  readonly block?: DocumentBlock
  readonly blocks?: ReadonlyArray<DocumentBlock>
  readonly view?: View<Schema.Json, Schema.Json, Schema.Json>
  readonly following?: Partial<Following>
  readonly named?: boolean
}

type Shown = Partial<Omit<ShownView, "index">>

const NEXT: Shown = { nextFiles: { _tag: "Rendering" } }

const QUESTION = {
  heading: "Local path already exists",
  message: "Delete it and clone?",
  choices: [{ key: "use", label: "Use existing", does: "It uses that folder." }],
  subject: "/work/s/infra",
  origin: "person",
}

/** A run that ends sooner is drawn as running until then. */
const passHold = () => inReact(() => void jest.advanceTimersByTime(400))

const ran = (run: string, status: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
  view(status, { log: { run, offset: 0, total: 0, lines: [] }, ...fields })

function drawn(first: BlockView | undefined, options: Options = {}) {
  const blocks = options.blocks ?? [options.block ?? placed()]
  const index = blocks.findIndex((block) => block.id === "setup")
  const live = makeLiveStore()
  let named: DocumentView | undefined
  let retitled: ReadonlyArray<readonly [number, ShownView]> = []
  const put = (next: BlockView | undefined, shown: Shown = {}, instructionMode = false) =>
    live.set({
      blocks: new Map(next === undefined ? [] : [[next.block, next]]),
      shown: new Map([[index, { index, ...shown }], ...retitled]),
      ...(named === undefined ? {} : { document: named }),
      instructionMode,
    })
  put(first)
  const node = (at: number, children: ReadonlyArray<unknown> = []) => ({
    type: "block",
    index: at,
    children,
  })
  const chaptered = blocks.some((block) => block.tag === "Part")
  const drawnDocument = Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: {
      type: "root",
      children: chaptered ? [node(0, [node(1)]), node(2)] : blocks.map((_, at) => node(at)),
    },
    blocks: blocks.map((block, at) => Schema.encodeSync(DocumentBlock)({ ...block, index: at })),
    warnings: [],
  })
  if (options.named === true) {
    named = drawnDocument
    put(first)
  }
  const markdown = chaptered ? (
    <Runbook session={summary} document={drawnDocument} />
  ) : (
    <Markdown document={drawnDocument} runbook={RUNBOOK} session={SESSION} />
  )
  const page = (
    <FollowingContext value={fakeFollowing({ ...options.following, live })}>
      {options.view === undefined ? (
        markdown
      ) : (
        <ViewsContext value={{ Example: options.view }}>{markdown}</ViewsContext>
      )}
    </FollowingContext>
  )
  const box = () => partIn(document.body, "block-result")
  const region = () => box()?.querySelector("[aria-live]")
  return {
    page,
    render: () => render(page),
    set: (...args: Parameters<typeof put>) => inReact(() => put(...args)),
    retitle: (at: number, title: string, next: BlockView) =>
      inReact(() => {
        retitled = [[at, { index: at, title }]]
        put(next)
      }),
    box,
    region,
    heard: () => region()?.textContent,
    seen: () => partIn(document.body, "block-status")?.textContent,
  }
}

const shownPage = (first: BlockView | undefined, options: Options = {}) => {
  const page = drawn(first, options)
  page.render()
  return page
}

const Says: View<Schema.Json, Schema.Json, Schema.Json> = ({ resultLine }) => {
  const [words, setWords] = useState<ReactNode | undefined>("3 tools found")
  return (
    <>
      <button type="button" onClick={() => setWords(null)}>
        Say none
      </button>
      <button type="button" onClick={() => setWords(undefined)}>
        Stop saying
      </button>
      {words === undefined ? null : resultLine(words)}
    </>
  )
}

/** The words put into the region since the last call. */
const listenTo = (page: ReturnType<typeof drawn>) => {
  const region = page.region()
  if (!region) throw new Error("The page drew no region.")
  const told: string[] = []
  const note = (records: ReadonlyArray<MutationRecord>) => {
    const words = region.textContent
    const added = records.some((one) => one.type === "characterData" || one.addedNodes.length > 0)
    if (added && words) told.push(words)
  }
  const observer = new MutationObserver(note)
  observer.observe(region, { subtree: true, childList: true, characterData: true })
  return () => {
    note(observer.takeRecords())
    return told.splice(0)
  }
}

const READING: NextFilesShown = { _tag: "Reading" }
const RENDERED: Shown = { nextFiles: { _tag: "Rendered", version: V1 } }
const FILE = {
  path: "main.tf",
  change: "modified",
  additions: 1,
  deletions: 1,
  diff: { _tag: "Lines", lines: [{ kind: "addition", text: "env" }] },
}
const nextOf = (files: ReadonlyArray<unknown>, more: Record<string, unknown> = {}) =>
  ({
    _tag: "Read",
    next: Schema.decodeUnknownSync(NextFiles)({
      version: V1,
      folder: FOLDER,
      files,
      total: files.length,
      ...more,
    }),
  }) as const
const NOTHING = nextOf([])
const readOf = (state: string | undefined, more: Record<string, unknown> = {}) =>
  nextOf([state === undefined ? FILE : { ...FILE, edited: "changed", state }], more)

const givenFiles = () => {
  let shown: NextFilesShown = READING
  const listeners = new Set<() => void>()
  const store: NextFilesStore = {
    ...NO_NEXT_FILES,
    get: () => shown,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    open: () => () => {},
  }
  const show = (next: NextFilesShown) =>
    inReact(() => {
      shown = next
      listeners.forEach((listener) => listener())
    })
  return { store, show }
}

const LABELS = {
  labels: { run: "Generate", running: "Generating", again: "Update", done: "Up to date" },
}
const BY_ITSELF = { byItself: true }
const passQuiet = () => inReact(() => void jest.advanceTimersByTime(500))

const templatePage = (block?: DocumentBlock) => {
  const files = givenFiles()
  const presses = makeStore<ReadonlyMap<BlockId, number>>(new Map())
  const page = shownPage(view(IDLE, LABELS), {
    ...(block === undefined ? {} : { block }),
    following: {
      nextFiles: files.store,
      settings: makeSettingsStore({ ...SETTINGS, editedFiles: "ask" }),
      pressed: { ...presses, held: NOTHING_PRESSED.held },
    },
  })
  const listen = listenTo(page)
  const said: string[] = []
  const hear = () => void said.push(...listen())
  const tells = () => {
    hear()
    return said.splice(0)
  }
  const press = (count: 0 | 1) =>
    inReact(() => presses.set(new Map(count === 0 ? [] : [[view(IDLE).block, count]])))
  const set = (
    run: string,
    status: Record<string, unknown>,
    fields: Record<string, unknown> = {},
    shown: Shown = {},
  ) => {
    page.set(ran(run, status, { ...LABELS, ...fields }), shown)
    hear()
  }
  const ends = (run: string) => {
    files.show(READING)
    set(run, DONE, {}, NEXT)
  }
  const generates = (run: string) => {
    press(1)
    set(run, RUNNING)
    press(0)
    passHold()
    ends(run)
  }
  const reads = (run: string, next: NextFilesShown) => {
    set(run, DONE, {}, RENDERED)
    files.show(next)
  }
  return { files, tells, press, set, ends, generates, reads, now: () => [tells(), page.seen()] }
}

const lines = () => partsIn(document.body, "block-status").map((line) => line.textContent)

describe("the step's result line", () => {
  it("shows no line while the step asks a question, and the old one again once it is gone", () => {
    const page = shownPage(view(DONE))
    expect(lines()).toEqual(["Done"])
    page.set(view(DONE, { question: QUESTION }))
    expect(lines()).toEqual([])
    page.set(view(DONE))
    expect(lines()).toEqual(["Done"])
  })

  it("shows no line while changes wait or are held, nor while they are read again, shows it for kept ones, and none when they can't be shown", () => {
    const files = givenFiles()
    const page = shownPage(undefined, {
      following: {
        nextFiles: files.store,
        settings: makeSettingsStore({ ...SETTINGS, editedFiles: "mine" }),
      },
    })
    page.set(view(DONE), RENDERED)
    expect(lines()).toEqual([])
    for (const [next, line] of [
      [readOf(undefined, { waits: "autoAcceptOff" }), []],
      [READING, []],
      [readOf("held", { edited: 1, held: 1 }), []],
      [readOf("kept", { edited: 1, kept: 1 }), ["Done"]],
      [READING, ["Done"]],
      [{ _tag: "Failed", line: "no" }, []],
      [READING, []],
      [readOf(undefined), []],
      [NOTHING, ["Done"]],
      [readOf(undefined), ["Done"]],
    ] as const) {
      files.show(next)
      expect(lines()).toEqual([...line])
    }
    expect(page.heard()).toBe("")
  })

  it("stands under the buttons and the error count, above the badge, the reply and the foot", async () => {
    const user = userEvent.setup()
    const fields = {
      fromEarlierRun: true,
      fields: [{ ...REGION, error: "Region is required" }],
    }
    const failed = view(FAILED, fields)
    const page = shownPage(failed, { following: { act: () => Effect.succeed(REFUSAL) } })
    await user.click(screen.getByRole("button", seenAs("Run")))
    page.set(view(FAILED, { ...fields, canRun: { _tag: "NeedsInput", fields: ["region"] } }))
    fireEvent.click(screen.getByRole("button", seenAs("Run")))
    const parts = [
      partIn(document.body, "block-actions"),
      screen.getByRole("alert"),
      partIn(document.body, "block-result"),
      screen.getByText(/From an earlier run: run again/),
      partIn(document.body, "block-said"),
      partIn(document.body, "block-foot"),
    ]
    for (const [at, part] of parts.slice(1).entries())
      expect(parts[at]?.compareDocumentPosition(part!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it("keeps a sign-in's reply above it, and a step's in instruction mode", async () => {
    const user = userEvent.setup()
    const choosing = view(RUNNING, {
      class: "credential",
      actions: ["credential"],
      credential: {
        _tag: "ChoosingTarget",
        level: { name: "host", label: "Host", chosen: "beforeSignIn" },
        options: [{ id: "https://gitlab.com", name: "gitlab.com" }],
        chosen: {},
      },
    })
    shownPage(choosing, {
      block: placed({ class: "credential" }),
      following: { act: () => Effect.succeed(REFUSAL) },
    })
    await user.click(screen.getByRole("button", { name: "gitlab.com (https://gitlab.com)" }))
    expect(screen.getByTestId("block-said").textContent).toBe(REFUSAL)
    expect(partIn(document.body, "block-result")).toBeNull()
    cleanup()

    const page = drawn(view(IDLE), {
      following: { markDone: () => Effect.succeed(REFUSAL) },
    })
    page.render()
    page.set(view(IDLE), {}, true)
    await user.click(screen.getByRole("button", { name: /done/i }))
    expect(screen.getByTestId("block-said").textContent).toBe(REFUSAL)
    expect(page.box()).toBeNull()
  })

  it.each([
    ["running", RUNNING, "lucide-loader-circle"],
    ["done", DONE, "lucide-circle-check-big"],
    ["warning", WARNING, "lucide-triangle-alert"],
    ["failed", FAILED, "lucide-circle-x"],
    ["stopped", { _tag: "Failed", error: { _tag: "TaskCancelled" } }, "lucide-circle-minus"],
  ])("starts a %s line with the title's sign", (_, status, sign) => {
    const page = shownPage(view(status), {
      block: placed({ title: "Setup", icon: "square-terminal" }),
    })
    const title = screen.getByTestId("block-title").parentElement?.querySelector("svg")
    for (const icon of [title, page.box()?.querySelector("svg")])
      expect(icon?.getAttribute("class")).toContain(sign)
  })

  it.each([
    ["done", DONE],
    ["failed", FAILED],
  ])("starts a busy line with the running sign and leaves the step %s", (look, status) => {
    const Busy: View<Schema.Json, Schema.Json, Schema.Json> = ({ resultLine }) =>
      resultLine("Checking…", true)
    const page = shownPage(view(status), { view: Busy })
    const sign = page.box()?.querySelector("[data-busy] > svg")
    expect(sign?.getAttribute("class")).toContain("lucide-loader-circle")
    expect(page.box()?.closest("[data-look]")?.getAttribute("data-look")).toBe(look)
  })

  it("starts a view's words before a run with a circle", () => {
    const page = shownPage(view(IDLE), { view: Says })
    expect(page.seen()).toBe("3 tools found")
    expect(page.box()?.querySelector("svg")?.getAttribute("class")).toMatch(/lucide-circle(\s|$)/)
  })

  it.each([
    [undefined, "Running…"],
    ["Cloning", "Cloning…"],
    ["Cloning...", "Cloning…"],
    ["Cloning…", "Cloning…"],
  ])("ends a run's words in one …, also where the label brings dots (%s)", (running, words) => {
    const labels = running === undefined ? {} : { labels: { run: "Run", again: "Run", running } }
    expect(shownPage(view(RUNNING, labels)).seen()).toBe(words)
  })

  it("is heard as it changes, in a region that was there and empty", () => {
    const page = shownPage(view(IDLE))
    const region = page.region()
    expect(region).toBeInstanceOf(HTMLElement)
    expect(page.heard()).toBe("")
    page.set(view(RUNNING))
    expect(page.heard()).toBe("Running…")
    page.set(view(DONE))
    passHold()
    expect(page.heard()).toBe("Done")
    expect(page.region()).toBe(region!)
  })

  it.each([
    ["is drawn done", [DONE]],
    ["has a view that comes late", [undefined, DONE]],
  ])("says no old result when the step %s", (_, [first, ...later]) => {
    const page = shownPage(first === undefined ? undefined : view(first))
    for (const status of later) page.set(view(status!))
    expect([page.seen(), page.heard()]).toEqual(["Done", ""])
  })

  it("says no old result when instruction mode goes off", () => {
    const page = shownPage(view(IDLE))
    page.set(view(IDLE), {}, true)
    page.set(view(DONE), {}, true)
    page.set(view(DONE))
    expect([page.seen(), page.heard()]).toEqual(["Done", ""])
  })

  it("says no old result when a step its condition hid is shown again", () => {
    const page = shownPage(view(IDLE))
    page.set(view(IDLE), { hidden: true })
    page.set(view(DONE), { hidden: true })
    page.set(view(DONE))
    expect([page.seen(), page.heard()]).toEqual(["Done", ""])
  })

  it("says no old result when its chapter is shown again", async () => {
    const user = userEvent.setup()
    const page = shownPage(view(IDLE), {
      blocks: [chapter(0, "One"), placed(), chapter(2, "Two")],
    })
    const awayAndBack = async (status?: Record<string, unknown>) => {
      await user.click(screen.getByRole("button", { name: /Next part/ }))
      if (status !== undefined) page.set(view(status))
      await user.click(screen.getByRole("button", { name: /Previous part/ }))
    }
    await awayAndBack(DONE)
    expect([page.seen(), page.heard()]).toEqual(["Done", ""])
    page.set(view(FAILED))
    expect(page.heard()).toBe("Failed: no")
    await awayAndBack()
    expect([page.seen(), page.heard()]).toEqual(["Failed: no", ""])
  })

  it("says a form's Done after its Submit, not when it only stops waiting", () => {
    const form = (status: Record<string, unknown>) =>
      view(status, { class: "form", actions: ["setValues", "confirmValues"] })
    const block = placed({ class: "form", effects: [] })
    const page = shownPage(form(NEEDS_INPUT), { block })
    page.set(form(DONE))
    expect(page.heard()).toBe("Done")
    page.set(form(BLOCKED))
    page.set(form(DONE))
    expect([page.seen(), page.heard()]).toEqual(["Done", ""])
    cleanup()
    const trusted = shownPage(form(BLOCKED), { block })
    trusted.set(form(DONE))
    expect([trusted.seen(), trusted.heard()]).toEqual(["Done", ""])
  })

  it("is heard once from a step that folds as it ends, by the same region", () => {
    const page = shownPage(view(RUNNING), { block: placed({ autoCollapse: true }) })
    const region = page.region()
    page.set(view(DONE))
    passHold()
    expect(screen.getByRole("button", { name: "Open" })).toBeDefined()
    expect(page.region()).toBe(region!)
    expect(page.heard()).toBe("Done")
    expect(lines()).toEqual(["Done"])
  })

  const WROTE = { files: [{ path: `${FOLDER}/main.tf`, change: "created" }] }
  it.each([
    ["a pass that wrote files", DONE, WROTE, {}, "Done"],
    ["a run of a step that shows next files", RUNNING, {}, NEXT, ""],
    ["a failure after files", FAILED, WROTE, NEXT, "Failed: no"],
    [
      "a warning after files",
      WARNING,
      WROTE,
      {},
      "Done. You can go on, but read the log first: it has a warning.",
    ],
  ])(
    "speaks for %s, and leaves only Running to a part that shows next files",
    (_, status, fields, shown, words) => {
      const page = shownPage(view(IDLE))
      page.set(view(IDLE, fields), shown)
      page.set(view(status, fields), shown)
      expect(page.heard()).toBe(words)
    },
  )

  it("shows and says the line of a step whose form folded as it passed", () => {
    const fields = { fields: [REGION], findings: { path: FOLDER } }
    const page = shownPage(view(IDLE), { block: placed({ folds: ["form"] }) })
    page.set(view(DONE, fields))
    expect([page.seen(), page.heard()]).toEqual(["Done", "Done"])
  })

  it("speaks an author's message where the block's part says the pass", () => {
    const block = placed({ messages: { success: "done" }, props: { done: "The VPC is up." } })
    const page = shownPage(view(IDLE), { block })
    page.set(view(DONE, WROTE))
    expect(page.heard()).toBe("The VPC is up.")
  })

  it("draws a view's words in its place, heard by the same rule, none for null, and the frame's own once the view is gone", async () => {
    const user = userEvent.setup()
    const page = shownPage(view(IDLE), { view: Says })
    expect([page.seen(), page.heard()]).toEqual(["3 tools found", ""])
    page.set(view(DONE))
    expect([lines(), page.heard()]).toEqual([["3 tools found"], "3 tools found"])
    await user.click(screen.getByRole("button", { name: "Say none" }))
    expect(lines()).toEqual([])
    expect(page.heard()).toBe("")
    await user.click(screen.getByRole("button", { name: "Stop saying" }))
    expect(lines()).toEqual(["Done"])
  })

  it("says each run's failure once, also with no Running drawn between two", () => {
    const page = shownPage(ran("r-1", FAILED))
    const tells = listenTo(page)
    page.set(ran("r-2", FAILED))
    expect(tells()).toEqual(["Failed: no"])
    page.set(ran("r-2", FAILED, { actions: ["reset"] }))
    expect(tells()).toEqual([])
    page.set(ran("r-3", FAILED))
    expect(tells()).toEqual(["Failed: no"])
  })

  it("says a result once, not again after a question is cancelled, and one that came under a question once that goes", () => {
    const page = shownPage(ran("r-1", RUNNING))
    const tells = listenTo(page)
    page.set(ran("r-1", DONE))
    passHold()
    expect(tells()).toEqual(["Done"])
    page.set(ran("r-1", DONE, { question: QUESTION }))
    page.set(ran("r-1", DONE))
    expect([tells(), page.seen()]).toEqual([[], "Done"])
    page.set(ran("r-2", DONE, { question: QUESTION }))
    expect(tells()).toEqual([])
    page.set(ran("r-2", DONE))
    expect(tells()).toEqual(["Done"])
  })

  it("says no old result when a step is opened or folded by hand, or opened by an approval", async () => {
    const user = userEvent.setup()
    const page = shownPage(ran("r-1", RUNNING), {
      block: placed({ autoCollapse: true }),
      view: Says,
    })
    const tells = listenTo(page)
    page.set(ran("r-1", DONE))
    passHold()
    expect(tells()).toEqual(["Done"])
    await user.click(screen.getByRole("button", { name: "Open" }))
    expect([tells(), page.seen()]).toEqual([[], "3 tools found"])
    await user.click(screen.getByRole("button", { name: "Fold" }))
    expect(tells()).toEqual([])
    const approval = { approval: "a-1", block: "setup", action: "run", nextFilesVersion: V1 }
    page.set(ran("r-1", DONE, { approval }))
    page.set(ran("r-1", DONE))
    expect(tells()).toEqual([])
  })

  it("says a view's own line once when the view gives it only at the end", () => {
    const AtTheEnd: View<Schema.Json, Schema.Json, Schema.Json> = ({ status, resultLine }) =>
      resultLine(status?._tag === "Done" ? "3 tools found" : null)
    const page = shownPage(view(IDLE), { view: AtTheEnd })
    const tells = listenTo(page)
    page.set(ran("r-1", RUNNING))
    expect(tells()).toEqual([])
    page.set(ran("r-1", DONE))
    passHold()
    expect(tells()).toEqual(["3 tools found"])
  })

  const firstDone = (t: ReturnType<typeof templatePage>) => {
    t.generates("r-1")
    t.reads("r-1", NOTHING)
    t.tells()
  }
  const runsByItself = (t: ReturnType<typeof templatePage>, run: string) => {
    t.set(run, RUNNING, BY_ITSELF)
    passQuiet()
  }
  const HELD = readOf("held", { edited: 1, held: 1 })

  it("says a Template's result once, when its files are read and nothing waits, and shows it before", () => {
    const t = templatePage()
    t.generates("r-1")
    expect(t.now()).toEqual([["Generating…"], "Up to date"])
    t.reads("r-1", READING)
    expect(t.now()).toEqual([[], "Up to date"])
    t.reads("r-1", NOTHING)
    expect(t.now()).toEqual([["Up to date"], "Up to date"])
    t.set("r-1", DONE, {}, NEXT)
    t.reads("r-1", NOTHING)
    expect(t.now()).toEqual([[], "Up to date"])
  })

  it.each([
    ["a file is held", RENDERED, HELD],
    ["changes wait", RENDERED, readOf(undefined, { waits: "autoAcceptOff" })],
    ["its changes can't be read", RENDERED, { _tag: "Failed", line: "no" }],
    ["its changes can't be made", { nextFiles: { _tag: "Failed", message: "no" } }, READING],
  ] as const)("takes the line away and never says the result when %s", (_, shown, next) => {
    const t = templatePage()
    t.generates("r-1")
    expect(t.now()).toEqual([["Generating…"], "Up to date"])
    t.set("r-1", DONE, {}, shown)
    t.files.show(next)
    expect(t.now()).toEqual([[], undefined])
    t.reads("r-1", readOf("kept", { edited: 1, kept: 1 }))
    expect(t.now()).toEqual([[], "Up to date"])
  })

  it("says the first write of a Template and one somebody pressed, not one that started by itself", () => {
    const t = templatePage()
    t.generates("r-1")
    t.reads("r-1", NOTHING)
    expect(t.now()).toEqual([["Generating…", "Up to date"], "Up to date"])
    t.set("r-2", RUNNING, BY_ITSELF)
    t.ends("r-2")
    passHold()
    t.reads("r-2", NOTHING)
    expect(t.now()).toEqual([[], "Up to date"])
    t.press(1)
    t.ends("r-3")
    t.press(0)
    t.reads("r-3", NOTHING)
    expect(t.now()).toEqual([["Up to date"], "Up to date"])
    t.generates("r-4")
    t.reads("r-4", NOTHING)
    expect(t.now()).toEqual([["Up to date"], "Up to date"])
    t.ends("r-5")
    t.reads("r-5", NOTHING)
    expect(t.now()).toEqual([[], "Up to date"])
  })

  it("says the write of an agent's run after other writes", () => {
    const t = templatePage()
    firstDone(t)
    t.set("r-2", RUNNING)
    passHold()
    t.ends("r-2")
    t.reads("r-2", NOTHING)
    expect(t.now()).toEqual([["Up to date"], "Up to date"])
  })

  it("says no write by itself after a press that started no run", () => {
    const t = templatePage()
    firstDone(t)
    t.press(1)
    t.press(0)
    t.ends("r-2")
    t.reads("r-2", NOTHING)
    expect(t.now()).toEqual([[], "Up to date"])
  })

  it("shows a long write by itself, and says neither it nor its result", () => {
    const t = templatePage()
    firstDone(t)
    runsByItself(t, "r-2")
    expect(t.now()).toEqual([[], "Generating…"])
    t.ends("r-2")
    passHold()
    t.reads("r-2", NOTHING)
    expect(t.now()).toEqual([[], "Up to date"])
  })

  it("shows no line after a long write by itself while a file is held", () => {
    const t = templatePage()
    t.generates("r-1")
    t.reads("r-1", HELD)
    t.tells()
    runsByItself(t, "r-2")
    expect(t.now()).toEqual([[], "Generating…"])
    t.ends("r-2")
    passHold()
    expect(t.now()).toEqual([[], undefined])
    t.reads("r-2", HELD)
    expect(t.now()).toEqual([[], undefined])
  })

  it("says the result of an accept of a held file whose run the window never saw running", () => {
    const t = templatePage()
    t.generates("r-1")
    t.reads("r-1", HELD)
    t.tells()
    t.press(1)
    t.ends("r-2")
    expect(t.now()).toEqual([[], undefined])
    t.press(0)
    t.reads("r-2", NOTHING)
    expect(t.now()).toEqual([["Up to date"], "Up to date"])
  })

  it("says each failure of a write by itself", () => {
    const t = templatePage()
    firstDone(t)
    for (const run of ["r-2", "r-3"]) {
      t.set(run, RUNNING, BY_ITSELF)
      t.set(run, FAILED)
      passHold()
      expect(t.tells()).toEqual(["Failed: no"])
    }
  })

  it("says a result that waits for its files also when the step is opened meanwhile, not when it is hidden", async () => {
    const user = userEvent.setup()
    const t = templatePage(placed({ autoCollapse: true }))
    t.generates("r-1")
    t.tells()
    await user.click(screen.getByRole("button", { name: "Open" }))
    t.reads("r-1", NOTHING)
    expect(t.tells()).toEqual(["Up to date"])
    t.generates("r-2")
    t.tells()
    t.set("r-2", DONE, {}, { hidden: true, ...NEXT })
    t.reads("r-2", NOTHING)
    expect(t.tells()).toEqual([])
  })

  describe.each([
    [
      "a failure that relies on a sign-in",
      { _tag: "TaskFailed", message: "no", credential: { block: "sign-in", kind: "expired" } },
      (name: string) => `Failed: no It relies on ${name}.`,
    ],
    [
      "a run another step blocked",
      { _tag: "TaskBlocked", by: ["sign-in", "gone"] },
      (name: string) => `Failed: it was blocked by ${name}, gone`,
    ],
  ])("naming a step in %s", (_case, error, says) => {
    const failed = view({ _tag: "Failed", error })
    const options = {
      named: true,
      blocks: [placed(), placed({ id: "sign-in", title: "Sign in to AWS" })],
    }

    it("keeps the name while it is read out, however the title changes", () => {
      const page = shownPage(view(IDLE), options)
      const tells = listenTo(page)
      page.set(failed)
      expect(tells()).toEqual([says("Sign in to AWS")])
      page.retitle(1, "Sign in to prod", failed)
      expect(tells()).toEqual([])
      expect(page.seen()).toBe(says("Sign in to AWS"))
    })

    it("follows the title while it is not read out", () => {
      const page = shownPage(failed, options)
      expect([page.seen(), page.heard()]).toEqual([says("Sign in to AWS"), ""])
      page.retitle(1, "Sign in to prod", failed)
      expect([page.seen(), page.heard()]).toEqual([says("Sign in to prod"), ""])
    })
  })

  it("draws the frame's own line with no DOM", () => {
    const markup = renderToStaticMarkup(drawn(view(DONE), { view: Says }).page)
    expect(markup).toContain("Done</p>")
    expect(markup).not.toContain("3 tools found")
  })
})
