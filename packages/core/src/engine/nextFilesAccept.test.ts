import { describe, expect, it } from "bun:test"
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  defineTask,
  type Question,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import { FileReadError } from "../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { makeHold, memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller, type SettingsChange } from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

type Place = "folder" | "settings" | "question" | "render" | "run"

const gates = new Map<Place, Deferred.Deferred<void>>()
let held = false

/** Waits at the gate set for `place`, which holds one caller only. */
const through = (place: Place) =>
  Effect.suspend(() => {
    const gate = gates.get(place)
    if (gate === undefined) return Effect.void
    gates.delete(place)
    held = true
    return Deferred.await(gate)
  })

const renderedInto: string[] = []
const renderThereAtRunEnd: boolean[] = []
let database = memorySessionDatabase()
let startFails = false
let renderFails = false
let unreadable = false

const writer = defineTask({
  name: "Writer",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["files", "process"],
  outputs: () => ({}),
  writtenNames: () => {
    if (startFails) throw new Error("a bug in the block")
    return Result.succeed([])
  },
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      renderedInto.push(into)
      if (renderFails) return yield* new TaskFailed({ message: "It broke." })
      yield* through("render")
      const fs = yield* FileSystem
      for (const [name, value] of reads.values) {
        const text = JSON.stringify(Redacted.value(value)).slice(1, -1)
        yield* Effect.orDie(fs.writeFile(`${into}/${name}.txt`, `${text}\n`))
      }
      for (const [block, outputs] of reads.outputs)
        for (const [key, value] of outputs)
          yield* Effect.orDie(
            fs.writeFile(`${into}/${block}.${key}.txt`, `${String(Redacted.value(value))}\n`),
          )
    }),
  run: (_p, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const { rendered } = input
        if (rendered === undefined) return yield* Effect.die("A Writer's run is given its render.")
        yield* Effect.addFinalizer(() =>
          Effect.flatMap(Effect.orDie(fs.exists(rendered.folder)), (there) =>
            Effect.sync(() => void renderThereAtRunEnd.push(there)),
          ),
        )
        yield* through("run")
        const events: TaskEvent<never>[] = []
        for (const at of rendered.files) {
          const to = `${input.paths.output}/${at}`
          yield* Effect.orDie(fs.copyFile(`${rendered.folder}/${at}`, to))
          events.push({ _tag: "File", path: to, change: "modified" })
        }
        return Stream.fromIterable(events)
      }),
    ),
  instruction: () => [],
})

let asks: Question<"go"> | undefined

const asking = defineTask({
  ...writer,
  name: "Asking",
  question: {
    choices: [{ key: "go", label: "Go", does: "goes on" }],
    ask: () => Effect.as(through("question"), Option.fromUndefinedOr(asks)),
  },
})

const REGISTRY = { ...TOY_REGISTRY, Writer: writer, Asking: asking }

const runbook = (tag: "Writer" | "Asking") =>
  [
    '<GitLogin id="git" form />',
    [
      '<Form id="cfg">',
      "```yaml",
      "- name: main",
      "  type: string",
      "  default: m1",
      "- name: extra",
      "  type: string",
      "  default: e1",
      "```",
      "</Form>",
    ].join("\n"),
    `<${tag} id="gen" inputsId={["cfg"]} env={{ USER_: "{{ .outputs.git.user }}" }} />`,
  ].join("\n\n")

const RENEWS_AT = 60_000
/** Short enough that a question being checked hasn't been given up on when the sign-in moves. */
const BEFORE_IT = 1_000
const WARNING = 5 * 60_000
const account = { user: "one", expiresAt: WARNING + RENEWS_AT }

