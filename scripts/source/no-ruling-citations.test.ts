/**
 * A comment, doc, test title or script says why the code does what it
 * does, in its own words. A citation of a ruling or a numbered decision
 * ("ruling 10 (2026-12-02)", "decision 12", "(H1)") points at a page a
 * reader of the repository can't open, so none is written. The index,
 * `.more9s/`, records what was chosen and is left out.
 */
import { describe, expect, it } from "bun:test"
import path from "node:path"
import { trackedText } from "./tracked-text.ts"

const REPO = path.resolve(import.meta.dirname, "../..")

const CITATION =
  /ruling|\bruled\b|decision\s*#?\s*[0-9]|item [0-9]+ of the|decisions? (page|form)|choices page|the human|\(H[0-9]\)|form of 20/i

/** This file, which names the forms it looks for, and the index. */
const LEFT_OUT = (file: string): boolean =>
  file.startsWith(".more9s/") || file === "scripts/source/no-ruling-citations.test.ts"

/** Each line of `text` that cites a ruling or a numbered decision, as `line: text`. */
const citationsIn = (text: string): string[] =>
  text.split("\n").flatMap((line, at) => (CITATION.test(line) ? [`${at + 1}: ${line.trim()}`] : []))

describe("citations of rulings and decisions", () => {
  it("are found in each form, and a plain date, an audit finding or a plan row is not one", () => {
    const text = [
      "// The human's ruling 10 (2026-12-02): refuse http://",
      "// Ruled on 2026-12-02.",
      'it("maps the ten MCP tools (decision 12)", () => {})',
      "// item 4 of the second form",
      "// the choices page's settings",
      'it("keeps the value (H1)", () => {})',
      "// Audit 2026-11-19, finding 3: the hooks run.",
      "// Merged on 2026-12-03 (row 4u).",
      "const decision = await choose()",
    ].join("\n")
    expect(citationsIn(text).map((line) => line.split(":")[0])).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ])
  })

  it("aren't written in any tracked file outside the index: say the reason instead", () => {
    const found = trackedText(REPO)
      .filter(([file]) => !LEFT_OUT(file))
      .flatMap(([file, text]) => citationsIn(text).map((line) => `${file}:${line}`))
    expect(found).toEqual([])
  })
})
