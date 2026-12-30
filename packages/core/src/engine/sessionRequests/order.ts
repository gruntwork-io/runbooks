import type { BlockId } from "@runbooks/blocks-core/contract"
import { Clock, Deferred, Effect, Fiber, Function, Option, PubSub } from "effect"
import { LIMITS } from "../../limits.ts"
import type { Approval, CancelResult, Origin, RunResult, UnknownSession } from "../protocol.ts"
import type { PressedSubmit, Session, Slot, StopAsked } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import type { NewWaits } from "./newWaits.ts"
import type { OpenRequests } from "./requests.ts"

type RequestKind = "entry" | "submit" | "run" | "signIn" | "cancel" | "reset" | "keep" | "list"

function runKindOf(blockClass: Slot["node"]["class"] | undefined): RequestKind {
  switch (blockClass) {
    case "form":
      return "submit"
    case "display":
    case "task":
    case "credential":
    case undefined:
      return "run"
  }
}

function approvalKindOf(action: Approval["action"]): RequestKind {
  switch (action) {
    case "run":
    case "cancel":
    case "reset":
      return action
    case "Confirm":
    case "SignIn":
    case "ChooseTarget":
    case "ChangeTarget":
    case "Switch":
    case "SignInTo":
    case "SignOut":
      return "signIn"
  }
}

function waitOf(
  before: RequestKind,
  later: RequestKind,
  same: boolean,
): "sent" | "answered" | undefined {
  const runs = later === "run" || later === "submit"
  switch (before) {
    case "entry":
      if (runs) return "sent"
      if (later === "cancel" || later === "reset") return same ? "sent" : undefined
      if (later === "entry") return same ? "answered" : undefined
      return "answered"
    case "submit":
      if (same || runs || later === "entry") return "sent"
      return later === "cancel" || later === "reset" ? undefined : "answered"
    case "run":
      return same || later === "entry" || later === "signIn" ? "sent" : undefined
    case "signIn":
      return same || later === "entry" || runs ? "sent" : undefined
    case "cancel":
    case "reset":
    case "keep":
      return same ? "sent" : undefined
    case "list":
      return undefined
    default:
      return Function.absurd(before)
  }
}

const stricter = (one: ReturnType<typeof waitOf>, other: ReturnType<typeof waitOf>) =>
  one === "answered" || other === undefined ? one : other

interface Arrived {
  readonly block: BlockId | undefined
  readonly kind: RequestKind
  readonly submit: PressedSubmit | undefined
  readonly sent: Deferred.Deferred<void>
  readonly answered: Deferred.Deferred<void>
  next: boolean
  drop: ((action: StopAsked["action"]) => void) | undefined
}

interface Arriving<A> {
  readonly block: BlockId | undefined
  readonly kind: RequestKind
  readonly enters?: boolean
  readonly looks?: boolean
  readonly dropped?: ((action: StopAsked["action"]) => A) | undefined
}

interface Turn {
  readonly dropped: boolean
  readonly pressed: PressedSubmit | undefined
  readonly follows: ReadonlyArray<PressedSubmit>
}

const AT_ONCE: Turn = { dropped: false, pressed: undefined, follows: [] }

const stopped = (
  action: StopAsked["action"],
): Extract<RunResult, { readonly _tag: "Refused" }> => ({
  _tag: "Refused",
  reason: { _tag: "Stopped", action },
})

export interface RequestsInOrder {
  readonly ordered: (session: Session) => Session
}

interface OrderHost
  extends
    Pick<RequestsHost, "runbook" | "notClosing" | "stillRendering" | "credentials">,
    Pick<RequestsHost, "startingOver" | "changed">,
    Pick<OpenRequests, "approvalsAsked">,
    Pick<NewWaits, "pressedSubmit"> {}

