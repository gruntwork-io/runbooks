import { type BlockId, type ReachRole, reachIdIssue } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import { fillText, type FillSources } from "../document/fill.ts"
import { type OutputValue, sensitiveOutput } from "../domain/exec/outputValues.ts"

export type RoleId =
  | { readonly _tag: "Own" }
  | { readonly _tag: "Known"; readonly id: OutputValue }
  | { readonly _tag: "NotNeeded" }
  | { readonly _tag: "Invalid"; readonly problem: string; readonly quoted?: string }
  | {
      readonly _tag: "Pending"
      readonly blocks: ReadonlyArray<BlockId>
      readonly inputs: ReadonlyArray<string>
      /** Inputs whose field is not done: rendering, waiting for an output, or with an error. */
      readonly waited?: ReadonlyArray<string>
    }

export interface RoleRead {
  readonly role: ReachRole
  readonly id: RoleId
}

const MAX_QUOTED = 40

export const quoted = (id: string): string =>
  `"${id.length <= MAX_QUOTED ? id : `${cutText(id, MAX_QUOTED)}…`}"`

export function roleIdOf(
  role: ReachRole,
  sources: FillSources,
  idProblem?: (id: string) => string | undefined,
): RoleId {
  if (role.id === undefined) return { _tag: "Own" }
  const filled = fillText(role.id, sources, "inputs", "use")
  if (filled.missing.length > 0) {
    const blocks = new Set<BlockId>()
    const inputs = new Set<string>()
    const waited = new Set<string>()
    for (const reference of filled.absent) {
      if (reference._tag === "Output") blocks.add(reference.block)
      else inputs.add(reference.path.join("."))
    }
    for (const reference of filled.waited) {
      if (reference._tag === "Output") blocks.add(reference.block)
      else waited.add(reference.path.join("."))
    }
    return {
      _tag: "Pending",
      blocks: [...blocks],
      inputs: [...inputs],
      ...(waited.size === 0 ? {} : { waited: [...waited] }),
    }
  }
  const id = filled.value.trim()
  if (id !== "") {
    const problem = reachIdIssue(id) ?? idProblem?.(id)
    if (problem === undefined)
      return { _tag: "Known", id: filled.sensitive ? sensitiveOutput(id) : id }
    return filled.sensitive
      ? { _tag: "Invalid", problem }
      : { _tag: "Invalid", problem, quoted: quoted(id) }
  }
  return role.optional === true
    ? { _tag: "NotNeeded" }
    : {
        _tag: "Invalid",
        problem:
          "is empty, and the role is not optional: give it a value, or mark the role optional",
      }
}
