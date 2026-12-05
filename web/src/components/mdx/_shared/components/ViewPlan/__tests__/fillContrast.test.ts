import { describe, it, expect } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { ACTION_FILL } from "../ActionMarks"

// Each action's fill draws a bar segment, a tab's underline and a swatch on
// the panel's surfaces, so it needs 3:1 against them (WCAG 1.4.11, non-text
// contrast), in light and dark mode and on every panel tone. The colors are
// the theme's, read from App.css and converted from OKLCH the way the browser
// does; headless Chrome's rendering of the compiled CSS agreed to within
// 0.001 of luminance when this was written.

const CSS = readFileSync(resolve(__dirname, "../../../../../../css/App.css"), "utf8")

/** The custom properties a rule sets, as written. */
function rule(selector: string): Record<string, string> {
  const start = CSS.indexOf(`${selector} {`)
  if (start === -1) throw new Error(`no ${selector} in App.css`)
  const body = CSS.slice(start, CSS.indexOf("}", start))
  return Object.fromEntries(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]),
  )
}

/** A value with its var() references followed, fallbacks included. */
function resolveVar(value: string, vars: Record<string, string>): string {
  const ref = value.match(/^var\((--[\w-]+)(?:,\s*(.+))?\)$/)
  if (!ref) return value
  const set = vars[ref[1]!]
  if (set !== undefined) return resolveVar(set, vars)
  if (ref[2] === undefined) throw new Error(`${ref[1]} isn't set`)
  return resolveVar(ref[2], vars)
}

/** An oklch() color's relative luminance, through OKLab and linear sRGB, clipped to sRGB. */
function luminance(color: string): number {
  const m = color.match(/^oklch\(([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)/)
  if (!m) throw new Error(`not an opaque oklch() color: ${color}`)
  const L = Number(m[1]) / (m[2] ? 100 : 1)
  const C = Number(m[3])
  const h = (Number(m[4]) * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const mid = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const clip = (v: number) => Math.min(1, Math.max(0, v))
  const red = clip(4.0767416621 * l - 3.3077115913 * mid + 0.2309699292 * s)
  const green = clip(-1.2684380046 * l + 2.6097574011 * mid - 0.3413193965 * s)
  const blue = clip(-0.0041960863 * l - 0.7034186147 * mid + 1.707614701 * s)
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

const contrast = (a: string, b: string) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light! + 0.05) / (dark! + 0.05)
}

/**
 * The colors that draw a fill's shape, as var() expressions: its background
 * or outline. A hatch's pale stripe (a -muted color) fills between the lines
 * it's drawn with. A utility (bg-warning) reads its --color-* theme alias; an
 * arbitrary value reads the theme's own variable (var(--destructive)).
 */
function markColors(classes: string): string[] {
  const colors = [...classes.matchAll(/var\((--[\w-]+)\)|(?:^|[\s:])bg-([a-z][\w-]*)/g)].map((m) =>
    m[1] ? `var(${m[1]})` : `var(--color-${m[2]!})`,
  )
  return [...new Set(colors)].filter((color) => !color.endsWith("-muted)"))
}

const MODES = { light: {}, dark: rule(".dark") }
const TONES = {
  none: {},
  success: rule('[data-panel-tone="success"]'),
  fail: rule('[data-panel-tone="fail"]'),
  warn: rule('[data-panel-tone="warn"]'),
}

describe("the conversion", () => {
  it("gives white 1 and black 0", () => {
    expect(luminance("oklch(1 0 0)")).toBeCloseTo(1, 3)
    expect(luminance("oklch(0 0 0)")).toBe(0)
  })

  it("gives Tailwind's red-600 (#e7000b) its luminance", () => {
    // #e7000b: 0.2126 × lin(231) + 0.0722 × lin(11)
    expect(luminance("oklch(0.577 0.245 27.325)")).toBeCloseTo(0.1701, 3)
  })
})

describe("the theme's colors in View Plan's classes", () => {
  // @theme inline sets each --color-* once, at :root, as an alias of the
  // theme's variable, so in an arbitrary value it keeps :root's light value
  // under .dark. A class reads the theme's own variable, or a utility.
  it("reads no --color-* alias in an arbitrary value", () => {
    for (const [action, classes] of Object.entries(ACTION_FILL)) {
      expect(classes, action).not.toContain("var(--color-")
    }
    const dir = resolve(__dirname, "..")
    const sources = readdirSync(dir).filter((file) => /\.tsx?$/.test(file))
    expect(sources).toContain("ActionMarks.tsx")
    for (const file of sources) {
      expect(readFileSync(resolve(dir, file), "utf8"), file).not.toContain("var(--color-")
    }
  })
})

describe("each action's fill on the panel", () => {
  it("draws every fill with a theme color", () => {
    for (const [action, classes] of Object.entries(ACTION_FILL)) {
      expect(markColors(classes), action).not.toEqual([])
    }
  })

  for (const [mode, modeVars] of Object.entries(MODES)) {
    for (const [tone, toneVars] of Object.entries(TONES)) {
      const vars = { ...rule("@theme inline"), ...rule(":root"), ...modeVars, ...toneVars }
      const panel = resolveVar("var(--color-panel)", vars)
      const selected = resolveVar("var(--color-panel-selected)", vars)

      it.each(Object.entries(ACTION_FILL))(
        `meets 3:1 in ${mode} mode on the ${tone} panel and its selected row: %s`,
        (_action, classes) => {
          for (const mark of markColors(classes)) {
            const color = resolveVar(mark, vars)
            expect(contrast(color, panel), `${mark} on the panel`).toBeGreaterThanOrEqual(3)
            expect(contrast(color, selected), `${mark} on a selected row`).toBeGreaterThanOrEqual(3)
          }
        },
      )
    }
  }
})
