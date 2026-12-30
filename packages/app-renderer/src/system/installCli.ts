import { Effect } from "effect"
import type { RpcClientError } from "effect/rpc"
import type { CliInstallError, EngineClient, Forbidden } from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"

const NOT_INSTALLED = failureLines(", so nothing was installed")

const notInstalled = (
  error: CliInstallError | Forbidden | RpcClientError.RpcClientError,
): string => {
  switch (error._tag) {
    case "CliInstallError":
      return error.message
    case "Forbidden":
      return NOT_INSTALLED.refused(error.command)
    case "RpcClientError":
      return NOT_INSTALLED.unanswered(error)
  }
}

export interface CliInstallState {
  readonly installing: boolean
  readonly said: string | undefined
}

export const NOT_INSTALLING: CliInstallState = { installing: false, said: undefined }

export function installCli(engine: EngineClient, tell: (state: CliInstallState) => void) {
  let said: string | undefined
  tell({ installing: true, said })
  Effect.runFork(
    engine.InstallCli().pipe(
      Effect.catch((error) => Effect.sync(() => (said = notInstalled(error)))),
      catchUnlessInterrupted((cause) => Effect.sync(() => (said = NOT_INSTALLED.failed(cause)))),
      Effect.ensuring(Effect.sync(() => tell({ installing: false, said }))),
    ),
  )
}
