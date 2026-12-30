import { describe, expect, it } from "bun:test"
import { Effect, Exit, Fiber, Schema, Scope } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { ask, openAndTrust, settle, withEngine } from "../test-utils/orderedRequests.ts"
import { form, yaml } from "../test-utils/probeBlocks.ts"
import { makeInProcessClient } from "./inProcess.ts"
import { type EngineClient, NextFilesVersion, SubmitName, TickKey } from "./protocol.ts"

const LOGIN = { _tag: "SignIn", method: "sso", fields: {} } as const
const cloudLogin = (id: string) => `<CloudLogin id="${id}" detect={false} />`
const step = (id: string) => `<Step id="${id}" />`

const HELD_PAGE = [
  form("config", [
    ["Seed", "c0"],
    ["Up", "{{ .Seed | upper }}"],
  ]),
  cloudLogin("cloud"),
  step("say"),
].join("\n\n")

const heldBehindAnEntry = (page: "goes" | "stays") =>
  withEngine(HELD_PAGE, ({ renders, took, calls, ran }) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const client = yield* makeInProcessClient("person").pipe(Scope.provide(scope))
      const at = yield* openAndTrust(client)
      yield* renders.hold("c1")
      yield* ask("entry", client.SetValues({ ...at("config"), values: { Seed: "c1" } }))
      yield* ask("sign-in", client.ActOnCredential({ ...at("cloud"), action: LOGIN }))
      yield* ask("run", client.RunBlock(at("say")))
      yield* settle
      expect(took).toEqual(["entry"])
      if (page === "goes") yield* Scope.close(scope, Exit.void)
      yield* renders.release("c1")
      yield* settle
      const signIns = calls.filter(({ method }) => method === "signIn").length
      yield* Scope.close(scope, Exit.void)
      return { took, signIns, ran: ran.length }
    }),
  )

const FORMS = 40
const STEPS = 5
const BURST_PAGE = [
  ...Array.from({ length: FORMS }, (_, n) => form(`f${n}`, [["Seed", "a"]])),
  ...Array.from({ length: STEPS }, (_, n) => step(`s${n}`)),
  cloudLogin("c"),
  cloudLogin("d"),
].join("\n\n")

interface Sent {
  readonly name: string
  readonly kind: "entry" | "submit" | "run" | "signIn" | "other"
  readonly block: string
  readonly request: Effect.Effect<unknown, unknown>
}

const burstOf = (
  client: EngineClient,
  at: Effect.Success<ReturnType<typeof openAndTrust>>,
  signIns: boolean,
) => {
  const sent: Sent[] = []
  const send = (kind: Sent["kind"], block: string, request: Sent["request"]) =>
    void sent.push({ name: `${sent.length} ${kind} ${block}`, kind, block, request })
  const enter = (n: number, value: string) =>
    send("entry", `f${n}`, client.SetValues({ ...at(`f${n}`), values: { Seed: value } }))
  const run = (block: string, kind: "run" | "submit") =>
    send(kind, block, client.RunBlock(at(block)))
  for (let n = 0; n < FORMS; n++) {
    enter(n, "b")
    if (n % 3 === 2) run(`f${n - 2}`, "submit")
    const turn = n % 4
    const own = `s${n % (signIns ? 3 : STEPS)}`
    const stopped = `s${signIns ? 3 + (n % 2) : (n + 1) % STEPS}`
    if (turn < 2) run(own, "run")
    else if (turn === 2) send("other", stopped, client.CancelBlock(at(stopped)))
    else send("other", stopped, client.ResetBlock(at(stopped)))
    if (signIns && n % 5 === 1) {
      const login = n % 2 === 0 ? "c" : "d"
      send("signIn", login, client.ActOnCredential({ ...at(login), action: LOGIN }))
      enter(n - 1, "c")
    }
  }
  return sent
}

const takesTheLockAfter = (later: Sent, earlier: Sent) => {
  if (earlier.block === later.block) return true
  const runs = later.kind === "run" || later.kind === "submit"
  switch (earlier.kind) {
    case "entry":
      return runs || later.kind === "signIn"
    case "submit":
      return runs || later.kind === "entry" || later.kind === "signIn"
    case "run":
      return later.kind === "entry" || later.kind === "signIn"
    case "signIn":
      return runs || later.kind === "entry"
    case "other":
      return false
  }
}

const burst = (signIns: boolean) =>
  withEngine(
    BURST_PAGE,
    ({ person, took }) =>
      Effect.gen(function* () {
        const sent = burstOf(person, yield* openAndTrust(person), signIns)
        const fibers = []
        for (const { name, request } of sent) fibers.push(yield* ask(name, request))
        yield* Effect.forEach(fibers, Fiber.join)
        return { sent, took }
      }),
    { busy: true },
  )

