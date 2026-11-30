import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { MenuItemConstructorOptions } from "electron"
import { Effect, type Scope } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  DOCS_URL,
  type EngineClient,
  type EngineServed,
  ISSUES_URL,
  type WindowCommand,
} from "@runbooks/core/protocol"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { appEngine } from "../engine.ts"
import { applicationMenu, type MenuEntry } from "./menu.ts"
import { closeShownSession, systemMenu } from "./systemMenu.ts"

/** A menu's items, each as its label, its role, or "-" for a separator. */
const shown = (menu: MenuItemConstructorOptions | undefined): string[] =>
  (menu?.submenu as MenuItemConstructorOptions[] | undefined)?.map((item) =>
    item.type === "separator" ? "-" : (item.label ?? `role:${item.role}`),
  ) ?? []

const named = (template: MenuItemConstructorOptions[], label: string) =>
  template.find((menu) => menu.label === label)

/** The item labelled `label` in the menu labelled `menu`. */
const itemOf = (template: MenuItemConstructorOptions[], menu: string, label: string) =>
  (named(template, menu)?.submenu as MenuItemConstructorOptions[] | undefined)?.find(
    (i) => i.label === label,
  )

const noActions = { openRunbook: () => {}, closeRunbook: () => {}, openInBrowser: () => {} }
const noSend = () => {}

/** Clicks `item`, as Electron does. */
const click = (item: MenuItemConstructorOptions | undefined) => {
  if (item?.click === undefined) throw new Error(`${item?.label ?? "The item"} does nothing`)
  ;(item.click as () => void)()
}

describe("the application menu", () => {
  it("shows each menu that has entries in the bar's order, the app menu by the app's name", () => {
    const entries: MenuEntry[] = [
      { menu: "Help", section: "links", item: { label: "Report Issue" } },
      { menu: "File", section: "open", item: { label: "Open Runbook…" } },
      { menu: "app", section: "quit", item: { role: "quit" } },
    ]
    expect(applicationMenu(entries, "Runbooks", noSend).map((menu) => menu.label)).toEqual([
      "Runbooks",
      "File",
      "Help",
    ])
  })

  it("puts a separator between two sections with items, and keeps the list's order within one", () => {
    const entries: MenuEntry[] = [
      { menu: "Edit", section: "find", item: { label: "Find…" } },
      { menu: "Edit", section: "history", item: { role: "undo" } },
      { menu: "Edit", section: "find", item: { label: "Find Next" } },
      { menu: "Edit", section: "history", item: { role: "redo" } },
      { menu: "Edit", section: "select", item: { role: "selectAll" } },
    ]
    expect(shown(named(applicationMenu(entries, "Runbooks", noSend), "Edit"))).toEqual([
      "role:undo",
      "role:redo",
      "-",
      "role:selectAll",
      "-",
      "Find…",
      "Find Next",
    ])
  })

  it("takes another package's entry into its section beside the system's, with nothing else to change", () => {
    const shortcuts: MenuEntry = {
      menu: "Help",
      section: "links",
      item: { label: "Keyboard Shortcuts" },
      command: "commandPalette",
    }
    const sent: string[] = []
    const template = applicationMenu(
      [...systemMenu("linux", noActions), shortcuts],
      "Runbooks",
      (command) => sent.push(command),
    )
    click(itemOf(template, "Help", "Keyboard Shortcuts"))
    expect(sent).toEqual(["commandPalette"])
    expect(shown(named(template, "Help"))).toEqual([
      "Learn More",
      "Report Issue",
      "Keyboard Shortcuts",
    ])
  })
})

