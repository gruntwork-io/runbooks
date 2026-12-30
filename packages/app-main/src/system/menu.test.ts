import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type {
  BrowserWindow,
  MenuItemConstructorOptions,
  MessageBoxOptions,
  OpenDialogOptions,
} from "electron"
import { Effect, Fiber, Queue, Schema, type Scope } from "effect"
import { RunbookReloads } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  BlockId,
  DOCS_URL,
  type EngineClient,
  type EngineServed,
  ISSUES_URL,
  type WindowCommand,
} from "@runbooks/core/protocol"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { appEngine } from "../engine.ts"
import { makeLaterLaunches } from "../launch.ts"
import { INSTALL_CLI, UNINSTALL_CLI } from "./cliInstallDialogs.ts"
import { applicationMenu, type MenuEntry } from "./menu.ts"
import { menuEntries } from "./menuEntries.ts"
import { makeStopQuestion } from "./stopQuestion.ts"
import { askToOpenRunbook, closeRunbook, rereadShownRunbook, systemMenu } from "./systemMenu.ts"

const shown = (menu: MenuItemConstructorOptions | undefined): string[] =>
  (menu?.submenu as MenuItemConstructorOptions[] | undefined)?.map((item) =>
    item.type === "separator" ? "-" : (item.label ?? `role:${item.role}`),
  ) ?? []

const named = (template: MenuItemConstructorOptions[], label: string) =>
  template.find((menu) => menu.label === label)

const itemOf = (template: MenuItemConstructorOptions[], menu: string, label: string) =>
  (named(template, menu)?.submenu as MenuItemConstructorOptions[] | undefined)?.find(
    (i) => i.label === label,
  )

const noActions = {
  openRunbook: () => {},
  closeRunbook: () => {},
  reloadRunbook: () => {},
  openInBrowser: () => {},
  zoomIn: () => {},
  zoomOut: () => {},
  actualSize: () => {},
}
const noSend = () => {}

const click = (item: MenuItemConstructorOptions | undefined) => {
  if (item?.click === undefined) throw new Error(`${item?.label ?? "The item"} does nothing`)
  ;(item.click as () => void)()
}

describe("the application menu", () => {
  it("shows each menu that has entries in the bar's order, the app menu by the app's name", () => {
    const entries: MenuEntry[] = [
      { menu: "Help", section: "links", item: { label: "Report an Issue" } },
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
      { menu: "Edit", section: "find", item: { label: "Find in Runbook…" } },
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
      "Find in Runbook…",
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
      "Documentation",
      "Report an Issue",
      "Keyboard Shortcuts",
    ])
  })
})

describe("the system package's menu entries", () => {
  it("has macOS's app menu and File's Close Window there, and Preferences and Quit in File elsewhere", () => {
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
      expect(shown(named(other, "File")).slice(-3)).toEqual(["-", "Preferences…", "role:quit"])
      expect(shown(named(other, "Window"))).toEqual(["role:minimize", "role:close"])
    }
  })

  it("opens the docs and the issue tracker from Help, and runs File's and View's items' actions", () => {
    const opened: string[] = []
    const asked: string[] = []
    const template = applicationMenu(
      systemMenu("linux", {
        ...noActions,
        openRunbook: () => asked.push("open"),
        closeRunbook: () => asked.push("close"),
        reloadRunbook: (page) => asked.push(`reload ${page}`),
        openInBrowser: (url) => opened.push(url),
      }),
      "Runbooks",
      noSend,
    )
    const choose = (menu: string, label: string) => click(itemOf(template, menu, label))
    choose("Help", "Documentation")
    choose("Help", "Report an Issue")
    expect(opened).toEqual([DOCS_URL, ISSUES_URL])
    expect(DOCS_URL).toBe("https://runbooks.gruntwork.io/")

    choose("File", "Open Runbook…")
    choose("File", "Close Runbook")
    choose("View", "Reload")
    choose("View", "Force Reload")
    expect(asked).toEqual(["open", "close", "reload cached", "reload fresh"])
    expect(itemOf(template, "View", "Reload")?.accelerator).toBe("CmdOrCtrl+R")
    expect(itemOf(template, "View", "Force Reload")?.accelerator).toBe("Shift+CmdOrCtrl+R")
    expect(itemOf(template, "File", "Open Runbook…")?.accelerator).toBe("CmdOrCtrl+O")
    expect(itemOf(template, "File", "Close Runbook")?.accelerator).toBe("CmdOrCtrl+Shift+W")
  })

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
      label: "Find in Runbook…",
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
    "sends the window $command from $menu > $label on $platform, with its id and key",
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
      "Reload",
      "Force Reload",
      "role:toggleDevTools",
      "-",
      "Zoom In",
      "Zoom In",
      "Zoom Out",
      "Actual Size",
      "-",
      "role:togglefullscreen",
    ])
  })

  it("zooms from View's items, with no role, and from a hidden Zoom In on Cmd or Ctrl and =", () => {
    const zoomed: string[] = []
    const template = applicationMenu(
      systemMenu("linux", {
        ...noActions,
        zoomIn: () => zoomed.push("in"),
        zoomOut: () => zoomed.push("out"),
        actualSize: () => zoomed.push("actual"),
      }),
      "Runbooks",
      noSend,
    )
    const view = named(template, "View")?.submenu as MenuItemConstructorOptions[]
    const items = view.filter((item) => /^Zoom|^Actual/.test(item.label ?? ""))
    for (const item of items) click(item)
    expect(zoomed).toEqual(["in", "in", "out", "actual"])
    expect(
      items.map(({ label, accelerator, visible, role }) => [label, accelerator, visible, role]),
    ).toEqual([
      ["Zoom In", "CmdOrCtrl+Plus", undefined, undefined],
      ["Zoom In", "CmdOrCtrl+=", false, undefined],
      ["Zoom Out", "CmdOrCtrl+-", undefined, undefined],
      ["Actual Size", "CmdOrCtrl+0", undefined, undefined],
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
      "Find in Runbook…",
      "Find Next",
      "Find Previous",
    ])
  })
})

