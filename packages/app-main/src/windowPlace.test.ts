import { describe, expect, it } from "bun:test"
import { withinArea } from "./windowPlace.ts"

const AREA = { x: 0, y: 25, width: 1920, height: 1055 }
const MINIMUM = { width: 1024, height: 600 }
const INSIDE = { x: 100, y: 100, width: 1100, height: 700 }

const CASES = [
  ["inside", INSIDE, AREA, INSIDE],
  ["larger than the screen", { x: -10, y: 0, width: 6000, height: 4000 }, AREA, AREA],
  [
    "outside every screen",
    { ...INSIDE, x: 30_000, y: 30_000 },
    AREA,
    { ...INSIDE, x: 820, y: 380 },
  ],
  ["off the left edge", { ...INSIDE, x: -500 }, AREA, { ...INSIDE, x: 0 }],
  ["off the right edge", { ...INSIDE, x: 1500 }, AREA, { ...INSIDE, x: 820 }],
  ["off the top edge", { ...INSIDE, y: -300 }, AREA, { ...INSIDE, y: 25 }],
  ["off the bottom edge", { ...INSIDE, y: 900 }, AREA, { ...INSIDE, y: 380 }],
  [
    "on a screen with a negative origin",
    { x: -100, y: -2000, width: 1100, height: 700 },
    { x: -1280, y: -1024, width: 1280, height: 1024 },
    { x: -1100, y: -1024, width: 1100, height: 700 },
  ],
  [
    "on a screen smaller than the minimum",
    INSIDE,
    { x: 10, y: 20, width: 800, height: 500 },
    { x: 10, y: 20, ...MINIMUM },
  ],
] as const

describe("withinArea", () => {
  for (const [name, bounds, area, expected] of CASES)
    it(`places a window ${name}`, () => {
      expect(withinArea(bounds, area, MINIMUM)).toEqual(expected)
    })
})
