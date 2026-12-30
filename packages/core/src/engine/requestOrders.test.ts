import { describe, expect, it } from "bun:test"
import { Effect, Exit, type Fiber, Option, Predicate, Schema, Stream } from "effect"
import { ask, openAndTrust, settle, withEngine } from "../test-utils/orderedRequests.ts"
import { form } from "../test-utils/probeBlocks.ts"
import type { ScriptedProvider } from "../test-utils/TestCredentialProviders.ts"
import { ApprovalId, NextFilesVersion, OutputPath, SubmitName } from "./protocol.ts"

const PAGE = [
  form("config", [
    ["Seed", "c0"],
    ["Up", "{{ .Seed | upper }}"],
    ["Req", "r", ["required: true"]],
  ]),
  form("size", [
    ["Size", "s0"],
    ["Wide", "{{ .Size | upper }}"],
    ["Req", "r", ["required: true"]],
  ]),
  form("note", [["Text", "t0"]]),
  '<Step id="a" inputsId={["config"]} env={{ V_SEED: "{{ .inputs.Seed }}" }} />',
  '<Step id="b" inputsId={["size"]} env={{ V_SIZE: "{{ .inputs.Size }}" }} />',
  '<Step id="free" />',
  '<CloudLogin id="c" detect={false} />',
  '<CloudLogin id="d" detect={false} />',
].join("\n\n")

const SIGN_IN = { _tag: "SignIn", method: "sso", fields: {} } as const
const SIGN_OUT = { _tag: "SignOut" } as const

const cloud = (): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN"],
  },
  signIn: () =>
    Stream.make({
      _tag: "SignedIn" as const,
      identity: { principal: "me", kind: "user", method: "sso", targets: {} },
    }),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
  signOut: Effect.void,
})

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

type Kind = "entry" | "submit" | "run" | "signIn" | "cancel" | "reset" | "list"
type Form = "config" | "size"

const READS: Readonly<Record<string, Form>> = { a: "config", b: "size" }

interface Asked {
  readonly by: "person" | "agent"
  readonly kind: Kind
  readonly block: string
  readonly name: string
  readonly fiber: Fiber.Fiber<Exit.Exit<unknown, unknown>>
  /** The last Submit of each other form that had no answer at the press. */
  readonly behind: ReadonlyArray<Asked>
  readonly submit: SubmitName | undefined
  stoppedBy: "cancel" | "reset" | undefined
}

const answerOf = ({ fiber }: Asked): unknown => {
  const done = fiber.pollUnsafe()
  if (done === undefined || !Exit.isSuccess(done) || !Exit.isSuccess(done.value)) return undefined
  return done.value.value
}
const tagOf = (answer: unknown): unknown =>
  Predicate.hasProperty(answer, "_tag") ? answer._tag : undefined
const isAnswered = ({ fiber }: Asked) => fiber.pollUnsafe() !== undefined
const isStopped = (answer: unknown, action: "cancel" | "reset") =>
  Predicate.hasProperty(answer, "reason") &&
  Predicate.hasProperty(answer.reason, "_tag") &&
  answer.reason._tag === "Stopped" &&
  Predicate.hasProperty(answer.reason, "action") &&
  answer.reason.action === action

const isApproval = Schema.is(ApprovalId)
const isRun = (kind: Kind) => kind === "run" || kind === "submit"
const isValues = (kind: Kind) => kind === "entry" || kind === "submit"

const takesTheLockAfter = (later: Asked, earlier: Asked) =>
  (earlier.block === later.block && earlier.kind !== "list") ||
  (isValues(earlier.kind) && (isRun(later.kind) || later.kind === "signIn")) ||
  (isRun(earlier.kind) && (later.kind === "entry" || later.kind === "signIn")) ||
  (earlier.kind === "signIn" && (isRun(later.kind) || later.kind === "entry"))

const PRESSES = [
  "enter",
  "enter",
  "enter",
  "submit",
  "submit",
  "submit",
  "run",
  "run",
  "run",
  "accept",
  "signIn",
  "signIn",
  "cancel",
  "reset",
  "list",
  "approve",
  "approve",
  "agent",
  "agent",
  "release",
  "release",
] as const

