import type { BlockNode } from "../document/document.ts"
import type { Credentials } from "./credentials.ts"
import type { CredentialStore } from "./credentialStore.ts"
import type { NextRun } from "./protocol.ts"
import type { BlockRecord, HeldRunbook, Run } from "./session.ts"
import type { SessionNextFiles } from "./sessionNextFiles.ts"
import type { SessionReads } from "./sessionReads.ts"
import type { SessionRequests } from "./sessionRequests.ts"
import { makeShownView, type ShownViews } from "./sessionShown/shownView.ts"
import { makeSummary, type Summaries } from "./sessionShown/summary.ts"
import { makeView, type Views } from "./sessionShown/view.ts"

export interface ShownHost
  extends
    Pick<SessionNextFiles, "rendersOutput">,
    Pick<
      SessionRequests,
      "liveWaits" | "pendingRunOf" | "checkingSignIns" | "requestOf" | "approvalOf" | "askingOf"
    >,
    Pick<
      SessionReads,
      | "mayHide"
      | "hiddenAt"
      | "hiddenByAt"
      | "conditionMetAt"
      | "fillSourcesOf"
      | "formNowAt"
      | "readFormAt"
      | "formSourcesOf"
      | "canRunAs"
      | "notReady"
      | "keptDone"
      | "unsubmittedHolding"
      | "lifecycleStatusOf"
      | "readsFor"
      | "credentialInstructionOf"
      | "referenceReaderOf"
      | "outputsPublished"
      | "keptAt"
      | "earlierRunOf"
    > {
  readonly runbook: () => Pick<
    HeldRunbook,
    "documentView" | "slots" | "slotAt" | "credentialSlotAt"
  >
  readonly records: ReadonlyMap<
    number,
    Readonly<
      Pick<BlockRecord, "statusLogged" | "viewData" | "nextFiles" | "shownLogged" | "markedDone">
    >
  >
  readonly recordAt: (
    index: number,
  ) => Readonly<
    Pick<BlockRecord, "markdownFilled" | "run" | "form" | "onDisk" | "notices" | "viewData">
  >
  readonly runAt: (index: number) => Run | undefined
  readonly credentials: Pick<
    Credentials,
    "stateOf" | "shown" | "waitingFor" | "taken" | "checkingSavedLogin" | "comesBack" | "signingOut"
  >
  readonly store: Pick<CredentialStore, "get">
  readonly nextRunOf: (node: BlockNode) => NextRun | undefined
  readonly readsViewData: (node: BlockNode) => boolean
  readonly lastLogged: () => { readonly sequence?: number }
}

export interface SessionShown extends ShownViews, Summaries, Views {}

export const makeShown = (host: ShownHost): SessionShown => {
  const shownView = makeShownView(host)
  const summary = makeSummary(host)
  const view = makeView({ ...host, ...summary })
  return { ...shownView, ...summary, ...view }
}
