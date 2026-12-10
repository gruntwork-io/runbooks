import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"

const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8")

function tokensOf(selector: string): ReadonlyMap<string, string> {
  const start = css.indexOf(`\n${selector} {`)
  if (start === -1) throw new Error(`theme.css has no ${selector} rule.`)
  const body = css.slice(start, css.indexOf("\n}", start))
  return new Map(Array.from(body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g), ([, n, v]) => [n!, v!]))
}

const LIGHT = tokensOf(":root")
const DARK = new Map([...LIGHT, ...tokensOf(".dark")])

function luminance(colour: string): number {
  const match = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(colour.trim())
  if (match === null) throw new Error(`Not an opaque oklch colour: ${colour}`)
  const [l, c, h] = [Number(match[1]), Number(match[2]), (Number(match[3]) * Math.PI) / 180]
  const [a, b] = [c * Math.cos(h), c * Math.sin(h)]
  const lms = [
    (l + 0.3963377774 * a + 0.2158037573 * b) ** 3,
    (l - 0.1055613458 * a - 0.0638541728 * b) ** 3,
    (l - 0.0894841775 * a - 1.291485548 * b) ** 3,
  ] as const
  const clip = (v: number) => Math.min(1, Math.max(0, v))
  const red = clip(4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2])
  const green = clip(-1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2])
  const blue = clip(-0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2])
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(theme: ReadonlyMap<string, string>, text: string, surface: string): number {
  const [x, y] = [text, surface].map((token) => {
    const value = theme.get(token)
    if (value === undefined) throw new Error(`theme.css has no --${token}.`)
    return luminance(value)
  }) as [number, number]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/** Whole warning-muted is the darker in light and the lighter in dark, so it bounds the half-strength use. */
const TINTED = [
  "muted",
  "warning-muted",
  "destructive-muted",
  "success-muted",
  "info-muted",
] as const

const PANEL_SURFACES = [
  "muted",
  "surface-neutral-selected",
  ...["success", "destructive", "warning"].flatMap((tone) => [
    `surface-${tone}`,
    `surface-${tone}-selected`,
  ]),
] as const

const PANEL_TEXT = ["panel-muted-foreground", "panel-success", "panel-destructive", "panel-info"]

/** Each text token on the surface the window draws it on, and where. */
const PAIRS = [
  ["info-foreground", "info", "every sign-in block's sign-in and found-login buttons"],
  ["success-muted-foreground", "success-muted", "GitClone's Clone complete, a step marked done"],
  ["warning-foreground", "warning-muted", "the chosen sign-in tab, on a sign-in block"],
  ...TINTED.map((surface) => ["muted-foreground", surface, "muted words"] as const),
  ...[...TINTED, "background", "card"].flatMap((surface) => [
    ["info", surface, "info words"] as const,
    ["destructive", surface, "error words"] as const,
  ]),
  ...PANEL_SURFACES.flatMap((surface) =>
    PANEL_TEXT.map((text) => [text, surface, "a task's panel words"] as const),
  ),
] as const

describe("the theme's text colours", () => {
  it("measures as WCAG does: white on black is 21:1, a colour on itself 1:1", () => {
    const theme = new Map([
      ["white", "oklch(1 0 0)"],
      ["black", "oklch(0 0 0)"],
    ])
    expect(contrast(theme, "white", "black")).toBeCloseTo(21, 2)
    expect(contrast(theme, "white", "white")).toBe(1)
  })

  for (const [text, surface, where] of PAIRS)
    it(`draws ${where} at 4.5:1 or more, light and dark: --${text} on --${surface}`, () => {
      expect(contrast(LIGHT, text, surface)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(DARK, text, surface)).toBeGreaterThanOrEqual(4.5)
      expect(css).toContain(`--color-${text}: var(--${text});`)
    })
})
