import { type BlockId, type ReachRole, reachIdIssue } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import { fillText, type FillSources } from "../document/fill.ts"
import { type OutputValue, sensitiveOutput } from "../domain/exec/outputValues.ts"
import { references, SHOWN_POLICY, templateOf } from "../document/valueTemplate.ts"

export type RoleId =
  | { readonly _tag: "Own" }
  | { readonly _tag: "Known"; readonly id: OutputValue }
  | { readonly _tag: "NotNeeded" }
  | { readonly _tag: "Invalid"; readonly problem: string; readonly quoted?: string }
  | {
      readonly _tag: "Pending"
      readonly blocks: ReadonlyArray<BlockId>
      readonly inputs: ReadonlyArray<string>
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
    for (const { reference, asWritten } of references(templateOf(role.id, SHOWN_POLICY))) {
      if (asWritten) continue
      if (reference._tag === "Output") {
        if (sources.output(reference.block, reference.key, false) === undefined)
          blocks.add(reference.block)
      } else if (sources.input(reference.path, false) === undefined)
        inputs.add(reference.path.join("."))
    }
    return { _tag: "Pending", blocks: [...blocks], inputs: [...inputs] }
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
