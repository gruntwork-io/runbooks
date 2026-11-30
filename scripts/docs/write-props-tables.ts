/**
 * `just props-tables`: writes each block's props table into its docs page,
 * blocks/<folder>/docs.mdx, between the page's markers (`TABLE_START`,
 * `TABLE_END`). A page without them is left as it is. Exits 1, naming each
 * prop at fault, when a block's table can't be generated, and each block
 * with no page; then no page is written.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Result } from "effect"
import * as registry from "@runbooks/blocks"
import { isAlias } from "@runbooks/blocks-core/registry"
import { folderOf, problemMessage, propRows, propsTable, tableRegion } from "./props-table.ts"

const BLOCKS = path.join(import.meta.dir, "..", "..", "blocks")

const writes: Array<{ readonly file: string; readonly page: string }> = []
const failures: string[] = []
for (const [tag, entry] of Object.entries(registry)) {
  if (isAlias(entry)) continue
  const file = path.join(BLOCKS, folderOf(entry.name), "docs.mdx")
  if (!existsSync(file)) {
    failures.push(
      `${tag}: no docs page at ${path.relative(process.cwd(), file)}. Write it, with the table markers under its Props heading.`,
    )
    continue
  }
  const page = readFileSync(file, "utf8")
  const region = tableRegion(page)
  if (region.kind === "none") continue
  if (region.kind === "malformed") {
    failures.push(
      `${tag}: ${path.relative(process.cwd(), file)} has its table markers out of order or twice.`,
    )
    continue
  }
  const rows = propRows(registry, tag)
  if (Result.isFailure(rows)) failures.push(...rows.failure.map(problemMessage))
  else writes.push({ file, page: `${region.before}${propsTable(rows.success)}${region.after}` })
}
if (failures.length > 0) {
  for (const failure of failures) console.error(failure)
  process.exit(1)
}
for (const { file, page } of writes) writeFileSync(file, page)
console.log(`Wrote ${writes.length} props tables.`)
