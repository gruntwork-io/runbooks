import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { DateTime, Effect, Schema } from "effect"
import {
  BlockId,
  BlockStatus,
  BlockView,
  LIMITS,
  LogPage,
  SessionId,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { installDom } from "../testDom.ts"
import { LOG_ACTIVE_HIGHLIGHT, LOG_MATCH_HIGHLIGHT } from "./highlights.ts"
import type { LogViewHandle } from "./logView.tsx"
import { makeRunLogStore } from "./runLog.ts"

// A task's log view (logView.tsx), as the person reads, searches, scrolls
// and jumps through its log, in a jsdom page (testDom.ts). Its whole log comes from
// the real store (runLog.ts), over a main that answers `GetBlock` from the
// log a test holds. Today's log view's tests
// (web/src/components/mdx/_shared/components/__tests__/ViewLogsSearch.test.tsx)
// are its specification.

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { LogView } = await import("./logView.tsx")
const { createRef } = await import("react")
const { find: findCommand, onFindCommand } = await import("../find/commands.ts")
const { RunLogContext } = await import("./runLog.ts")
afterEach(cleanup)

/** Stand-ins for the CSS Custom Highlight API, which jsdom lacks. */
class FakeHighlight extends Set<Range> {
  priority = 0
}
let registry = new Map<string, FakeHighlight>()
const hadCss = "CSS" in globalThis
beforeEach(() => {
  registry = new Map()
  if (!hadCss) Reflect.set(globalThis, "CSS", {})
  Reflect.set(Reflect.get(globalThis, "CSS"), "highlights", registry)
  Reflect.set(globalThis, "Highlight", FakeHighlight)
})
afterEach(() => {
  Reflect.deleteProperty(Reflect.get(globalThis, "CSS"), "highlights")
  if (!hadCss) Reflect.deleteProperty(globalThis, "CSS")
  Reflect.deleteProperty(globalThis, "Highlight")
})

/** The text of each range painted with the highlight `name`. */
const painted = (name: string) => [...(registry.get(name) ?? [])].map((range) => range.toString())

/** Each element scrolled into view, as a match is revealed; jsdom doesn't scroll. */
let revealed: Element[] = []
const scrollIntoView: unknown = Reflect.get(Element.prototype, "scrollIntoView")
beforeEach(() => {
  revealed = []
  Reflect.set(Element.prototype, "scrollIntoView", function (this: Element) {
    revealed.push(this)
  })
})
afterEach(() => Reflect.set(Element.prototype, "scrollIntoView", scrollIntoView))

// The page's clipboard, which the window writes through (`@runbooks/ui/clipboard`): Bun's
// navigator has none, and keeps the one a test gives it, as user-event replaces jsdom's.
beforeEach(() => {
  let held = ""
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: (text: string) => {
        held = text
        return Promise.resolve()
      },
      readText: () => Promise.resolve(held),
    },
    configurable: true,
  })
})
afterEach(() => Reflect.deleteProperty(navigator, "clipboard"))

/** The text of the line last scrolled into view. */
const revealedLine = () => revealed.at(-1)?.textContent

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
const RUNBOOK = "/work/runbooks/setup/runbook.mdx"
// The id decodes normalized (blocks/core/contract.ts BlockId): apply_vpc.
const BLOCK = Schema.decodeSync(BlockId)("apply-vpc")
const decodeStatus = Schema.decodeUnknownSync(BlockStatus)

/** A failed apply: three NAT gateway lines. */
const APPLY = [
  "aws_nat_gateway.main[0]: Creating...",
  "aws_nat_gateway.main[0]: Creation complete after 1m42s",
  "aws_route_table.private: Creating...",
  "Error: creating aws_nat_gateway.main[2]: NatGatewayLimitExceeded",
]

/** A run's log as the engine holds it. */
interface Run {
  run: string
  texts: string[]
}

/** When the lines were taken. */
const LOGGED_AT = DateTime.makeUnsafe("2026-12-03T22:00:14Z")

/** `run`'s log from `offset`, at most `limit` lines, as the engine pages it. */
const pageOf = (run: Run, offset: number, limit: number) =>
  Schema.decodeUnknownSync(LogPage)({
    run: run.run,
    offset,
    total: run.texts.length,
    lines: run.texts
      .slice(offset, offset + limit)
      .map((text) => ({ stream: "stdout", text, at: LOGGED_AT })),
  })

/** The page the window follows: the last `LIMITS.defaultLogLimit` lines, as `live.ts` reads it. */
const livePage = (run: Run) =>
  pageOf(run, Math.max(0, run.texts.length - LIMITS.defaultLogLimit), LIMITS.defaultLogLimit)

interface Shown {
  /** Shows `texts` as the run's log now, as the window would draw it next. */
  readonly write: (texts: string[], running?: boolean) => void
  /** Shows a new run, which wrote `texts`, as the window would draw it next. */
  readonly rerun: (texts: string[], running?: boolean) => void
  /** Takes the view off the page, as when its block goes. */
  readonly unmount: () => void
}

/** A run's log as the engine holds it: every line it wrote, and the first it keeps. */
interface Kept extends Run {
  start: number
}

/**
 * The log view of `texts`, as the frame draws it in a block, with the store
 * of the page it is on, and runs `test`. `failure` fails every `GetBlock`,
 * encoded (`fails`); `start` is the first line the session keeps; `status`
 * the block's while it doesn't run. The run
 * starts while the window shows the block, so its log opens, unless `found`:
 * the window finds it already written.
 */
const withLog = (
  texts: string[],
  test: (shown: Shown) => Promise<void>,
  {
    running = false,
    failure,
    start = 0,
    found = false,
    status = { _tag: "Idle" },
    ref,
  }: {
    running?: boolean
    failure?: unknown
    start?: number
    found?: boolean
    status?: unknown
    /** What the block asks of the log (`LogViewHandle`), as the frame's View Plan does. */
    ref?: React.Ref<LogViewHandle>
  } = {},
) => {
  const run: Kept = { run: "run-1", texts, start }
  const main = fakeMain((tag, payload) => {
    if (tag !== "GetBlock") return undefined
    if (failure !== undefined) return failure
    const { logOffset = 0, logLimit = 200 } = payload as { logOffset?: number; logLimit?: number }
    return {
      block: BLOCK,
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
      log: pageOf(run, Math.max(logOffset, run.start), logLimit),
    }
  })
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const live = makeLiveStore()
        const store = makeRunLogStore(engine, SESSION, live)
        const publish = () => {
          const page = livePage(run)
          live.set({
            blocks: new Map([
              [
                BLOCK,
                Schema.decodeUnknownSync(BlockView)({
                  block: BLOCK,
                  tag: "Example",
                  class: "task",
                  status: { _tag: "Idle" },
                  actions: ["run"],
                  outputs: {},
                  log: page,
                }),
              ],
            ]),
          })
          return page
        }
        const view = (isRunning: boolean, ran = true) => (
          <RunLogContext value={store}>
            <button type="button">Elsewhere</button>
            <div className="block">
              <LogView
                ref={ref}
                block={BLOCK}
                page={ran ? publish() : undefined}
                status={decodeStatus(isRunning ? { _tag: "Running" } : status)}
                runbook={RUNBOOK}
              />
            </div>
          </RunLogContext>
        )
        const { rerender, unmount } = render(view(running, found))
        if (!found) rerender(view(running))
        yield* Effect.promise(() =>
          test({
            write: (next, isRunning = running) => {
              run.texts = next
              rerender(view(isRunning))
            },
            rerun: (next, isRunning = running) => {
              run.run = `run-${Number(run.run.slice("run-".length)) + 1}`
              run.texts = next
              rerender(view(isRunning))
            },
            unmount,
          }),
        )
      }),
    ),
  )
}