const providers = {
  git: () => ({
    info: {
      methods: [{ name: "token", label: "Token", fields: [] }],
      levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" as const }],
      sources: [],
      requirements: [],
      names: ["GITHUB_TOKEN", "user"],
    },
    targets: () => Effect.succeed([{ id: "github.com", name: "GitHub" }]),
    signIn: () =>
      Stream.make({
        _tag: "SignedIn" as const,
        identity: {
          principal: "me",
          kind: "user" as const,
          method: "token",
          targets: { host: { id: "github.com", name: "GitHub" } },
        },
      }),
    env: Effect.sync(() => ({
      values: [
        {
          name: "user",
          value: Redacted.make(account.user),
          sensitive: false,
          to: ["output" as const],
          file: false,
        },
        {
          name: "GITHUB_TOKEN",
          value: Redacted.make("tok-SECRETSECRET"),
          sensitive: true,
          to: ["env" as const],
          file: false,
        },
      ],
      expiresAt: Option.some(DateTime.makeUnsafe(account.expiresAt)),
    })),
  }),
}

const heldFolder = (fs: FileSystemShape): FileSystemShape =>
  new Proxy(fs, {
    get(target, key, receiver) {
      const member = Reflect.get(target, key, receiver)
      if (typeof member !== "function") return member
      return (...args: ReadonlyArray<unknown>) => {
        if (key === "walk" && unreadable && String(args[0]).includes("/renders/"))
          return Stream.fail(new FileReadError({ path: String(args[0]), cause: "broken" }))
        const effect = Reflect.apply(member, target, args)
        return Effect.isEffect(effect) && String(args[0]).includes("/generated")
          ? Effect.andThen(through("folder"), effect as Effect.Effect<unknown>)
          : effect
      }
    },
  })

const heldSettings = (settings: SettingsChange) =>
  Layer.effect(
    SettingsStore,
    Effect.map(SettingsStore, (store) =>
      SettingsStore.of({ ...store, get: Effect.andThen(through("settings"), store.get) }),
    ),
  ).pipe(Layer.provide(testSettingsStore(settings)))

const turns = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
})

const settle = Effect.gen(function* () {
  for (let step = 0; step < 40; step++) {
    yield* turns
    yield* TestClock.adjust(10)
  }
  yield* turns
})

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const withEngine = <A, E>(
  program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem | SettingsStore>,
  tag: "Writer" | "Asking" = "Writer",
): Promise<A> => {
  gates.clear()
  database = memorySessionDatabase()
  held = false
  asks = undefined
  startFails = false
  renderFails = false
  unreadable = false
  renderedInto.length = 0
  account.user = "one"
  account.expiresAt = WARNING + RENEWS_AT
  return Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders(providers, [])),
      Effect.provide(heldSettings({ autoAccept: false, agentAccess: true })),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(
        Layer.succeed(FileSystem, heldFolder(testFileSystem({ [RUNBOOK]: runbook(tag) }, ["/rb"]))),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
}

/** A block that ran, and whose next files would change `main.txt` and `extra.txt`. */
const changed = Effect.gen(function* () {
  const engine = yield* Engine
  const fs = yield* FileSystem
  const settings = yield* SettingsStore
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session, trust } = result.session
  yield* engine.trustSession({ session, hash: trust.hash })
  const target = (block: string) => ({ session, block: blockId(block) })
  yield* settle
  yield* engine.actOnCredential({
    ...target("git"),
    action: { _tag: "SignIn", method: "token", fields: {}, targets: { host: "github.com" } },
  })
  yield* settle
  yield* engine.runBlock(target("cfg"))
  yield* settle
  yield* engine.runBlock(target("gen"))
  yield* settle
  yield* engine.setValues({ ...target("cfg"), values: { main: "m2", extra: "e2" } })
  yield* settle
  const next = yield* engine.getNextFiles(target("gen"))
  return {
    engine,
    session,
    target,
    version: next.version,
    setSettings: (change: SettingsChange) => settings.change(change),
    change: (change: SettingsChange) => Effect.andThen(settings.change(change), settle),
    edit: (file: string, text: string) =>
      fs.writeFile(`/work/${session}/generated/${file}`, `${text}\n`),
    set: (values: Readonly<Record<string, string>>) =>
      Effect.andThen(engine.setValues({ ...target("cfg"), values }), settle),
    onDisk: Effect.forEach(["main.txt", "extra.txt", "git.user.txt"], (file) =>
      Effect.map(fs.readFile(`/work/${session}/generated/${file}`), (text) => text.trim()),
    ),
    events: Effect.map(engine.readEvents({ session, timeoutMillis: 0 }), (page) =>
      page.events.map(({ event }) => event),
    ),
    status: Effect.map(engine.getBlock(target("gen")), (view) => asTask(view).status),
    renders: Effect.filter(renderedInto, (folder) => fs.exists(folder)),
    nextFiles: Effect.result(engine.getNextFiles(target("gen"))),
    accept: (files: readonly [string, ...string[]]) =>
      engine.acceptNextFiles({ ...target("gen"), nextFilesVersion: next.version, files }),
    acceptAll: engine.runBlock({ ...target("gen"), nextFilesVersion: next.version }),
    close: engine.closeSession({ session }),
  }
})

