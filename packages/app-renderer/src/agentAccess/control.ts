/**
 * Agent access as the window shows it, with or without a runbook open: the
 * `agentAccess` and `confirmAgentRuns` settings, where agents reach the
 * app and whether an agent is acting, as the engine says them
 * (`WatchSettings`, `WatchAgentListener`), and
 * the person's changes to the two settings (`ChangeSettings`). The window
 * keeps none of it: the engine's settings store owns the settings, and the
 * app's listener says where it listens.
 *
 * A change shows once the engine has saved it, and the switches are off
 * while it is asked. A change the engine does not make leaves the settings
 * as they were and says why (`said`), until the next change. When a watch
 * fails, the window keeps what it has, as `followSettings` does.
 */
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

/** The settings agent access is. */
type AccessSettings = Pick<Settings, "agentAccess" | "confirmAgentRuns">

/** A change to them the person asks for. */
export type AccessChange = Pick<SettingsChange, "agentAccess" | "confirmAgentRuns">

/** What the window shows of agent access now. */
export interface AgentAccessView {
  /** As the engine last said them. Undefined: not read yet. */
  readonly settings: AccessSettings | undefined
  /** Where agents reach the app, as the engine last said it. Undefined: not read yet. */
  readonly listener: AgentListenerView | undefined
  /** An agent acting, and what it last did, as the engine last said it. Null: none. */
  readonly agent: AgentAccessState["agent"]
  /** The AI Agent Access dialog is open. */
  readonly open: boolean
  /** A change was asked and not yet answered. */
  readonly changing: boolean
  /** Why the last change was not made. */
  readonly said: string | undefined
}

export interface AgentAccessControl {
  readonly view: Store<AgentAccessView>
  /** Opens the AI Agent Access dialog: what the menu's "AI Agent Access…" item calls. */
  readonly open: () => void
  readonly close: () => void
  /** Asks the engine, as the person, to change the settings `change` names. */
  readonly change: (change: AccessChange) => void
  /** Follows the engine, until the function it returns is called. */
  readonly start: () => () => void
}

const NOT_CHANGED = failureLines(", so the setting is as it was")

const accessOf = ({ agentAccess, confirmAgentRuns }: Settings): AccessSettings => ({
  agentAccess,
  confirmAgentRuns,
})

/** Why the engine kept the settings file as it is. */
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

/** The settings the engine answered with, or why it made no change. */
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
  })
  const update = (change: Partial<AgentAccessView>) => view.set({ ...view.get(), ...change })
  return {
    view,
    open: () => update({ open: true }),
    close: () => update({ open: false }),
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
