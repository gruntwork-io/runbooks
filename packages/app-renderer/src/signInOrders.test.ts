import { describe, expect, it } from "bun:test"
import { Effect, Fiber } from "effect"
import { blockId, heldEngine, SETTLE } from "./test-utils/heldMain.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
quickTimers()

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const TAGS = {
  enter: "SetValues",
  submit: "RunBlock",
  run: "RunBlock",
  signIn: "ActOnCredential",
  stop: "CancelBlock",
  reset: "ResetBlock",
  list: "Suggest",
} as const
type Kind = keyof typeof TAGS

const PRESSES: ReadonlyArray<readonly [Kind, ReadonlyArray<string>]> = [
  ["enter", ["config"]],
  ["submit", ["config", "size"]],
  ["submit", ["config", "size"]],
  ["run", ["a", "b"]],
  ["run", ["a", "b"]],
  ["run", ["a", "b"]],
  ["signIn", ["c", "d"]],
  ["signIn", ["c", "d"]],
  ["signIn", ["c", "d"]],
  ["stop", ["a", "b"]],
  ["reset", ["a", "b"]],
  ["list", ["size"]],
]

interface Asked {
  readonly kind: Kind
  readonly block: string
  readonly name: string
  sent: number | undefined
  answered: number | undefined
  dropped: boolean
}

const orderOf = async (seed: number): Promise<ReadonlyArray<string>> => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  const asked: Asked[] = []
  const wrong: string[] = []
  const tell = (what: string) =>
    void wrong.push(`seed ${seed}: ${what} in ${asked.map(({ name }) => name).join(", ")}`)
  let clock = 0
  await Effect.runPromise(
    heldEngine(({ following, sent, answer, ask }) =>
      Effect.gen(function* () {
        const fibers: Fiber.Fiber<unknown, unknown>[] = []
        let seen = 0
        const note = () => {
          for (const name of sent().slice(seen)) {
            seen += 1
            if (name.startsWith("GetBlock ")) continue
            const each = asked.find(
              (one) => one.name === name && one.sent === undefined && !one.dropped,
            )
            if (each === undefined) tell(`${name} was sent, stopped or not asked for`)
            if (each !== undefined) each.sent = ++clock
          }
        }
        const reply = Effect.gen(function* () {
          const open = asked.filter((one) => one.sent !== undefined && one.answered === undefined)
          if (open.length === 0) return yield* Effect.andThen(SETTLE, Effect.sync(note))
          const { name } = pick(open)
          open.find((one) => one.name === name)!.answered = ++clock
          yield* answer(name)
          note()
        })
        for (let count = 0; count < 12; count++) {
          if (random() < 0.3) yield* reply
          const [kind, blocks] = pick(PRESSES)
          const block = pick(blocks)
          if (kind === "stop" || kind === "reset")
            for (const one of asked)
              if (one.block === block && one.kind === "run" && one.sent === undefined)
                one.dropped = true
          const free = asked.every(
            (one) => one.sent !== undefined || one.dropped || one.kind === "list",
          )
          const mine: Asked = {
            kind,
            block,
            name: `${TAGS[kind]} ${block}`,
            sent: undefined,
            answered: undefined,
            dropped: false,
          }
          asked.push(mine)
          const at = blockId(block)
          const request = (): Effect.Effect<unknown> => {
            switch (kind) {
              case "enter":
                return following.enter(at, { region: "eu" })
              case "list":
                return following.suggest(at, { field: "region", query: "" } as never)
              case "signIn":
                return following.act(at, { _tag: "ActOnCredential", action: { _tag: "SignOut" } })
              case "stop":
                return following.act(at, { _tag: "CancelBlock" })
              case "reset":
                return following.act(at, { _tag: "ResetBlock" })
              case "run":
              case "submit":
                return following.act(at, { _tag: "RunBlock" })
            }
          }
          fibers.push(yield* ask(request()))
          yield* SETTLE
          note()
          if (free && (kind === "run" || kind === "submit") && mine.sent === undefined)
            tell(`${mine.name} waits for nothing that is held`)
        }
        const left = () => asked.some((one) => !one.dropped && one.answered === undefined)
        for (let turn = 0; turn < 60 && left(); turn++) yield* reply
        yield* SETTLE
        if (left() || fibers.some((fiber) => fiber.pollUnsafe() === undefined))
          tell("a request is never answered")
      }),
    ).pipe(Effect.orDie),
  )
  const kept = asked.filter(({ dropped }) => !dropped)
  for (const [at, later] of kept.entries())
    for (const earlier of kept.slice(0, at)) {
      const pair = `${earlier.name}, then ${later.name}`
      const overtakes = later.sent! < earlier.sent!
      const runs = later.kind === "run" || later.kind === "submit"
      if (earlier.kind === "signIn" && (runs || later.kind === "enter") && overtakes)
        tell(`${pair}: overtakes the sign-in's action`)
      if (earlier.kind === "run" && later.kind === "signIn" && overtakes)
        tell(`${pair}: overtakes the run`)
      if (
        earlier.kind === "submit" &&
        later.kind === "signIn" &&
        later.sent! < (earlier.answered ?? Infinity)
      )
        tell(`${pair}: doesn't wait for the Submit's answer`)
    }
  return wrong
}

const ORDERS = 60

describe("a sign-in's actions among runs, Submits, stops and lists, in random order", () => {
  it("reach the engine before each run pressed after them and after each run pressed before them, and no stopped run does", async () => {
    const wrong: string[] = []
    for (let seed = 0; seed < ORDERS; seed += 20)
      for (const each of await Promise.all(
        Array.from({ length: Math.min(20, ORDERS - seed) }, (_, at) => orderOf(seed + at)),
      ))
        wrong.push(...each.slice(0, 1))
    expect(wrong.slice(0, 5)).toEqual([])
  }, 120_000)
})
