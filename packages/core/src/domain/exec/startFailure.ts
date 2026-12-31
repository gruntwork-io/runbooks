import { type SpawnError, startFailureCode } from "../../errors/index.ts"
import { isPwsh } from "./script.ts"

export const whyNotStarted = (error: SpawnError): string => {
  const { command, failure } = error
  switch (failure.why) {
    case "programMissing":
      return isPwsh(command)
        ? "PowerShell 7 isn't installed, or isn't on PATH. Install it and try again: https://learn.microsoft.com/powershell/scripting/install/installing-powershell"
        : "it isn't installed, or isn't on PATH. Install it and try again."
    case "folderMissing":
      return failure.fileInItsPlace
        ? `a file is in the place of the folder it runs in: ${failure.folder}.`
        : `the folder it runs in is gone: ${failure.folder}.`
    case "notPermitted":
      return failure.folder === undefined
        ? "you aren't allowed to run it."
        : `it can't open the folder it runs in: ${failure.folder}. Check that you can read it and the folders above it, then try again.`
    case "other":
      return `${error.reason ?? startFailureCode(error)}.`
  }
}

export const startFailureText = (error: SpawnError): string =>
  `Runbooks could not start ${error.command}: ${whyNotStarted(error)}`
