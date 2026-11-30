import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { LIMITS, LogPage } from "@runbooks/core/protocol"
import { installDom } from "../testDom.ts"

// A task's log view (logView.tsx), as the person reads, scrolls and jumps
// through its log, in a jsdom page (testDom.ts). Today's log view's tests
// (web/src/components/mdx/_shared/components/__tests__/ViewLogsSearch.test.tsx)
// are its specification.

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { LogView } = await import("./logView.tsx")
afterEach(cleanup)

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

/** The log view of `texts`, as the frame draws it in a block, and runs `test`. */
const withLog = async (
  texts: string[],
  test: (shown: Shown) => Promise<void>,
  { running = false }: { running?: boolean } = {},
) => {
  const run: Run = { run: "run-1", texts }
  const view = (isRunning: boolean) => (
    <div className="block">
      <LogView page={livePage(run)} running={isRunning} />
    </div>
  )
  const { rerender } = render(view(running))
  await test({
    write: (next, isRunning = running) => {
      run.texts = next
      rerender(view(isRunning))
    },
  })
}

const logBody = () => screen.getByRole("region", { name: "Log output" })
const button = (name: string | RegExp) => screen.getByRole("button", { name })

describe("a task's log", () => {
  it("shows the run's lines as text, one to a line, and says which when it shows part of them", () =>
    withLog(APPLY, async ({ write }) => {
      expect(logBody().textContent).toBe(APPLY.map((line) => `${line}\n`).join(""))
      expect(screen.queryByText(/^Lines /)).toBeNull()
      write(Array.from({ length: 500 }, (_, n) => `line ${n}`))
      expect(screen.getByText("Lines 301 to 500 of 500.")).toBeDefined()
      expect(logBody().textContent?.startsWith("line 300\n")).toBe(true)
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
