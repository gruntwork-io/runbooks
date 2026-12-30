import { Array as Arr, Function } from "effect"
import { CredentialAction, type CredentialState } from "../../credential/lifecycle.ts"
import { linkedFieldsOf } from "../form.ts"
import { comparableLinked } from "../linked.ts"
import type { ActResult, CanRun, NextRunVersion, Origin, Refusal } from "../protocol.ts"
import type { KeptRender, Runnable, RunPress, Slot, SubmitPress, WaitingRun } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"
import type { Presses } from "./presses.ts"

export const movesReadyTarget = (
  action: CredentialAction,
  state: CredentialState | undefined,
): boolean =>
  state?._tag === "Ready" &&
  (action._tag === "ChangeTarget" ||
    action._tag === "Switch" ||
    action._tag === "ChooseTarget" ||
    action._tag === "SignInTo")

export const refusalOf = (canRun: CanRun): Refusal | undefined => {
  switch (canRun._tag) {
    case "Ready":
      return undefined
    case "Running":
    case "Starting":
      return { _tag: "AlreadyRunning" }
    case "Blocked":
    case "NeedsInput":
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
      return canRun
    default:
      return Function.absurd(canRun)
  }
}

interface RefusalsHost
  extends
    Pick<RequestsHost, "documentsTaken" | "records" | "credentials" | "canRunAs">,
    Pick<RequestsHost, "readMissing" | "inOnePass" | "readingAs" | "formSourcesOf">,
    Pick<RequestsHost, "stillRendering" | "unsubmittedReadBy" | "unsubmittedFor" | "reviewFor">,
    Pick<RequestsHost, "blockersOf" | "usersRunning" | "waitsOf" | "asRefused">,
    Pick<Presses, "submittedForms" | "readsKeyOf" | "usesKeyOf"> {}

export interface Refusals {
  readonly overwritesEdit: (kept: KeptRender) => boolean
  readonly nextRunChanged: (slot: Slot, version: NextRunVersion | undefined) => Refusal | undefined
  readonly runRefusal: (
    slot: Slot,
    origin: Origin,
    nextRunVersion: NextRunVersion | undefined,
    wait: WaitingRun | undefined,
  ) => Refusal | undefined
  readonly actRefusal: (
    slot: Slot,
    action: CredentialAction,
    origin: Origin,
  ) => ActResult | undefined
  readonly startRefusal: (
    slot: Slot,
    runnable: Runnable,
    press: RunPress | undefined,
    kept?: KeptRender,
  ) => Refusal | undefined
  readonly changedSincePress: (slot: Slot, press: SubmitPress) => boolean
}

export const makeRefusals = (host: RefusalsHost): Refusals => {
  const { documentsTaken, records, credentials, readMissing, canRunAs } = host
  const { inOnePass, readingAs, formSourcesOf, stillRendering } = host
  const { unsubmittedReadBy, unsubmittedFor, reviewFor, blockersOf, usersRunning } = host
  const { waitsOf, asRefused, submittedForms, readsKeyOf, usesKeyOf } = host

  const overwritesEdit = (kept: KeptRender): boolean => kept.read.edited.length > 0

  const nextRunChanged = (slot: Slot, version: NextRunVersion | undefined): Refusal | undefined =>
    version === undefined || records.get(slot.index)?.nextRun?.version === version
      ? undefined
      : { _tag: "NextRunChanged" }

  const runRefusal = (
    slot: Slot,
    origin: Origin,
    nextRunVersion: NextRunVersion | undefined,
    wait: WaitingRun | undefined,
  ): Refusal | undefined => {
    const pressed = wait?.unsubmitted ?? unsubmittedReadBy(slot)
    if (wait?.second) return { _tag: "AlreadyRunning" }
    const by = origin === "agent" ? blockersOf(slot) : waitsOf(slot, pressed)
    return (
      asRefused(slot, refusalOf(inOnePass(() => canRunAs(slot, { by })))) ??
      stillRendering(slot) ??
      unsubmittedFor(slot, origin, pressed) ??
      reviewFor(slot, origin) ??
      nextRunChanged(slot, nextRunVersion)
    )
  }

  const actRefusal = (
    slot: Slot,
    action: CredentialAction,
    origin: Origin,
  ): ActResult | undefined => {
    const untaken = credentials.refusal(slot.index, action, origin)
    if (untaken !== undefined) return untaken
    if (movesReadyTarget(action, credentials.stateOf(slot.index))) {
      const using = usersRunning(slot)
      if (Arr.isReadonlyArrayNonEmpty(using)) return { _tag: "InUse", by: using }
    }
    const unsubmitted =
      action._tag === "SignIn" || action._tag === "Confirm"
        ? unsubmittedFor(slot, origin)
        : undefined
    return unsubmitted === undefined ? undefined : { _tag: "Refused", reason: unsubmitted }
  }

  // Judged in the step that takes the run's values: nothing may yield between the two.
  const startRefusal = (
    slot: Slot,
    runnable: Runnable,
    press: RunPress | undefined,
    kept?: KeptRender,
  ): Refusal | undefined => {
    const late = stillRendering(slot)
    if (late !== undefined) return late
    if (kept !== undefined && records.get(slot.index)?.nextFiles?.kept !== kept)
      return { _tag: "NextFilesChanged" }
    const refused = { _tag: "ValueChanged" } as const
    if (press === undefined || press.uses !== usesKeyOf(slot, runnable)) return refused
    // A Reload can move the places that the press is kept by.
    const then =
      press.documents === documentsTaken() ? readingAs(press, () => readsKeyOf(slot)) : press.reads
    return then === inOnePass(() => readsKeyOf(slot)) ? undefined : refused
  }

  const changedSincePress = (slot: Slot, press: SubmitPress): boolean => {
    if (press.documents !== documentsTaken()) return true
    if (press.rendering.length === 0) return false
    const read = () =>
      readMissing(slot.index, press.rendering, (missing) => {
        const linked = linkedFieldsOf(press.entries, formSourcesOf(slot.index))
        const fields = press.rendering.map((name) => linked.get(name))
        return {
          values: JSON.stringify(fields.map(comparableLinked)),
          rendering: fields.some((field) => field?._tag === "Rendering"),
          renders: JSON.stringify(Array.from(missing).sort()),
        }
      })
    const then = readingAs(press, read)
    const now = readingAs("now", read, submittedForms(slot.id, press))
    return then.values !== now.values || (then.rendering && then.renders !== now.renders)
  }

  return { overwritesEdit, nextRunChanged, runRefusal, actRefusal, startRefusal, changedSincePress }
}
