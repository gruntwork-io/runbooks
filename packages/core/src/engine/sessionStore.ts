import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  SchemaGetter,
  Semaphore,
} from "effect"
import { type BlockId, type EarlierChanges, TaskError } from "@runbooks/blocks-core/contract"
import { FieldValue } from "@runbooks/blocks-core/form"
import { Outcome } from "@runbooks/blocks-core/status"
import { Identity } from "../credential/provider.ts"
import { DocumentHash, type RunbookDocument } from "../document/document.ts"
import { ContentHash } from "../document/contentHash.ts"
import { TickKey } from "../document/tree.ts"
import type { SessionDatabaseError } from "../errors/index.ts"
import { SessionCipher } from "../services/SessionCipher.ts"
import {
  type EventRow,
  type InMemoryOnly,
  SessionDatabase,
  type SessionRow,
} from "../services/SessionDatabase.ts"
import type { Sides } from "../domain/files/nextFiles.ts"
import type { Seen } from "../domain/files/review.ts"
import {
  FileChange,
  GeneratedHash,
  LIMITS,
  LogLine,
  type NotSaved,
  type Origin,
  type ResumeProblem,
  type Resumed,
  SessionId,
  SessionName,
  SessionsUnreadable,
  StepProgress,
} from "./protocol.ts"

export const SAVED_SESSION_VERSION = 2
export const MAX_SAVED_PAYLOAD_CHARS = 1_048_576
/** A saved run keeps its plan, log, files and findings in half of its payload. */
const SAVED_RUN_CHARS = MAX_SAVED_PAYLOAD_CHARS / 2
export const MAX_SAVED_LOG_LINES = 500
export const MAX_SAVED_PLAN_CHARS = SAVED_RUN_CHARS / 2
export const MAX_SAVED_FILES_CHARS = SAVED_RUN_CHARS / 4
export const MAX_SAVED_LOG_CHARS =
  SAVED_RUN_CHARS - MAX_SAVED_PLAN_CHARS - MAX_SAVED_FILES_CHARS - LIMITS.maxFindingsChars
export const MAX_SAVED_REVIEWED_CHARS = MAX_SAVED_PAYLOAD_CHARS / 4
export const MAX_SAVED_REVIEWED_TEXT_CHARS = MAX_SAVED_PAYLOAD_CHARS / 2
/** One session logs fewer events than this: 4 billion, 50 days at 1,000 a second. */
export const SEQUENCE_RESERVE = 2 ** 32
export const MAX_SESSION_AGE_MILLIS = 90 * 24 * 60 * 60 * 1000
export const MAX_KEPT_SESSIONS = 100
export const MAX_REMEMBERED_RUNBOOKS = 100
export const MAX_REMEMBERED_HASHES_CHARS = 1_048_576
export const MAX_EXPIRED_PER_START = 50

const FORM_VALUES = {
  values: Schema.Record(Schema.String, Schema.NullOr(FieldValue)),
  parts: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  ),
  unedited: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The names in `parts` whose value is the link of their `prefill`. */
  prefilled: Schema.optionalKey(Schema.Array(Schema.String)),
}
export const SavedValues = Schema.Struct({
  ...FORM_VALUES,
  submitted: Schema.optionalKey(Schema.Struct(FORM_VALUES)),
})
export type SavedValues = typeof SavedValues.Type

export const SavedLog = Schema.Struct({
  omitted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lines: Schema.Array(LogLine).check(Schema.isMaxLength(MAX_SAVED_LOG_LINES)),
})
export type SavedLog = typeof SavedLog.Type

export function savedLogOf(last: ReadonlyArray<LogLine>, total: number): SavedLog {
  const lines: LogLine[] = []
  let chars = 0
  for (const line of last.slice(-MAX_SAVED_LOG_LINES).reverse()) {
    chars += line.text.length
    if (chars > MAX_SAVED_LOG_CHARS) break
    lines.push(line)
  }
  return { omitted: total - lines.length, lines: lines.reverse() }
}

const savedChars = (entry: unknown): number => JSON.stringify(entry).length + 1

export const SavedFiles = Schema.Struct({
  files: Schema.optionalKey(Schema.Array(FileChange).check(Schema.isMaxLength(LIMITS.maxRunFiles))),
  filesTruncated: Schema.optionalKey(Schema.Literal(true)),
})
export type SavedFiles = typeof SavedFiles.Type

export function savedFilesOf(files: ReadonlyArray<FileChange>, truncated: boolean): SavedFiles {
  const kept: FileChange[] = []
  let chars = 0
  for (const file of files) {
    chars += savedChars(file)
    if (chars > MAX_SAVED_FILES_CHARS) break
    kept.push(file)
  }
  return {
    ...(kept.length === 0 ? {} : { files: kept }),
    ...(truncated || kept.length < files.length ? { filesTruncated: true as const } : {}),
  }
}

export const SavedReview = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      hash: Schema.optionalKey(GeneratedHash),
      text: Schema.optionalKey(Schema.String),
    }),
  ),
})
export type SavedReview = typeof SavedReview.Type

export function savedReviewOf(reviewed: ReadonlyMap<string, Seen>): SavedReview {
  const kept: Array<{ path: string; hash?: GeneratedHash }> = []
  let chars = 0
  for (const [path, { hash }] of reviewed) {
    const file = hash === undefined ? { path } : { path, hash }
    chars += savedChars(file)
    if (chars > MAX_SAVED_REVIEWED_CHARS) break
    kept.push(file)
  }
  let texts = 0
  const files = kept.map((file) => {
    const text = reviewed.get(file.path)?.text
    if (text === undefined) return file
    const added = texts + JSON.stringify(text).length + ',"text":'.length
    if (added > MAX_SAVED_REVIEWED_TEXT_CHARS) return file
    texts = added
    return { ...file, text }
  })
  return { files }
}

