import { Effect, Schema, SchemaGetter } from "effect"
import {
  defineChooser,
  defineDisplay,
  defineForm,
  type PassedViewData,
} from "@runbooks/blocks-core/contract"
import { FieldValue, type FormSpec } from "@runbooks/blocks-core/form"
import { assetPath } from "@runbooks/core/document/assetUrl"
import { IDENTIFIER } from "@runbooks/core/document/envName"
import { holdsBraces } from "@runbooks/core/domain/boilerplate/templateString"

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"])

const IN_ASSETS = "./assets/"

const FrameSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("web"),
    src: Schema.String,
    url: Schema.String,
    location: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("assets"), src: Schema.String, location: Schema.String }),
])
export type FrameSource = typeof FrameSource.Type

function srcProblem(src: string): string | undefined {
  if (holdsBraces(src))
    return "it is a URL or a path as written, and can't read a value: write the page's address in full"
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

function frameSourceOf(src: string): FrameSource {
  if (src.startsWith(IN_ASSETS)) return { kind: "assets", src, location: src }
  const url = URL.parse(src)
  return { kind: "web", src, url: url?.href ?? src, location: url?.host ?? src }
}

const IframeSrc = Schema.String.check(Schema.makeFilter(srcProblem)).pipe(
  Schema.decodeTo(FrameSource, {
    decode: SchemaGetter.transform(frameSourceOf),
    encode: SchemaGetter.transform((source) => source.src),
  }),
)

const CSS_LENGTH =
  /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|ex|ch|lh|vh|vw|vmin|vmax|svh|lvh|dvh|cm|mm|in|pt|pc|%)$/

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

const DEFAULT_HEIGHT = 500

export function cssHeight(height: typeof Height.Type | undefined): string {
  if (height === undefined) return `${DEFAULT_HEIGHT}px`
  return typeof height === "number" || /^\d+(?:\.\d+)?$/.test(height) ? `${height}px` : height
}

const NoOutputs = Schema.Unknown.check(
  Schema.makeFilter((written) =>
    Array.isArray(written) && written.length === 0
      ? undefined
      : 'a list of the names of the outputs the page sets, such as outputs={["region"]}',
  ),
)

const OutputName = Schema.String.check(
  Schema.isPattern(IDENTIFIER, {
    message:
      "an output's name is letters, digits and underscores, starting with a letter or an underscore",
  }),
)

const twice = (names: ReadonlyArray<string>): string | undefined =>
  names.find((name, index) => names.indexOf(name) !== index)

const Outputs = Schema.NonEmptyArray(OutputName).check(
  Schema.makeFilter((names) => {
    const repeated = twice(names)
    return repeated === undefined
      ? undefined
      : `each output named once: "${repeated}" is written more than once`
  }),
)

const LocalSrc = IframeSrc.check(
  Schema.makeFilter((source: FrameSource) =>
    source.kind === "assets"
      ? undefined
      : "a page that sets outputs is one in the runbook's assets folder, whose path starts with ./assets/: a site's page can't give the runbook values",
  ),
)

const IframePageProps = Schema.Struct({
  src: IframeSrc.annotate({
    description:
      "The page to load, as written: an `https://` URL, an `http://` URL on `localhost` or `127.0.0.1`, such as a local dev server, or a path that starts with `./assets/`, for a file in the runbook's `assets/` folder. A `{{ }}` in it is a configuration error: a value can't choose the page.",
  }),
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
  outputs: Schema.optionalKey(NoOutputs),
})
export type IframePageProps = typeof IframePageProps.Type

const IframeFormProps = Schema.Struct({
  src: LocalSrc,
  title: Schema.optionalKey(Schema.String),
  height: Schema.optionalKey(Height),
  outputs: Outputs.annotate({
    description:
      "The names of the values a page from `assets/` sets, such as `outputs={[\"region\"]}`, which later blocks read as `{{ .outputs.<id>.<name> }}`. A name is letters, digits and `_`, doesn't start with a digit, and is written once. A site's page sets none, so with outputs `src` is a `./assets/` path. `outputs={[]}` is the same as none.",
  }),
})
export type IframeFormProps = typeof IframeFormProps.Type

export type IframeProps = IframePageProps | IframeFormProps

export const outputsOf = (props: IframeProps): ReadonlyArray<string> =>
  Array.isArray(props.outputs) ? props.outputs.filter((name) => typeof name === "string") : []

const PageValues = Schema.Record(Schema.String, FieldValue)
export type PageValues = typeof PageValues.Type

const passedToPage: PassedViewData<IframeProps, PageValues> = {
  schema: PageValues,
  passes: (p) => p.src.kind === "assets",
  pass: (_p, values) => values,
}

export const iframePage = defineDisplay({
  name: "Iframe",
  since: "0.24.0",
  class: "display",
  props: IframePageProps,
  children: { kind: "none" },
  references: {},
  outputsProp: (p) => (p.src.kind === "assets" ? "outputs" : undefined),
  viewData: passedToPage,
})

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

export const iframeForm = defineForm({
  name: "Iframe",
  since: "0.24.0",
  class: "form",
  props: IframeFormProps,
  children: { kind: "none" },
  references: {},
  outputsProp: () => "outputs",
  outputs: (p) => Object.fromEntries(p.outputs.map((name) => [name, { field: name }])),
  fields: (p) => Effect.succeed(formOf(p)),
  shown: { props: ["src", "title", "height", "outputs"] },
  viewData: passedToPage,
})

export const iframe = defineChooser({
  name: "Iframe",
  since: "0.24.0",
  variants: [iframePage, iframeForm],
  choose: (written) =>
    Array.isArray(written["outputs"]) && written["outputs"].length > 0 ? iframeForm : iframePage,
})
