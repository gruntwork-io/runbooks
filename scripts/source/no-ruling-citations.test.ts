import { describe, expect, it } from "bun:test"
import path from "node:path"
import { trackedText } from "./tracked-text.ts"

const REPO = path.resolve(import.meta.dirname, "../..")

const FORMS = [
  String.raw`\bruling(?:-[0-9]|(?!-))`,
  String.raw`\bruled\b(?![\s-]{1,3}out\b)`,
  String.raw`(?<!\ban?\s{1,3})\bdecisions?[\s#(-]{0,3}(?:no\.?\s{0,2}|number\s{1,2})?[0-9]`,
  String.raw`\bitem\s{1,3}[0-9]{1,3}[a-z]?\s{1,3}of\s{1,3}the\s{1,3}(?:\w{1,20}\s{1,3})?(?:form|page)\b`,
  String.raw`\bdecisions?\s{1,3}(?:page|form)`,
  String.raw`\bchoices\s{1,3}page\b`,
  String.raw`\bthe\s{1,3}human\b(?!-)`,
  String.raw`\(H[0-9]{1,3}[a-z]?\)`,
  String.raw`\bform\s{1,3}of\s{1,3}20[0-9]{2}-[0-9]{2}-[0-9]{2}\b`,
  String.raw`\bthe\s{1,3}lead's\b`,
  String.raw`[(,]\s{0,3}(?-i:R)[0-9]{1,3}[a-z]?\)`,
  String.raw`\breview\s{1,3}of\s{1,3}(?:#[0-9]|rebuild/)`,
  String.raw`#[0-9]{1,6}(?:'s)?\s{1,3}review\b`,
  String.raw`\brunbooks-reviewer\b|\bthe\s{1,3}reviewer's\b`,
  String.raw`\bround\s{1,3}[0-9]{1,2}\b(?=\s{0,3}[,:;.)])`,
  String.raw`\bfindings?\s{1,3}#?[0-9]{1,3}[a-z]?(?=\s{0,3}(?:[,:;.)(]|and\b|$))`,
  String.raw`\baudit(?:'s)?\s{1,3}(?:20[0-9]{2}-[0-9]{2}-[0-9]{2}|[a-z]{1,2}[0-9]{1,3}[a-z]?\b)|\baudit's\s{1,3}[0-9]`,
  String.raw`\bsurvivor\s{1,3}[a-z]{1,2}-?[0-9]`,
]
const CITATION = new RegExp(FORMS.join("|"), "i")

const LEFT_OUT = (file: string): boolean => file === "scripts/source/no-ruling-citations.test.ts"

