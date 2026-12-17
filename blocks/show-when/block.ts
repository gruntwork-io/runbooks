import { Array as Arr, Schema, SchemaGetter } from "effect"
import { BlockId, defineDisplay, type ShowCondition } from "@runbooks/blocks-core/contract"

const OUTPUT = /^[A-Za-z0-9_-]+\.\w+$/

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

const DEFAULT_WHEN_UNKNOWN = "show"

const TESTS = ["equals", "notEquals", "in"] as const

const Value = Schema.String.annotate({
  message: 'it is text, compared with the output exactly, such as "gitlab"',
})

const ShowWhenProps = Schema.Struct({
  output: OutputName.annotate({
    description:
      "The block and the output to read, as `<id>.<KEY>`, such as `git_auth.GIT_PROVIDER`, which reads what `{{ .outputs.git_auth.GIT_PROVIDER }}` does. A hyphen in the id may be written as `-` or `_`. An output its block doesn't declare, or declares sensitive, is a configuration error.",
  }),
  equals: Schema.optionalKey(
    Value.annotate({
      description: "Show the content while the output is this value, compared as text, exactly.",
    }),
  ),
  notEquals: Schema.optionalKey(
    Value.annotate({
      description: "Show the content while the output is anything but this value.",
    }),
  ),
  in: Schema.optionalKey(
    Schema.Array(Value).pipe(
      Schema.refine(Arr.isReadonlyArrayNonEmpty, {
        message: 'it lists one value or more, such as in={["github", "gitlab"]}',
        description:
          'Show the content while the output is one of these values, one or more, such as `in={["github", "gitlab"]}`.',
      }),
    ),
  ),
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

function comparisonOf(p: ShowWhenProps): Comparison {
  if (p.in !== undefined) return { values: p.in, negate: false }
  if (p.notEquals !== undefined) return { values: [p.notEquals], negate: true }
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
