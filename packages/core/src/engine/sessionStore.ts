/**
 * The session store: what a session saves, so a person
 * who closes the app and opens the same runbook again finds it as they left
 * it, and what a resumed session may take back.
 *
 * - A session is one row, found by its runbook's path, and each block's
 *   latest state of each kind: a form's values (`values`), a run or a
 *   submit (`run`), a Ready credential's login (`credential`), values
 *   entered in place of outputs (`entered`), a person's mark that the
 *   block is done (`markedDone`). Saving one
 *   replaces the block's last of its kind: the engine resumes only the
 *   latest, so nothing older is kept. What the session holds of its own,
 *   the generated files the person reviewed (`review`), is saved the same
 *   way under no block (`SESSION_STATES`).
 * - Each payload is JSON in `SAVED_SESSION_VERSION`'s schema, encrypted by
 *   `SessionCipher`. Where the system cannot encrypt, no payload is saved:
 *   only the session's row, which holds its path and trusted hash and no
 *   secret.
 * - Each state saved records the runbook's content hash and the hash of
 *   each file its block names (`resumeOf`).
 * - A session a run or a mark finished (`SessionSaver.finish`) is never resumed: the
 *   runbook's next open, while it is the most recently used, starts a new
 *   session, which is told when it finished (`LatestSession`).
 * - Nothing here fails a session. A read the database refuses is logged,
 *   and the session goes on as if nothing were saved. A save it refuses
 *   fails the saver's call (`SessionSaver`), and the session saves that
 *   state again on its next update.
 */
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  Semaphore,
} from "effect"
import { type BlockId, TaskError } from "@runbooks/blocks-core/contract"
import { FieldValue } from "@runbooks/blocks-core/form"
import { Outcome } from "@runbooks/blocks-core/status"
import { Identity } from "../credential/provider.ts"
import { DocumentHash, type RunbookDocument } from "../document/document.ts"
import { ContentHash } from "../document/contentHash.ts"
import type { SessionDatabaseError } from "../errors/index.ts"
import { SessionCipher } from "../services/SessionCipher.ts"
import { type EventRow, SessionDatabase, type SessionRow } from "../services/SessionDatabase.ts"
import type { Seen } from "../domain/files/review.ts"
import {
  FileChange,
  GeneratedHash,
  LIMITS,
  LogLine,
  type NotSaved,
  type ResumeProblem,
  type Resumed,
  SessionId,
  SessionsUnreadable,
} from "./protocol.ts"

/**
 * The schema version of what this Runbooks saves. A later version adds to
 * the schemas and raises it when an older one's reading would be wrong: it
 * reads what an older one saved as its own, but a run or a submit
 * (`resumeOf`). 2: each line of a run's log has the time it was logged
 * (`LogLine.at`). An addition an old save reads the same without doesn't
 * raise it: a form's `unedited` names, absent from one saved before, leave
 * every value as saved, as a resumed session had them.
 */
export const SAVED_SESSION_VERSION = 2
/** The longest payload saved or read, in characters of JSON, as today's app allows. */
export const MAX_SAVED_PAYLOAD_CHARS = 1_048_576
/** A run's log is saved as its last lines, at most this many... */
export const MAX_SAVED_LOG_LINES = 500
/** ...and at most this many characters, as today's app saves it. */
export const MAX_SAVED_LOG_CHARS = 65_536
/**
 * The files a run touched are saved as the first of them that come to at
 * most this many characters of JSON (`savedChars`), so a run that touched
 * many still fits in a saved state (`MAX_SAVED_PAYLOAD_CHARS`).
 */
export const MAX_SAVED_FILES_CHARS = 131_072
/**
 * The generated files the person reviewed are saved as the first whose
 * paths and hashes come to at most this many characters of JSON...
 */
export const MAX_SAVED_REVIEWED_CHARS = 262_144
/**
 * ...each with its text while their texts come to at most this many, as
 * today's app saves them. Together they fit in a saved state.
 */
export const MAX_SAVED_REVIEWED_TEXT_CHARS = 524_288
/**
 * A run's plan is saved cut to this many characters of JSON (`fitPlan`), so
 * the plan, the log, the files the run touched and its findings leave a
 * saved state (`MAX_SAVED_PAYLOAD_CHARS`) half its room for the outputs.
 */
