import { Array as Arr } from "effect"
import { ifClass } from "@runbooks/blocks-core/contract"
import { type Blocker, BlockStatus } from "@runbooks/blocks-core/status"
import { type BlockAction, type BlockSummary, type CanRun, isTaskApproval } from "../protocol.ts"
import type { Slot } from "../session.ts"
import type { ShownHost } from "../sessionShown.ts"

interface SummaryHost extends Pick<
  ShownHost,
  | "runbook"
  | "records"
  | "runAt"
  | "credentials"
  | "liveWaits"
  | "pendingRunOf"
  | "checkingSignIns"
  | "requestOf"
  | "approvalOf"
  | "askingOf"
  | "mayHide"
  | "hiddenAt"
  | "formNowAt"
  | "canRunAs"
  | "notReady"
  | "keptDone"
  | "unsubmittedHolding"
  | "lifecycleStatusOf"
> {}

export interface Summaries {
  readonly heldForm: (slot: Slot) => string | undefined
  readonly canRunOf: (slot: Slot) => CanRun | undefined
  readonly actionsOf: (
    slot: Slot,
    status: BlockStatus | undefined,
    canRun: CanRun | undefined,
  ) => ReadonlyArray<BlockAction>
  readonly runNeedsInput: (slot: Slot, status: BlockStatus | undefined) => boolean
  readonly waitsForSubmit: (
    slot: Slot,
    status: BlockStatus,
  ) => Arr.NonEmptyReadonlyArray<Blocker> | undefined
  readonly summaryOf: (slot: Slot) => BlockSummary
}