export const makeRequestOrder = (host: OrderHost): RequestsInOrder => {
  const { runbook, notClosing, stillRendering, credentials, startingOver, changed } = host
  const { approvalsAsked, pressedSubmit } = host
  const open = new Set<Arrived>()
  let entered = Number.NEGATIVE_INFINITY

  const slotOf = (block: BlockId) => runbook().slots.find(({ id }) => id === block)

  // A sign-in that waits for another step's run is not looking: no short wait ends that.
  const looking = (block: BlockId): boolean => {
    const slot = slotOf(block)
    return (
      slot !== undefined &&
      runbook().credentialSlotAt.has(slot.index) &&
      (startingOver.has(block) ||
        stillRendering(slot) !== undefined ||
        (credentials.stateOf(slot.index)?._tag === "Detecting" &&
          credentials.waitingFor(slot.index) === undefined))
    )
  }

  const lookEnds = (block: BlockId, millis: number): Effect.Effect<void> =>
    Effect.scoped(
      Effect.gen(function* () {
        const wake = yield* PubSub.subscribe(changed)
        while (looking(block)) yield* PubSub.take(wake)
      }),
    ).pipe(Effect.timeoutOption(millis), Effect.asVoid)

  const waitsFor = ({ block, kind, enters }: Arriving<unknown>) => {
    const waits: Array<Deferred.Deferred<void>> = []
    for (const before of open) {
      const same = before.block === block
      const asKind = waitOf(before.kind, kind, same)
      const asked = enters === true ? stricter(waitOf(before.kind, "entry", same), asKind) : asKind
      const until = asked ?? (before.next ? "sent" : undefined)
      if (until !== undefined && !Deferred.isDoneUnsafe(before[until])) waits.push(before[until])
    }
    return waits
  }

  /** The last open Submit of each other form. */
  const openSubmits = (block: BlockId | undefined): ReadonlyArray<PressedSubmit> => {
    const last = new Map<BlockId, PressedSubmit>()
    for (const { submit } of open)
      if (submit !== undefined && submit.form !== block) last.set(submit.form, submit)
    return Array.from(last.values())
  }

  const inOrder = <A, E>(
    origin: Origin,
    arriving: Arriving<A>,
    request: (turn: Turn) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | UnknownSession> => {
    if (origin === "agent") return request(AT_ONCE)
    return Clock.clockWith((clock) => {
      const { block, kind, dropped } = arriving
      const look = (): Effect.Effect<void> | undefined => {
        if (arriving.looks !== true || block === undefined) return undefined
        const since = Math.max(0, clock.currentTimeMillisUnsafe() - entered)
        const left = LIMITS.maxLookWaitMillis - since
        return left > 0 && looking(block) ? lookEnds(block, left) : undefined
      }
      const stops = kind === "cancel" || kind === "reset" ? kind : undefined
      let drops = false
      if (stops !== undefined)
        for (const one of open) {
          if (one.block !== block || one.drop === undefined) continue
          open.delete(one)
          one.drop(stops)
          drops = true
        }
      const waits = waitsFor(arriving)
      const pressed =
        kind === "submit" && block !== undefined ? pressedSubmit(block, "person") : undefined
      const follows = kind === "run" || kind === "submit" ? openSubmits(block) : []
      const mine: Arrived = {
        block,
        kind,
        submit: pressed,
        sent: Deferred.makeUnsafe(),
        answered: Deferred.makeUnsafe(),
        next: false,
        drop: undefined,
      }
      open.add(mine)
      const endSubmit = () => {
        if (pressed !== undefined) Deferred.doneUnsafe(pressed.ended, Effect.void)
      }
      const cut = Deferred.makeUnsafe<void>()
      let kept: Option.Option<A> = Option.none()
      if (dropped !== undefined && waits.length > 0)
        mine.drop = (action) => {
          mine.drop = undefined
          kept = Option.some(dropped(action))
          endSubmit()
          Deferred.doneUnsafe(cut, Effect.void)
        }
      const go = Effect.suspend((): Effect.Effect<A, E> => {
        if (Option.isSome(kept)) return Effect.succeed(kept.value)
        mine.drop = undefined
        const handled = request({ dropped: drops, pressed, follows })
        return Effect.forkChild(handled, { startImmediately: true }).pipe(
          Effect.tap(() => Deferred.succeed(mine.sent, undefined)),
          Effect.flatMap((handling) =>
            Fiber.join(handling).pipe(Effect.onInterrupt(() => Fiber.interrupt(handling))),
          ),
        )
      })
      // A turn after its waits, so a client that went away interrupts it before it starts.
      const free = Effect.forEach(waits, (wait) => Deferred.await(wait), { discard: true }).pipe(
        Effect.andThen(Effect.suspend(() => look() ?? Effect.void)),
        Effect.andThen(
          Effect.suspend(() => {
            mine.next = true
            return Effect.yieldNow
          }),
        ),
      )
      const waited = mine.drop === undefined ? free : Effect.raceFirst(free, Deferred.await(cut))
      const stillOpen = Effect.suspend(() => (Option.isNone(kept) ? notClosing : Effect.void))
      const turn =
        waits.length === 0 && look() === undefined
          ? go
          : waited.pipe(Effect.andThen(stillOpen), Effect.andThen(go))
      return turn.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            open.delete(mine)
            endSubmit()
            if (kind === "entry" || kind === "submit") entered = clock.currentTimeMillisUnsafe()
            Deferred.doneUnsafe(mine.sent, Effect.void)
            Deferred.doneUnsafe(mine.answered, Effect.void)
          }),
        ),
      )
    })
  }

  const ordered = (session: Session): Session => ({
    ...session,
    setValues: (block, values, origin, parts) =>
      inOrder(origin, { block, kind: "entry" }, () =>
        session.setValues(block, values, origin, parts),
      ),
    enterOutputs: (block, outputs) =>
      inOrder("person", { block, kind: "entry" }, () => session.enterOutputs(block, outputs)),
    markDone: (block, done) =>
      inOrder("person", { block, kind: "entry" }, () => session.markDone(block, done)),
    tick: (tick, ticked) =>
      inOrder("person", { block: undefined, kind: "entry" }, () => session.tick(tick, ticked)),
    suggest: (block, ask) =>
      inOrder("person", { block, kind: "list" }, () => session.suggest(block, ask)),
    runBlock: (block, origin, nextRun, answer, nextFiles, accepting, order = {}) =>
      inOrder(
        origin,
        {
          block,
          kind: runKindOf(slotOf(block)?.node.class),
          enters: order.values !== undefined,
          dropped: stopped,
        },
        ({ pressed, follows }) =>
          session.runBlock(block, origin, nextRun, answer, nextFiles, accepting, {
            ...order,
            pressed,
            follows,
          }),
      ),
    acceptNextFiles: (block, version, files) =>
      inOrder("person", { block, kind: "run", dropped: stopped }, ({ follows }) =>
        session.acceptNextFiles(block, version, files, follows),
      ),
    keepNextFiles: (block, version, files) =>
      inOrder("person", { block, kind: "keep" }, () =>
        session.keepNextFiles(block, version, files),
      ),
    cancelBlock: (block, origin, subject) =>
      inOrder(origin, { block, kind: "cancel" }, ({ dropped }) =>
        Effect.map(session.cancelBlock(block, origin, subject), (answer): CancelResult =>
          dropped && (answer === "notRunning" || answer === "notAsked") ? "cancelled" : answer,
        ),
      ),
    resetBlock: (block, origin) =>
      inOrder(origin, { block, kind: "reset" }, () => session.resetBlock(block, origin)),
    actOnCredential: (block, action, origin) =>
      inOrder(origin, { block, kind: "signIn", looks: action._tag === "SignIn" }, () =>
        session.actOnCredential(block, action, origin),
      ),
    resolveApproval: (approval, approve) => {
      const resolve = (follows?: ReadonlyArray<PressedSubmit>) =>
        session.resolveApproval(approval, approve, follows)
      const asked = approve
        ? approvalsAsked().find((one) => one.approval.approval === approval)
        : undefined
      if (asked === undefined) return resolve()
      const kind = approvalKindOf(asked.approval.action)
      const dropped = kind === "run" ? stopped : undefined
      return inOrder("person", { block: asked.slot.id, kind, dropped }, ({ follows }) =>
        resolve(follows),
      )
    },
  })

  return { ordered }
}
