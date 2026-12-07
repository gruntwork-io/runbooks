/**
 * The app's MCP listener follows the `agentAccess` setting: it listens
 * (`listen`, platform-node's listener.ts) while access is on, and stops
 * when it goes off, which ends the calls in flight. Each call is sent with
 * an agent's client, so the engine refuses what an agent may not do, and
 * holds what waits for the person's approval for the window to answer.
 *
 * - The bearer token is made once a launch, as today's is: turning access
 *   off and on again keeps it, and a client registered with it keeps
 *   working until the app quits.
 * - It listens on `DEFAULT_PORT`. An app that is not packaged (Electron's
 *   `app.isPackaged`, which an environment can set true with
 *   ELECTRON_FORCE_IS_PACKAGED: that app keeps `DEFAULT_PORT`) listens on
 *   the port RUNBOOKS_TEST_AGENT_PORT names instead, 0 for any free one, so
 *   e2e runs on one machine do not collide (`agentPort`).
 * - The endpoint's files an earlier run left, as a crash does, are removed
 *   when it starts, before access is read.
 * - A listener that cannot start, as when another app holds the port, is
 *   logged, and the app goes on without it.
 * - It says where agents reach the app (`AgentListener`), which the engine
 *   serves the window (`WatchAgentListener`): listening at its URL, unable
 *   to and why, or, once access is off and it has stopped, not listening.
 */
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

/** The port the listener asks for: `DEFAULT_PORT`, unless an app that is not packaged names one. */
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
  /** Where the endpoint's files go: the app's user data folder. */
  readonly userData: string
  readonly version: string
  /** `agentPort`'s. */
  readonly port: number
  readonly log: (line: string) => void
}

/**
 * Listens for agents while the engine in context has agent access on,
 * until the scope closes.
 */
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