type Changed = Effect.Success<typeof changed>

const runs = (rb: Changed) =>
  Effect.map(
    rb.events,
    (events) =>
      events.filter(
        (event) =>
          event._tag === "BlockStatusChanged" &&
          event.block === blockId("gen") &&
          event.status._tag === "Running",
      ).length,
  )

const BEFORE = ["m1", "e1", "one"]
const REFUSED = { _tag: "Refused", reason: { _tag: "NextFilesChanged" } } as const

type Needs = Engine | Caller | SettingsStore
type Pressed = Effect.Effect<unknown, unknown, Needs>

interface Who {
  readonly name: string
  readonly meetsQuestion: boolean
  /** Its accept, ready to be pressed: what it answers once it ends. */
  readonly press: (rb: Changed) => Effect.Effect<Pressed, unknown, Needs>
  readonly refused: (rb: Changed, answer: unknown) => Effect.Effect<void, unknown>
  readonly accepted: string[]
}

const ALL = ["m2", "e2", "one"]

const refusedAnswer = (_: Changed, answer: unknown) =>
  Effect.sync(() => expect(answer).toEqual(REFUSED))

/** The agent has read the values the person entered, as its run needs. */
const agentReady = (rb: Changed, confirmAgentRuns: boolean) =>
  Effect.gen(function* () {
    yield* rb.change({ confirmAgentRuns })
    yield* asAgent(rb.engine.confirmValues(rb.target("cfg")))
    yield* settle
  })

const AGENT_RUN = (rb: Changed) => rb.engine.runBlock(rb.target("gen"))

const PERSON_ONE: Who = {
  name: "a person's Accept of one file",
  meetsQuestion: true,
  press: (rb) => Effect.succeed(rb.accept(["extra.txt"])),
  refused: refusedAnswer,
  accepted: ["m1", "e2", "one"],
}

const PERSON_ALL: Who = {
  name: "a person's Accept all",
  meetsQuestion: true,
  press: (rb) => Effect.succeed(rb.acceptAll),
  refused: refusedAnswer,
  accepted: ALL,
}

const AUTO: Who = {
  name: "auto-accept",
  // A block with a question is never auto-accepted.
  meetsQuestion: false,
  press: (rb) => Effect.succeed(rb.setSettings({ autoAccept: true })),
  refused: (rb) =>
    Effect.gen(function* () {
      expect(yield* runs(rb)).toBe(1)
    }),
  accepted: ALL,
}

const AGENT: Who = {
  name: "an agent's run",
  meetsQuestion: true,
  press: (rb) =>
    Effect.gen(function* () {
      yield* agentReady(rb, false)
      return asAgent(AGENT_RUN(rb))
    }),
  refused: refusedAnswer,
  accepted: ALL,
}

const APPROVED: Who = {
  name: "an agent's run a person approves",
  meetsQuestion: true,
  press: (rb) =>
    Effect.gen(function* () {
      yield* agentReady(rb, true)
      const asked = yield* asAgent(rb.engine.runBlock(rb.target("gen")))
      if (asked._tag !== "AwaitingApproval") throw new Error(`Expected an approval: ${asked._tag}`)
      return rb.engine.resolveApproval({
        session: rb.session,
        approval: asked.approval,
        approve: true,
      })
    }),
  refused: (rb) =>
    Effect.gen(function* () {
      const events = yield* rb.events
      expect(
        events.flatMap((event) => (event._tag === "ApprovalResolved" ? [event.approved] : [])),
      ).toEqual([false])
    }),
  accepted: ALL,
}

