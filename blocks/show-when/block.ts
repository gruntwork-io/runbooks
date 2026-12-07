/**
 * ShowWhen: content that shows only while another block's output has a
 * given value, and follows it as it changes. A display block: it gives the
 * runbook nothing, is never a progress step, and the session saves nothing
 * of it. The blocks written inside it are the runbook's as much as any.
 *
 * - `output` names a block and one of its outputs, `<id>.<KEY>`, as
 *   `{{ .outputs.<id>.<KEY> }}` reads it. The block takes exactly one of
 *   `equals`, `notEquals` and `in`, each compared with the output's value
 *   as text, exactly.
 * - Until the block publishes the output, `whenUnknown` decides: `show`,
 *   the default, or `hide`.
 * - Its condition (`showWhen`) is the engine's to evaluate and the
 *   window's to follow: the parser checks the block and key it names, and
 *   nothing waits for them. An output its block declares sensitive is
 *   refused; a value the engine holds as sensitive (a form's secret field)
 *   compares as `<redacted>`, so nothing secret decides what shows.
 * - It has no title of its own, and today's gives none, so none is
 *   required.
 */
import { Array as Arr, Schema, SchemaGetter } from "effect"
import { BlockId, defineDisplay, type ShowCondition } from "@runbooks/blocks-core/contract"

/** `<id>.<KEY>`: an id as any block's, then an output key as a template reads one. */
const OUTPUT = /^[A-Za-z0-9_-]+\.\w+$/

/** The block and output `output` names, the id normalized as every id is. */
const OutputName = Schema.String.check(
  Schema.isPattern(OUTPUT, {
    message:
      'it names a block and one of its outputs, joined by a dot, such as "git_auth.GIT_PROVIDER"',
  }),
).pipe(
  Schema.decodeTo(Schema.Struct({ block: BlockId, key: Schema.String }), {
    decode: SchemaGetter.transform((written: string) => {
      const dot = written.indexOf(".")
      return { block: written.slice(0, dot), key: written.slice(dot + 1) }
    }),
    encode: SchemaGetter.transform(({ block, key }) => `${block}.${key}`),
  }),
)

/** What the content does until the output exists, without `whenUnknown`. */
const DEFAULT_WHEN_UNKNOWN = "show"

/** The props that compare: an author writes exactly one. */
const TESTS = ["equals", "notEquals", "in"] as const

/** A value the output is compared with: text, exactly as written. */
const Value = Schema.String.annotate({
  message: 'it is text, compared with the output exactly, such as "gitlab"',
})

const ShowWhenProps = Schema.Struct({
  /** The block and output to read, as `<id>.<KEY>`. */
  output: OutputName.annotate({
    description:
      "The block and the output to read, as `<id>.<KEY>`, such as `git_auth.GIT_PROVIDER`, which reads what `{{ .outputs.git_auth.GIT_PROVIDER }}` does. A hyphen in the id may be written as `-` or `_`. An output its block doesn't declare, or declares sensitive, is a configuration error.",
  }),
  /** Show while the output is this. */
  equals: Schema.optionalKey(
    Value.annotate({
      description: "Show the content while the output is this value, compared as text, exactly.",
    }),
  ),
  /** Show while the output is anything but this. */
  notEquals: Schema.optionalKey(
    Value.annotate({
      description: "Show the content while the output is anything but this value.",
    }),
  ),
  /** Show while the output is one of these. */
  in: Schema.optionalKey(
    Schema.Array(Value).pipe(
      Schema.refine(Arr.isReadonlyArrayNonEmpty, {
        message: 'it lists one value or more, such as in={["github", "gitlab"]}',
        description:
          'Show the content while the output is one of these values, one or more, such as `in={["github", "gitlab"]}`.',
      }),
    ),
  ),
  /** What the content does until the output exists. Absent: `show`. */
  whenUnknown: Schema.optionalKey(
    Schema.Literals(["show", "hide"]).annotate({
      message: 'it is "show" or "hide": whether the content shows until the output exists',
      description:
        "What the content does until the output exists, as before its block has run or after its latest run failed: `show` it or `hide` it.",
      default: DEFAULT_WHEN_UNKNOWN,
    }),
  ),
}).check(
  Schema.makeFilter((p) => {
    const written = TESTS.filter((test) => p[test] !== undefined)
    if (written.length === 1) return undefined
    return written.length === 0
      ? {
          path: ["equals"],
          issue: "set one of `equals`, `notEquals` or `in`, the value the output is compared with",
        }
      : written.slice(1).map((test) => ({
          path: [test],
          issue: `set one of \`equals\`, \`notEquals\` or \`in\`, not \`${written[0]}\` and \`${test}\``,
        }))
  }),
)
export type ShowWhenProps = typeof ShowWhenProps.Type

type Comparison = Pick<Extract<ShowCondition, { _tag: "Output" }>, "values" | "negate">

/** What the one comparison its props hold compares with. */
function comparisonOf(p: ShowWhenProps): Comparison {
  if (p.in !== undefined) return { values: p.in, negate: false }
  if (p.notEquals !== undefined) return { values: [p.notEquals], negate: true }
  // The props' check lets only one of the three through, so here it is `equals`.
  return { values: [p.equals ?? ""], negate: false }
}

export const showWhen = defineDisplay({
  name: "ShowWhen",
  since: "0.32.0",
  class: "display",
  props: ShowWhenProps,
  children: { kind: "markdown" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  showWhen: (p) => ({
    _tag: "Output",
    block: p.output.block,
    key: p.output.key,
    ...comparisonOf(p),
    whenUnknown: p.whenUnknown ?? DEFAULT_WHEN_UNKNOWN,
  }),
})
