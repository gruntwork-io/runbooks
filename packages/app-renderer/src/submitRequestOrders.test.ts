import { describe, expect, it } from "bun:test"
import { Effect, Fiber } from "effect"
import { APPROVAL, blockId, heldEngine, SETTLE } from "./test-utils/heldMain.ts"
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

const KINDS = ["enter", "submit", "submit", "run", "approve", "accept"] as const
type Kind = (typeof KINDS)[number]

interface Asked {
  readonly kind: Kind
  readonly block: string
  readonly name: string
  /** The last Submit of each other form that had no answer yet. */
  readonly behind: ReadonlyArray<Asked>
  fiber: Fiber.Fiber<unknown, unknown> | undefined
  sent: number | undefined
  over: boolean
}

const TAGS: Record<Kind, string> = {
  enter: "SetValues",
  submit: "RunBlock",
  run: "RunBlock",
  approve: "ResolveApproval",
  accept: "AcceptNextFiles",
}

const orderOf = async (seed: number): Promise<ReadonlyArray<string>> => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  const wrong: string[] = []
  const tell = (what: string) => void wrong.push(`seed ${seed}: ${what}`)
  await Effect.runPromise(
    heldEngine(({ following, sent, payloads, answer, ask }) =>
      Effect.gen(function* () {
        const asked: Asked[] = []
        const names = new Map<string, Asked>()
        let seen = 0
        const note = () => {
          for (; seen < sent().length; seen++) {
            const name = sent()[seen]!
            const { submit, follows = [] } = payloads()[seen]!
            const each = asked.find((one) => one.name === name && one.sent === undefined)
            if (each === undefined) {
              tell(`${name} was sent and nobody asked for it`)
              continue
            }
            each.sent = seen
            if ((submit !== undefined) !== (each.kind === "submit")) tell(`${name} names ${submit}`)
            if (submit !== undefined) {
              if (names.has(submit)) tell("two Submits have one name")
              names.set(submit, each)
            }
            const behind = follows.map((one) => names.get(one.submit))
            if (
              behind.length !== each.behind.length ||
              each.behind.some((one) => !behind.includes(one)) ||
              follows.some((one) => names.get(one.submit)?.block !== one.form)
            )
              tell(
                `${name} follows ${JSON.stringify(follows.map(({ form }) => form))}, not ${JSON.stringify(each.behind.map(({ block }) => block))}`,
              )
          }
        }
        const waits = () => asked.filter((each) => each.sent !== undefined && !each.over)
        const reply = Effect.gen(function* () {
          const open = waits()
          if (open.length === 0) return yield* Effect.andThen(SETTLE, Effect.sync(note))
          const { name } = pick(open)
          const oldest = open.find((each) => each.name === name)!
          oldest.over = true
          yield* answer(
            name,
            oldest.kind === "submit" && random() < 0.4
              ? { _tag: "Refused", reason: { _tag: "ValueChanged" } }
              : undefined,
          )
          note()
        })
        for (let count = 0; count < 12; count++) {
          if (random() < 0.35) yield* reply
          const kind = pick(KINDS)
          const block = pick(kind === "submit" ? ["config", "size", "owner"] : ["a", "b"])
          const target = kind === "enter" ? pick(["config", "size"]) : block
          const last = new Map<string, Asked>()
          for (const each of asked)
            if (each.kind === "submit" && !each.over && each.block !== target)
              last.set(each.block, each)
          const each: Asked = {
            kind,
            block: target,
            name: `${TAGS[kind]}${kind === "approve" ? "" : ` ${target}`}`,
            behind: kind === "enter" ? [] : Array.from(last.values()),
            fiber: undefined,
            sent: undefined,
            over: false,
          }
          asked.push(each)
          const at = blockId(target)
          const request: Effect.Effect<unknown> =
            kind === "enter"
              ? following.enter(at, { region: "eu" })
              : kind === "approve"
                ? following.resolve(at, APPROVAL, true)
                : following.act(
                    at,
                    kind === "accept"
                      ? ({
                          _tag: "AcceptNextFiles",
                          nextFilesVersion: "0".repeat(32),
                          files: ["a.txt"],
                        } as never)
                      : { _tag: "RunBlock" },
                  )
          each.fiber = yield* ask(request)
          yield* SETTLE
          note()
          if (
            each.sent === undefined &&
            kind !== "enter" &&
            asked.every((one) => one === each || one.sent !== undefined)
          )
            tell(`${each.name} waits in the window`)
        }
        for (let turn = 0; turn < 60 && asked.some(({ over }) => !over); turn++) yield* reply
        yield* SETTLE
        for (const each of asked)
          if (each.fiber?.pollUnsafe() === undefined) tell(`${each.name} is never answered`)
      }),
    ).pipe(Effect.orDie),
  )
  return wrong
}

const ORDERS = 60

describe("Submits and what is pressed behind them, in random order", () => {
  it("leave the window at once, each naming the Submits it was pressed behind, and all are answered", async () => {
    const wrong: string[] = []
    for (let seed = 0; seed < ORDERS; seed += 20)
      for (const each of await Promise.all(
        Array.from({ length: Math.min(20, ORDERS - seed) }, (_, at) => orderOf(seed + at)),
      ))
        wrong.push(...each.slice(0, 1))
    expect(wrong.slice(0, 5)).toEqual([])
  }, 120_000)
})