const WHO = [PERSON_ONE, PERSON_ALL, AUTO, AGENT, APPROVED]

interface Ending {
  readonly name: string
  readonly end: () => void
  /** What the next files are while the accept is still held. */
  readonly during: "rendered anew" | "still rendering" | "gone"
}

const RENEWS: Ending = {
  name: "a sign-in renews with another value",
  end: () => {
    account.user = "two"
    account.expiresAt = WARNING * 100
  },
  during: "rendered anew",
}

const RENEWS_SLOWLY: Ending = {
  ...RENEWS,
  name: "a sign-in renews and the new render isn't there yet",
  during: "still rendering",
}

const EXPIRES: Ending = {
  name: "a sign-in expires",
  end: () => {
    account.expiresAt = 0
  },
  during: "gone",
}

/** Presses, holds the accept at `place`, does `meanwhile`, and lets it end. */
const pressedThrough = (
  rb: Changed,
  who: Who,
  place: Place,
  meanwhile: Effect.Effect<unknown, unknown, Needs>,
) =>
  Effect.gen(function* () {
    const press = yield* who.press(rb)
    yield* TestClock.setTime(RENEWS_AT - BEFORE_IT)
    const gate = yield* Deferred.make<void>()
    // The settings are read all along, so only the read after the folder's is held.
    const first = place === "settings" ? "folder" : place
    const firstGate = place === "settings" ? yield* Deferred.make<void>() : gate
    held = false
    gates.set(first, firstGate)
    const pressed = yield* Effect.forkChild(press)
    yield* settle
    if (place === "settings") {
      expect(held).toBe(true)
      held = false
      gates.set("settings", gate)
      yield* Deferred.succeed(firstGate, undefined)
      yield* settle
    }
    expect(held).toBe(true)
    yield* meanwhile
    yield* Deferred.succeed(gate, undefined)
    yield* settle
    const answer = yield* Fiber.join(pressed)
    yield* settle
    return answer
  })

const sentMeanwhile = <A, B>(
  first: Effect.Effect<A, unknown, Needs>,
  then: Effect.Effect<B, unknown, Needs>,
) =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    held = false
    gates.set("folder", gate)
    const before = yield* Effect.forkChild(first)
    yield* settle
    expect(held).toBe(true)
    const after = yield* Effect.forkChild(then)
    yield* settle
    yield* Deferred.succeed(gate, undefined)
    const answers = [yield* Fiber.join(before), yield* Fiber.join(after)] as const
    yield* settle
    return answers
  })

for (const place of ["folder", "settings", "question"] as const) {
  describe(`while the ${place} ${place === "settings" ? "are" : "is"} read`, () => {
    for (const who of WHO) {
      if (place === "question" && !who.meetsQuestion) continue
      const tag = place === "question" ? "Asking" : "Writer"

      for (const ending of [RENEWS, RENEWS_SLOWLY, EXPIRES]) {
        it(`${who.name} writes nothing once ${ending.name}`, async () => {
          await withEngine(
            Effect.gen(function* () {
              const rb = yield* changed
              const slow = yield* Deferred.make<void>()
              const answer = yield* pressedThrough(
                rb,
                who,
                place,
                Effect.gen(function* () {
                  // The new render's own auto-accept is a later one, of files as they are then.
                  if (who === AUTO) yield* rb.setSettings({ autoAccept: false })
                  if (ending.during === "still rendering") gates.set("render", slow)
                  ending.end()
                  yield* TestClock.adjust(BEFORE_IT)
                  yield* settle
                  const now = yield* rb.nextFiles
                  expect(now._tag === "Success" && now.success.version !== rb.version).toBe(
                    ending.during === "rendered anew",
                  )
                }),
              )
              yield* Deferred.succeed(slow, undefined)
              yield* settle
              yield* who.refused(rb, answer)
              expect(yield* rb.onDisk).toEqual(BEFORE)
              expect(yield* rb.renders).toEqual(
                ending.during === "gone" ? [] : renderedInto.slice(-1),
              )
              yield* rb.close
              expect(yield* rb.renders).toEqual([])
            }),
            tag,
          )
        })
      }

      it(`${who.name} writes what it should when nothing changes`, async () => {
        await withEngine(
          Effect.gen(function* () {
            const rb = yield* changed
            yield* pressedThrough(rb, who, place, Effect.void)
            expect(yield* rb.onDisk).toEqual(who.accepted)
            expect(yield* runs(rb)).toBe(2)
            expect(yield* rb.status).toEqual({ _tag: "Done", outcome: "success" })
          }),
          tag,
        )
      })
    }
  })
}

