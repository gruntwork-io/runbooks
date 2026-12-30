import { afterAll, afterEach, beforeEach, expect, it, jest } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Option, Schema } from "effect"
import { type ReactNode, useContext } from "react"
import type { View } from "@runbooks/blocks/viewMap"
import { BlockView, DocumentView } from "@runbooks/core/protocol"
import { FollowingContext } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { NOTHING_PRESSED } from "./pressed.ts"
import { makeStore } from "./store.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { ViewsContext } = await import("./frame.tsx")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")
const { followStepFocus } = await import("./stepFocus.ts")

let unfollow = () => {}
beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  unfollow()
  cleanup()
  jest.useRealTimers()
})

const PAGES: { readonly pullRequest: { readonly plain: string } } = JSON.parse(
  readFileSync(`${import.meta.dir}/followedRuns/pages.json`, "utf8"),
)
/** The block that offers Git Push, read from a page so that the window names no block. */
const PUSHER = /<(\w+) id="gen"/.exec(PAGES.pullRequest.plain)![1]!

const SHOWS_WHAT = "What will Git Push commit?"
const PUSHING = "Pushing…"
const CHECKING = "Checking the pull request…"

const FOUND = {
  provider: "github",
  number: 42,
  url: "https://github.com/acme/infra/pull/42",
  branch: "runbook/1",
  alreadyOpen: false,
  changed: true,
}

const task = (fields: Record<string, unknown>, tag = PUSHER) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block: "open",
      tag,
      class: "task",
      outputs: {},
      fields: [],
      labels: { run: "Create Pull Request", running: "Creating Pull Request" },
      ...fields,
    }),
  )
const idle = task({ status: { _tag: "Idle" }, actions: ["run", "setValues"] })
const running = (run: string) =>
  task({
    status: { _tag: "Running" },
    actions: ["cancel"],
    log: { run, offset: 0, total: 0, lines: [] },
  })
const done = (more: Record<string, unknown> = {}, run = "r1") =>
  task({
    status: { _tag: "Done", outcome: "success" },
    actions: ["run", "reset", "setValues"],
    findings: FOUND,
    log: { run, offset: 0, total: 0, lines: [] },
    ...more,
  })
const stopped = (run: string) =>
  task({
    status: { _tag: "Failed", error: { _tag: "TaskCancelled" } },
    actions: ["run", "reset", "setValues"],
    keptOutputs: true,
    log: { run, offset: 0, total: 0, lines: [] },
  })

const documentOf = (tag: string, autoCollapse = false) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: "sha256:" + "0".repeat(64),
    tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
    blocks: [
      {
        _tag: "Configured",
        index: 0,
        id: "open",
        tag,
        block: tag,
        class: "task",
        span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
        step: true,
        autoCollapse,
        effects: ["process"],
        folds: ["form"],
        props: { repository: "r" },
      },
    ],
    warnings: [],
  })

const State = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.Literal("State") }))

const wait = (millis: number) =>
  act(async () => {
    jest.advanceTimersByTime(millis)
  })

