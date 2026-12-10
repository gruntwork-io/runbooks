import { randomBytes } from "node:crypto"
import path from "node:path"
import { Effect, FiberHandle, type Scope, Stream } from "effect"
import { AgentListener, NOT_LISTENING } from "@runbooks/core/domain/agentAccess/listener"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"
import {
  DEFAULT_PORT,
  HEADERS_FILE,
  TEST_PORT_VARIABLE,
} from "@runbooks/platform-node/mcp/contract"
import { listen, removeEndpointFiles } from "@runbooks/platform-node/mcp/listener"

export function agentPort(
  packaged: boolean,
  environment: Readonly<Record<string, string>>,
): number {
  const asked = environment[TEST_PORT_VARIABLE]
  if (packaged || asked === undefined || !/^\d{1,5}$/.test(asked)) return DEFAULT_PORT
  const port = Number(asked)
  return port <= 65_535 ? port : DEFAULT_PORT
}

export interface AgentAccessOptions {
  readonly userData: string
  readonly version: string
  readonly port: number
  readonly log: (line: string) => void
}

export const serveAgentAccess = (
  options: AgentAccessOptions,
): Effect.Effect<void, never, Scope.Scope | EngineServed | AgentListener> =>
  Effect.gen(function* () {
    yield* removeEndpointFiles(options.userData)
    const state = yield* AgentListener
    const headersFile = path.join(options.userData, HEADERS_FILE)
    const token = randomBytes(32).toString("base64url")
    const person = yield* makeInProcessClient("person")
    const agent = yield* makeInProcessClient("agent")
    const listener = yield* FiberHandle.make<void, never>()
    const listening = listen({ ...options, token, client: agent }).pipe(
      Effect.tap(({ url }) =>
        Effect.andThen(
          state.set({ _tag: "Listening", url, headersFile }),
          Effect.sync(() => options.log(`Agent access is on: agents reach the app at ${url}.`)),
        ),
      ),
      Effect.andThen(Effect.never),
      Effect.catchTag("ListenFailed", ({ message }) =>
        Effect.andThen(
          state.set({ _tag: "CannotListen", reason: message }),
          Effect.sync(() =>
            options.log(`Agent access is on, but no agent can reach the app: ${message}`),
          ),
        ),
      ),
      Effect.scoped,
    )
    yield* person.WatchSettings().pipe(
      Stream.map((view) => view.settings.agentAccess),
      Stream.changes,
      Stream.runForEach((on) =>
        on
          ? FiberHandle.run(listener, listening)
          : Effect.andThen(FiberHandle.clear(listener), state.set(NOT_LISTENING)),
      ),
      Effect.forkScoped,
    )
  })
