import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import postcss from "postcss"
import { FIND_ACTIVE_HIGHLIGHT, FIND_MATCH_HIGHLIGHT } from "../find/matches.ts"
import { LOG_ACTIVE_HIGHLIGHT, LOG_MATCH_HIGHLIGHT } from "./highlights.ts"

const paintOf = (file: string, name: string): ReadonlyArray<string> => {
  const found: string[] = []
  postcss.parse(readFileSync(new URL(file, import.meta.url), "utf8")).walkRules((rule) => {
    if (rule.selector === `::highlight(${name})`)
      rule.walkDecls((declaration) => void found.push(`${declaration.prop}: ${declaration.value}`))
  })
  return found
}

describe("a log search's highlights", () => {
  it.each([
    ["a match", LOG_MATCH_HIGHLIGHT, FIND_MATCH_HIGHLIGHT],
    ["the current match", LOG_ACTIVE_HIGHLIGHT, FIND_ACTIVE_HIGHLIGHT],
  ])("paint %s in find in page's colours", (_which, log, find) => {
    const painted = paintOf("../app.css", log)
    expect(painted.length).toBeGreaterThan(0)
    expect(painted).toEqual(paintOf("../find/find.css", find))
  })
})