const page = async (
  first: BlockView,
  tag = PUSHER,
  instructionMode = false,
  autoCollapse = false,
) => {
  const live = makeLiveStore()
  const presses = makeStore<ReadonlyMap<BlockView["block"], number>>(new Map())
  const asked: Array<(reply: Schema.Json) => void> = []
  const sent: Array<string> = []
  const put = (view: BlockView) =>
    live.set({
      ...live.get(),
      instructionMode,
      blocks: new Map([[view.block, view]]),
      shown: new Map(instructionMode ? [[0, { index: 0, viewData: { _tag: "Reading" } }]] : []),
    })
  put(first)
  const following = fakeFollowing({
    live,
    pressed: { ...presses, held: NOTHING_PRESSED.held },
    act: (block, request) =>
      Effect.sync(() => {
        sent.push(request._tag)
        if (request._tag === "RunBlock") presses.set(new Map([[block, 1]]))
        return undefined
      }),
    lookup: (_, request) =>
      Option.isNone(State(request))
        ? Effect.never
        : Effect.callback((resume) => {
            asked.push((reply) => resume(Effect.succeed({ _tag: "Replied", reply })))
          }),
  })
  render(
    <FollowingContext value={following}>
      <Markdown document={documentOf(tag, autoCollapse)} runbook="/w/r.mdx" session="s-1" />
    </FollowingContext>,
    { wrapper: ({ children }) => <ViewsWithToy>{children}</ViewsWithToy> },
  )
  unfollow = followStepFocus(document)
  await wait(0)
  const region = screen.queryByTestId("block-result")?.querySelector("[aria-live]")
  const told: Array<string> = []
  if (region)
    new MutationObserver((records) => {
      const news = records.some(
        (record) => record.type === "characterData" || record.addedNodes.length > 0,
      )
      if (news && region.textContent) told.push(region.textContent)
    }).observe(region, { subtree: true, childList: true, characterData: true })
  const buttons = () => screen.queryByRole("group", { name: "open" })
  return {
    sent,
    row: () => {
      const group = buttons()
      if (group === null) return undefined
      return within(group)
        .queryAllByRole("button", { hidden: true })
        .map((button) => {
          const off = button.getAttribute("aria-disabled") === "true" ? " (off)" : ""
          const unseen = button.dataset["stop"] === "unseen" ? " (unseen)" : ""
          return `${button.textContent}${off}${unseen}`
        })
    },
    line: () => screen.getByTestId("block-status").textContent,
    heard: () => told.splice(0),
    focusOnRow: () => document.activeElement === buttons(),
    show: (view: BlockView) => act(async () => put(view)),
    release: () => act(async () => presses.set(new Map())),
    press: (name: string) =>
      act(async () => {
        const button = screen.getByRole("button", seenAs(name))
        button.focus()
        fireEvent.click(button)
      }),
    answer: (state: "open" | "merged", at = -1) =>
      act(async () => asked.at(at)!({ _tag: "State", state, branchLocal: true })),
  }
}

const toyPresses: Array<string> = []
const Toy: View<Schema.Json, Schema.Json, Schema.Json> = ({ rowButton }) => (
  <>
    <p>A toy view</p>
    {rowButton({ does: "run", label: "Go", press: () => toyPresses.push("go") })}
    {rowButton({ does: "startOver", label: "Again", press: () => toyPresses.push("again") })}
  </>
)
const ViewsWithToy = ({ children }: { readonly children: ReactNode }) => {
  const drawn = useContext(ViewsContext)
  return <ViewsContext value={{ ...drawn, Example: Toy }}>{children}</ViewsContext>
}
const toy = (fields: Record<string, unknown>) =>
  task({ labels: { run: "Run", running: "Running", reset: "Reset" }, ...fields }, "Example")

/** The card of an open pull request, checked once and ready to push. */
const opened = async () => {
  const drawn = await page(done())
  await drawn.answer("open")
  return drawn
}

it("puts a view's buttons in the row, before the frame's own", async () => {
  const drawn = await page(toy({ status: { _tag: "Idle" }, actions: ["run"] }), "Example")
  await drawn.show(toy({ status: { _tag: "Running" }, actions: ["cancel"] }))
  expect(drawn.row()).toEqual(["Go (off)", "Run (off)", "Stop (unseen)"])
  await wait(500)
  expect(drawn.row()).toEqual(["Go (off)", "Run (off)", "Stop"])
  await drawn.show(toy({ status: { _tag: "Done", outcome: "success" }, actions: ["run", "reset"] }))
  await wait(400)
  await wait(1000)
  expect(drawn.row()).toEqual(["Go", "Again", "Reset"])
})