/**
 * Edit > Find…, Find Next or Find Previous, as the menu and the shortcuts
 * ask for it (find/commands.ts); true when a log took it, so the find bar
 * didn't get it.
 */
const find = (action: "open" | "next" | "previous") => {
  let reachedBar = false
  const stop = onFindCommand(() => {
    reachedBar = true
  })
  try {
    act(() => findCommand(action))
  } finally {
    stop()
  }
  return !reachedBar
}

/** Waits until `holds`, as the store reads the whole log on later turns. */
const until = async (holds: () => boolean) => {
  for (let i = 0; i < 100 && !holds(); i++)
    await act(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 10)
        }),
    )
  expect(holds()).toBe(true)
}

const logInput = (within_: HTMLElement = document.body) =>
  within(within_).getByRole<HTMLInputElement>("textbox", { name: "Find in logs" })
const logStatus = (within_: HTMLElement = document.body) =>
  within(within(within_).getByRole("search", { name: "Search logs" })).getByRole("status")
const logBody = (within_: HTMLElement = document.body) =>
  within(within_).getByRole("region", { name: "Log output" })
const button = (name: string | RegExp) => screen.getByRole("button", { name })
/** The text of each match painted in the page's logs, and of the current one. */
const marked = () => painted(LOG_MATCH_HIGHLIGHT)
const current = () => painted(LOG_ACTIVE_HIGHLIGHT)
/** The marks along the log's right edge: one a place with matches, and the current match's. */
const edgeMarks = () =>
  logBody().parentElement?.querySelectorAll(':scope > [aria-hidden="true"] > span').length ?? 0