describe("an agent's run that would wait for approval", () => {
  for (const ending of [RENEWS, EXPIRES]) {
    it(`asks for none of files already let go once ${ending.name}`, async () => {
      await withEngine(
        Effect.gen(function* () {
          const rb = yield* changed
          yield* agentReady(rb, true)
          const waits: Who = { ...AGENT, press: () => Effect.succeed(asAgent(AGENT_RUN(rb))) }
          const answer = yield* pressedThrough(
            rb,
            waits,
            "folder",
            Effect.gen(function* () {
              ending.end()
              yield* TestClock.adjust(BEFORE_IT)
              yield* settle
            }),
          )
          expect(answer).toEqual(REFUSED)
          expect(yield* rb.onDisk).toEqual(BEFORE)
        }),
      )
    })
  }
})

describe("a person's run whose question is looked for while a sign-in renews", () => {
  it("leaves no question open about the values it had when a sign-in renews with another while it is looked for", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        asks = { subject: "s", heading: "Sure?", message: "Sure?", choices: ["go"] }
        const pressRun: Who = { ...PERSON_ALL, press: () => Effect.succeed(AGENT_RUN(rb)) }
        yield* pressedThrough(
          rb,
          pressRun,
          "question",
          Effect.gen(function* () {
            RENEWS.end()
            yield* TestClock.adjust(BEFORE_IT)
            yield* settle
          }),
        )
        const view = asTask(yield* rb.engine.getBlock(rb.target("gen")))
        expect(view.question).toBeUndefined()
        expect(yield* rb.onDisk).toEqual(BEFORE)
      }),
      "Asking",
    )
  })
})

describe("an accept of next files that comes after the render was let go", () => {
  const after: ReadonlyArray<
    readonly [
      string,
      (rb: Changed) => Effect.Effect<unknown, unknown, FileSystem | Caller | RunbookReloads>,
    ]
  > = [
    [
      "a reload",
      (rb) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem
          yield* fs.writeFile(RUNBOOK, `${runbook("Writer")}\n\nMore.\n`)
          yield* (yield* RunbookReloads).reload(rb.session, "read", "watcher")
        }),
    ],
    ["a reset", (rb) => rb.engine.resetBlock(rb.target("gen"))],
  ]

  for (const [name, happens] of after) {
    it(`answers NextFilesChanged and writes nothing: ${name}`, async () => {
      await withEngine(
        Effect.gen(function* () {
          const rb = yield* changed
          yield* happens(rb)
          yield* settle
          expect(yield* rb.accept(["extra.txt"])).toEqual(REFUSED)
          expect(yield* rb.acceptAll).toEqual(REFUSED)
          yield* settle
          expect(yield* rb.onDisk).toEqual(BEFORE)
          yield* rb.close
          expect(yield* rb.renders).toEqual([])
        }),
      )
    })
  }
})

