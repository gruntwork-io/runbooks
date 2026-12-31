import path from "node:path"
import {
  markedInvisible,
  markedKeepingColour,
  markedOneLine,
} from "@runbooks/core/document/invisible"
import { isSafeShellWord, shellQuote, shellWord } from "@runbooks/core/domain/exec/blockEnv"
import { Schema } from "effect"
import { describeFailure } from "./cliFailure.ts"
import { problemLines, shownPath } from "./configProblems.ts"
import { type TestOutputFormat, TestReport, type TestCaseReport } from "./contract.ts"

const seconds = (millis: number) => `${(millis / 1000).toFixed(2)}s`

const ICON = { passed: "✓", failed: "✗", skipped: "○" } as const

const indented = (lines: string, by: string) =>
  lines
    .split("\n")
    .map((line) => `${by}${line}`)
    .join("\n")

interface Line {
  readonly text: string
  readonly colour: boolean
}

const plain = (words: string): Line => ({ text: words, colour: false })

function testLines(test: TestCaseReport, verbose: boolean): Line[] {
  const lines = [
    plain(`  ${ICON[test.outcome]} ${markedOneLine(test.name)} (${seconds(test.durationMillis)})`),
  ]
  if (test.message !== undefined) lines.push(plain(indented(`Error: ${test.message}`, "    ")))
  for (const step of test.steps) {
    if (verbose || !step.passed) {
      const start = step.neverStarted === undefined ? "" : ", never started"
      const exit = step.exitCode === undefined ? "" : `, exit ${step.exitCode}`
      lines.push(
        plain(
          `    ${step.passed ? "✓" : "✗"} ${step.block}: ${step.actual}${start} (expected ${step.expected}${exit}, ${seconds(step.durationMillis)})`,
        ),
      )
    }
    if (step.log !== undefined && !step.passed)
      lines.push({ text: indented(step.log, "      | "), colour: true })
    for (const a of step.assertions)
      if (verbose || !a.passed)
        lines.push(
          plain(`      ${a.passed ? "✓" : "✗"} ${a.type}${a.message ? `: ${a.message}` : ""}`),
        )
  }
  for (const a of test.assertions)
    if (verbose || !a.passed)
      lines.push(plain(`    ${a.passed ? "✓" : "✗"} ${a.type}${a.message ? `: ${a.message}` : ""}`))
  return lines
}

function text(report: TestReport, cwd: string, verbose: boolean): string {
  const lines: Line[] = []
  for (const runbook of report.runbooks) {
    lines.push(plain(""), plain(`=== ${shownPath(runbook.path, cwd)} ===`))
    for (const problem of [...runbook.errors, ...runbook.warnings])
      lines.push(...problemLines(problem, cwd).map((line) => plain(`  ${line}`)))
    for (const test of runbook.tests) lines.push(...testLines(test, verbose))
  }
  const { passed, failed, skipped, warnings } = report.summary
  const total = report.runbooks.reduce((n, r) => n + r.durationMillis, 0)
  lines.push(
    plain(""),
    plain(
      `Results: ${passed} passed, ${failed} failed, ${skipped} skipped${warnings > 0 ? `, ${warnings} ${warnings === 1 ? "warning" : "warnings"}` : ""} (total: ${seconds(total)})`,
    ),
  )
  if (report.fuzzSeed !== undefined)
    lines.push(
      plain(
        `Fuzz seed: ${report.fuzzSeed} (${fuzzSeedFlag(report.fuzzSeed)} draws the same values)`,
      ),
    )
  if (report.failure !== undefined) lines.push(plain(describeFailure(report.failure, "test", cwd)))
  return lines
    .map((line) => (line.colour ? markedKeepingColour(line.text) : markedInvisible(line.text)))
    .join("\n")
}