describe("a task's log", () => {
  const LINES = Array.from({ length: 500 }, (_, n) => `line ${n}`)

  it("shows every line the session keeps of the run, not only the page the window follows", () =>
    withLog(LINES, async () => {
      // The window's page, until the store has read the rest.
      expect(logBody().textContent?.startsWith("line 300\n")).toBe(true)
      await until(() => logBody().textContent === LINES.map((line) => `${line}\n`).join(""))
      expect(screen.queryByText(/^Lines /)).toBeNull()
    }))

  it("starts each line with the time the engine took it, as today's, which is no text of the log's", () =>
    withLog(APPLY.slice(0, 2), async () => {
      const time = new Date(DateTime.toEpochMillis(LOGGED_AT)).toLocaleTimeString()
      await until(() => logBody().querySelectorAll("[data-log-line]").length === 2)
      const lines = [...logBody().querySelectorAll<HTMLElement>("[data-log-line]")]
      expect(lines.map((line) => line.dataset["time"])).toEqual([time, time])
      // The stylesheet draws it: find in page, the log's search and a copy leave it out.
      expect(logBody().textContent).toBe(`${APPLY[0]}\n${APPLY[1]}\n`)
    }))

  it("follows the run as it writes, a line to an element", () =>
    withLog(
      APPLY.slice(0, 2),
      async ({ write }) => {
        // The log's lines, under which it says Running... while the run goes on.
        const linesText = () =>
          [...logBody().querySelectorAll("[data-log-line]")]
            .map((line) => line.textContent)
            .join("")
        await until(() => linesText() === `${APPLY[0]}\n${APPLY[1]}\n`)
        write(APPLY)
        await until(() => linesText() === APPLY.map((line) => `${line}\n`).join(""))
        const line = logBody().querySelector('[data-log-line="3"]')
        expect(line?.firstChild?.textContent).toBe(APPLY[3])
      },
      { running: true },
    ))

  it("says which lines it shows when the session dropped the oldest", () =>
    withLog(
      LINES,
      async () => {
        await until(() => screen.queryByText("Lines 101 to 500 of 500.") !== null)
        expect(logBody().textContent?.startsWith("line 100\n")).toBe(true)
      },
      { start: 100 },
    ))

  it("says when it can't read the whole log, and shows the page the window follows", () =>
    withLog(
      LINES,
      async () => {
        await until(() => screen.queryByText(/can't be read/) !== null)
        expect(
          screen.getByText("This runbook's session closed, so the whole log can't be read."),
        ).toBeDefined()
        expect(screen.getByText("Lines 301 to 500 of 500.")).toBeDefined()
      },
      { failure: fails({ _tag: "UnknownSession", session: SESSION }) },
    ))
})

describe("a task's log search", () => {
  it("opens from the search button and counts matches in the log's text only", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      expect(document.activeElement).toBe(logInput())
      expect(button("Search logs").getAttribute("aria-pressed")).toBe("true")

      await user.type(logInput(), "nat_gateway")
      // Without layout, the search starts at the end of the log.
      expect(logStatus().textContent).toBe("3 of 3")
      expect(revealedLine()).toBe(`${APPLY[3]}\n`)
      expect(marked()).toEqual(["nat_gateway", "nat_gateway", "nat_gateway"])
      expect(current()).toEqual(["nat_gateway"])
      expect(registry.get(LOG_ACTIVE_HIGHLIGHT)?.priority).toBe(1)
      // Lines 0, 1 and 3 of 4, and the current match.
      expect(edgeMarks()).toBe(4)
      // Painting doesn't change the log's text, which find in page reads.
      expect(logBody().textContent).toBe(APPLY.map((line) => `${line}\n`).join(""))

      // The view's own words aren't log text.
      await user.clear(logInput())
      await user.type(logInput(), "Download")
      expect(logStatus().textContent).toBe("No results")
      expect(marked()).toEqual([])
      expect(edgeMarks()).toBe(0)
    }))

  it("steps with Enter, Shift+Enter and the buttons, wrapping around", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "creat")
      expect(logStatus().textContent).toBe("4 of 4")

      await user.keyboard("{Enter}")
      expect(logStatus().textContent).toBe("1 of 4")
      await user.keyboard("{Shift>}{Enter}{/Shift}")
      expect(logStatus().textContent).toBe("4 of 4")
      await user.click(button("Previous match"))
      expect(logStatus().textContent).toBe("3 of 4")
      await user.click(button("Next match"))
      expect(logStatus().textContent).toBe("4 of 4")
      // The buttons leave focus in the input, so typing carries on.
      expect(document.activeElement).toBe(logInput())

      // A longer query carries on from the current match.
      await user.keyboard("{Enter}{Enter}")
      expect(logStatus().textContent).toBe("2 of 4")
      await user.type(logInput(), "ion")
      expect(logStatus().textContent).toBe("1 of 1")
      expect(revealedLine()).toBe(`${APPLY[1]}\n`)
      expect(current()).toEqual(["Creation"])
    }))

  it("matches case and regular expressions, keeping the last results while a regex doesn't parse", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "error")
      expect(logStatus().textContent).toBe("1 of 1")

      await user.click(button("Match case"))
      expect(button("Match case").getAttribute("aria-pressed")).toBe("true")
      expect(logStatus().textContent).toBe("No results")
      await user.keyboard("{Alt>}c{/Alt}")
      expect(logStatus().textContent).toBe("1 of 1")

      await user.keyboard("{Alt>}r{/Alt}")
      expect(button("Use regular expression").getAttribute("aria-pressed")).toBe("true")
      await user.clear(logInput())
      // Pasted: user.type reads "[" as the start of a key name.
      await user.paste("main\\[\\d\\]")
      expect(logStatus().textContent).toBe("3 of 3")
      expect(marked()).toEqual(["main[0]", "main[0]", "main[2]"])

      // One more "(" doesn't parse: the last results stay.
      await user.type(logInput(), "(")
      expect(logStatus().textContent).toBe("Invalid regex")
      expect(logInput().getAttribute("aria-invalid")).toBe("true")
      expect(marked()).toHaveLength(3)
      await user.type(logInput(), ")")
      expect(logStatus().textContent).toBe("3 of 3")
      expect(logInput().hasAttribute("aria-invalid")).toBe(false)
    }))

  it("shows only the matching lines, with how many of the lines show", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "nat_gateway")
      await user.keyboard("{Alt>}l{/Alt}")

      expect(button("Show only matching lines").getAttribute("aria-pressed")).toBe("true")
      expect(screen.getByText("Showing 3 of 4 lines")).toBeDefined()
      expect(logBody().textContent).not.toContain("aws_route_table.private: Creating...")

      await user.clear(logInput())
      await user.type(logInput(), "nothing like this")
      expect(screen.getByText("Showing 0 of 4 lines")).toBeDefined()
      expect(screen.getByText("No matching lines.")).toBeDefined()

      // A closed search shows the whole log again.
      await user.keyboard("{Escape}")
      expect(screen.queryByText(/^Showing/)).toBeNull()
      expect(logBody().textContent).toContain("aws_route_table.private: Creating...")
    }))

  it("counts matching lines as they stream in, keeping the current match", () =>
    withLog(
      APPLY.slice(0, 2),
      async ({ write }) => {
        const user = userEvent.setup()
        await user.click(button("Search logs"))
        await user.click(logInput())
        await user.paste("main[0]")
        await user.keyboard("{Enter}")
        expect(logStatus().textContent).toBe("1 of 2")

        write([...APPLY, "Retrying aws_nat_gateway.main[0]"])
        await until(() => logStatus().textContent === "1 of 3")
        expect(marked()).toHaveLength(3)
      },
      { running: true },
    ))

  it("closes on Escape, returning focus to the log, and reopens with the query selected", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "creat")

      await user.keyboard("{Escape}")
      expect(screen.queryByRole("search", { name: "Search logs" })).toBeNull()
      expect(document.activeElement).toBe(logBody())
      expect(marked()).toEqual([])
      expect(current()).toEqual([])

      await user.click(button("Search logs"))
      expect(logInput().value).toBe("creat")
      expect(document.activeElement).toBe(logInput())
      expect(logStatus().textContent).toBe("4 of 4")
      await user.keyboard("route")
      expect(logInput().value).toBe("route")
    }))

  it("searches every line the session keeps of the run, not only the page the window follows", () =>
    withLog(
      Array.from({ length: 500 }, (_, n) => `line ${n}`),
      async () => {
        const user = userEvent.setup()
        await user.click(button("Search logs"))
        await user.type(logInput(), "line 7")
        // line 7, 70 to 79, and 700 to ... none: 11 lines of the 500.
        await until(() => logStatus().textContent === "11 of 11")
      },
    ))

  it("says when it can't read the whole log, and searches the lines it has", () =>
    withLog(
      APPLY,
      async () => {
        const user = userEvent.setup()
        await user.click(button("Search logs"))
        await until(() => screen.queryByText(/can't be read/) !== null)
        expect(
          screen.getByText("This runbook's session closed, so the whole log can't be read."),
        ).toBeDefined()
        await user.type(logInput(), "creat")
        expect(logStatus().textContent).toBe("4 of 4")
      },
      { failure: fails({ _tag: "UnknownSession", session: SESSION }) },
    ))

  it("paints what a coloured line draws, after its backspaces", () =>
    // Drawn as "Draf! Draft": only the second Draft is on screen.
    withLog(["\u001b[32mDraft\b!\u001b[0m Draft"], async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "Draft")
      expect(logStatus().textContent).toBe("1 of 1")
      const [active] = registry.get(LOG_ACTIVE_HIGHLIGHT) ?? []
      expect(active?.toString()).toBe("Draft")
      // In the text node after the green span.
      expect(active?.startOffset).toBe(1)
    }))

  it("paints a match across a line's colours", () =>
    withLog(["plan: \u001b[32m3 to add\u001b[0m, \u001b[31m1 to destroy\u001b[0m"], async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "add, 1")
      expect(current()).toEqual(["add, 1"])
      expect(logBody().querySelector(".ansi-green-fg")?.textContent).toBe("3 to add")
      expect(logBody().textContent).toBe("plan: 3 to add, 1 to destroy\n")
    }))

  it("paints nothing once the log goes", () =>
    withLog(APPLY, async ({ unmount }) => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "creat")
      expect(marked()).toHaveLength(4)
      unmount()
      expect(marked()).toEqual([])
      expect(current()).toEqual([])
    }))

  it("counts up to 10,000 matches, and says there are more", () =>
    withLog(["a".repeat(10_001)], async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "a")
      expect(logStatus().textContent).toBe("10000 of 10000+")
    }))

  it("has no tools while the run has written nothing", () =>
    withLog([], async () => {
      expect(screen.queryByRole("button", { name: "Search logs" })).toBeNull()
      expect(logBody().textContent).toBe("")
    }))
})

describe("a task's log and the Edit menu's Find items", () => {
  it("takes Find… and Find Next while the log has focus, leaving the rest to the find bar", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      logBody().focus()
      expect(find("open")).toBe(true)
      expect(document.activeElement).toBe(logInput())

      await user.type(logInput(), "creat")
      expect(logStatus().textContent).toBe("4 of 4")
      expect(find("next")).toBe(true)
      expect(logStatus().textContent).toBe("1 of 4")
      expect(find("previous")).toBe(true)
      expect(logStatus().textContent).toBe("4 of 4")

      button("Elsewhere").focus()
      expect(find("open")).toBe(false)
    }))
})

