import { ifClass } from "@runbooks/blocks-core/contract"
import { Effect, Exit, Function, Option, Scope } from "effect"
import { Forbidden, type NextRunVersion, type Origin } from "../protocol.ts"
import type { PressedSubmit, Session, Slot, WaitingRun } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import type { Asked } from "./asked.ts"
import { type Asks, OPENED_BY_AGENT } from "./asks.ts"
import type { NewWaits } from "./newWaits.ts"
import type { Presses } from "./presses.ts"
import { offeredBy, personOnly, questionVerdict, repliesOnly } from "./question.ts"
import { refusalOf, type Refusals } from "./refusals.ts"
import type { OpenRequests } from "./requests.ts"
import type { Waits } from "./waits.ts"

interface RunCommandsHost
  extends
    Pick<RequestsHost, "options" | "lock" | "notClosing" | "takenNow" | "byId" | "formOrTaskSlot">,
    Pick<RequestsHost, "recordAt" | "trustedRunner" | "update" | "submitForm" | "enterValues">,
    Pick<RequestsHost, "nextFilesFor" | "takeKept" | "acceptsOf" | "failedCheck">,
    Pick<RequestsHost, "canRunAs" | "unsubmittedFor" | "reviewFor" | "runReadsOf" | "start">,
    Pick<OpenRequests, "askingOf">,
    Pick<Waits, "isLive" | "isStopped" | "stoppedRun" | "lostRefusal" | "release">,
    Pick<Presses, "asPressed">,
    NewWaits,
    Pick<Asked, "runAsked" | "moveStop">,
    Pick<Asks, "asksApproval" | "questionMet" | "ask" | "askQuestion" | "takenBy">,
    Pick<Asks, "personAsked" | "withdrawAsking">,
    Omit<Refusals, "actRefusal"> {
  readonly waitingRuns: ReadonlySet<WaitingRun>
}

export type RunCommands = Pick<Session, "runBlock" | "acceptNextFiles">

const markRefused = (submit: PressedSubmit | undefined): void => {
  if (submit !== undefined) submit.refused = true
}

