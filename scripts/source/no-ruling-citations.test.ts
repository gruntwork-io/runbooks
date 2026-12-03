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

/**
 * The forms a citation takes, case ignored. Every gap is bounded, so no
 * line makes a form backtrack more than a few characters. Lines are read
 * one at a time: a citation wrapped across two, "decision" ending one line
 * and "12" starting the next, is missed.
 */
const FORMS = [
  // "ruling 10", "ruling10", "rulingNotes"; not "ruling-free" or "overruling".
  String.raw`\bruling(?!-)`,
  // "Ruled on 2026-12-02", "as the human ruled"; not "ruled out".
  String.raw`\bruled\b(?![\s-]{1,3}out\b)`,
  // "decision 12", "#12", "(12)", "-12", "no. 12"; not "a decision 3 times".
  String.raw`(?<!\ban?\s{1,3})\bdecisions?[\s#(-]{0,3}(?:no\.?\s{0,2}|number\s{1,2})?[0-9]`,
  // "item 4 of the second form"; not "item 3 of the list".
  String.raw`\bitem\s{1,3}[0-9]{1,3}[a-z]?\s{1,3}of\s{1,3}the\s{1,3}(?:\w{1,20}\s{1,3})?(?:form|page)\b`,
  // "the decisions page", "the decision form's item".
  String.raw`\bdecisions?\s{1,3}(?:page|form)`,
  // "the choices page".
  String.raw`\bchoices\s{1,3}page\b`,
  // "as the human asked", "the human's answer"; not "the human-readable".
  String.raw`\bthe\s{1,3}human\b(?!-)`,
  // "(H1)", "(H10)".
  String.raw`\(H[0-9]{1,3}[a-z]?\)`,
  // "the form of 2026-12-02"; not "a form of 20 fields".
  String.raw`\bform\s{1,3}of\s{1,3}20[0-9]{2}-[0-9]{2}-[0-9]{2}\b`,
]
const CITATION = new RegExp(FORMS.join("|"), "i")

/** This file, which names the forms it looks for, and the index. */
const LEFT_OUT = (file: string): boolean =>
  file.startsWith(".more9s/") || file === "scripts/source/no-ruling-citations.test.ts"

/** Each line of `text` that cites a ruling or a numbered decision, as `line: text`. */
const citationsIn = (text: string): string[] =>
  text.split("\n").flatMap((line, at) => (CITATION.test(line) ? [`${at + 1}: ${line.trim()}`] : []))

/** A line in each form a citation takes. */
const CITED = [
  "// The human's ruling 10 (2026-12-02): refuse http://",
  "// Ruling 7c's note says so.",
  "// Ruled on 2026-12-02.",
  'it("maps the ten MCP tools (decision 12)", () => {})',
  "// item 4 of the second form",
  "// the choices page's settings",
  'it("keeps the value (H1)", () => {})',
  "// Built as the human asked.",
  "// The decisions page lists it.",
  "// The decision form's item was the first.",
  "// Added from the form of 2026-12-02.",
  "// Kept as decision (12) says.",
  "// Kept as decision-12 says.",
  "// Kept as decision no. 12 says.",
  "// Kept as decisions 5 and 6 say.",
  'it("keeps the value (H10)", () => {})',
  "// See ruling10.",
  "const ruling_10 = true",
  "// The rulingNotes say so.",
]

/** Plain English and plain records, which cite nothing. */
const PLAIN = [
  "// Audit 2026-11-19, finding 3: the hooks run.",
  "// Merged on 2026-12-03 (row 4u).",
  "const decision = await choose()",
  "// A symlink is ruled out: it could leave the folder.",
  "// The ruling-free path.",
  "// Shown with the human-readable name.",
  "// Item 3 of the list is the default.",
  "// The person made a decision 3 times.",
  "// The block holds a form of 20 fields.",
  "// The court's overruling of it.",
]

describe("citations of rulings and decisions", () => {
  it.each(CITED)("are found in %p", (line) => {
    expect(citationsIn(line)).toEqual([`1: ${line}`])
  })

  it.each(PLAIN)("aren't found in %p", (line) => {
    expect(citationsIn(line)).toEqual([])
  })

  it("are found by the line they are on", () => {
    expect(citationsIn("// The setting.\n// Ruled on 2026-12-02.")).toEqual([
      "2: // Ruled on 2026-12-02.",
    ])
  })

  // A form split by a long run of spaces cites nothing, and each gap is
  // bounded, so the pattern reads such a line in linear time.
  it.each([
    ["decision", "12"],
    ["decisions", "page"],
    ["item 3", "of the form"],
    ["the", "human"],
    ["form of", "2026-12-02"],
    ["choices", "page"],
  ])("aren't found, quickly, in %p, a long run of spaces, then %p", (before, after) => {
    const started = performance.now()
    expect(citationsIn(`// ${before}${" ".repeat(100_000)}${after}`)).toEqual([])
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it("aren't written in any tracked file outside the index: say the reason instead", () => {
    const found = trackedText(REPO)
      .filter(([file]) => !LEFT_OUT(file))
      .flatMap(([file, text]) => citationsIn(text).map((line) => `${file}:${line}`))
    expect(
      found,
      "State the reason in plain words instead of citing a ruling or decision. Each line below cites one:",
    ).toEqual([])
  })
})
