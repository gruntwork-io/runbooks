/**
 * What a credential block's role names now (`Reach`): the target its own
 * sign-in has, one its `id` gives once what it reads has a value, or none
 * yet. A role's id is read apart from the block's other props: nothing
 * waits for it, and each role waits for what its own id reads.
 */
import { type BlockId, type ReachRole, reachIdIssue } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import { fill, type FillSources, referencesIn } from "../document/fill.ts"

/** What a role names. */
export type RoleId =
  /** No `id`: the target the block signed in at the level. */
  | { readonly _tag: "Own" }
  | { readonly _tag: "Known"; readonly id: string }
  /** An optional role whose id is empty: the runbook does not need it this time. */
  | { readonly _tag: "NotNeeded" }
  /**
   * An id that is no target of the level: what is wrong with it, as a phrase
   * for after the role's name, and its start, quoted, never the whole;
   * none for an id that is empty.
   */
  | { readonly _tag: "Invalid"; readonly problem: string; readonly quoted?: string }
  /**
   * The id has no value yet: the blocks whose outputs it reads that have
   * none, and the fields it reads that have none, each by its path.
   */
  | {
      readonly _tag: "Pending"
      readonly blocks: ReadonlyArray<BlockId>
      readonly inputs: ReadonlyArray<string>
    }

/** A role and what it names. */
export interface RoleRead {
  readonly role: ReachRole
  readonly id: RoleId
}

/** The most of an id a message about it quotes. */
const MAX_QUOTED = 40

/** The start of `id`, in quotes, with "…" where it was cut, never in half a character. */
export const quoted = (id: string): string =>
  `"${id.length <= MAX_QUOTED ? id : `${cutText(id, MAX_QUOTED)}…`}"`

/**
 * `role`'s id, filled from `sources`. An id `reachIdIssue` or `idProblem`
 * finds wrong is `Invalid` with the problem and its start, never the whole.
 */
export function roleIdOf(
  role: ReachRole,
  sources: FillSources,
  idProblem?: (id: string) => string | undefined,
): RoleId {
  if (role.id === undefined) return { _tag: "Own" }
  const filled = fill(role.id, sources)
  if (filled.missing.length > 0) {
    const blocks = new Set<BlockId>()
    const inputs = new Set<string>()
    for (const reference of referencesIn(role.id, "inputs")) {
      if (reference._tag === "Output") {
        if (sources.output(reference.block, reference.key) === undefined)
          blocks.add(reference.block)
      } else if (sources.input(reference.path) === undefined) inputs.add(reference.path.join("."))
    }
    return { _tag: "Pending", blocks: [...blocks], inputs: [...inputs] }
  }
  const id = filled.value.trim()
  if (id !== "") {
    const problem = reachIdIssue(id) ?? idProblem?.(id)
    return problem === undefined
      ? { _tag: "Known", id }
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
