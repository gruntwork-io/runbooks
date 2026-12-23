import { Option, Schema } from "effect"
import { BlockId, type DetectSource } from "@runbooks/blocks-core/contract"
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

/** A sign-in block's `detectCredentials`: the environment, a login the provider finds by one of `named`, or a block's outputs. */
export const detectSources = <const N extends ReadonlyArray<string>>(named: N) =>
  Schema.Union([
    Schema.Literal(false),
    Schema.Array(
      Schema.Union([
        Schema.Literals(["env", ...named]),
        Schema.Struct({ env: Schema.Struct({ prefix: Schema.optionalKey(EnvPrefix) }) }),
        Schema.Struct({ block: BlockId }),
      ]),
    ),
  ])

export const sourceIssues = (p: { readonly detectCredentials?: Written }) =>
  blocksOf(p.detectCredentials ?? []).length > 1
    ? [
        {
          path: ["detectCredentials"],
          issue: "it names more than one block: a sign-in block reads one block's outputs at most",
        },
      ]
    : []

export const sourceBlocks = { capability: "run", ids: blocksOf } as const

export const detectFrom = (sources: Written): ReadonlyArray<DetectSource> =>
  sources === false
    ? []
    : sources.map((source) => {
        if (source === "env") return { kind: "env", prefix: Option.none() }
        if (typeof source === "string") return { kind: "named", name: source }
        if ("block" in source) return { kind: "outputs", from: source.block }
        return { kind: "env", prefix: Option.fromUndefinedOr(source.env.prefix) }
      })
