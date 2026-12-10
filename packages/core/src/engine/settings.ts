import {
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  PubSub,
  Result,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import { bugInRunbooks } from "../errors/bug.ts"
import { errorMessage } from "../errors/message.ts"
import type { FileHead, FileSystem } from "../services/FileSystem.ts"
import { MAX_SETTINGS_BYTES, SettingsFile } from "../services/SettingsFile.ts"
import { readLegacySettings } from "./legacySettings.ts"
import {
  Caller,
  type ChangeSettingsResult,
  Forbidden,
  HIDDEN_LIMITS,
  HiddenKey,
  type Settings,
  SettingsChange,
  SettingsNotSaved,
  type SettingsProblem,
  type SettingsView,
} from "./protocol.ts"

/**
 * Raised when a setting is renamed, removed or changes what its values mean,
 * not when one is added.
 */
export const SETTINGS_VERSION = 1

export const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
}

export interface SettingsStoreShape {
  readonly get: Effect.Effect<SettingsView>
  readonly change: (
    changes: SettingsChange,
  ) => Effect.Effect<ChangeSettingsResult, Forbidden | SettingsNotSaved, Caller>
  readonly hide: (
    runbook: string,
    key: string,
  ) => Effect.Effect<ChangeSettingsResult, Forbidden | SettingsNotSaved, Caller>
  readonly watch: Stream.Stream<SettingsView>
}

const MAX_SETTINGS = 64

const SettingsFileContent = Schema.Struct({
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  settings: Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.isMaxProperties(MAX_SETTINGS),
  ),
})

type ReadOnly = Extract<SettingsProblem, { readonly _tag: "Unreadable" | "Newer" }>

interface Held {
  readonly stored: Readonly<Record<string, unknown>>
  readonly chosen: SettingsChange
  readonly problems: ReadonlyArray<SettingsProblem>
  readonly readOnly: Option.Option<ReadOnly>
}

const EMPTY: Held = { stored: {}, chosen: {}, problems: [], readOnly: Option.none() }

const decodeContent = Schema.decodeUnknownResult(SettingsFileContent)
const decodeChange = Schema.decodeUnknownResult(SettingsChange)

function settingsIn(stored: Readonly<Record<string, unknown>>): {
  readonly chosen: SettingsChange
  readonly problems: ReadonlyArray<SettingsProblem>
} {
  const taken: Record<string, unknown> = {}
  const problems: SettingsProblem[] = []
  for (const [setting, value] of Object.entries(stored)) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, setting)) {
      problems.push({ _tag: "UnknownSetting", setting })
      continue
    }
    const one = decodeChange({ [setting]: value })
    if (Result.isSuccess(one)) taken[setting] = value
    else problems.push({ _tag: "InvalidSetting", setting, message: one.failure.message })
  }
  return { chosen: Schema.decodeUnknownSync(SettingsChange)(taken), problems }
}

function importable(found: Readonly<Record<string, unknown>>): SettingsChange {
  const { chosen } = settingsIn(found)
  return Object.fromEntries(
    Object.entries(chosen).filter(
      ([setting, value]) =>
        JSON.stringify(value) !== JSON.stringify(DEFAULT_SETTINGS[setting as keyof Settings]),
    ),
  )
}

type Content =
  | { readonly _tag: "Settings"; readonly held: Held }
  | { readonly _tag: "NotSettings"; readonly reason: string }

function contentOf(head: FileHead): Content {
  if (head.truncated)
    return { _tag: "NotSettings", reason: `It is larger than ${MAX_SETTINGS_BYTES} bytes.` }
  let json: unknown
  try {
    json = JSON.parse(head.text)
  } catch (error) {
    return { _tag: "NotSettings", reason: `It is not JSON: ${errorMessage(error)}` }
  }
  const content = decodeContent(json)
  if (Result.isFailure(content)) return { _tag: "NotSettings", reason: content.failure.message }
  const { version, settings: stored } = content.success
  const { chosen, problems } = settingsIn(stored)
  if (version > SETTINGS_VERSION) {
    const newer: ReadOnly = { _tag: "Newer", version }
    return {
      _tag: "Settings",
      held: { stored, chosen, problems: [newer], readOnly: Option.some(newer) },
    }
  }
  return { _tag: "Settings", held: { stored, chosen, problems, readOnly: Option.none() } }
}

const textOf = (stored: Readonly<Record<string, unknown>>): string =>
  `${JSON.stringify({ version: SETTINGS_VERSION, settings: stored }, null, 2)}\n`