/** effect's parser reads a value that starts with - as a flag, so that seed goes after =. */
function fuzzSeedFlag(seed: string): string {
  const word = isSafeShellWord(seed) ? shellWord(seed) : shellQuote(seed)
  return seed.startsWith("-") ? `--fuzz-seed=${word}` : `--fuzz-seed ${word}`
}

const ESCAPE = 0x1b

/** XML 1.0 allows no control character but tab, newline and carriage return. */
function xmlCharacters(value: string): string {
  let kept = ""
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === ESCAPE && value[i + 1] === "[") {
      i += 2
      while (i < value.length && !/[A-Za-z]/u.test(value[i]!)) i++
      continue
    }
    if (code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) kept += value[i]
  }
  return kept
}

const xml = (value: string) =>
  xmlCharacters(value)
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;")

const RUN_SUITE = "runbooks test"

function junit(report: TestReport, cwd: string): string {
  const properties =
    report.fuzzSeed === undefined
      ? []
      : [
          `    <properties>\n      <property name="fuzzSeed" value="${xml(report.fuzzSeed)}"/>\n    </properties>`,
        ]
  const suites = report.runbooks.map((runbook) => {
    const className = path.basename(path.dirname(runbook.path))
    const cases = runbook.tests.map((test) => {
      let inner = ""
      if (test.outcome === "failed") {
        const details = [
          ...(test.message === undefined ? [] : [test.message]),
          ...test.steps.flatMap((s) => (s.passed || s.log === undefined ? [] : [s.log])),
        ]
        inner = `      <failure message="${xml(test.message ?? "")}" type="TestFailure">${xml(details.join("\n"))}</failure>\n`
      } else if (test.outcome === "skipped") inner = "      <skipped/>\n"
      return `    <testcase name="${xml(test.name)}" classname="${xml(className)}" time="${(test.durationMillis / 1000).toFixed(3)}">\n${inner}    </testcase>`
    })
    const problems = [...runbook.errors, ...runbook.warnings].map((p) => p.message)
    if (problems.length > 0) cases.push(`    <system-err>${xml(problems.join("\n"))}</system-err>`)
    const failures = runbook.tests.filter((t) => t.outcome === "failed").length
    const skipped = runbook.tests.filter((t) => t.outcome === "skipped").length
    return `  <testsuite name="${xml(runbook.path)}" tests="${runbook.tests.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${(runbook.durationMillis / 1000).toFixed(3)}">\n${[...properties, ...cases].join("\n")}\n  </testsuite>`
  })
  if (report.failure !== undefined) {
    const words = xml(describeFailure(report.failure, "test", cwd))
    const testcase = `    <testcase name="${RUN_SUITE}" classname="${RUN_SUITE}" time="0.000">\n      <error message="${words}" type="${report.failure._tag}">${words}</error>\n    </testcase>`
    suites.push(
      `  <testsuite name="${RUN_SUITE}" tests="1" failures="0" errors="1" skipped="0" time="0.000">\n${[...properties, testcase].join("\n")}\n  </testsuite>`,
    )
  }
  const { passed, failed, skipped } = report.summary
  const errors = report.failure === undefined ? 0 : 1
  const time = report.runbooks.reduce((n, r) => n + r.durationMillis, 0)
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${passed + failed + skipped + errors}" failures="${failed}" errors="${errors}" skipped="${skipped}" time="${(time / 1000).toFixed(3)}">\n${suites.join("\n")}\n</testsuites>\n`
}

const encode = Schema.encodeSync(TestReport)

export function renderTestReport(
  report: TestReport,
  format: TestOutputFormat,
  options: { readonly cwd: string; readonly verbose: boolean },
): string {
  switch (format) {
    case "json":
      return `${JSON.stringify(encode(report), null, 2)}\n`
    case "junit":
      return junit(report, options.cwd)
    case "text":
      return `${text(report, options.cwd, options.verbose)}\n`
    default: {
      const unhandled: never = format
      throw new Error(`Unhandled output format: ${String(unhandled)}`)
    }
  }
}
