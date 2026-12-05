import { describe, it, expect } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { ACTION_FILL } from "../ActionMarks"

// Each action's fill draws a bar segment, a tab's underline and a swatch on
// the panel's surfaces. Its edge (the ring around it, or its fill where it has
// no ring) needs 3:1 against them (WCAG 1.4.11, non-text contrast), in light
// and dark mode and on every panel tone. And update must be told from destroy,
// forget from replace, by lightness alone, for readers who can't tell a red
// from an amber: at least 2:1 of luminance, under Machado et al.'s 2009
// simulations of protanopia and deuteranopia (severity 1) as well as normal
// vision. The colors are the theme's, read from App.css and converted from
// OKLCH the way the browser does; headless Chrome's rendering of the compiled
// CSS agreed to within 0.001 of luminance when this was written.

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

type Rgb = readonly [number, number, number]

/** An oklch() color as linear sRGB, through OKLab, clipped to the gamut. */
function linearRgb(color: string): Rgb {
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
  return [
    clip(4.0767416621 * l - 3.3077115913 * mid + 0.2309699292 * s),
    clip(-1.2684380046 * l + 2.6097574011 * mid - 0.3413193965 * s),
    clip(-0.0041960863 * l - 0.7034186147 * mid + 1.707614701 * s),
  ]
}

const luminanceOf = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b
const luminance = (color: string) => luminanceOf(linearRgb(color))

