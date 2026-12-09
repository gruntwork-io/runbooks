import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"

// The contrast of the text and surface pairs the window draws in its own
// colours, computed from theme.css's tokens, light (`:root`) and dark
// (`.dark`). WCAG AA asks 4.5:1 of text.

const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8")

/** The custom properties a rule of theme.css sets, by name without its `--`. */
function tokensOf(selector: string): ReadonlyMap<string, string> {
  const start = css.indexOf(`\n${selector} {`)
  if (start === -1) throw new Error(`theme.css has no ${selector} rule.`)
  const body = css.slice(start, css.indexOf("\n}", start))
  return new Map(Array.from(body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g), ([, n, v]) => [n!, v!]))
}

const LIGHT = tokensOf(":root")
const DARK = new Map([...LIGHT, ...tokensOf(".dark")])

/** The relative luminance of an `oklch(L C H)` colour, by way of linear sRGB. */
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

/** WCAG's contrast ratio of two tokens in `theme`. */
function contrast(theme: ReadonlyMap<string, string>, text: string, surface: string): number {
  const [x, y] = [text, surface].map((token) => {
    const value = theme.get(token)
    if (value === undefined) throw new Error(`theme.css has no --${token}.`)
    return luminance(value)
  }) as [number, number]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/**
 * The tinted surfaces the window draws words on: a block's muted, and each
 * status's. A sign-in block waits on warning-muted at half strength over
 * the page, or whole while it runs: whole is the darker in light and the
 * lighter in dark, so it bounds the half.
 */
const TINTED = [
  "muted",
  "warning-muted",
  "destructive-muted",
  "success-muted",
  "info-muted",
] as const

/**
 * The surfaces of a task's panels: tinted by how its run ended
 * (`data-panel-tone`), with a darker step for what is selected, and
 * muted where no tone is set.
 */
const PANEL_SURFACES = [
  "muted",
  "surface-neutral-selected",
  ...["success", "destructive", "warning"].flatMap((tone) => [
    `surface-${tone}`,
    `surface-${tone}-selected`,
  ]),
] as const

/** The words on a task's panel: its gray, and its state colours. */
const PANEL_TEXT = ["panel-muted-foreground", "panel-success", "panel-destructive", "panel-info"]

/** Each text token on the surface the window draws it on, and where. */
const PAIRS = [
  ["info-foreground", "info", "every sign-in block's sign-in and found-login buttons"],
  ["success-muted-foreground", "success-muted", "GitClone's Clone complete, a step marked done"],
  ["warning-foreground", "warning-muted", "the chosen sign-in tab, on a sign-in block"],
  // A help answer, a sign-in's lead and an unselected tab, a field's description, "(optional)".
  ...TINTED.map((surface) => ["muted-foreground", surface, "muted words"] as const),
  // Check again, an info note's words; a field's error, a failed block's words.
  ...[...TINTED, "background", "card"].flatMap((surface) => [
    ["info", surface, "info words"] as const,
    ["destructive", surface, "error words"] as const,
  ]),
  // A task's panels (View Plan, outputs, source), tinted by how its run ended, and their selected rows.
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
      // Tailwind's `text-<token>` class exists for it.
      expect(css).toContain(`--color-${text}: var(--${text});`)
    })
})