export const reviewedOf = (saved: SavedReview): ReadonlyMap<string, Seen> =>
  new Map(saved.files.map(({ path, ...seen }) => [path, seen]))

export const SavedTicks = Schema.Struct({ ticks: Schema.Record(TickKey, Schema.Boolean) })
export type SavedTicks = typeof SavedTicks.Type

export const SavedEarlierChanges = Schema.Record(
  Schema.String,
  Schema.Struct({
    files: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        change: Schema.Literals(["created", "modified", "deleted"]),
      }),
    ),
    more: Schema.optionalKey(Schema.Literal(true)),
  }),
)
export type SavedEarlierChanges = typeof SavedEarlierChanges.Type

export const SavedOverview = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  progress: Schema.optionalKey(StepProgress),
})
export type SavedOverview = typeof SavedOverview.Type

export const SavedOutputs = Schema.Array(
  Schema.Struct({ key: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
)
export type SavedOutputs = typeof SavedOutputs.Type

const OwnedPair = Schema.Tuple([Schema.String, GeneratedHash])
const KeptTriple = Schema.Tuple([Schema.String, Schema.String, Schema.String])

const droppingBad = <S extends Schema.Top>(entry: S) =>
  Schema.Array(Schema.Unknown).pipe(
    Schema.decodeTo(Schema.Array(entry), {
      decode: SchemaGetter.transform((entries) => entries.filter(Schema.is(entry))),
      encode: SchemaGetter.transform((entries) => entries),
    }),
  )

export const SavedOwned = Schema.Struct({
  output: Schema.String,
  files: droppingBad(OwnedPair),
  kept: Schema.optionalKey(droppingBad(KeptTriple)),
  /** The files of an ownership that has no hashes, and so no output folder. */
  seeded: Schema.optionalKey(droppingBad(Schema.String)),
  cut: Schema.optionalKey(Schema.Literal(true)),
  /** An agent's change to what the block reads waits for the person. */
  agentChange: Schema.optionalKey(Schema.Literal(true)),
})
export type SavedOwned = typeof SavedOwned.Type

export function savedOwnedOf(
  output: string,
  files: ReadonlyMap<string, string>,
  cut: boolean,
  kept: ReadonlyMap<string, Sides>,
  agentChange = false,
  seeded: ReadonlyArray<string> = [],
): SavedOwned {
  const mark = agentChange ? { agentChange: true as const } : {}
  const room =
    MAX_SAVED_PAYLOAD_CHARS -
    JSON.stringify({
      output,
      files: [],
      kept: [],
      ...(seeded.length === 0 ? {} : { seeded: [] }),
      cut: true,
      ...mark,
    }).length
  const keeps: Array<[string, string, string]> = []
  let chars = 0
  for (const [at, { rendered, disk }] of kept) {
    chars += savedChars([at, rendered, disk])
    if (chars > room) break
    keeps.push([at, rendered, disk])
  }
  const owned: Array<[string, string]> = []
  for (const pair of files) {
    chars += savedChars(pair)
    if (chars > room) break
    owned.push(pair)
  }
  const seeds: string[] = []
  for (const file of seeded) {
    chars += savedChars(file)
    if (chars > room) break
    seeds.push(file)
  }
  const short =
    owned.length < files.size || keeps.length < kept.size || seeds.length < seeded.length
  return {
    output,
    files: owned,
    ...(keeps.length === 0 ? {} : { kept: keeps }),
    ...(seeds.length === 0 ? {} : { seeded: seeds }),
    ...(cut || short ? { cut: true as const } : {}),
    ...mark,
  }
}

/** Who changed what an unreadable ownership's block reads is unknown, so it waits. */
const UNREADABLE_OWNED: SavedOwned = { output: "", files: [], agentChange: true }

const AnAgents = Schema.optionalKey(Schema.Literal("agent"))

/** `startedBy` and `keptBy` say whose a run and the outputs it kept are: a row without one is the person's. */
export const SavedRun = Schema.Union([
  Schema.TaggedStruct("Submitted", { startedBy: AnAgents }),
  Schema.TaggedStruct("ResetAfterSubmit", {}),
  Schema.TaggedStruct("Reset", SavedFiles.fields),
  Schema.TaggedStruct("Running", { startedBy: AnAgents }),
  Schema.TaggedStruct("Done", {
    startedBy: AnAgents,
    outcome: Outcome,
    exitCode: Schema.optionalKey(Schema.Int),
    optional: Schema.optionalKey(Schema.Literal(true)),
    outputs: SavedOutputs,
    env: Schema.Record(Schema.String, Schema.String),
    repository: Schema.NullOr(
      Schema.Struct({
        path: Schema.String,
        remoteUrl: Schema.NullOr(Schema.String),
        branch: Schema.optionalKey(Schema.String),
        checkedOut: Schema.optionalKey(Schema.String),
      }),
    ),
    log: SavedLog,
    findings: Schema.optionalKey(Schema.Json),
    plan: Schema.optionalKey(Schema.Json),
    ...SavedFiles.fields,
  }),
  Schema.TaggedStruct("Failed", {
    startedBy: AnAgents,
    error: TaskError,
    kept: Schema.optionalKey(SavedOutputs),
    keptBy: AnAgents,
    log: SavedLog,
    findings: Schema.optionalKey(Schema.Json),
    plan: Schema.optionalKey(Schema.Json),
    ...SavedFiles.fields,
  }),
])
export type SavedRun = typeof SavedRun.Type

export const SavedCredential = Schema.Struct({
  provider: Schema.String,
  source: Schema.String,
  identity: Identity,
  values: Schema.Record(
    Schema.String,
    Schema.Struct({
      value: Schema.String,
      secret: Schema.Boolean,
      to: Schema.Array(Schema.Literals(["env", "output"])),
      file: Schema.Boolean,
    }),
  ),
  sourceSecrets: Schema.optionalKey(Schema.Array(Schema.String)),
  pins: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type SavedCredential = typeof SavedCredential.Type

export const SavedEntered = Schema.Struct({
  outputs: Schema.Record(
    Schema.String,
    Schema.Record(
      Schema.String,
      Schema.Struct({ value: Schema.String, sensitive: Schema.Boolean }),
    ),
  ),
})
export type SavedEntered = typeof SavedEntered.Type

/** `Schema.Struct({})` takes any value but null and undefined; this takes only `{}`. */
export const SavedMarkedDone = Schema.Record(Schema.String, Schema.Never)
export type SavedMarkedDone = typeof SavedMarkedDone.Type

export type Saved =
  | { readonly kind: "values"; readonly payload: SavedValues }
  | { readonly kind: "entered"; readonly payload: SavedEntered }
  | { readonly kind: "markedDone"; readonly payload: SavedMarkedDone }
  | { readonly kind: "run"; readonly payload: SavedRun }
  | { readonly kind: "owned"; readonly payload: SavedOwned }
  | { readonly kind: "credential"; readonly payload: SavedCredential }
  | { readonly kind: "review"; readonly payload: SavedReview }
  | { readonly kind: "ticks"; readonly payload: SavedTicks }
  | { readonly kind: "earlierChanges"; readonly payload: SavedEarlierChanges }
  | { readonly kind: "overview"; readonly payload: SavedOverview }
export type SavedKind = Saved["kind"]

const jsonOf = <S extends Schema.Top>(schema: S) =>
  Schema.fromJsonString(Schema.toCodecJson(schema))

const valuesJson = jsonOf(SavedValues)
const enteredJson = jsonOf(SavedEntered)
const markedDoneJson = jsonOf(SavedMarkedDone)
const runJson = jsonOf(SavedRun)
const ownedJson = jsonOf(SavedOwned)
const credentialJson = jsonOf(SavedCredential)
const reviewJson = jsonOf(SavedReview)
const ticksJson = jsonOf(SavedTicks)
const earlierChangesJson = jsonOf(SavedEarlierChanges)
const overviewJson = jsonOf(SavedOverview)

function encodePayload(saved: Saved): string {
  switch (saved.kind) {
    case "values":
      return Schema.encodeSync(valuesJson)(saved.payload)
    case "entered":
      return Schema.encodeSync(enteredJson)(saved.payload)
    case "markedDone":
      return Schema.encodeSync(markedDoneJson)(saved.payload)
    case "run":
      return Schema.encodeSync(runJson)(saved.payload)
    case "owned":
      return Schema.encodeSync(ownedJson)(saved.payload)
    case "credential":
      return Schema.encodeSync(credentialJson)(saved.payload)
    case "review":
      return Schema.encodeSync(reviewJson)(saved.payload)
    case "ticks":
      return Schema.encodeSync(ticksJson)(saved.payload)
    case "earlierChanges":
      return Schema.encodeSync(earlierChangesJson)(saved.payload)
    case "overview":
      return Schema.encodeSync(overviewJson)(saved.payload)
  }
}

function decodePayload(kind: string, json: string): Option.Option<Saved> {
  switch (kind) {
    case "values":
      return Option.map(Schema.decodeUnknownOption(valuesJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "entered":
      return Option.map(Schema.decodeUnknownOption(enteredJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "markedDone":
      return Option.map(Schema.decodeUnknownOption(markedDoneJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "run":
      return Option.map(Schema.decodeUnknownOption(runJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "owned":
      return Option.map(Schema.decodeUnknownOption(ownedJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "credential":
      return Option.map(Schema.decodeUnknownOption(credentialJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "review":
      return Option.map(Schema.decodeUnknownOption(reviewJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "ticks":
      return Option.map(Schema.decodeUnknownOption(ticksJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "earlierChanges":
      return Option.map(Schema.decodeUnknownOption(earlierChangesJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    case "overview":
      return Option.map(Schema.decodeUnknownOption(overviewJson)(json), (payload): Saved => ({
        kind,
        payload,
      }))
    default:
      return Option.none()
  }
}

export interface SavedEvent {
  readonly block: string
  readonly kind: string
  readonly version: number
  readonly runbookHash: string
  readonly fileHashes: Readonly<Record<string, string>>
  readonly content:
    | { readonly _tag: "Read"; readonly saved: Saved }
    | { readonly _tag: "Newer" }
    | { readonly _tag: "Unreadable" }
}

export interface SavedSession {
  readonly id: SessionId
  readonly name: SessionName
  readonly runbook: string
  readonly createdAt: number
  readonly usedAt: number
  readonly trusted: Option.Option<ContentHash>
  readonly nextSequence: number
  readonly finishedAt: Option.Option<number>
  readonly launchedFrom: Option.Option<string>
  readonly events: ReadonlyArray<SavedEvent>
  readonly unsaved?: true
}

export interface SavedRow extends Pick<
  SessionRow,
  "runbook" | "createdAt" | "usedAt" | "finishedAt"
> {
  readonly id: SessionId
  readonly name: SessionName
}

export type LatestSession =
  | { readonly _tag: "Resumable"; readonly session: SavedSession }
  | { readonly _tag: "Finished"; readonly at: number; readonly name: SessionName }
  | { readonly _tag: "None" }

const SESSION_STATES = ""

const UNSAVED_KIND = "unsaved"

export function savedReviewIn(saved: SavedSession): Option.Option<SavedReview> {
  for (const { block, content } of saved.events)
    if (block === SESSION_STATES && content._tag === "Read" && content.saved.kind === "review")
      return Option.some(content.saved.payload)
  return Option.none()
}

export function savedTicksIn(saved: SavedSession): ReadonlyMap<TickKey, boolean> {
  for (const { block, content } of saved.events)
    if (block === SESSION_STATES && content._tag === "Read" && content.saved.kind === "ticks")
      return new Map(
        Object.entries(content.saved.payload.ticks).map(([tick, ticked]) => [
          Schema.decodeSync(TickKey)(tick),
          ticked,
        ]),
      )
  return new Map()
}

function savedEarlierChangesIn(saved: SavedSession): ReadonlyMap<string, EarlierChanges> {
  for (const { block, content } of saved.events)
    if (
      block === SESSION_STATES &&
      content._tag === "Read" &&
      content.saved.kind === "earlierChanges"
    )
      return new Map(Object.entries(content.saved.payload))
  return new Map()
}

export function savedOverviewIn(saved: SavedSession): SavedOverview {
  for (const { block, content } of saved.events)
    if (block === SESSION_STATES && content._tag === "Read" && content.saved.kind === "overview")
      return content.saved.payload
  return {}
}

export function savedTicksOf(ticks: ReadonlyMap<TickKey, boolean>): SavedTicks {
  return { ticks: Object.fromEntries(ticks) }
}

export function savedEarlierChangesOf(
  earlierChanges: ReadonlyMap<string, EarlierChanges>,
): SavedEarlierChanges {
  return Object.fromEntries(earlierChanges)
}

export interface Resume {
  readonly values: ReadonlyMap<BlockId, SavedValues>
  readonly entered: ReadonlyMap<BlockId, SavedEntered>
  readonly markedDone: ReadonlySet<BlockId>
  readonly runs: ReadonlyMap<BlockId, SavedRun>
  readonly owned: ReadonlyMap<BlockId, SavedOwned>
  readonly credentials: ReadonlyMap<BlockId, SavedCredential>
  readonly ticks: ReadonlyMap<TickKey, boolean>
  readonly earlierChanges: ReadonlyMap<string, EarlierChanges>
  readonly overview: SavedOverview
  readonly ownedAlone: ReadonlyMap<BlockId, SavedOwned>
  readonly resumed: Resumed
}

export function fileHashesOf(
  document: RunbookDocument,
): ReadonlyMap<BlockId, Readonly<Record<string, string>>> {
  const seen = new Set<BlockId>()
  return new Map(
    document.blocks.flatMap((node) => {
      if (node.id === undefined || seen.has(node.id)) return []
      seen.add(node.id)
      const files = node._tag === "Misconfigured" ? [] : node.files
      const hashes = files.flatMap((file) => {
        const hash = document.hash.files[file]
        return hash === undefined ? [] : [[file, hash] as const]
      })
      return [[node.id, Object.fromEntries(hashes)] as const]
    }),
  )
}

export const sameRecord = (
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
) => {
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
  )
}

export function resumeOf(document: RunbookDocument, saved: SavedSession): Resume {
  const files = fileHashesOf(document)
  const ids = new Map<string, BlockId>(
    document.blocks.flatMap((node) => (node.id === undefined ? [] : [[node.id, node.id] as const])),
  )
  const values = new Map<BlockId, SavedValues>()
  const entered = new Map<BlockId, SavedEntered>()
  const markedDone = new Set<BlockId>()
  const runs = new Map<BlockId, SavedRun>()
  const owned = new Map<BlockId, SavedOwned>()
  const credentials = new Map<BlockId, SavedCredential>()
  const older = new Map<number, Set<BlockId>>()
  const newer = new Map<number, Set<BlockId>>()
  const changed = new Set<BlockId>()
  const ran = new Set(saved.events.flatMap(({ block, kind }) => (kind === "run" ? [block] : [])))
  const unreadable = new Set<BlockId>()
  const add = (by: Map<number, Set<BlockId>>, version: number, block: BlockId) =>
    by.set(version, (by.get(version) ?? new Set<BlockId>()).add(block))

  for (const event of saved.events) {
    const block = ids.get(event.block)
    if (block === undefined) continue
    if (event.kind === "run" && event.version < SAVED_SESSION_VERSION) {
      add(older, event.version, block)
      continue
    }
    const { content } = event
    if (
      event.kind === "owned" &&
      (content._tag !== "Read" || event.version < SAVED_SESSION_VERSION)
    ) {
      owned.set(block, UNREADABLE_OWNED)
      if (content._tag === "Newer") add(newer, event.version, block)
      continue
    }
    if (content._tag === "Newer") {
      add(newer, event.version, block)
      continue
    }
    if (content._tag === "Unreadable") {
      unreadable.add(block)
      continue
    }
    const { saved: state } = content
    switch (state.kind) {
      case "values":
        values.set(block, state.payload)
        break
      case "entered":
        entered.set(block, state.payload)
        break
      case "markedDone":
        markedDone.add(block)
        break
      case "credential":
        credentials.set(block, state.payload)
        break
      case "run":
        if (
          event.runbookHash !== document.hash.runbook ||
          !sameRecord(event.fileHashes, files.get(block) ?? {})
        )
          changed.add(block)
        else runs.set(block, state.payload)
        break
      case "owned":
        owned.set(block, state.payload)
        break
      case "review":
      case "ticks":
      case "earlierChanges":
      case "overview":
        break
    }
  }

  const byVersion = (by: Map<number, Set<BlockId>>) =>
    Array.from(by)
      .sort(([a], [b]) => a - b)
      .map(([version, blocks]) => ({ version, blocks: Array.from(blocks) }))
  const trustLost = Option.isSome(saved.trusted) && saved.trusted.value !== document.hash.combined
  const problems: ReadonlyArray<ResumeProblem> = [
    ...byVersion(older).map(({ version, blocks }) => ({
      _tag: "OlderVersion" as const,
      version,
      blocks,
    })),
    ...byVersion(newer).map(({ version, blocks }) => ({
      _tag: "NewerVersion" as const,
      version,
      blocks,
    })),
    ...(changed.size > 0 || trustLost
      ? [{ _tag: "RunbookChanged" as const, blocks: Array.from(changed) }]
      : []),
    ...(unreadable.size > 0
      ? [{ _tag: "Unreadable" as const, blocks: Array.from(unreadable) }]
      : []),
  ]
  return {
    values,
    entered,
    markedDone,
    runs,
    owned,
    credentials,
    ticks: savedTicksIn(saved),
    earlierChanges: savedEarlierChangesIn(saved),
    overview: savedOverviewIn(saved),
    ownedAlone: new Map(Array.from(owned).filter(([block]) => !ran.has(block))),
    resumed: {
      lastUsed: DateTime.makeUnsafe(saved.usedAt),
      problems,
      ...(saved.unsaved ? { unsaved: true as const } : {}),
      ...Option.match(saved.finishedAt, {
        onNone: () => ({}),
        onSome: (at) => ({ finishedAt: DateTime.makeUnsafe(at) }),
      }),
    },
  }
}

export type SaveOutcome = "saved" | "locked"

export interface SessionSaver {
  readonly saveRow: Effect.Effect<void, SessionDatabaseError>
  readonly locked: () => boolean
  readonly inMemory: Option.Option<NotSaved>
  readonly put: (
    block: BlockId,
    saved: Saved,
    files: Readonly<Record<string, string>>,
  ) => Effect.Effect<SaveOutcome, SessionDatabaseError>
  readonly drop: (block: BlockId, kind: SavedKind) => Effect.Effect<void, SessionDatabaseError>
  readonly forsake: (
    block: string,
    kinds: ReadonlyArray<SavedKind>,
  ) => Effect.Effect<void, SessionDatabaseError>
  readonly review: (saved: SavedReview) => Effect.Effect<SaveOutcome, SessionDatabaseError>
  readonly ticks: (saved: SavedTicks) => Effect.Effect<SaveOutcome, SessionDatabaseError>
  readonly earlierChanges: (
    saved: SavedEarlierChanges,
  ) => Effect.Effect<SaveOutcome, SessionDatabaseError>
  /** One that can't be encrypted now is deleted: an older one may count steps since lost. */
  readonly overview: (saved: SavedOverview) => Effect.Effect<SaveOutcome, SessionDatabaseError>
  readonly trust: (hash: ContentHash) => Effect.Effect<void, SessionDatabaseError>
  readonly untrust: Effect.Effect<void, SessionDatabaseError>
  readonly runbookChanged: (hash: ContentHash) => Effect.Effect<void>
  readonly finish: (at: number) => Effect.Effect<void, SessionDatabaseError>
  readonly markUsed: (at: number, save: boolean) => Effect.Effect<void, SessionDatabaseError>
  readonly close: (nextSequence: number) => Effect.Effect<void, SessionDatabaseError>
  readonly rename: (name: SessionName) => Effect.Effect<void, SessionDatabaseError>
}

export interface SessionStoreShape {
  readonly latest: (runbook: string) => Effect.Effect<LatestSession>
  readonly keep: (session: {
    readonly id: SessionId
    readonly name: SessionName
    readonly runbook: string
    readonly runbookHash: ContentHash
    readonly createdAt: number
    readonly firstSequence: number
    readonly finishedAt?: Option.Option<number>
    readonly launchedFrom?: Option.Option<string>
    readonly opener: Origin
  }) => Effect.Effect<SessionSaver>
  readonly expired: Effect.Effect<ReadonlyArray<SessionId>>
  readonly forget: (id: SessionId) => Effect.Effect<void, SessionDatabaseError>
  readonly namesTaken: (names: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>
  readonly list: (
    limit: number,
  ) => Effect.Effect<
    { readonly rows: ReadonlyArray<SavedRow>; readonly more: boolean },
    SessionDatabaseError
  >
  readonly find: (id: SessionId) => Effect.Effect<Option.Option<SavedRow>, SessionDatabaseError>
  readonly lastLaunched: (
    folder: Option.Option<string>,
  ) => Effect.Effect<Option.Option<SavedRow>, SessionDatabaseError>
  readonly saved: (
    id: SessionId,
  ) => Effect.Effect<Option.Option<SavedSession>, SessionDatabaseError>
  /** A session whose overview can't be read is left out. */
  readonly overviews: (
    ids: ReadonlyArray<SessionId>,
  ) => Effect.Effect<ReadonlyMap<string, SavedOverview>>
  readonly rememberedTrust: (runbook: string) => Effect.Effect<Option.Option<DocumentHash>>
  readonly rememberTrust: (runbook: string, hash: DocumentHash) => Effect.Effect<boolean>
  readonly forgetTrust: (runbook: string) => Effect.Effect<void, SessionDatabaseError>
}

const sessionIdOf = Schema.decodeUnknownOption(SessionId)
const sessionNameIn = Schema.decodeUnknownOption(SessionName)
const nameOf = (row: SessionRow): Option.Option<SessionName> =>
  Option.orElse(sessionNameIn(row.name), () => sessionNameIn(row.id))
const decodeContentHash = Schema.decodeUnknownOption(ContentHash)
const hashesJson = jsonOf(DocumentHash)
const encodeHashes = Schema.encodeSync(hashesJson)
const decodeHashes = Schema.decodeUnknownOption(hashesJson)

export const problemOf = (error: SessionDatabaseError): string =>
  `The session store could not ${error.action}: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`

export const logStoreError = (error: SessionDatabaseError) => Effect.logWarning(problemOf(error))

export const notSavedOf = (error: SessionDatabaseError): NotSaved => ({
  message: `This session is not being saved. ${problemOf(error)}. Runbooks tries again at the session's next change; until then, opening this runbook again brings it back as it was last saved.`,
})

const inMemoryNotSavedOf = ({ file, problem }: InMemoryOnly): NotSaved => {
  const note = (why: string, remedy: string): NotSaved => ({
    message: `This session is not being saved. ${why}. What you do is kept until you quit Runbooks. To save again, quit Runbooks, then ${remedy}.`,
  })
  switch (problem._tag) {
    case "Damaged":
      return note(
        `The sessions database, ${file}, is damaged (${problem.found})`,
        "move that file aside and start Runbooks again: it makes a new one",
      )
    case "Newer":
      return note(
        `A newer version of Runbooks wrote the sessions database, ${file}`,
        "start the newer version",
      )
    case "Held":
      return note(
        `Another program was using the sessions database, ${file}, when Runbooks started`,
        "close that program and start Runbooks again",
      )
    case "Unusable":
      return note(
        `Runbooks can't use the sessions database, ${file}: ${problem.why.replace(/\.$/, "")}`,
        "put that right and start Runbooks again",
      )
  }
}

export const UNENCRYPTED_NOT_SAVED: NotSaved = {
  message:
    "Your progress isn't being saved. Runbooks will forget what you do here when you close this runbook, switch sessions or quit. The session's files are kept.",
  unencrypted: true,
}

export const sessionsUnreadable = (error: SessionDatabaseError): SessionsUnreadable =>
  new SessionsUnreadable({ message: problemOf(error) })

type RowSaver = Omit<SessionSaver, "inMemory">
type KeepRow = (session: Parameters<SessionStoreShape["keep"]>[0]) => Effect.Effect<RowSaver>

const notingInMemory = (
  keep: KeepRow,
  database: Option.Option<InMemoryOnly>,
): SessionStoreShape["keep"] => {
  const inMemory = Option.map(database, inMemoryNotSavedOf)
  return (session) => Effect.map(keep(session), (saver) => ({ ...saver, inMemory }))
}

const make = Effect.gen(function* () {
  const db = yield* SessionDatabase
  const cipher = yield* SessionCipher
  let warnedUnencrypted = false
  const warnUnencrypted = Effect.suspend(() => {
    if (warnedUnencrypted) return Effect.void
    warnedUnencrypted = true
    return Effect.logWarning(
      "This system offers no encryption now, so sessions are saved without their values, runs or credentials.",
    )
  })

  const readEvent = (row: EventRow): Effect.Effect<SavedEvent> => {
    const { block, kind, version, runbookHash, fileHashes } = row
    const event = (content: SavedEvent["content"]): SavedEvent => ({
      block,
      kind,
      version,
      runbookHash,
      fileHashes,
      content,
    })
    if (version > SAVED_SESSION_VERSION) return Effect.succeed(event({ _tag: "Newer" }))
    return Effect.map(cipher.decrypt(row.payload), (text) =>
      event(
        Option.match(
          Option.flatMap(
            Option.filter(text, (json) => Redacted.value(json).length <= MAX_SAVED_PAYLOAD_CHARS),
            (json) => decodePayload(kind, Redacted.value(json)),
          ),
          {
            onNone: () => ({ _tag: "Unreadable" }),
            onSome: (saved) => ({ _tag: "Read", saved }),
          },
        ),
      ),
    )
  }

  const NONE: LatestSession = { _tag: "None" }

  const resume = (row: SessionRow) =>
    Effect.gen(function* () {
      const id = sessionIdOf(row.id)
      const name = nameOf(row)
      if (Option.isNone(id) || Option.isNone(name)) return NONE
      const rows = yield* db.events(row.id)
      const isUnsaved = ({ block, kind }: EventRow) =>
        block === SESSION_STATES && kind === UNSAVED_KIND
      const events = yield* Effect.forEach(
        rows.filter((event) => !isUnsaved(event)),
        readEvent,
      )
      const session: SavedSession = {
        ...(rows.some(isUnsaved) ? { unsaved: true as const } : {}),
        id: id.value,
        name: name.value,
        runbook: row.runbook,
        createdAt: row.createdAt,
        usedAt: row.usedAt,
        trusted: Option.flatMap(row.trusted, decodeContentHash),
        nextSequence: row.nextSequence,
        finishedAt: row.finishedAt,
        launchedFrom: row.launchedFrom,
        events,
      }
      return { _tag: "Resumable", session } satisfies LatestSession
    })

  const latest = (runbook: string) =>
    Effect.gen(function* () {
      const row = yield* db.latest(runbook)
      if (Option.isNone(row)) return NONE
      if (Option.isNone(row.value.finishedAt)) return yield* resume(row.value)
      const since = yield* db.latestUnfinishedSinceFinish(runbook)
      if (Option.isSome(since)) return yield* resume(since.value)
      const name = nameOf(row.value)
      if (Option.isNone(name)) return NONE
      return {
        _tag: "Finished",
        at: row.value.finishedAt.value,
        name: name.value,
      } satisfies LatestSession
    }).pipe(Effect.catch((error) => Effect.as(logStoreError(error), NONE)))

  const keep: KeepRow = ({
    id,
    name,
    runbook,
    runbookHash,
    createdAt,
    firstSequence,
    finishedAt = Option.none(),
    launchedFrom = Option.none(),
    opener,
  }) =>
    Effect.gen(function* () {
      let row: SessionRow = {
        id,
        name,
        runbook,
        createdAt,
        usedAt: yield* Clock.currentTimeMillis,
        trusted: Option.none(),
        nextSequence: firstSequence + SEQUENCE_RESERVE,
        finishedAt,
        launchedFrom,
      }
      let rowSaved = false
      let markedUsed: number | undefined
      const rowWrites = yield* Semaphore.make(1)
      const changeRow = (change: (saved: SessionRow) => SessionRow) =>
        rowWrites.withPermit(
          Effect.suspend(() => {
            const next = change(row)
            return Effect.map(db.putSession(next), () => {
              row = next
              rowSaved = true
            })
          }),
        )
      yield* Effect.ignore(changeRow((first) => first))
      let currentHash = runbookHash
      let locked = Option.isNone(yield* cipher.encrypt(Redacted.make("Runbooks")))

      const drop = (block: string, kind: SavedKind) => db.deleteEvent(id, block, kind)

      if (locked) yield* warnUnencrypted
      else if (opener === "person")
        yield* db.deleteEvent(id, SESSION_STATES, UNSAVED_KIND).pipe(Effect.catch(logStoreError))

      let markedUnsaved = false
      const markUnsaved = Effect.suspend(() =>
        markedUnsaved
          ? Effect.void
          : Effect.flatMap(Clock.currentTimeMillis, (at) =>
              db.putEvent({
                session: id,
                block: SESSION_STATES,
                kind: UNSAVED_KIND,
                version: SAVED_SESSION_VERSION,
                at,
                runbookHash: currentHash,
                fileHashes: {},
                payload: new Uint8Array(0),
              }),
            ),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            markedUnsaved = true
          }),
        ),
      )

      const put = (block: string, saved: Saved, files: Readonly<Record<string, string>>) =>
        Effect.gen(function* () {
          if (locked) return "locked" as const
          const json = encodePayload(saved)
          if (json.length > MAX_SAVED_PAYLOAD_CHARS) {
            const whose = block === SESSION_STATES ? "The session" : `${block}'s`
            yield* Effect.logWarning(
              `${whose} ${saved.kind} was not saved: its ${json.length} characters are over the ${MAX_SAVED_PAYLOAD_CHARS} a saved state may hold.`,
            )
            yield* drop(block, saved.kind)
            return "saved" as const
          }
          const payload = yield* cipher.encrypt(Redacted.make(json))
          if (Option.isNone(payload)) {
            locked = true
            yield* warnUnencrypted
            return "locked" as const
          }
          yield* db.putEvent({
            session: id,
            block,
            kind: saved.kind,
            version: SAVED_SESSION_VERSION,
            at: yield* Clock.currentTimeMillis,
            runbookHash: currentHash,
            fileHashes: files,
            payload: payload.value,
          })
          return "saved" as const
        })

      const putUnlessEmpty = (saved: Saved, held: object) =>
        Object.keys(held).length === 0
          ? Effect.as(drop(SESSION_STATES, saved.kind), "saved" as const)
          : put(SESSION_STATES, saved, {})

      return {
        saveRow: Effect.suspend(() => (rowSaved ? Effect.void : changeRow((unsaved) => unsaved))),
        locked: () => locked,
        put,
        drop,
        forsake: (block, kinds) =>
          Effect.flatMap(Effect.exit(markUnsaved), (marked) =>
            Effect.andThen(
              Effect.forEach(kinds, (kind) => drop(block, kind), { discard: true }),
              marked,
            ),
          ),
        review: (saved) => put(SESSION_STATES, { kind: "review", payload: saved }, {}),
        ticks: (saved) => putUnlessEmpty({ kind: "ticks", payload: saved }, saved.ticks),
        earlierChanges: (saved) =>
          putUnlessEmpty({ kind: "earlierChanges", payload: saved }, saved),
        overview: (saved) =>
          Effect.tap(putUnlessEmpty({ kind: "overview", payload: saved }, saved), (outcome) =>
            outcome === "locked" ? drop(SESSION_STATES, "overview") : Effect.void,
          ),
        trust: (hash) => changeRow((saved) => ({ ...saved, trusted: Option.some(hash) })),
        untrust: rowWrites.withPermit(
          Effect.suspend(() => {
            row = { ...row, trusted: Option.none() }
            return rowSaved ? db.putSession(row) : Effect.void
          }),
        ),
        runbookChanged: (hash) =>
          Effect.sync(() => {
            currentHash = hash
          }),
        finish: (at) =>
          Effect.suspend(() =>
            rowSaved && Option.isSome(row.finishedAt)
              ? Effect.void
              : changeRow((saved) => ({
                  ...saved,
                  finishedAt: Option.orElse(saved.finishedAt, () => Option.some(at)),
                })),
          ),
        markUsed: (at, save) =>
          rowWrites.withPermit(
            Effect.suspend(() => {
              markedUsed = at
              row = { ...row, usedAt: at }
              return save && rowSaved ? db.putSession(row) : Effect.void
            }),
          ),
        close: (nextSequence) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            changeRow((saved) => ({ ...saved, usedAt: markedUsed ?? now, nextSequence })),
          ),
        rename: (next) => changeRow((saved) => ({ ...saved, name: next })),
      } satisfies RowSaver
    })

  const forget = (id: string) => db.deleteSession(id)

  const expired = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const ids = yield* db.expired({
      before: now - MAX_SESSION_AGE_MILLIS,
      keep: MAX_KEPT_SESSIONS,
      limit: MAX_EXPIRED_PER_START,
    })
    return yield* Effect.forEach(ids, (id) =>
      Option.match(sessionIdOf(id), {
        onSome: (session) => Effect.succeed([session]),
        onNone: () => Effect.as(forget(id), []),
      }),
    ).pipe(Effect.map((found) => found.flat()))
  }).pipe(Effect.catch((error) => Effect.as(logStoreError(error), [])))

  const namesTaken = (names: ReadonlyArray<string>) =>
    db.namesTaken(names).pipe(Effect.catch((error) => Effect.as(logStoreError(error), [])))

  const rowOf = (row: SessionRow): Option.Option<SavedRow> =>
    Option.map(Option.all({ id: sessionIdOf(row.id), name: nameOf(row) }), ({ id, name }) => ({
      id,
      name,
      runbook: row.runbook,
      createdAt: row.createdAt,
      usedAt: row.usedAt,
      finishedAt: row.finishedAt,
    }))

  const list: SessionStoreShape["list"] = (limit) =>
    db.recent(limit + 1).pipe(
      Effect.map((rows) => ({
        rows: rows.flatMap((row) => Option.toArray(rowOf(row))).slice(0, limit),
        more: rows.length > limit,
      })),
    )

  const find: SessionStoreShape["find"] = (id) =>
    db.session(id).pipe(Effect.map(Option.flatMap(rowOf)))

  const lastLaunched: SessionStoreShape["lastLaunched"] = (folder) =>
    Option.match(folder, {
      onNone: () => Effect.map(db.recent(1), (rows) => Option.fromUndefinedOr(rows[0])),
      onSome: db.lastLaunchedFrom,
    }).pipe(Effect.map(Option.flatMap(rowOf)))

  const saved: SessionStoreShape["saved"] = (id) =>
    db
      .session(id)
      .pipe(
        Effect.flatMap((row) =>
          Option.isNone(row)
            ? Effect.succeedNone
            : Effect.map(resume(row.value), (found) =>
                found._tag === "Resumable" ? Option.some(found.session) : Option.none(),
              ),
        ),
      )

  const overviews: SessionStoreShape["overviews"] = (ids) =>
    db.eventsOf(ids, SESSION_STATES, "overview").pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(rows, (row) =>
          Effect.map(readEvent(row), ({ content }) =>
            content._tag === "Read" && content.saved.kind === "overview"
              ? [[row.session, content.saved.payload] as const]
              : [],
          ),
        ),
      ),
      Effect.map((found) => new Map(found.flat())),
      Effect.catch((error) => Effect.as(logStoreError(error), new Map<string, SavedOverview>())),
    )

  const rememberedTrust: SessionStoreShape["rememberedTrust"] = (runbook) =>
    db.rememberedTrust(runbook).pipe(
      Effect.flatMap((row): Effect.Effect<Option.Option<DocumentHash>> => {
        if (Option.isNone(row)) return Effect.succeedNone
        const { hashes } = row.value
        const hash =
          hashes.length <= MAX_REMEMBERED_HASHES_CHARS ? decodeHashes(hashes) : Option.none()
        return Option.isSome(hash)
          ? Effect.succeed(hash)
          : Effect.as(
              Effect.logWarning(
                `The trust remembered for ${runbook} could not be read, so it trusts nothing: opening the runbook asks again.`,
              ),
              Option.none(),
            )
      }),
      Effect.catch((error) => Effect.as(logStoreError(error), Option.none())),
    )

  const rememberTrust: SessionStoreShape["rememberTrust"] = (runbook, hash) =>
    Effect.gen(function* () {
      const hashes = encodeHashes(hash)
      if (hashes.length > MAX_REMEMBERED_HASHES_CHARS) {
        yield* Effect.logWarning(
          `The trust in ${runbook} was not remembered: its hashes' ${hashes.length} characters are over the ${MAX_REMEMBERED_HASHES_CHARS} remembered trust may hold.`,
        )
        return false
      }
      const at = yield* Clock.currentTimeMillis
      yield* db.putRememberedTrust({ runbook, hashes, at }, MAX_REMEMBERED_RUNBOOKS)
      return true
    }).pipe(Effect.catch((error) => Effect.as(logStoreError(error), false)))

  return SessionStore.of({
    latest,
    keep: notingInMemory(keep, db.inMemory),
    expired,
    forget,
    namesTaken,
    list,
    find,
    lastLaunched,
    saved,
    overviews,
    rememberedTrust,
    rememberTrust,
    forgetTrust: db.forgetTrust,
  })
})

export class SessionStore extends Context.Service<SessionStore, SessionStoreShape>()(
  "@runbooks/core/engine/SessionStore",
) {
  static readonly layer: Layer.Layer<SessionStore, never, SessionDatabase | SessionCipher> =
    Layer.effect(SessionStore, make)
}

export const NoSavedSessions: Layer.Layer<SessionStore> = Layer.succeed(SessionStore, {
  latest: () => Effect.succeed({ _tag: "None" }),
  keep: () =>
    Effect.succeed({
      saveRow: Effect.void,
      locked: () => false,
      inMemory: Option.none(),
      put: () => Effect.succeed("saved" as const),
      drop: () => Effect.void,
      forsake: () => Effect.void,
      review: () => Effect.succeed("saved" as const),
      ticks: () => Effect.succeed("saved" as const),
      earlierChanges: () => Effect.succeed("saved" as const),
      overview: () => Effect.succeed("saved" as const),
      trust: () => Effect.void,
      untrust: Effect.void,
      runbookChanged: () => Effect.void,
      finish: () => Effect.void,
      markUsed: () => Effect.void,
      close: () => Effect.void,
      rename: () => Effect.void,
    }),
  expired: Effect.succeed([]),
  forget: () => Effect.void,
  namesTaken: () => Effect.succeed([]),
  list: () => Effect.succeed({ rows: [], more: false }),
  find: () => Effect.succeedNone,
  lastLaunched: () => Effect.succeedNone,
  saved: () => Effect.succeedNone,
  overviews: () => Effect.succeed(new Map()),
  rememberedTrust: () => Effect.succeedNone,
  rememberTrust: () => Effect.succeed(false),
  forgetTrust: () => Effect.void,
})
