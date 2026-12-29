import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import {
  clampWidth,
  DRAG_THRESHOLD,
  keyedWidth,
  MIN_RUNBOOK_WIDTH,
  PANEL_ROOM,
  shownWidth,
} from "./width.ts"

const APP_CSS = readFileSync(new URL("../app.css", import.meta.url), "utf8")
const ROOT_PX = 16

describe("the divider's widths", () => {
  it("drags once a press moves past 4px, Windows' own drag width", () => {
    expect(DRAG_THRESHOLD).toBe(4)
  })

  it("leaves the panel the room app.css gives it: the runbook's width cap and the panel's own minimum", () => {
    expect(APP_CSS).toContain(`max-w-[calc(100%-${PANEL_ROOM / ROOT_PX}rem)]`)
    const minimum = /\.files-panel \{[^}]*min-width: ([\d.]+)rem/.exec(APP_CSS)?.[1]
    expect(minimum).toBeDefined()
    expect(PANEL_ROOM).toBeGreaterThan(Number(minimum) * ROOT_PX)
    expect(/\.files-panel \{[^}]*\}/.exec(APP_CSS)?.[0]).toContain("min-w-0 flex-1 ")
  })

  it("keeps the runbook at least 400px and leaves the panel its room, in whole pixels", () => {
    expect(clampWidth(757.4, 1280)).toBe(757)
    expect(clampWidth(100, 1280)).toBe(MIN_RUNBOOK_WIDTH)
    expect(clampWidth(5000, 1280)).toBe(1280 - PANEL_ROOM)
    expect(1280 - PANEL_ROOM).toBe(848)
  })

  it("moves 16px for an arrow key, and nothing for another", () => {
    expect(keyedWidth("ArrowLeft", 757, 1280)).toBe(741)
    expect(keyedWidth("ArrowRight", 757, 1280)).toBe(773)
    expect(keyedWidth("ArrowLeft", 405, 1280)).toBe(400)
    expect(keyedWidth("ArrowRight", 845, 1280)).toBe(848)
    expect(keyedWidth("Enter", 757, 1280)).toBeUndefined()
  })

  it("shows a held width, a drag's or an ask's, over the settings', and the settings' while none is held", () => {
    expect(shownWidth(null, undefined)).toBeNull()
    expect(shownWidth(500, undefined)).toBe(500)
    expect(shownWidth(null, { _tag: "Dragged", width: 757 })).toBe(757)
    expect(shownWidth(600, { _tag: "Asked", width: 757 })).toBe(757)
    expect(shownWidth(757, { _tag: "Asked", width: null })).toBeNull()
  })
})