describe("the system package's menu entries", () => {
  it("has macOS's app menu and File's Close Window there, and Quit in File elsewhere", () => {
    const mac = applicationMenu(systemMenu("darwin", noActions), "Runbooks", noSend)
    expect(mac.map((menu) => menu.label)).toEqual([
      "Runbooks",
      "File",
      "Edit",
      "View",
      "Window",
      "Help",
    ])
    expect(shown(named(mac, "Runbooks"))).toEqual([
      "role:about",
      "-",
      "Preferences…",
      "-",
      "role:services",
      "-",
      "role:hide",
      "role:hideOthers",
      "role:unhide",
      "-",
      "role:quit",
    ])
    expect(shown(named(mac, "File"))).toEqual([
      "Open Runbook…",
      "Open from URL…",
      "-",
      "Close Runbook",
      "-",
      "role:close",
    ])

    for (const platform of ["linux", "win32"] as const) {
      const other = applicationMenu(systemMenu(platform, noActions), "Runbooks", noSend)
      expect(other.map((menu) => menu.label)).toEqual(["File", "Edit", "View", "Window", "Help"])
      expect(shown(named(other, "File")).at(-1)).toBe("role:quit")
      expect(shown(named(other, "Window"))).toEqual(["role:minimize", "role:close"])
      // Today's has Preferences… in macOS's app menu only.
      expect(other.flatMap((menu) => shown(menu))).not.toContain("Preferences…")
    }
  })

  it("opens the docs and the issue tracker from Help, and runs File's items' actions", () => {
    const opened: string[] = []
    const asked: string[] = []
    const template = applicationMenu(
      systemMenu("linux", {
        openRunbook: () => asked.push("open"),
        closeRunbook: () => asked.push("close"),
        openInBrowser: (url) => opened.push(url),
      }),
      "Runbooks",
      noSend,
    )
    const choose = (menu: string, label: string) => click(itemOf(template, menu, label))
    choose("Help", "Learn More")
    choose("Help", "Report Issue")
    expect(opened).toEqual([DOCS_URL, ISSUES_URL])
    expect(DOCS_URL).toBe("https://runbooks.gruntwork.io/")

    choose("File", "Open Runbook…")
    choose("File", "Close Runbook")
    expect(asked).toEqual(["open", "close"])
    expect(itemOf(template, "File", "Open Runbook…")?.accelerator).toBe("CmdOrCtrl+O")
    expect(itemOf(template, "File", "Close Runbook")?.accelerator).toBe("CmdOrCtrl+Shift+W")
  })

  // Today's id and accelerator for each (electron/main/menu.ts); `registered` is
  // false where the window binds the key itself.
  const WINDOW_ITEMS = [
    {
      platform: "darwin",
      menu: "Runbooks",
      label: "Preferences…",
      id: undefined,
      accelerator: "CmdOrCtrl+,",
      registered: true,
      command: "preferences",
    },
    {
      platform: "linux",
      menu: "File",
      label: "Open from URL…",
      id: undefined,
      accelerator: "CmdOrCtrl+Shift+O",
      registered: true,
      command: "openFromUrl",
    },
    {
      platform: "linux",
      menu: "View",
      label: "Command Palette…",
      id: "command-palette",
      accelerator: "CmdOrCtrl+K",
      registered: false,
      command: "commandPalette",
    },
    {
      platform: "linux",
      menu: "Edit",
      label: "Find…",
      id: "find",
      accelerator: "CmdOrCtrl+F",
      registered: false,
      command: "find",
    },
    {
      platform: "linux",
      menu: "Edit",
      label: "Find Next",
      id: "find-next",
      accelerator: "CmdOrCtrl+G",
      registered: false,
      command: "findNext",
    },
    {
      platform: "linux",
      menu: "Edit",
      label: "Find Previous",
      id: "find-previous",
      accelerator: "Shift+CmdOrCtrl+G",
      registered: false,
      command: "findPrevious",
    },
  ] as const

  it.each(WINDOW_ITEMS)(
    "sends the window $command from $menu > $label on $platform, with today's id and key",
    ({ platform, menu, label, id, accelerator, registered, command }) => {
      const sent: WindowCommand[] = []
      const template = applicationMenu(systemMenu(platform, noActions), "Runbooks", (sending) =>
        sent.push(sending),
      )
      const item = itemOf(template, menu, label)
      expect({
        id: item?.id,
        accelerator: item?.accelerator,
        registered: item?.registerAccelerator ?? true,
      }).toEqual({ id, accelerator, registered })
      click(item)
      expect(sent).toEqual([command])
    },
  )

  it("has View > Command Palette… above View's own items", () => {
    expect(
      shown(named(applicationMenu(systemMenu("linux", noActions), "Runbooks", noSend), "View")),
    ).toEqual([
      "Command Palette…",
      "-",
      "role:reload",
      "role:forceReload",
      "role:toggleDevTools",
      "-",
      "role:zoomIn",
      "role:zoomOut",
      "role:resetZoom",
      "-",
      "role:togglefullscreen",
    ])
  })

  it("has Edit's Find…, Find Next and Find Previous below Select All", () => {
    expect(
      shown(named(applicationMenu(systemMenu("linux", noActions), "Runbooks", noSend), "Edit")),
    ).toEqual([
      "role:undo",
      "role:redo",
      "-",
      "role:cut",
      "role:copy",
      "role:paste",
      "-",
      "role:selectAll",
      "-",
      "Find…",
      "Find Next",
      "Find Previous",
    ])
  })
})

