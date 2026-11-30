import { describe, expect, it } from "bun:test"
import type { MenuItemConstructorOptions } from "electron"
import type { WindowCommand } from "@runbooks/core/protocol"
import { applicationMenu } from "../system/menu.ts"
import { systemMenu } from "../system/systemMenu.ts"
import { SESSIONS_MENU } from "./menu.ts"

const noActions = { openRunbook: () => {}, closeRunbook: () => {}, openInBrowser: () => {} }

/** The File menu's items, from the system package's entries and these. */
function fileMenu(send: (command: WindowCommand) => void): MenuItemConstructorOptions[] {
  const template = applicationMenu(
    [...systemMenu("linux", noActions), ...SESSIONS_MENU],
    "Runbooks",
    send,
  )
  const file = template.find((menu) => menu.label === "File")
  return (file?.submenu as MenuItemConstructorOptions[] | undefined) ?? []
}

describe("the sessions package's menu entries", () => {
  it("go in File between Open from URL… and Close Runbook, with today's ids and no accelerator", () => {
    const items = fileMenu(() => {})
    expect(items.map((item) => (item.type === "separator" ? "-" : item.label))).toEqual([
      "Open Runbook…",
      "Open from URL…",
      "-",
      "Switch Session…",
      "Rename Session…",
      "Reset Session",
      "-",
      "Close Runbook",
      "-",
      undefined,
    ])
    expect(items.filter((item) => item.id !== undefined).map((item) => item.id)).toEqual([
      "switch-session",
      "rename-session",
      "reset-session",
    ])
    expect(items.filter((item) => item.id !== undefined).map((item) => item.accelerator)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
  })

  it("send the window its command when clicked", () => {
    const sent: WindowCommand[] = []
    const items = fileMenu((command) => sent.push(command))
    for (const label of ["Switch Session…", "Rename Session…", "Reset Session"]) {
      const click = items.find((item) => item.label === label)?.click
      if (click === undefined) throw new Error(`${label} does nothing`)
      ;(click as () => void)()
    }
    expect(sent).toEqual(["switchSession", "renameSession", "resetSession"])
  })
})