it("holds back a view's start-over button while a short run is still drawn as running", async () => {
  const log = { run: "r1", offset: 0, total: 0, lines: [] }
  const drawn = await page(toy({ status: { _tag: "Idle" }, actions: ["run"] }), "Example")
  await drawn.show(toy({ status: { _tag: "Running" }, actions: ["cancel"], log }))
  await wait(100)
  await drawn.show(
    toy({ status: { _tag: "Done", outcome: "success" }, actions: ["run", "reset"], log }),
  )
  await wait(299)
  expect(drawn.row()).not.toContain("Again")
  await wait(1)
  expect(drawn.row()).toContain("Again")
})

it("puts no button of a view in instruction mode", async () => {
  await page(toy({ status: { _tag: "Idle" }, actions: ["run"] }), "Example", true)
  expect(screen.queryByText("A toy view")).not.toBeNull()
  expect(screen.queryByRole("button", { name: "Go" })).toBeNull()
})

it("greys a view's run button and says why while the step is blocked, and a press sends nothing", async () => {
  toyPresses.length = 0
  const by = [{ _tag: "WaitingFor", block: "clone", capability: "run" }]
  const drawn = await page(
    toy({
      status: { _tag: "Done", outcome: "success" },
      actions: ["reset"],
      canRun: { _tag: "Blocked", by },
    }),
    "Example",
  )
  expect(drawn.row()).toContain("Go (off)")
  expect(screen.getByTestId("block-blockers").textContent).toContain("clone")
  await drawn.press("Go")
  expect(toyPresses).toEqual([])
  await drawn.press("Again")
  expect(toyPresses).toEqual(["again"])
})

it("draws a question in place of a view's buttons, and gives them back at once", async () => {
  const drawn = await opened()
  await drawn.press("Git Push")
  await drawn.answer("open")
  const question = {
    subject: "earlier",
    heading: "Earlier changes",
    message: "Which of them?",
    choices: [{ key: "a", label: "Include", does: "It includes them." }],
    origin: "person",
  }
  await drawn.show(done({ question }))
  await drawn.release()
  expect(screen.getByRole("region", { name: "Earlier changes" })).not.toBeNull()
  expect(screen.queryByRole("button", seenAs("Git Push"))).toBeNull()
  await drawn.press("Cancel")
  await drawn.show(done())
  expect(drawn.row()).toEqual(["Git Push", "or create another PR"])
  expect(drawn.focusOnRow()).toBe(true)
})

it("hears the buttons of a failed run's card as the row's", async () => {
  await page(
    task({
      status: { _tag: "Failed", error: { _tag: "TaskCancelled" } },
      actions: ["run", "reset", "setValues"],
      findings: FOUND,
      log: { run: "r1", offset: 0, total: 0, lines: [] },
    }),
  )
  const row = screen.getByTestId("block-actions")
  for (const word of ["Git Push", "or create another PR"]) {
    const button = screen.getByRole("button", seenAs(word))
    expect(button.getAttribute("aria-label")).toBe(`${button.textContent}: open`)
    expect(row.contains(button)).toBe(false)
  }
})

it('shows no "Done" from a slow check to the run it starts, and says each line once', async () => {
  const drawn = await opened()
  await drawn.press("Git Push")
  expect(drawn.row()).toEqual(["Git Push (off)"])
  await wait(499)
  expect(drawn.line()).toBe("Done")
  await wait(1)
  expect(drawn.line()).toBe(CHECKING)
  await wait(200)
  await drawn.answer("open")
  expect(drawn.line()).toBe(CHECKING)
  await wait(900)
  expect(drawn.line()).toBe(CHECKING)
  await drawn.show(running("r2"))
  await drawn.release()
  expect(drawn.line()).toBe(PUSHING)
  await wait(500)
  await wait(400)
  await drawn.show(done({}, "r2"))
  expect(drawn.line()).toBe("Done")
  expect(drawn.heard()).toEqual([CHECKING, PUSHING, "Done"])
  expect(drawn.sent).toEqual(["RunBlock"])
})

it("says the pushing line alone after a quick check", async () => {
  const drawn = await opened()
  await drawn.press("Git Push")
  await wait(200)
  await drawn.answer("open")
  await wait(400)
  expect(drawn.line()).toBe("Done")
  await drawn.show(running("r2"))
  await drawn.release()
  expect(drawn.heard()).toEqual([PUSHING])
})

