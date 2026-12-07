/**
 * A block node's props or errors, for a test that reads either from a node
 * of any kind. Code that runs reads them from the node its `_tag` narrows.
 */
import type { ConfigError } from "../document/configError.ts"
import type { BlockNode } from "../document/document.ts"

/** A configured node's props; undefined for a misconfigured one, which has none. */
export const propsOf = (node: BlockNode | undefined): unknown =>
  node?._tag === "Configured" ? node.props : undefined

/** A misconfigured node's errors; none for a configured one. */
export const errorsOf = (node: BlockNode | undefined): ReadonlyArray<ConfigError> =>
  node?._tag === "Misconfigured" ? node.errors : []