describe("a task's maximized log", () => {
  it("is titled as today's: a terminal icon, Logs, a dash and the block's id", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Maximize logs"))
      const title = screen.getByRole("heading", { name: `Logs \u2013 ${BLOCK}` })
      expect(title.previousElementSibling?.classList.contains("lucide-square-terminal")).toBe(true)
    }))

  it("searches the maximized log, where Escape closes the search before the log", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Maximize logs"))
      const dialog = screen.getByRole("dialog", { name: `Logs \u2013 ${BLOCK}` })
      expect(document.activeElement).toBe(logBody(dialog))

      expect(find("open")).toBe(true)
      expect(document.activeElement).toBe(logInput(dialog))
      await user.type(logInput(dialog), "nat_gateway")
      expect(logStatus(dialog).textContent).toBe("3 of 3")
      // Painted once, in the dialog's log: the inline one under it paints nothing.
      expect(marked()).toHaveLength(3)
      expect(current()).toEqual(["nat_gateway"])
      expect(
        within(dialog)
          .getByText(/NatGatewayLimitExceeded/)
          .closest('[role="dialog"]'),
      ).toBe(dialog)

      await user.keyboard("{Escape}")
      expect(screen.getByRole("dialog")).toBeDefined()
      expect(within(dialog).queryByRole("search")).toBeNull()
      expect(document.activeElement).toBe(logBody(dialog))

      await user.keyboard("{Escape}")
      expect(screen.queryByRole("dialog")).toBeNull()
    }))

  it("keeps Tab and Shift+Tab inside, and Escape closes it with focus back on Maximize logs", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      const maximize = button("Maximize logs")
      await user.click(maximize)
      const dialog = screen.getByRole("dialog", { name: `Logs \u2013 ${BLOCK}` })
      // Focus is in the dialog, or it has closed and focus is back on
      // Maximize logs: never on the page behind its backdrop.
      const held = () =>
        dialog.isConnected
          ? dialog.contains(document.activeElement)
          : document.activeElement === maximize
      /** Presses `key` `times` times, and gives each element focus went to. */
      const visit = async (key: "{Tab}" | "{Shift>}{Tab}{/Shift}", times: number) => {
        const visited = new Set<Element | null>()
        for (let i = 0; i < times; i++) {
          await user.keyboard(key)
          await until(held)
          visited.add(document.activeElement)
        }
        return visited
      }
      // Round its controls and its log, more than once each way.
      expect((await visit("{Tab}", 12)).size).toBeGreaterThan(4)
      expect((await visit("{Shift>}{Tab}{/Shift}", 12)).size).toBeGreaterThan(4)
      // With the search open, through its input and toggles too.
      expect(find("open")).toBe(true)
      expect((await visit("{Tab}", 16)).has(logInput(dialog))).toBe(true)
      expect(dialog.isConnected).toBe(true)

      await user.keyboard("{Escape}")
      expect(within(dialog).queryByRole("search")).toBeNull()
      await user.keyboard("{Escape}")
      expect(screen.queryByRole("dialog")).toBeNull()
      await until(() => document.activeElement === maximize)
    }))

  it("from the dialog itself, after a click on its title, Shift+Tab never strands focus", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      const maximize = button("Maximize logs")
      await user.click(maximize)
      const dialog = screen.getByRole("dialog", { name: `Logs \u2013 ${BLOCK}` })
      await user.click(within(dialog).getByRole("heading", { name: `Logs \u2013 ${BLOCK}` }))
      expect(document.activeElement).toBe(dialog)
      await user.keyboard("{Shift>}{Tab}{/Shift}")
      await until(() =>
        dialog.isConnected
          ? dialog.contains(document.activeElement)
          : document.activeElement === maximize,
      )
    }))

  it("stays open while its Download Logs menu, on the page outside it, has focus", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Maximize logs"))
      const dialog = screen.getByRole("dialog", { name: `Logs \u2013 ${BLOCK}` })
      await user.click(within(dialog).getByRole("button", { name: "Download Logs" }))
      const menu = screen.getByRole("menu")
      expect(dialog.contains(menu)).toBe(false)
      await user.keyboard("{ArrowDown}")
      expect(menu.contains(document.activeElement)).toBe(true)
      expect(dialog.isConnected).toBe(true)
      // Escape closes the menu, then the log.
      await user.keyboard("{Escape}")
      await until(() => screen.queryByRole("menu") === null)
      expect(dialog.isConnected).toBe(true)
      await user.keyboard("{Escape}")
      expect(dialog.isConnected).toBe(false)
    }))

  it("closes when another dialog takes focus, and leaves focus there", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Maximize logs"))
      // As the menu's AI Agent Access… opens its dialog over the log.
      const other = document.createElement("div")
      other.setAttribute("role", "dialog")
      const input = document.createElement("input")
      other.append(input)
      document.body.append(other)
      try {
        act(() => input.focus())
        await until(() => screen.queryByRole("dialog", { name: `Logs \u2013 ${BLOCK}` }) === null)
        // Past Radix's focus on close, a timer after the dialog goes.
        await act(
          () =>
            new Promise<void>((resolve) => {
              setTimeout(resolve, 20)
            }),
        )
        expect(document.activeElement).toBe(input)
      } finally {
        other.remove()
      }
    }))

  it("closes on a click on its backdrop, not in it, with focus back on Maximize logs", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      const maximize = button("Maximize logs")
      await user.click(maximize)
      const dialog = screen.getByRole("dialog", { name: `Logs \u2013 ${BLOCK}` })
      await user.click(logBody(dialog))
      expect(screen.getByRole("dialog")).toBe(dialog)
      await user.click(screen.getByTestId("maximized-log-backdrop"))
      expect(screen.queryByRole("dialog")).toBeNull()
      await until(() => document.activeElement === maximize)
    }))

  it("keeps the search across maximizing and minimizing", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "creat")
      await user.keyboard("{Enter}")
      expect(logStatus().textContent).toBe("1 of 4")
      const first = revealedLine()

      await user.click(button("Maximize logs"))
      const dialog = screen.getByRole("dialog")
      expect(logInput(dialog).value).toBe("creat")
      expect(document.activeElement).toBe(logInput(dialog))
      expect(logStatus(dialog).textContent).toBe("1 of 4")
      // Each view coming up shows the current match.
      expect(dialog.contains(revealed.at(-1) ?? null)).toBe(true)
      expect(revealedLine()).toBe(first)
      await user.keyboard("{Enter}")
      const second = revealedLine()
      expect(second).not.toBe(first)

      await user.click(within(dialog).getByRole("button", { name: "Minimize logs" }))
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(logStatus().textContent).toBe("2 of 4")
      expect(logBody().contains(revealed.at(-1) ?? null)).toBe(true)
      expect(revealedLine()).toBe(second)
    }))

  it("returns focus to the inline log when the maximized log closes, so Find Next stays on it", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Maximize logs"))
      expect(find("open")).toBe(true)
      await user.type(logInput(screen.getByRole("dialog")), "nat_gateway")
      await user.click(button("Minimize logs"))
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(document.activeElement).toBe(logInput())
      expect(find("next")).toBe(true)
      expect(logStatus().textContent).toBe("1 of 3")

      // With the search closed, to the button that maximized it.
      await user.keyboard("{Escape}")
      await user.click(button("Maximize logs"))
      await user.keyboard("{Escape}")
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(document.activeElement).toBe(button("Maximize logs"))
    }))
})