const ratio = (x: number, y: number) => (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
const contrast = (a: string, b: string) => ratio(luminance(a), luminance(b))

/**
 * Machado, Oliveira and Fernandes (2009), severity 1, row-major, applied to
 * linear RGB.
 */
const VISIONS: Record<string, readonly number[] | null> = {
  "normal vision": null,
  deuteranopia: [
    0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881,
  ],
  protanopia: [
    0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998,
  ],
}

/** A color's luminance as the vision sees it. */
function seen(color: string, vision: string): number {
  const matrix = VISIONS[vision]
  const rgb = linearRgb(color)
  if (!matrix) return luminanceOf(rgb)
  const row = (i: number) =>
    Math.min(
      1,
      Math.max(0, matrix[i]! * rgb[0] + matrix[i + 1]! * rgb[1] + matrix[i + 2]! * rgb[2]),
    )
  return luminanceOf([row(0), row(3), row(6)])
}

/**
 * The color that draws a fill's shape, as a var() expression: the ring around
 * it where it has one, else its background. Inside a ring a fill may be paler
 * than the panel, so long as the ring isn't. A hatch's pale stripe (a -muted
 * color) fills between the lines it's drawn with. A utility (bg-destructive)
 * reads its --color-* theme alias; an arbitrary value reads the theme's own
 * variable (var(--destructive)).
 */
function edgeOf(classes: string): string {
  const ring = classes.match(/shadow-\[inset_0_0_0_[\d.]+px_var\((--[\w-]+)\)\]/)
  if (ring) return `var(${ring[1]})`
  return bodyOf(classes)
}

/** The color that fills a shape: its background, or a hatch's strong stripe. */
function bodyOf(classes: string): string {
  const stripe = classes.match(/repeating-linear-gradient\(\d+deg,var\((--[\w-]+)\)/)
  if (stripe) return `var(${stripe[1]})`
  const background = classes.match(/(?:^|\s)bg-([a-z][\w-]*)/)
  if (background) return `var(--color-${background[1]})`
  throw new Error(`no color draws ${classes}`)
}

const MODES = { light: {}, dark: rule(".dark") }
const TONES = {
  none: {},
  success: rule('[data-panel-tone="success"]'),
  fail: rule('[data-panel-tone="fail"]'),
  warn: rule('[data-panel-tone="warn"]'),
}
const varsOf = (modeVars: Record<string, string>, toneVars: Record<string, string> = {}) => ({
  ...rule("@theme inline"),
  ...rule(":root"),
  ...modeVars,
  ...toneVars,
})

describe("the conversion", () => {
  it("gives white 1 and black 0", () => {
    expect(luminance("oklch(1 0 0)")).toBeCloseTo(1, 3)
    expect(luminance("oklch(0 0 0)")).toBe(0)
  })

  it("gives Tailwind's red-600 (#e7000b) its luminance", () => {
    // #e7000b: 0.2126 × lin(231) + 0.0722 × lin(11)
    expect(luminance("oklch(0.577 0.245 27.325)")).toBeCloseTo(0.1701, 3)
  })

  it("leaves grey as grey in every vision", () => {
    for (const vision of Object.keys(VISIONS)) {
      expect(seen("oklch(0.6 0 0)", vision), vision).toBeCloseTo(luminance("oklch(0.6 0 0)"), 2)
    }
  })

  it("puts the first Update amber on the first Destroy red at 1.13:1 for a deuteranope, as the reviewer measured", () => {
    // oklch(0.62 0.15 65) was Update's light fill before it was told apart from Destroy.
    const destroy = resolveVar("var(--destructive)", varsOf({}))
    const update = "oklch(0.62 0.15 65)"
    expect(ratio(seen(update, "deuteranopia"), seen(destroy, "deuteranopia"))).toBeCloseTo(1.13, 1)
    // Told apart by hue alone: near-equal luminance in both.
    expect(ratio(seen(update, "protanopia"), seen(destroy, "protanopia"))).toBeLessThan(2)
  })
})

describe("the theme's colors in View Plan's classes", () => {
  // @theme inline sets each --color-* once, at :root, as an alias of the
  // theme's variable. In the app .dark is on <html>, where :root's aliases
  // resolve, so a var(--color-*) in an arbitrary value is no bug there, but a
  // wrapper carrying .dark leaves it light. A class reads the theme's own
  // variable, or a utility, so it is right wherever .dark is.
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
  it("draws every fill with an edge in a theme color", () => {
    for (const [action, classes] of Object.entries(ACTION_FILL)) {
      expect(edgeOf(classes), action).toMatch(/^var\(--[\w-]+\)$/)
    }
  })

  it("measures update's and forget's ring, not their paler fills", () => {
    for (const action of ["update", "forget"] as const) {
      expect(edgeOf(ACTION_FILL[action]), action).toBe("var(--warning-foreground)")
    }
  })

  it("measures delete's and replace's destructive fill, which is darker than --destructive in dark mode", () => {
    expect(edgeOf(ACTION_FILL.replace)).toBe("var(--panel-destructive-fill)")
    expect(edgeOf(ACTION_FILL.delete)).toBe("var(--color-panel-destructive-fill)")
    const dark = varsOf(MODES.dark)
    expect(luminance(resolveVar("var(--panel-destructive-fill)", dark))).toBeLessThan(
      luminance(resolveVar("var(--destructive)", dark)),
    )
    // In light mode they are one color.
    const light = varsOf(MODES.light)
    expect(resolveVar("var(--panel-destructive-fill)", light)).toBe(
      resolveVar("var(--destructive)", light),
    )
  })

  for (const [mode, modeVars] of Object.entries(MODES)) {
    for (const [tone, toneVars] of Object.entries(TONES)) {
      const vars = varsOf(modeVars, toneVars)
      const panel = resolveVar("var(--color-panel)", vars)
      const selected = resolveVar("var(--color-panel-selected)", vars)

      it.each(Object.entries(ACTION_FILL))(
        `meets 3:1 in ${mode} mode on the ${tone} panel and its selected row: %s`,
        (_action, classes) => {
          const edge = edgeOf(classes)
          const color = resolveVar(edge, vars)
          expect(contrast(color, panel), `${edge} on the panel`).toBeGreaterThanOrEqual(3)
          expect(contrast(color, selected), `${edge} on a selected row`).toBeGreaterThanOrEqual(3)
        },
      )
    }
  }
})

describe("Update against Destroy for a deuteranope", () => {
  // The case this was written for: the first light amber sat 1.13:1 from
  // Destroy's red, and the dark one 1.55:1, so one read as the other.
  const gap = (modeVars: Record<string, string>) => {
    const vars = varsOf(modeVars)
    const update = resolveVar(bodyOf(ACTION_FILL.update), vars)
    const destroy = resolveVar(bodyOf(ACTION_FILL.delete), vars)
    return ratio(seen(update, "deuteranopia"), seen(destroy, "deuteranopia"))
  }

  it("is at least 2:1 in light mode", () => {
    expect(gap(MODES.light)).toBeGreaterThanOrEqual(2)
  })

  it("is at least 2:1 in dark mode too", () => {
    expect(gap(MODES.dark)).toBeGreaterThanOrEqual(2)
  })
})

describe("the fills that sit nearest in hue, told apart by lightness", () => {
  // Update's amber and destroy's red are one hue to a deuteranope or a
  // protanope, as forget's hatch and replace's are, so their luminances must
  // be 2:1 apart. 2:1 is below WCAG's 3:1 for graphics, which compares a mark
  // with its ground: these are two marks side by side, which also differ in
  // fill (solid or ringed, striped or not), so lightness is the second cue.
  const NEAR = 2
  const PAIRS = [
    ["update", "delete"],
    ["forget", "replace"],
  ] as const

  for (const [mode, modeVars] of Object.entries(MODES)) {
    const vars = varsOf(modeVars)
    for (const vision of Object.keys(VISIONS)) {
      it.each(PAIRS)(
        `tells %s from %s by lightness in ${mode} mode under ${vision}`,
        (first, second) => {
          const a = resolveVar(bodyOf(ACTION_FILL[first]), vars)
          const b = resolveVar(bodyOf(ACTION_FILL[second]), vars)
          expect(
            ratio(seen(a, vision), seen(b, vision)),
            `${first} (${a}) against ${second} (${b})`,
          ).toBeGreaterThanOrEqual(NEAR)
        },
      )
    }
  }
})
