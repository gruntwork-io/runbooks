import { Effect, FiberSet, type Queue, type Scope, Semaphore } from "effect"
import { isRunbookFile } from "@runbooks/core/document/runbookFile"
import { RecentSessions } from "@runbooks/core/domain/system/recentSessions"
import { errorMessage } from "@runbooks/core/errors/message"
import { isContainedIn } from "@runbooks/core/path-validation"
import {
  type EngineClient,
  markedOneLine,
  type SavedSessionSummary,
  shownSession,
} from "@runbooks/core/protocol"
import { type Launch, waitToOpen } from "../launch.ts"
import type { StopQuestion } from "../system/stopQuestion.ts"

export interface RecentChanges {
  readonly service: RecentSessions["Service"]
  readonly onChange: (listener: () => void) => () => void
}

export function makeRecentChanges(
  addRecentDocument: (runbook: string) => void,
  log: (line: string) => void,
  clones: string,
): RecentChanges {
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of listeners) listener()
  }
  return {
    service: RecentSessions.of({
      opened: (runbook) =>
        Effect.sync(() => {
          if (isRunbookFile(runbook) && !isContainedIn(runbook, clones)) {
            try {
              addRecentDocument(runbook)
            } catch (error) {
              log(
                `Runbooks could not add ${markedOneLine(runbook)} to the system's recent documents: ${String(error)}`,
              )
            }
          }
          notify()
        }),
      changed: Effect.sync(notify),
    }),
    onChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export interface ListedForMenu {
  readonly shown: Promise<void>
  readonly recents: Pick<RecentChanges, "onChange">
  readonly listed: (sessions: ReadonlyArray<SavedSessionSummary>) => void
  readonly log: (line: string) => void
}

/** Lists without titles until the window is shown: reading them may stop on a keychain prompt. */
export const keepRecentSessionsListed = (
  client: EngineClient,
  { shown, recents, listed, log }: ListedForMenu,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntimePromise()
    const oneAtATime = yield* Semaphore.make(1)
    let details = false
    const refresh = oneAtATime.withPermits(1)(
      Effect.suspend(() => client.ListSavedSessions(details ? { details } : {})).pipe(
        Effect.flatMap(({ sessions }) => Effect.sync(() => listed(sessions))),
        Effect.catch((error) =>
          Effect.sync(() =>
            log(`Runbooks could not list the recent sessions for its menu: ${errorMessage(error)}`),
          ),
        ),
      ),
    )
    yield* Effect.acquireRelease(
      Effect.sync(() => recents.onChange(() => void run(refresh))),
      (stop) => Effect.sync(stop),
    )
    void run(refresh)
    void run(
      Effect.promise(() => shown).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            details = true
            return refresh
          }),
        ),
      ),
    )
  })

export interface OpenRecentOptions {
  readonly stopQuestion: StopQuestion
  readonly later: Queue.Enqueue<Launch>
  readonly log: (line: string) => void
}

const maySwitch = (client: EngineClient, stopQuestion: StopQuestion) =>
  client.ListSessions().pipe(
    Effect.map(shownSession),
    Effect.matchEffect({
      onFailure: () => stopQuestion.mayStop(client, "switch"),
      onSuccess: (shown) =>
        shown === undefined
          ? Effect.succeed(true)
          : stopQuestion.mayStop(client, "switch", shown.session),
    }),
  )

export const openRecentSession = (
  client: EngineClient,
  target: Pick<SavedSessionSummary, "session" | "name" | "path">,
  { stopQuestion, later, log }: OpenRecentOptions,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!(yield* maySwitch(client, stopQuestion))) return
    waitToOpen(
      later,
      {
        session: { id: target.session, name: target.name, path: target.path },
        startedIn: undefined,
        inPlace: true,
      },
      log,
    )
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() =>
        log(`Runbooks could not open ${markedOneLine(target.name)}: ${errorMessage(error)}`),
      ),
    ),
  )
