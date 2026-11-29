/**
 * Iframe: a web page shown in the runbook, which its view draws
 * (`View.tsx`): an external site, or an HTML page from the runbook's
 * `assets/` folder with the files it references. A display block: it gives
 * the runbook nothing, is never a progress step, and the session saves
 * nothing of it.
 *
 * - `src` is an `https://` URL, an `http://` URL on `localhost` or
 *   `127.0.0.1`, or a path in the runbook's assets folder that starts with
 *   `./assets/`, as today's app takes. It is literal: a `{{ }}` in it is a
 *   configuration error, so a value cannot choose the site the frame loads.
 * - `height` is a number of pixels, as a number or a string of digits, or a
 *   CSS length: a number and a unit, such as `"70vh"`.
 * - `title` names the frame in its title bar, and is filled as a display
 *   block's text is (the block contract's Filling).
 * - `outputs` names the values a page from `./assets/` gives the runbook.
 *   The plan makes an Iframe with them a form, and the block contract
 *   cannot choose a block's class by its props yet, so an Iframe with
 *   outputs is a configuration error that says so.
 */
import { Schema, SchemaGetter } from "effect"
import { defineDisplay } from "@runbooks/blocks-core/contract"

/** The plain-http hosts a frame may load: their traffic never leaves the machine. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"])

/** How a path in the runbook's assets folder starts. */
const IN_ASSETS = "./assets/"

/** A name a page's output may have: Command's output names' rule. */
const OUTPUT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Where a frame loads from, as the view reads it: `src` as written, and
 * what the title bar shows for it, the host of a site or the path of a page
 * in the assets folder.
 */
const FrameSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("web"),
    src: Schema.String,
    /** `src` as a URL, which the frame loads. */
    url: Schema.String,
    location: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("assets"), src: Schema.String, location: Schema.String }),
])
export type FrameSource = typeof FrameSource.Type

/** Why `src` names no page a frame may load, or nothing when it names one. */
function srcProblem(src: string): string | undefined {
  if (src.includes("{{"))
    return "it is a URL or a path as written, and can't read a value: write the page's address in full"
  if (src.startsWith(IN_ASSETS)) {
    // The window's rule for an asset's URL (assetUrl in
    // packages/app-renderer/src/markdown.tsx), so a page the block takes is
    // one the window serves: percent-decoded, the path has no empty part
    // and no backslash, and the URL parser reads it as written. The parser
    // drops a tab, a newline and trailing spaces, and resolves a `.` or `..`
    // part, `%2e` too, so a path with one does not read as written.
    const rest = src.slice(IN_ASSETS.length)
    let path: string
    let parsed: string
    try {
      path = decodeURIComponent(rest.split(/[?#]/, 1)[0] ?? "")
      parsed = decodeURIComponent(URL.parse(`runbook-asset://session/${rest}`)?.pathname ?? "")
    } catch {
      return "it has a `%` that starts no character"
    }
    return path.includes("\\") || parsed !== `/${path}` || path.split("/").includes("")
      ? "a path in assets/ names a file below it as written, with no empty, `.` or `..` part, no backslash and no tab, newline or trailing space, such as ./assets/site/index.html"
      : undefined
  }
  const url = URL.parse(src)
  return url !== null &&
    (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)))
    ? undefined
    : "use an https:// URL, an http:// URL on localhost or 127.0.0.1, or a path that starts with ./assets/ for a page in the runbook's assets folder"
}

/** Where a `src` that `srcProblem` takes loads from. */
function frameSourceOf(src: string): FrameSource {
  if (src.startsWith(IN_ASSETS)) return { kind: "assets", src, location: src }
  // `srcProblem` takes only a URL that URL.parse reads, so `?? src` is never used.
  const url = URL.parse(src)
  return { kind: "web", src, url: url?.href ?? src, location: url?.host ?? src }
}

/** A `src`, checked, decoded to where the frame loads from, and encoded back as written. */
const IframeSrc = Schema.String.check(Schema.makeFilter(srcProblem)).pipe(
  Schema.decodeTo(FrameSource, {
    decode: SchemaGetter.transform(frameSourceOf),
    encode: SchemaGetter.transform((source) => source.src),
  }),
)

/** A CSS length the frame's height may be: a positive number and a unit. */
const CSS_LENGTH =
  /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|ex|ch|lh|vh|vw|vmin|vmax|svh|lvh|dvh|cm|mm|in|pt|pc|%)$/

/** Whether the number a height starts with is greater than 0. */
const positive = (text: string): boolean => Number.parseFloat(text) > 0

const HEIGHT_EXPECTED =
  'a number of pixels, such as {600} or "600", or a CSS length, a number and a unit such as "70vh"'

const Height = Schema.Union([
  Schema.Number.check(
    Schema.makeFilter((n: number) =>
      Number.isFinite(n) && n > 0 ? undefined : `${HEIGHT_EXPECTED}, greater than 0`,
    ),
  ),
  Schema.String.check(
    Schema.makeFilter((text: string) =>
      (/^\d+(?:\.\d+)?$/.test(text) || CSS_LENGTH.test(text)) && positive(text)
        ? undefined
        : HEIGHT_EXPECTED,
    ),
  ),
])

/** The frame's height without one: today's. */
const DEFAULT_HEIGHT = 500

/**
 * `height` as the frame's CSS height: a number, or a string of digits, is
 * pixels, so `height="600"` is 600 pixels, as on an HTML iframe.
 */
export function cssHeight(height: typeof Height.Type | undefined): string {
  if (height === undefined) return `${DEFAULT_HEIGHT}px`
  return typeof height === "number" || /^\d+(?:\.\d+)?$/.test(height) ? `${height}px` : height
}

const IframeProps = Schema.Struct({
  src: IframeSrc,
  /** Names the frame in its title bar, and for a screen reader. */
  title: Schema.optionalKey(Schema.String),
  height: Schema.optionalKey(Height),
  /** The outputs a page from `./assets/` may set, by name. */
  outputs: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(
        Schema.isPattern(OUTPUT_NAME, {
          message:
            "an output's name is letters, digits and underscores, starting with a letter or an underscore",
        }),
      ),
    ),
  ),
}).check(
  Schema.makeFilter((p) =>
    // Special case: stands in for an Iframe that is a form when it has
    // outputs (the plan's class table). The block contract has no class
    // chosen by props; the phase 4 request that adds one removes this.
    p.outputs !== undefined && p.outputs.length > 0
      ? {
          path: ["outputs"],
          issue:
            "a page's outputs make <Iframe> a form, and this version of Runbooks shows an Iframe only as a page that gives the runbook nothing: remove `outputs`",
        }
      : undefined,
  ),
)
export type IframeProps = typeof IframeProps.Type

export const iframe = defineDisplay({
  name: "Iframe",
  since: "0.24.0",
  class: "display",
  props: IframeProps,
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
})
