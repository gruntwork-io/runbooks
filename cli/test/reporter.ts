/**
 * Test result reporters: human-readable text and JUnit XML.
 */
import * as path from "node:path"
import { Effect } from "effect"
import { FileSystem } from "../../src/services/FileSystem.ts"
import type { RunbookTestSuite } from "./config.ts"

// ---------------------------------------------------------------------------
// Reporter interface
// ---------------------------------------------------------------------------

export interface Reporter {
  /** Render the whole report as one string. */
  render(suites: RunbookTestSuite[]): string
}

// ---------------------------------------------------------------------------
// Text reporter
// ---------------------------------------------------------------------------

export class TextReporter implements Reporter {
  private buf: string[] = []

  constructor(
    private verbose: boolean,
    /** When false, drop every ANSI escape, including any in captured script output. */
    private color = true,
  ) {}

  render(suites: RunbookTestSuite[]): string {
    this.buf = []
    let totalPassed = 0
    let totalFailed = 0
    let totalSkipped = 0
    let totalWarnings = 0
    let totalDuration = 0

    for (const suite of suites) {
      const relPath = relativePath(suite.runbookPath)

      if (this.verbose) {
        this.write(`\n── Summary: ${relPath} ──\n`)
      } else {
        this.write(`\n=== ${relPath} ===\n`)
      }

      for (const warning of suite.warnings) {
        this.write(`  \x1b[33m⚠ ${warning}\x1b[0m\n`)
      }

      for (const result of suite.results) {
        let icon: string
        let color: string
        if (result.status === "failed") {
          icon = "✗"
          color = "\x1b[31m"
        } else if (result.status === "skipped") {
          icon = "○"
          color = "\x1b[33m"
        } else {
          icon = "✓"
          color = "\x1b[32m"
        }
        const reset = "\x1b[0m"

        this.write(
          `  ${color}${icon}${reset} ${result.testCase} (${formatDuration(result.duration)})\n`,
        )

        if (result.error) {
          this.write(`    ${color}Error: ${result.error}${reset}\n`)
        }

        if (this.verbose) {
          for (const step of result.stepResults) {
            const stepIcon = step.passed ? "✓" : "✗"
            const stepColor = step.passed ? "\x1b[32m" : "\x1b[31m"

            let outputInfo = ""
            if (Object.keys(step.outputs).length > 0) {
              outputInfo = ` [${Object.keys(step.outputs).length} output(s)]`
            }

            this.write(
              `    ${stepColor}${stepIcon}${reset} ${step.block}: ${step.actualStatus}${outputInfo} (${formatDuration(step.duration)})\n`,
            )

            if (step.error && !step.errorDisplayed && step.error !== result.error) {
              this.write(`      Error: ${step.error}\n`)
            }
          }

          for (const ar of result.assertions) {
            const arIcon = ar.passed ? "✓" : "✗"
            const arColor = ar.passed ? "\x1b[32m" : "\x1b[31m"
            this.write(`    ${arColor}${arIcon}${reset} Assertion ${ar.type}\n`)
            if (ar.message) {
              this.write(`      ${ar.message}\n`)
            }
          }
        }
      }

      totalPassed += suite.passed
      totalFailed += suite.failed
      totalSkipped += suite.skipped
      totalWarnings += suite.warnings.length
      totalDuration += suite.duration
    }

    // Summary
    this.write("\n")
    const summaryColor = totalFailed > 0 ? "\x1b[31m" : "\x1b[32m"
    const reset = "\x1b[0m"
    const warnings =
      totalWarnings > 0
        ? `, \x1b[33m${totalWarnings} ${totalWarnings === 1 ? "warning" : "warnings"}${reset}`
        : ""
    this.write(
      `${summaryColor}Results: ${totalPassed} passed, ${totalFailed} failed, ${totalSkipped} skipped${reset}${warnings} (total: ${formatDuration(totalDuration)})\n`,
    )
    return this.buf.join("")
  }

  private write(s: string): void {
    this.buf.push(this.color ? s : stripAnsi(s))
  }
}

// ---------------------------------------------------------------------------
// JUnit XML reporter
// ---------------------------------------------------------------------------

export class JUnitReporter implements Reporter {
  render(suites: RunbookTestSuite[]): string {
    let totalTests = 0
    let totalFailures = 0
    let totalSkipped = 0
    let totalTime = 0

    const suiteXmls: string[] = []

    for (const suite of suites) {
      const cases: string[] = []

      for (const result of suite.results) {
        const className = path.basename(path.dirname(suite.runbookPath))
        const time = (result.duration / 1000).toFixed(3)

        let inner = ""
        if (result.status === "failed") {
          const details: string[] = []
          if (result.error) details.push(result.error)
          for (const step of result.stepResults) {
            if (!step.passed && step.error) {
              details.push(`Block ${step.block}: ${step.error}`)
            }
          }
          for (const ar of result.assertions) {
            if (!ar.passed && ar.message) {
              details.push(`Assertion ${ar.type}: ${ar.message}`)
            }
          }
          inner = `      <failure message="${escapeXml(result.error ?? "")}" type="TestFailure">${escapeXml(details.join("\n"))}</failure>\n`
        } else if (result.status === "skipped") {
          inner = "      <skipped/>\n"
        }

        cases.push(
          `    <testcase name="${escapeXml(result.testCase)}" classname="${escapeXml(className)}" time="${time}">\n${inner}    </testcase>`,
        )
      }

      // Warnings don't fail a test, so they go in the suite's error stream
      if (suite.warnings.length > 0) {
        cases.push(`    <system-err>${escapeXml(suite.warnings.join("\n"))}</system-err>`)
      }

      const suiteTime = (suite.duration / 1000).toFixed(3)
      suiteXmls.push(
        `  <testsuite name="${escapeXml(suite.runbookPath)}" tests="${suite.results.length}" failures="${suite.failed}" skipped="${suite.skipped}" time="${suiteTime}">\n${cases.join("\n")}\n  </testsuite>`,
      )

      totalTests += suite.results.length
      totalFailures += suite.failed
      totalSkipped += suite.skipped
      totalTime += suite.duration
    }

    const totalTimeStr = (totalTime / 1000).toFixed(3)
    return (
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<testsuites tests="${totalTests}" failures="${totalFailures}" skipped="${totalSkipped}" time="${totalTimeStr}">\n${suiteXmls.join("\n")}\n</testsuites>\n`
    )
  }
}

// ---------------------------------------------------------------------------
// Write results to file
// ---------------------------------------------------------------------------

/** Write the report to `filePath`. Fails when the file can't be written. */
export function reportToFile(reporter: Reporter, suites: RunbookTestSuite[], filePath: string) {
  const fileReporter = reporter instanceof TextReporter ? new TextReporter(false, false) : reporter
  return Effect.flatMap(FileSystem, (fs) => fs.writeFile(filePath, fileReporter.render(suites)))
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function relativePath(absPath: string): string {
  try {
    const rel = path.relative(process.cwd(), absPath)
    return rel || absPath
  } catch {
    return absPath
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}m`
}

// ANSI CSI sequences (colors, cursor movement) and OSC sequences (titles,
// hyperlinks), as emitted by colored script output.
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

// Characters XML 1.0 does not allow, even escaped. Strict JUnit parsers
// reject the whole file if one appears.
// eslint-disable-next-line no-control-regex
const XML_INVALID_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g

function stripAnsi(s: string): string {
  return s.replace(ANSI_REGEX, "")
}

function escapeXml(s: string): string {
  return stripAnsi(s)
    .replace(XML_INVALID_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}