it('says the checking line in a document that was reopened, and no old "Done" after it', async () => {
  const drawn = await opened()
  expect(drawn.heard()).toEqual([])
  await drawn.press("Git Push")
  await wait(500)
  expect(drawn.heard()).toEqual([CHECKING])
  await drawn.answer("open")
  await drawn.release()
  expect(drawn.line()).toBe("Done")
  expect(drawn.heard()).toEqual([])
})

it("brings or create another back 1 s after Stop has gone, for a push of 5 s", async () => {
  const drawn = await opened()
  await drawn.press("Git Push")
  await drawn.answer("open")
  await drawn.show(running("r2"))
  await drawn.release()
  await wait(500)
  await wait(4500)
  await drawn.show(done({}, "r2"))
  expect(drawn.row()).toEqual(["Git Push"])
  await wait(999)
  expect(drawn.row()).toEqual(["Git Push"])
  await wait(1)
  expect(drawn.row()).toEqual(["Git Push", "or create another PR"])
})

it("brings or create another back with the result, at 400 ms, for a push of 100 ms", async () => {
  const drawn = await opened()
  await drawn.press("Git Push")
  await drawn.answer("open")
  await drawn.show(running("r2"))
  await drawn.release()
  await wait(100)
  await drawn.show(done({}, "r2"))
  await wait(299)
  expect(drawn.row()).toEqual(["Git Push (off)"])
  expect(drawn.line()).toBe(PUSHING)
  await wait(1)
  expect(drawn.row()).toEqual(["Git Push", "or create another PR"])
  expect(drawn.line()).toBe("Done")
})

it("brings or create another back at once for a run that was refused", async () => {
  const drawn = await opened()
  await drawn.press("Git Push")
  await wait(700)
  await drawn.answer("open")
  expect(drawn.row()).toEqual(["Git Push (off)"])
  await drawn.release()
  expect(drawn.row()).toEqual(["Git Push", "or create another PR"])
})

it("keeps the empty row with the focus for a second when Git Push goes, then brings Create another", async () => {
  const drawn = await opened()
  await drawn.press("Git Push")
  await wait(700)
  await drawn.answer("merged")
  expect(drawn.row()).toEqual([])
  expect(drawn.focusOnRow()).toBe(true)
  await wait(999)
  expect(drawn.row()).toEqual([])
  await wait(1)
  expect(drawn.row()).toEqual(["Create another PR"])
  expect(drawn.focusOnRow()).toBe(true)
})

it("keeps the row empty for a whole second when Git Push goes in the second after Stop", async () => {
  const drawn = await opened()
  await drawn.press("Git Push")
  await drawn.answer("open")
  await drawn.show(running("r2"))
  await drawn.release()
  await wait(500)
  await wait(4500)
  await drawn.show(done({}, "r2"))
  await wait(500)
  await drawn.press("Git Push")
  await wait(100)
  await drawn.answer("merged")
  expect(drawn.row()).toEqual([])
  await wait(999)
  expect(drawn.row()).toEqual([])
  await wait(1)
  expect(drawn.row()).toEqual(["Create another PR"])
})

it.each([
  ["the block was reset", [idle]],
  ["a run has come and gone", [running("r2"), done({}, "r2")]],
])("pushes nothing for a check answered after %s", async (_, views) => {
  const drawn = await opened()
  await drawn.press("Git Push")
  for (const view of views) {
    await drawn.show(view)
    await wait(500)
  }
  const line = () => screen.queryByTestId("block-status")?.textContent
  const before = line()
  await drawn.answer("open")
  expect(drawn.sent).toEqual([])
  expect(line()).toBe(before)
})

