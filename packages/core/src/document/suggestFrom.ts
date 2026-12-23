import type { BlockId } from "@runbooks/blocks-core/contract"
import { type AnyBlock, suggestsOf } from "@runbooks/blocks-core/registry"
import type { NodeFields, ReadableProps, SharedProps } from "./document.ts"

interface Named extends Pick<NodeFields, "id" | "idAsWritten"> {
  readonly block: AnyBlock
  readonly props?: unknown
  readonly readable?: ReadableProps
}

interface SignIn extends Named {
  readonly id: BlockId
}

export const signInFor = <B extends Named>(
  blocks: Iterable<B>,
  { suggestFrom = [] }: SharedProps,
  provider: string,
): (B & SignIn) | undefined => {
  for (const node of blocks) {
    const { block, id } = node
    if (block.class !== "credential" || block.provider !== provider) continue
    if (id !== undefined && suggestFrom.includes(id)) return { ...node, id }
  }
  return undefined
}

export const suggestsOfSignIn = ({ block, props, readable }: SignIn) => {
  const read = props ?? readable?.props
  return read === undefined ? undefined : suggestsOf(block, read)
}