describe("the order a session takes a person's requests in", () => {
  it("starts neither a sign-in nor a run held behind an entry once its client has gone", async () => {
    expect(await heldBehindAnEntry("goes")).toEqual({ took: ["entry"], signIns: 0, ran: 0 })
    expect(await heldBehindAnEntry("stays")).toEqual({
      took: ["entry", "sign-in", "run"],
      signIns: 1,
      ran: 1,
    })
  })

  it("takes the lock in the order sent in a burst where nothing waits for an answer", async () => {
    const { sent, took } = await burst(false)
    expect(took).toEqual(sent.map(({ name }) => name))
  })

  it("keeps each ordered pair of a burst with sign-ins in the order sent", async () => {
    const { sent, took } = await burst(true)
    expect(took).toHaveLength(sent.length)
    const place = new Map(took.map((name, index) => [name, index]))
    const passed = sent.flatMap((later, index) =>
      sent
        .slice(0, index)
        .filter(
          (earlier) =>
            takesTheLockAfter(later, earlier) && place.get(later.name)! < place.get(earlier.name)!,
        )
        .map((earlier) => `${later.name} passed ${earlier.name}`),
    )
    expect(passed).toEqual([])
  })
})

type Ground = Parameters<Parameters<typeof withEngine>[1]>[0]
type At = Effect.Success<ReturnType<typeof openAndTrust>>
type Press = (person: EngineClient, at: At) => Effect.Effect<unknown, unknown>

const derived = (name: string, value: string) =>
  [
    [name, value],
    [`${name}Up`, `{{ .${name} | upper }}`],
  ] as const

const ownStep = (id: string, value: string) =>
  [`<Own id="${id}">`, ...yaml(derived(`Own_${id}`, value)), "</Own>"].join("\n")

const CASES_PAGE = [
  form("config", derived("Seed", "c0")),
  form("size", derived("Count", "s0")),
  '<Step id="say" inputsId="config" env={{ V_UP: "{{ .inputs.SeedUp }}" }} />',
  ownStep("a", "a0"),
  ownStep("b", "b0"),
  step("e"),
  step("f"),
  step("g"),
  cloudLogin("c"),
  cloudLogin("d"),
].join("\n\n")

const cases = <A, E>(
  use: (ground: Ground, at: At) => ReturnType<Parameters<typeof withEngine<A, E>>[1]>,
) =>
  withEngine(CASES_PAGE, (ground) =>
    Effect.flatMap(openAndTrust(ground.person), (at) => use(ground, at)),
  )

const run =
  (block: string): Press =>
  (person, at) =>
    person.RunBlock(at(block))
const stop =
  (block: string): Press =>
  (person, at) =>
    person.CancelBlock(at(block))
const reset =
  (block: string): Press =>
  (person, at) =>
    person.ResetBlock(at(block))
const enter =
  (block: string, values: Readonly<Record<string, string>>): Press =>
  (person, at) =>
    person.SetValues({ ...at(block), values })
const signOut =
  (block: string): Press =>
  (person, at) =>
    person.ActOnCredential({ ...at(block), action: { _tag: "SignOut" } })
const list =
  (block: string): Press =>
  (person, at) =>
    person.Suggest({ ...at(block), field: "zone", query: "" })
const accept: Press = (person, at) =>
  person.AcceptNextFiles({
    ...at("b"),
    nextFilesVersion: Schema.decodeSync(NextFilesVersion)("0".repeat(32)),
    files: ["out.txt"],
  })

/** A person's approval of a run an agent asked for. */
const approvalOf = (agent: EngineClient, at: At) =>
  Effect.map(agent.RunBlock(at("g")), (answer): Press => (person, where) => {
    const approval = answer._tag === "AwaitingApproval" ? answer.approval : undefined
    return person.ResolveApproval({
      session: where("g").session,
      approval: approval!,
      approve: true,
    })
  })

const press = (ground: Ground, at: At, name: string, sent: Press) =>
  ask(name, sent(ground.person, at))

const pressAll = (ground: Ground, at: At, sent: ReadonlyArray<readonly [string, Press]>) =>
  Effect.gen(function* () {
    for (const [name, each] of sent) yield* press(ground, at, name, each)
    yield* settle
  })

/** An entry of the person's whose answer waits for a held render. */
const heldEntry = (ground: Ground, at: At, block: string, name: string, value: string) =>
  Effect.gen(function* () {
    yield* ground.renders.hold(value)
    const entry = yield* press(ground, at, `entry ${block}`, enter(block, { [name]: value }))
    yield* settle
    return entry
  })

/** A value an agent entered, which a person's requests don't wait for, still rendering. */
const renderingValue = (
  { agent, renders }: Ground,
  at: At,
  [block, name, value]: readonly [string, string, string] = ["config", "Seed", "c1"],
) =>
  Effect.gen(function* () {
    yield* renders.hold(value)
    yield* Effect.forkChild(agent.SetValues({ ...at(block), values: { [name]: value } }), {
      startImmediately: true,
    })
    yield* settle
  })

