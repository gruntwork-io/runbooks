/** What a person reads when a command could not do what it was asked. */
import { markedInvisible } from "@runbooks/core/document/invisible"
import type { CliFailure, CommandName } from "./contract.ts"

/** What a stop says it did, by the command it stopped. */
const STOPPED: Record<CommandName, string> = {
  test: "Stopped by Ctrl-C or SIGTERM: the running block was cancelled, and nothing after it ran.",
  validate: "Stopped by Ctrl-C or SIGTERM: no more runbooks were checked.",
  mcp: "Stopped by Ctrl-C or SIGTERM.",
}

/** `command` is the one that failed, for what a failure says of it: `Cancelled`. */
export function describeFailure(failure: CliFailure, command: CommandName): string {
  return markedInvisible(failureWords(failure, command))
}

/** The words, which quote a path or a name the person gave or a runbook holds as they are. */
function failureWords(failure: CliFailure, command: CommandName): string {
  switch (failure._tag) {
    case "NoRunbooks":
      return `No runbook found in ${failure.patterns.join(", ")}.`
    case "PathNotFound":
      return `There is no file or folder at ${failure.path}.`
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
