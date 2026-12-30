import { describe, expect, it } from "bun:test"
import type { MenuItemConstructorOptions } from "electron"
import { DateTime, Schema } from "effect"
import {
  type SavedSessionSummary,
  SessionId,
  SessionName,
  type WindowCommand,
} from "@runbooks/core/protocol"
import { applicationMenu } from "../system/menu.ts"
import { systemMenu } from "../system/systemMenu.ts"
import {
  NO_RECENT_SESSIONS,
  type RecentSessionsMenu,
  recentSessionsMenu,
  SESSIONS_MENU,
} from "./menu.ts"

const noActions = {
  openRunbook: () => {},
  closeRunbook: () => {},
  reloadRunbook: () => {},
  openInBrowser: () => {},
  zoomIn: () => {},
  zoomOut: () => {},
  actualSize: () => {},
}

function fileMenu(
  platform: NodeJS.Platform,
  send: (command: WindowCommand) => void,
): MenuItemConstructorOptions[] {
  const template = applicationMenu(
    [...systemMenu(platform, noActions), ...SESSIONS_MENU],
    "Runbooks",
    send,
  )
  const file = template.find((menu) => menu.label === "File")
  return (file?.submenu as MenuItemConstructorOptions[] | undefined) ?? []
}

describe("the sessions package's menu entries", () => {
  it.each<[NodeJS.Platform, string[]]>([
    ["darwin", ["role:close"]],
    ["linux", ["Preferences…", "role:quit"]],
    ["win32", ["Preferences…", "role:quit"]],
  ])(
    "go in File between Open from URL… and Close Runbook on %s, with the ids switch-session, rename-session and reset-session and no accelerator",
    (platform, last) => {
      const items = fileMenu(platform, () => {})
      expect(
        items.map((item) =>
          item.type === "separator" ? "-" : (item.label ?? `role:${item.role}`),
        ),
      ).toEqual([
        "Open Runbook…",
        "Open from URL…",
        "-",
        "Switch Session…",
        "Rename Session",
        "Start New Session",
        "Close Runbook",
        "-",
        ...last,
      ])
      expect(items.filter((item) => item.id !== undefined).map((item) => item.id)).toEqual([
        "switch-session",
        "rename-session",
        "reset-session",
      ])
      expect(items.filter((item) => item.id !== undefined).map((item) => item.accelerator)).toEqual(
        [undefined, undefined, undefined],
      )
    },
  )

  it("send the window its command when clicked", () => {
    const sent: WindowCommand[] = []
    const items = fileMenu("linux", (command) => sent.push(command))
    for (const label of ["Switch Session…", "Rename Session", "Start New Session"]) {
      const click = items.find((item) => item.label === label)?.click
      if (click === undefined) throw new Error(`${label} does nothing`)
      ;(click as () => void)()
    }
    expect(sent).toEqual(["switchSession", "renameSession", "resetSession"])
  })
})

const click = (item: MenuItemConstructorOptions | undefined) => {
  if (item?.click === undefined) throw new Error(`${item?.label ?? "The item"} does nothing`)
  ;(item.click as () => void)()
}

