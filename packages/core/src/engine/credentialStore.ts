/** Holds a block's values exactly while the block is Ready, and nothing for any other block. */
import type { BlockId } from "@runbooks/blocks-core/contract"
import type { CredentialEnv } from "../credential/provider.ts"
import { bugInRunbooksError } from "../errors/bug.ts"

export interface CredentialStore {
  readonly get: (block: BlockId) => CredentialEnv | undefined
  readonly set: (block: BlockId, env: CredentialEnv) => void
  readonly delete: (block: BlockId) => void
  readonly entries: () => ReadonlyArray<readonly [BlockId, CredentialEnv]>
  readonly useBlocks: (blocks: ReadonlyArray<BlockId>) => void
}

export function makeCredentialStore(blocks: ReadonlyArray<BlockId>): CredentialStore {
  let known = new Set(blocks)
  const held = new Map<BlockId, CredentialEnv>()
  return {
    get: (block) => held.get(block),
    set: (block, env) => {
      if (!known.has(block))
        throw bugInRunbooksError(`${block} is not one of the session's credential blocks`)
      held.set(block, env)
    },
    delete: (block) => {
      held.delete(block)
    },
    entries: () => Array.from(held),
    useBlocks: (next) => {
      known = new Set(next)
      for (const block of held.keys()) if (!known.has(block)) held.delete(block)
    },
  }
}