describe("the render an accept takes", () => {
  for (const who of WHO)
    it(`is what is written, and is there until the run ends: ${who.name}`, async () => {
      await withEngine(
        Effect.gen(function* () {
          const rb = yield* changed
          const made = renderedInto.length
          const slow = yield* Deferred.make<void>()
          const press = yield* who.press(rb)
          gates.set("run", slow)
          const pressed = yield* Effect.forkChild(press)
          yield* settle
          expect(yield* rb.renders).toEqual(renderedInto.slice(made - 1, made))
          expect(renderedInto.length).toBe(made)
          yield* Deferred.succeed(slow, undefined)
          yield* Fiber.join(pressed)
          yield* settle
          expect(yield* rb.onDisk).toEqual(who.accepted)
          expect(yield* rb.renders).not.toContain(renderedInto[made - 1])
        }),
      )
    })

  it("is there until the run ends: auto-accept of a render that just ended", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* rb.change({ autoAccept: true })
        const slow = yield* Deferred.make<void>()
        gates.set("run", slow)
        yield* rb.set({ main: "m3" })
        const taken = renderedInto.at(-1)
        expect(yield* rb.renders).toEqual(renderedInto.slice(-1))
        yield* Deferred.succeed(slow, undefined)
        yield* settle
        expect(yield* rb.onDisk).toEqual(["m3", "e2", "one"])
        expect(yield* rb.renders).not.toContain(taken)
      }),
    )
  })

  it("is there until a stopped run has let go, and is let go as the run ends", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        renderThereAtRunEnd.length = 0
        const taken = renderedInto.at(-1)
        gates.set("run", yield* Deferred.make<void>())
        expect((yield* rb.acceptAll)._tag).toBe("Started")
        yield* settle
        expect(yield* rb.engine.cancelBlock(rb.target("gen"))).toBe("cancelled")
        yield* settle
        expect(renderThereAtRunEnd).toEqual([true])
        expect(yield* rb.renders).not.toContain(taken)
      }),
    )
  })

  for (const who of WHO)
    it(`is let go when the run can't start: ${who.name}`, async () => {
      await withEngine(
        Effect.gen(function* () {
          const rb = yield* changed
          const press = yield* who.press(rb)
          expect(yield* rb.renders).toHaveLength(1)
          startFails = true
          yield* Effect.exit(press)
          yield* settle
          expect(yield* rb.renders).toEqual([])
          expect(yield* rb.onDisk).toEqual(BEFORE)
        }),
      )
    })

  it("stays held when an approval is withdrawn for the question its run now asks", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        const approve = yield* APPROVED.press(rb)
        asks = { subject: "s", heading: "Sure?", message: "Sure?", choices: ["go"] }
        yield* approve
        yield* settle
        yield* APPROVED.refused(rb, undefined)
        const next = yield* rb.nextFiles
        expect(next._tag === "Success" ? next.success.version : next).toBe(rb.version)
        expect(yield* rb.onDisk).toEqual(BEFORE)
      }),
      "Asking",
    )
  })
})

describe("a render that will never be accepted", () => {
  it("is let go at once when it fails", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        renderFails = true
        yield* rb.set({ main: "m3" })
        expect((yield* rb.nextFiles)._tag).toBe("Failure")
        expect(yield* rb.renders).toEqual([])
      }),
    )
  })

  it("is let go at once when its files can't be read again", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        unreadable = true
        expect(yield* rb.acceptAll).toEqual(REFUSED)
        yield* settle
        expect(yield* rb.renders).toEqual([])
      }),
    )
  })

  it("is ended and let go while it renders once the block's sign-in expires", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* TestClock.setTime(RENEWS_AT - BEFORE_IT)
        held = false
        gates.set("render", yield* Deferred.make<void>())
        yield* rb.set({ main: "m3" })
        expect(held).toBe(true)
        EXPIRES.end()
        yield* TestClock.adjust(BEFORE_IT)
        yield* settle
        expect(yield* rb.renders).toEqual([])
      }),
    )
  })
})

it("lets go of a render that ends overtaken by a change that is still being saved", async () => {
  await withEngine(
    Effect.gen(function* () {
      const rb = yield* changed
      const slow = yield* Deferred.make<void>()
      gates.set("render", slow)
      yield* rb.set({ main: "m3" })
      const overtaken = renderedInto.at(-1)
      expect(yield* rb.renders).toEqual(renderedInto.slice(-1))
      const saving = makeHold()
      database.holding.set("putEvent", saving)
      const setting = yield* Effect.forkChild(rb.set({ main: "m4" }))
      yield* Deferred.await(saving.reached)
      yield* Deferred.succeed(slow, undefined)
      yield* settle
      database.holding.delete("putEvent")
      yield* Deferred.succeed(saving.release, undefined)
      yield* Fiber.join(setting)
      yield* settle
      expect(yield* rb.renders).toHaveLength(1)
      expect(yield* rb.renders).not.toContain(overtaken)
    }),
  )
})