const orderOf = (seed: number) => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  return withEngine(
    PAGE,
    ({ person, agent, renders, took }) =>
      Effect.gen(function* () {
        const at = yield* openAndTrust(person)
        const { session } = at("a")
        for (const login of ["c", "d"])
          yield* person.ActOnCredential({ ...at(login), action: SIGN_IN })
        for (const each of ["config", "size"]) yield* person.RunBlock(at(each))
        yield* settle

        const asked: Asked[] = []
        const holding: string[] = []
        const wrong: string[] = []
        const tally = { signInHeld: 0, runHeld: 0, approvedRun: 0, approvedSignIn: 0, agent: 0 }
        const tell = (what: string) =>
          void wrong.push(
            `seed ${seed}: ${what}\n  asked: ${asked.map(({ name }) => name).join(", ")}\n  took: ${took.join(", ")}`,
          )
        let made = 0
        const taken = ({ name }: Asked) => took.includes(name)

        const send = <A, E, R>(
          kind: Kind,
          block: string,
          request: Effect.Effect<A, E, R>,
          { by = "person", behind = [], submit }: Partial<Asked> = {},
        ) =>
          Effect.gen(function* () {
            const name = `${asked.length} ${by} ${kind} ${block}`
            const fiber = yield* ask(name, request)
            const each: Asked = {
              by,
              kind,
              block,
              name,
              fiber,
              behind,
              submit,
              stoppedBy: undefined,
            }
            asked.push(each)
            return each
          })

        const observe = () => {
          for (const [index, later] of asked.entries()) {
            if (later.by !== "person" || later.kind !== "signIn" || !taken(later)) continue
            for (const earlier of asked.slice(0, index))
              if (earlier.by === "person" && isValues(earlier.kind) && !isAnswered(earlier))
                tell(`${later.name} went before ${earlier.name} was answered`)
          }
        }

        const openSubmits = (block: string) => {
          const last = new Map<string, Asked>()
          for (const each of asked)
            if (each.submit !== undefined && each.block !== block && !isAnswered(each))
              last.set(each.block, each)
          return Array.from(last.values())
        }
        const follows = (behind: ReadonlyArray<Asked>) =>
          behind.map(({ block, submit }) => ({ form: at(block).block, submit: submit! }))

        const nothingAhead = () =>
          asked.every(
            (each) =>
              each.by === "agent" ||
              each.kind === "list" ||
              each.stoppedBy !== undefined ||
              taken(each),
          )

        const run = (block: string) => {
          const behind = openSubmits(block)
          const request = person.RunBlock({ ...at(block), follows: follows(behind) })
          return send("run", block, request, { behind })
        }

        const waitingSubmits = () =>
          asked.filter((each) => each.submit !== undefined && !taken(each) && !isAnswered(each))

        /** Mostly the block of a request that waits, so that a Stop or Reset finds one. */
        const stop = (kind: "cancel" | "reset", blocks: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            yield* settle
            const waiting = asked.filter(
              (each) =>
                each.by === "person" &&
                isRun(each.kind) &&
                blocks.includes(each.block) &&
                !taken(each),
            )
            const submits = waiting.filter(({ submit }) => submit !== undefined)
            const found = submits.length > 0 ? submits : waiting
            const block = found.length > 0 && random() < 0.8 ? pick(found).block : pick(blocks)
            for (const each of asked)
              if (each.by === "person" && isRun(each.kind) && each.block === block && !taken(each))
                each.stoppedBy ??= kind
            const reader = ["a", "b"].find((step) => READS[step] === block)
            const dropsSubmit = kind === "reset" && submits.some((each) => each.block === block)
            // A run behind the Submit that this Reset drops.
            if (dropsSubmit && reader !== undefined) {
              yield* run(reader)
              yield* settle
            }
            return yield* send(
              kind,
              block,
              kind === "cancel" ? person.CancelBlock(at(block)) : person.ResetBlock(at(block)),
            )
          })

        const entered = (block: Form, value: string, required: string) => ({
          ...at(block),
          values: { [block === "config" ? "Seed" : "Size"]: value, Req: required },
        })
        const held = (value: string) =>
          Effect.suspend(() => {
            holding.push(value)
            return Effect.as(renders.hold(value), value)
          })

        const fromAgent = Effect.gen(function* () {
          const what = pick([
            "entry",
            "heldEntry",
            "heldEntry",
            "run",
            "cancel",
            "signOut",
          ] as const)
          switch (what) {
            case "entry": {
              // A form that renders nothing: an entry's answer waits for its form's renders.
              const request = agent.SetValues({
                ...at("note"),
                values: { Text: `g${(made += 1)}` },
              })
              return yield* send("entry", "note", request, { by: "agent" })
            }
            case "heldEntry": {
              // Holds a Submit of the form with no entry of a person's ahead of it.
              const block = pick(["config", "size"] as const)
              const value = yield* held(`g${(made += 1)}`)
              yield* send("entry", block, agent.SetValues(entered(block, value, "r")), {
                by: "agent",
              })
              return undefined
            }
            case "run":
              return yield* send("run", "free", agent.RunBlock(at("free")), { by: "agent" })
            case "cancel": {
              const block = pick(["a", "b"])
              return yield* send("cancel", block, agent.CancelBlock(at(block)), { by: "agent" })
            }
            case "signOut": {
              const login = pick(["c", "d"])
              const request = agent.ActOnCredential({ ...at(login), action: SIGN_OUT })
              return yield* send("signIn", login, request, { by: "agent" })
            }
          }
        })

        const approve = Effect.gen(function* () {
          const kind = pick(["run", "signIn"] as const)
          const block = pick(kind === "run" ? ["a", "b", "free"] : ["c", "d"])
          const by = { by: "agent" } as const
          const asking = yield* kind === "run"
            ? send(kind, block, agent.RunBlock(at(block)), by)
            : send(kind, block, agent.ActOnCredential({ ...at(block), action: SIGN_OUT }), by)
          yield* settle
          const answer = answerOf(asking)
          if (!Predicate.hasProperty(answer, "approval") || !isApproval(answer.approval))
            return undefined
          const { approval } = answer
          tally[kind === "run" ? "approvedRun" : "approvedSignIn"] += 1
          const behind = kind === "run" ? openSubmits(block) : []
          return yield* send(
            kind,
            block,
            person.ResolveApproval({
              session,
              approval,
              approve: true,
              follows: follows(behind),
            }),
            { behind },
          )
        })

        const press = (what: (typeof PRESSES)[number]) =>
          Effect.gen(function* () {
            switch (what) {
              case "enter": {
                const block = pick(["config", "size"] as const)
                const value = `v${(made += 1)}`
                if (random() < 0.7) yield* held(value)
                const request = entered(block, value, random() < 0.35 ? "" : "r")
                return yield* send("entry", block, person.SetValues(request))
              }
              case "submit": {
                const block = pick(["config", "size"])
                const submit = SubmitName.make(
                  `00000000-0000-4000-8000-${String((made += 1)).padStart(12, "0")}`,
                )
                const behind = openSubmits(block)
                const request = person.RunBlock({
                  ...at(block),
                  submit,
                  follows: follows(behind),
                })
                return yield* send("submit", block, request, { behind, submit })
              }
              case "run": {
                // Mostly a step that reads a Submit that waits.
                const reading = ["a", "b"].filter((step) =>
                  waitingSubmits().some(({ block }) => block === READS[step]),
                )
                return yield* run(pick(reading.length > 0 && random() < 0.8 ? reading : ["a", "b"]))
              }
              case "accept": {
                const block = pick(["a", "b"])
                const behind = openSubmits(block)
                const request = person.AcceptNextFiles({
                  ...at(block),
                  nextFilesVersion: NextFilesVersion.make("0".repeat(32)),
                  files: [Schema.decodeSync(OutputPath)("a.txt")],
                  follows: follows(behind),
                })
                return yield* send("run", block, request, { behind })
              }
              case "signIn": {
                const login = pick(["c", "d"])
                const action = random() < 0.6 ? SIGN_IN : SIGN_OUT
                const request = person.ActOnCredential({ ...at(login), action })
                return yield* send("signIn", login, request)
              }
              case "cancel":
                return yield* stop("cancel", ["a", "b"])
              case "reset":
                return yield* stop("reset", ["a", "b", "config", "size"])
              case "list":
                return yield* send(
                  "list",
                  "size",
                  person.Suggest({ ...at("size"), field: "Size", query: "" }),
                )
              case "approve":
                return yield* approve
              case "agent":
                return yield* fromAgent
              case "release": {
                const [value] = holding.splice(Math.floor(random() * holding.length), 1)
                if (value !== undefined) yield* renders.release(value)
                return undefined
              }
            }
          })

        for (let count = 0; count < 20; count++) {
          const settles = random() < 0.7
          const what = pick(PRESSES)
          if (settles) yield* settle
          const free = settles && nothingAhead()
          const mine = yield* press(what)
          if (!settles) continue
          yield* settle
          observe()
          if (mine === undefined) continue
          if (mine.by === "agent") {
            tally.agent += 1
            if (!isAnswered(mine)) tell(`${mine.name} waits`)
            continue
          }
          if (free && isRun(mine.kind) && !taken(mine))
            tell(`${mine.name} waits with nothing ahead of it`)
          if (mine.kind === "signIn" && !taken(mine)) tally.signInHeld += 1
          if (mine.kind === "run" && !taken(mine)) tally.runHeld += 1
        }

        while (holding.length > 0) {
          yield* renders.release(holding.shift()!)
          yield* settle
          observe()
        }
        yield* settle
        observe()

        // Read while the engine is open: closing it interrupts what is left.
        for (const each of asked) if (!isAnswered(each)) tell(`${each.name} is never answered`)

        return { asked, took, wrong, tally, tell }
      }),
    { script: cloud, busy: true },
  )
}

