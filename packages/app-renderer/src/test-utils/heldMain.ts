/** The window's following over a main whose answers a test gives one by one. */
import { Effect, Fiber, Schema, type Scope } from "effect"
import { ApprovalId, BlockId, DocumentView, SessionId, Settings } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { type Following, followingOf } from "../following.ts"
import { SETTINGS } from "./settings.ts"

export const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed")
export const blockId = Schema.decodeSync(BlockId)
export const APPROVAL = Schema.decodeSync(ApprovalId)("a-1")

const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: ["config", "size", "a", "b", "c", "d", "e", "f", "g", "h", "owner"].map((id, index) => ({
    _tag: "Configured",
    index,
    id,
    tag: "Example",
    block: "Example",
    class: id === "config" || id === "size" || id === "owner" ? "form" : "task",
    span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
    step: true,
    effects: [],
  })),
  warnings: [],
})

const answerTo = (tag: string): unknown => {
  switch (tag) {
    case "RunBlock":
      return { _tag: "Started", run: "r-1" }
    case "CancelBlock":
      return "cancelled"
    case "ResetBlock":
      return "reset"
    case "SetValues":
      return { errors: {}, rejected: {}, unreviewed: [] }
    case "EnterOutputs":
      return { rejected: [] }
    default:
      return null
  }
}

/** What a request says of Submits. */
const Named = Schema.Struct({
  submit: Schema.optionalKey(Schema.String),
  follows: Schema.optionalKey(
    Schema.Array(Schema.Struct({ form: Schema.String, submit: Schema.String })),
  ),
})
type Named = typeof Named.Type

export interface Engine {
  readonly following: Following
  /** Each request that has left the window, as its tag and block. */
  readonly sent: () => ReadonlyArray<string>
  readonly payloads: () => ReadonlyArray<Named>
  /** Answers the oldest unanswered request of that name. */
  readonly answer: (name: string, value?: unknown) => Effect.Effect<void>
  readonly ask: <A>(request: Effect.Effect<A>) => Effect.Effect<Fiber.Fiber<A>, never, Scope.Scope>
}

export const SETTLE = Effect.sleep("30 millis")

export const heldEngine = (body: (engine: Engine) => Effect.Effect<void, never, Scope.Scope>) => {
  const sent: Array<string> = []
  const payloads: Array<Named> = []
  const held: Array<{ name: string; tag: string; done: (value: unknown) => void }> = []
  const main = fakeMain((tag, payload) => {
    const { block } = Schema.decodeUnknownSync(
      Schema.Struct({ block: Schema.optionalKey(Schema.String) }),
    )(payload)
    const name = block === undefined ? tag : `${tag} ${block}`
    sent.push(name)
    payloads.push(Schema.decodeUnknownSync(Named)(payload))
    return new Promise((done) => {
      held.push({ name, tag, done })
    })
  })
  return Effect.scoped(
    Effect.gen(function* () {
      const client = yield* makeEngineClient(main.bridge)
      yield* body({
        following: followingOf(client, SESSION, {
          document: OPENED,
          settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
        }),
        sent: () => sent,
        payloads: () => payloads,
        answer: (name, value) =>
          Effect.suspend(() => {
            const at = held.findIndex((request) => request.name === name)
            const request = held[at]
            if (request === undefined) return Effect.die(new Error(`nothing asked ${name}`))
            held.splice(at, 1)
            request.done(value === undefined ? answerTo(request.tag) : value)
            return SETTLE
          }),
        ask: (request) => Effect.forkScoped(request, { startImmediately: true }),
      })
    }),
  ).pipe(Effect.timeout("3 seconds"))
}