/** Changes `main` while a sign-in's renewal is between its steps; `shown` is the version then. */
const overlapped = (rb: Changed) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(RENEWS_AT - BEFORE_IT)
    const first = makeHold()
    const second = makeHold()
    RENEWS.end()
    database.holding.set("putEvent", first)
    yield* TestClock.adjust(BEFORE_IT)
    yield* settle
    yield* Deferred.await(first.reached)
    const setting = yield* Effect.forkChild(rb.set({ main: "m3" }))
    yield* settle
    database.holding.set("putEvent", second)
    yield* Deferred.succeed(first.release, undefined)
    yield* settle
    yield* Deferred.await(second.reached)
    const shown = yield* rb.engine.getNextFiles(rb.target("gen"))
    database.holding.delete("putEvent")
    yield* Deferred.succeed(second.release, undefined)
    yield* Fiber.join(setting)
    yield* settle
    return shown
  })

it("renders the request that is asked once when two changes of a block overlap, and takes a press on it", async () => {
  await withEngine(
    Effect.gen(function* () {
      const rb = yield* changed
      const made = renderedInto.length
      const shown = yield* overlapped(rb)
      expect(renderedInto.length - made).toBe(1)
      expect(yield* rb.renders).toHaveLength(1)
      yield* rb.engine.acceptNextFiles({
        ...rb.target("gen"),
        nextFilesVersion: shown.version,
        files: ["main.txt"],
      })
      yield* settle
      expect(yield* rb.onDisk).toEqual(["m3", "e1", "one"])
    }),
  )
})

it("writes the person's last change by itself when two changes of a block overlap", async () => {
  await withEngine(
    Effect.gen(function* () {
      const rb = yield* changed
      yield* rb.change({ autoAccept: true })
      expect(yield* rb.onDisk).toEqual(ALL)
      yield* overlapped(rb)
      expect(yield* rb.onDisk).toEqual(["m3", "e2", "two"])
    }),
  )
})

describe("a command sent while an accept reads the folder", () => {
  for (const [turned, change] of [
    ["auto-accept is turned off", { autoAccept: false }],
    ["instruction mode is turned on", { instructionMode: true }],
  ] as const)
    it(`starts no run by itself once ${turned}`, async () => {
      await withEngine(
        Effect.gen(function* () {
          const rb = yield* changed
          const gate = yield* Deferred.make<void>()
          held = false
          gates.set("folder", gate)
          yield* rb.change({ autoAccept: true })
          expect(held).toBe(true)
          yield* rb.change(change)
          yield* Deferred.succeed(gate, undefined)
          yield* settle
          expect(yield* runs(rb)).toBe(1)
          expect(yield* rb.onDisk).toEqual(BEFORE)
        }),
      )
    })

  it("waits for auto-accept, which writes the person's change before an agent's", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* sentMeanwhile(
          rb.setSettings({ autoAccept: true }),
          asAgent(rb.engine.setValues({ ...rb.target("cfg"), values: { extra: "agent" } })),
        )
        expect(yield* rb.onDisk).toEqual(ALL)
        const next = yield* rb.nextFiles
        expect(next._tag === "Success" ? next.success.waits : next).toBe("agentChange")
      }),
    )
  })

  it("waits for a person's Accept all, which writes what they saw though they then Keep a file", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* rb.edit("main.txt", "mine")
        yield* rb.set({ extra: "e3" })
        const { version } = yield* rb.engine.getNextFiles(rb.target("gen"))
        const next = { ...rb.target("gen"), nextFilesVersion: version }
        const [accepted, kept] = yield* sentMeanwhile(
          rb.engine.runBlock(next),
          rb.engine.keepNextFiles({ ...next, files: ["main.txt"] }),
        )
        expect(accepted).toMatchObject({ _tag: "Started" })
        expect(kept).toEqual(REFUSED)
        expect(yield* rb.onDisk).toEqual(["m2", "e3", "one"])
      }),
    )
  })

  it("waits for the held files to be written once ask turns to the template's file", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* rb.change({ autoAccept: true, editedFiles: "ask" })
        yield* rb.edit("main.txt", "mine")
        yield* rb.set({ main: "m3", extra: "e3" })
        expect(yield* rb.onDisk).toEqual(["mine", "e3", "one"])
        yield* sentMeanwhile(
          rb.setSettings({ editedFiles: "template" }),
          asAgent(rb.engine.setValues({ ...rb.target("cfg"), values: { extra: "agent" } })),
        )
        expect(yield* rb.onDisk).toEqual(["m3", "e3", "one"])
      }),
    )
  })

  it("waits for the run auto-accept starts, which a person's reset then ends", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* sentMeanwhile(
          rb.setSettings({ autoAccept: true }),
          rb.engine.resetBlock(rb.target("gen")),
        )
        expect(yield* runs(rb)).toBe(2)
        expect(yield* rb.status).toEqual({ _tag: "Idle" })
      }),
    )
  })

  it("writes what a person types while the run auto-accept started is going, in one more run", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        const gate = yield* Deferred.make<void>()
        gates.set("run", gate)
        yield* rb.change({ autoAccept: true })
        for (const main of ["m3", "m4", "m5"]) yield* rb.set({ main })
        expect((yield* rb.status)._tag).toBe("Running")
        expect(yield* rb.onDisk).toEqual(BEFORE)
        yield* Deferred.succeed(gate, undefined)
        yield* settle
        expect(yield* rb.onDisk).toEqual(["m5", "e2", "one"])
        expect(yield* rb.status).toEqual({ _tag: "Done", outcome: "success" })
        expect((yield* rb.engine.getNextFiles(rb.target("gen"))).files).toEqual([])
        expect(yield* runs(rb)).toBe(3)
      }),
    )
  })
})