describe("the Open Recent submenu", () => {
  const session = (name: string, runbook: string): SavedSessionSummary => ({
    session: Schema.decodeSync(SessionId)("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70"),
    name: Schema.decodeSync(SessionName)(name),
    path: runbook,
    createdAt: DateTime.makeUnsafe("2026-12-01T09:00:00.000Z"),
    usedAt: DateTime.makeUnsafe("2026-12-01T10:00:00.000Z"),
    runbookFound: true,
  })

  const submenu = (
    platform: NodeJS.Platform,
    menu: RecentSessionsMenu,
  ): MenuItemConstructorOptions[] => {
    const [entry] = recentSessionsMenu(platform, menu)
    const item: MenuItemConstructorOptions | undefined = entry?.item
    return (item?.submenu as MenuItemConstructorOptions[] | undefined) ?? []
  }

  it("is File > Open Recent, in the section of Open Runbook… and Open from URL…, with no accelerator", () => {
    const [entry] = recentSessionsMenu("linux", NO_RECENT_SESSIONS)
    expect([entry?.menu, entry?.section, entry?.item.label, entry?.item.accelerator]).toEqual([
      "File",
      "open",
      "Open Recent",
      undefined,
    ])
  })

  it("says, disabled, that there are no recent sessions when there are none", () => {
    expect(submenu("linux", NO_RECENT_SESSIONS)).toEqual([
      { label: "No Recent Sessions", enabled: false },
    ])
  })

  it("lists each session as its runbook's folder and its name, in the order it is given", () => {
    const items = submenu("linux", {
      recent: [
        session("brave-badger", "/work/deploy/runbook.mdx"),
        session("calm-crane", "C:\\work\\network\\runbook.mdx"),
        session("keen-kiwi", "/work/notes.md"),
      ],
      openRecent: () => {},
    })
    expect(items.map((item) => item.label)).toEqual([
      "deploy (brave-badger)",
      "network (calm-crane)",
      "notes.md (keen-kiwi)",
    ])
  })

  it("lists a session with a title under it, its invisible characters marked and its ampersand doubled", () => {
    const recent = [
      { ...session("brave-badger", "/work/deploy/runbook.mdx"), title: "Build\u200B & ship" },
    ]
    const items = submenu("linux", { recent, openRecent: () => {} })
    expect(items.map((item) => item.label)).toEqual(["Build[U+200B] && ship (brave-badger)"])
  })

  const titled = (name: string, folder: string, title = "Deploy") => ({
    ...session(name, `/work/${folder}/runbook.mdx`),
    title,
  })

  const labels = (platform: NodeJS.Platform, ...recent: SavedSessionSummary[]) =>
    submenu(platform, { recent, openRecent: () => {} }).map((item) => item.label)

  it("adds the folder's name to each of two entries with one name in different folders", () => {
    expect(
      labels(
        "linux",
        titled("brave-badger", "team-a"),
        titled("calm-crane", "team-b"),
        titled("keen-kiwi", "network", "Network"),
      ),
    ).toEqual([
      "Deploy (team-a) (brave-badger)",
      "Deploy (team-b) (calm-crane)",
      "Network (keen-kiwi)",
    ])
  })

  it("adds no folder's name to two sessions of one runbook", () => {
    expect(
      labels("linux", titled("brave-badger", "team-a"), titled("calm-crane", "team-a")),
    ).toEqual(["Deploy (brave-badger)", "Deploy (calm-crane)"])
  })

  it("adds the folder's name to both sessions of one runbook when another folder has its name", () => {
    expect(
      labels(
        "linux",
        titled("brave-badger", "team-a"),
        titled("calm-crane", "team-a"),
        titled("keen-kiwi", "team-b"),
      ),
    ).toEqual([
      "Deploy (team-a) (brave-badger)",
      "Deploy (team-a) (calm-crane)",
      "Deploy (team-b) (keen-kiwi)",
    ])
  })

  it("adds no folder's name where the folders of two entries have one name", () => {
    expect(
      labels("linux", titled("brave-badger", "x/deploy"), titled("calm-crane", "y/deploy")),
    ).toEqual(["Deploy (brave-badger)", "Deploy (calm-crane)"])
  })

  it("adds no folder's name to an entry named by its folder, and adds one to its namesake", () => {
    expect(
      labels(
        "linux",
        session("brave-badger", "/work/deploy/runbook.mdx"),
        titled("calm-crane", "team", "deploy"),
      ),
    ).toEqual(["deploy (brave-badger)", "deploy (team) (calm-crane)"])
  })

  it("doubles an ampersand in the folder's name it adds", () => {
    expect(labels("linux", titled("brave-badger", "r&d"), titled("calm-crane", "team-b"))).toEqual([
      "Deploy (r&&d) (brave-badger)",
      "Deploy (team-b) (calm-crane)",
    ])
  })

  it("opens the session of the item that was clicked", () => {
    const opened: string[] = []
    const first = session("brave-badger", "/work/deploy/runbook.mdx")
    const second = session("calm-crane", "/work/network/runbook.mdx")
    const items = submenu("linux", {
      recent: [first, second],
      openRecent: (target) => void opened.push(target.name),
    })
    click(items[1])
    click(items[0])
    expect(opened).toEqual(["calm-crane", "brave-badger"])
  })

  it("marks an invisible character in a runbook's name", () => {
    const items = submenu("linux", {
      recent: [session("brave-badger", "/work/de\u200Bploy/runbook.mdx")],
      openRecent: () => {},
    })
    expect(items[0]?.label).toBe("de[U+200B]ploy (brave-badger)")
  })

  it("doubles an ampersand off macOS, where it would mark an accelerator, and not on macOS", () => {
    const recent = [session("brave-badger", "/work/r&d/runbook.mdx")]
    expect(submenu("linux", { recent, openRecent: () => {} })[0]?.label).toBe("r&&d (brave-badger)")
    expect(submenu("win32", { recent, openRecent: () => {} })[0]?.label).toBe("r&&d (brave-badger)")
    expect(submenu("darwin", { recent, openRecent: () => {} })[0]?.label).toBe("r&d (brave-badger)")
  })
})
