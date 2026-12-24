import { Effect, Option, Schema, SchemaIssue } from "effect"
import { BlockId, type DetectSource, type OutputNames } from "@runbooks/blocks-core/contract"
import { EnvPrefix } from "@runbooks/blocks-core/given"

type Written =
  | false
  | ReadonlyArray<
      string | { readonly env: { readonly prefix?: EnvPrefix } } | { readonly block: BlockId }
    >

const blocksOf = (sources: Written): ReadonlyArray<BlockId> =>
  sources === false
    ? []
    : sources.flatMap((source) =>
        typeof source === "object" && "block" in source ? [source.block] : [],
      )

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

/** The problem inside the object form an item names, which leaves out what the other form lacks. */
const insideForm = (issue: SchemaIssue.Issue): SchemaIssue.Issue | undefined =>
  issue._tag === "AnyOf"
    ? issue.issues.find((form) =>
        formatIssue(form).issues.every(
          ({ message, path = [] }) => path.length > 0 && message !== "Missing key",
        ),
      )
    : undefined

/** A sign-in block's `detectCredentials`: the environment, a login the provider finds by one of `named`, or a block's outputs. */
export const detectSources = <const N extends ReadonlyArray<string>>(named: N) => {
  const words = ["env", ...named].map((word) => `"${word}"`).join(", ")
  const forms = `Expected ${words}, { env: { prefix: "PROD_" } } or { block: "some-id" }`
  return Schema.Union([
    Schema.Literal(false),
    Schema.Array(
      Schema.Union([
        Schema.Literals(["env", ...named]),
        Schema.Struct({ env: Schema.Struct({ prefix: Schema.optionalKey(EnvPrefix) }) }),
        Schema.Struct({ block: BlockId }),
      ]).pipe(
        Schema.catchDecoding((issue) =>
          Effect.fail(insideForm(issue) ?? new SchemaIssue.InvalidValue({ message: forms })),
        ),
      ),
    ),
  ])
}

export const sourceIssues = (p: { readonly detectCredentials?: Written }) =>
  blocksOf(p.detectCredentials ?? []).length > 1
    ? [
        {
          path: ["detectCredentials"],
          issue: "it names more than one block: a sign-in block reads one block's outputs at most",
        },
      ]
    : []

export const sourceBlocks = <P>(needsOneOf: (props: P) => ReadonlyArray<OutputNames>) =>
  ({ capability: "run", ids: blocksOf, needsOneOf }) as const

export const detectFrom = (sources: Written): ReadonlyArray<DetectSource> =>
  sources === false
    ? []
    : sources.map((source) => {
        if (source === "env") return { kind: "env", prefix: Option.none() }
        if (typeof source === "string") return { kind: "named", name: source }
        if ("block" in source) return { kind: "outputs", from: source.block }
        return { kind: "env", prefix: Option.fromUndefinedOr(source.env.prefix) }
      })