describe("an entry's window command", () => {
  it("is sent when its item is clicked, and an item with no command keeps its own click", () => {
    const sent: string[] = []
    const clicked: string[] = []
    const entries: MenuEntry[] = [
      { menu: "Edit", section: "find", item: { label: "Find…" }, command: "find" },
      { menu: "Edit", section: "find", item: { label: "Find Next" }, command: "findNext" },
      { menu: "File", section: "open", item: { label: "Open", click: () => clicked.push("open") } },
    ]
    const template = applicationMenu(entries, "Runbooks", (command) => sent.push(command))
    click(itemOf(template, "Edit", "Find Next"))
    click(itemOf(template, "Edit", "Find…"))
    click(itemOf(template, "File", "Open"))
    expect(sent).toEqual(["findNext", "find"])
    expect(clicked).toEqual(["open"])
  })
})

describe("closing the runbook the window shows", () => {
  let folder: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-menu-")))
    mkdirSync(path.join(folder, "user data"))
    for (const name of ["first", "second"]) {
      mkdirSync(path.join(folder, name))
      writeFileSync(path.join(folder, name, "runbook.mdx"), `# The ${name} runbook\n`)
    }
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  /** Runs `use` with a person's client of the app's engine. */
  const withEngine = <A>(
    use: (client: EngineClient) => Effect.Effect<A, unknown, Scope.Scope | EngineServed>,
  ) =>
    Effect.runPromise(
      Effect.flatMap(makeInProcessClient("person"), use).pipe(
        Effect.scoped,
        Effect.provide(
          appEngine({
            boilerplate: { path: "/app/resources/bin/boilerplate", whenMissing: "Reinstall." },
            boilerplateWasm: {
              folder: "/app/resources/wasm",
              whenMissing: "Reinstall.",
              worker: "/app/main/wasmWorker.js",
            },
            userData: path.join(folder, "user data"),
            legacySettings: path.join(folder, "user data"),
            appVersion: "0.31.0",
            processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
            fakeCredentials: false,
            sessionCipher: testSessionCipher({ key: 1 }),
          }),
        ),
      ),
    )

  it("closes the session opened last, and leaves the one before it open", async () => {
    const left = await withEngine((client) =>
      Effect.gen(function* () {
        for (const name of ["first", "second"])
          yield* client.OpenSession({ path: path.join(folder, name, "runbook.mdx") })
        const closed = yield* closeShownSession(client)
        return {
          closed,
          open: (yield* client.ListSessions()).map((s) => path.basename(path.dirname(s.path))),
        }
      }),
    )
    expect(left).toEqual({ closed: true, open: ["first"] })
  })

  it("closes the session a person opened last, and leaves an agent's opened since open", async () => {
    const left = await withEngine((person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const agent = yield* makeInProcessClient("agent")
        yield* person.OpenSession({ path: path.join(folder, "first", "runbook.mdx") })
        yield* agent.OpenSession({ path: path.join(folder, "second", "runbook.mdx") })
        const closed = yield* closeShownSession(person)
        return {
          closed,
          open: (yield* person.ListSessions()).map((s) => path.basename(path.dirname(s.path))),
        }
      }),
    )
    expect(left).toEqual({ closed: true, open: ["second"] })
  })

  it("closes nothing when only an agent's runbook is open", async () => {
    const left = await withEngine((person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const agent = yield* makeInProcessClient("agent")
        yield* agent.OpenSession({ path: path.join(folder, "second", "runbook.mdx") })
        return {
          closed: yield* closeShownSession(person),
          open: (yield* person.ListSessions()).length,
        }
      }),
    )
    expect(left).toEqual({ closed: false, open: 1 })
  })

  it("closes nothing when no runbook is open", async () => {
    expect(await withEngine(closeShownSession)).toBe(false)
  })
})