export const makeSummary = (host: SummaryHost): Summaries => {
  const { runbook, records, runAt, credentials, liveWaits, pendingRunOf } = host
  const { checkingSignIns, requestOf, approvalOf, askingOf, mayHide, hiddenAt } = host
  const { formNowAt, canRunAs, notReady, keptDone, unsubmittedHolding, lifecycleStatusOf } = host

  /** The step whose run holds a block's form: the block, or the one its form is written in. */
  const stepOf = (slot: Slot): Slot | undefined => {
    switch (slot.node.class) {
      case "task":
        return slot
      case "form": {
        const { nestedIn } = slot.node
        return nestedIn === undefined ? undefined : runbook().slotAt.get(nestedIn)
      }
      case "display":
      case "credential":
        return undefined
    }
  }

  /** Why nobody can change this form now, or undefined while it is open. */
  const heldForm = (slot: Slot): string | undefined => {
    const form = formNowAt(slot.index)
    // A page's values are sent once, so a refusal would lose them.
    if (form === undefined || form.every(({ field }) => field.setBy === "view")) return undefined
    const step = stepOf(slot)
    if (step === undefined) return undefined
    const run = runAt(step.index)
    if (run?.state._tag === "Running")
      return run.byItself
        ? undefined
        : `Not entered, because ${step.id} is running. Try again when the run ends.`
    return liveWaits(step.id).some((wait) => wait.checking !== undefined && wait.startsItself)
      ? `Not entered, because ${step.id} is about to run: its sign-ins are being checked. Try again when the run ends, or if it doesn't start.`
      : undefined
  }

  const taskCanRun = (slot: Slot): CanRun => canRunAs(slot, pendingRunOf(slot.id))

  const canRunOf = (slot: Slot): CanRun | undefined => {
    switch (slot.node.class) {
      case "display":
      case "credential":
        return undefined
      case "form":
        return slot.node.nestedIn === undefined ? canRunAs(slot, {}) : undefined
      case "task":
        return taskCanRun(slot)
    }
  }

  const actionsOf = (
    slot: Slot,
    status: BlockStatus | undefined,
    canRun: CanRun | undefined,
  ): ReadonlyArray<BlockAction> => {
    const values: ReadonlyArray<BlockAction> =
      formNowAt(slot.index) === undefined
        ? []
        : heldForm(slot) === undefined
          ? ["setValues", "confirmValues"]
          : ["confirmValues"]
    switch (slot.node.class) {
      case "display":
        return []
      case "credential":
        return runbook().credentialSlotAt.has(slot.index) &&
          credentials.taken(slot.index).length > 0
          ? ["credential"]
          : []
      case "form":
        return slot.node.nestedIn === undefined
          ? [...runActionsOf(status, canRun), ...values]
          : values
      case "task": {
        const running = status?._tag === "Running"
        const checking = !running && checkingSignIns(slot.id) !== undefined
        return [
          ...runActionsOf(status, canRun),
          ...(running || (!checking && requestOf(slot.id) === undefined)
            ? []
            : (["cancel"] as const)),
          ...values,
        ]
      }
    }
  }

  const runNeedsInput = (slot: Slot, status: BlockStatus | undefined): boolean => {
    if (notReady(slot)?._tag !== "NeedsInput") return false
    switch (slot.node.class) {
      case "display":
      case "credential":
        return false
      case "form":
        return slot.node.nestedIn === undefined
      case "task":
        return (
          status?._tag === "NeedsInput" ||
          ((status?._tag === "Done" || status?._tag === "Failed") && !keptDone(slot, status))
        )
    }
  }

  const waitsForSubmit = (slot: Slot, status: BlockStatus) => {
    if (
      ifClass(slot.node, "task") === undefined ||
      (status._tag !== "Done" && status._tag !== "Failed") ||
      keptDone(slot, status)
    )
      return undefined
    const by = unsubmittedHolding(slot)
    return Arr.isReadonlyArrayNonEmpty(by) ? by : undefined
  }

  const runActionsOf = (
    status: BlockStatus | undefined,
    canRun: CanRun | undefined,
  ): ReadonlyArray<BlockAction> => {
    const run: ReadonlyArray<BlockAction> = canRun?._tag === "Ready" ? ["run"] : []
    switch (status?._tag) {
      case "Idle":
        return run
      case "Running":
        return ["cancel", "reset"]
      case "Done":
      case "Failed":
        return [...run, "reset"]
      case "Blocked":
      case "NeedsInput":
      case "Misconfigured":
      case undefined:
        return []
    }
  }

  const summaryOf = (slot: Slot): BlockSummary => {
    const title = records.get(slot.index)?.shownLogged?.title ?? slot.node.shared.title
    const head = { block: slot.id, tag: slot.node.tag, ...(title === undefined ? {} : { title }) }
    const heldByFields = (status: BlockStatus) =>
      runNeedsInput(slot, status) ? { runNeedsInput: true as const } : {}
    const tail = (status: BlockStatus | undefined, canRun?: CanRun) => ({
      actions: actionsOf(slot, status, canRun),
      ...(mayHide(slot.node) && hiddenAt(slot.index) ? { hidden: true as const } : {}),
      ...(records.get(slot.index)?.markedDone === true ? { markedDone: true as const } : {}),
    })
    const approval = approvalOf(slot.id)?.approval
    switch (slot.node.class) {
      case "display":
        return { ...head, class: "display", ...tail(undefined) }
      case "form": {
        const status = lifecycleStatusOf(slot)
        const canRun = canRunOf(slot)
        return {
          ...head,
          class: "form",
          status,
          ...(approval?.action === "reset" ? { approval } : {}),
          ...(canRun === undefined ? {} : { canRun }),
          ...heldByFields(status),
          ...tail(status, canRun),
        }
      }
      case "task": {
        const status = lifecycleStatusOf(slot)
        const asking = askingOf(slot.id)
        const canRun = taskCanRun(slot)
        return {
          ...head,
          class: "task",
          status,
          ...(approval !== undefined && isTaskApproval(approval) ? { approval } : {}),
          ...(asking === undefined ? {} : { question: asking.question }),
          canRun,
          ...heldByFields(status),
          ...tail(status, canRun),
        }
      }
      case "credential": {
        const status = lifecycleStatusOf(slot)
        return {
          ...head,
          class: "credential",
          status,
          ...(approval === undefined || isTaskApproval(approval) ? {} : { approval }),
          ...tail(status),
        }
      }
    }
  }

  return { heldForm, canRunOf, actionsOf, runNeedsInput, waitsForSubmit, summaryOf }
}
