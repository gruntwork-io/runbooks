import {
  type BlockStatus,
  type DocumentBlock,
  fieldLabel,
  markedOneLine,
} from "@runbooks/core/protocol"

type Blocker = Extract<BlockStatus, { readonly _tag: "Blocked" }>["by"][number]
type Capability = Extract<Blocker, { readonly _tag: "WaitingFor" }>["capability"]

export function need(capability: Capability): string {
  switch (capability) {
    case "values":
      return "to have its values"
    case "run":
    case "env":
      return "to run successfully"
    case "git-credential":
      return "to sign in to Git"
    case "repository":
      return "to clone its repository"
    default: {
      const unhandled: never = capability
      throw new Error(`The window has no words for the capability ${String(unhandled)}.`)
    }
  }
}

function clause(blocker: Blocker): string {
  switch (blocker._tag) {
    case "Untrusted":
      return "nothing runs until you trust this runbook"
    case "WaitingFor": {
      const block = markedOneLine(blocker.block)
      return blocker.capability === "values"
        ? `it was waiting for values in ${block}`
        : `it was waiting for ${block} ${need(blocker.capability)}`
    }
    case "Unsubmitted":
      return `${markedOneLine(blocker.block)} has changes that aren't submitted`
    case "EmptyInput":
      return `it was waiting for ${markedOneLine(fieldLabel(blocker.input))} in ${markedOneLine(blocker.block)}`
    case "TargetUnreachable":
      return `it was waiting for ${markedOneLine(blocker.block)} to reach the ${markedOneLine(blocker.role)} target`
    case "Exclusive":
      return `it was waiting for ${markedOneLine(blocker.block)} to finish`
    default: {
      const unhandled: never = blocker
      throw new Error(`The window has no words for the blocker ${JSON.stringify(unhandled)}.`)
    }
  }
}

export function waitedFor(
  by: ReadonlyArray<Blocker>,
  blocks: ReadonlyArray<DocumentBlock>,
): string {
  const place = (blocker: Blocker) =>
    "block" in blocker ? blocks.findIndex(({ id }) => id === blocker.block) : -1
  const first = by.reduce((found, blocker) => (place(blocker) < place(found) ? blocker : found))
  if (!("block" in first)) return `${clause(first)}.`
  const others = new Set(
    by.flatMap((blocker) =>
      "block" in blocker && blocker.block !== first.block ? [blocker.block] : [],
    ),
  )
  if (others.size === 0) return `${clause(first)}.`
  const steps = Array.from(others).every(
    (other) => blocks.find(({ id }) => id === other)?.step === true,
  )
  const waited = first._tag === "Unsubmitted" ? "it was waiting " : ""
  const noun = `${steps ? "step" : "block"}${others.size === 1 ? "" : "s"}`
  return `${clause(first)}, and ${waited}for ${others.size} more ${noun}.`
}
