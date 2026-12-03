/**
 * e2e/fixtures.ts copies the window's `DRAG_THRESHOLD` for `dragBy`, as e2e/
 * imports nothing from packages/: this fails while the two differ.
 */
import { expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"

/** The number `file` declares by `pattern`'s one group. */
const declared = (file: string, pattern: RegExp): number => {
  const found = fs.readFileSync(path.join(import.meta.dir, "..", file), "utf8").match(pattern)
  if (found?.[1] === undefined) throw new Error(`${file} declares no DRAG_THRESHOLD`)
  return Number(found[1])
}

it("dragBy's DRAG_THRESHOLD is the window's", () => {
  expect(declared("e2e/fixtures.ts", /^const DRAG_THRESHOLD = (\d+(?:\.\d+)?)$/m)).toBe(
    declared(
      "packages/app-renderer/src/files/width.ts",
      /^export const DRAG_THRESHOLD = (\d+(?:\.\d+)?)$/m,
    ),
  )
})
