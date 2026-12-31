import { markedInvisible } from "@runbooks/core/document/invisible"
import { NOT_A_RUNBOOK } from "@runbooks/core/document/runbookFile"
import { shownPath } from "./configProblems.ts"
import type { CliFailure, CommandName } from "./contract.ts"
import { TEST_FILE } from "./runbookPaths.ts"

export const STOPPED_BY = "Ctrl-C, SIGTERM or a closed terminal"

const STOPPED: Record<CommandName, string> = {
  test: `Stopped by ${STOPPED_BY}: the running block was cancelled, and nothing after it ran.`,
  validate: `Stopped by ${STOPPED_BY}: no more runbooks were checked.`,
  mcp: `Stopped by ${STOPPED_BY}.`,
}

const NAMED_AT_MOST = 10

export function untestedWords(runbooks: ReadonlyArray<string>, cwd: string): string {
  const named = runbooks
    .slice(0, NAMED_AT_MOST)
    .map((file) => shownPath(file, cwd))
    .join(", ")
  if (runbooks.length === 1) return `${named} has no ${TEST_FILE} next to it, so it was not tested.`
  const more = runbooks.length - NAMED_AT_MOST
  return `${runbooks.length} runbooks have no ${TEST_FILE} next to them, so they were not tested: ${named}${more > 0 ? ` and ${more} more` : ""}.`
}

export function describeFailure(failure: CliFailure, command: CommandName, cwd: string): string {
  return markedInvisible(failureWords(failure, command, cwd))
}

function failureWords(failure: CliFailure, command: CommandName, cwd: string): string {
  switch (failure._tag) {
    case "NoRunbooks":
      return `No runbook found in ${failure.patterns.join(", ")}.`
    case "NoTestFiles":
      return untestedWords(failure.runbooks, cwd)
    case "PathNotFound":
      return `There is no file or folder at ${failure.path}.`
    case "NotARunbook":
      return `${shownPath(failure.path, cwd)}: ${NOT_A_RUNBOOK}`
    case "Unreadable":
      return `${failure.path} could not be read: ${failure.message}`
    case "TooManyFiles":
      return `${failure.path} holds more than ${failure.limit} files and folders. Name a smaller folder.`
    case "TestCaseNotFound":
      return `No test case is named ${failure.name} in the ${failure.runbooks} runbooks tested.`
    case "BadFlag":
      return `${failure.flag}: ${failure.message}`
    case "Cancelled":
      return STOPPED[command]
    case "NoTempFolder":
      return `A temporary folder to open the runbooks in could not be made: ${failure.message}. Set TMPDIR (TEMP on Windows) to a folder you can write to.`
    default: {
      const unhandled: never = failure
      throw new Error(`Unhandled CLI failure: ${JSON.stringify(unhandled)}`)
    }
  }
}
