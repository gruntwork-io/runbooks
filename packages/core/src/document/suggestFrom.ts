import type { BlockId } from "@runbooks/blocks-core/contract"
import { type Field, SUGGEST_PRINCIPAL, suggestOf } from "@runbooks/blocks-core/form"
import { type AnyBlock, suggestsOf } from "@runbooks/blocks-core/registry"
import type { NodeFields, ReadableProps, SharedProps } from "./document.ts"
import type { Reference } from "./valueTemplate.ts"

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

export const prefillOf = (
  blocks: Iterable<Named>,
  shared: SharedProps,
  field: Field,
): Extract<Reference, { readonly _tag: "Output" }> | undefined => {
  const suggest = suggestOf(field)
  if (suggest?.prefill === undefined) return undefined
  const signIn = signInFor(blocks, shared, suggest.provider)
  const suggests = signIn === undefined ? undefined : suggestsOfSignIn(signIn)
  const current = suggests?.lists[suggest.list]?.current
  const key =
    suggest.list === SUGGEST_PRINCIPAL
      ? suggests?.principal
      : suggest.value === "name"
        ? current?.name
        : current?.id
  if (signIn === undefined || key === undefined) return undefined
  const { id, idAsWritten = id } = signIn
  return { _tag: "Output", block: id, blockAsWritten: idAsWritten, key }
}