describe("a task's log's jump buttons", () => {
  /** Gives the log body a scrollable size, which jsdom doesn't lay out. */
  function sizeBody(scrollHeight: number, clientHeight: number) {
    const body = logBody()
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: scrollHeight })
    Object.defineProperty(body, "clientHeight", { configurable: true, value: clientHeight })
    Object.defineProperty(body, "scrollTop", { configurable: true, writable: true, value: 0 })
    return body
  }

  function scrollTo(body: HTMLElement, top: number) {
    body.scrollTop = top
    fireEvent.scroll(body)
  }

  it("shows Jump to bottom above the end and Jump to top a screen down", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      const body = sizeBody(1000, 100)
      expect(screen.queryByRole("button", { name: "Jump to bottom" })).toBeNull()

      scrollTo(body, 50)
      expect(button("Jump to bottom")).toBeDefined()
      expect(screen.queryByRole("button", { name: "Jump to top" })).toBeNull()

      scrollTo(body, 500)
      expect(button("Jump to top")).toBeDefined()

      // Far from the end, the jump is instant rather than smooth.
      await user.click(button("Jump to top"))
      expect(body.scrollTop).toBe(0)
      expect(document.activeElement).toBe(body)

      await user.keyboard("{End}")
      expect(body.scrollTop).toBe(900)
      fireEvent.scroll(body)
      expect(screen.queryByRole("button", { name: "Jump to bottom" })).toBeNull()
      await user.keyboard("{Home}")
      expect(body.scrollTop).toBe(0)
    }))

  it("counts new lines while scrolled up during a run, and follows again from the count", () =>
    withLog(
      APPLY.slice(0, 2),
      async ({ write }) => {
        const user = userEvent.setup()
        const body = sizeBody(1000, 100)
        scrollTo(body, 300)
        expect(button("Jump to bottom")).toBeDefined()

        write(APPLY)
        const pill = button("Jump to bottom: 2 new lines")
        expect(pill.textContent).toBe("2 new lines")
        // Following is paused: the new lines didn't move the view.
        expect(body.scrollTop).toBe(300)

        await user.click(pill)
        expect(body.scrollTop).toBe(900)
        fireEvent.scroll(body)
        expect(screen.queryByRole("button", { name: /^Jump to bottom/ })).toBeNull()

        // Following again: the next line scrolls the view to the end.
        Object.defineProperty(body, "scrollHeight", { configurable: true, value: 1100 })
        write([...APPLY, "Still creating..."])
        expect(body.scrollTop).toBe(1100)
      },
      { running: true },
    ))

  it("jumps instantly while a run goes, so a new line can't cut a smooth jump short", () =>
    withLog(APPLY, async ({ write }) => {
      const user = userEvent.setup()
      const body = sizeBody(1000, 100)
      const smooth: unknown[] = []
      body.scrollTo = ((options: unknown) => smooth.push(options)) as typeof body.scrollTo
      // Three screens from the top of a finished log: smooth.
      scrollTo(body, 300)
      await user.click(button("Jump to top"))
      expect(smooth).toEqual([{ top: 0, behavior: "smooth" }])

      smooth.length = 0
      write(APPLY, true)
      scrollTo(body, 300)
      await user.click(button("Jump to top"))
      expect(smooth).toEqual([])
      expect(body.scrollTop).toBe(0)
    }))

  it("drops the new-lines count once nothing is below the view, as when only matching lines show", async () => {
    // testDom.ts's ResizeObserver observes nothing; this one lets the test say when sizes change.
    const resized: (() => void)[] = []
    const installed: unknown = Reflect.get(globalThis, "ResizeObserver")
    Reflect.set(
      globalThis,
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized.push(callback)
        }
        observe() {}
        disconnect() {}
      },
    )
    try {
      await withLog(
        APPLY.slice(0, 2),
        async ({ write }) => {
          const body = sizeBody(1000, 100)
          scrollTo(body, 0)
          write(APPLY)
          expect(button("Jump to bottom: 2 new lines")).toBeDefined()

          // The log now fits, without a scroll.
          Object.defineProperty(body, "scrollHeight", { configurable: true, value: 100 })
          act(() => {
            for (const callback of resized) callback()
          })
          expect(screen.queryByRole("button", { name: /^Jump to bottom/ })).toBeNull()
        },
        { running: true },
      )
    } finally {
      Reflect.set(globalThis, "ResizeObserver", installed)
    }
  })

  it("goes back to the plain button when the run ends", () =>
    withLog(
      APPLY.slice(0, 2),
      async ({ write }) => {
        const body = sizeBody(1000, 100)
        scrollTo(body, 300)
        write(APPLY)
        expect(button("Jump to bottom: 2 new lines")).toBeDefined()

        write(APPLY, false)
        expect(button("Jump to bottom")).toBeDefined()
      },
      { running: true },
    ))
})

