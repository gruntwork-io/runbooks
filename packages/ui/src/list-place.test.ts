import { afterAll, describe, expect, it } from "bun:test"
import { listPlace } from "./list-place.ts"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 })

describe("a list's place beside its box", () => {
  it.each([
    ["room below for the tallest, with more above", 400, 436, "bottom", 300],
    ["room only above", 700, 736, "top", 300],
    ["room on neither side, more above", 250, 650, "top", 238],
    ["room on neither side, more below", 200, 550, "bottom", 238],
    ["the same room on both sides", 250, 550, "bottom", 238],
  ])("with %s, takes a side and the height there", (_room, top, bottom, side, height) => {
    const box = { top, bottom } as DOMRect
    expect(listPlace(box, 300)).toEqual({ side: side as "top" | "bottom", height })
  })
})