/** A folding step's card with Git Push's check out, folded and opened again, so the card is new. */
const redrawnDuringCheck = async () => {
  const drawn = await page(done(), PUSHER, false, true)
  await drawn.press("Show")
  await drawn.answer("open")
  await drawn.press("Git Push")
  await drawn.press("Hide")
  await drawn.press("Show")
  return drawn
}
/** The check Git Push asked on the first card, after that card's own. */
const FIRST_PUSH_CHECK = 1

it("pushes nothing for the old card's check once the block is reset", async () => {
  const drawn = await redrawnDuringCheck()
  await drawn.press("or create another PR")
  await drawn.show(idle)
  await drawn.answer("open", FIRST_PUSH_CHECK)
  expect(drawn.sent).toEqual(["ResetBlock"])
})

it("pushes once when the new card's Git Push ends before the old card's check", async () => {
  const drawn = await redrawnDuringCheck()
  await drawn.press("Git Push")
  await drawn.answer("open")
  await drawn.show(running("r2"))
  await drawn.release()
  await drawn.show(done({}, "r2"))
  await drawn.answer("open", FIRST_PUSH_CHECK)
  expect(drawn.sent).toEqual(["RunBlock"])
})

it("keeps the row, with the focus, when the card's check says merged before Git Push's", async () => {
  const drawn = await page(done())
  await drawn.press("Git Push")
  await drawn.answer("merged", 0)
  expect(drawn.row()).toEqual([])
  expect(drawn.focusOnRow()).toBe(true)
  await wait(999)
  expect(drawn.row()).toEqual([])
  await wait(1)
  expect(drawn.row()).toEqual(["Create another PR"])
  await drawn.answer("merged")
  expect(drawn.row()).toEqual(["Create another PR"])
  expect(drawn.focusOnRow()).toBe(true)
  expect(drawn.sent).toEqual([])
})

it("brings Create another at once where Git Push never stood", async () => {
  const drawn = await page(done({ findings: { ...FOUND, ended: "merged" } }))
  expect(drawn.row()).toEqual(["Create another PR"])
})

it("waits with Git Push until a first run's Stop has gone", async () => {
  const drawn = await page(idle)
  await drawn.press("Create Pull Request")
  await drawn.show(running("r1"))
  await drawn.release()
  await wait(500)
  await wait(200)
  await drawn.show(done())
  expect(drawn.row()).toEqual(["Create Pull Request (off)", "Stop (off)"])
  await wait(199)
  expect(drawn.row()).toEqual(["Create Pull Request (off)", "Stop (off)"])
  await wait(1)
  expect(drawn.row()).toEqual(["Git Push"])
  await wait(1000)
  expect(drawn.row()).toEqual(["Git Push", "or create another PR"])
})

it("gives the form back after a stop, with its line and no card", async () => {
  const drawn = await opened()
  expect(screen.queryByRole("link", { name: /42/ })).not.toBeNull()
  await drawn.press("Git Push")
  await drawn.answer("open")
  await drawn.show(running("r2"))
  await drawn.release()
  await wait(500)
  await wait(1500)
  await drawn.press("Stop")
  await drawn.show(stopped("r2"))
  expect(drawn.line()).toStartWith("Stopped. It may already have changed things.")
  expect(drawn.row()).toEqual([])
  expect(screen.queryByRole("link", { name: /42/ })).toBeNull()
  expect(drawn.focusOnRow()).toBe(true)
  await wait(999)
  expect(drawn.row()).toEqual([])
  await wait(1)
  expect(drawn.row()).toEqual(["Create Pull Request"])
  expect(drawn.focusOnRow()).toBe(true)
})

it(`draws "${SHOWS_WHAT}" after the line, and not while it pushes`, async () => {
  const drawn = await opened()
  const what = screen.getByRole("button", { name: SHOWS_WHAT })
  const after = screen.getByTestId("block-status").compareDocumentPosition(what)
  expect(after & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
  await drawn.press("Git Push")
  await drawn.answer("open")
  await drawn.show(running("r2"))
  expect(screen.queryByRole("button", { name: SHOWS_WHAT })).toBeNull()
})
