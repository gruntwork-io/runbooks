import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { BlockView, LIMITS, LogPage, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { installDom } from "../testDom.ts"
import { makeRunLogStore } from "./runLog.ts"

// A task's log view (logView.tsx), as the person reads, scrolls and jumps
// through its log, in a jsdom page (testDom.ts). Its whole log comes from
// the real store (runLog.ts), over a main that answers `GetBlock` from the
// log a test holds. Today's log view's tests
// (web/src/components/mdx/_shared/components/__tests__/ViewLogsSearch.test.tsx)
// are its specification.

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { LogView } = await import("./logView.tsx")
const { RunLogContext } = await import("./runLog.ts")
afterEach(cleanup)

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
// The id decodes normalized (blocks/core/contract.ts BlockId): apply_vpc.
const BLOCK = Schema.decodeSync(BlockView.fields.block)("apply-vpc")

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

/** `run`'s log from `offset`, at most `limit` lines, as the engine pages it. */
const pageOf = (run: Run, offset: number, limit: number) =>
  Schema.decodeUnknownSync(LogPage)({
    run: run.run,
    offset,
    total: run.texts.length,
    lines: run.texts.slice(offset, offset + limit).map((text) => ({ stream: "stdout", text })),
  })

/** The page the window follows: the last `LIMITS.defaultLogLimit` lines, as `live.ts` reads it. */
const livePage = (run: Run) =>
  pageOf(run, Math.max(0, run.texts.length - LIMITS.defaultLogLimit), LIMITS.defaultLogLimit)

interface Shown {
  /** Shows `texts` as the run's log now, as the window would draw it next. */
  readonly write: (texts: string[], running?: boolean) => void
}

/** A run's log as the engine holds it: every line it wrote, and the first it keeps. */
interface Kept extends Run {
  start: number
}

/**
 * The log view of `texts`, as the frame draws it in a block, with the store
 * of the page it is on, and runs `test`. `failure` fails every `GetBlock`,
 * encoded (`fails`); `start` is the first line the session keeps.
 */
const withLog = (
  texts: string[],
  test: (shown: Shown) => Promise<void>,
  {
    running = false,
    failure,
    start = 0,
  }: { running?: boolean; failure?: unknown; start?: number } = {},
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
        const view = (isRunning: boolean) => (
          <RunLogContext value={store}>
            <button type="button">Elsewhere</button>
            <div className="block">
              <LogView block={BLOCK} page={publish()} running={isRunning} />
            </div>
          </RunLogContext>
        )
        const { rerender } = render(view(running))
        yield* Effect.promise(() =>
          test({
            write: (next, isRunning = running) => {
              run.texts = next
              rerender(view(isRunning))
            },
          }),
        )
      }),
    ),
  )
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

const logBody = () => screen.getByRole("region", { name: "Log output" })
const button = (name: string | RegExp) => screen.getByRole("button", { name })

describe("a task's log", () => {
  const LINES = Array.from({ length: 500 }, (_, n) => `line ${n}`)

  it("shows every line the session keeps of the run, not only the page the window follows", () =>
    withLog(LINES, async () => {
      // The window's page, until the store has read the rest.
      expect(logBody().textContent?.startsWith("line 300\n")).toBe(true)
      await until(() => logBody().textContent === LINES.map((line) => `${line}\n`).join(""))
      expect(screen.queryByText(/^Lines /)).toBeNull()
    }))

  it("follows the run as it writes, a text node a line", () =>
    withLog(
      APPLY.slice(0, 2),
      async ({ write }) => {
        await until(() => logBody().textContent === `${APPLY[0]}\n${APPLY[1]}\n`)
        write(APPLY)
        await until(() => logBody().textContent === APPLY.map((line) => `${line}\n`).join(""))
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
