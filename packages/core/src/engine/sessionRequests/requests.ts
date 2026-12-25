import type { BlockId } from "@runbooks/blocks-core/contract"
import type { EngineEvent } from "../protocol.ts"
import type { Asking, Pending, PersonRequest } from "../session.ts"
import type { RequestsHost } from "../sessionRequests.ts"

export const approvalIn = (request: PersonRequest): ReadonlyArray<Pending> => {
  switch (request._tag) {
    case "Approval":
      return [request.pending]
    case "Asking":
      return []
  }
}

export const askingIn = (request: PersonRequest): ReadonlyArray<Asking> => {
  switch (request._tag) {
    case "Approval":
      return []
    case "Asking":
      return [request.asking]
  }
}

export interface OpenRequests {
  readonly requestsAsked: () => ReadonlyArray<PersonRequest>
  readonly approvalsAsked: () => ReadonlyArray<Pending>
  readonly askingsAsked: () => ReadonlyArray<Asking>
  readonly requestOf: (block: BlockId) => PersonRequest | undefined
  readonly approvalOf: (block: BlockId) => Pending | undefined
  readonly askingOf: (block: BlockId) => Asking | undefined
  readonly settle: (held: Pending | Asking) => void
  readonly endAsking: (held: Asking) => EngineEvent
  readonly endApproval: (held: Pending) => EngineEvent
}

export const makeOpenRequests = (host: Pick<RequestsHost, "runbook" | "records">): OpenRequests => {
  const { runbook, records } = host

  const requestsAsked = (): ReadonlyArray<PersonRequest> =>
    Array.from(records.values())
      .flatMap(({ request }) => (request === undefined ? [] : [request]))
      .sort((a, b) => a.order - b.order)
  const approvalsAsked = (): ReadonlyArray<Pending> => requestsAsked().flatMap(approvalIn)
  const askingsAsked = (): ReadonlyArray<Asking> => requestsAsked().flatMap(askingIn)
  const requestOf = (block: BlockId): PersonRequest | undefined => {
    const index = runbook().blockIndices.get(block)
    return index === undefined ? undefined : records.get(index)?.request
  }
  const approvalOf = (block: BlockId): Pending | undefined => {
    const request = requestOf(block)
    switch (request?._tag) {
      case "Approval":
        return request.pending
      case "Asking":
      case undefined:
        return undefined
    }
  }
  const askingOf = (block: BlockId): Asking | undefined => {
    const request = requestOf(block)
    switch (request?._tag) {
      case "Approval":
      case undefined:
        return undefined
      case "Asking":
        return request.asking
    }
  }
  const settle = (held: Pending | Asking) => {
    const blockRecord = records.get(held.slot.index)
    if (blockRecord !== undefined) blockRecord.request = undefined
  }

  const endAsking = (held: Asking): EngineEvent => {
    settle(held)
    return { _tag: "QuestionChanged", block: held.slot.id }
  }

  const endApproval = (held: Pending): EngineEvent => {
    settle(held)
    return { _tag: "ApprovalResolved", approval: held.approval.approval, approved: false }
  }

  return {
    requestsAsked,
    approvalsAsked,
    askingsAsked,
    requestOf,
    approvalOf,
    askingOf,
    settle,
    endAsking,
    endApproval,
  }
}
