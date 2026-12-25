import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Schema, type Scope } from "effect"
import { BlockId, DocumentView, SessionId, Settings } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { type Following, followingOf } from "./following.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
quickTimers()

const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed")
const blockId = Schema.decodeSync(BlockId)

const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: ["config", "size", "a", "b", "c", "d", "e", "f", "g", "h"].map((id, index) => ({
    _tag: "Configured",
    index,
    id,
    tag: "Example",
    block: "Example",
    class: id === "config" || id === "size" ? "form" : "task",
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

interface Engine {
  readonly following: Following
  /** Each request that has left the window, as its tag and block. */
  readonly sent: () => ReadonlyArray<string>
  /** Answers the oldest unanswered request of that name. */
  readonly answer: (name: string, value?: unknown) => Effect.Effect<void>
  readonly ask: <A>(request: Effect.Effect<A>) => Effect.Effect<Fiber.Fiber<A>, never, Scope.Scope>
}

const SETTLE = Effect.sleep("1 millis")

const withEngine = (body: (engine: Engine) => Effect.Effect<void, never, Scope.Scope>) => {
  const sent: Array<string> = []
  const held: Array<{ name: string; tag: string; done: (value: unknown) => void }> = []
  const main = fakeMain((tag, payload) => {
    const { block } = Schema.decodeUnknownSync(
      Schema.Struct({ block: Schema.optionalKey(Schema.String) }),
    )(payload)
    const name = block === undefined ? tag : `${tag} ${block}`
    sent.push(name)
    return new Promise((done) => {
      held.push({ name, tag, done })
    })
  })
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeEngineClient(main.bridge)
        yield* body({
          following: followingOf(client, SESSION, {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          }),
          sent: () => sent,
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
    ).pipe(Effect.timeout("60 seconds")),
  )
}

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

type Kind = "enter" | "run" | "stop"
interface Asked {
  readonly at: number
  readonly kind: Kind
  readonly block: string
  readonly name: string
  sentAt: number
  answeredAt: number
}

const TAGS = { enter: "SetValues", run: "RunBlock", stop: "CancelBlock" } as const

const orderOf = (seed: number) => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  const asked: Asked[] = []
  const dropped = new Set<Asked>()
  let clock = 0
  return withEngine(({ following, sent, answer, ask }) =>
    Effect.gen(function* () {
      let seen = 0
      const note = () => {
        for (const name of sent().slice(seen)) {
          const one = asked.find(
            (each) => each.name === name && each.sentAt === Infinity && !dropped.has(each),
          )
          if (one !== undefined) one.sentAt = ++clock
          seen += 1
        }
      }
      const reply = Effect.suspend(() => {
        const open = asked.filter((each) => each.sentAt < Infinity && each.answeredAt === Infinity)
        if (open.length === 0) return Effect.andThen(SETTLE, Effect.sync(note))
        const { name } = pick(open)
        const oldest = open.find((each) => each.name === name)!
        oldest.answeredAt = ++clock
        return Effect.andThen(answer(name), Effect.sync(note))
      })
      for (let count = 0; count < 14; count++) {
        const kind = pick(["enter", "enter", "run", "run", "stop"] as const)
        const block = pick(kind === "enter" ? ["config", "size", "a"] : ["a", "b"])
        if (random() < 0.4) yield* reply
        const name = `${TAGS[kind]} ${block}`
        // A Stop drops each run of its step that the window still holds.
        if (kind === "stop")
          for (const one of asked)
            if (one.kind === "run" && one.block === block && one.sentAt === Infinity)
              dropped.add(one)
        asked.push({ at: ++clock, kind, block, name, sentAt: Infinity, answeredAt: Infinity })
        yield* ask<unknown>(
          kind === "enter"
            ? following.enter(blockId(block), { region: "eu" })
            : following.act(blockId(block), { _tag: kind === "run" ? "RunBlock" : "CancelBlock" }),
        )
        yield* SETTLE
        note()
      }
      while (asked.some((each) => each.answeredAt === Infinity && !dropped.has(each))) yield* reply
      // None of the dropped runs was sent.
      expect(sent()).toHaveLength(asked.length - dropped.size)
    }),
  ).then(() => asked.filter((each) => !dropped.has(each)))
}

const ORDERS = 40
const brokenIn = async (
  broken: (earlier: Asked, later: Asked) => boolean,
): Promise<ReadonlyArray<string>> => {
  const found: string[] = []
  for (let seed = 0; seed < ORDERS; seed++) {
    const asked = await orderOf(seed)
    for (const later of asked)
      for (const earlier of asked)
        if (earlier.at < later.at && broken(earlier, later))
          found.push(`seed ${seed}: ${earlier.name}, then ${later.name}`)
  }
  return found.slice(0, 3)
}

describe("entries, runs and stops in random order", () => {
  it("send a run only after each entry before it, and keep a step's own order", async () => {
    expect(
      await brokenIn(
        (earlier, later) =>
          (later.kind === "run" && earlier.kind === "enter" && later.sentAt < earlier.sentAt) ||
          (later.block === earlier.block && later.sentAt < earlier.sentAt),
      ),
    ).toEqual([])
  }, 60_000)

  it("send no entry before a run that was asked for first", async () => {
    expect(
      await brokenIn(
        (earlier, later) =>
          earlier.kind === "run" && later.kind === "enter" && later.sentAt < earlier.sentAt,
      ),
    ).toEqual([])
  }, 60_000)
})
