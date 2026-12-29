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

type Rgb = readonly [number, number, number]

const encoded = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)
const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)

function hsl(h: number, s: number, l: number): Rgb {
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    return linear(l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))
  }
  return [channel(0), channel(8), channel(4)]
}

function rgb(colour: string): Rgb {
  const warm = /^hsl\(\s*([\d.]+)deg,\s*([\d.]+)%,\s*([\d.]+)%\s*\)$/.exec(colour.trim())
  if (warm !== null) return hsl(Number(warm[1]), Number(warm[2]) / 100, Number(warm[3]) / 100)
  const match = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(colour.trim())
  if (match === null) throw new Error(`Not an opaque colour: ${colour}`)
  const l = Number(match[1]) / (match[2] === "%" ? 100 : 1)
  const [c, h] = [Number(match[3]), (Number(match[4]) * Math.PI) / 180]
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
  return [red, green, blue]
}

const luminance = ([red, green, blue]: Rgb): number => 0.2126 * red + 0.7152 * green + 0.0722 * blue

function ratio(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

const mixed = (over: Rgb, alpha: number, under: Rgb): Rgb =>
  over.map((v, i) => linear(encoded(v) * alpha + encoded(under[i]!) * (1 - alpha))) as [
    number,
    number,
    number,
  ]

function colourOf(theme: ReadonlyMap<string, string>, token: string): Rgb {
  const value = theme.get(token)
  if (value === undefined) throw new Error(`theme.css has no --${token}.`)
  return rgb(value)
}

const contrast = (theme: ReadonlyMap<string, string>, text: string, surface: string): number =>
  ratio(colourOf(theme, text), colourOf(theme, surface))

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

it("draws its muted, info, warning and destructive tints as four colours, light and dark", () => {
  const tints = ["muted", "info-muted", "warning-muted", "destructive-muted"]
  for (const theme of [LIGHT, DARK])
    expect(new Set(tints.map((tint) => colourOf(theme, tint).join())).size).toBe(4)
})

const THEMES = [
  ["light", LIGHT],
  ["dark", DARK],
] as const

const SURFACES = [
  "background",
  "bg-default",
  "card",
  "popover",
  "secondary",
  "accent",
  ...TINTED,
  ...PANEL_SURFACES.slice(1),
]

const LOGS = Array.from(
  css.matchAll(/(?:--panel-log:|var\(--panel-log,)\s*(oklch\([^)]*\))/g),
  ([, colour]) => colour!,
)

const WHITE = rgb("oklch(1 0 0)")

describe("the focus ring", () => {
  for (const [name, theme] of THEMES) {
    it.each(SURFACES)(`is 3:1 or more in the ${name} theme on --%s`, (surface) => {
      expect(contrast(theme, "ring", surface)).toBeGreaterThanOrEqual(3)
    })

    it.each(LOGS)(`is 3:1 or more in the ${name} theme on a log's %s`, (log) => {
      expect(ratio(colourOf(theme, "ring"), rgb(log))).toBeGreaterThanOrEqual(3)
    })

    it.each(["warning-muted", "destructive-muted"])(
      `is 3:1 or more in the ${name} theme around an issue's faded line numbers, on --%s`,
      (surface) => {
        const under = colourOf(theme, surface)
        const faded = mixed(colourOf(theme, "ring"), 0.75, under)
        expect(ratio(faded, under)).toBeGreaterThanOrEqual(3)
      },
    )
  }

  it("has its own colour in each theme, which a utility can name", () => {
    expect(LOGS).toHaveLength(4)
    expect(LIGHT.get("ring")).toBe("oklch(0.544 0.18 255)")
    expect(DARK.get("ring")).toBe("oklch(0.72 0.14 250)")
  })
})

describe("green words", () => {
  for (const [name, theme] of THEMES) {
    it.each(SURFACES)(`are 4.5:1 or more in the ${name} theme on --%s`, (surface) => {
      expect(contrast(theme, "success-muted-foreground", surface)).toBeGreaterThanOrEqual(4.5)
    })

    it.each(["popover", "accent", "muted"])(
      `are 4.5:1 or more in the ${name} theme on a Finished tag over --%s`,
      (surface) => {
        const tag = mixed(colourOf(theme, "success"), 0.1, colourOf(theme, surface))
        expect(ratio(colourOf(theme, "success-muted-foreground"), tag)).toBeGreaterThanOrEqual(4.5)
      },
    )
  }
})

describe("white on a red button", () => {
  for (const [name, theme] of THEMES) {
    it(`is 4.5:1 or more in the ${name} theme`, () => {
      expect(ratio(WHITE, colourOf(theme, "destructive-fill"))).toBeGreaterThanOrEqual(4.5)
      expect(css).toContain("--color-destructive-fill: var(--destructive-fill);")
    })

    it.each(SURFACES)(
      `is 4.5:1 or more under the pointer in the ${name} theme, over --%s`,
      (surface) => {
        const hovered = mixed(colourOf(theme, "destructive-fill"), 0.9, colourOf(theme, surface))
        expect(ratio(WHITE, hovered)).toBeGreaterThanOrEqual(4.5)
      },
    )
  }
})
