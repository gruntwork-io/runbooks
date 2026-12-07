import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"

// The contrast of each colour syntax.css gives a token, on the surfaces a
// card's text is drawn on: the panel's background, and a changed line's
// mark (app.css's .files-line-mark), in theme.css's light (`:root`) and
// dark (`.dark`). WCAG AA asks 4.5:1 of text.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
const syntax = read("./syntax.css")
const theme = read("../../../ui/src/theme.css")

/** The custom properties a rule of theme.css sets, by name without its `--`. */
function tokensOf(selector: string): ReadonlyMap<string, string> {
  const start = theme.indexOf(`\n${selector} {`)
  if (start === -1) throw new Error(`theme.css has no ${selector} rule.`)
  const body = theme.slice(start, theme.indexOf("\n}", start))
  return new Map(Array.from(body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g), ([, n, v]) => [n!, v!]))
}

/** The colour each rule of syntax.css's block for `selector` gives, by its selector. */
function coloursOf(selector: string): ReadonlyArray<readonly [string, string]> {
  const start = syntax.indexOf(`${selector} {`)
  if (start === -1) throw new Error(`syntax.css has no ${selector} rule.`)
  const body = syntax.slice(start, syntax.indexOf("\n  }\n", start))
  return Array.from(body.matchAll(/&([^{]+)\{\s*color:\s*([^;]+);/g), ([, s, c]) => [
    s!.trim(),
    c!.trim(),
  ])
}

/**
 * The classes a rule of syntax.css names alone: `.name`, or `:is(.a, .b)`.
 * A rule on one class with another (`.keyword:is(.module)`) names none.
 */
const classesAlone = (selector: string): ReadonlyArray<string> => {
  const alone = /^(?::is\((.+)\)|(\.[a-z-]+))$/.exec(selector)
  const names = (alone?.[1] ?? alone?.[2])?.split(",").map((name) => name.trim()) ?? []
  return names.every((name) => /^\.[a-z-]+$/.test(name)) ? names.map((name) => name.slice(1)) : []
}

const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const clip = (v: number) => Math.min(1, Math.max(0, v))

/** A colour's sRGB channels, 0 to 1, gamma encoded: `#rrggbb`, `#rgb`, `hsl()` or `oklch()`. */
function rgbOf(colour: string): readonly [number, number, number] {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(colour)
  if (hex !== null) {
    const digits = hex[1]!.length === 3 ? hex[1]!.replace(/./g, "$&$&") : hex[1]!
    return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16) / 255) as [
      number,
      number,
      number,
    ]
  }
  const hsl = /^hsl\(\s*([\d.]+)deg,\s*([\d.]+)%,\s*([\d.]+)%\s*\)$/.exec(colour)
  if (hsl !== null) {
    const [h, s, l] = [Number(hsl[1]), Number(hsl[2]) / 100, Number(hsl[3]) / 100]
    const k = (n: number) => (n + h / 30) % 12
    const a = s * Math.min(l, 1 - l)
    return [0, 8, 4].map((n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))) as [
      number,
      number,
      number,
    ]
  }
  const oklch = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(colour)
  if (oklch === null) throw new Error(`Not an opaque hex, hsl or oklch colour: ${colour}`)
  const [l, c, h] = [Number(oklch[1]), Number(oklch[2]), (Number(oklch[3]) * Math.PI) / 180]
  const [a, b] = [c * Math.cos(h), c * Math.sin(h)]
  const lms = [
    (l + 0.3963377774 * a + 0.2158037573 * b) ** 3,
    (l - 0.1055613458 * a - 0.0638541728 * b) ** 3,
    (l - 0.0894841775 * a - 1.291485548 * b) ** 3,
  ] as const
  const encode = (v: number) => {
    const x = clip(v)
    return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055
  }
  return [
    encode(4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2]),
    encode(-1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2]),
    encode(-0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2]),
  ]
}

/** The relative luminance of a colour. */
function luminance(colour: string): number {
  const [r, g, b] = rgbOf(colour).map(linear) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG's contrast ratio of two colours. */
function contrast(text: string, surface: string): number {
  const [x, y] = [luminance(text), luminance(surface)]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

const LIGHT = tokensOf(":root")
const DARK = new Map([...LIGHT, ...tokensOf(".dark")])
/** The surfaces a card's text is drawn on: the panel's, and a changed line's mark. */
const SURFACES = ["bg-default", "success-muted"]
const THEMES = [
  ["light", "html:not(.dark) .files-text .token", LIGHT],
  ["dark", "html.dark .files-text .token", DARK],
] as const

describe("a card's syntax colours", () => {
  it("measures contrast as WCAG does", () => {
    expect(contrast("#ffffff", "#000000")).toBeCloseTo(21, 2)
    expect(contrast("oklch(1 0 0)", "hsl(0deg, 0%, 0%)")).toBeCloseTo(21, 2)
    expect(contrast("#777", "#ffffff")).toBeCloseTo(4.48, 2)
  })

  for (const [name, selector, tokens] of THEMES) {
    it(`gives punctuation a colour of its own, ${name}`, () => {
      const punctuation = coloursOf(selector).filter(([rule]) =>
        classesAlone(rule).includes("punctuation"),
      )
      expect(punctuation).toHaveLength(1)
    })

    it(`draws each token at 4.5:1 or more on the card, ${name}`, () => {
      const colours = coloursOf(selector)
      expect(colours.length).toBeGreaterThan(5)
      const low = colours.flatMap(([rule, colour]) =>
        SURFACES.flatMap((surface) => {
          const ratio = contrast(colour, tokens.get(surface) ?? "")
          return ratio < 4.5 ? [`${rule} ${colour} on ${surface}: ${ratio.toFixed(2)}`] : []
        }),
      )
      expect(low).toEqual([])
    })
  }

  it("draws its lowest at 4.584:1, the dark regex on a changed line's mark, as syntax.css says", () => {
    const ratios = THEMES.flatMap(([name, selector, tokens]) =>
      coloursOf(selector).flatMap(([rule, colour]) =>
        SURFACES.map((surface) => ({
          at: `${name} ${rule} on ${surface}`,
          ratio: contrast(colour, tokens.get(surface) ?? ""),
        })),
      ),
    )
    const lowest = ratios.reduce((low, next) => (next.ratio < low.ratio ? next : low))
    expect([lowest.at, lowest.ratio.toFixed(3)]).toEqual(["dark .regex on success-muted", "4.584"])
  })

  it("sets a bold token bold and an italic one italic, as Markdown's are", () => {
    const rule = (selector: string) =>
      new RegExp(`${selector.replaceAll(".", "\\.")}\\s*\\{\\s*([^}]+?)\\s*\\}`).exec(syntax)?.[1]
    expect(rule(".files-text .token.bold")).toBe("font-weight: bold;")
    expect(rule(".files-text .token.italic")).toBe("font-style: italic;")
  })
})
