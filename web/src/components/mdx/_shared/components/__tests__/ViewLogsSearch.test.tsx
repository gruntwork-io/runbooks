import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createRef, type ComponentProps } from "react"
import { ViewLogs, type ViewLogsHandle } from "../ViewLogs"
import { FindBar } from "@/components/layout/FindBar"
import { ApiProvider } from "@/contexts/ApiContext"
import type { LogEntry } from "@/hooks/useApiExec"
import { LOG_ACTIVE_HIGHLIGHT, LOG_MATCH_HIGHLIGHT } from "@/lib/logSearch"
import { makeTestApi } from "@/test/test-api"

function entry(line: string): LogEntry {
  return { line, timestamp: "2026-01-01T00:00:00.000Z" }
}

/** A failed apply: three NAT gateway lines, one of them in color. */
const APPLY = [
  "aws_nat_gateway.main[0]: Creating...",
  "\u001b[32maws_nat_gateway.main[0]: Creation complete after 1m42s\u001b[0m",
  "aws_route_table.private: Creating...",
  "Error: creating aws_nat_gateway.main[2]: NatGatewayLimitExceeded",
].map(entry)

/** Stand-ins for the CSS Custom Highlight API, which jsdom lacks. */
class FakeHighlight extends Set<Range> {
  priority = 0
}
let registry: Map<string, FakeHighlight>
const cssWithHighlights = CSS as unknown as { highlights?: Map<string, FakeHighlight> }

beforeEach(() => {
  registry = new Map()
  cssWithHighlights.highlights = registry
  vi.stubGlobal("Highlight", FakeHighlight)
})

afterEach(() => {
  delete cssWithHighlights.highlights
  vi.unstubAllGlobals()
})

type Props = Partial<ComponentProps<typeof ViewLogs>>

function renderLogs(props: Props = {}) {
  const view = (next: Props) => (
    <ViewLogs logs={APPLY} status="fail" blockId="apply-vpc" autoOpen {...props} {...next} />
  )
  const result = render(view({}))
  return { ...result, rerenderLogs: (next: Props) => result.rerender(view(next)) }
}

/**
 * The logs on a page with the find bar, and a way to send the Edit menu's
 * find items as the real menu would.
 */
function renderWithFindBar(props: Props = {}) {
  const testApi = makeTestApi()
  render(
    <ApiProvider api={testApi.api}>
      <button type="button">Elsewhere</button>
      <ViewLogs logs={APPLY} status="fail" blockId="apply-vpc" autoOpen {...props} />
      <FindBar />
    </ApiProvider>,
  )
  const find = async (action: "open" | "next" | "previous") => {
    await act(async () => {
      testApi.emit("menu:find", { action })
    })
  }
  return { find }
}

const logInput = () => screen.getByRole("textbox", { name: "Find in logs" })
const logStatus = () =>
  within(screen.getByRole("search", { name: "Search logs" })).getByRole("status")
const logBody = () => screen.getByRole("region", { name: "Log output" })
const painted = (name: string) => [...(registry.get(name) ?? [])].map((r) => r.toString())