describe("auto-accept starts no run", () => {
  it("of a block that asks the person first", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* rb.change({ autoAccept: true })
        yield* rb.set({ main: "m3" })
        expect(yield* rb.onDisk).toEqual(BEFORE)
        expect(yield* runs(rb)).toBe(1)
      }),
      "Asking",
    )
  })

  it("for a person's change beside an agent's, whatever the agent reads and asks for", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* rb.change({ autoAccept: true, confirmAgentRuns: true })
        expect(yield* rb.onDisk).toEqual(ALL)
        const { engine, session, target } = rb
        yield* asAgent(engine.setValues({ ...target("cfg"), values: { main: "agent" } }))
        yield* settle
        yield* rb.set({ extra: "e3" })
        yield* asAgent(engine.getSession({ session }))
        yield* asAgent(engine.getNextFiles(target("gen")))
        yield* asAgent(engine.confirmValues(target("cfg")))
        yield* settle
        const asked = yield* asAgent(engine.runBlock(target("gen")))
        expect(asked._tag).toBe("AwaitingApproval")
        yield* settle
        expect(yield* rb.onDisk).toEqual(ALL)
        expect(yield* runs(rb)).toBe(2)
      }),
    )
  })

  it("once the only files it would write are edited ones, which the setting now keeps", async () => {
    await withEngine(
      Effect.gen(function* () {
        const rb = yield* changed
        yield* rb.edit("main.txt", "mine")
        yield* rb.edit("extra.txt", "mine")
        yield* rb.set({ main: "m3" })
        yield* pressedThrough(rb, AUTO, "folder", rb.setSettings({ editedFiles: "mine" }))
        expect(yield* rb.onDisk).toEqual(["mine", "mine", "one"])
        expect(yield* runs(rb)).toBe(1)
      }),
    )
  })
})

it("leaves a run auto-accept started the person's, so an agent's reset of it asks", async () => {
  await withEngine(
    Effect.gen(function* () {
      const rb = yield* changed
      yield* rb.change({ confirmAgentRuns: true, autoAccept: true })
      expect(yield* rb.onDisk).toEqual(ALL)
      const asked = yield* asAgent(rb.engine.resetBlock(rb.target("gen")))
      expect(asked).toMatchObject({ _tag: "AwaitingApproval" })
      expect(yield* rb.status).toMatchObject({ _tag: "Done" })
    }),
  )
})
