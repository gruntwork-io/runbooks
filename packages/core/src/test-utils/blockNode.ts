import type { ConfigError } from "../document/configError.ts"
import type { BlockNode } from "../document/document.ts"

export const propsOf = (node: BlockNode | undefined): unknown =>
  node?._tag === "Configured" ? node.props : undefined

export const errorsOf = (node: BlockNode | undefined): ReadonlyArray<ConfigError> =>
  node?._tag === "Misconfigured" ? node.errors : []
