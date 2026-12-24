import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

// jsdom has no media queries: a test gives the window its width (`layout`).
const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
quickTimers()

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  Reflect.deleteProperty(globalThis.window, "matchMedia")
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
})

const APP_CSS = readFileSync(new URL("../app.css", import.meta.url), "utf8")
const THEME_CSS = readFileSync(new URL("../../../ui/src/theme.css", import.meta.url), "utf8")
const BREAKPOINT = /--breakpoint-lg:\s*(\d+)px/.exec(THEME_CSS)?.[1]
const WIDE = `(width >= ${BREAKPOINT}px)`

const STREAMS = new Set(["Events", "WatchSettings", "WatchWindowCommands"])
const HASH = `sha256:${"3".repeat(64)}`
const VIEW = {
  settings: { ...SETTINGS },
  file: "/home/settings.json",
  problems: [],
}

const runbookMain = () =>
  fakeMain((tag) => {
    if (tag === "ListSessions")
      return [
        {
          session: "00000000-0000-7000-8000-000000000001",
          name: "brave-badger",
          path: "/work/deploy/runbook.mdx",
          blocks: 0,
          openedBy: "person",
        },
      ]
    if (tag === "GetDocument")
      return {
        hash: HASH,
        tree: {
          type: "root",
          children: [
            { type: "heading", depth: 1, children: [{ type: "text", value: "Deploy" }] },
            { type: "heading", depth: 2, children: [{ type: "text", value: "Roll back" }] },
          ],
        },
        blocks: [],
        warnings: [],
      }
    if (tag === "GetSettings") return VIEW
    if (tag === "GetSession")
      return {
        session: "00000000-0000-7000-8000-000000000001",
        name: "brave-badger",
        path: "/work/deploy/runbook.mdx",
        trust: { trusted: true, hash: HASH },
        blocks: [],
        shown: [],
        warnings: [],
      }
    if (tag === "GetGeneratedFiles") return { folder: "/work/s-1/generated", files: [] }
    if (tag === "GetRepositories") return []
    return undefined
  }, STREAMS)

/**
 * Gives the window `wide`, from the breakpoint theme.css has, or narrower,
 * which `resize` changes as the window's media query would.
 */
function layout(wide: boolean) {
  let now = wide
  const asked: string[] = []
  const changes = new Set<() => void>()
  const query = {
    get matches() {
      return now
    },
    addEventListener: (_: string, listener: () => void) => changes.add(listener),
    removeEventListener: (_: string, listener: () => void) => changes.delete(listener),
  }
  const other = { matches: false, addEventListener: () => {}, removeEventListener: () => {} }
  Object.defineProperty(globalThis.window, "matchMedia", {
    value: (media: string) => {
      asked.push(media)
      return media === WIDE ? query : other
    },
    configurable: true,
  })
  return {
    asked,
    resize: (next: boolean) => {
      now = next
      for (const changed of changes) changed()
    },
  }
}

async function windowOver(main: FakeMain, heading: string) {
  const user = userEvent.setup()
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  const { container } = render(
    <App engine={engine} commands={makeWindowCommands(engine)} version="0.31.0" />,
  )
  await screen.findByRole("heading", { name: heading })
  return { user, container }
}

const groupRows = (heading: string) => {
  const palette = screen.getByRole("dialog", { name: "Command Palette" })
  const group = [...palette.querySelectorAll("[cmdk-group]")].find(
    (each) => each.querySelector("[cmdk-group-heading]")?.textContent === heading,
  )
  return group === undefined
    ? []
    : within(group as HTMLElement)
        .queryAllByRole("option")
        .map((option) => option.textContent)
}

const closed = () =>
  waitFor(() => expect(screen.queryByRole("dialog", { name: "Command Palette" })).toBeNull())