const make = <R>(
  store: typeof SettingsStore,
  firstStart: Effect.Effect<Readonly<Record<string, unknown>>, never, R>,
): Layer.Layer<SettingsStore, never, SettingsFile | R> =>
  Layer.effect(
    store,
    Effect.gen(function* () {
      const file = yield* SettingsFile
      const unreadable = (reason: string): Held => {
        const problem: ReadOnly = { _tag: "Unreadable", reason }
        return { ...EMPTY, problems: [problem], readOnly: Option.some(problem) }
      }
      const firstStartHeld = Effect.gen(function* () {
        if (yield* Effect.orElseSucceed(file.imported, () => true)) return EMPTY
        const chosen = importable(yield* firstStart)
        if (Object.keys(chosen).length === 0) return EMPTY
        const stored = Schema.encodeSync(SettingsChange)(chosen)
        const saved = yield* Effect.isSuccess(file.replace(textOf(stored)))
        if (saved) yield* Effect.ignore(file.markImported)
        return { ...EMPTY, stored, chosen }
      })
      const load: Effect.Effect<Held, never, R> = file.read.pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => firstStartHeld,
            onSome: (head) => {
              const content = contentOf(head)
              if (content._tag === "Settings") return Effect.succeed(content.held)
              const { reason } = content
              return file.keepAside.pipe(
                Effect.map((keptAt): Held => ({
                  ...EMPTY,
                  problems: [{ _tag: "KeptAside", reason, keptAt }],
                })),
                Effect.catch((error) =>
                  Effect.succeed(
                    unreadable(
                      `${reason} It could not be copied aside: ${errorMessage(error.cause)}`,
                    ),
                  ),
                ),
              )
            },
          }),
        ),
        Effect.catch((error) =>
          Effect.succeed(unreadable(`It could not be read: ${errorMessage(error.cause)}`)),
        ),
      )

      let held = yield* load
      const lock = yield* Semaphore.make(1)
      const changed = yield* PubSub.sliding<void>(1)
      const closed = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined))

      const view = (): SettingsView => ({
        settings: { ...DEFAULT_SETTINGS, ...held.chosen },
        file: file.path,
        problems: held.problems,
      })

      const textWith = (changes: SettingsChange) =>
        textOf({ ...held.stored, ...Schema.encodeSync(SettingsChange)(changes) })
      const fits = (text: string) => new TextEncoder().encode(text).length <= MAX_SETTINGS_BYTES

      const save = (changes: SettingsChange) =>
        Effect.gen(function* () {
          const named = Object.keys(changes)
          const stored = { ...held.stored, ...Schema.encodeSync(SettingsChange)(changes) }
          const text = textOf(stored)
          if (!fits(text))
            return yield* new SettingsNotSaved({
              file: file.path,
              message: `The settings would be larger than ${MAX_SETTINGS_BYTES} bytes.`,
            })
          yield* file
            .replace(text)
            .pipe(
              Effect.mapError(
                (error) =>
                  new SettingsNotSaved({ file: file.path, message: errorMessage(error.cause) }),
              ),
            )
          held = {
            stored,
            chosen: { ...held.chosen, ...changes },
            problems: held.problems.filter(
              (problem) => problem._tag !== "InvalidSetting" || !named.includes(problem.setting),
            ),
            readOnly: Option.none(),
          }
          yield* PubSub.publish(changed, undefined)
        })

      return store.of({
        get: Effect.sync(view),

        change: (changes) =>
          Effect.gen(function* () {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({
                command: "ChangeSettings",
                origin,
                reason: "personOnly",
              })
            // The schema's message stays out: a proxy URL it refuses may hold a password.
            const decoded = yield* Schema.decodeUnknownEffect(SettingsChange)(changes).pipe(
              Effect.catch(() => bugInRunbooks("a settings change does not match its schema")),
            )
            return yield* lock.withPermit(
              Effect.gen(function* () {
                if (Option.isSome(held.readOnly))
                  return { _tag: "ReadOnly", problem: held.readOnly.value } as const
                yield* save(decoded)
                return { _tag: "Changed", settings: view() } as const
              }),
            )
          }),

        hide: (runbook, key) =>
          Effect.gen(function* () {
            const { origin } = yield* Caller
            if (origin !== "person")
              return yield* new Forbidden({
                command: "HideInRunbook",
                origin,
                reason: "personOnly",
              })
            if (runbook.length > HIDDEN_LIMITS.runbookPath)
              return yield* new SettingsNotSaved({
                file: file.path,
                message: `The runbook's path is longer than the ${HIDDEN_LIMITS.runbookPath} characters the settings keep.`,
              })
            const decoded = yield* Schema.decodeUnknownEffect(HiddenKey)(key).pipe(
              Effect.catch(() => bugInRunbooks("a hidden key does not match its schema")),
            )
            return yield* lock.withPermit(
              Effect.gen(function* () {
                if (Option.isSome(held.readOnly))
                  return { _tag: "ReadOnly", problem: held.readOnly.value } as const
                const now = view().settings.hiddenInRunbooks
                let next = withHidden(now, runbook, decoded)
                if (next === now) return { _tag: "Changed", settings: view() } as const
                while (next.length > 1 && !fits(textWith({ hiddenInRunbooks: next })))
                  next = next.slice(0, -1)
                yield* save({ hiddenInRunbooks: next })
                return { _tag: "Changed", settings: view() } as const
              }),
            )
          }),

        watch: Stream.unwrap(
          Effect.map(PubSub.subscribe(changed), (wake) =>
            Stream.paginate(true, (first: boolean) =>
              Effect.map(
                first ? Effect.void : PubSub.take(wake),
                () => [[view()], Option.some(false)] as const,
              ),
            ),
          ),
        ).pipe(Stream.interruptWhen(Deferred.await(closed))),
      })
    }),
  )

type HiddenInRunbooks = Settings["hiddenInRunbooks"]

export function withHidden(
  hidden: HiddenInRunbooks,
  runbook: string,
  key: string,
): HiddenInRunbooks {
  const keys: ReadonlyArray<string> = hidden.find((entry) => entry.runbook === runbook)?.keys ?? []
  if (keys.includes(key)) return hidden
  const first: HiddenInRunbooks[number] = {
    runbook,
    keys: [key, ...keys.slice(0, HIDDEN_LIMITS.keys - 1)],
  }
  return [first, ...hidden.filter((entry) => entry.runbook !== runbook)].slice(
    0,
    HIDDEN_LIMITS.runbooks,
  )
}

export class SettingsStore extends Context.Service<SettingsStore, SettingsStoreShape>()(
  "@runbooks/core/engine/SettingsStore",
) {
  static readonly layer: Layer.Layer<SettingsStore, never, SettingsFile> = make(
    SettingsStore,
    Effect.succeed({}),
  )

  static readonly importing = (
    legacyFolder: string,
  ): Layer.Layer<SettingsStore, never, SettingsFile | FileSystem> =>
    make(SettingsStore, readLegacySettings(legacyFolder))
}