describe("a task's log's View Logs bar", () => {
  const bar = () => button("View Logs")
  const expanded = () => bar().getAttribute("aria-expanded")

  it("keeps a log the window finds already written closed, with its tools, until opened", () =>
    withLog(
      APPLY,
      async () => {
        const user = userEvent.setup()
        expect(expanded()).toBe("false")
        expect(screen.queryByRole("region", { name: "Log output" })).toBeNull()
        expect(button("Copy logs")).toBeDefined()
        expect(bar().hasAttribute("aria-controls")).toBe(false)
        await user.click(bar())
        expect(expanded()).toBe("true")
        await until(() => logBody().textContent === APPLY.map((line) => `${line}\n`).join(""))
        // The button names the log it opens.
        const controls = bar().getAttribute("aria-controls")
        const inline = logBody()
        expect(controls).not.toBeNull()
        expect(document.getElementById(controls!)).toBe(inline)
        // Maximized, the log over the page has no id of its own: the button names the one under it.
        await user.click(button("Maximize logs"))
        expect([...document.querySelectorAll("[id]")].filter(({ id }) => id === controls)).toEqual([
          inline,
        ])
      },
      { found: true },
    ))

  it("opens when a run starts, and when a new run comes, though closed since", () =>
    withLog(
      APPLY,
      async ({ write, rerun }) => {
        const user = userEvent.setup()
        write(APPLY, true)
        expect(expanded()).toBe("true")
        await user.click(bar())
        // The same run, ending: closed stays closed.
        write(APPLY, false)
        expect(expanded()).toBe("false")
        rerun(APPLY.slice(0, 1))
        expect(expanded()).toBe("true")
        await until(() => logBody().textContent === `${APPLY[0]}\n`)
      },
      { found: true },
    ))

  it("says Running... in the log while the run goes on, before its first line and after its last", () =>
    withLog(
      [],
      async ({ write }) => {
        expect(expanded()).toBe("true")
        expect(screen.getByText("Running...")).toBeDefined()
        expect(screen.queryByText("No logs yet.")).toBeNull()
        write(APPLY.slice(0, 1), true)
        await until(() => logBody().textContent?.startsWith(`${APPLY[0]}\n`) === true)
        expect(screen.getByText("Running...")).toBeDefined()
        write(APPLY.slice(0, 1), false)
        await until(() => screen.queryByText("Running...") === null)
      },
      { running: true },
    ))

  it("is there before any run, as today's, closed, and opened says there are no logs yet", async () => {
    render(
      <LogView
        block={BLOCK}
        page={undefined}
        status={Schema.decodeUnknownSync(BlockStatus)({ _tag: "Idle" })}
        runbook={RUNBOOK}
      />,
    )
    expect(expanded()).toBe("false")
    expect(bar().hasAttribute("aria-controls")).toBe(false)
    expect(screen.queryByText("No logs yet.")).toBeNull()
    await userEvent.setup().click(bar())
    expect(expanded()).toBe("true")
    const controls = bar().getAttribute("aria-controls")
    expect(document.getElementById(controls!)?.textContent).toBe("No logs yet.")
    // No tools: nothing to search, copy or maximize.
    expect(screen.getAllByRole("button")).toEqual([bar()])
  })

  it("says a run that wrote nothing wrote nothing", () =>
    withLog([], async () => {
      expect(expanded()).toBe("true")
      expect(screen.getByText("No logs yet.")).toBeDefined()
    }))

  it("closes when the logs collapse", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "Creating")
      expect(marked()).toEqual(["Creating", "Creating", "creating"])
      expect(current()).toEqual(["creating"])
      await user.click(bar())
      expect(expanded()).toBe("false")
      expect(screen.queryByRole("search", { name: "Search logs" })).toBeNull()
      expect(marked()).toEqual([])
      expect(current()).toEqual([])
    }))

  it("opens a collapsed log's search from its header", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      await user.click(bar())
      expect(expanded()).toBe("false")
      bar().focus()
      expect(find("open")).toBe(true)
      expect(expanded()).toBe("true")
      expect(document.activeElement).toBe(logInput())

      // And Search logs opens a collapsed log, as today's.
      await user.click(bar())
      await user.click(button("Search logs"))
      expect(expanded()).toBe("true")
      expect(document.activeElement).toBe(logInput())
    }))
})

describe("a task's log's Copy prompt for LLM", () => {
  const FAILED =
    "The step has failed. Analyze the failure and suggest steps for remediation to address the errors shown."

  it("copies a prompt holding the log as plain text, naming the block and runbook, and shows it did", () =>
    withLog(
      ["Cloning into 'repo'...", "\u001b[31mfatal: repository not found\u001b[0m"],
      async () => {
        const user = userEvent.setup()
        await user.click(button("Copy prompt for LLM"))
        expect(await navigator.clipboard.readText()).toBe(
          `Here are the logs for step \`apply_vpc\` of the Gruntwork Runbook ${RUNBOOK}:\n\n` +
            "```\nCloning into 'repo'...\nfatal: repository not found\n```\n\n" +
            FAILED,
        )
        expect(button("Copy prompt for LLM").querySelector(".lucide-check")).not.toBeNull()
        // The other copy button shows nothing of it.
        expect(button("Copy logs").querySelector(".lucide-check")).toBeNull()
      },
      { status: { _tag: "Failed", error: { _tag: "TaskFailed", message: "exit 128" } } },
    ))

  it("copies a link's text, as the log shows it, in the prompt and in Copy logs", () =>
    withLog(["see \u001b]8;;http://a\u001b\\docs\u001b]8;;\u001b\\ end"], async () => {
      const user = userEvent.setup()
      await user.click(button("Copy prompt for LLM"))
      expect(await navigator.clipboard.readText()).toContain("```\nsee docs end\n```")
      await user.click(button("Copy logs"))
      expect(await navigator.clipboard.readText()).toBe("see docs end")
    }))

  it("holds the last lines of the whole log, not the window's page", () => {
    const texts = Array.from({ length: 300 }, (_, n) => `line ${n + 1}`)
    return withLog(texts, async () => {
      await until(() => logBody().textContent?.startsWith("line 1\n") === true)
      const user = userEvent.setup()
      await user.click(button("Copy prompt for LLM"))
      expect(await navigator.clipboard.readText()).toContain(
        "(Only the last 200 of 300 lines are shown.)\n\n```\nline 101\n",
      )
    })
  })

  it("counts every line the run wrote, when the session dropped the oldest", () => {
    const texts = Array.from({ length: 300 }, (_, n) => `line ${n + 1}`)
    return withLog(
      texts,
      async () => {
        await until(() => logBody().textContent?.startsWith("line 151\n") === true)
        const user = userEvent.setup()
        await user.click(button("Copy prompt for LLM"))
        expect(await navigator.clipboard.readText()).toContain(
          "(Only the last 150 of 300 lines are shown.)\n\n```\nline 151\n",
        )
      },
      { start: 150 },
    )
  })

  it("says why it copied nothing when the clipboard takes nothing", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      const { clipboard } = navigator
      const writeText: unknown = Reflect.get(clipboard, "writeText")
      Reflect.set(clipboard, "writeText", () => Promise.reject(new Error("Clipboard is busy.")))
      try {
        await user.click(button("Copy prompt for LLM"))
        await until(() => screen.queryByText(/^The clipboard took nothing/) !== null)
      } finally {
        Reflect.set(clipboard, "writeText", writeText)
      }
      expect(screen.getByText("The clipboard took nothing: Clipboard is busy.")).toBeDefined()
      expect(button("Copy prompt for LLM").querySelector(".lucide-check")).toBeNull()
    }))

  it("is hidden while a run has written nothing, though Maximize logs is there", () =>
    withLog(
      [],
      async () => {
        expect(button("Maximize logs")).toBeDefined()
        expect(screen.queryByRole("button", { name: "Copy prompt for LLM" })).toBeNull()
      },
      { running: true },
    ))
})

