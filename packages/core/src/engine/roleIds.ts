/**
 * What a credential block's role names now (`Reach`): the target its own
 * sign-in has, one its `id` gives once what it reads has a value, or none
 * yet. A role's id is read apart from the block's other props: nothing
 * waits for it, and each role waits for what its own id reads.
 */
import type { BlockId, ReachRole } from "@runbooks/blocks-core/contract"
import { MAX_ROLE_ID_LENGTH } from "../credential/lifecycle.ts"
import { fill, type FillSources, referencesIn } from "../document/fill.ts"

/** What a role names. */
export type RoleId =
  /** No `id`: the target the block signed in at the level. */
  | { readonly _tag: "Own" }
  | { readonly _tag: "Known"; readonly id: string }
  /** An id longer than `MAX_ROLE_ID_LENGTH`: no provider is asked about it. */
  | { readonly _tag: "TooLong" }
  /** An optional role whose id is empty: the runbook does not need it this time. */
  | { readonly _tag: "NotNeeded" }
  /**
   * The id has no value yet: the blocks whose outputs it reads that have
   * none, and the fields it reads that have none, each by its path. Both
   * empty for a role that is not optional whose id came to nothing.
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

/** `role`'s id, filled from `sources`. */
export function roleIdOf(role: ReachRole, sources: FillSources): RoleId {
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
  if (id.length > MAX_ROLE_ID_LENGTH) return { _tag: "TooLong" }
  if (id !== "") return { _tag: "Known", id }
  return role.optional === true
    ? { _tag: "NotNeeded" }
    : { _tag: "Pending", blocks: [], inputs: [] }
}