describe("the menu bar, from every package's entries", () => {
  const bar = (platform: NodeJS.Platform) =>
    Object.fromEntries(
      applicationMenu(
        menuEntries(platform, { ...noActions, installCli: () => {}, uninstallCli: () => {} }),
        "Runbooks",
        noSend,
      ).map((menu) => [
        menu.label,
        (menu.submenu as MenuItemConstructorOptions[]).map((item) =>
          item.type === "separator"
            ? "-"
            : item.label === undefined
              ? `role:${item.role}`
              : [item.label, item.accelerator].filter((part) => part !== undefined).join(" "),
        ),
      ]),
    )

  const FILE = [
    "Open Runbook… CmdOrCtrl+O",
    "Open from URL… CmdOrCtrl+Shift+O",
    "Open Recent",
    "-",
    "Switch Session…",
    "Rename Session",
    "Start New Session",
    "Close Runbook CmdOrCtrl+Shift+W",
    "-",
  ]
  const EDIT = [
    "role:undo",
    "role:redo",
    "-",
    "role:cut",
    "role:copy",
    "role:paste",
    "-",
    "role:selectAll",
    "-",
    "Find in Runbook… CmdOrCtrl+F",
    "Find Next CmdOrCtrl+G",
    "Find Previous Shift+CmdOrCtrl+G",
  ]
  const VIEW = [
    "Command Palette… CmdOrCtrl+K",
    "-",
    "Reload CmdOrCtrl+R",
    "Force Reload Shift+CmdOrCtrl+R",
    "role:toggleDevTools",
    "-",
    "Zoom In CmdOrCtrl+Plus",
    "Zoom In CmdOrCtrl+=",
    "Zoom Out CmdOrCtrl+-",
    "Actual Size CmdOrCtrl+0",
    "-",
    "role:togglefullscreen",
  ]

  it("is the Runbooks, File, Edit, View, Window and Help menus on macOS", () => {
    expect(bar("darwin")).toEqual({
      Runbooks: [
        "role:about",
        "-",
        "Preferences… CmdOrCtrl+,",
        "Custom CA Certificate…",
        "-",
        INSTALL_CLI,
        UNINSTALL_CLI,
        "-",
        "role:services",
        "-",
        "role:hide",
        "role:hideOthers",
        "role:unhide",
        "-",
        "role:quit",
      ],
      File: [...FILE, "role:close"],
      Edit: EDIT,
      View: VIEW,
      Window: ["role:minimize", "role:zoom", "-", "role:front", "-", "role:window"],
      Help: ["Documentation", "Report an Issue"],
    })
  })

  it.each(["linux", "win32"] as const)(
    "is the File, Edit, View, Window and Help menus on %s",
    (platform) => {
      expect(bar(platform)).toEqual({
        File: [...FILE, "Preferences… CmdOrCtrl+,", "role:quit"],
        Edit: EDIT,
        View: VIEW,
        Window: ["role:minimize", "role:close"],
        Help: [
          "Documentation",
          "Report an Issue",
          "-",
          "Custom CA Certificate…",
          "-",
          INSTALL_CLI,
          UNINSTALL_CLI,
        ],
      })
    },
  )
})

