import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionId } from "@runbooks/core/protocol"
import { type EngineBridge, makeEngineClient } from "./engine.ts"
import { installDom } from "./testDom.ts"

// The window's modules load in a page, as in the app: some of what they
// import decides as it loads whether there is one (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { ask } = await import("./app.tsx")

// What the window shows, from what main answers over the bridge: each
// answer below is the JSON main sends.

/** A message the client sent, as main reads it. */
interface Sent {
  readonly _tag: string
  readonly id?: string
  readonly tag?: string
  readonly payload?: unknown
}

const SESSION = {
  session: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  name: "deep",
  path: "/runbooks/deep/runbook.mdx",
  blocks: 0,
  openedBy: "person",
}

/**
 * A bridge to a main that answers each command by its tag, on a later turn.
 * `asked` gets the payload of each `GetDocument` the client sends.
 */
const answering = (
  answers: Readonly<Record<string, (id: string) => unknown>>,
  asked: unknown[] = [],
): EngineBridge => {
  const listeners = new Set<(message: string) => void>()
  return {
    send: (text) => {
      const sent: Sent = JSON.parse(text)
      if (sent.tag === "GetDocument") asked.push(sent.payload)
      const answer = sent.tag === undefined ? undefined : answers[sent.tag]
      if (answer === undefined || sent.id === undefined) return
      const reply = JSON.stringify(answer(sent.id))
      setTimeout(() => {
        for (const listener of listeners) listener(reply)
      }, 0)
    },
    onMessage: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

const shownWith = (bridge: EngineBridge, wanted?: SessionId) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(makeEngineClient(bridge), (engine) => ask(engine, wanted))).pipe(
      Effect.timeout("2 seconds"),
    ),
  )

