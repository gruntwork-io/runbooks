import { type BlockStatus, fieldLabel, markedOneLine } from "@runbooks/core/protocol"
import { type Named, sameStep, stepNamesIn } from "./stepName.ts"

type Blocker = Extract<BlockStatus, { readonly _tag: "Blocked" }>["by"][number]
type RunsAlone = Extract<Blocker, { readonly _tag: "Exclusive" }>["runsAlone"]
type StepWait = Exclude<Blocker, { readonly _tag: "Untrusted" | "Unsubmitted" | "EmptyInput" }>

export interface Asker extends Named {
  readonly of: string
}

export const TO_BE_DONE = " to be done"
export const BEING_CHECKED = ", which is being checked"
export const WHY_ALONE: Readonly<Record<RunsAlone, string>> = {
  running: "Nothing else can run at the same time.",
  waiting: "This step can't run at the same time as another.",
}

export function waitWords(blocker: StepWait): string {
  switch (blocker._tag) {
    case "WaitingFor":
      return TO_BE_DONE
    case "Exclusive":
      return " to finish"
    case "TargetUnreachable": {
      const { role, label = role, noun = "target", why } = blocker
      return ` to reach the ${markedOneLine(label)} ${noun}${why === undefined ? "" : `, ${why}`}`
    }
  }
}

function clause(blocker: Blocker, asker: Asker): string {
  if (blocker._tag === "Untrusted") return "nothing runs until you trust this runbook"
  const name = markedOneLine(stepNamesIn(asker)(blocker.block))
  const own = sameStep(asker.document?.blocks ?? [], blocker.block, asker.of)
  const where = own ? "" : ` in ${name}`
  switch (blocker._tag) {
    case "WaitingFor":
      return blocker.capability === "values"
        ? `it was waiting for values${where}`
        : `it was waiting for ${name}${waitWords(blocker)}`
    case "Exclusive":
    case "TargetUnreachable":
      return `it was waiting for ${name}${waitWords(blocker)}`
    case "Unsubmitted":
      return `${name} has changes that aren't submitted`
    case "EmptyInput":
      return `it was waiting for ${markedOneLine(fieldLabel(blocker.input))}${where}`
  }
}

export function waitedFor(by: ReadonlyArray<Blocker>, asker: Asker): string {
  const blocks = asker.document?.blocks ?? []
  const place = (blocker: Blocker) =>
    "block" in blocker ? blocks.findIndex(({ id }) => id === blocker.block) : -1
  const first = by.reduce((found, blocker) => (place(blocker) < place(found) ? blocker : found))
  if (!("block" in first)) return `${clause(first, asker)}.`
  const others = new Set(
    by.flatMap((blocker) =>
      "block" in blocker && blocker.block !== first.block ? [blocker.block] : [],
    ),
  )
  if (others.size === 0) return `${clause(first, asker)}.`
  const steps = Array.from(others).every(
    (other) => blocks.find(({ id }) => id === other)?.step === true,
  )
  const waited = first._tag === "Unsubmitted" ? "it was waiting " : ""
  const noun = `${steps ? "step" : "block"}${others.size === 1 ? "" : "s"}`
  return `${clause(first, asker)}, and ${waited}for ${others.size} more ${noun}.`
}
