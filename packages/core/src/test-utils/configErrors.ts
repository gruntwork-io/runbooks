import { byPlace, type ConfigError } from "../document/configError.ts"
import type { ParseResult } from "../document/document.ts"

/**
 * Every configuration error a parse lists, in file order: the runbook's, or
 * each block's, each once. The error that counts the rest (`MAX_ERRORS`)
 * is in every block that has none of its own listed, and is listed once.
 */
export function configErrors(result: ParseResult): ReadonlyArray<ConfigError> {
  if (result._tag === "Invalid") return result.errors
  const { document } = result
  return [
    ...new Set(
      document.blocks.flatMap((node) => (node._tag === "Misconfigured" ? node.errors : [])),
    ),
  ].sort(byPlace(document.file))
}