describe("what the window shows", () => {
  it("says the engine failed when it fails getting the runbook's document, instead of asking forever", async () => {
    // As main answered a runbook 500 blockquotes deep (runbooks-reviewer on #650).
    const shown = await shownWith(
      answering({
        ListSessions: (requestId) => ({
          _tag: "Exit",
          requestId,
          exit: { _tag: "Success", value: [SESSION] },
        }),
        GetDocument: (requestId) => ({
          _tag: "Exit",
          requestId,
          exit: {
            _tag: "Failure",
            cause: [
              {
                _tag: "Die",
                defect: { name: "RangeError", message: "Maximum call stack size exceeded" },
              },
            ],
          },
        }),
      }),
    )
    expect(shown).toEqual({
      _tag: "Failed",
      message:
        "The engine failed, so the window can't show the runbook: Maximum call stack size exceeded",
    })
  })

  it("is the runbook the engine opened last, when it has several open, with the settings", async () => {
    // As a second launch of the app leaves it: main opens its runbook, then reloads the page.
    const later = {
      ...SESSION,
      session: "9b2c1d3e-4f5a-4b6c-8d7e-0f1a2b3c4d5e",
      name: "later",
      path: "/runbooks/later/runbook.mdx",
    }
    const asked: unknown[] = []
    const shown = await shownWith(
      answering(
        {
          ListSessions: (requestId) => ({
            _tag: "Exit",
            requestId,
            exit: { _tag: "Success", value: [SESSION, later] },
          }),
          GetDocument: (requestId) => ({
            _tag: "Exit",
            requestId,
            exit: {
              _tag: "Success",
              value: {
                hash: `sha256:${"0".repeat(64)}`,
                tree: { type: "root", children: [] },
                blocks: [],
                warnings: [],
              },
            },
          }),
          GetSettings: (requestId) => ({
            _tag: "Exit",
            requestId,
            exit: {
              _tag: "Success",
              value: {
                settings: {
                  theme: "system",
                  instructionMode: true,
                  runbookWidth: null,
                  askAboutGeneratedFiles: true,
                  caBundleFile: null,
                  proxy: null,
                  agentAccess: false,
                  confirmAgentRuns: true,
                  recentGitHubHosts: [],
                  lastSelectedGitHubHost: null,
                  recentGitLabHosts: [],
                  lastSelectedGitLabHost: null,
                  hiddenInRunbooks: [],
                },
                file: "/data/settings.json",
                problems: [],
              },
            },
          }),
        },
        asked,
      ),
    )
    expect(shown).toMatchObject({
      _tag: "Runbook",
      session: { session: later.session, path: later.path },
      settings: { instructionMode: true },
    })
    expect(asked).toEqual([{ session: later.session }])
  })

  it("is the runbook a person opened last, not one an agent opened since, and the welcome screen while only an agent's is open", async () => {
    const agents = {
      ...SESSION,
      session: "9b2c1d3e-4f5a-4b6c-8d7e-0f1a2b3c4d5e",
      name: "agents",
      path: "/runbooks/agents/runbook.mdx",
      openedBy: "agent",
    }
    const listing = (sessions: ReadonlyArray<unknown>) => ({
      ListSessions: (requestId: string) => ({
        _tag: "Exit" as const,
        requestId,
        exit: { _tag: "Success" as const, value: sessions },
      }),
    })
    const asked: unknown[] = []
    const shown = await shownWith(
      answering(
        {
          ...listing([SESSION, agents]),
          GetDocument: (requestId) => ({
            _tag: "Exit",
            requestId,
            exit: {
              _tag: "Success",
              value: {
                hash: `sha256:${"0".repeat(64)}`,
                tree: { type: "root", children: [] },
                blocks: [],
                warnings: [],
              },
            },
          }),
          GetSettings: (requestId) => ({
            _tag: "Exit",
            requestId,
            exit: {
              _tag: "Success",
              value: {
                settings: {
                  theme: "system",
                  instructionMode: false,
                  runbookWidth: null,
                  askAboutGeneratedFiles: true,
                  caBundleFile: null,
                  proxy: null,
                  agentAccess: true,
                  confirmAgentRuns: true,
                  recentGitHubHosts: [],
                  lastSelectedGitHubHost: null,
                  recentGitLabHosts: [],
                  lastSelectedGitLabHost: null,
                  hiddenInRunbooks: [],
                },
                file: "/data/settings.json",
                problems: [],
              },
            },
          }),
        },
        asked,
      ),
    )
    expect(shown).toMatchObject({ _tag: "Runbook", session: { session: SESSION.session } })
    expect(asked).toEqual([{ session: SESSION.session }])
    expect(await shownWith(answering(listing([agents])))).toEqual({ _tag: "Welcome" })
  })

  it("is the session a switch or a reset opened, while it is open, else the one a person opened last", async () => {
    const first = SESSION.session
    const later = { ...SESSION, session: "9b2c1d3e-4f5a-4b6c-8d7e-0f1a2b3c4d5e", name: "later" }
    const picked = async (wanted: string) => {
      const asked: unknown[] = []
      await shownWith(
        answering(
          {
            ListSessions: (requestId) => ({
              _tag: "Exit",
              requestId,
              exit: { _tag: "Success", value: [SESSION, later] },
            }),
            // Which session's document the window asks for is the one it shows.
            GetDocument: (requestId) => ({
              _tag: "Exit",
              requestId,
              exit: {
                _tag: "Failure",
                cause: [{ _tag: "Die", defect: { name: "Error", message: "stop" } }],
              },
            }),
          },
          asked,
        ),
        Schema.decodeSync(SessionId)(wanted),
      )
      return asked
    }
    expect(await picked(first)).toEqual([{ session: first }])
    expect(await picked("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")).toEqual([
      { session: later.session },
    ])
  })

  it("is the welcome screen when the engine has no runbook open", async () => {
    const shown = await shownWith(
      answering({
        ListSessions: (requestId) => ({
          _tag: "Exit",
          requestId,
          exit: { _tag: "Success", value: [] },
        }),
      }),
    )
    expect(shown).toEqual({ _tag: "Welcome" })
  })
})