describe("a task's log's wrap and copy", () => {
  it("scrolls long lines, as today's, and wraps them when asked, inline and maximized", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      expect(logBody().classList.contains("block-log-nowrap")).toBe(true)
      expect(button("Enable line wrap").getAttribute("aria-pressed")).toBe("false")
      await user.click(button("Enable line wrap"))
      expect(button("Disable line wrap").getAttribute("aria-pressed")).toBe("true")
      expect(logBody().classList.contains("block-log-nowrap")).toBe(false)

      await user.click(button("Maximize logs"))
      const dialog = screen.getByRole("dialog")
      expect(logBody(dialog).classList.contains("whitespace-pre-wrap")).toBe(true)
      await user.click(within(dialog).getByRole("button", { name: "Disable line wrap" }))
      expect(logBody(dialog).classList.contains("whitespace-pre")).toBe(true)
    }))

  it("copies every line it holds as plain text, and shows it did", () => {
    const texts = [
      "\u001b[31mError:\u001b[0m one",
      ...Array.from({ length: 300 }, (_, n) => `line ${n}`),
    ]
    return withLog(texts, async () => {
      // The whole log, past the window's page.
      await until(() => logBody().textContent?.startsWith("Error: one\n") === true)
      const user = userEvent.setup()
      await user.click(button("Copy logs"))
      expect(await navigator.clipboard.readText()).toBe(
        ["Error: one", ...texts.slice(1)].join("\n"),
      )
      expect(button("Copy logs").querySelector(".lucide-check")).not.toBeNull()
      expect(button("Copy logs").getAttribute("title")).toBe("Copied!")
    })
  })

  it("says why it copied nothing when the clipboard takes nothing", () =>
    withLog(APPLY, async () => {
      const user = userEvent.setup()
      const { clipboard } = navigator
      const writeText: unknown = Reflect.get(clipboard, "writeText")
      Reflect.set(clipboard, "writeText", () =>
        Promise.reject(new Error("Write permission denied.")),
      )
      try {
        await user.click(button("Copy logs"))
        await until(() => screen.queryByText(/^The clipboard took nothing/) !== null)
      } finally {
        Reflect.set(clipboard, "writeText", writeText)
      }
      expect(screen.getByText("The clipboard took nothing: Write permission denied.")).toBeDefined()
      expect(button("Copy logs").querySelector(".lucide-check")).toBeNull()
    }))
})

