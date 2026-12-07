import { describe, expect, it } from "bun:test"
import { clampWidth, keyedWidth, MIN_RUNBOOK_WIDTH, PANEL_ROOM, shownWidth } from "./width.ts"

describe("the divider's widths", () => {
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
    // A reset asked for over a saved width.
    expect(shownWidth(757, { _tag: "Asked", width: null })).toBeNull()
  })
})