describe("ViewLogs search", () => {
  it("opens from the search button, expanding the logs, and counts matches in the log text only", async () => {
    const user = userEvent.setup()
    renderLogs({ autoOpen: false })
    expect(screen.getByRole("button", { name: "View Logs" })).toHaveAttribute(
      "aria-expanded",
      "false",
    )

    await user.click(screen.getByRole("button", { name: "Search logs" }))
    expect(screen.getByRole("button", { name: "View Logs" })).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    expect(logInput()).toHaveFocus()
    expect(screen.getByRole("button", { name: "Search logs" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )

    await user.type(logInput(), "nat_gateway")
    // Without layout, the search starts at the end of the log.
    expect(logStatus()).toHaveTextContent("3 of 3")
    expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual(["nat_gateway", "nat_gateway", "nat_gateway"])
    expect(painted(LOG_ACTIVE_HIGHLIGHT)).toEqual(["nat_gateway"])
    expect(registry.get(LOG_ACTIVE_HIGHLIGHT)?.priority).toBe(1)

    // Timestamps aren't log text.
    const time = new Date(APPLY[0]!.timestamp).toLocaleTimeString()
    expect(screen.getAllByText(time).length).toBeGreaterThan(0)
    await user.clear(logInput())
    await user.type(logInput(), time)
    expect(logStatus()).toHaveTextContent("No results")
    expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual([])
  })

  it("steps with Enter, Shift+Enter and the buttons, wrapping around", async () => {
    const user = userEvent.setup()
    renderLogs()
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.type(logInput(), "creat")
    expect(logStatus()).toHaveTextContent("4 of 4")

    await user.keyboard("{Enter}")
    expect(logStatus()).toHaveTextContent("1 of 4")
    await user.keyboard("{Shift>}{Enter}{/Shift}")
    expect(logStatus()).toHaveTextContent("4 of 4")
    await user.click(screen.getByRole("button", { name: "Previous match" }))
    expect(logStatus()).toHaveTextContent("3 of 4")
    await user.click(screen.getByRole("button", { name: "Next match" }))
    expect(logStatus()).toHaveTextContent("4 of 4")
    // The buttons leave focus in the input, so typing carries on.
    expect(logInput()).toHaveFocus()

    // A longer query carries on from the current match.
    await user.keyboard("{Enter}{Enter}")
    expect(logStatus()).toHaveTextContent("2 of 4")
    await user.type(logInput(), "ion")
    expect(logStatus()).toHaveTextContent("1 of 1")
    expect(painted(LOG_ACTIVE_HIGHLIGHT)).toEqual(["Creation"])
  })

  it("matches case and regular expressions, keeping the last results while a regex doesn't parse", async () => {
    const user = userEvent.setup()
    renderLogs()
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.type(logInput(), "error")
    expect(logStatus()).toHaveTextContent("1 of 1")

    await user.click(screen.getByRole("button", { name: "Match case" }))
    expect(screen.getByRole("button", { name: "Match case" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    expect(logStatus()).toHaveTextContent("No results")
    await user.keyboard("{Alt>}c{/Alt}")
    expect(logStatus()).toHaveTextContent("1 of 1")

    await user.keyboard("{Alt>}r{/Alt}")
    expect(screen.getByRole("button", { name: "Use regular expression" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await user.clear(logInput())
    // Pasted: user.type reads "[" as the start of a key name.
    await user.paste("main\\[\\d\\]")
    expect(logStatus()).toHaveTextContent("3 of 3")
    expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual(["main[0]", "main[0]", "main[2]"])

    // One more "(" doesn't parse: the last results stay.
    await user.type(logInput(), "(")
    expect(logStatus()).toHaveTextContent("Invalid regex")
    expect(logInput()).toHaveAttribute("aria-invalid", "true")
    expect(painted(LOG_MATCH_HIGHLIGHT)).toHaveLength(3)
    await user.type(logInput(), ")")
    expect(logStatus()).toHaveTextContent("3 of 3")
    expect(logInput()).not.toHaveAttribute("aria-invalid")
  })

  it("shows only the matching lines, with how many of the lines show", async () => {
    const user = userEvent.setup()
    renderLogs()
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.type(logInput(), "nat_gateway")
    await user.keyboard("{Alt>}l{/Alt}")

    expect(screen.getByRole("button", { name: "Show only matching lines" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    expect(screen.getByText("Showing 3 of 4 lines")).toBeInTheDocument()
    expect(screen.queryByText("aws_route_table.private: Creating...")).not.toBeInTheDocument()

    await user.clear(logInput())
    await user.type(logInput(), "nothing like this")
    expect(screen.getByText("Showing 0 of 4 lines")).toBeInTheDocument()
    expect(screen.getByText("No matching lines.")).toBeInTheDocument()

    // A closed search shows the whole log again.
    await user.keyboard("{Escape}")
    expect(screen.queryByText(/^Showing/)).not.toBeInTheDocument()
    expect(screen.getByText("aws_route_table.private: Creating...")).toBeInTheDocument()
  })

  it("counts matching lines as they stream in, keeping the current match", async () => {
    const user = userEvent.setup()
    const { rerenderLogs } = renderLogs({ logs: APPLY.slice(0, 2), status: "running" })
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.click(logInput())
    await user.paste("main[0]")
    await user.keyboard("{Enter}")
    expect(logStatus()).toHaveTextContent("1 of 2")

    rerenderLogs({ logs: [...APPLY, entry("Retrying aws_nat_gateway.main[0]")], status: "running" })
    expect(logStatus()).toHaveTextContent("1 of 3")
    expect(painted(LOG_MATCH_HIGHLIGHT)).toHaveLength(3)
  })

  it("closes on Escape, returning focus to the log, and reopens with the query selected", async () => {
    const user = userEvent.setup()
    renderLogs()
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.type(logInput(), "creat")

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("search", { name: "Search logs" })).not.toBeInTheDocument()
    expect(logBody()).toHaveFocus()
    expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual([])

    await user.click(screen.getByRole("button", { name: "Search logs" }))
    expect(logInput()).toHaveValue("creat")
    expect(logInput()).toHaveFocus()
    expect(logStatus()).toHaveTextContent("4 of 4")
    await user.keyboard("route")
    expect(logInput()).toHaveValue("route")
  })

  it("highlights what a colored line shows, after its backspaces", async () => {
    const user = userEvent.setup()
    // Shown as "Draf! Draft": only the second Draft is on screen.
    renderLogs({ logs: [entry("\u001b[32mDraft\b!\u001b[0m Draft")] })
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.type(logInput(), "Draft")
    expect(logStatus()).toHaveTextContent("1 of 1")
    const [active] = registry.get(LOG_ACTIVE_HIGHLIGHT) ?? []
    expect(active?.toString()).toBe("Draft")
    expect(active?.startOffset).toBe(1)
  })

  it("closes when the logs collapse", async () => {
    const user = userEvent.setup()
    renderLogs()
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.type(logInput(), "creat")

    await user.click(screen.getByRole("button", { name: "View Logs" }))
    await user.click(screen.getByRole("button", { name: "View Logs" }))
    expect(screen.queryByRole("search", { name: "Search logs" })).not.toBeInTheDocument()
    expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual([])
  })
})

describe("ViewLogs and the Edit menu's Find items", () => {
  it("takes Find… and Find Next while the logs have focus, leaving the rest to the find bar", async () => {
    const user = userEvent.setup()
    const { find } = renderWithFindBar()

    logBody().focus()
    await find("open")
    expect(logInput()).toHaveFocus()
    expect(screen.queryByRole("textbox", { name: "Find in page" })).not.toBeInTheDocument()

    await user.type(logInput(), "creat")
    expect(logStatus()).toHaveTextContent("4 of 4")
    await find("next")
    expect(logStatus()).toHaveTextContent("1 of 4")
    await find("previous")
    expect(logStatus()).toHaveTextContent("4 of 4")

    screen.getByRole("button", { name: "Elsewhere" }).focus()
    await find("open")
    expect(screen.getByRole("textbox", { name: "Find in page" })).toHaveFocus()
  })

  it("opens a collapsed log's search from its header", async () => {
    const { find } = renderWithFindBar({ autoOpen: false })
    screen.getByRole("button", { name: "View Logs" }).focus()
    await find("open")
    expect(screen.getByRole("button", { name: "View Logs" })).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    expect(logInput()).toHaveFocus()
  })

  it("searches maximized logs, where Escape closes the search before the logs", async () => {
    const user = userEvent.setup()
    const { find } = renderWithFindBar()
    await user.click(screen.getByRole("button", { name: "Maximize logs" }))
    const dialog = screen.getByRole("dialog")
    expect(within(dialog).getByRole("region", { name: "Log output" })).toHaveFocus()

    // The reported bug: Find… did nothing here.
    await find("open")
    const input = within(dialog).getByRole("textbox", { name: "Find in logs" })
    expect(input).toHaveFocus()
    expect(document.querySelector('[aria-label="Find in page"]')).toBeNull()
    await user.type(input, "nat_gateway")
    expect(within(dialog).getByRole("status")).toHaveTextContent("3 of 3")

    await user.keyboard("{Escape}")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(within(dialog).queryByRole("search")).not.toBeInTheDocument()
    expect(within(dialog).getByRole("region", { name: "Log output" })).toHaveFocus()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("keeps the search across maximizing and minimizing", async () => {
    const user = userEvent.setup()
    renderLogs()
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.type(logInput(), "creat")
    await user.keyboard("{Enter}")
    expect(logStatus()).toHaveTextContent("1 of 4")

    await user.click(screen.getByRole("button", { name: "Maximize logs" }))
    const dialog = screen.getByRole("dialog")
    const input = within(dialog).getByRole("textbox", { name: "Find in logs" })
    expect(input).toHaveValue("creat")
    expect(input).toHaveFocus()
    expect(within(dialog).getByRole("status")).toHaveTextContent("1 of 4")
    await user.keyboard("{Enter}")

    await user.click(within(dialog).getByRole("button", { name: "Minimize logs" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(logStatus()).toHaveTextContent("2 of 4")
  })

  it("returns focus to the inline logs when the maximized logs close, so Find Next stays on them", async () => {
    const user = userEvent.setup()
    const { find } = renderWithFindBar()
    await user.click(screen.getByRole("button", { name: "Maximize logs" }))
    await find("open")
    await user.type(
      within(screen.getByRole("dialog")).getByRole("textbox", { name: "Find in logs" }),
      "nat_gateway",
    )
    await user.click(screen.getByRole("button", { name: "Minimize logs" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(logInput()).toHaveFocus()
    await find("next")
    expect(logStatus()).toHaveTextContent("1 of 3")
    expect(document.querySelector('[aria-label="Find in page"]')).toBeNull()

    // With the search closed, to the button that maximized them.
    await user.keyboard("{Escape}")
    await user.click(screen.getByRole("button", { name: "Maximize logs" }))
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Maximize logs" })).toHaveFocus()
  })
})

describe("ViewLogs jump buttons", () => {
  /** Give the log body a scrollable size, which jsdom doesn't lay out. */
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

  it("shows Jump to bottom above the end and Jump to top a screen down", async () => {
    const user = userEvent.setup()
    renderLogs()
    const body = sizeBody(1000, 100)
    expect(screen.queryByRole("button", { name: "Jump to bottom" })).not.toBeInTheDocument()

    scrollTo(body, 50)
    expect(screen.getByRole("button", { name: "Jump to bottom" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Jump to top" })).not.toBeInTheDocument()

    scrollTo(body, 500)
    expect(screen.getByRole("button", { name: "Jump to top" })).toBeInTheDocument()

    // Far from the end, the jump is instant rather than smooth.
    await user.click(screen.getByRole("button", { name: "Jump to top" }))
    expect(body.scrollTop).toBe(0)
    expect(body).toHaveFocus()

    await user.keyboard("{End}")
    expect(body.scrollTop).toBe(900)
    fireEvent.scroll(body)
    expect(screen.queryByRole("button", { name: "Jump to bottom" })).not.toBeInTheDocument()
    await user.keyboard("{Home}")
    expect(body.scrollTop).toBe(0)
  })

  it("counts new lines while scrolled up during a run, and follows again from the count", async () => {
    const user = userEvent.setup()
    const { rerenderLogs } = renderLogs({ logs: APPLY.slice(0, 2), status: "running" })
    const body = sizeBody(1000, 100)
    scrollTo(body, 300)
    expect(screen.getByRole("button", { name: "Jump to bottom" })).toBeInTheDocument()

    rerenderLogs({ logs: APPLY, status: "running" })
    const pill = screen.getByRole("button", { name: "Jump to bottom: 2 new lines" })
    expect(pill).toHaveTextContent("2 new lines")
    // Following is paused: the new lines didn't move the view.
    expect(body.scrollTop).toBe(300)

    await user.click(pill)
    expect(body.scrollTop).toBe(900)
    fireEvent.scroll(body)
    expect(screen.queryByRole("button", { name: /^Jump to bottom/ })).not.toBeInTheDocument()

    // Following again: the next line scrolls the view to the end.
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 1100 })
    rerenderLogs({ logs: [...APPLY, entry("Still creating...")], status: "running" })
    expect(body.scrollTop).toBe(1100)
  })

  it("jumps instantly while a run streams, so a new line can't cut a smooth jump short", async () => {
    const user = userEvent.setup()
    const { rerenderLogs } = renderLogs()
    const body = sizeBody(1000, 100)
    const smoothScroll = vi.fn()
    body.scrollTo = smoothScroll as typeof body.scrollTo
    // Three screens from the top of a finished log: smooth.
    scrollTo(body, 300)
    await user.click(screen.getByRole("button", { name: "Jump to top" }))
    expect(smoothScroll).toHaveBeenCalledWith({ top: 0, behavior: "smooth" })

    smoothScroll.mockClear()
    rerenderLogs({ status: "running" })
    scrollTo(body, 300)
    await user.click(screen.getByRole("button", { name: "Jump to top" }))
    expect(smoothScroll).not.toHaveBeenCalled()
    expect(body.scrollTop).toBe(0)
  })

  it("drops the new-lines count once nothing is below the view, as when only matching lines show", () => {
    // jsdom has no ResizeObserver; this one lets the test say when sizes change.
    const resized: (() => void)[] = []
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized.push(callback)
        }
        observe() {}
        disconnect() {}
      },
    )
    const { rerenderLogs } = renderLogs({ logs: APPLY.slice(0, 2), status: "running" })
    const body = sizeBody(1000, 100)
    scrollTo(body, 0)
    rerenderLogs({ logs: APPLY, status: "running" })
    expect(screen.getByRole("button", { name: "Jump to bottom: 2 new lines" })).toBeInTheDocument()

    // The log now fits, without a scroll.
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 100 })
    act(() => resized.forEach((callback) => callback()))
    expect(screen.queryByRole("button", { name: /^Jump to bottom/ })).not.toBeInTheDocument()
  })

  it("goes back to the plain button when the run ends", () => {
    const { rerenderLogs } = renderLogs({ logs: APPLY.slice(0, 2), status: "running" })
    const body = sizeBody(1000, 100)
    scrollTo(body, 300)
    rerenderLogs({ logs: APPLY, status: "running" })
    expect(screen.getByRole("button", { name: "Jump to bottom: 2 new lines" })).toBeInTheDocument()

    rerenderLogs({ logs: APPLY, status: "fail" })
    expect(screen.getByRole("button", { name: "Jump to bottom" })).toBeInTheDocument()
  })
})

describe("ViewLogs showLinesWith", () => {
  /** A Terragrunt run --all plan's log: every unit's lines tagged with it, one in color. */
  const STACK = [
    "13:01:39.163 INFO   The following units will be run",
    "13:01:39.222 STDOUT [subscriptions/dev] tofu: Plan: 0 to add, 1 to change, 1 to destroy.",
    "\u001b[32m13:01:39.223 STDOUT [subscriptions/dev] tofu: Saved the plan to: tfplan.tfplan\u001b[0m",
    "13:01:39.223 STDOUT [subscriptions/staging] tofu: Plan: 1 to add, 2 to change, 2 to destroy.",
    "Run Summary  3 units  59ms",
  ].map(entry)

  function renderStackLogs(props: Props = {}) {
    const ref = createRef<ViewLogsHandle>()
    render(<ViewLogs ref={ref} logs={STACK} status="success" blockId="plan-change" {...props} />)
    const showLinesWith = (text: string) => act(() => ref.current!.showLinesWith(text))
    return { showLinesWith }
  }

  const pressed = (name: string) =>
    screen.getByRole("button", { name }).getAttribute("aria-pressed")

  it("expands the logs when they are collapsed", () => {
    const { showLinesWith } = renderStackLogs()
    expect(screen.getByRole("button", { name: "View Logs" })).toHaveAttribute(
      "aria-expanded",
      "false",
    )

    showLinesWith("[subscriptions/dev]")

    expect(screen.getByRole("button", { name: "View Logs" })).toHaveAttribute(
      "aria-expanded",
      "true",
    )
  })

  it("searches for the text literally, with only the matching lines shown, and focuses the search", () => {
    const { showLinesWith } = renderStackLogs()
    showLinesWith("[subscriptions/dev]")

    expect(screen.getByRole("button", { name: "View Logs" })).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    expect(logInput()).toHaveValue("[subscriptions/dev]")
    expect(logInput()).toHaveFocus()
    expect(pressed("Use regular expression")).toBe("false")
    expect(pressed("Match case")).toBe("true")
    expect(pressed("Show only matching lines")).toBe("true")
    // The colored line counts: find searches the text as shown.
    expect(screen.getByText("Showing 2 of 5 lines")).toBeInTheDocument()
    expect(logStatus()).toHaveTextContent(/of 2/)
    expect(
      screen.queryByText(
        "13:01:39.223 STDOUT [subscriptions/staging] tofu: Plan: 1 to add, 2 to change, 2 to destroy.",
      ),
    ).not.toBeInTheDocument()
    // A regex: the default text matcher squashes the line's double spaces.
    expect(screen.queryByText(/^Run Summary\s+3 units\s+59ms$/)).not.toBeInTheDocument()
  })

  it("turns off a regular expression the reader had on, as [ starts a character class", async () => {
    const user = userEvent.setup()
    const { showLinesWith } = renderStackLogs({ autoOpen: true })
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.click(screen.getByRole("button", { name: "Use regular expression" }))
    expect(pressed("Use regular expression")).toBe("true")

    showLinesWith("[subscriptions/dev]")

    expect(pressed("Use regular expression")).toBe("false")
    expect(screen.getByText("Showing 2 of 5 lines")).toBeInTheDocument()
  })

  it("replaces the search the reader had open", async () => {
    const user = userEvent.setup()
    const { showLinesWith } = renderStackLogs({ autoOpen: true })
    await user.click(screen.getByRole("button", { name: "Search logs" }))
    await user.type(logInput(), "Run Summary")

    showLinesWith("[subscriptions/staging]")

    expect(logInput()).toHaveValue("[subscriptions/staging]")
    expect(screen.getByText("Showing 1 of 5 lines")).toBeInTheDocument()
  })

  it("shows the lines of another unit when called again", () => {
    const { showLinesWith } = renderStackLogs()
    showLinesWith("[subscriptions/dev]")
    showLinesWith("[subscriptions/staging]")

    expect(logInput()).toHaveValue("[subscriptions/staging]")
    expect(screen.getByText("Showing 1 of 5 lines")).toBeInTheDocument()
  })

  describe("the reader's own search", () => {
    /** The reader searches for "plan:" with a regular expression, ignoring case, all lines shown. */
    async function searchOfTheirOwn() {
      const user = userEvent.setup()
      const view = renderStackLogs({ autoOpen: true })
      await user.click(screen.getByRole("button", { name: "Search logs" }))
      await user.type(logInput(), "plan:")
      await user.click(screen.getByRole("button", { name: "Use regular expression" }))
      expect(options()).toEqual({ regex: "true", matchCase: "false", onlyMatching: "false" })
      return { user, ...view }
    }
    const options = () => ({
      regex: pressed("Use regular expression"),
      matchCase: pressed("Match case"),
      onlyMatching: pressed("Show only matching lines"),
    })
    const reopen = (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByRole("button", { name: "Search logs" }))

    it("comes back, query and options, when the reader closes Show in logs' search", async () => {
      const { user, showLinesWith } = await searchOfTheirOwn()
      showLinesWith("[subscriptions/dev]")
      expect(logInput()).toHaveValue("[subscriptions/dev]")

      await user.keyboard("{Escape}")
      await reopen(user)
      expect(logInput()).toHaveValue("plan:")
      expect(options()).toEqual({ regex: "true", matchCase: "false", onlyMatching: "false" })
      expect(logStatus()).toHaveTextContent(/of 2/)
    })

    it("comes back as it was when its regex didn't parse: invalid, and showing the last one that did", async () => {
      const { user, showLinesWith } = await searchOfTheirOwn()
      // One more "(" doesn't parse: the matches of "plan:" stay.
      await user.type(logInput(), "(")
      expect(logInput()).toHaveValue("plan:(")
      expect(logInput()).toHaveAttribute("aria-invalid", "true")
      expect(logStatus()).toHaveTextContent("Invalid regex")
      expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual(["Plan:", "Plan:"])

      showLinesWith("[subscriptions/dev]")
      expect(logInput()).toHaveValue("[subscriptions/dev]")
      expect(logInput()).not.toHaveAttribute("aria-invalid")
      expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual(["[subscriptions/dev]", "[subscriptions/dev]"])

      await user.keyboard("{Escape}")
      await reopen(user)
      expect(logInput()).toHaveValue("plan:(")
      expect(options()).toEqual({ regex: "true", matchCase: "false", onlyMatching: "false" })
      expect(logInput()).toHaveAttribute("aria-invalid", "true")
      expect(logStatus()).toHaveTextContent("Invalid regex")
      // The matches on screen are the reader's last good pattern's, not the unit's lines.
      expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual(["Plan:", "Plan:"])
    })

    it("comes back valid, with its own matches, when Show in logs replaced an invalid search that then parsed", async () => {
      const { user, showLinesWith } = await searchOfTheirOwn()
      await user.type(logInput(), "(")
      await user.type(logInput(), ")")
      expect(logInput()).not.toHaveAttribute("aria-invalid")
      expect(logInput()).toHaveValue("plan:()")
      showLinesWith("[subscriptions/dev]")

      await user.keyboard("{Escape}")
      await reopen(user)
      expect(logInput()).toHaveValue("plan:()")
      expect(logInput()).not.toHaveAttribute("aria-invalid")
      expect(painted(LOG_MATCH_HIGHLIGHT)).toEqual(["Plan:", "Plan:"])
    })

    it("becomes the reader's, with the options it has, when they edit its query", async () => {
      const { user, showLinesWith } = await searchOfTheirOwn()
      showLinesWith("[subscriptions/dev]")

      // An edit keeps Show in logs' options: literal, matching case, only matching lines.
      await user.type(logInput(), " tofu")
      expect(logInput()).toHaveValue("[subscriptions/dev] tofu")
      expect(options()).toEqual({ regex: "false", matchCase: "true", onlyMatching: "true" })
      expect(screen.getByText("Showing 2 of 5 lines")).toBeInTheDocument()

      // It's the reader's search now: closing keeps it, query and options.
      await user.keyboard("{Escape}")
      await reopen(user)
      expect(logInput()).toHaveValue("[subscriptions/dev] tofu")
      expect(options()).toEqual({ regex: "false", matchCase: "true", onlyMatching: "true" })
    })

    it("keeps the filter while the reader retypes the query", async () => {
      const { user, showLinesWith } = await searchOfTheirOwn()
      showLinesWith("[subscriptions/dev]")
      await user.clear(logInput())
      // Pasted: user.type reads [ as the start of a key's name.
      await user.paste("[subscriptions/staging]")
      // Still literal, so [ isn't a character class, and still only the matching lines.
      expect(options()).toEqual({ regex: "false", matchCase: "true", onlyMatching: "true" })
      expect(screen.getByText("Showing 1 of 5 lines")).toBeInTheDocument()
    })

    it("becomes the reader's when they set an option, so closing keeps it", async () => {
      const { user, showLinesWith } = await searchOfTheirOwn()
      showLinesWith("[subscriptions/dev]")
      await user.click(screen.getByRole("button", { name: "Match case" }))
      expect(options()).toEqual({ regex: "false", matchCase: "false", onlyMatching: "true" })

      await user.keyboard("{Escape}")
      await reopen(user)
      expect(logInput()).toHaveValue("[subscriptions/dev]")
      expect(options()).toEqual({ regex: "false", matchCase: "false", onlyMatching: "true" })
    })

    it("is the one saved first when Show in logs searches twice", async () => {
      const { user, showLinesWith } = await searchOfTheirOwn()
      showLinesWith("[subscriptions/dev]")
      showLinesWith("[subscriptions/staging]")

      await user.keyboard("{Escape}")
      await reopen(user)
      expect(logInput()).toHaveValue("plan:")
      expect(options()).toEqual({ regex: "true", matchCase: "false", onlyMatching: "false" })
    })

    it("is an empty search when the reader hadn't searched", async () => {
      const user = userEvent.setup()
      const { showLinesWith } = renderStackLogs()
      showLinesWith("[subscriptions/dev]")

      await user.keyboard("{Escape}")
      expect(screen.getByText(/^Run Summary\s+3 units\s+59ms$/)).toBeInTheDocument()
      await reopen(user)
      expect(logInput()).toHaveValue("")
      expect(options()).toEqual({ regex: "false", matchCase: "false", onlyMatching: "false" })
    })
  })
})
