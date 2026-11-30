/**
 * Iframe: a web page shown in the runbook, which its view draws
 * (`View.tsx`): an external site, or an HTML page from the runbook's
 * `assets/` folder with the files it references. One tag, two blocks
 * (`defineChooser`), by `outputs` as written:
 *
 * - Without outputs (`iframePage`), a display block: it gives the runbook
 *   nothing, is never a progress step, and the session saves nothing of it.
 * - With a non-empty list of them (`iframeForm`), a form whose page sets
 *   them: a required field for each, which only its view sets
 *   (`Field.setBy`), from the page's `runbooks:set-outputs` messages
 *   (`messages.ts`). Each output is its own field's value. It is a progress
 *   step, done once the page set every one and the view submitted them.
 *
 * Either way, a local page gets the values of the forms its `inputsId`
 * names (`viewValues`), a sensitive one as `<redacted>`; a site's gets none.
 *
 * - `src` is an `https://` URL, an `http://` URL on `localhost` or
 *   `127.0.0.1`, or a path in the runbook's assets folder that starts with
 *   `./assets/`, as today's app takes. It is literal: a `{{ }}` in it is a
 *   configuration error, so a value cannot choose the site the frame loads.
 * - `height` is a number of pixels, as a number or a string of digits, or a
 *   CSS length: a number and a unit, such as `"70vh"`.
 * - `title` names the frame in its title bar, and is filled as a display
 *   block's text is (the block contract's Filling).
 * - `outputs` names the values a page from `./assets/` gives the runbook,
 *   each by Command's output names' rule, and each once. A site's page
 *   sets none: an Iframe of a site with outputs is a configuration error.
 *   `outputs={[]}` is taken as no outputs, as today's app takes it.
 */
import { Effect, Schema, SchemaGetter } from "effect"
import { defineChooser, defineDisplay, defineForm } from "@runbooks/blocks-core/contract"
import type { FormSpec } from "@runbooks/blocks-core/form"
import { assetPath } from "@runbooks/core/document/assetUrl"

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
  // The rule the window makes an asset's URL by, so a page the block takes is
  // one its view gets a URL for (`ViewProps.assetUrl`).
  if (src.startsWith(IN_ASSETS))
    return assetPath(src) === undefined
      ? "a path in assets/ names a file below it as written: no empty, `.` or `..` part, no backslash, no `%` that starts no character, and no tab, newline or trailing space, such as ./assets/site/index.html"
      : undefined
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

/** The outputs a list may name: none. The chooser takes any other list to the form. */
const NoOutputs = Schema.Unknown.check(
  Schema.makeFilter((written) =>
    Array.isArray(written) && written.length === 0
      ? undefined
      : 'a list of the names of the outputs the page sets, such as outputs={["region"]}',
  ),
)

/** A name an output may have. */
const OutputName = Schema.String.check(
  Schema.isPattern(OUTPUT_NAME, {
    message:
      "an output's name is letters, digits and underscores, starting with a letter or an underscore",
  }),
)

/** The first name `names` holds twice, if any. */
const twice = (names: ReadonlyArray<string>): string | undefined =>
  names.find((name, index) => names.indexOf(name) !== index)

/** The outputs a page sets: at least one, each named once. */
const Outputs = Schema.NonEmptyArray(OutputName).check(
  Schema.makeFilter((names) => {
    const repeated = twice(names)
    return repeated === undefined
      ? undefined
      : `each output named once: "${repeated}" is written more than once`
  }),
)

/** A `src` of a page that may set outputs: one in the runbook's assets folder. */
const LocalSrc = IframeSrc.check(
  Schema.makeFilter((source: FrameSource) =>
    source.kind === "assets"
      ? undefined
      : "a page that sets outputs is one in the runbook's assets folder, whose path starts with ./assets/: a site's page can't give the runbook values",
  ),
)

