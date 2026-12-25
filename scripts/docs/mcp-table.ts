import { readFileSync } from "node:fs"
import path from "node:path"

const PAGE = path.join(import.meta.dirname, "../../docs/src/content/docs/commands/mcp.mdx")

/** The names in the first column of the MCP page's table under this header row, sorted. */
export const listed = (header: string): ReadonlyArray<string> =>
  [
    ...(readFileSync(PAGE, "utf8").split(header)[1]?.split("\n\n")[0] ?? "").matchAll(
      /^\| `(\w+)`/gm,
    ),
  ]
    .map(([, name]) => name ?? "")
    .sort()
