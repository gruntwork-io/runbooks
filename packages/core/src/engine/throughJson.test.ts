import { describe, expect, it } from "bun:test"
import { Arbitrary, Predicate, Schema, SchemaAST } from "effect"
import { RpcSchema } from "effect/rpc"
import * as contract from "@runbooks/blocks-core/contract"
import * as form from "@runbooks/blocks-core/form"
import * as status from "@runbooks/blocks-core/status"
import * as provider from "../credential/provider.ts"
import * as plan from "../domain/plan/summary.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"
import { holds, oneOf, textOf } from "../test-utils/holds.ts"
import * as protocol from "./protocol.ts"
import * as sessionStore from "./sessionStore.ts"

const schemasIn = (name: string, value: unknown): Array<[string, Schema.Top]> => {
  if (Schema.isSchema(value))
    return RpcSchema.isStreamSchema(value)
      ? [...schemasIn(`${name}.success`, value.success), ...schemasIn(`${name}.error`, value.error)]
      : [[name, value]]
  if (!Predicate.hasProperty(value, "requests") || !(value.requests instanceof Map)) return []
  return [...value.requests].flatMap(([tag, rpc]) =>
    ["payloadSchema", "successSchema", "errorSchema"].flatMap((part) =>
      schemasIn(`${name}.${tag}.${part}`, rpc[part]),
    ),
  )
}

const SCHEMAS = [
  ...new Map(
    [protocol, sessionStore, form, status, contract, provider, plan]
      .flatMap((module) => Object.entries(module))
      .flatMap(([name, value]) => schemasIn(name, value))
      .map(([name, schema]) => [schema, name]),
  ),
]
  .map(([schema, name]) => ({ name, schema }))
  .filter(({ schema }) => schema !== Schema.Never)

const variable = Arbitrary.map(
  Arbitrary.all({
    name: textOf(["A", "B", "_", "9"], 3),
    parts: Arbitrary.array(Arbitrary.schema(protocol.EnvPart), { maxLength: 3 }),
    tooLarge: oneOf([{}, { tooLarge: RUN_ENV_LIMITS.variableBytes + 1 }]),
  }),
  ({ name, parts, tooLarge }) => ({ name: `V${name}`, parts, ...tooLarge }),
).pipe(Arbitrary.filter(Schema.is(protocol.EnvVariable)))

/** The two schemas whose rules hardly any made value keeps. */
const MADE = new Map<unknown, Arbitrary.Arbitrary<unknown>>([
  [protocol.EnvVariable, variable],
  [
    protocol.NextRun,
    Arbitrary.all({
      version: Arbitrary.schema(protocol.NextRunVersion),
      document: Arbitrary.schema(protocol.NextRun.fields.document),
      scripts: Arbitrary.array(Arbitrary.schema(protocol.NextRunScript), {
        minLength: 1,
        maxLength: 2,
      }),
      env: Arbitrary.array(variable, { maxLength: 1 }),
    }).pipe(Arbitrary.filter(Schema.is(protocol.NextRun))),
  ],
])

/** A block's id is read with each `-` as `_`, and JSON has no -0. */
const undashed = (value: unknown): unknown => {
  if (value === 0) return 0
  if (Predicate.isString(value)) return value.replaceAll("-", "_")
  if (Array.isArray(value)) return value.map(undashed)
  if (!Predicate.isObject(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, undashed(held)]))
}

const numbersIn = (ast: SchemaAST.AST, seen = new Set<SchemaAST.AST>()): Array<SchemaAST.AST> => {
  if (seen.has(ast)) return []
  seen.add(ast)
  const inner = [
    ...(ast._tag === "Declaration" ? ast.typeParameters : []),
    ...(ast._tag === "Arrays" ? [...ast.elements, ...ast.rest] : []),
    ...(ast._tag === "Objects"
      ? [...ast.propertySignatures, ...ast.indexSignatures].map(({ type }) => type)
      : []),
    ...(ast._tag === "Union" ? ast.types : []),
    ...(ast._tag === "Suspend" ? [ast.thunk()] : []),
  ].flatMap((each) => numbersIn(each, seen))
  return ast._tag === "Number" ? [ast, ...inner] : inner
}

describe("what the engine sends or saves comes back from JSON as it went", () => {
  /** Each holds a `RegExp`, which stays in the engine. */
  const NOT_SENT = ["Field", "FormSpec", "RegexRule", "Validation"]

  it.each(SCHEMAS.filter(({ name }) => !NOT_SENT.includes(name)))("$name", ({ schema }) => {
    const codec = Schema.toCodecJson(schema) as unknown as Schema.Codec<unknown>
    const encode = Schema.encodeUnknownSync(codec)
    const decode = Schema.decodeUnknownSync(codec)
    const same = Schema.toEquivalence(schema)
    return holds(
      MADE.get(schema) ?? Arbitrary.schema(schema),
      { runs: 100, size: 5, least: { sent: 100 } },
      (value) => {
        const back = decode(JSON.parse(JSON.stringify(encode(value))))
        if (!same(back, value)) expect(undashed(back)).toEqual(undashed(value))
        return "sent"
      },
    )
  })

  it("and holds no number JSON can't write, which would come back as text where text may stand too", () => {
    const numbers = SCHEMAS.flatMap(({ name, schema }) =>
      numbersIn(schema.ast).map((ast) => ({ name, takes: Schema.is(Schema.make(ast)) })),
    )
    expect(numbers.length).toBeGreaterThan(250)
    expect(
      numbers
        .filter(({ takes }) => takes(NaN) || takes(Infinity) || takes(-Infinity))
        .map(({ name }) => name),
    ).toEqual([])
  })
})
