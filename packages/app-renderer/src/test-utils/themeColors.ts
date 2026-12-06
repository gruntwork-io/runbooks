/**
 * The theme's colors as the browser reads them, for the tests that measure
 * contrast: the kit's theme.css custom properties for each mode and panel
 * tone, their OKLCH values converted the way the browser does, and WCAG's
 * luminance and contrast ratio. Headless Chrome's rendering of the compiled
 * CSS agreed to within 0.001 of luminance when this was written (today's
 * web/src/components/mdx/_shared/components/ViewPlan/__tests__/themeColors.ts).
 *
 * A test reads theme.css and gives it to `themeOf`, which keeps this module
 * free of I/O, as the window's code is.
 */

/** A value with its var() references followed, fallbacks included. */
export function resolveVar(value: string, vars: Record<string, string>): string {
  const ref = value.match(/^var\((--[\w-]+)(?:,\s*(.+))?\)$/)
  if (!ref) return value
  const set = vars[ref[1]!]
  if (set !== undefined) return resolveVar(set, vars)
  if (ref[2] === undefined) throw new Error(`${ref[1]} isn't set`)
  return resolveVar(ref[2], vars)
}

type Rgb = readonly [number, number, number]

/** An oklch() color as linear sRGB, through OKLab, clipped to the gamut. */
export function linearRgb(color: string): Rgb {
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

export const luminanceOf = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b
export const luminance = (color: string) => luminanceOf(linearRgb(color))

export const ratio = (x: number, y: number) => (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
export const contrast = (a: string, b: string) => ratio(luminance(a), luminance(b))

/** The theme's modes and panel tones, and the variables each pair sets, from theme.css's text. */
export function themeOf(css: string) {
  /**
   * The custom properties a rule sets, as written, with the runs of
   * whitespace in a value that the formatter wraps closed up: the first rule
   * of the selector.
   */
  const rule = (selector: string): Record<string, string> => {
    const start = css.indexOf(`${selector} {`)
    if (start === -1) throw new Error(`no ${selector} in theme.css`)
    const body = css.slice(start, css.indexOf("}", start))
    const value = (text: string) =>
      text.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim()
    return Object.fromEntries(
      [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? "", value(m[2] ?? "")]),
    )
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
  return { MODES, TONES, varsOf }
}
