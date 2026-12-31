import { Effect, Redacted, Result } from "effect"
import {
  BLOCK_ENV,
  type BlockId,
  type CredentialBlock,
  type CredentialError,
  type RunEnv,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import type { CredentialEnv } from "../credential/provider.ts"
import { isReservedEnvName } from "../document/envName.ts"
import { markedInvisible } from "../document/invisible.ts"
import {
  ENV_POLICY,
  evaluate,
  type Lookup,
  type Missing,
  parseTemplate,
  sourcesLookup,
  type ValueSources,
  writtenOf,
} from "../document/valueTemplate.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"

const POINTER_BYTES = 8

const encoder = new TextEncoder()

export const utf8Bytes = (text: string): number => encoder.encode(text).length

export const variableBytes = (name: string, value: string): number =>
  utf8Bytes(name) + 1 + utf8Bytes(value) + 1

export type BaseEnvironment = ReadonlyMap<string, Redacted.Redacted<string>>

export function baseEnvironment(
  processEnvironment: Readonly<Record<string, string>>,
): BaseEnvironment {
  return new Map(
    Object.entries(processEnvironment).flatMap(([name, value]) =>
      isReservedEnvName(name) ? [] : [[name, Redacted.make(value)]],
    ),
  )
}

export function withLiveEnvironment(
  base: BaseEnvironment,
  live: Readonly<Record<string, string | undefined>>,
): BaseEnvironment {
  const env = new Map(base)
  for (const [name, value] of Object.entries(live)) {
    if (isReservedEnvName(name)) continue
    if (value === undefined) env.delete(name)
    else env.set(name, Redacted.make(value))
  }
  return env
}

export const withoutNames = (base: BaseEnvironment, names: ReadonlySet<string>): BaseEnvironment =>
  new Map(Array.from(base).filter(([name]) => !names.has(name)))

export interface PathNotRead {
  readonly message: string
}

export interface Contribution {
  readonly set: ReadonlyMap<string, Redacted.Redacted<string>>
  readonly unset: ReadonlySet<string>
}

export interface EnvSource {
  readonly block: BlockId
  /** A sign-in's, and only a sign-in's: the groups of its names that hold one value. */
  readonly groups?: ReadonlyArray<ReadonlyArray<string>>
  readonly contribution: Effect.Effect<Contribution, TaskFailed>
}

export const taskSource = (
  block: BlockId,
  exported: ReadonlyMap<string, Redacted.Redacted<string>>,
): EnvSource => ({ block, contribution: Effect.succeed({ set: exported, unset: new Set() }) })

export interface CredentialHandle {
  readonly env: Effect.Effect<CredentialEnv, CredentialError>
}

export const credentialFailed = (
  block: BlockId,
  error: CredentialError,
  what: "its credentials" | "its git credential",
): TaskFailed =>
  new TaskFailed({
    message:
      error.kind === "expired"
        ? `The login at ${block} has expired or is about to. Sign in again there, then run this block again.`
        : `${block} could not give the run ${what}: ${markedInvisible(error.message)}`,
    credential: { block, kind: error.kind },
  })

export const signInContribution = (
  envNames: ReadonlyArray<string>,
  values: CredentialEnv["values"],
) => {
  const set = new Map(
    values.filter(({ to }) => to.includes("env")).map(({ name, value }) => [name, value]),
  )
  return { set, unset: new Set(envNames.filter((name) => !set.has(name))) }
}

export const credentialSource = (
  block: BlockId,
  { envNames, envGroups = [] }: Pick<CredentialBlock<object>, "envNames" | "envGroups">,
  handle: CredentialHandle,
  roles: ReadonlyMap<string, string>,
): EnvSource => ({
  block,
  groups: envGroups,
  contribution: handle.env.pipe(
    Effect.mapError((error) => credentialFailed(block, error, "its credentials")),
    Effect.flatMap(({ values }) => {
      const declared = new Set(envNames)
      const { set, unset } = signInContribution(envNames, values)
      const refused = Array.from(set.keys()).filter((name) => !declared.has(name))
      if (refused.length > 0)
        return Effect.fail(
          new TaskFailed({
            message: `${block} gave ${refused.sort().join(", ")}, which it does not declare, so the run did not start.`,
          }),
        )
      for (const [name, id] of roles) set.set(name, Redacted.make(id))
      return Effect.succeed({ set, unset })
    }),
  ),
})

export interface EnvConflict {
  readonly name: string
  readonly earlier: BlockId
  readonly later: BlockId
  /** `later` is a sign-in that gives no value for `name`, so the run gets none of `earlier`'s. */
  readonly removed?: true
}

export interface RunEnvLayers {
  readonly base: BaseEnvironment
  readonly sources: ReadonlyArray<EnvSource>
  /** Holds no reserved name. */
  readonly own: RunEnv
  readonly sensitive: ReadonlySet<string>
}

const missingProblem = ({ source, written }: Missing): string =>
  source._tag === "Output"
    ? `\`${written}\` names an output block ${source.block} has not given.`
    : `\`${written}\` names no field of the forms this block reads (its \`inputsId\` forms and its own).`

const waitingProblem = ({ source, written }: Missing): string =>
  source._tag === "Output"
    ? `\`${written}\` picks a branch of this text, and block ${source.block} has not given its outputs yet.`
    : `\`${written}\` picks a branch of this text, and its field is not done: it is still rendering, waits for an output, or has an error.`

export const ownEnv = (
  env: Readonly<Record<string, string>>,
  reads: ValueSources,
): Effect.Effect<RunEnv, TaskFailed> => {
  const filled: Record<string, Redacted.Redacted<string>> = {}
  const problems: string[] = []
  const read = sourcesLookup(reads)
  for (const [name, template] of Object.entries(env)) {
    const parsed = parseTemplate(template, ENV_POLICY)
    if (Result.isFailure(parsed)) {
      problems.push(`${name} in env: ${parsed.failure.message}`)
      continue
    }
    const waited: Missing[] = []
    const lookup: Lookup = (reference, decides) => {
      const got = read(reference, decides)
      if (got === "waiting") waited.push({ source: reference, written: writtenOf(reference) })
      return got
    }
    const { text, missing } = evaluate(parsed.success, lookup, "use")
    const [absent] = missing
    const [waiting] = waited
    if (absent !== undefined) problems.push(`${name} in env: ${missingProblem(absent)}`)
    if (waiting !== undefined) problems.push(`${name} in env: ${waitingProblem(waiting)}`)
    if (absent === undefined && waiting === undefined) filled[name] = Redacted.make(text)
  }
  return problems.length === 0
    ? Effect.succeed(filled)
    : Effect.fail(new TaskFailed({ message: problems.join(" "), neverStarted: { why: "refused" } }))
}

export const withReserved = (env: RunEnv, reserved: Readonly<Record<string, string>>): RunEnv => ({
  ...env,
  ...Object.fromEntries(
    Object.entries(reserved).map(([name, value]) => [name, Redacted.make(value)]),
  ),
})

interface Given {
  readonly from: BlockId | typeof BLOCK_ENV
  readonly signIn: boolean
  /** The name of its group whose value this one took, where its layer did not set it. */
  readonly follows?: string
}

export interface EnvLayer<V> {
  readonly block: BlockId
  readonly groups?: EnvSource["groups"] | undefined
  readonly set: ReadonlyMap<string, V>
  readonly unset: ReadonlySet<string>
}

export function layerEnv<V>(
  base: ReadonlyMap<string, V>,
  sources: ReadonlyArray<EnvLayer<V>>,
  own: ReadonlyMap<string, V>,
) {
  const env = new Map(base)
  const given = new Map<string, Given>()
  /** Each group of the sign-ins so far, and the names of it the last of them to hold it gave. */
  const groups = new Map<
    string,
    { readonly names: ReadonlyArray<string>; readonly gave: ReadonlySet<string> }
  >()
  const conflicts: EnvConflict[] = []
  const follow = (
    set: ReadonlyMap<string, V>,
    unset: ReadonlySet<string>,
    by: Pick<Given, "from" | "signIn">,
  ) => {
    for (const { names, gave } of groups.values()) {
      const [leads] = names.flatMap((name) => {
        const value = set.get(name)
        return value === undefined || isReservedEnvName(name) ? [] : [{ name, value }]
      })
      if (leads === undefined) continue
      for (const name of names) {
        // A sign-in may leave one name of a group out on purpose, until a later layer sets it.
        const leftOut = gave.size > 0 && !gave.has(name) && !given.has(name)
        if (set.has(name) || unset.has(name) || leftOut) continue
        env.set(name, leads.value)
        given.set(name, { ...by, follows: leads.name })
      }
    }
  }
  for (const source of sources) {
    const { set, unset } = source
    const by = { from: source.block, signIn: source.groups !== undefined }
    for (const name of unset) {
      const earlier = given.get(name)
      if (
        by.signIn &&
        earlier?.signIn === false &&
        earlier.follows === undefined &&
        earlier.from !== BLOCK_ENV
      )
        conflicts.push({ name, earlier: earlier.from, later: source.block, removed: true })
      env.delete(name)
      given.delete(name)
    }
    for (const [name, value] of set) {
      if (isReservedEnvName(name)) continue
      const earlier = given.get(name)
      if (
        earlier !== undefined &&
        earlier.follows === undefined &&
        earlier.from !== BLOCK_ENV &&
        earlier.from !== source.block
      )
        conflicts.push({ name, earlier: earlier.from, later: source.block })
      env.set(name, value)
      given.set(name, by)
    }
    follow(set, unset, by)
    for (const names of source.groups ?? [])
      groups.set(names.join(), { names, gave: new Set(names.filter((name) => set.has(name))) })
  }
  const byOwn = { from: BLOCK_ENV, signIn: false }
  for (const [name, value] of own) {
    env.set(name, value)
    given.set(name, byOwn)
  }
  follow(own, new Set(), byOwn)
  return { env, conflicts, given }
}

export const buildRunEnv = Effect.fnUntraced(function* ({
  base,
  sources,
  own,
  sensitive,
}: RunEnvLayers) {
  const layers = yield* Effect.forEach(sources, ({ block, groups, contribution }) =>
    Effect.map(contribution, ({ set, unset }) => ({ block, groups, set, unset })),
  )
  const { env, conflicts, given } = layerEnv(base, layers, new Map(Object.entries(own)))
  const built: RunEnv = Object.fromEntries(env)
  const tooLarge = sizeProblem(
    built,
    (name) => {
      const from = given.get(name)?.from
      return from === undefined ? BASE : from === BLOCK_ENV ? OWN : from
    },
    (name) => sensitive.has(given.get(name)?.follows ?? name),
  )
  if (tooLarge !== undefined) return yield* Effect.fail(tooLarge)
  const givenBy = new Map(Array.from(given, ([name, { from }]) => [name, from]))
  return { env: built, conflicts, givenBy }
})

const BASE = { layer: "the base environment" } as const
const OWN = { layer: "the block's env" } as const

type Origin = BlockId | typeof BASE | typeof OWN

function sizeProblem(
  env: RunEnv,
  originOf: (name: string) => Origin,
  readsSensitive: (name: string) => boolean,
): TaskFailed | undefined {
  const bytesBy = new Map<Origin, number>()
  const untold = new Set<Origin>()
  const reasons: string[] = []
  let total = 0
  for (const [name, value] of Object.entries(env)) {
    const origin = originOf(name)
    const bytes = variableBytes(name, Redacted.value(value))
    const secret = readsSensitive(name)
    if (secret) untold.add(origin)
    // The base environment is the app's own and its login shell's, which the system already runs with, so only the other layers are held to the one-variable limit.
    if (origin !== BASE && bytes > RUN_ENV_LIMITS.variableBytes)
      reasons.push(
        secret
          ? `${name} ${where(origin)} is over the ${RUN_ENV_LIMITS.variableBytes} bytes a process can take for one variable, as NAME=value with its NUL. It reads a sensitive value, so its size is not told.`
          : `${name} ${where(origin)} is ${bytes} bytes as NAME=value with its NUL, over the ${RUN_ENV_LIMITS.variableBytes} bytes a process can take for one variable.`,
      )
    total += bytes + POINTER_BYTES
    bytesBy.set(origin, (bytesBy.get(origin) ?? 0) + bytes + POINTER_BYTES)
  }
  if (total > RUN_ENV_LIMITS.totalBytes) {
    const most = [...bytesBy]
      .sort(([, a], [, b]) => b - a)
      .slice(0, 3)
      .map(([origin, bytes]) =>
        untold.has(origin) ? label(origin) : `${label(origin)} (${bytes} bytes)`,
      )
    const size = untold.size === 0 ? `${total} bytes, over` : "over"
    reasons.push(
      `The run's environment is ${size} the ${RUN_ENV_LIMITS.totalBytes} bytes a process can be started with. Most of it came from ${most.length > 1 ? `${most.slice(0, -1).join(", ")} and ${most.at(-1)}` : most[0]}.${untold.size === 0 ? "" : " A variable in it reads a sensitive value, so no size that counts it is told."}`,
    )
  }
  return reasons.length === 0
    ? undefined
    : new TaskFailed({
        message: [...reasons, "So the run did not start."].join(" "),
        neverStarted: { why: "refused" },
      })
}

const label = (origin: Origin): string => (typeof origin === "string" ? origin : origin.layer)

const where = (origin: Origin): string =>
  typeof origin === "string"
    ? `from ${origin}`
    : origin === BASE
      ? "in the base environment"
      : "in env"