/** The tag's props table takes its props' descriptions from here, and only `outputs`'s from `iframeForm`. */
const IframePageProps = Schema.Struct({
  src: IframeSrc.annotate({
    description:
      "The page to load, as written: an `https://` URL, an `http://` URL on `localhost` or `127.0.0.1`, such as a local dev server, or a path that starts with `./assets/`, for a file in the runbook's `assets/` folder. A `{{ }}` in it is a configuration error: a value can't choose the page.",
  }),
  /** Names the frame in its title bar, and for a screen reader. */
  title: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The label in the frame's title bar, which also names the frame to a screen reader. The title bar shows the page's host, or its `./assets/` path, next to it. It can read inputs and outputs, as `{{ .inputs.name }}`.",
    }),
  ),
  height: Schema.optionalKey(
    Height.annotate({
      description:
        'The frame\'s height, greater than 0: a number of pixels, as `height={600}` or `height="600"`, or a number and a CSS unit, such as `height="70vh"`: `px`, `em`, `rem`, `ex`, `ch`, `lh`, `vh`, `vw`, `vmin`, `vmax`, `svh`, `lvh`, `dvh`, `cm`, `mm`, `in`, `pt`, `pc` or `%`.',
      default: DEFAULT_HEIGHT,
    }),
  ),
  /** `[]` only, as no outputs: an Iframe with outputs is `iframeForm`. */
  outputs: Schema.optionalKey(NoOutputs),
})
export type IframePageProps = typeof IframePageProps.Type

const IframeFormProps = Schema.Struct({
  src: LocalSrc,
  title: Schema.optionalKey(Schema.String),
  height: Schema.optionalKey(Height),
  /** The outputs the page sets, by name: each is the value of the field of its name. */
  outputs: Outputs.annotate({
    description:
      "The names of the values a page from `assets/` sets, such as `outputs={[\"region\"]}`, which later blocks read as `{{ .outputs.<id>.<name> }}`. A name is letters, digits and `_`, doesn't start with a digit, and is written once. A site's page sets none, so with outputs `src` is a `./assets/` path. `outputs={[]}` is the same as none.",
  }),
})
export type IframeFormProps = typeof IframeFormProps.Type

/** Either variant's props, as the view gets them. */
export type IframeProps = IframePageProps | IframeFormProps

/** The outputs a page may set: none for a page that sets none. */
export const outputsOf = (props: IframeProps): ReadonlyArray<string> =>
  Array.isArray(props.outputs) ? props.outputs.filter((name) => typeof name === "string") : []

/** Without outputs: the page, which gives the runbook nothing. */
export const iframePage = defineDisplay({
  name: "Iframe",
  since: "0.24.0",
  class: "display",
  props: IframePageProps,
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  viewValues: (p) => p.src.kind === "assets",
})

/** A field per output, which only the view sets, from what the page sends. */
const formOf = (p: IframeFormProps): FormSpec => ({
  fields: p.outputs.map((name) => ({
    name,
    type: "string",
    description: "",
    required: true,
    validations: [],
    sensitive: false,
    locked: false,
    hidden: false,
    setBy: "view",
  })),
  sections: [],
})

/** With outputs: a form whose page sets its fields. */
export const iframeForm = defineForm({
  name: "Iframe",
  since: "0.24.0",
  class: "form",
  props: IframeFormProps,
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["values"],
  effects: [],
  outputs: (p) => Object.fromEntries(p.outputs.map((name) => [name, { field: name }])),
  fields: (p) => Effect.succeed(formOf(p)),
  plugins: [],
  shown: { props: ["src", "title", "height", "outputs"] },
  cosmetic: ["title"],
  viewValues: () => true,
})

/**
 * The tag: a form when `outputs` is written as a non-empty list, and the
 * page otherwise, by its shape alone. The page's schema takes `[]`, and
 * refuses any other `outputs` that is no list, as today's app does.
 */
export const iframe = defineChooser({
  name: "Iframe",
  since: "0.24.0",
  variants: [iframePage, iframeForm],
  choose: (written) =>
    Array.isArray(written["outputs"]) && written["outputs"].length > 0 ? iframeForm : iframePage,
})