/** A Submit of the person's with no answer yet, and no entry of theirs open. */
const heldSubmit = (ground: Ground, at: At, sent: Press = run("config")) =>
  Effect.gen(function* () {
    yield* renderingValue(ground, at)
    const submit = yield* press(ground, at, "submit", sent)
    yield* settle
    expect(submit.pollUnsafe()).toBeUndefined()
    return submit
  })

const names = (sent: ReadonlyArray<readonly [string, Press]>) => sent.map(([name]) => name)

describe("what a person's request waits for", () => {
  it("takes everything on another step while a run has no answer", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        const approval = yield* approvalOf(ground.agent, at)
        yield* renderingValue(ground, at, ["a", "Own_a", "a1"])
        const running = yield* press(ground, at, "run a", run("a"))
        yield* settle
        const others: ReadonlyArray<readonly [string, Press]> = [
          ["stop a", stop("a")],
          ["reset b", reset("b")],
          ["stop c", stop("c")],
          ["approval", approval],
          ["run say", run("say")],
          ["entry size", enter("size", { Count: "s1" })],
          [
            "outputs e",
            (person, where) =>
              person.EnterOutputs({
                ...where("e"),
                outputs: [{ block: Schema.decodeSync(BlockId)("a"), key: "region", value: "eu" }],
              }),
          ],
          ["done f", (person, where) => person.MarkDone({ ...where("f"), done: true })],
          [
            "tick",
            (person, where) =>
              person.TickItem({
                session: where("a").session,
                tick: Schema.decodeSync(TickKey)("0123456789abcdef"),
                ticked: true,
              }),
          ],
        ]
        expect(running.pollUnsafe()).toBeUndefined()
        yield* pressAll(ground, at, others)
        expect(ground.took).toEqual(["run a", ...names(others)])
      }),
    ))

  it("takes runs, an approval, accepted files and a Submit behind an entry without its answer", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        const approval = yield* approvalOf(ground.agent, at)
        yield* heldEntry(ground, at, "config", "Seed", "c1")
        const behind: ReadonlyArray<readonly [string, Press]> = [
          ["run say", run("say")],
          ["stop say", stop("say")],
          ["stop b", stop("b")],
          ["accept", accept],
          ["approval", approval],
          ["submit size", run("size")],
          ["entry size", enter("size", { Count: "s1" })],
        ]
        yield* pressAll(ground, at, behind)
        expect(ground.took).toEqual(["entry config", ...names(behind)])
      }),
    ))

  it("takes runs, an approval, accepted files, a Stop and entries behind a Submit without its answer", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        const approval = yield* approvalOf(ground.agent, at)
        yield* heldSubmit(ground, at)
        const behind: ReadonlyArray<readonly [string, Press]> = [
          ["run say", run("say")],
          ["submit size", run("size")],
          ["approval", approval],
          ["accept", accept],
          ["stop e", stop("e")],
          ["entry size", enter("size", { Count: "s1" })],
          ["entry config", enter("config", { Seed: "c2" })],
        ]
        yield* pressAll(ground, at, behind)
        expect(ground.took).toEqual(["submit", ...names(behind)])
      }),
    ))

  it("runs a step with the values of an unanswered Submit that the run names", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        const submit = Schema.decodeSync(SubmitName)("01234567-89ab-4def-8123-456789abcdef")
        yield* heldSubmit(ground, at, (person, where) =>
          person.RunBlock({ ...where("config"), submit }),
        )
        const running = yield* press(ground, at, "run say", (person, where) =>
          person.RunBlock({
            ...where("say"),
            follows: [{ form: where("config").block, submit }],
          }),
        )
        yield* settle
        expect(running.pollUnsafe()).toBeUndefined()
        yield* ground.renders.release("c1")
        expect(yield* Fiber.join(running)).toMatchObject(Exit.succeed({ _tag: "Started" }))
        yield* settle
        expect(ground.ran.map(({ env }) => env)).toEqual([{ V_UP: "C1" }])
      }),
    ))

  it("starts a run that names no Submit once the Submit before it is answered", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        const submit = yield* press(ground, at, "submit", run("config"))
        yield* Fiber.join(submit)
        const running = yield* press(ground, at, "run say", run("say"))
        expect(yield* Fiber.join(running)).toMatchObject(Exit.succeed({ _tag: "Started" }))
      }),
    ))

  it("takes nothing behind a sign-in's action on another step while an entry has no answer", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        yield* heldEntry(ground, at, "size", "Count", "s1")
        const behind: ReadonlyArray<readonly [string, Press]> = [
          ["sign-out c", signOut("c")],
          ["submit config", run("config")],
          ["run say", run("say")],
        ]
        yield* pressAll(ground, at, behind)
        expect(ground.took).toEqual(["entry size"])
        yield* ground.renders.release("s1")
        yield* settle
        expect(ground.took).toEqual(["entry size", ...names(behind)])
      }),
    ))

  it.each([
    ["a sign-in's action on another step", "c", signOut("c")],
    ["a sign-in's action on the entry's step", "a", signOut("a")],
    ["a list of another form", "config", list("config")],
    ["a list of the entry's form", "a", list("a")],
  ] as const)("takes %s only once the entry before it is answered", (_, block, later) =>
    cases((ground, at) =>
      Effect.gen(function* () {
        yield* heldEntry(ground, at, "a", "Own_a", "a1")
        yield* press(ground, at, `later ${block}`, later)
        yield* settle
        expect(ground.took).toEqual(["entry a"])
        yield* ground.renders.release("a1")
        yield* settle
        expect(ground.took).toEqual(["entry a", `later ${block}`])
      }),
    ),
  )

  it("takes a sign-in's action on another step only once a Submit before it is answered", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        yield* heldSubmit(ground, at)
        yield* press(ground, at, "sign-out c", signOut("c"))
        yield* settle
        expect(ground.took).toEqual(["submit"])
        yield* ground.renders.release("c1")
        yield* settle
        expect(ground.took).toEqual(["submit", "sign-out c"])
      }),
    ))

  it("takes a Stop and a Reset behind the entry on their step without its answer", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        yield* heldEntry(ground, at, "a", "Own_a", "a1")
        yield* press(ground, at, "stop a", stop("a"))
        yield* heldEntry(ground, at, "b", "Own_b", "b1")
        yield* press(ground, at, "reset b", reset("b"))
        yield* settle
        expect(ground.took).toEqual(["entry a", "stop a", "entry b", "reset b"])
      }),
    ))

  it("takes what is sent behind a waiting list without waiting for the list", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        yield* heldEntry(ground, at, "size", "Count", "s1")
        yield* press(ground, at, "list config", list("config"))
        const behind: ReadonlyArray<readonly [string, Press]> = [
          ["entry config", enter("config", { Seed: "c2" })],
          ["stop config", stop("config")],
          ["run a", run("a")],
        ]
        yield* pressAll(ground, at, behind)
        expect(ground.took).toEqual(["entry size", ...names(behind)])
        yield* ground.renders.release("s1")
        yield* settle
        expect(ground.took).toEqual(["entry size", ...names(behind), "list config"])
      }),
    ))

  it("holds neither a step's Run nor its Stop nor its Reset behind a list", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        yield* heldSubmit(ground, at)
        yield* pressAll(ground, at, [
          ["list a", list("a")],
          ["run a", run("a")],
          ["list b", list("b")],
          ["stop b", stop("b")],
          ["list e", list("e")],
          ["reset e", reset("e")],
        ])
        expect(ground.took).toEqual(["submit", "run a", "stop b", "reset e"])
      }),
    ))

  it("holds nothing up for a request that failed or was interrupted", () =>
    cases((ground, at) =>
      Effect.gen(function* () {
        yield* press(ground, at, "entry nowhere", enter("nowhere", {}))
        yield* press(ground, at, "sign-out c", signOut("c"))
        yield* settle
        expect(ground.took).toEqual(["sign-out c"])
        const entry = yield* heldEntry(ground, at, "size", "Count", "s1")
        yield* press(ground, at, "sign-out d", signOut("d"))
        yield* settle
        expect(ground.took).toEqual(["sign-out c", "entry size"])
        yield* Fiber.interrupt(entry)
        yield* settle
        expect(ground.took).toEqual(["sign-out c", "entry size", "sign-out d"])
      }),
    ))

  it.each<readonly [string, ReadonlyArray<readonly [string, Press]>]>([
    ["a run", [["run say", run("say")]]],
    ["an approval", []],
    ["accepted files", [["accept", accept]]],
    ["a Submit", [["submit size", run("size")]]],
    [
      "a run and another sign-in",
      [
        ["run say", run("say")],
        ["sign-out d", signOut("d")],
      ],
    ],
    ["an entry", [["entry size", enter("size", { Count: "s1" })]]],
  ])("takes a held sign-in's action, then %s pressed behind it", (what, pressed) =>
    cases((ground, at) =>
      Effect.gen(function* () {
        const behind =
          what === "an approval"
            ? [["approval", yield* approvalOf(ground.agent, at)] as const]
            : pressed
        yield* heldSubmit(ground, at)
        yield* pressAll(ground, at, [["sign-out c", signOut("c")], ...behind])
        expect(ground.took).toEqual(["submit"])
        yield* ground.renders.release("c1")
        yield* settle
        expect(ground.took).toEqual(["submit", "sign-out c", ...names(behind)])
      }),
    ),
  )
})
