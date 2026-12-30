/** Fails unless each unit test file ran in exactly one of CI's parts, by the parts' junit reports. */
import { execFileSync } from "node:child_process"
import { globSync, readFileSync } from "node:fs"
import path from "node:path"
import { lastAttempts } from "./e2e-parts.ts"

const FILE_SUITE = /^ {2}<testsuite [^>]*? file="([^"]*)"[^>]*? time="([^"]*)"/gmu
const TEST_FILE = /[._](?:test|spec)\.(?:[jt]sx?|[cm][jt]s)$/iu
const IGNORED_BY_TEST_UNIT = ["docs/**", "node_modules/**", "**/e2e/**/*.spec.ts"].map(
  (pattern) => new Bun.Glob(pattern),
)

/** The milliseconds each test file took, by a junit report of `bun test`; a `describe` is a suite inside its file's. */
export const fileTimes = (report: string): ReadonlyMap<string, number> =>
  new Map(
    [...report.matchAll(FILE_SUITE)].map(([, file = "", seconds = ""]) => [
      file,
      Number(seconds) * 1000,
    ]),
  )

const partList = (parts: ReadonlyMap<string, unknown>) => [...parts.keys()].sort().join(", ")

export const partProblems = (
  parts: ReadonlyMap<string, ReadonlyArray<string>>,
  listed: ReadonlySet<string>,
): ReadonlyArray<string> => {
  const ran = new Map<string, string[]>()
  for (const [part, files] of parts)
    for (const file of files) ran.set(file, [...(ran.get(file) ?? []), part])
  const problems = [
    ...[...listed].filter((file) => !ran.has(file)).map((file) => `Ran in no part: ${file}`),
    ...[...ran].flatMap(([file, ranIn]) => [
      ...(ranIn.length > 1 ? [`Ran in parts ${ranIn.sort().join(" and ")}: ${file}`] : []),
      ...(listed.has(file) ? [] : [`Ran, and isn't in the list: ${file}`]),
    ]),
  ]
  return problems.length === 0 ? [] : [...problems, `Read the reports of parts ${partList(parts)}.`]
}

if (import.meta.main) {
  const [folder] = process.argv.slice(2)
  if (folder === undefined)
    throw new Error("usage: unit-parts.ts <folder of CI's unit test artifacts>")
  const parts = new Map(
    lastAttempts(globSync("unit-tests-*", { cwd: folder })).map(({ artifact, name }) => [
      artifact.replace("unit-tests-", ""),
      [...fileTimes(readFileSync(path.join(folder, name, "unit-tests.xml"), "utf8")).keys()],
    ]),
  )
  const listed = new Set(
    execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
      .split("\0")
      .filter(
        (file) => TEST_FILE.test(file) && !IGNORED_BY_TEST_UNIT.some((glob) => glob.match(file)),
      ),
  )
  const problems =
    parts.size === 0 ? [`No report of any part in ${folder}.`] : partProblems(parts, listed)
  for (const problem of problems) console.error(problem)
  if (problems.length > 0) process.exit(1)
  console.log(
    `Each of the ${listed.size} unit test files ran in one of ${parts.size} parts, by the reports of parts ${partList(parts)}.`,
  )
}