describe("Show Files", () => {
  const headerButton = () => {
    const button = globalThis.document.querySelector<HTMLElement>(".header-files")
    if (button === null) throw new Error("no Files button")
    return button
  }
  const said = () => headerButton().getAttribute("aria-label")

  it("isn't listed with no runbook open, and there is no Files button", async () => {
    layout(true)
    const { user } = await windowOver(
      fakeMain((tag) => {
        if (tag === "ListSessions") return []
        return tag === "ListSavedSessions" ? { sessions: [], more: false } : undefined
      }, STREAMS),
      "Open a runbook to get started.",
    )
    expect(globalThis.document.querySelector(".header-files")).toBeNull()
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate")).toEqual([])
  })

  it("when wide, shows the Files panel after Find in Runbook…, and Hide Files hides it", async () => {
    layout(true)
    const { user, container } = await windowOver(runbookMain(), "Deploy")
    const split = () => container.querySelector<HTMLElement>(".files-split")!
    expect(split().dataset.files).toBe("hidden")
    expect(headerButton().nextElementSibling?.classList.contains("header-menu")).toBe(true)
    await user.keyboard("{Control>}k{/Control}")
    const rows = groupRows("Navigate")
    expect(rows.slice(rows.indexOf("Find in Runbook…Ctrl+F"))).toEqual([
      "Find in Runbook…Ctrl+F",
      "Show Files",
    ])
    await user.keyboard("artifacts{Enter}")
    await closed()
    expect(split().dataset.files).toBe("shown")
    expect(said()).toBe("Hide files")
    expect(globalThis.document.activeElement).not.toBe(
      screen.getByRole("heading", { name: "Files" }),
    )

    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide Files")
    await user.keyboard("generated{Enter}")
    await closed()
    expect(split().dataset.files).toBe("hidden")
    await user.click(headerButton())
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide Files")
  })

  it("when narrow, covers the runbook and focuses the heading once the palette has closed, then the button", async () => {
    layout(false)
    const { user, container } = await windowOver(runbookMain(), "Deploy")
    const split = () => container.querySelector<HTMLElement>(".files-split")!
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Show Files")
    await user.keyboard("artifacts{Enter}")
    await closed()
    expect(split().dataset.narrow).toBe("files")
    expect(split().dataset.files).toBe("hidden")
    await waitFor(() =>
      expect(globalThis.document.activeElement).toBe(
        screen.getByRole("heading", { name: "Files" }),
      ),
    )

    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide Files")
    await user.keyboard("artifacts{Enter}")
    await closed()
    expect(split().dataset.narrow).toBe("runbook")
    await waitFor(() => expect(globalThis.document.activeElement).toBe(headerButton()))
    await user.click(headerButton())
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide Files")
  })

  it("when narrow and showing the files, Jump to Section or Step… brings the runbook back before it scrolls to the heading", async () => {
    layout(false)
    const { user, container } = await windowOver(runbookMain(), "Deploy")
    const split = () => container.querySelector<HTMLElement>(".files-split")!
    await user.click(headerButton())
    expect(split().dataset.narrow).toBe("files")
    const prototype = globalThis.window.Element.prototype
    const own = prototype.scrollIntoView
    const scrolled: string[] = []
    prototype.scrollIntoView = function (this: Element) {
      if (this.id.startsWith("runbook-section-"))
        scrolled.push(`${this.textContent} with the ${split().dataset.narrow} shown`)
    }
    try {
      await user.keyboard("{Control>}k{/Control}")
      await user.keyboard("jump{Enter}")
      await user.keyboard("roll back{Enter}")
      await closed()
      await waitFor(() => expect(scrolled).toEqual(["Roll back with the runbook shown"]))
    } finally {
      prototype.scrollIntoView = own
    }
    expect(said()).toBe("Show files")
  })

  it("when narrow, keeps Back to runbook out of find in page, as app chrome", async () => {
    layout(false)
    const { user } = await windowOver(runbookMain(), "Deploy")
    expect(screen.getByRole("button", { name: "Back to runbook" })).toBeDefined()
    await user.keyboard("{Control>}f{/Control}")
    const box = await screen.findByRole("textbox", { name: "Find in runbook" })
    await waitFor(() => expect(globalThis.document.activeElement).toBe(box))
    const status = () => within(screen.getByRole("search")).getByRole("status").textContent
    await user.keyboard("back to runbook")
    await waitFor(() =>
      expect(status()).toBe(
        "Not found in this runbook. Some parts aren't searched, such as closed logs and form fields.",
      ),
    )
    await user.clear(box)
    await user.keyboard("deploy")
    await waitFor(() => expect(status()).toBe("1 of 1"))
  })

  it("asks for the media query theme.css's breakpoint gives, and app.css's two queries name that breakpoint", async () => {
    const { asked } = layout(true)
    await windowOver(runbookMain(), "Deploy")
    expect(BREAKPOINT).toBeDefined()
    expect(asked).toContain(WIDE)
    expect(APP_CSS).toContain(`@media (width < ${BREAKPOINT}px)`)
    expect(APP_CSS).toContain(`@media ${WIDE}`)
  })

  it("says what the layout shows, as the window crosses the breakpoint", async () => {
    const window = layout(true)
    const { user } = await windowOver(runbookMain(), "Deploy")
    await user.keyboard("{Control>}k{/Control}")
    await user.keyboard("artifacts{Enter}")
    await closed()
    window.resize(false)
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Show Files")
    await user.keyboard("{Escape}")
    await closed()
    window.resize(true)
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide Files")
  })
})
