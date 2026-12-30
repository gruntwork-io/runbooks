import { Effect, Stream } from "effect"
import type {
  AgentAccessState,
  AgentListenerView,
  ChangeSettingsResult,
  EngineClient,
  Settings,
  SettingsChange,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import { followSettings } from "../settings.ts"
import { makeStore, type Store } from "../store.ts"
import { type CliInstallState, installCli, NOT_INSTALLING } from "../system/installCli.ts"

type AccessSettings = Pick<Settings, "agentAccess" | "confirmAgentRuns">

export type AccessChange = Pick<SettingsChange, "agentAccess" | "confirmAgentRuns">

export interface AgentAccessView {
  readonly settings: AccessSettings | undefined
  readonly listener: AgentListenerView | undefined
  readonly agent: AgentAccessState["agent"]
  readonly open: boolean
  readonly changing: boolean
  readonly said: string | undefined
  readonly cli: CliInstallState & { readonly ended: number }
}

export interface AgentAccessControl {
  readonly engine: EngineClient
  readonly view: Store<AgentAccessView>
  readonly open: () => void
  readonly close: () => void
  readonly change: (change: AccessChange) => void
  readonly install: () => void
  readonly forgetInstallReason: () => void
  readonly start: () => () => void
}

const NOT_CHANGED = failureLines(", so the setting is as it was")

const accessOf = ({ agentAccess, confirmAgentRuns }: Settings): AccessSettings => ({
  agentAccess,
  confirmAgentRuns,
})

function readOnlyLine(problem: Extract<ChangeSettingsResult, { _tag: "ReadOnly" }>["problem"]) {
  switch (problem._tag) {
    case "Unreadable":
      return `The settings file can't be read, so Runbooks doesn't change it: ${problem.reason}`
    case "Newer":
      return `A newer Runbooks wrote the settings file (settings version ${problem.version}), so this one doesn't change it.`
    default: {
      const unhandled: never = problem
      throw new Error(`The window has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

const answered = (result: ChangeSettingsResult): Partial<AgentAccessView> =>
  result._tag === "Changed"
    ? { settings: accessOf(result.settings.settings), said: undefined }
    : { said: readOnlyLine(result.problem) }

export function agentAccessOf(engine: EngineClient): AgentAccessControl {
  const view = makeStore<AgentAccessView>({
    settings: undefined,
    listener: undefined,
    agent: null,
    open: false,
    changing: false,
    said: undefined,
    cli: { ...NOT_INSTALLING, ended: 0 },
  })
  const update = (change: Partial<AgentAccessView>) => view.set({ ...view.get(), ...change })
  return {
    engine,
    view,
    open: () => update({ open: true }),
    close: () => update({ open: false }),
    install: () => {
      if (view.get().cli.installing) return
      installCli(engine, (state) => {
        const ended = view.get().cli.ended + (state.installing ? 0 : 1)
        update({ cli: { ...state, ended } })
      })
    },
    forgetInstallReason: () => {
      const { cli } = view.get()
      if (cli.said !== undefined) update({ cli: { ...cli, said: undefined } })
    },
    change: (change) => {
      update({ changing: true, said: undefined })
      Effect.runFork(
        engine.ChangeSettings({ changes: change }).pipe(
          Effect.map(answered),
          Effect.catchTags({
            SettingsNotSaved: ({ message }) =>
              Effect.succeed({
                said: `The setting could not be saved, so it is as it was: ${message}`,
              }),
            Forbidden: ({ command }) => Effect.succeed({ said: NOT_CHANGED.refused(command) }),
            RpcClientError: (error) => Effect.succeed({ said: NOT_CHANGED.unanswered(error) }),
          }),
          catchUnlessInterrupted((cause) => Effect.succeed({ said: NOT_CHANGED.failed(cause) })),
          Effect.flatMap((next) => Effect.sync(() => update({ ...next, changing: false }))),
        ),
      )
    },
    start: () => {
      const fiber = Effect.runFork(
        Effect.all(
          [
            followSettings(engine, (settings) => update({ settings: accessOf(settings) })),
            Stream.runForEach(engine.WatchAgentListener(), ({ listener, agent }) =>
              Effect.sync(() => update({ listener, agent })),
            ).pipe(catchUnlessInterrupted(() => Effect.void)),
          ],
          { concurrency: 2, discard: true },
        ),
      )
      return () => fiber.interruptUnsafe()
    },
  }
}
