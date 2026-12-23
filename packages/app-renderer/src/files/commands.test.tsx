import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

// jsdom has no media queries: a test gives the window its width (`layout`).
const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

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
  settings: {
    theme: "system",
    instructionMode: false,
    runbookWidth: null,
    askAboutGeneratedFiles: true,
    autoAccept: true,
    editedFiles: "template",
    caBundleFile: null,
    proxy: null,
    agentAccess: false,
    confirmAgentRuns: true,
    hiddenInRunbooks: [],
  },
  file: "/home/settings.json",
  problems: [],
}

const runbookMain = () =>
  fakeMain((tag) => {
    if (tag === "ListSessions")
      return [
        {
          session: "s-1",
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
          children: [{ type: "heading", depth: 1, children: [{ type: "text", value: "Deploy" }] }],
        },
        blocks: [],
        warnings: [],
      }
    if (tag === "GetSettings") return VIEW
    if (tag === "GetSession")
      return {
        session: "s-1",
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

describe("Show generated files", () => {
  it("isn't listed with no runbook open", async () => {
    layout(true)
    const { user } = await windowOver(
      fakeMain((tag) => (tag === "ListSessions" ? [] : undefined), STREAMS),
      "Open a runbook to get started.",
    )
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate")).toEqual(["Find in page…Ctrl+F"])
  })

  it("when wide, shows the Files panel after Find in page…, and Hide generated files hides it", async () => {
    layout(true)
    const { user, container } = await windowOver(runbookMain(), "Deploy")
    const split = () => container.querySelector<HTMLElement>(".files-split")!
    expect(split().dataset.files).toBe("hidden")
    await user.keyboard("{Control>}k{/Control}")
    const rows = groupRows("Navigate")
    expect(rows.slice(rows.indexOf("Find in page…Ctrl+F"))).toEqual([
      "Find in page…Ctrl+F",
      "Show generated files",
    ])
    await user.keyboard("artifacts{Enter}")
    await closed()
    expect(split().dataset.files).toBe("shown")

    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide generated files")
    await user.keyboard("artifacts{Enter}")
    await closed()
    expect(split().dataset.files).toBe("hidden")
    await user.click(screen.getByRole("button", { name: "Show generated files" }))
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide generated files")
  })

  it("when narrow, shows the files in place of the runbook, and back, as the Code and Markdown toggle does", async () => {
    layout(false)
    const { user, container } = await windowOver(runbookMain(), "Deploy")
    const split = () => container.querySelector<HTMLElement>(".files-split")!
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Show generated files")
    await user.keyboard("artifacts{Enter}")
    await closed()
    expect(split().dataset.narrow).toBe("files")
    expect(split().dataset.files).toBe("hidden")

    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide generated files")
    await user.keyboard("artifacts{Enter}")
    await closed()
    expect(split().dataset.narrow).toBe("runbook")
    await user.click(screen.getByRole("button", { name: "Code" }))
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide generated files")
  })

  it("when narrow and showing the files, Jump to section brings the runbook back before it scrolls to the heading", async () => {
    layout(false)
    const { user, container } = await windowOver(runbookMain(), "Deploy")
    const split = () => container.querySelector<HTMLElement>(".files-split")!
    await user.click(screen.getByRole("button", { name: "Code" }))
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
      await user.keyboard("Deploy{Enter}")
      await closed()
      await waitFor(() => expect(scrolled).toEqual(["Deploy with the runbook shown"]))
    } finally {
      prototype.scrollIntoView = own
    }
    expect(screen.getByRole("button", { name: "Markdown" }).getAttribute("aria-pressed")).toBe(
      "true",
    )
  })

  it("when narrow, keeps the Markdown and Code toggle out of find in page, as app chrome", async () => {
    layout(false)
    const { user } = await windowOver(runbookMain(), "Deploy")
    expect(screen.getByRole("button", { name: "Markdown" })).toBeDefined()
    await user.keyboard("{Control>}f{/Control}")
    const box = await screen.findByRole("textbox", { name: "Find in page" })
    await waitFor(() => expect(globalThis.document.activeElement).toBe(box))
    const status = () => within(screen.getByRole("search")).getByRole("status").textContent
    await user.keyboard("markdown")
    await waitFor(() => expect(status()).toBe("No results"))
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
    expect(groupRows("Navigate").at(-1)).toBe("Show generated files")
    await user.keyboard("{Escape}")
    await closed()
    window.resize(true)
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Navigate").at(-1)).toBe("Hide generated files")
  })
})
