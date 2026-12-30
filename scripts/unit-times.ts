/** Writes scripts/unit-times.json, the milliseconds each unit test file takes, by the junit reports of CI runs. */
import { globSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileTimes } from "./unit-parts.ts"

const [folder] = process.argv.slice(2)
if (folder === undefined)
  throw new Error("usage: unit-times.ts <folder with a folder of artifacts for each CI run>")

/** The attempt in `unit-tests-<part>-<attempt>`. `unit-tests-<part>` gives its part, whose order makes no difference. */
const attemptOf = (report: string) => Number(path.dirname(report).split("-").at(-1))

const reports = globSync("*/unit-tests-*/unit-tests.xml", { cwd: folder }).sort(
  (a, b) => attemptOf(a) - attemptOf(b),
)
const runs = new Map<string, ReadonlyMap<string, number>>()
for (const report of reports) {
  const [run = ""] = report.split(path.sep)
  const ofReport = fileTimes(readFileSync(path.join(folder, report), "utf8"))
  runs.set(run, new Map([...(runs.get(run) ?? []), ...ofReport]))
}
const times = new Map<string, number[]>()
for (const ofRun of runs.values())
  for (const [file, milliseconds] of ofRun)
    times.set(file, [...(times.get(file) ?? []), milliseconds])
if (times.size === 0) {
  console.error(`No test file in the ${reports.length} unit-tests.xml reports below ${folder}.`)
  process.exit(1)
}

const files = Object.fromEntries(
  [...times]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([file, each]) => [file, Math.round(each.reduce((sum, ms) => sum + ms, 0) / each.length)]),
)
writeFileSync(
  path.join(import.meta.dir, "unit-times.json"),
  `${JSON.stringify({ version: 1, files }, null, 2)}\n`,
)
console.log(
  `Wrote the times of ${times.size} test files, from ${reports.length} reports of ${runs.size} ${runs.size === 1 ? "run" : "runs"}.`,
)