describe("a task's log download", () => {
  /** What the page handed the browser to download: each file's name and text. */
  const downloads = () => {
    const saved: { name: string; type: string; text: Promise<string> }[] = []
    const blobs = new Map<string, Blob>()
    const { createObjectURL, revokeObjectURL } = URL
    URL.createObjectURL = (blob: Blob) => {
      const url = `blob:http://localhost/${blobs.size}`
      blobs.set(url, blob)
      return url
    }
    URL.revokeObjectURL = (url: string) => {
      blobs.delete(url)
    }
    const onClick = (event: MouseEvent) => {
      const link = event.target
      if (!(link instanceof HTMLAnchorElement) || !link.download) return
      // The browser's download: Electron's main asks where to save it.
      event.preventDefault()
      const blob = blobs.get(link.href)
      if (blob === undefined) throw new Error(`No blob at ${link.href}`)
      saved.push({ name: link.download, type: blob.type, text: blob.text() })
    }
    document.addEventListener("click", onClick)
    return {
      saved,
      restore: () => {
        URL.createObjectURL = createObjectURL
        URL.revokeObjectURL = revokeObjectURL
        document.removeEventListener("click", onClick)
      },
    }
  }

  const NAME = /^runbook-apply_vpc-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.(log|json)$/

  // Opens Download Logs twice, as a person downloads both: the kit's menu
  // opens again while it fades out (packages/ui/src/dropdown-menu.test.tsx).
  it("saves the whole run log as raw lines, or as structured entries", () =>
    withLog(
      [
        ...Array.from({ length: 300 }, (_, n) => `[2026-01-04T12:30:00Z] [INFO]  step ${n}`),
        "\u001b[31m[ERROR] it broke\u001b[0m",
        "  at the end",
      ],
      async () => {
        const user = userEvent.setup()
        const { saved, restore } = downloads()
        try {
          await user.click(button("Download Logs"))
          await user.click(screen.getByRole("menuitem", { name: "Raw Logs (.log)" }))
          await until(() => saved.length === 1)
          await user.click(button("Download Logs"))
          await user.click(screen.getByRole("menuitem", { name: "Structured Logs (.json)" }))
          await until(() => saved.length === 2)
        } finally {
          restore()
        }
        const [raw, json] = saved
        expect(raw?.name).toMatch(NAME)
        expect(raw?.name.endsWith(".log")).toBe(true)
        expect(raw?.type).toBe("text/plain;charset=utf-8")
        // Every line, the first the window's page doesn't hold, without colour codes.
        const lines = (await raw!.text).split("\n")
        expect(lines).toHaveLength(302)
        expect(lines[0]).toBe("[2026-01-04T12:30:00Z] [INFO]  step 0")
        expect(lines.slice(-2)).toEqual(["[ERROR] it broke", "  at the end"])

        expect(json?.name.endsWith(".json")).toBe(true)
        expect(json?.type).toBe("application/json;charset=utf-8")
        const entries: unknown[] = JSON.parse(await json!.text)
        expect(entries).toHaveLength(301)
        // Each timed when the engine took its line, not by the time its text starts with.
        expect(entries[0]).toEqual({
          timestamp: "2026-12-03T22:00:14.000Z",
          level: "INFO",
          message: "step 0",
          block_id: BLOCK,
        })
        expect(entries[300]).toEqual({
          timestamp: "2026-12-03T22:00:14.000Z",
          level: "ERROR",
          message: "it broke\n  at the end",
          block_id: BLOCK,
        })
      },
    ))

  it("saves nothing when it can't read the log, which the log already says", () =>
    withLog(
      APPLY,
      async () => {
        const user = userEvent.setup()
        const { saved, restore } = downloads()
        try {
          await until(() => screen.queryByText(/can't be read/) !== null)
          await user.click(button("Download Logs"))
          await user.click(screen.getByRole("menuitem", { name: "Raw Logs (.log)" }))
          // The save's answer comes on a later turn.
          await act(
            () =>
              new Promise<void>((resolve) => {
                setTimeout(resolve, 20)
              }),
          )
        } finally {
          restore()
        }
        expect(saved).toEqual([])
        expect(
          screen.getAllByText("This runbook's session closed, so the whole log can't be read."),
        ).toHaveLength(1)
      },
      { failure: fails({ _tag: "UnknownSession", session: SESSION }) },
    ))
})

describe("a task's log's Show in logs (showLinesWith)", () => {
  // Today's ViewLogsSearch.test.tsx, "ViewLogs showLinesWith": View Plan's
  // Show in logs asks the log for a unit's lines by its Terragrunt prefix.
  /** A Terragrunt run --all plan's log: every unit's lines tagged with it, one in color. */
  const STACK = [
    "13:01:39.163 INFO   The following units will be run",
    "13:01:39.222 STDOUT [subscriptions/dev] tofu: Plan: 0 to add, 1 to change, 1 to destroy.",
    "\u001b[32m13:01:39.223 STDOUT [subscriptions/dev] tofu: Saved the plan to: tfplan.tfplan\u001b[0m",
    "13:01:39.223 STDOUT [subscriptions/staging] tofu: Plan: 1 to add, 2 to change, 2 to destroy.",
    "Run Summary  3 units  59ms",
  ]

  /**
   * The stack's log, open unless `found`, and how to call Show in logs on
   * it. The page the window follows holds all five lines, so the search
   * reads them at once.
   */
  const withStack = (
    test: (showLinesWith: (text: string) => void) => Promise<void>,
    found = false,
  ) => {
    const ref = createRef<LogViewHandle>()
    return withLog(STACK, () => test((text) => act(() => ref.current?.showLinesWith(text))), {
      ref,
      found,
    })
  }
  const pressed = (name: string) => button(name).getAttribute("aria-pressed")
  const options = () => ({
    regex: pressed("Use regular expression"),
    matchCase: pressed("Match case"),
    onlyMatching: pressed("Show only matching lines"),
  })

  it("opens a closed log", () =>
    withStack(async (showLinesWith) => {
      expect(button("View Logs").getAttribute("aria-expanded")).toBe("false")
      showLinesWith("[subscriptions/dev]")
      expect(button("View Logs").getAttribute("aria-expanded")).toBe("true")
    }, true))

  it("searches for the text as typed, case and all, with only the matching lines shown, and focuses the search", () =>
    withStack(async (showLinesWith) => {
      showLinesWith("[subscriptions/dev]")
      expect(logInput().value).toBe("[subscriptions/dev]")
      expect(document.activeElement).toBe(logInput())
      expect(options()).toEqual({ regex: "false", matchCase: "true", onlyMatching: "true" })
      // The colored line counts: the search reads the text as shown.
      expect(screen.getByText("Showing 2 of 5 lines")).toBeDefined()
      expect(logStatus().textContent).toMatch(/of 2$/)
      expect(logBody().textContent).not.toContain("[subscriptions/staging]")
      expect(logBody().textContent).not.toContain("Run Summary")
    }))

  it("turns off a regular expression the reader had on, as [ starts a character class", () =>
    withStack(async (showLinesWith) => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.click(button("Use regular expression"))
      expect(pressed("Use regular expression")).toBe("true")
      showLinesWith("[subscriptions/dev]")
      expect(pressed("Use regular expression")).toBe("false")
      expect(screen.getByText("Showing 2 of 5 lines")).toBeDefined()
    }))

  it("replaces the search the reader had open, and another unit's when called again", () =>
    withStack(async (showLinesWith) => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "Run Summary")
      showLinesWith("[subscriptions/dev]")
      showLinesWith("[subscriptions/staging]")
      expect(logInput().value).toBe("[subscriptions/staging]")
      expect(screen.getByText("Showing 1 of 5 lines")).toBeDefined()
    }))

  describe("the reader's own search", () => {
    /** The reader searches for "plan:" with a regular expression, ignoring case, all lines shown. */
    const searchOfTheirOwn = async () => {
      const user = userEvent.setup()
      await user.click(button("Search logs"))
      await user.type(logInput(), "plan:")
      await user.click(button("Use regular expression"))
      expect(options()).toEqual({ regex: "true", matchCase: "false", onlyMatching: "false" })
      return user
    }
    const reopen = (user: ReturnType<typeof userEvent.setup>) => user.click(button("Search logs"))

    it("comes back, query and options, when the reader closes Show in logs' search", () =>
      withStack(async (showLinesWith) => {
        const user = await searchOfTheirOwn()
        showLinesWith("[subscriptions/dev]")
        await user.keyboard("{Escape}")
        await reopen(user)
        expect(logInput().value).toBe("plan:")
        expect(options()).toEqual({ regex: "true", matchCase: "false", onlyMatching: "false" })
        expect(logStatus().textContent).toMatch(/of 2$/)
      }))

    it("comes back as it was when its regex didn't parse: invalid, and showing the last one that did", () =>
      withStack(async (showLinesWith) => {
        const user = await searchOfTheirOwn()
        await user.type(logInput(), "(")
        expect(logInput().getAttribute("aria-invalid")).toBe("true")
        expect(marked()).toEqual(["Plan:", "Plan:"])
        showLinesWith("[subscriptions/dev]")
        expect(logInput().hasAttribute("aria-invalid")).toBe(false)
        expect(marked()).toEqual(["[subscriptions/dev]", "[subscriptions/dev]"])
        await user.keyboard("{Escape}")
        await reopen(user)
        expect(logInput().value).toBe("plan:(")
        expect(options()).toEqual({ regex: "true", matchCase: "false", onlyMatching: "false" })
        expect(logInput().getAttribute("aria-invalid")).toBe("true")
        expect(logStatus().textContent).toBe("Invalid regex")
        expect(marked()).toEqual(["Plan:", "Plan:"])
      }))

    it("becomes the reader's, with the options it has, when they edit its query", () =>
      withStack(async (showLinesWith) => {
        const user = await searchOfTheirOwn()
        showLinesWith("[subscriptions/dev]")
        await user.type(logInput(), " tofu")
        expect(options()).toEqual({ regex: "false", matchCase: "true", onlyMatching: "true" })
        expect(screen.getByText("Showing 2 of 5 lines")).toBeDefined()
        await user.keyboard("{Escape}")
        await reopen(user)
        expect(logInput().value).toBe("[subscriptions/dev] tofu")
        expect(options()).toEqual({ regex: "false", matchCase: "true", onlyMatching: "true" })
      }))

    it("becomes the reader's when they set an option, so closing keeps it", () =>
      withStack(async (showLinesWith) => {
        const user = await searchOfTheirOwn()
        showLinesWith("[subscriptions/dev]")
        await user.click(button("Match case"))
        await user.keyboard("{Escape}")
        await reopen(user)
        expect(logInput().value).toBe("[subscriptions/dev]")
        expect(options()).toEqual({ regex: "false", matchCase: "false", onlyMatching: "true" })
      }))

    it("is the one saved first when Show in logs searches twice", () =>
      withStack(async (showLinesWith) => {
        const user = await searchOfTheirOwn()
        showLinesWith("[subscriptions/dev]")
        showLinesWith("[subscriptions/staging]")
        await user.keyboard("{Escape}")
        await reopen(user)
        expect(logInput().value).toBe("plan:")
        expect(options()).toEqual({ regex: "true", matchCase: "false", onlyMatching: "false" })
      }))

    it("is an empty search when the reader hadn't searched", () =>
      withStack(async (showLinesWith) => {
        const user = userEvent.setup()
        showLinesWith("[subscriptions/dev]")
        await user.keyboard("{Escape}")
        expect(logBody().textContent).toContain("Run Summary")
        await reopen(user)
        expect(logInput().value).toBe("")
        expect(options()).toEqual({ regex: "false", matchCase: "false", onlyMatching: "false" })
      }))
  })
})