const checked = async (seed: number) => {
  const { asked, took, wrong, tally, tell } = await orderOf(seed)
  const place = new Map(took.map((name, index) => [name, index]))
  const met = {
    stopped: 0,
    stoppedSubmit: 0,
    behindStopped: 0,
    behindRefused: 0,
    behindStarted: 0,
  }
  const persons = asked.filter(({ by }) => by === "person")
  for (const [index, later] of persons.entries()) {
    const answer = answerOf(later)
    if (later.stoppedBy !== undefined) {
      met.stopped += 1
      if (later.submit !== undefined) met.stoppedSubmit += 1
      if (place.has(later.name)) tell(`${later.name} took the lock though stopped`)
      if (!isStopped(answer, later.stoppedBy))
        tell(`${later.name} answered ${JSON.stringify(answer)}, not Stopped`)
    } else if (!place.has(later.name)) tell(`${later.name} never took the lock`)
    else
      for (const earlier of persons.slice(0, index))
        if (takesTheLockAfter(later, earlier) && place.get(later.name)! < place.get(earlier.name)!)
          tell(`${later.name} passed ${earlier.name}`)
    const read = later.behind.find(({ block }) => block === READS[later.block])
    if (read === undefined || later.kind !== "run") continue
    if (tagOf(answerOf(read)) === "Submitted") {
      if (tagOf(answer) === "Started") met.behindStarted += 1
    } else {
      met.behindRefused += 1
      if (read.stoppedBy !== undefined && later.stoppedBy === undefined) met.behindStopped += 1
      const done = later.fiber.pollUnsafe()
      const failed = done !== undefined && Exit.isSuccess(done) && Exit.isFailure(done.value)
      if (!failed && tagOf(answer) !== "Refused")
        tell(`${later.name} goes on behind ${read.name}: ${JSON.stringify(answer)}`)
    }
  }
  return { wrong, tally: { ...tally, ...met } }
}

const ORDERS = 40

describe("a person's requests in random order, among an agent's", () => {
  it("take the lock in the order the pairs keep, drop what a Stop or Reset finds waiting, and are all answered", async () => {
    const wrong: string[] = []
    const total: Record<string, number> = {}
    for (let seed = 0; seed < ORDERS; seed++) {
      const order = await checked(seed)
      wrong.push(...order.wrong.slice(0, 1))
      for (const [kind, count] of Object.entries(order.tally))
        total[kind] = (total[kind] ?? 0) + count
    }
    expect(wrong.slice(0, 5).join("\n")).toEqual("")
    for (const [kind, count] of Object.entries(total))
      expect({ kind, met: count >= 3 }).toEqual({ kind, met: true })
  }, 60_000)
})