export const MAX_SAVED_PLAN_CHARS = 262_144
/**
 * The event sequences a session reserves when it opens. A later session of
 * its id starts where it ended, once its close is saved, and past the
 * reserve if it never is: an app that stops without closing. One session
 * logs fewer events than this (4 billion; at 1,000 a second, 50 days).
 */
export const SEQUENCE_RESERVE = 2 ** 32
/** A session not used for this long goes, with its folders, at the next start. */
export const MAX_SESSION_AGE_MILLIS = 90 * 24 * 60 * 60 * 1000
/** The most sessions kept: beyond them, the least recently used go at the next start. */
export const MAX_KEPT_SESSIONS = 100
/**
 * The runbooks whose trust the store remembers (`rememberTrust`): the one
 * chosen longest ago is forgotten past it.
 */
export const MAX_REMEMBERED_RUNBOOKS = 100
/**
 * The most characters of JSON a runbook's remembered hashes may come to: more
 * is not remembered, and a row that holds more is not read.
 */
export const MAX_REMEMBERED_HASHES_CHARS = 1_048_576
/** The most sessions that go at one start, so a start does bounded work; the rest go at the next. */
export const MAX_EXPIRED_PER_START = 50

// ---------------------------------------------------------------------------
// What is saved
// ---------------------------------------------------------------------------