describe("an entry's window command", () => {
  it("is sent when its item is clicked, and an item with no command keeps its own click", () => {
    const sent: string[] = []
    const clicked: string[] = []
    const entries: MenuEntry[] = [
      { menu: "Edit", section: "find", item: { label: "Find in Runbook…" }, command: "find" },
      { menu: "Edit", section: "find", item: { label: "Find Next" }, command: "findNext" },
      { menu: "File", section: "open", item: { label: "Open", click: () => clicked.push("open") } },
    ]
    const template = applicationMenu(entries, "Runbooks", (command) => sent.push(command))
    click(itemOf(template, "Edit", "Find Next"))
    click(itemOf(template, "Edit", "Find in Runbook…"))
    click(itemOf(template, "File", "Open"))
    expect(sent).toEqual(["findNext", "find"])
    expect(clicked).toEqual(["open"])
  })
})

const STOP_FIXTURE = path.resolve(import.meta.dirname, "../../../../blocks/command/testdata/stop")

describe("the runbook the window shows", () => {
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

  const withEngine = <A>(
    use: (
      client: EngineClient,
    ) => Effect.Effect<A, unknown, Scope.Scope | EngineServed | RunbookReloads>,
  ) =>
    Effect.runPromise(
      Effect.flatMap(makeInProcessClient("person"), use).pipe(
        Effect.scoped,
        Effect.provide(
          appEngine({
            watch: "off",
            systemTrust: unchangedSystemTrust,
            boilerplate: { path: "/app/resources/bin/boilerplate", whenMissing: "Reinstall." },
            previewParserWorker: "/app/main/previewParserWorker.js",
            boilerplateWasm: {
              folder: "/app/resources/wasm",
              whenMissing: "Reinstall.",
              worker: "/app/main/wasmWorker.js",
            },
            userData: path.join(folder, "user data"),
            legacySettings: path.join(folder, "user data"),
            appVersion: "0.31.0",
            processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
            packaged: true,
            plugins: {
              binDir: "/app/resources/bin",
              lockFile: "/app/resources/plugins.lock",
              whenMissing: "Reinstall.",
            },
            sessionCipher: testSessionCipher({ key: 1 }),
          }),
        ),
      ),
    )

  const closeAnswering = (response: number | Error) => {
    const asked: MessageBoxOptions[] = []
    const logged: string[] = []
    let reloads = 0
    let meanwhile: Effect.Effect<unknown, unknown> = Effect.void
    let release: () => void = () => {}
    let held: Promise<void> | undefined
    const stopQuestion = makeStopQuestion({
      show: async (box) => {
        asked.push(box)
        await Effect.runPromise(meanwhile)
        await held
        if (response instanceof Error) throw response
        return response
      },
      front: () => {},
    })
    return {
      asked,
      logged,
      reloads: () => reloads,
      close: (client: EngineClient) =>
        closeRunbook(client, {
          stopQuestion,
          reload: () => reloads++,
          log: (line) => logged.push(line),
        }),
      whileUp: (effect: Effect.Effect<unknown, unknown>) => {
        meanwhile = effect
      },
      hold: () => {
        held = new Promise((resolve) => {
          release = resolve
        })
      },
      answer: () => release(),
    }
  }

  const runbooksOpen = (client: EngineClient) =>
    Effect.map(client.ListSessions(), (sessions) =>
      sessions.map((s) => path.basename(path.dirname(s.path))),
    )

  const openRunning = (client: EngineClient) =>
    Effect.gen(function* () {
      const opened = yield* client.OpenSession({ path: path.join(STOP_FIXTURE, "runbook.mdx") })
      if (opened._tag !== "Opened") throw new Error("The runbook did not open.")
      const { session, trust } = opened.session
      yield* client.TrustSession({ session, hash: trust.hash })
      yield* client.RunBlock({ session, block: Schema.decodeSync(BlockId)("sleeps") })
      while (true) {
        const { blocks } = yield* client.GetSession({ session })
        if (blocks.some((block) => block.class === "task" && block.status._tag === "Running"))
          return session
        yield* Effect.sleep("10 millis")
      }
    })

  it("closes the session opened last, leaves the one before it open and loads the page again", async () => {
    const box = closeAnswering(1)
    const open = await withEngine((client) =>
      Effect.gen(function* () {
        for (const name of ["first", "second"])
          yield* client.OpenSession({ path: path.join(folder, name, "runbook.mdx") })
        yield* box.close(client)
        return yield* runbooksOpen(client)
      }),
    )
    expect(open).toEqual(["first"])
    expect(box.asked).toEqual([])
    expect(box.reloads()).toBe(1)
    expect(box.logged).toEqual([])
  })

  it("closes the session a person opened last, and leaves an agent's opened since open", async () => {
    const box = closeAnswering(1)
    const open = await withEngine((person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const agent = yield* makeInProcessClient("agent")
        yield* person.OpenSession({ path: path.join(folder, "first", "runbook.mdx") })
        yield* agent.OpenSession({ path: path.join(folder, "second", "runbook.mdx") })
        yield* box.close(person)
        return yield* runbooksOpen(person)
      }),
    )
    expect(open).toEqual(["second"])
  })

  it("closes nothing and loads nothing again when only an agent's runbook is open, or none", async () => {
    const box = closeAnswering(1)
    const open = await withEngine((person) =>
      Effect.gen(function* () {
        yield* box.close(person)
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const agent = yield* makeInProcessClient("agent")
        yield* agent.OpenSession({ path: path.join(folder, "second", "runbook.mdx") })
        yield* box.close(person)
        return yield* runbooksOpen(person)
      }),
    )
    expect(open).toEqual(["second"])
    expect(box.reloads()).toBe(0)
    expect(box.logged).toEqual([])
  })

  it("leaves a running script and its runbook alone on Keep running", async () => {
    const box = closeAnswering(0)
    const open = await withEngine((client) =>
      Effect.gen(function* () {
        yield* openRunning(client)
        yield* box.close(client)
        return yield* runbooksOpen(client)
      }),
    )
    expect(box.asked.map((asked) => asked.detail)).toEqual([
      "A script is still running. Closing the runbook stops it.",
    ])
    expect(open).toEqual(["stop"])
    expect(box.reloads()).toBe(0)
  })

  it("closes the runbook with a running script on Stop and close, and loads the page again", async () => {
    const box = closeAnswering(1)
    const open = await withEngine((client) =>
      Effect.gen(function* () {
        yield* openRunning(client)
        yield* box.close(client)
        return yield* runbooksOpen(client)
      }),
    )
    expect(box.asked).toHaveLength(1)
    expect(open).toEqual([])
    expect(box.reloads()).toBe(1)
  })

  it("closes the runbook it asked about, not one that came on screen meanwhile, and loads nothing again", async () => {
    const box = closeAnswering(1)
    const open = await withEngine((client) =>
      Effect.gen(function* () {
        yield* openRunning(client)
        box.whileUp(client.OpenSession({ path: path.join(folder, "first", "runbook.mdx") }))
        yield* box.close(client)
        return yield* runbooksOpen(client)
      }),
    )
    expect(open).toEqual(["first"])
    expect(box.reloads()).toBe(0)
    expect(box.logged).toEqual([])
  })

  it("logs nothing and loads nothing again when the runbook it asked about is gone by then", async () => {
    const box = closeAnswering(1)
    await withEngine((client) =>
      Effect.gen(function* () {
        const session = yield* openRunning(client)
        box.whileUp(client.CloseSession({ session }))
        yield* box.close(client)
      }),
    )
    expect(box.asked).toHaveLength(1)
    expect(box.logged).toEqual([])
    expect(box.reloads()).toBe(0)
  })

  it("shows one box for a second Close Runbook while the box is up", async () => {
    const box = closeAnswering(1)
    box.hold()
    const open = await withEngine((client) =>
      Effect.gen(function* () {
        yield* openRunning(client)
        const first = yield* Effect.forkChild(box.close(client), { startImmediately: true })
        while (box.asked.length === 0) yield* Effect.sleep("10 millis")
        yield* box.close(client)
        const meanwhile = yield* runbooksOpen(client)
        box.answer()
        yield* Fiber.join(first)
        return { meanwhile, after: yield* runbooksOpen(client) }
      }),
    )
    expect(open).toEqual({ meanwhile: ["stop"], after: [] })
    expect(box.asked).toHaveLength(1)
    expect(box.reloads()).toBe(1)
  })

  it("asks with the words for a check that failed, before it closes", async () => {
    const box = closeAnswering(0)
    const open = await withEngine((client) =>
      Effect.gen(function* () {
        yield* client.OpenSession({ path: path.join(folder, "first", "runbook.mdx") })
        yield* box.close({ ...client, GetSession: () => Effect.die("unreadable") })
        return yield* runbooksOpen(client)
      }),
    )
    expect(box.asked.map((asked) => asked.message)).toEqual(["Stop a script that may be running?"])
    expect(open).toEqual(["first"])
  })

  it("logs that it could not close when the box can't be shown, and closes nothing", async () => {
    const box = closeAnswering(new Error("no display"))
    const open = await withEngine((client) =>
      Effect.gen(function* () {
        yield* openRunning(client)
        yield* box.close(client)
        return yield* runbooksOpen(client)
      }),
    )
    expect(box.logged).toEqual(["Runbooks could not close the runbook: no display"])
    expect(open).toEqual(["stop"])
    expect(box.reloads()).toBe(0)
  })

  it("reads the runbook a person opened last again from disk, then reloads the page: a changed one asks for trust again, and an agent's isn't read", async () => {
    const read = await withEngine((person) =>
      Effect.gen(function* () {
        const reloads = yield* RunbookReloads
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const agent = yield* makeInProcessClient("agent")
        const runbookOf = (name: string) =>
          path.join(folder, name, name === "first" ? "todo.txt" : "runbook.mdx")
        writeFileSync(runbookOf("first"), "# The first runbook\n")
        const first = yield* person.OpenSession({ path: runbookOf("first") })
        const second = yield* agent.OpenSession({ path: runbookOf("second") })
        if (first._tag !== "Opened" || second._tag !== "Opened") throw new Error("did not open")
        const [mine, theirs] = [first.session.session, second.session.session]
        yield* person.TrustSession({ session: mine, hash: first.session.trust.hash })
        const hashes = Effect.all([
          Effect.map(person.GetDocument({ session: mine }), ({ hash }) => hash),
          Effect.map(agent.GetDocument({ session: theirs }), ({ hash }) => hash),
        ])
        const before = yield* hashes
        for (const name of ["first", "second"])
          writeFileSync(runbookOf(name), `# The ${name} runbook\n\nEdited on disk.\n`)
        let reloaded = 0
        const logged: string[] = []
        yield* rereadShownRunbook(person, reloads, {
          reload: () => reloaded++,
          log: (line) => logged.push(line),
        })
        const after = yield* hashes
        return {
          reloaded,
          logged,
          mineChanged: after[0] !== before[0],
          theirsChanged: after[1] !== before[1],
          trusted: (yield* person.GetSession({ session: mine })).trust.trusted,
        }
      }),
    )
    expect(read).toEqual({
      reloaded: 1,
      logged: [],
      mineChanged: true,
      theirsChanged: false,
      trusted: false,
    })
  })

  it("says why it kept the runbook it had when the one on disk has errors or is gone, keeping its trust, and reloads the page each time", async () => {
    const file = path.join(folder, "first", "runbook.mdx")
    const read = await withEngine((person) =>
      Effect.gen(function* () {
        const reloads = yield* RunbookReloads
        const opened = yield* person.OpenSession({ path: file })
        if (opened._tag !== "Opened") throw new Error("did not open")
        const { session, trust } = opened.session
        yield* person.TrustSession({ session, hash: trust.hash })
        let reloaded = 0
        const logged: string[] = []
        const reread = rereadShownRunbook(person, reloads, {
          reload: () => reloaded++,
          log: (line) => logged.push(line),
        })
        writeFileSync(file, '# The first runbook\n\n<div title="unclosed"\n')
        yield* reread
        rmSync(file)
        yield* reread
        return {
          reloaded,
          logged,
          trust: (yield* person.GetSession({ session })).trust,
          held: trust.hash,
        }
      }),
    )
    expect(read).toEqual({
      reloaded: 2,
      logged: [
        expect.stringMatching(
          /^Runbooks kept the runbook it had, as the one on disk has errors: \S/,
        ),
        expect.stringMatching(/^Runbooks could not read the runbook again: \S.*runbook\.mdx/),
      ],
      trust: { trusted: true, hash: read.held },
      held: read.held,
    })
  })

  it("keeps an unchanged runbook's trust when it reads it again, and reloads the page with none open", async () => {
    const read = await withEngine((person) =>
      Effect.gen(function* () {
        const reloads = yield* RunbookReloads
        let reloaded = 0
        const logged: string[] = []
        const reread = rereadShownRunbook(person, reloads, {
          reload: () => reloaded++,
          log: (line) => logged.push(line),
        })
        yield* reread
        const none = reloaded
        const opened = yield* person.OpenSession({
          path: path.join(folder, "first", "runbook.mdx"),
        })
        if (opened._tag !== "Opened") throw new Error("did not open")
        const { session, trust } = opened.session
        yield* person.TrustSession({ session, hash: trust.hash })
        yield* reread
        const after = yield* person.GetSession({ session })
        return {
          none,
          reloaded,
          logged,
          resumed: after.resumed,
          trust: after.trust,
          held: trust.hash,
        }
      }),
    )
    expect(read).toEqual({
      none: 1,
      reloaded: 2,
      resumed: undefined,
      logged: [],
      trust: { trusted: true, hash: read.held },
      held: read.held,
    })
  })

  const window = {} as BrowserWindow

  const askToOpen = (
    opened: ReadonlyArray<{ readonly name: string; readonly by: "person" | "agent" }>,
    chosen: string | Error | undefined,
  ) =>
    withEngine((person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const agent = yield* makeInProcessClient("agent")
        for (const { name, by } of opened)
          yield* (by === "person" ? person : agent).OpenSession({
            path: path.join(folder, name, "runbook.mdx"),
          })
        const asked: Array<{
          readonly parent: BrowserWindow
          readonly options: OpenDialogOptions
        }> = []
        const logged: string[] = []
        const later = yield* makeLaterLaunches()
        yield* askToOpenRunbook(person, {
          window,
          dialog: {
            showOpenDialog: (parent, options) => {
              asked.push({ parent, options })
              if (chosen instanceof Error) return Promise.reject(chosen)
              return Promise.resolve(
                chosen === undefined
                  ? { canceled: true, filePaths: [] }
                  : { canceled: false, filePaths: [chosen] },
              )
            },
          },
          later,
          log: (line) => logged.push(line),
        })
        return { asked, launches: yield* Queue.clear(later), logged }
      }),
    )

  it("asks for a runbook in the folder of the one a person opened last, and opens it in its place", async () => {
    const chosen = path.join(folder, "first", "runbook.mdx")
    const { asked, launches, logged } = await askToOpen(
      [
        { name: "first", by: "person" },
        { name: "second", by: "person" },
      ],
      chosen,
    )
    expect(asked).toHaveLength(1)
    expect(asked[0]?.parent).toBe(window)
    expect(asked[0]?.options.defaultPath).toBe(path.join(folder, "second"))
    expect(asked[0]?.options.properties).toEqual(["openFile", "openDirectory"])
    expect(asked[0]?.options.filters).toEqual([
      { name: "Runbook files", extensions: ["mdx", "md"] },
    ])
    expect(launches).toEqual([{ argument: chosen, startedIn: undefined, inPlace: true }])
    expect(logged).toEqual([])
  })

  it("asks in the OS's own folder when no runbook a person opened is shown, an agent's included", async () => {
    for (const opened of [[], [{ name: "second", by: "agent" }]] as const) {
      const { asked } = await askToOpen(opened, undefined)
      expect(asked.map(({ options }) => "defaultPath" in options)).toEqual([false])
    }
  })

  it("opens nothing, and says why, when the dialog fails", async () => {
    const { launches, logged } = await askToOpen([], new Error("no display"))
    expect(launches).toEqual([])
    expect(logged).toEqual(["Runbooks could not ask for a runbook to open: no display"])
  })

  it("opens nothing when the dialog is cancelled", async () => {
    const { asked, launches, logged } = await askToOpen(
      [{ name: "first", by: "person" }],
      undefined,
    )
    expect(asked).toHaveLength(1)
    expect(launches).toEqual([])
    expect(logged).toEqual([])
  })
})