export const makeRunCommands = (host: RunCommandsHost): RunCommands => {
  const { options, lock, notClosing, takenNow, byId, formOrTaskSlot } = host
  const { recordAt, trustedRunner, update, submitForm, enterValues } = host
  const { nextFilesFor, takeKept, acceptsOf, failedCheck } = host
  const { canRunAs, unsubmittedFor, reviewFor, runReadsOf, start } = host
  const { askingOf, takenBy, waitingRuns, isLive, isStopped, stoppedRun, lostRefusal, release } =
    host
  const { asPressed, waitingRun, beginWait, runAsked, moveStop } = host
  const { asksApproval, questionMet, ask, askQuestion, personAsked, withdrawAsking } = host
  const { overwritesEdit, nextRunChanged, runRefusal, startRefusal, changedSincePress } = host

  const earlierSubmits = (wait: WaitingRun): ReadonlyArray<WaitingRun> => {
    const waiting = Array.from(waitingRuns)
    return waiting
      .slice(0, waiting.indexOf(wait))
      .filter((other) => other.block === wait.block && other.submit !== undefined && isLive(other))
  }

  const submit = (
    slot: Slot,
    origin: Origin,
    nextRunVersion: NextRunVersion | undefined,
    wait: WaitingRun,
  ) =>
    Effect.gen(function* () {
      if (wait.second) return { _tag: "Submitted" } as const
      const unmet = asPressed(
        wait,
        () =>
          refusalOf(canRunAs(slot, {})) ??
          unsubmittedFor(slot, origin) ??
          reviewFor(slot, origin) ??
          nextRunChanged(slot, nextRunVersion),
      )
      const reason =
        unmet?._tag !== "Misconfigured" &&
        wait.values !== undefined &&
        changedSincePress(slot, wait.values)
          ? ({ _tag: "ValueChanged" } as const)
          : unmet
      if (reason !== undefined) return { _tag: "Refused", reason } as const
      yield* update(() => {
        const { form } = recordAt(slot.index)
        if (form === undefined) return
        const held = form.submit
        const overtaken = earlierSubmits(wait)
        // An agent's submit over a person's leaves the form theirs.
        const by =
          origin === "agent" && held.state === "submitted" && held.by !== "agent"
            ? held.by
            : (overtaken.find((other) => other.origin === "person")?.origin ?? origin)
        submitForm(slot.index, wait.values?.entries ?? form.now, by)
        for (const other of overtaken) {
          other.second = true
          if (other.submit !== undefined) other.submit.wentThrough = true
          moveStop(slot, other)
        }
        if (wait.submit !== undefined) wait.submit.wentThrough = true
        moveStop(slot, wait)
      }, origin)
      return { _tag: "Submitted" } as const
    })

  const runBlock: Session["runBlock"] = (
    block,
    origin,
    nextRunVersion,
    answer,
    nextFilesVersion,
    accepting,
    order = {},
  ) =>
    Effect.gen(function* () {
      const forbidsChoice = (slot: Slot) =>
        origin === "agent" && answer !== undefined && personOnly(slot, answer.choice)
          ? Effect.fail(new Forbidden({ command: "RunBlock", origin, reason: "personOnlyChoice" }))
          : Effect.void
      const decide = (wait: WaitingRun) =>
        Effect.gen(function* () {
          yield* notClosing
          const ended = yield* stoppedRun(wait)
          if (ended !== undefined) return ended
          // Read again: the settings may have changed during the wait.
          yield* takenNow({ _tag: "RunBlock" })
          const asks = yield* asksApproval(origin, "RunBlock")
          const slot = yield* formOrTaskSlot(block)
          yield* forbidsChoice(slot)
          const lost = wait.submit !== undefined && wait.second ? undefined : lostRefusal(wait)
          if (lost !== undefined) return { _tag: "Refused", reason: lost } as const
          if (ifClass(slot.node, "form") !== undefined)
            return answer === undefined
              ? yield* submit(slot, origin, nextRunVersion, wait)
              : ({ _tag: "Refused", reason: { _tag: "NotOffered", offered: [] } } as const)
          if (Option.isNone(slot.runnable))
            return { _tag: "Refused", reason: { _tag: "Misconfigured" } } as const
          const runnable = slot.runnable.value
          const offered = offeredBy(runnable)
          if (answer !== undefined && !offered.includes(answer.choice))
            return { _tag: "Refused", reason: { _tag: "NotOffered", offered } } as const
          if (answer !== undefined && "ahead" in answer && repliesOnly(slot, answer.choice))
            return { _tag: "Refused", reason: { _tag: "ReplyOnly" } } as const
          const reason = runRefusal(slot, origin, nextRunVersion, wait)
          if (reason !== undefined) return { _tag: "Refused", reason } as const
          const files = yield* nextFilesFor(slot, origin, nextFilesVersion)
          if (files?._tag === "Changed")
            return { _tag: "Refused", reason: { _tag: "NextFilesChanged" } } as const
          if (files !== undefined && accepting !== undefined) {
            const { writes, removed } = files.kept.read
            const writing = [...writes, ...removed]
            if ([...accepting].some((at) => !writing.includes(at)))
              return {
                _tag: "Refused",
                reason: { _tag: "NotOffered", offered: writing },
              } as const
          }
          if (origin === "agent" && !asks && files !== undefined && overwritesEdit(files.kept))
            return { _tag: "Refused", reason: { _tag: "OutputChanged" } } as const
          const asked = runAsked(slot, runnable, answer, files?.kept.version)
          // What answers a question or an approval is a press of its own, which these hold.
          const unsubmitted = unsubmittedFor(slot, origin)
          const heldBack =
            unsubmitted === undefined
              ? undefined
              : ({ _tag: "Refused", reason: unsubmitted } as const)
          const runner = trustedRunner()
          if (runner !== undefined) {
            const verdict = questionVerdict(
              yield* questionMet(slot, runnable, runner),
              answer,
              takenBy(askingOf(slot.id)),
            )
            switch (verdict._tag) {
              case "TooLong": {
                if (asks)
                  return (
                    heldBack ??
                    (yield* ask(slot, "run", {
                      ...asked,
                      answer: undefined,
                      fails: verdict.fails,
                    }))
                  )
                const untaken = startRefusal(slot, runnable, wait.asked)
                if (untaken !== undefined) return { _tag: "Refused", reason: untaken } as const
                return yield* start(
                  slot,
                  runnable,
                  undefined,
                  verdict.fails,
                  undefined,
                  origin,
                  runReadsOf(slot, runnable),
                  wait,
                )
              }
              case "Ask":
                return heldBack ?? (yield* askQuestion(slot, verdict.met, origin, asked))
              case "NotOffered":
                return {
                  _tag: "Refused",
                  reason: { _tag: "NotOffered", offered: verdict.offered },
                } as const
              case "Unchecked":
                return { _tag: "Refused", reason: { _tag: "QuestionUnchecked" } } as const
              case "Gone":
                // The person's own answer is what tells them that theirs is gone.
                if (!(asks && personAsked(slot))) yield* withdrawAsking(slot)
                return { _tag: "Refused", reason: { _tag: "QuestionGone" } } as const
              case "Clear":
                break
              default:
                Function.absurd(verdict)
            }
          }
          if (asks) return heldBack ?? (yield* ask(slot, "run", asked))
          const policy = yield* options.editedFiles
          const late = startRefusal(slot, runnable, wait.asked, files?.kept)
          if (late !== undefined) return { _tag: "Refused", reason: late } as const
          if (files !== undefined) takeKept(slot.index, files.kept)
          return yield* start(
            slot,
            runnable,
            answer?.choice,
            files === undefined ? failedCheck(slot) : undefined,
            files === undefined ? undefined : acceptsOf(slot.index, files.kept, policy, accepting),
            origin,
            runReadsOf(slot, runnable),
            wait,
          ).pipe(
            Effect.onExit((exit) =>
              files === undefined || Exit.isSuccess(exit)
                ? Effect.void
                : Scope.close(files.kept.scope, Exit.void),
            ),
          )
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (result._tag === "Refused" && !isStopped(wait)) markRefused(wait.submit)
            }),
          ),
          Effect.ensuring(release(wait)),
        )
      // In the lock, as requests take it in the order they arrive: a stop sent after this run
      // finds its wait, and one sent before it never does.
      const entered = yield* lock.withPermit(
        Effect.gen(function* () {
          yield* takenNow({ _tag: "RunBlock" })
          const asks = yield* asksApproval(origin, "RunBlock")
          const named = yield* byId(block)
          yield* forbidsChoice(named)
          if (asks && options.opener === "agent" && Option.isSome(named.runnable))
            return { answered: OPENED_BY_AGENT }
          if (origin === "person" && order.values !== undefined) {
            const slot = yield* formOrTaskSlot(block)
            const { rejected } = (yield* enterValues(slot, order.values, origin)).result
            if (Object.keys(rejected).length > 0) {
              markRefused(order.pressed)
              return {
                answered: {
                  _tag: "Refused",
                  reason: { _tag: "ValuesRejected", rejected },
                } as const,
              }
            }
          }
          const wait = yield* waitingRun(named, origin, !asks, order)
          const waiting = yield* beginWait(wait)
          return waiting === undefined ? { answered: yield* decide(wait) } : { wait, waiting }
        }),
      )
      if (entered.waiting === undefined) return entered.answered
      yield* entered.waiting
      return yield* lock.withPermit(decide(entered.wait))
    }).pipe(Effect.scoped)

  const acceptNextFiles: Session["acceptNextFiles"] = (block, nextFilesVersion, files, follows) =>
    runBlock(block, "person", undefined, undefined, nextFilesVersion, new Set(files), {
      follows,
    })

  return { runBlock, acceptNextFiles }
}