export const SavedValues = Schema.Struct({
  /** By field name: null for a field left empty. */
  values: Schema.Record(Schema.String, Schema.NullOr(FieldValue)),
  /**
   * The values entered in place of parts of fields' templates
   * (`FieldView.parts`), by field name, then by the part's `key`. Absent
   * when none is, as a session saved before parts were kept has it.
   */
  parts: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  ),
  /**
   * The fields, by name, that nobody had edited when this was saved: each
   * held the default it started with, and no value entered in place of a
   * part of its template. A resumed session starts them from the runbook's
   * default now, whatever it was then (`resumeValues`); a reload keeps every
   * value as it is (`restoreValues`). Absent when none was.
   */
  unedited: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type SavedValues = typeof SavedValues.Type

/** The end of a run's log. */
export const SavedLog = Schema.Struct({
  /** How many lines came before the ones kept. */
  omitted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lines: Schema.Array(LogLine).check(Schema.isMaxLength(MAX_SAVED_LOG_LINES)),
})
export type SavedLog = typeof SavedLog.Type

/**
 * A run's log as it is saved: its last `MAX_SAVED_LOG_LINES` lines, no more
 * than `MAX_SAVED_LOG_CHARS` characters, whole lines: a line is never longer
 * (`LIMITS.maxLogLineLength`). `last` is the end of the log the session
 * holds, and `total` how many lines the run has written.
 */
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

/**
 * An entry of a saved list, in the characters it takes saved: its JSON
 * and a comma. A bound counts these, so a name that JSON escapes, as a
 * Windows path's backslashes, counts as it is saved.
 */
const savedChars = (entry: unknown): number => JSON.stringify(entry).length + 1

/**
 * The files a run touched (`BlockView.files`) as they are saved: the first
 * that come to at most `MAX_SAVED_FILES_CHARS` characters (`savedChars`), and
 * `filesTruncated` when the run touched more than that keeps, or than it
 * listed. Both absent for a run that touched none.
 */
export const SavedFiles = Schema.Struct({
  files: Schema.optionalKey(Schema.Array(FileChange).check(Schema.isMaxLength(LIMITS.maxRunFiles))),
  filesTruncated: Schema.optionalKey(Schema.Literal(true)),
})
export type SavedFiles = typeof SavedFiles.Type

/** What a run that listed `files`, and touched more when `truncated`, saves of them. */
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

/**
 * The generated files the person reviewed (`ReviewGeneratedFiles`), as the
 * session saves them: what they reviewed of each, its hash, and its text,
 * which shows a later change's lines, when it was given whole.
 */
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

/**
 * What the session saves of what the person reviewed (`ReviewState`'s
 * `reviewed`): the first files whose paths and hashes come to at most
 * `MAX_SAVED_REVIEWED_CHARS` characters of JSON, and the texts of those
 * while theirs come to at most `MAX_SAVED_REVIEWED_TEXT_CHARS`. A file past
 * the first is new again to a resumed session; one past the second shows
 * no lines when it changes.
 */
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

/** What the person reviewed, by path, as a resumed session takes it back from `saved`. */
export const reviewedOf = (saved: SavedReview): ReadonlyMap<string, Seen> =>
  new Map(saved.files.map(({ path, ...seen }) => [path, seen]))

/** A run's outputs, each value as it is: the session store encrypts them. */
export const SavedOutputs = Schema.Array(
  Schema.Struct({ key: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
)
export type SavedOutputs = typeof SavedOutputs.Type

/**
 * What a run of a task that renders its output wrote (`Written` in the
 * session): its output folder, and a digest of the files it touched there,
 * as it wrote them, which holds nothing of what they hold. A resumed
 * session's agent's Update checks the output folder against it.
 */
const SavedWritten = Schema.Struct({ output: Schema.String, digest: Schema.String })

export const SavedRun = Schema.Union([
  /** A form block, submitted. */
  Schema.TaggedStruct("Submitted", {}),
  /** A form block reset after a Submit: not submitted, but its readers get its values live. */
  Schema.TaggedStruct("ResetAfterSubmit", {}),
  /**
   * A task that renders its output, reset after a run: the run is gone, and
   * the files it wrote there are kept, as it may be run again over them.
   */
  Schema.TaggedStruct("Reset", {
    ...SavedFiles.fields,
    written: Schema.optionalKey(SavedWritten),
  }),
  /** A run the app stopped on before it ended. */
  Schema.TaggedStruct("Running", {}),
  Schema.TaggedStruct("Done", {
    outcome: Outcome,
    /** The exit code that made it a warning (`BlockStatus` Done's `exitCode`); absent: none. */
    exitCode: Schema.optionalKey(Schema.Int),
    outputs: SavedOutputs,
    /** What the script wrote to `$RUNBOOK_ENV`. */
    env: Schema.Record(Schema.String, Schema.String),
    repository: Schema.NullOr(
      Schema.Struct({
        path: Schema.String,
        remoteUrl: Schema.NullOr(Schema.String),
        /** The branch the run said it is on (`RepositoryRef.branch`); absent: none. */
        branch: Schema.optionalKey(Schema.String),
      }),
    ),
    log: SavedLog,
    /** What the run found (`BlockView.findings`), which a resumed session's view shows again. */
    findings: Schema.optionalKey(Schema.Json),
    /**
     * Its plan's summary (`BlockView.plan`), cut to `MAX_SAVED_PLAN_CHARS`.
     * Read back with the summary's schema: one this Runbooks can't read is
     * left out, and the run still comes back.
     */
    plan: Schema.optionalKey(Schema.Json),
    ...SavedFiles.fields,
    written: Schema.optionalKey(SavedWritten),
  }),
  Schema.TaggedStruct("Failed", {
    error: TaskError,
    /** The outputs a run cancelled after a done one kept of that run. */
    kept: Schema.optionalKey(SavedOutputs),
    log: SavedLog,
    findings: Schema.optionalKey(Schema.Json),
    plan: Schema.optionalKey(Schema.Json),
    ...SavedFiles.fields,
    written: Schema.optionalKey(SavedWritten),
  }),
])
export type SavedRun = typeof SavedRun.Type

/**
 * A Ready credential block's login: what its provider checks again when the
 * session resumes, and what the block is Ready with when the provider
 * cannot check it (the network is down).
 */
export const SavedCredential = Schema.Struct({
  /** The provider the block named. A block that names another one now does not take it back. */
  provider: Schema.String,
  /** Where the login came from, as the Ready state showed it. */
  source: Schema.String,
  /** Who was signed in and what was selected, as the Ready state showed it. Never a secret. */
  identity: Identity,
  /**
   * What the provider's `env` gave, by name: whether it marked each one
   * sensitive, where it goes (a run's environment, the block's outputs),
   * and whether it is the path of a file the provider wrote.
   */
  values: Schema.Record(
    Schema.String,
    Schema.Struct({
      value: Schema.String,
      secret: Schema.Boolean,
      to: Schema.Array(Schema.Literals(["env", "output"])),
      file: Schema.Boolean,
    }),
  ),
})
export type SavedCredential = typeof SavedCredential.Type

/**
 * The values a person entered in place of outputs a task's `env` reads
 * (`EnterOutputs`), by the output's block, then its key, each with whether
 * it is sensitive.
 */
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

/**
 * That a person marked the block done (`MarkDone`). It holds nothing: the
 * block's state of this kind is the mark, and taking the mark off drops it.
 * Only `{}` is read. `Schema.Struct({})` takes any value that is not null,
 * so the payload is a record with no key a value could have.
 */
export const SavedMarkedDone = Schema.Record(Schema.String, Schema.Never)
export type SavedMarkedDone = typeof SavedMarkedDone.Type

export type Saved =
  | { readonly kind: "values"; readonly payload: SavedValues }
  | { readonly kind: "entered"; readonly payload: SavedEntered }
  | { readonly kind: "markedDone"; readonly payload: SavedMarkedDone }
  | { readonly kind: "run"; readonly payload: SavedRun }
  | { readonly kind: "credential"; readonly payload: SavedCredential }
  | { readonly kind: "review"; readonly payload: SavedReview }
export type SavedKind = Saved["kind"]

/** A JSON text holding `schema`'s value. */
const jsonOf = <S extends Schema.Top>(schema: S) =>
  Schema.fromJsonString(Schema.toCodecJson(schema))

const valuesJson = jsonOf(SavedValues)
const enteredJson = jsonOf(SavedEntered)
const markedDoneJson = jsonOf(SavedMarkedDone)
const runJson = jsonOf(SavedRun)
const credentialJson = jsonOf(SavedCredential)
const reviewJson = jsonOf(SavedReview)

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
    case "credential":
      return Schema.encodeSync(credentialJson)(saved.payload)
    case "review":
      return Schema.encodeSync(reviewJson)(saved.payload)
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
    default:
      return Option.none()
  }
}

// ---------------------------------------------------------------------------
// What is read back
// ---------------------------------------------------------------------------

/** One block's saved state of one kind, as read back. */
export interface SavedEvent {
  readonly block: string
  readonly kind: string
  readonly version: number
  readonly runbookHash: string
  readonly fileHashes: Readonly<Record<string, string>>
  /**
   * `Newer`: a newer Runbooks saved it, so it was not read. `Unreadable`: it
   * could not be decrypted, or is not what its kind holds.
   */
  readonly content:
    | { readonly _tag: "Read"; readonly saved: Saved }
    | { readonly _tag: "Newer" }
    | { readonly _tag: "Unreadable" }
}

/** A runbook's saved session, as read back. */
export interface SavedSession {
  readonly id: SessionId
  readonly name: string
  /** Its runbook's path. */
  readonly runbook: string
  readonly createdAt: number
  readonly usedAt: number
  /** The content hash the person trusted it for, if they did. */
  readonly trusted: Option.Option<ContentHash>
  /** The event sequence it resumes from (`SEQUENCE_RESERVE`). */
  readonly nextSequence: number
  /** When a run or a mark finished it, if one did: only `saved` gives one that did. */
  readonly finishedAt: Option.Option<number>
  /** The folder it was last launched from, if any, which it keeps when a launch names none. */
  readonly launchedFrom: Option.Option<string>
  readonly events: ReadonlyArray<SavedEvent>
}

/** A saved session's row, as the Sessions dialog lists it, without what it saved. */
export interface SavedRow {
  readonly id: SessionId
  readonly name: string
  readonly runbook: string
  readonly createdAt: number
  readonly usedAt: number
  readonly finishedAt: Option.Option<number>
}

/**
 * What the runbook's most recently used saved session leaves its next open.
 * Only that session counts: an older one, finished or not, is never resumed.
 */
export type LatestSession =
  /** It is read, and the next open resumes it. */
  | { readonly _tag: "Resumable"; readonly session: SavedSession }
  /** A run or a mark finished it, the session `name`, at `at`: the next open starts a new session. */
  | { readonly _tag: "Finished"; readonly at: number; readonly name: string }
  /** The runbook has none, or it cannot be read. */
  | { readonly _tag: "None" }

/** The block a session's own saved states are under: none, as no block's id is empty. */
const SESSION_STATES = ""

/**
 * What the person reviewed of the session's generated files, as `saved`
 * holds it: none when it saved none, or a newer Runbooks did, or it can't
 * be read. It is the files on disk's, so a changed runbook keeps it.
 */
export function savedReviewIn(saved: SavedSession): Option.Option<SavedReview> {
  for (const { block, content } of saved.events)
    if (block === SESSION_STATES && content._tag === "Read" && content.saved.kind === "review")
      return Option.some(content.saved.payload)
  return Option.none()
}

/** What a resumed session takes back, by block, and what it does not. */
export interface Resume {
  readonly values: ReadonlyMap<BlockId, SavedValues>
  readonly entered: ReadonlyMap<BlockId, SavedEntered>
  /** The blocks a person marked done (`MarkDone`). */
  readonly markedDone: ReadonlySet<BlockId>
  readonly runs: ReadonlyMap<BlockId, SavedRun>
  readonly credentials: ReadonlyMap<BlockId, SavedCredential>
  readonly resumed: Resumed
}

/**
 * The hash of each file each block names, by path, as `document` holds them.
 * A misconfigured block names none. An id is the first block's that has it:
 * a later one is a duplicateId error.
 */
export function fileHashesOf(
  document: RunbookDocument,
): ReadonlyMap<BlockId, Readonly<Record<string, string>>> {
  const seen = new Set<BlockId>()
  return new Map(
    document.blocks.flatMap((node) => {
      if (node.id === undefined || seen.has(node.id)) return []
      seen.add(node.id)
      // Each the parser named, further ones too (`runbookFilesFrom`), as the document hashed them.
      const files = node._tag === "Misconfigured" ? [] : node.files
      const hashes = files.flatMap((file) => {
        const hash = document.hash.files[file]
        return hash === undefined ? [] : [[file, hash] as const]
      })
      return [[node.id, Object.fromEntries(hashes)] as const]
    }),
  )
}

/** Whether two blocks' file hashes, by path, are the same. */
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

/**
 * What a resumed session of `document` takes back from `saved`:
 * - Form values, values entered in place of outputs, marks that a block
 *   is done, and credentials, saved by this version or an older one.
 * - A run or submit only if this version saved it, for the runbook as it
 *   is now and the files its block names as they are now.
 * - Nothing a newer version saved, nothing that cannot be read, and
 *   nothing for a block the runbook no longer has.
 *
 * Trust is not taken back here: the session checks the hash it was saved
 * with against its own (`Session.trust`). A trusted session whose content
 * changed is `RunbookChanged`, so a client can say why it asks again.
 */
export function resumeOf(document: RunbookDocument, saved: SavedSession): Resume {
  const files = fileHashesOf(document)
  const ids = new Map<string, BlockId>(
    document.blocks.flatMap((node) => (node.id === undefined ? [] : [[node.id, node.id] as const])),
  )
  const values = new Map<BlockId, SavedValues>()
  const entered = new Map<BlockId, SavedEntered>()
  const markedDone = new Set<BlockId>()
  const runs = new Map<BlockId, SavedRun>()
  const credentials = new Map<BlockId, SavedCredential>()
  const older = new Map<number, Set<BlockId>>()
  const newer = new Map<number, Set<BlockId>>()
  const changed = new Set<BlockId>()
  const unreadable = new Set<BlockId>()
  const add = (by: Map<number, Set<BlockId>>, version: number, block: BlockId) =>
    by.set(version, (by.get(version) ?? new Set<BlockId>()).add(block))

  for (const event of saved.events) {
    const block = ids.get(event.block)
    if (block === undefined) continue
    // Not taken back, so it needn't read: a run of version 1 has log lines without a time.
    if (event.kind === "run" && event.version < SAVED_SESSION_VERSION) {
      add(older, event.version, block)
      continue
    }
    const { content } = event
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
      case "review":
        // The session's own (`savedReviewIn`), never a block's.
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
    credentials,
    resumed: {
      lastUsed: DateTime.makeUnsafe(saved.usedAt),
      problems,
      ...Option.match(saved.finishedAt, {
        onNone: () => ({}),
        onSome: (at) => ({ finishedAt: DateTime.makeUnsafe(at) }),
      }),
    },
  }
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

/**
 * Where one session saves what it holds. A call the database refuses fails
 * with its `SessionDatabaseError` and saves nothing of it, so the caller
 * knows to make it again.
 */
export interface SessionSaver {
  /**
   * Saves the session's row if the database has not taken it yet: `put`
   * and `review` need it, as a state needs its session's. Nothing once it
   * has.
   */
  readonly saveRow: Effect.Effect<void, SessionDatabaseError>
  /**
   * Saves `saved` as the block's latest of its kind, with the hash of each
   * file the block names. The session's row must be saved (`saveRow`).
   */
  readonly put: (
    block: BlockId,
    saved: Saved,
    files: Readonly<Record<string, string>>,
  ) => Effect.Effect<void, SessionDatabaseError>
  /** Deletes the block's saved state of `kind`. */
  readonly drop: (block: BlockId, kind: SavedKind) => Effect.Effect<void, SessionDatabaseError>
  /** Saves which generated files the person reviewed, the session's own, in place of the last. */
  readonly review: (saved: SavedReview) => Effect.Effect<void, SessionDatabaseError>
  /** Saves that the person trusted the session for `hash`. */
  readonly trust: (hash: ContentHash) => Effect.Effect<void, SessionDatabaseError>
  /**
   * Saves that the session holds no trust. Each save of its row from now on
   * holds none, though the database refuse this one.
   */
  readonly untrust: Effect.Effect<void, SessionDatabaseError>
  /**
   * The session reloaded its runbook, whose content hash is now `hash`:
   * each state saved from now on records it.
   */
  readonly runbookChanged: (hash: ContentHash) => Effect.Effect<void>
  /**
   * Saves that a run or a mark finished the session at `at`, epoch milliseconds
   * (`TaskBlock.finishesSession`): once saved, a later call changes nothing.
   */
  readonly finish: (at: number) => Effect.Effect<void, SessionDatabaseError>
  /** Marks the session used now, as it closes, and saves the sequence a later session of it starts from. */
  readonly close: (nextSequence: number) => Effect.Effect<void, SessionDatabaseError>
  /**
   * Saves the session's new name. The caller checked that no other session
   * has it (`namesTaken`); one the database refuses all the same, as one
   * another Runbooks took at that moment, fails, and the row keeps the name
   * it saved, so its later saves still go in.
   */
  readonly rename: (name: string) => Effect.Effect<void, SessionDatabaseError>
}

export interface SessionStoreShape {
  /**
   * What the runbook's saved sessions leave its next open: the most
   * recently used one, read, unless a run or a mark finished it. Then the most
   * recently used unfinished one used since the runbook's last finish, as
   * today's app resumes (`latestUnfinishedSinceFinish`), or else when the
   * run or the mark finished it. None when it has none.
   */
  readonly latest: (runbook: string) => Effect.Effect<LatestSession>
  /**
   * Saves the session's row, used now, trusted for nothing until the session
   * saves that it is, and reserving `SEQUENCE_RESERVE` sequences from
   * `firstSequence`; and gives what saves its blocks. A row the database
   * refuses is not saved: the saver's `saveRow` tries it again.
   */
  readonly keep: (session: {
    readonly id: SessionId
    /** No other saved session's: the caller checked (`namesTaken`). */
    readonly name: string
    readonly runbook: string
    /** The runbook's content hash, which each state saved records until `runbookChanged`. */
    readonly runbookHash: ContentHash
    readonly createdAt: number
    /** The session's first event sequence. */
    readonly firstSequence: number
    /** When a run or a mark finished it, for a finished session the person resumed: it stays finished. */
    readonly finishedAt?: Option.Option<number>
    /** The folder the person launched it from, if any (`LaunchRunbook.launchedFrom`). */
    readonly launchedFrom?: Option.Option<string>
  }) => Effect.Effect<SessionSaver>
  /**
   * The sessions retention drops now: each unused for `MAX_SESSION_AGE_MILLIS`,
   * and each beyond the `MAX_KEPT_SESSIONS` most recently used, least recently
   * used first, at most `MAX_EXPIRED_PER_START`. The caller deletes their
   * folders, then `forget`s them. A row whose id is no session's has no
   * folders, and goes here.
   */
  readonly expired: Effect.Effect<ReadonlyArray<SessionId>>
  /** Deletes the session and everything it saved. */
  readonly forget: (id: SessionId) => Effect.Effect<void>
  /** Those of `names` a saved session has. None when the database can't say. */
  readonly namesTaken: (names: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>
  /**
   * Every runbook's saved sessions, the most recently used first, at most
   * `limit`, and whether more are saved. A row whose id is no session's is
   * not listed. Fails when the database can't say, which is not none: a
   * caller that took it for none would tell the person there are none.
   */
  readonly list: (
    limit: number,
  ) => Effect.Effect<
    { readonly rows: ReadonlyArray<SavedRow>; readonly more: boolean },
    SessionDatabaseError
  >
  /**
   * The saved session `id`'s row, or none when there is none. Fails when the
   * database can't say, as `list` does: a delete would take it for gone.
   */
  readonly find: (id: SessionId) => Effect.Effect<Option.Option<SavedRow>, SessionDatabaseError>
  /**
   * The saved session a launch that names no runbook resumes: the most
   * recently used of those launched from `folder`, or of all of them with
   * none. None when there is none. Fails when the database can't say, as
   * `list` does.
   */
  readonly lastLaunched: (
    folder: Option.Option<string>,
  ) => Effect.Effect<Option.Option<SavedRow>, SessionDatabaseError>
  /** The saved session `id`, read to resume, finished or not. None and failing as `find`. */
  readonly saved: (
    id: SessionId,
  ) => Effect.Effect<Option.Option<SavedSession>, SessionDatabaseError>
  /**
   * The hashes of what `runbook` held when the person chose to trust it
   * until it changes. None when they chose nothing, or it was forgotten; and
   * when the database can't say, or holds hashes it can't read, each logged:
   * what it can't read trusts nothing.
   */
  readonly rememberedTrust: (runbook: string) => Effect.Effect<Option.Option<DocumentHash>>
  /**
   * Remembers that the person trusts `runbook` while it holds `hash`, in
   * place of what was remembered of it, and forgets the runbooks chosen
   * longest ago past `MAX_REMEMBERED_RUNBOOKS`. Whether it remembered: a
   * refusal, or hashes over `MAX_REMEMBERED_HASHES_CHARS`, is logged and
   * remembers nothing.
   */
  readonly rememberTrust: (runbook: string, hash: DocumentHash) => Effect.Effect<boolean>
  /**
   * Forgets the runbook's remembered trust and the trust each of its saved
   * sessions holds, so the next session that opens on it asks. Fails when
   * the database refuses, and forgets neither.
   */
  readonly forgetTrust: (runbook: string) => Effect.Effect<void, SessionDatabaseError>
}

/** A session id the engine made: a UUID, so it names a folder and nothing outside it. */
const SAVED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const decodeSessionId = Schema.decodeUnknownOption(SessionId)
const sessionIdOf = (id: string): Option.Option<SessionId> =>
  SAVED_ID.test(id) ? decodeSessionId(id) : Option.none()
const decodeContentHash = Schema.decodeUnknownOption(ContentHash)
const hashesJson = jsonOf(DocumentHash)
const encodeHashes = Schema.encodeSync(hashesJson)
const decodeHashes = Schema.decodeUnknownOption(hashesJson)

/** What the store could not do, and why, as a sentence. */
export const problemOf = (error: SessionDatabaseError): string =>
  `The session store could not ${error.action}: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`

/** Logs what the store could not do, and why, as a warning: where each refused save or read ends. */
export const logStoreError = (error: SessionDatabaseError) => Effect.logWarning(problemOf(error))

/**
 * What the session says while the database refuses its saves
 * (`SessionView.notSaved`): that it is not being saved, what the store
 * could not do and why, and what that means for the person.
 */
export const notSavedOf = (error: SessionDatabaseError): NotSaved => ({
  message: `This session is not being saved. ${problemOf(error)}. Runbooks tries again at the session's next change; until then, opening this runbook again brings it back as it was last saved.`,
})

/**
 * The database's failure to answer `list`, `find` or `saved`, as the
 * protocol's error that says what the store could not do, and why: a
 * command's caller is told the database could not say, never given none
 * for it.
 */
export const sessionsUnreadable = (error: SessionDatabaseError): SessionsUnreadable =>
  new SessionsUnreadable({ message: problemOf(error) })

const make = Effect.gen(function* () {
  const db = yield* SessionDatabase
  const cipher = yield* SessionCipher
  /** Warned once per run that nothing is saved encrypted. */
  let warnedUnencrypted = false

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

  /** The unfinished session `row`, read. */
  const resume = (row: SessionRow) =>
    Effect.gen(function* () {
      const id = sessionIdOf(row.id)
      if (Option.isNone(id)) return NONE
      const events = yield* Effect.forEach(yield* db.events(row.id), readEvent)
      const session: SavedSession = {
        id: id.value,
        name: row.name,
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
      // A finished session is the most recently used when it closed, or was
      // opened again, after another opened: that one is still in progress.
      const since = yield* db.latestUnfinishedSinceFinish(runbook)
      if (Option.isSome(since)) return yield* resume(since.value)
      // Its events are not read: nothing of a finished session is resumed.
      return {
        _tag: "Finished",
        at: row.value.finishedAt.value,
        name: row.value.name,
      } satisfies LatestSession
    }).pipe(Effect.catch((error) => Effect.as(logStoreError(error), NONE)))

  const keep: SessionStoreShape["keep"] = ({
    id,
    name,
    runbook,
    runbookHash,
    createdAt,
    firstSequence,
    finishedAt = Option.none(),
    launchedFrom = Option.none(),
  }) =>
    Effect.gen(function* () {
      /** The row as the database last took it; until it takes one, the row to save first. */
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
      /** Whether the database holds the session's row, which each saved state needs. */
      let rowSaved = false
      const rowWrites = yield* Semaphore.make(1)
      /**
       * Saves the row `change` makes of the row saved, and takes it as the
       * row once the database has. One at a time, so no change is made of a
       * row another is replacing.
       */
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
      // The session opens all the same. Its first save tries the row again, and says why it fails.
      yield* Effect.ignore(changeRow((first) => first))
      let currentHash = runbookHash

      // A block's, or the session's own under `SESSION_STATES`.
      const drop = (block: string, kind: SavedKind) => db.deleteEvent(id, block, kind)

      const put = (block: string, saved: Saved, files: Readonly<Record<string, string>>) =>
        Effect.gen(function* () {
          const json = encodePayload(saved)
          if (json.length > MAX_SAVED_PAYLOAD_CHARS) {
            const whose = block === SESSION_STATES ? "The session" : `${block}'s`
            yield* Effect.logWarning(
              `${whose} ${saved.kind} was not saved: its ${json.length} characters are over the ${MAX_SAVED_PAYLOAD_CHARS} a saved state may hold.`,
            )
            // What it replaces is no longer what the block holds.
            return yield* drop(block, saved.kind)
          }
          const payload = yield* cipher.encrypt(Redacted.make(json))
          if (Option.isNone(payload)) {
            if (!warnedUnencrypted) {
              warnedUnencrypted = true
              yield* Effect.logWarning(
                "This system offers no encryption now, so sessions are saved without their values, runs or credentials.",
              )
            }
            return yield* drop(block, saved.kind)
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
        })

      return {
        saveRow: Effect.suspend(() => (rowSaved ? Effect.void : changeRow((unsaved) => unsaved))),
        put,
        drop,
        review: (saved) => put(SESSION_STATES, { kind: "review", payload: saved }, {}),
        trust: (hash) => changeRow((saved) => ({ ...saved, trusted: Option.some(hash) })),
        untrust: rowWrites.withPermit(
          Effect.suspend(() => {
            row = { ...row, trusted: Option.none() }
            // A row not saved yet goes in as it is now, untrusted, with the session's next save.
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
        close: (nextSequence) =>
          Effect.flatMap(Clock.currentTimeMillis, (usedAt) =>
            changeRow((saved) => ({ ...saved, usedAt, nextSequence })),
          ),
        rename: (next) => changeRow((saved) => ({ ...saved, name: next })),
      } satisfies SessionSaver
    })

  const forget = (id: string) => db.deleteSession(id).pipe(Effect.catch(logStoreError))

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
    Option.map(sessionIdOf(row.id), (id) => ({
      id,
      name: row.name,
      runbook: row.runbook,
      createdAt: row.createdAt,
      usedAt: row.usedAt,
      finishedAt: row.finishedAt,
    }))

  const list: SessionStoreShape["list"] = (limit) =>
    db.recent(limit + 1).pipe(
      Effect.map((rows) => ({
        // A row the engine did not make takes a place in the page, and may hide one past it.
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
    keep,
    expired,
    forget,
    namesTaken,
    list,
    find,
    lastLaunched,
    saved,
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

/**
 * A session store that keeps nothing: every session is new, and none
 * outlives the engine. `runbooks test` runs on it, so no test resumes a
 * session or leaves one for the app to resume.
 */
export const NoSavedSessions: Layer.Layer<SessionStore> = Layer.succeed(SessionStore, {
  latest: () => Effect.succeed({ _tag: "None" }),
  keep: () =>
    Effect.succeed({
      saveRow: Effect.void,
      put: () => Effect.void,
      drop: () => Effect.void,
      review: () => Effect.void,
      trust: () => Effect.void,
      untrust: Effect.void,
      runbookChanged: () => Effect.void,
      finish: () => Effect.void,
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
  rememberedTrust: () => Effect.succeedNone,
  // Nothing outlives the engine: trust is the session's alone.
  rememberTrust: () => Effect.succeed(false),
  forgetTrust: () => Effect.void,
})
