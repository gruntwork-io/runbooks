import { readFileSync } from "node:fs"
import { type Ran, SKIPPED_ON_LINUX, skipProblems } from "./ci-skips.ts"

const TEST = /<testcase ([^>]*?)(?:\/>|>(.*?)<\/testcase>)/gsu
const ATTRIBUTE = /([a-z]+)="([^"]*)"/gu
const ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
}

const decoded = (text: string) =>
  text.replaceAll(/&(?:#(\d+)|([a-z]+));/gu, (whole, code?: string, name?: string) =>
    code === undefined ? (ENTITIES[name ?? ""] ?? whole) : String.fromCodePoint(Number(code)),
  )

/** The tests in a junit report of `bun test`, whose `classname` names the innermost `describe` first. */
const testsIn = (report: string): ReadonlyArray<Ran> =>
  [...report.matchAll(TEST)].map(([, attributes = "", inside = ""]) => {
    const of = new Map(
      [...attributes.matchAll(ATTRIBUTE)].map(([, name = "", value = ""]) => [name, value]),
    )
    const around = (of.get("classname") ?? "").split(" &gt; ").reverse()
    return {
      file: decoded(of.get("file") ?? ""),
      titles: [...around, of.get("name") ?? ""].filter((title) => title !== "").map(decoded),
      skipped: inside.includes("<skipped"),
    }
  })

if (import.meta.main) {
  const [report] = process.argv.slice(2)
  if (report === undefined) throw new Error("usage: check-unit-skips.ts <junit report>")
  const ran = testsIn(readFileSync(report, "utf8"))
  const problems =
    ran.length === 0 ? [`${report} holds no test.`] : skipProblems(ran, SKIPPED_ON_LINUX)
  for (const problem of problems) console.error(problem)
  if (problems.length > 0) process.exit(1)
  console.log(`${ran.length} tests, ${ran.filter(({ skipped }) => skipped).length} skipped.`)
}
