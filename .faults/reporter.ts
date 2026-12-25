import { appendFileSync } from "node:fs"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { Reporter, TestCase, TestError, TestResult } from "@playwright/test/reporter"

const MOST_LINES = 14
const MOST_LETTERS = 240

const firstLinesOf = ({ message = "", location }: TestError) =>
  [
    ...stripVTControlCharacters(message)
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(0, MOST_LINES)
      .map((line) => line.slice(0, MOST_LETTERS)),
    ...(location === undefined ? [] : [`at ${path.basename(location.file)}:${location.line}`]),
  ].join("\n")

const tell = (status: string, errors: ReadonlyArray<TestError>) =>
  appendFileSync(
    process.env.TOLD ?? "",
    `${JSON.stringify({ status, errors: errors.map(firstLinesOf) })}\n`,
  )

export default class TellsTheTool implements Reporter {
  onTestEnd(_test: TestCase, { status, errors }: TestResult) {
    tell(status, errors)
  }
  onError(error: TestError) {
    tell("outside", [error])
  }
}
