/** Fails unless each e2e test ran in exactly one of CI's parts, by the parts' JSON reports. */
import { globSync, readFileSync } from "node:fs"
import path from "node:path"
import type { JSONReport, JSONReportSuite } from "@playwright/test/reporter"

interface Test {
  readonly id: string
  readonly name: string
  readonly ran: boolean
}

const testsIn = (
  suites: ReadonlyArray<JSONReportSuite>,
  around: ReadonlyArray<string> = [],
): ReadonlyArray<Test> =>
  suites.flatMap((suite) => {
    const titles = [...around, suite.title]
    return [
      ...suite.specs.map(({ id, title, tests }) => ({
        id,
        name: [...titles, title].join(" › "),
        ran: tests.some(({ results }) => results.length > 0),
      })),
      ...testsIn(suite.suites ?? [], titles),
    ]
  })

const [folder] = process.argv.slice(2)
if (folder === undefined) throw new Error("usage: e2e-parts.ts <folder of CI's e2e artifacts>")

/** The tests of each `<artifact>-<attempt>` folder's report, by its last attempt. */
const lastAttempts = (pattern: string, file: string) => {
  const last = new Map<string, number>()
  for (const name of globSync(pattern, { cwd: folder })) {
    const [, artifact = "", attempt = ""] = /^(.+)-(\d+)$/u.exec(name) ?? []
    if (Number(attempt) > (last.get(artifact) ?? 0)) last.set(artifact, Number(attempt))
  }
  return [...last].map(([artifact, attempt]) => {
    const report: JSONReport = JSON.parse(
      readFileSync(path.join(folder, `${artifact}-${attempt}`, file), "utf8"),
    )
    return { artifact, tests: testsIn(report.suites) }
  })
}

const listed = new Map(
  lastAttempts("e2e-listed-*", "e2e-listed.json").flatMap(({ tests }) =>
    tests.map(({ id, name }) => [id, name] as const),
  ),
)
const ran = new Map<string, { readonly name: string; readonly parts: string[] }>()
for (const { artifact, tests } of lastAttempts("e2e-ran-*", "e2e-ran.json"))
  for (const { id, name, ran: didRun } of tests) {
    if (!didRun) continue
    const entry = ran.get(id) ?? { name, parts: [] }
    ran.set(id, entry)
    entry.parts.push(artifact.replace("e2e-ran-", ""))
  }

const problems = [
  ...(listed.size === 0 ? [`No list of all tests, or an empty one, in ${folder}.`] : []),
  ...[...listed].filter(([id]) => !ran.has(id)).map(([, name]) => `Ran in no part: ${name}`),
  ...[...ran].flatMap(([id, { name, parts }]) => [
    ...(parts.length > 1 ? [`Ran in parts ${parts.sort().join(" and ")}: ${name}`] : []),
    ...(listed.has(id) ? [] : [`Ran, and isn't in the list: ${name}`]),
  ]),
]
for (const problem of problems) console.error(problem)
if (problems.length > 0) process.exit(1)
console.log(`Each of the ${listed.size} e2e tests ran in one part.`)
