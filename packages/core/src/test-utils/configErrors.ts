import { byPlace, type ConfigError } from "../document/configError.ts"
import type { ParseResult } from "../document/document.ts"

export function configErrors(result: ParseResult): ReadonlyArray<ConfigError> {
  if (result._tag === "Invalid") return result.errors
  const { document } = result
  return [
    ...new Set(
      document.blocks.flatMap((node) => (node._tag === "Misconfigured" ? node.errors : [])),
    ),
  ].sort(byPlace(document.file))
}
