/** Toy blocks that record what a run was given. */
import { Effect, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask, type RunEnv } from "@runbooks/blocks-core/contract"
import { FileSystem } from "../services/FileSystem.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "./toyRegistry.ts"

export const textOf = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value)

export interface Ran {
  readonly env: Readonly<Record<string, string>>
  readonly tag?: string
}

const shown = (env: RunEnv) =>
  Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) =>
      /^(V_|X_|CLOUD_|TENANT_|REPO_FILES$)/.test(name) ? [[name, Redacted.value(value)]] : [],
    ),
  )

export const recording =
  (record: (ran: Ran) => void) =>
  (env: RunEnv, tag?: string): Stream.Stream<never> =>
    Stream.fromEffectDrain(
      Effect.sync(() => record({ env: shown(env), ...(tag === undefined ? {} : { tag }) })),
    )

export const PROBE_PROPS = {
  tag: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(BlockId),
}

export const stepBlock = (noted: ReturnType<typeof recording>) =>
  defineTask({
    name: "Step",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct(PROBE_PROPS),
    children: { kind: "markdown" },
    references: { repository: "repository" },
    effects: ["process"],
    outputs: () => ({}),
    run: (p, input) => noted(input.env, p.tag),
    instruction: () => [],
  })

/** A step with fields of its own. */
export const ownBlock = (noted: ReturnType<typeof recording>) =>
  defineTask({
    name: "Own",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ ...PROBE_PROPS, variables: Schema.Array(ToyField) }),
    children: { kind: "yaml", prop: "variables" },
    references: { repository: "repository" },
    effects: ["process"],
    outputs: () => ({}),
    fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
    run: (p, input) => noted(input.env, p.tag),
    instruction: () => [],
  })

let madeRuns = 0

/**
 * Publishes its form's `Zone` as an output, and exports it as `X_ZONE`, each beside a second value
 * that stays the same. Every other run gives the two the other way round.
 */
export const madeBlock = defineTask({
  name: "Made",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  provides: ["env"],
  effects: ["process"],
  outputs: () => ({ zone: { sensitive: false }, fixed: { sensitive: false } }),
  run: (_p, input) => {
    const zone = textOf(Redacted.value(input.values.get("Zone")!))
    const file = Redacted.value(input.env["RUNBOOK_ENV"]!)
    const turned = (madeRuns += 1) % 2 === 0
    const inTurn = <A>(pair: ReadonlyArray<A>) => (turned ? [...pair].reverse() : pair)
    return Stream.fromEffectDrain(
      Effect.flatMap(FileSystem, (fs) =>
        Effect.orDie(fs.writeFile(file, inTurn([`X_ZONE=${zone}\n`, "X_FIXED=same\n"]).join(""))),
      ),
    ).pipe(
      Stream.concat(
        Stream.fromIterable(
          inTurn([
            { _tag: "Output" as const, key: "zone" as const, value: zone },
            { _tag: "Output" as const, key: "fixed" as const, value: "same" },
          ]),
        ),
      ),
    )
  },
  instruction: () => [],
})

export const reachLoginBlock = {
  ...TOY_REGISTRY.CloudLogin,
  name: "ReachLogin",
  props: Schema.Struct({
    tenants: Schema.Array(Schema.Struct({ role: Schema.String, id: Schema.String })),
  }),
  references: {},
  reach: {
    prop: "tenants",
    level: "account",
    noun: { one: "tenant", many: "tenants" },
    env: "TENANT_",
    roles: (p: { readonly tenants: ReadonlyArray<{ readonly role: string }> }) => p.tenants,
  },
} as never

export type Fields = ReadonlyArray<
  readonly [name: string, value?: string | undefined, more?: ReadonlyArray<string>]
>

export const yaml = (fields: Fields) => [
  "```yaml",
  ...fields.flatMap(([name, value, more = []]) => [
    `- name: ${name}`,
    "  type: string",
    ...(value === undefined ? [] : [`  default: '${value}'`]),
    ...more.map((line) => `  ${line}`),
  ]),
  "```",
]

export const form = (id: string, fields: Fields, attributes = "") =>
  [`<Form id="${id}"${attributes}>`, ...yaml(fields), "</Form>"].join("\n")