const LEADER = /^\s*(\/\/+|\{?\/\*+|\*+|#+|<!--|>)?\s*/

const leaderOf = (line: string): string =>
  (LEADER.exec(line)?.[1] ?? "").replace(/^\{?\/(?=\*)/, "").replace(/(.)\1+/g, "$1")

const ITEM = /^[-*+#>]\s/

const continuation = (line: string, next: string | undefined): string | undefined => {
  if (next === undefined) return undefined
  const rest = leaderOf(next) === leaderOf(line) ? next.replace(LEADER, "") : next.trimStart()
  return ITEM.test(rest) ? undefined : rest
}

const citationsIn = (text: string): string[] => {
  const lines = text.split("\n")
  return lines.flatMap((line, at) => {
    const rest = continuation(line, lines[at + 1])
    const joined = rest === undefined ? line : `${line} ${rest}`
    const start = joined.search(CITATION)
    return start !== -1 && start < line.length ? [`${at + 1}: ${line.trim()}`] : []
  })
}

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
  "// See ruling-10.",
  "const ruling_10 = true",
  "// The rulingNotes say so.",
  "// Audit 2026-11-19, finding 3: the hooks run.",
  "// Review of #1772, round 2, finding 3: the hint joined the scopes.",
  "// Review of rebuild/main at ea085423, finding 36.",
  "// Review of #1716: a rate limit's 403 is not the token's fault.",
  "// The two providers the entry points serve (the lead's R1):",
  'it("says the provider\'s words (R2)", () => {})',
  "// provider and host it is pinned to (the contract suite's doc, R4).",
  "// a value a form gave may be anything (finding 2, 2026-11-29).",
  "// The engine quoted 40 characters (#1768, round 2).",
  "// Both fixed: findings 2 and 3.",
  "// API audit B7: every failure was a FileNotFoundError.",
  "// Kept as the platform audit's 4 says.",
  "// #770's review: it ended with 0 here.",
  "// Pinned since the (#1783 review).",
  "// runbooks-reviewer on #831: a cloned repository is no one's.",
  "// The reviewer's probe: 70 variables of one value each.",
  "// survivor m13b: the block a client links to.",
  "// From the review of rebuild/main at ea085423.",
  "// Pinned by the review of  #1716.",
  "// From #770's  review.",
  "// The  reviewer's swap found it.",
  "// As the  lead's choice says.",
  "// Kept as (R2b) says.",
  "// Kept as (the contract suite's doc,  R4).",
  "// Fixed in round 2, as the hint showed.",
  "// Found in round 3: the card cut the names.",
  "// Fixed in round 2; the hint joined them.",
  "// Fixed in round 2.",
  "// Fixed in round  2.",
  "// Found in round 3 : the card cut the names.",
  "// The host echoed the token: finding  3.",
  "// The host echoed the token: finding #3.",
  "// The host echoed the token: finding 3b.",
  "// Fixed as finding 3: the host echoed the token.",
  "// Fixed as finding 3; the host echoed the token.",
  "// Fixed as finding 36.",
  "// The host echoed the token (finding 3).",
  "// The host echoed the token: finding 3 (follow-up).",
  "// The host echoed the token, as in finding 3",
  "// Kept as the API audit's B7 says.",
  "// API audit  B7: the stat failed.",
  "// or `include` any file (audit 2026-11-19).",
  "// API audit B7a: the stat failed.",
  "// Kept as the platform audit's  4 says.",
  "// survivor  m13b: the block a client links to.",
  "// survivor r-4: a check of scheme and host alone.",
]

const PLAIN = [
  "// Merged on 2026-12-03 (row 4u).",
  "// Fixed in #1772: a value with braces filled in.",
  "const decision = await choose()",
  "// A symlink is ruled out: it could leave the folder.",
  "// The ruling-free path.",
  "// Shown with the human-readable name.",
  "// Item 3 of the list is the default.",
  "// The person made a decision 3 times.",
  "// The block holds a form of 20 fields.",
  "// The court's overruling of it.",
  "npm install --no-fund --no-audit 2>&1",
  "- Audit logs",
  "// so a reviewer reads other code than the compiler does.",
  "// The walk stops after finding 3 files.",
  "// The round trip takes 2 ms.",
  'const survivor = frame(page, "survivor")',
  "const both = Effect.zip(r1, r2)",
  "type Call<A, R2> = Effect.Effect<R2, never, A>",
  "// The retry waits longer from round 2 on.",
]

describe("citations of rulings, decisions, reviews and audits", () => {
  it.each(CITED)("are found in %p", (line) => {
    expect(citationsIn(line)).toEqual([`1: ${line}`])
  })

  it.each(PLAIN)("aren't found in %p", (line) => {
    expect(citationsIn(line)).toEqual([])
  })

  it("are found by the line they are on, once", () => {
    expect(citationsIn("// The setting.\n// Ruled on 2026-12-02.")).toEqual([
      "2: // Ruled on 2026-12-02.",
    ])
    expect(citationsIn("// Ruled on 2026-12-02.\n// The setting.")).toEqual([
      "1: // Ruled on 2026-12-02.",
    ])
  })

  it.each([
    ["/**\n * Kept as decision\n * 12 says.\n */", "2: * Kept as decision"],
    ["// The setting, from the\n// lead's choice.", "1: // The setting, from the"],
    ["# Kept as API audit\n# B7 says.", "1: # Kept as API audit"],
    ["/** Kept as decision\n * 12 says. */", "1: /** Kept as decision"],
    ["{/* Kept as decision\n * 12 says. */}", "1: {/* Kept as decision"],
    ["<!-- Kept as decision\n<!-- 12 says. -->", "1: <!-- Kept as decision"],
    ["> Kept as decision\n> 12 says.", "1: > Kept as decision"],
  ])("are found wrapped across two lines, once, on the line they start on: %p", (text, found) => {
    expect(citationsIn(text)).toEqual([found])
  })

  it("aren't found where the next line makes the words plain", () => {
    expect(citationsIn("// A symlink is ruled\n// out: it could leave the folder.")).toEqual([])
  })

  it.each([
    "The decision\n* 12 runs.",
    "The decision\n# 12 runs.",
    "The decision\n> 3 runs.",
    "The decision\n- 12 runs.",
    "// The decision\n// - 12 runs.",
    " * The decision\n * - 12 runs.",
  ])("aren't made by joining a line to the list item, heading or quote after it: %p", (text) => {
    expect(citationsIn(text)).toEqual([])
  })

  it.each([
    ["decision", "12"],
    ["decisions", "page"],
    ["item 3", "of the form"],
    ["the", "human"],
    ["form of", "2026-12-02"],
    ["choices", "page"],
    ["review of", "#1772"],
    ["#770's", "review"],
    ["round", "2,"],
    ["finding", "3:"],
    ["audit", "2026-11-19"],
    ["the", "lead's"],
    ["survivor", "m13b"],
  ])("aren't found, quickly, in %p, a long run of spaces, then %p", (before, after) => {
    const started = performance.now()
    expect(citationsIn(`// ${before}${" ".repeat(100_000)}${after}`)).toEqual([])
    expect(citationsIn(`// ${before}${" ".repeat(100_000)}\n// ${after}`)).toEqual([])
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it("aren't written in any tracked file: say the reason instead", () => {
    const found = trackedText(REPO)
      .filter(([file]) => !LEFT_OUT(file))
      .flatMap(([file, text]) => citationsIn(text).map((line) => `${file}:${line}`))
    expect(
      found,
      "State the reason in plain words instead of citing a ruling, decision, review, audit or finding. Each line below cites one:",
    ).toEqual([])
  })
})
