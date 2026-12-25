import { type BlockId, ifClass } from "@runbooks/blocks-core/contract"
import { Option, Redacted } from "effect"
import { createHash } from "node:crypto"
import { revealOutput } from "../../domain/exec/outputValues.ts"
import { renderingFieldsOf } from "../form.ts"
import { readsKey } from "../nextFiles.ts"
import { keepKeyOf } from "../nodeReads.ts"
import type {
  BlockForm,
  Press,
  Runnable,
  RunPress,
  Slot,
  SubmitPress,
  WaitingRun,
} from "../session.ts"
import { NONE_SUPPOSED } from "../sessionReads/pass.ts"
import type { RequestsHost } from "../sessionRequests.ts"

const inNameOrder = <K extends string, A>(named: Iterable<readonly [K, A]>): ReadonlyMap<K, A> =>
  new Map(Array.from(named).sort(([a], [b]) => (a < b ? -1 : 1)))

interface PressesHost
  extends
    Pick<RequestsHost, "runbook" | "documentsTaken" | "records" | "runAt" | "credentials">,
    Pick<RequestsHost, "inOnePass" | "readingAs" | "formNowAt" | "readFormAt" | "signInFormAt">,
    Pick<RequestsHost, "formSourcesOf" | "rolesOfCredential" | "outputsPublished">,
    Pick<RequestsHost, "renderingRead" | "stillRendering" | "repositoryFor" | "readsFor">,
    Pick<RequestsHost, "propsKeyOf"> {}

export interface Presses {
  readonly submittedForms: (
    block: BlockId,
    press: SubmitPress | undefined,
  ) => ReadonlyMap<number, BlockForm>
  readonly asPressed: <A>(wait: WaitingRun, work: () => A) => A
  readonly readsRendering: (wait: WaitingRun) => boolean
  readonly submitPressOf: (slot: Slot) => SubmitPress | undefined
  readonly readsKeyOf: (slot: Slot) => string
  readonly usesKeyOf: (slot: Slot, runnable: Runnable) => string
  readonly runPressOf: (slot: Slot, runnable: Runnable) => RunPress
}

export const makePresses = (host: PressesHost): Presses => {
  const { runbook, documentsTaken, records, runAt, credentials, propsKeyOf } = host
  const { inOnePass, readingAs, formNowAt, readFormAt, signInFormAt, formSourcesOf } = host
  const { rolesOfCredential, outputsPublished, renderingRead, stillRendering } = host
  const { repositoryFor, readsFor } = host

  const submittedForms = (
    block: BlockId,
    press: SubmitPress | undefined,
  ): ReadonlyMap<number, BlockForm> => {
    if (press === undefined || press.documents !== documentsTaken()) return NONE_SUPPOSED
    const index = runbook().blockIndices.get(block) ?? -1
    const held = records.get(index)?.form
    return held === undefined ? NONE_SUPPOSED : new Map([[index, { ...held, now: press.entries }]])
  }

  const asPressed = <A>({ block, values }: WaitingRun, work: () => A): A =>
    values === undefined ? work() : readingAs("now", work, submittedForms(block, values))

  const readsRendering = (wait: WaitingRun): boolean => {
    const slot = runbook().slots.find((candidate) => candidate.id === wait.block)
    return slot !== undefined && asPressed(wait, () => renderingRead(slot).length > 0)
  }

  const submitPressOf = (slot: Slot): SubmitPress | undefined => {
    const entries = formNowAt(slot.index)
    return entries === undefined
      ? undefined
      : {
          ...pressOf(slot),
          entries,
          rendering: renderingFieldsOf(entries, formSourcesOf(slot.index)),
        }
  }

  const readsKeyOf = (slot: Slot): string => {
    const reads = readsFor(slot)
    const roles = (slot.node.shared.envFrom ?? []).flatMap(({ id: block }) => {
      const signIn = runbook().credentialSlotAt.get(runbook().blockIndices.get(block) ?? -1)
      return signIn === undefined
        ? []
        : rolesOfCredential(signIn).map(({ role, id: roleId }) => [
            block,
            role.role,
            roleId._tag,
            roleId._tag === "Known" ? revealOutput(roleId.id) : null,
          ])
    })
    const sorted = {
      ...reads,
      values: inNameOrder(reads.values),
      outputs: inNameOrder(
        Array.from(reads.outputs, ([block, given]) => [block, inNameOrder(given)] as const),
      ),
    }
    return createHash("sha256")
      .update(JSON.stringify([readsKey(sorted), Array.from(reads.notDone ?? []).sort(), roles]))
      .digest("hex")
  }

  const usesKeyOf = (slot: Slot, runnable: Runnable): string => {
    const sources = [
      ...(slot.node.shared.envFrom ?? []).map(
        ({ id: block }) => runbook().blockIndices.get(block) ?? -1,
      ),
      ...slot.waits
        .filter(({ blocker }) => blocker.capability === "git-credential")
        .map(({ target }) => target),
    ].map((index) => {
      if (runbook().credentialSlotAt.has(index)) {
        const state = credentials.stateOf(index)
        if (state?._tag !== "Ready") return null
        const { principal, kind, method, targets, noTarget } = state.identity
        const ids = Object.entries(targets).map(
          ([level, target]) => [level, target?.id ?? null] as const,
        )
        return [
          principal,
          kind,
          method,
          Array.from(inNameOrder(ids)),
          Array.from(noTarget ?? []).sort(),
        ]
      }
      const state = runAt(index)?.state
      return state?._tag === "Done"
        ? Array.from(inNameOrder(state.env), ([name, value]) => [name, Redacted.value(value)])
        : null
    })
    return createHash("sha256")
      .update(
        JSON.stringify([
          keepKeyOf(slot.node) ?? propsKeyOf(runnable.node),
          runbook().fileHashes.get(slot.id) ?? {},
          Option.getOrNull(repositoryFor(slot)),
          sources,
        ]),
      )
      .digest("hex")
  }

  const runPressOf = (slot: Slot, runnable: Runnable): RunPress => ({
    ...pressOf(slot),
    uses: usesKeyOf(slot, runnable),
    reads: stillRendering(slot) === undefined ? inOnePass(() => readsKeyOf(slot)) : undefined,
  })

  const pressOf = (slot: Slot): Press => ({
    documents: documentsTaken(),
    forms: new Map(
      Array.from(records.keys()).flatMap((index) => {
        const now = formNowAt(index)
        return now === undefined
          ? []
          : [[index, { now, read: readFormAt(index), signIn: signInFormAt(index) }] as const]
      }),
    ),
    outputs: new Map(
      runbook()
        .slots.filter((other) => ifClass(other.node, "form") === undefined)
        .map((other) => [other.index, outputsPublished(other)]),
    ),
    gave: new Set(
      runbook()
        .slots.filter(
          (other) =>
            ifClass(other.node, "form") !== undefined && outputsPublished(other) !== undefined,
        )
        .map((other) => other.index),
    ),
    entered: records.get(slot.index)?.entered,
  })

  return {
    submittedForms,
    asPressed,
    readsRendering,
    submitPressOf,
    readsKeyOf,
    usesKeyOf,
    runPressOf,
  }
}
