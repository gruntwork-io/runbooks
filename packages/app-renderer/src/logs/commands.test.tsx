import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import JSZip from "jszip"
import type { EngineClient } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain, type FakeMain } from "../fakeMain.ts"
import { makeWindowCommands } from "../palette/windowCommands.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { useState } = await import("react")
const { cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
})

const STREAMS = new Set(["Events", "WatchSettings", "WatchWindowCommands"])
const VIEW = {
  settings: { ...SETTINGS },
  file: "/home/settings.json",
  problems: [],
}
const OPEN = {
  session: "00000000-0000-7000-8000-000000000001",
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  blocks: 1,
  openedBy: "person",
}
const HASH = `sha256:${"3".repeat(64)}`
const DOCUMENT = {
  hash: HASH,
  tree: {
    type: "root",
    children: [{ type: "heading", depth: 1, children: [{ type: "text", value: "Deploy" }] }],
  },
  blocks: [],
  warnings: [],
}
const SETUP = {
  block: "setup",
  tag: "Example",
  class: "task",
  status: { _tag: "Done", outcome: "success" },
  actions: ["run"],
}
const SESSION = {
  session: "00000000-0000-7000-8000-000000000001",
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  trust: { trusted: true, hash: HASH },
  blocks: [SETUP],
  shown: [],
  warnings: [],
}

const welcomeMain = () =>
  fakeMain((tag) => {
    if (tag === "ListSessions") return []
    if (tag === "ListSavedSessions") return { sessions: [], more: false }
    return undefined
  }, STREAMS)

const runbookMain = (lines: ReadonlyArray<string>) =>
  fakeMain((tag) => {
    if (tag === "ListSessions") return [OPEN]
    if (tag === "GetDocument") return DOCUMENT
    if (tag === "GetSettings") return VIEW
    if (tag === "GetSession") return SESSION
    if (tag === "GetBlock")
      return {
        ...SETUP,
        outputs: {},
        log: {
          run: "run-setup",
          offset: 0,
          total: lines.length,
          lines: lines.map((text) => ({ stream: "stdout", text, at: "2026-12-03T22:00:14.000Z" })),
        },
      }
    return undefined
  }, STREAMS)

const engineOf = async (main: FakeMain): Promise<EngineClient> => {
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  return Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
}

async function windowOver(main: FakeMain) {
  const engine = await engineOf(main)
  const Window = () => {
    const [commands] = useState(() => makeWindowCommands(engine))
    return <App engine={engine} commands={commands} version="0.31.0" />
  }
  render(<Window />)
}

const menuItems = () =>
  [...screen.getByRole("menu").querySelectorAll("[role=menuitem], [role=separator]")].map((each) =>
    each.getAttribute("role") === "separator"
      ? "separator"
      : `${each.textContent}${each.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`,
  )

const paletteRows = () =>
  within(screen.getByRole("dialog", { name: "Command Palette" }))
    .queryAllByRole("option")
    .map(
      (option) =>
        `${option.textContent}${option.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`,
    )

async function downloading(run: () => Promise<void>) {
  const saved: { name: string; type: string; bytes: Promise<ArrayBuffer> }[] = []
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
    event.preventDefault()
    const blob = blobs.get(link.href)
    if (blob === undefined) throw new Error(`No blob at ${link.href}`)
    saved.push({ name: link.download, type: blob.type, bytes: blob.arrayBuffer() })
  }
  globalThis.document.addEventListener("click", onClick)
  try {
    await run()
    return saved
  } finally {
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
    globalThis.document.removeEventListener("click", onClick)
  }
}

const filesIn = async (bytes: Promise<ArrayBuffer>) =>
  Object.keys((await JSZip.loadAsync(await bytes)).files)

describe("the logs' Download All Logs items", () => {
  it("are the Header menu's last section, disabled with no runbook open, which the palette doesn't list", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(menuItems().slice(-3)).toEqual([
      "separator",
      "Download All Logs (Text) (disabled)",
      "Download All Logs (JSON) (disabled)",
    ])
    await user.keyboard("{Escape}")
    await user.keyboard("{Control>}k{/Control}")
    expect(paletteRows().filter((row) => row.startsWith("Download All Logs"))).toEqual([])
  })

  it("with a runbook open whose runs wrote nothing, are disabled in the Header menu, and in the palette's Logs group beside its places", async () => {
    const user = userEvent.setup()
    await windowOver(runbookMain([]))
    await screen.findByRole("heading", { name: "Deploy" })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(menuItems().slice(-2)).toEqual([
      "Download All Logs (Text) (disabled)",
      "Download All Logs (JSON) (disabled)",
    ])
    await user.keyboard("{Escape}")
    await user.keyboard("{Control>}k{/Control}")
    const rows = paletteRows()
    expect(rows.filter((row) => row.startsWith("Download All Logs"))).toEqual([
      "Download All Logs (Text) (disabled)",
      "Download All Logs (JSON) (disabled)",
    ])
    expect(rows).toContain("Find in Runbook…Ctrl+F")
  })

  it("download every block's log as one zip, raw from the Header menu and structured from the palette", async () => {
    const user = userEvent.setup()
    await windowOver(runbookMain(["[INFO] installing", "done"]))
    await screen.findByRole("heading", { name: "Deploy" })
    const fromMenu = await downloading(async () => {
      await user.click(screen.getByRole("button", { name: "Menu" }))
      await user.click(screen.getByRole("menuitem", { name: "Download All Logs (Text)" }))
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    })
    expect(fromMenu.map(({ type }) => type)).toEqual(["application/zip"])
    expect(fromMenu[0]!.name).toMatch(/^runbook-logs-.*\.zip$/)
    expect(await filesIn(fromMenu[0]!.bytes)).toEqual(["setup.log"])

    const fromPalette = await downloading(async () => {
      await user.keyboard("{Control>}k{/Control}")
      await user.keyboard("logs json{Enter}")
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Command Palette" })).toBeNull(),
      )
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    })
    expect(await filesIn(fromPalette[0]!.bytes)).toEqual(["setup.json"])
  })
})
