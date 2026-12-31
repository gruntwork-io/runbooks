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
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { nameReadsOf } from "../document/valueReads.ts"
import type { ScriptedProvider } from "../test-utils/TestCredentialProviders.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { heldRenders } from "../test-utils/heldRenders.ts"
import {
  form,
  ownBlock,
  type Ran,
  recording,
  stepBlock,
  textOf,
} from "../test-utils/probeBlocks.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { asCredential, asTask } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller, LIMITS, NextRunVersion, type RunResult } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const WARNING = 5 * 60_000
const blockId = Schema.decodeSync(BlockId)

const newWorld = () => ({
  ran: [] as Ran[],
  renders: heldRenders(),
  given: "g0",
  region: "",
  expiresIn: undefined as number | undefined,
  stamp: "s0",
  envReads: 0,
  detecting: undefined as Deferred.Deferred<void> | undefined,
  settings: { agentAccess: true, confirmAgentRuns: false, autoAccept: false },
})

let world = newWorld()

const noted = recording((ran) => void world.ran.push(ran))

const give = defineTask({
  name: "Give",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({ v: { sensitive: false } }),
  run: () =>
    Stream.suspend(() =>
      Stream.make({ _tag: "Output" as const, key: "v" as const, value: world.given }),
    ),
  instruction: () => [],
})

const write = defineTask({
  name: "Write",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["files", "process"],
  outputs: () => ({}),
  writtenNames: () => Result.succeed([]),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      for (const [name, value] of reads.values)
        yield* Effect.orDie(
          fs.writeFile(`${into}/${name}.txt`, `${textOf(Redacted.value(value))}\n`),
        )
    }),
  run: (_p, input) =>
    Stream.fromEffectDrain(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const { rendered } = input
        if (rendered === undefined) return yield* Effect.die("A Write's run is given its render.")
        for (const at of rendered.files)
          yield* Effect.orDie(
            fs.copyFile(`${rendered.folder}/${at}`, `${input.paths.output}/${at}`),
          )
      }),
    ),
  instruction: () => [],
})

const TOKEN = "hunter2secret"

/** Its script marks its output as sensitive, which nothing says at load. */
const mark = defineTask({
  ...give,
  name: "Mark",
  run: (_p, input) =>
    Stream.fromEffectDrain(
      Effect.flatMap(FileSystem, (fs) =>
        Effect.orDie(
          fs.writeFile(Redacted.value(input.env["RUNBOOK_OUTPUT"]!), `sensitive:v=${TOKEN}\n`),
        ),
      ),
    ),
})

const save = defineTask({
  name: "Save",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ folder: Schema.String }),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({ folder: { sensitive: false } }),
  fields: (p) =>
    Effect.succeed(
      toyFormSpec([
        { name: "Custom", type: "bool", default: true },
        { name: "Folder", type: "string", default: p.folder, showWhen: { Custom: ["true"] } },
      ]),
    ),
  writtenNames: (_p, _files, fieldTexts) => {
    const text = fieldTexts.get("Folder") ?? ""
    return Result.succeed([{ text, prop: "folder" as const, reads: nameReadsOf(text) }])
  },
  run: (_p, input) => {
    const folder = textOf(Redacted.value(input.values.get("Folder")!))
    return Stream.make(
      { _tag: "Log" as const, stream: "stdout" as const, line: `Saved ${folder}` },
      { _tag: "Output" as const, key: "folder" as const, value: folder },
    )
  },
  instruction: () => [],
})

const saveAsking = defineTask({
  ...save,
  name: "SaveAsking",
  question: {
    choices: [{ key: "use", label: "Use it", does: "uses the folder that is there" }],
    ask: (_p, { values }) => {
      const folder = textOf(Redacted.value(values.get("Folder")!))
      return Effect.succeedSome({
        subject: folder,
        heading: "The folder is there",
        message: `${folder} is there already.`,
        choices: ["use" as const] as const,
      })
    },
  },
})

const fetchRef = defineTask({
  name: "FetchRef",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ ref: Schema.String }),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({}),
  fields: (p) =>
    Effect.succeed(
      toyFormSpec([
        { name: "ref", type: "string", default: p.ref },
        { name: "adopt", type: "string" },
      ]),
    ),
  writtenNames: (_p, _files, fieldTexts) => {
    const ref = fieldTexts.get("ref") ?? ""
    const adopt = fieldTexts.get("adopt") ?? ""
    return Result.succeed([
      {
        text: ref,
        prop: "ref" as const,
        field: "Ref",
        kind: "branch" as const,
        reads: nameReadsOf(ref),
      },
      { text: adopt, field: "Adopt Checkout", reads: nameReadsOf(adopt) },
    ])
  },
  run: () => Stream.empty,
  instruction: () => [],
})

const REGISTRY = {
  ...TOY_REGISTRY,
  CloudLogin: {
    ...TOY_REGISTRY.CloudLogin,
    outputs: () => ({
      account: { sensitive: false },
      expires: { sensitive: false, renews: true as const },
      stamp: { sensitive: false },
    }),
  },
  Step: stepBlock(noted),
  Own: ownBlock(noted),
  Give: give,
  Write: write,
  Mark: mark,
  Save: save,
  SaveAsking: saveAsking,
  FetchRef: fetchRef,
}

const cloud = (): ScriptedProvider => {
  let account = "none"
  const identity = () => ({
    principal: "me",
    kind: "user" as const,
    method: "sso",
    targets: { account: { id: account, name: account } },
  })
  return {
    info: {
      methods: [{ name: "sso", label: "SSO", fields: [] }],
      levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
      sources: [],
      requirements: [],
      names: ["CLOUD_TOKEN", "account"],
    },
    detect: (_sources, constraints) =>
      Effect.suspend(() =>
        world.detecting === undefined ? Effect.void : Deferred.await(world.detecting),
      ).pipe(
        Effect.map(() => {
          account = constraints.pins["account"] ?? "none"
          return Option.some({ identity: identity(), source: "env" })
        }),
      ),
    signIn: () => Stream.suspend(() => Stream.make({ _tag: "SignedIn", identity: identity() })),
    select: () => Effect.sync(identity),
    env: Effect.sync(() => {
      world.envReads += 1
      const expiresAt = Option.fromUndefinedOr(world.expiresIn).pipe(
        Option.map((millis) => DateTime.makeUnsafe(WARNING + millis)),
      )
      const output = (name: string, value: string) => ({
        name,
        value: Redacted.make(value),
        sensitive: false,
        to: ["output" as const],
        file: false,
      })
      return {
        values: [
          {
            name: "CLOUD_TOKEN",
            value: Redacted.make(`tok-${account}`),
            sensitive: false,
            to: ["env" as const],
            file: false,
          },
          output("account", account),
          output("expires", `until-${world.expiresIn ?? "never"}`),
          output("stamp", world.stamp),
        ],
        expiresAt,
      }
    }),
    signOut: Effect.void,
  }
}

const turns = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
})

const settle = Effect.gen(function* () {
  for (let round = 0; round < 10; round++) {
    yield* turns
    yield* TestClock.adjust(10)
  }
  yield* turns
})

const pastTheWait = Effect.andThen(TestClock.adjust(LIMITS.maxRenderWaitMillis), settle)

const run = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller | RunbookReloads | FileSystem>,
): Promise<A> =>
  Effect.runPromise(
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
      Effect.provide(testCredentialProviders({ cloud }, [])),
      Effect.provide(testSettingsStore(world.settings)),
      Effect.provide(testSessionStore({})),
      Effect.provide(makeTestGitClient()),
      Effect.provide(world.renders.layer),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb", "/work"])),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

type Values = Readonly<Record<string, string>>

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const reloads = yield* RunbookReloads
  const fs = yield* FileSystem
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session, trust } = result.session
  yield* engine.trustSession({ session, hash: trust.hash })
  yield* settle
  const target = (block: string) => ({ session, block: blockId(block) })
  const { blocks } = yield* engine.getDocument({ session })
  const has = (id: string) => blocks.some((block) => block.id === id)
  for (const block of blocks)
    if (block.class === "credential" && block.id !== undefined) {
      yield* engine.actOnCredential({ ...target(block.id), action: { _tag: "Confirm" } })
      yield* settle
    }
  const forked = <E, R>(command: Effect.Effect<RunResult | undefined, E, R>) =>
    Effect.tap(Effect.forkChild(command), () => settle)
  return {
    engine,
    session,
    target,
    has,
    set: (block: string, values: Values) =>
      Effect.andThen(Effect.forkChild(engine.setValues({ ...target(block), values })), settle),
    agentSets: (block: string, values: Values) =>
      Effect.andThen(
        Effect.forkChild(asAgent(engine.setValues({ ...target(block), values }))),
        settle,
      ),
    submit: (block: string) => forked(engine.runBlock(target(block))),
    run: () => forked(engine.runBlock(target("gen"))),
    forked,
    give: (value: string) =>
      Effect.gen(function* () {
        world.given = value
        yield* engine.runBlock(target("up"))
        yield* settle
      }),
    reset: (block: string) => Effect.andThen(engine.resetBlock(target(block)), settle),
    stop: (block: string) => Effect.andThen(engine.cancelBlock(target(block)), settle),
    reload: (next: string) =>
      Effect.gen(function* () {
        yield* fs.writeFile(RUNBOOK, next)
        const reloaded = yield* reloads.reload(session, "read", "watcher")
        if (reloaded._tag !== "Reloaded") throw new Error(JSON.stringify(reloaded))
        yield* settle
      }),
  }
})

/** What a request answered: its refusal's reason, or its tag. */
const answer = <E>(fiber: Fiber.Fiber<RunResult | undefined, E>) =>
  Effect.map(Fiber.join(fiber), (result): unknown =>
    result?._tag === "Refused" ? result.reason : (result?._tag ?? "Started"),
  )

const waiting = (...fibers: ReadonlyArray<Fiber.Fiber<unknown, unknown>>) =>
  expect(fibers.map((fiber) => fiber.pollUnsafe()?._tag)).toEqual(fibers.map(() => undefined))

const given = () => world.ran.map(({ env }) => env)

const page = (...blocks: ReadonlyArray<string>) => blocks.join("\n\n")

const UPPER = "{{ .Name | upper }}"
const SRC = form("src", [
  ["Name", "web"],
  ["Slow", UPPER],
])
const envOf = (env: Values) =>
  `env={{ ${Object.entries(env)
    .map(([name, value]) => `${name}: "${value}"`)
    .join(", ")} }}`
const step = (env: Values, attributes = "") => `<Step id="gen" ${attributes} ${envOf(env)} />`

const VALUE_CHANGED = { _tag: "ValueChanged" }
const unsubmitted = (...forms: ReadonlyArray<string>) => ({
  _tag: "Blocked",
  by: forms.map((block) => ({ _tag: "WaitingFor", block: blockId(block), capability: "values" })),
})

const refusedOf = (...forms: ReadonlyArray<string>) => ({
  ...unsubmitted(...forms),
  refusedForms: forms.map((block) => blockId(block)),
})

const test = <A, E>(
  runbook: string,
  body: (rb: Rb) => Effect.Effect<A, E, Engine | Caller | RunbookReloads | FileSystem>,
  settings: Partial<typeof world.settings> = {},
) => {
  world = newWorld()
  Object.assign(world.settings, settings)
  return run(
    runbook,
    Effect.flatMap(opened, (rb) => body(rb)),
  )
}

const UP = { V_UP: "{{ .outputs.up.v }}" }

interface Kind {
  readonly name: string
  readonly gen: ReadonlyArray<string>
  /**
   * What the step is given of the value of the form's `Name` it starts with. None where the Submit
   * changes the account of its sign-in, which starts over with a login the run's press never held.
   */
  readonly seen?: (name: string) => Values
}

const byName = (name: string): Values => ({ V_NAME: name })

const KINDS: ReadonlyArray<Kind> = [
  {
    name: "a step that reads the form",
    gen: [step({ V_NAME: "{{ .inputs.Name }}", ...UP }, 'inputsId="src"')],
    seen: byName,
  },
  {
    name: "a step with a form of its own that reads it",
    gen: [
      [
        `<Own id="gen" ${envOf({ V_NAME: "{{ .inputs.Full }}", ...UP })}>`,
        "```yaml",
        "- name: Full",
        "  type: string",
        "  default: '{{ .outputs.src.Name }}'",
        "```",
        "</Own>",
      ].join("\n"),
    ],
    seen: byName,
  },
  {
    name: "a step that reads it through a second form",
    gen: [
      form("mid", [["Full", "{{ .outputs.src.Name }}"]]),
      step({ V_NAME: "{{ .inputs.Full }}", ...UP }, 'inputsId="mid"'),
    ],
    seen: byName,
  },
  {
    name: "a step that reads it through a sign-in",
    gen: [
      '<CloudLogin id="cloud" account="{{ .outputs.src.Name }}" />',
      step(UP, 'envFrom={["cloud"]}'),
    ],
  },
]

type Rb = Effect.Success<typeof opened>

const approvalAsked = (rb: Rb) =>
  Effect.gen(function* () {
    const request = yield* asAgent(rb.engine.runBlock(rb.target("gen")))
    if (request._tag !== "AwaitingApproval") throw new Error(JSON.stringify(request))
    return rb.forked(
      Effect.map(
        rb.engine.resolveApproval({
          session: rb.session,
          approval: request.approval,
          approve: true,
        }),
        (result): RunResult | undefined => result,
      ),
    )
  })

const nextFilesShown = (rb: Rb) =>
  Effect.gen(function* () {
    const next = yield* rb.engine.getNextFiles(rb.target("gen"))
    const fs = yield* FileSystem
    return {
      written: Effect.map(fs.readFile(`/work/${rb.session}/generated/main.txt`), (text) =>
        text.trim(),
      ),
      accept: rb.forked(
        rb.engine.acceptNextFiles({
          ...rb.target("gen"),
          nextFilesVersion: next.version,
          files: ["main.txt"],
        }),
      ),
    }
  })

interface Newer {
  readonly name: string
  readonly between?: (rb: Rb) => Effect.Effect<unknown, unknown, never>
  readonly after?: (rb: Rb) => Effect.Effect<unknown, unknown, never>
  /** The `Name` the run starts with, or none where it is refused. */
  readonly starts?: string
}

const NEWER: ReadonlyArray<Newer> = [
  { name: "nothing changes", starts: "api" },
  {
    name: "an agent enters another value in the form",
    after: (rb) => rb.agentSets("src", { Name: "new" }) as never,
  },
  {
    name: "another block gives another output",
    after: (rb) => rb.give("g1") as never,
  },
  {
    name: "a value is entered in a form it doesn't read",
    after: (rb) => rb.set("note", { Text: "t1" }) as never,
    starts: "api",
  },
  {
    name: "another value is entered between the Submit and the Run",
    between: (rb) => rb.set("src", { Name: "new" }) as never,
    starts: "new",
  },
]

describe("a run pressed behind a Submit whose form still renders", () => {
  for (const kind of KINDS)
    for (const newer of NEWER)
      for (const before of [false, true])
        it(`${kind.name}, ${before ? "submitted before" : "never submitted"}: ${newer.name}`, () =>
          test(page('<Give id="up" />', SRC, form("note", [["Text", "t0"]]), ...kind.gen), (rb) =>
            Effect.gen(function* () {
              yield* rb.give("g0")
              if (before) {
                yield* rb.set("src", { Name: "old" })
                yield* rb.submit("src")
              }
              if (rb.has("mid")) yield* rb.submit("mid")
              yield* world.renders.hold("api")
              const enter = newer.between === undefined ? rb.set : rb.agentSets
              yield* enter("src", { Name: "api" })
              const submit = yield* rb.submit("src")
              if (newer.between !== undefined) yield* newer.between(rb)
              const running = yield* rb.run()
              waiting(submit, running)
              if (newer.after !== undefined) yield* newer.after(rb)
              expect(given()).toEqual([])
              yield* world.renders.release("api")
              yield* settle
              const { seen } = kind
              const { starts } = newer
              expect([yield* answer(submit), yield* answer(running), given()]).toEqual(
                seen === undefined || starts === undefined
                  ? ["Submitted", VALUE_CHANGED, []]
                  : ["Submitted", "Started", [{ ...seen(starts), V_UP: "g0" }]],
              )
            }),
          ))
})

describe("a run behind a Submit of the form that a sign-in reads its account from", () => {
  const runbook = page(
    '<Give id="up" />',
    form("src", [
      ["Name", "web"],
      ["Zone", "z0"],
      ["Slow", "{{ .Zone | upper }}"],
    ]),
    '<CloudLogin id="cloud" account="{{ .outputs.src.Name }}" />',
    step(UP, 'envFrom={["cloud"]}'),
  )
  const startedAs = (account: string) => [
    "Started",
    [{ CLOUD_TOKEN: `tok-${account}`, V_UP: "g0" }],
  ]
  const pressedBoth = (rb: Rb, values: Values, held: string) =>
    Effect.gen(function* () {
      yield* rb.give("g0")
      yield* rb.submit("src")
      const login = yield* rb.engine.getBlock(rb.target("cloud"))
      expect(asCredential(login).credential).toMatchObject({ _tag: "Ready" })
      yield* world.renders.hold(held)
      yield* rb.set("src", values)
      const submit = yield* rb.submit("src")
      const running = yield* rb.run()
      waiting(submit, running)
      return { submit, running }
    })
  const release = (held: string) => Effect.andThen(world.renders.release(held), settle)

  it("starts with the login it was pressed with where the account stays", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        const { submit, running } = yield* pressedBoth(rb, { Zone: "z1" }, "z1")
        yield* release("z1")
        expect(yield* answer(submit)).toBe("Submitted")
        expect([yield* answer(running), given()]).toEqual(startedAs("web"))
      }),
    ))

  it("is Blocked by the sign-in where the account changes and the new sign-in takes a while", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        const { submit, running } = yield* pressedBoth(rb, { Name: "api", Zone: "z1" }, "z1")
        world.detecting = yield* Deferred.make<void>()
        yield* release("z1")
        expect(yield* answer(submit)).toBe("Submitted")
        expect([yield* answer(running), given()]).toEqual([
          {
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: blockId("cloud"), capability: "env" }],
          },
          [],
        ])
        yield* Deferred.succeed(world.detecting, undefined)
        yield* settle
        expect(given()).toEqual([])
      }),
    ))

  it("is refused ValueChanged where the new sign-in is ready at once, and the next Run has its token", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        const { submit, running } = yield* pressedBoth(rb, { Name: "api", Zone: "z1" }, "z1")
        yield* release("z1")
        expect(yield* answer(submit)).toBe("Submitted")
        expect([yield* answer(running), given()]).toEqual([VALUE_CHANGED, []])
        expect([yield* answer(yield* rb.run()), given()]).toEqual(startedAs("api"))
      }),
    ))
})

const REQUIRED = ["required: true"]
const slow = (id: string, template = UPPER) =>
  form(id, [
    ["Name", "web"],
    ["Slow", template],
    ["Req", "r", REQUIRED],
  ])
const nameOf = (id: string, as: string) => ({ [as]: `{{ .outputs.${id}.Name }}` })
const read = (id: string) => step(nameOf(id, "V_NAME"))

describe("a step that reads two waiting forms", () => {
  const runbook = page(slow("a"), slow("b"), step({ ...nameOf("a", "V_A"), ...nameOf("b", "V_B") }))
  const bothPressed = (rb: Rb, empty?: "a" | "b") =>
    Effect.gen(function* () {
      yield* world.renders.hold("api")
      yield* world.renders.hold("bee")
      yield* rb.agentSets("a", { Name: "api" })
      yield* rb.agentSets("b", { Name: "bee" })
      if (empty !== undefined) yield* rb.set(empty, { Req: "" })
      const first = yield* rb.submit("a")
      const second = yield* rb.submit("b")
      const running = yield* rb.run()
      return { first, second, running }
    })

  it("runs once both Submits have gone through", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        const { first, second, running } = yield* bothPressed(rb)
        yield* world.renders.release("api")
        yield* settle
        expect(yield* answer(first)).toBe("Submitted")
        waiting(second, running)
        expect(given()).toEqual([])
        yield* world.renders.release("bee")
        yield* settle
        expect([yield* answer(second), yield* answer(running), given()]).toEqual([
          "Submitted",
          "Started",
          [{ V_A: "api", V_B: "bee" }],
        ])
      }),
    ))

  for (const refused of ["a", "b"] as const)
    it(`names the one that was refused: ${refused}`, () =>
      test(runbook, (rb) =>
        Effect.gen(function* () {
          const { running } = yield* bothPressed(rb, refused)
          yield* world.renders.release("api")
          yield* world.renders.release("bee")
          yield* settle
          expect([yield* answer(running), given()]).toEqual([refusedOf(refused), []])
        }),
      ))

  it("says the refused form was refused, and not the one that was reset", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        const { running } = yield* bothPressed(rb, "b")
        yield* world.renders.release("bee")
        yield* settle
        yield* rb.reset("a")
        yield* world.renders.release("api")
        yield* settle
        expect([yield* answer(running), given()]).toEqual([
          { ...unsubmitted("a", "b"), refusedForms: [blockId("b")] },
          [],
        ])
      }),
    ))
})

interface NotSubmitted {
  readonly name: string
  readonly press?: (rb: Rb) => Effect.Effect<unknown, unknown, never>
  readonly meanwhile?: (rb: Rb) => Effect.Effect<unknown, unknown, never>
  readonly submit: unknown
  readonly refused?: true
}

const NOT_SUBMITTED: ReadonlyArray<NotSubmitted> = [
  {
    name: "a required field was emptied before the press",
    press: (rb) => rb.set("src", { Req: "" }) as never,
    submit: { _tag: "NeedsInput" },
    refused: true,
  },
  {
    name: "what its rendering field renders from changes",
    meanwhile: (rb) => rb.give("g1") as never,
    submit: VALUE_CHANGED,
    refused: true,
  },
  {
    name: "the form is reset while it waits",
    meanwhile: (rb) => rb.reset("src") as never,
    submit: {},
  },
]

describe("a run behind a Submit that doesn't go through", () => {
  const runbook = page('<Give id="up" />', slow("src", `${UPPER}{{ .outputs.up.v }}`), read("src"))
  for (const way of NOT_SUBMITTED)
    for (const before of [false, true])
      it(`doesn't start: ${way.name}, ${before ? "submitted before" : "never submitted"}`, () =>
        test(runbook, (rb) =>
          Effect.gen(function* () {
            yield* rb.give("g0")
            if (before) yield* rb.submit("src")
            yield* world.renders.hold("api")
            const enter = way.press === undefined ? rb.set : rb.agentSets
            yield* enter("src", { Name: "api" })
            if (way.press !== undefined) yield* way.press(rb)
            const submit = yield* rb.submit("src")
            const running = yield* rb.run()
            if (way.meanwhile !== undefined) yield* way.meanwhile(rb)
            yield* world.renders.release("api")
            yield* settle
            expect(yield* answer(submit)).toMatchObject(way.submit as object)
            const blocked = way.refused === true ? refusedOf("src") : unsubmitted("src")
            expect([yield* answer(running), given()]).toEqual([blocked, []])
          }),
        ))

  it("doesn't start when the Submit's request is given up", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        yield* rb.give("g0")
        yield* world.renders.hold("api")
        yield* rb.set("src", { Name: "api" })
        const submit = yield* rb.submit("src")
        const running = yield* rb.run()
        yield* Fiber.interrupt(submit)
        yield* world.renders.release("api")
        yield* settle
        expect([yield* answer(running), given()]).toEqual([unsubmitted("src"), []])
      }),
    ))

  it("doesn't start when the form is reset after its Submit went through, while the run waits for another", () =>
    test(page(slow("a"), slow("b"), step({ ...nameOf("a", "V_A"), ...nameOf("b", "V_B") })), (rb) =>
      Effect.gen(function* () {
        yield* world.renders.hold("bee")
        yield* rb.set("b", { Name: "bee" })
        yield* world.renders.hold("api")
        yield* rb.set("a", { Name: "api" })
        const first = yield* rb.submit("a")
        const second = yield* rb.submit("b")
        const running = yield* rb.run()
        yield* world.renders.release("api")
        yield* settle
        expect(yield* answer(first)).toBe("Submitted")
        waiting(second, running)
        yield* rb.reset("a")
        yield* world.renders.release("bee")
        yield* settle
        expect([yield* answer(running), given()]).toEqual([unsubmitted("a"), []])
      }),
    ))
})

describe("a run whose Submit had ended before it arrived", () => {
  const runbook = page(slow("src"), read("src"))

  it("doesn't name a form as refused when its Submit was refused before the run", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        yield* rb.set("src", { Req: "" })
        expect(yield* answer(yield* rb.submit("src"))).toMatchObject({ _tag: "NeedsInput" })
        const blocked = {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("src"), capability: "run" }],
        }
        expect([yield* answer(yield* rb.run()), given()]).toEqual([blocked, []])
      }),
    ))

  it("starts with what a form submitted before holds, after a refused Submit", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        yield* rb.submit("src")
        yield* rb.set("src", { Req: "" })
        yield* rb.submit("src")
        yield* rb.set("src", { Req: "r" })
        expect([yield* answer(yield* rb.run()), given()]).toEqual(["Started", [{ V_NAME: "web" }]])
      }),
    ))
})

const behindACondition = page(
  slow("src"),
  `<When id="cond" of="src" key="Name" is={["web", "api"]}>\n\n${step({ V_FIXED: "one" })}\n\n</When>`,
)

describe("a session closed while a Submit waits", () => {
  it("answers the Submit and the run behind it, and starts nothing", () =>
    test(page(slow("src"), read("src")), (rb) =>
      Effect.gen(function* () {
        yield* world.renders.hold("api")
        yield* rb.set("src", { Name: "api" })
        const submit = yield* rb.submit("src")
        const running = yield* rb.run()
        waiting(submit, running)
        yield* rb.engine.closeSession({ session: rb.session })
        yield* pastTheWait
        expect([
          (yield* Effect.flip(Fiber.join(submit)))._tag,
          (yield* Effect.flip(Fiber.join(running)))._tag,
          given(),
        ]).toEqual(["UnknownSession", "UnknownSession", []])
      }),
    ))
})

describe("a form that a step reads only through a condition of a block around it", () => {
  it("holds the run behind its Submit", () =>
    test(behindACondition, (rb) =>
      Effect.gen(function* () {
        yield* world.renders.hold("api")
        yield* rb.set("src", { Name: "api" })
        const submit = yield* rb.submit("src")
        const running = yield* rb.run()
        waiting(submit, running)
        expect(given()).toEqual([])
        yield* world.renders.release("api")
        yield* settle
        expect([yield* answer(running), given()]).toEqual(["Started", [{ V_FIXED: "one" }]])
      }),
    ))

  it("refuses the run behind a refused Submit", () =>
    test(behindACondition, (rb) =>
      Effect.gen(function* () {
        yield* world.renders.hold("api")
        yield* rb.agentSets("src", { Name: "api" })
        yield* rb.set("src", { Req: "" })
        const submit = yield* rb.submit("src")
        const running = yield* rb.run()
        waiting(submit, running)
        yield* world.renders.release("api")
        yield* settle
        expect([yield* answer(running), given()]).toEqual([refusedOf("src"), []])
      }),
    ))
})

describe("a step that reads none of the waiting forms", () => {
  const runbook = page(slow("src"), form("note", [["Name", "n0"]]), read("note"))

  it("starts at once while a form it doesn't read still renders", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        yield* rb.submit("note")
        yield* world.renders.hold("api")
        yield* rb.set("src", { Name: "api" })
        const submit = yield* rb.submit("src")
        const running = yield* rb.run()
        expect([yield* answer(running), given()]).toEqual(["Started", [{ V_NAME: "n0" }]])
        waiting(submit)
      }),
    ))
})

describe("an approval behind a Submit", () => {
  const runbook = page(
    form("src", [
      ["Name", "web"],
      ["Spare", "s0"],
      ["Slow", "{{ .Spare | upper }}"],
      ["Req", "r", REQUIRED],
    ]),
    read("src"),
  )
  const asked = (rb: Rb) =>
    Effect.gen(function* () {
      yield* rb.submit("src")
      yield* world.renders.hold("api")
      yield* rb.set("src", { Spare: "api" })
      yield* asAgent(rb.engine.confirmValues(rb.target("src")))
      const approve = yield* approvalAsked(rb)
      return approve
    })
  const agents = { confirmAgentRuns: true }

  it("starts once the Submit has gone through", () =>
    test(
      runbook,
      (rb) =>
        Effect.gen(function* () {
          const approve = yield* asked(rb)
          const submit = yield* rb.submit("src")
          const approving = yield* approve
          waiting(submit, approving)
          expect(given()).toEqual([])
          yield* world.renders.release("api")
          yield* settle
          expect([yield* answer(approving), given()]).toEqual(["Started", [{ V_NAME: "web" }]])
        }),
      agents,
    ))

  it("doesn't start when the form is reset while its Submit waits", () =>
    test(
      runbook,
      (rb) =>
        Effect.gen(function* () {
          const approve = yield* asked(rb)
          yield* rb.submit("src")
          const approving = yield* approve
          waiting(approving)
          yield* rb.reset("src")
          yield* world.renders.release("api")
          yield* settle
          expect([yield* answer(approving), given()]).toEqual([unsubmitted("src"), []])
        }),
      agents,
    ))
})

describe("accepted files behind a Submit", () => {
  const runbook = page(
    form("cfg", [["main", "m1"]]),
    form("src", [
      ["Name", "web"],
      ["Spare", "s0"],
      ["Slow", "{{ .Spare | upper }}"],
      ["Req", "r", REQUIRED],
    ]),
    `<When id="cond" of="src" key="Name" is={["web"]}>\n\n<Write id="gen" inputsId={["cfg"]} />\n\n</When>`,
  )
  const changed = (rb: Rb) =>
    Effect.gen(function* () {
      yield* rb.submit("cfg")
      yield* rb.submit("src")
      yield* rb.run()
      yield* world.renders.hold("api")
      yield* rb.set("src", { Spare: "api" })
      yield* rb.set("cfg", { main: "m2" })
      // The next files are drawn a while after the last entry.
      for (let turn = 0; turn < 3; turn++) yield* settle
      const { written, accept } = yield* nextFilesShown(rb)
      return { written, accept }
    })

  it("are written once the Submit has gone through", () =>
    test(
      runbook,
      (rb) =>
        Effect.gen(function* () {
          const { accept, written } = yield* changed(rb)
          const submit = yield* rb.submit("src")
          const accepting = yield* accept
          waiting(submit, accepting)
          expect(yield* written).toBe("m1")
          yield* world.renders.release("api")
          yield* settle
          expect([yield* answer(accepting), yield* written]).toEqual(["Started", "m2"])
        }),
      { autoAccept: false },
    ))

  it("aren't written when the form is reset while its Submit waits", () =>
    test(
      runbook,
      (rb) =>
        Effect.gen(function* () {
          const { accept, written } = yield* changed(rb)
          yield* rb.submit("src")
          const accepting = yield* accept
          waiting(accepting)
          yield* rb.reset("src")
          yield* world.renders.release("api")
          yield* settle
          expect([yield* answer(accepting), yield* written]).toEqual([unsubmitted("src"), "m1"])
        }),
      { autoAccept: false },
    ))
})

describe("Stop on a step whose run waits behind a Submit", () => {
  it("ends the run at once with Stopped, and the Submit goes through", () =>
    test(page(slow("src"), read("src")), (rb) =>
      Effect.gen(function* () {
        yield* world.renders.hold("api")
        yield* rb.set("src", { Name: "api" })
        const submit = yield* rb.submit("src")
        const running = yield* rb.run()
        waiting(submit, running)
        yield* rb.stop("gen")
        expect(yield* answer(running)).toEqual({ _tag: "Stopped", action: "cancel" })
        waiting(submit)
        yield* world.renders.release("api")
        yield* settle
        expect([yield* answer(submit), given()]).toEqual(["Submitted", []])
      }),
    ))

  const readsInputs = step({ V_NAME: "{{ .inputs.Name }}" }, 'inputsId="src"')

  it("says Stopped, not that the form being submitted still renders", () =>
    test(page(SRC, readsInputs), (rb) =>
      Effect.gen(function* () {
        yield* world.renders.hold("api")
        yield* rb.set("src", { Name: "api" })
        yield* rb.submit("src")
        const running = yield* rb.run()
        waiting(running)
        yield* rb.stop("gen")
        expect(yield* answer(running)).toEqual({ _tag: "Stopped", action: "cancel" })
      }),
    ))

  it("says what still renders once the Submit has gone through", () =>
    test(
      page(
        SRC,
        form("other", [
          ["Text", "t0"],
          ["Upper", "{{ .Text | upper }}"],
        ]),
        step(
          { V_NAME: "{{ .inputs.Name }}", V_TEXT: "{{ .inputs.Text }}" },
          'inputsId={["src", "other"]}',
        ),
      ),
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("other")
          yield* world.renders.hold("bee")
          yield* rb.set("other", { Text: "bee" })
          yield* world.renders.hold("api")
          yield* rb.set("src", { Name: "api" })
          const submit = yield* rb.submit("src")
          const running = yield* rb.run()
          yield* world.renders.release("api")
          yield* settle
          expect(yield* answer(submit)).toEqual("Submitted")
          waiting(running)
          yield* rb.stop("gen")
          expect(yield* answer(running)).toMatchObject({
            _tag: "Blocked",
            by: expect.arrayContaining([unsubmitted("other").by[0]]),
          })
        }),
    ))
})

const signedInFrom = (field: string) =>
  `<CloudLogin id="cloud" account="{{ .outputs.src.${field} }}" />`
const withSignIn = (env: Values) => step(env, 'envFrom={["cloud"]}')

describe("the values a Submit submits", () => {
  it("are those of its press: a value set while it waited is in the form and read by the steps, and a sign-in has the press's", () =>
    test(
      page(
        form("src", [
          ["Name", "web"],
          ["Zone", "z0"],
          ["Slow", UPPER],
        ]),
        signedInFrom("Zone"),
        withSignIn({ V_ZONE: "{{ .outputs.src.Zone }}" }),
      ),
      (rb) =>
        Effect.gen(function* () {
          yield* world.renders.hold("api")
          yield* rb.agentSets("src", { Name: "api", Zone: "z1" })
          const submit = yield* rb.submit("src")
          yield* rb.set("src", { Zone: "z2" })
          waiting(submit)
          yield* world.renders.release("api")
          yield* settle
          expect(yield* answer(submit)).toBe("Submitted")
          expect([yield* answer(yield* rb.run()), given()]).toEqual([
            "Started",
            [{ V_ZONE: "z2", CLOUD_TOKEN: "tok-z1" }],
          ])
        }),
    ))

  it("reach a sign-in as pressed when the press's own render ends after a newer one", () =>
    test(
      page(
        form("src", [
          ["Name", "web"],
          ["Full", UPPER],
        ]),
        signedInFrom("Full"),
        withSignIn({ V_FULL: "{{ .outputs.src.Full }}" }),
      ),
      (rb) =>
        Effect.gen(function* () {
          yield* world.renders.hold("west")
          yield* rb.agentSets("src", { Name: "west" })
          const submit = yield* rb.submit("src")
          yield* rb.set("src", { Name: "east" })
          waiting(submit)
          yield* world.renders.release("west")
          yield* settle
          expect(yield* answer(submit)).toBe("Submitted")
          expect([yield* answer(yield* rb.run()), given()]).toEqual([
            "Started",
            [{ V_FULL: "EAST", CLOUD_TOKEN: "tok-WEST" }],
          ])
        }),
    ))

  const coded = page(
    form("src", [
      ["Name", "web"],
      ["Slow", UPPER],
      ["Code", "ok0", ["validations: [{ kind: regex, pattern: '^ok' }]"]],
    ]),
    signedInFrom("Code"),
    withSignIn({}),
  )
  const pressedWith = (rb: Rb, code: string, later: string) =>
    Effect.gen(function* () {
      yield* world.renders.hold("api")
      yield* rb.agentSets("src", { Name: "api", Code: code })
      const submit = yield* rb.submit("src")
      yield* rb.set("src", { Code: later })
      yield* world.renders.release("api")
      yield* settle
      return yield* answer(submit)
    })

  it("are judged for errors as pressed: a bad value entered later doesn't refuse them", () =>
    test(coded, (rb) =>
      Effect.gen(function* () {
        expect(yield* pressedWith(rb, "ok1", "bad")).toBe("Submitted")
        yield* rb.set("src", { Code: "ok9" })
        expect([yield* answer(yield* rb.run()), given()]).toEqual([
          "Started",
          [{ CLOUD_TOKEN: "tok-ok1" }],
        ])
      }),
    ))

  it("are judged for errors as pressed: a good value entered later doesn't save them", () =>
    test(coded, (rb) =>
      Effect.gen(function* () {
        expect(yield* pressedWith(rb, "bad", "ok2")).toMatchObject({ _tag: "NeedsInput" })
      }),
    ))
})

interface During {
  readonly name: string
  readonly fields?: ReadonlyArray<readonly [string, string?, string[]?]>
  readonly meanwhile: (rb: Rb) => Effect.Effect<unknown, unknown, never>
  /** The wait runs out before the render ends. */
  readonly outlasts?: true
  readonly submit: unknown
}

const FROM_UP = "{{ .outputs.up.v }}"

const DURING: ReadonlyArray<During> = [
  {
    name: "another block's output, which the rendering field reads, changes: refused",
    fields: [["Slow", `${UPPER}${FROM_UP}`]],
    meanwhile: (rb) => rb.give("g1") as never,
    submit: VALUE_CHANGED,
  },
  {
    name: "another form's value, which the rendering field reads, changes: refused",
    fields: [["Slow", `${UPPER}{{ .outputs.note.Name }}`]],
    meanwhile: (rb) => rb.set("note", { Name: "n1" }) as never,
    submit: VALUE_CHANGED,
  },
  {
    name: "the render ends by itself: submitted",
    meanwhile: () => Effect.void,
    submit: "Submitted",
  },
  {
    name: "what a field that wasn't rendering reads changes: submitted",
    fields: [
      ["Slow", UPPER],
      ["Other", FROM_UP],
    ],
    meanwhile: (rb) => rb.give("g1") as never,
    submit: "Submitted",
  },
  {
    name: "the wait runs out with nothing changed: submitted",
    meanwhile: () => Effect.void,
    outlasts: true,
    submit: "Submitted",
  },
  {
    name: "the wait runs out while a field that wasn't rendering at the press renders again: submitted",
    fields: [
      ["Slow", UPPER],
      ["Other", "{{ .outputs.up.v | upper }}"],
    ],
    meanwhile: (rb) => Effect.andThen(world.renders.hold("g1"), rb.give("g1")) as never,
    outlasts: true,
    submit: "Submitted",
  },
  {
    name: "the wait runs out after what the rendering field reads changed: refused",
    fields: [["Slow", `${UPPER}${FROM_UP}`]],
    meanwhile: (rb) => rb.give("g1") as never,
    outlasts: true,
    submit: VALUE_CHANGED,
  },
]

describe("a Submit that waits for a render", () => {
  for (const during of DURING)
    it(during.name, () =>
      test(
        page(
          '<Give id="up" />',
          form("note", [["Name", "n0"]]),
          form("src", [["Name", "web"], ...(during.fields ?? [["Slow", UPPER]])]),
        ),
        (rb) =>
          Effect.gen(function* () {
            yield* rb.give("g0")
            yield* rb.submit("note")
            yield* world.renders.hold("api")
            yield* rb.set("src", { Name: "api" })
            const submit = yield* rb.submit("src")
            waiting(submit)
            yield* during.meanwhile(rb)
            if (during.outlasts === true) yield* pastTheWait
            else {
              yield* world.renders.release("api")
              yield* settle
            }
            expect(submit.pollUnsafe()).toBeDefined()
            expect(yield* answer(submit)).toEqual(during.submit)
          }),
      ),
    )

  const SECRET = ["sensitive: true"]
  for (const outlasts of [false, true])
    it(`isn't refused by a secret entered in another form while its render holds one${outlasts ? ", past the wait" : ""}`, () =>
      test(
        page(
          form("vault", [["Pw", undefined, SECRET]]),
          form("src", [
            ["Name", "web", SECRET],
            ["Slow", UPPER, SECRET],
          ]),
        ),
        (rb) =>
          Effect.gen(function* () {
            yield* world.renders.hold("api-SECRET")
            yield* rb.set("src", { Name: "api-SECRET" })
            const submit = yield* rb.submit("src")
            waiting(submit)
            yield* rb.set("vault", { Pw: "pw-0123456789-SECRET" })
            if (outlasts) yield* pastTheWait
            else {
              yield* world.renders.release("api-SECRET")
              yield* settle
            }
            expect(yield* answer(submit)).toBe("Submitted")
          }),
      ))

  it("is refused when the runbook is reloaded meanwhile", () => {
    const runbook = (words: string) => page(slow("src"), read("src"), words)
    return test(runbook("Words."), (rb) =>
      Effect.gen(function* () {
        yield* world.renders.hold("api")
        yield* rb.set("src", { Name: "api" })
        const submit = yield* rb.submit("src")
        const running = yield* rb.run()
        yield* rb.reload(runbook("Other words."))
        yield* world.renders.release("api")
        yield* settle
        expect([yield* answer(submit), yield* answer(running), given()]).toEqual([
          VALUE_CHANGED,
          refusedOf("src"),
          [],
        ])
      }),
    )
  })
})

describe("two Submits of one form, the second ending first", () => {
  const src = form("src", [
    ["Name", "web"],
    ["Zone", "z0"],
    ["Slow", UPPER],
  ])
  const twice = (rb: Rb) =>
    Effect.gen(function* () {
      yield* world.renders.hold("api")
      yield* rb.agentSets("src", { Name: "api" })
      const first = yield* rb.submit("src")
      const running = yield* rb.run()
      yield* rb.set("src", { Name: "web" })
      const second = yield* rb.submit("src")
      expect(yield* answer(second)).toBe("Submitted")
      waiting(first, running)
      yield* world.renders.release("api")
      yield* settle
      expect(yield* answer(first)).toBe("Submitted")
      return running
    })

  it("lets the first answer Submitted and put nothing back, and starts what follows the first", () =>
    test(page(src, signedInFrom("Name"), step({ V_ZONE: "{{ .outputs.src.Zone }}" })), (rb) =>
      Effect.gen(function* () {
        const running = yield* twice(rb)
        expect([yield* answer(running), given()]).toEqual(["Started", [{ V_ZONE: "z0" }]])
        world.ran.length = 0
        yield* rb.set("src", { Zone: "z1" })
        expect(yield* answer(yield* rb.run())).toBe("Started")
        const login = yield* rb.engine.getBlock(rb.target("cloud"))
        expect(asCredential(login).credential).toMatchObject({
          _tag: "Ready",
          identity: { targets: { account: { id: "web" } } },
        })
      }),
    ))

  it("keeps an agent's open request to reset the form through the second", () =>
    test(
      src,
      (rb) =>
        Effect.gen(function* () {
          yield* world.renders.hold("api")
          yield* rb.agentSets("src", { Name: "api" })
          const first = yield* rb.submit("src")
          const asked = yield* asAgent(rb.engine.resetBlock(rb.target("src")))
          expect(asked).toMatchObject({ _tag: "AwaitingApproval" })
          yield* rb.set("src", { Name: "web" })
          expect(yield* answer(yield* rb.submit("src"))).toBe("Submitted")
          waiting(first)
          const { events } = yield* rb.engine.readEvents({ session: rb.session, timeoutMillis: 0 })
          expect(events.filter(({ event }) => event._tag === "ApprovalResolved")).toEqual([])
        }),
      { confirmAgentRuns: true },
    ))

  it("doesn't give a run behind the first the value of the second", () =>
    test(page(src, read("src")), (rb) =>
      Effect.gen(function* () {
        const running = yield* twice(rb)
        expect([yield* answer(running), given()]).toEqual([VALUE_CHANGED, []])
      }),
    ))
})

describe("a Submit behind a Submit of a form it reads", () => {
  const runbook = page(
    slow("base"),
    form("mid", [["Full", "{{ .outputs.base.Name }}-x"]]),
    read("base"),
  )
  const both = (rb: Rb) =>
    Effect.gen(function* () {
      yield* world.renders.hold("api")
      yield* rb.set("base", { Name: "api" })
      const base = yield* rb.submit("base")
      const mid = yield* rb.submit("mid")
      waiting(base, mid)
      return { base, mid }
    })

  it("goes through once that one has", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        const { base, mid } = yield* both(rb)
        yield* world.renders.release("api")
        yield* settle
        expect([yield* answer(base), yield* answer(mid)]).toEqual(["Submitted", "Submitted"])
      }),
    ))

  it("is refused when that one's form is reset while it waits", () =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        const { mid } = yield* both(rb)
        yield* rb.reset("base")
        yield* world.renders.release("api")
        yield* settle
        expect(yield* answer(mid)).toEqual(unsubmitted("base"))
      }),
    ))
})

describe("a form whose Submit went through and that holds a value which isn't valid now", () => {
  const src = form("src", [
    ["Name", "web"],
    ["Slow", UPPER],
    ["Code", "ok0", ["validations: [{ kind: regex, pattern: '^ok' }]"]],
  ])
  const gen = step({ V_NAME: "{{ .inputs.Name }}" }, 'inputsId="src"')

  it("leaves the step Blocked by WaitingFor its values, as the run behind the Submit answers", () =>
    test(page(src, gen), (rb) =>
      Effect.gen(function* () {
        yield* world.renders.hold("api")
        yield* rb.agentSets("src", { Name: "api" })
        const submit = yield* rb.submit("src")
        const running = yield* rb.run()
        yield* rb.set("src", { Code: "bad" })
        yield* world.renders.release("api")
        yield* settle
        expect(yield* answer(submit)).toBe("Submitted")
        const blocked = unsubmitted("src")
        expect([yield* answer(running), given()]).toEqual([blocked, []])
        expect(yield* rb.engine.getBlock(rb.target("gen"))).toMatchObject({ status: blocked })
      }),
    ))
})

const EXPIRY = "{{ .outputs.cloud.expires }}"
const SLOW_NAME = "{{ .outputs.slow.Slow }}"
const until = (V_EXPIRY: string) => ({ V_EXPIRY, V_SLOW: SLOW_NAME })

const READERS = [
  { by: "the step", gen: [withSignIn(until(EXPIRY))], shown: (at: string) => at },
  {
    by: "a form",
    gen: [
      form("f", [["Until", EXPIRY]]),
      step(until("{{ .inputs.Until }}"), 'inputsId="f" envFrom={["cloud"]}'),
    ],
    shown: (at: string) => at,
  },
  {
    by: "a template",
    gen: [
      form("f", [["Until", "{{ .outputs.cloud.expires | upper }}"]]),
      step(until("{{ .inputs.Until }}"), 'inputsId="f" envFrom={["cloud"]}'),
    ],
    shown: (at: string) => at.toUpperCase(),
  },
]

const RENEWS_AT = 2_000

describe("a login that renews while a run waits", () => {
  const renewal = (
    gen: ReadonlyArray<string>,
    also: () => void,
    check: (answered: unknown) => void,
  ) => {
    world = newWorld()
    world.expiresIn = RENEWS_AT
    return run(
      page(slow("slow"), '<CloudLogin id="cloud" />', ...gen),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.submit("slow")
        if (rb.has("f")) yield* rb.submit("f")
        yield* world.renders.hold("api")
        yield* rb.set("slow", { Name: "api" })
        const running = yield* rb.run()
        waiting(running)
        const reads = world.envReads
        world.expiresIn = 100 * RENEWS_AT
        also()
        yield* TestClock.setTime(RENEWS_AT)
        yield* settle
        expect(world.envReads).toBeGreaterThan(reads)
        waiting(running)
        yield* world.renders.release("api")
        yield* settle
        check(yield* answer(running))
      }),
    )
  }
  const renewedAt = `until-${100 * RENEWS_AT}`

  for (const reader of READERS)
    it(`starts it with the new expiry, read by ${reader.by}`, () =>
      renewal(
        reader.gen,
        () => {},
        (answered) =>
          expect([answered, given()]).toEqual([
            "Started",
            [{ V_EXPIRY: reader.shown(renewedAt), V_SLOW: "API", CLOUD_TOKEN: "tok-none" }],
          ]),
      ))

  it("refuses it when another output it reads changes with the renewal", () =>
    renewal(
      [withSignIn({ V_STAMP: "{{ .outputs.cloud.stamp }}", V_SLOW: SLOW_NAME })],
      () => {
        world.stamp = "s1"
      },
      (answered) => expect([answered, given()]).toEqual([VALUE_CHANGED, []]),
    ))
})

/** `src` with a field that renders from another block's output, so a Submit of it stays open. */
const SRC_FROM_UP = form("src", [
  ["Name", "web"],
  ["Slow", "{{ .outputs.up.v | upper }}"],
])
const MID = form("mid", [["Full", "{{ .outputs.src.Name }}"]])

type Sender = "agent" | "person"

interface Ending {
  readonly name: string
  readonly sent?: { readonly nextRunVersion: NextRunVersion }
  readonly end?: (rb: Rb, submit: Fiber.Fiber<unknown, unknown>) => Effect.Effect<unknown>
  /** What the Submit answers. A request given up answers nothing. */
  readonly answers?: unknown
}

const REFUSED: Ending = {
  name: "is refused",
  sent: { nextRunVersion: NextRunVersion.make("0".repeat(32)) },
  answers: { _tag: "NextRunChanged" },
}
const GIVEN_UP: Ending = { name: "is given up", end: (_rb, submit) => Fiber.interrupt(submit) }
const RESET: Ending = {
  name: "is withdrawn by a reset",
  end: (rb) => rb.reset("src") as never,
  answers: { _tag: "Blocked" },
}
const THROUGH: Ending = { name: "goes through", answers: "Submitted" }
const ENDINGS = [REFUSED, GIVEN_UP, RESET, THROUGH]

const notSubmitted = (ending: Ending) =>
  ending === REFUSED ? refusedOf("src") : unsubmitted("src")

const openSubmit = (rb: Rb, origin: Sender, ending: Ending) =>
  Effect.tap(
    rb.forked(
      Effect.provideService(rb.engine.runBlock({ ...rb.target("src"), ...ending.sent }), Caller, {
        origin,
      }),
    ),
    (submit) => Effect.sync(() => waiting(submit)),
  )

const endSubmit = (rb: Rb, submit: Effect.Success<ReturnType<typeof openSubmit>>, ending: Ending) =>
  Effect.gen(function* () {
    if (ending.end !== undefined) yield* ending.end(rb, submit)
    yield* world.renders.release("api")
    yield* settle
    if (ending.answers !== undefined)
      expect([yield* answer(submit)]).toMatchObject([ending.answers])
  })

const SENDERS: ReadonlyArray<{ readonly name: string; readonly origin: Sender }> = [
  { name: "an agent's Submit", origin: "agent" },
  { name: "the person's Submit", origin: "person" },
]

type Asking<A> = Effect.Effect<A, unknown, Engine | Caller | RunbookReloads | FileSystem>

interface Pressed {
  readonly name: string
  readonly blocks: ReadonlyArray<string>
  readonly settings?: Partial<typeof world.settings>
  readonly ready: (rb: Rb) => Asking<{
    readonly press: Asking<Fiber.Fiber<RunResult | undefined, unknown>>
    readonly written?: Asking<string>
  }>
  readonly rendering?: true
  readonly through: [unknown, ReadonlyArray<Values>, string]
  readonly untouched: string
}

const PRESSED: ReadonlyArray<Pressed> = [
  {
    name: "a Run",
    blocks: [step({ V_SLOW: "{{ .inputs.Slow }}" }, 'inputsId="src"')],
    ready: (rb) => Effect.succeed({ press: rb.run() }),
    rendering: true,
    through: ["Started", [{ V_SLOW: "API" }], ""],
    untouched: "",
  },
  {
    name: "a Submit of a form that reads it",
    blocks: [MID],
    ready: (rb) => Effect.succeed({ press: rb.submit("mid") }),
    through: ["Submitted", [], ""],
    untouched: "",
  },
  {
    name: "an approval",
    blocks: [read("src")],
    settings: { confirmAgentRuns: true },
    ready: (rb) => Effect.map(approvalAsked(rb), (press) => ({ press })),
    through: ["Started", [{ V_NAME: "web" }], ""],
    untouched: "",
  },
  {
    name: "accepted files",
    blocks: [
      form("cfg", [["main", "m1"]]),
      `<When id="cond" of="src" key="Name" is={["web"]}>\n\n<Write id="gen" inputsId={["cfg"]} />\n\n</When>`,
    ],
    ready: (rb) =>
      Effect.gen(function* () {
        yield* rb.submit("cfg")
        yield* rb.run()
        yield* rb.set("cfg", { main: "m2" })
        // The next files are drawn a while after the last entry.
        for (let turn = 0; turn < 3; turn++) yield* settle
        const { accept, written } = yield* nextFilesShown(rb)
        return { press: accept, written }
      }),
    through: ["Started", [], "m2"],
    untouched: "m1",
  },
]

const rendersAgain = <A, E>(
  blocks: ReadonlyArray<string>,
  body: (rb: Rb) => Effect.Effect<A, E, Engine | Caller | RunbookReloads | FileSystem>,
  settings: Partial<typeof world.settings> = {},
) =>
  test(
    page('<Give id="up" />', SRC_FROM_UP, ...blocks),
    (rb) =>
      Effect.gen(function* () {
        yield* rb.give("g0")
        yield* rb.submit("src")
        yield* world.renders.hold("api")
        yield* rb.give("api")
        yield* asAgent(rb.engine.confirmValues(rb.target("src")))
        return yield* body(rb)
      }),
    settings,
  )

describe("what a person presses while a Submit is open", () => {
  for (const sender of SENDERS)
    for (const ending of ENDINGS)
      for (const pressed of PRESSED)
        it(`${sender.name} ${ending.name}: ${pressed.name}`, () =>
          rendersAgain(
            pressed.blocks,
            (rb) =>
              Effect.gen(function* () {
                const { press, written = Effect.succeed("") } = yield* pressed.ready(rb)
                const submit = yield* openSubmit(rb, sender.origin, ending)
                const asking = yield* press
                const theirs = sender.origin === "person"
                expect(asking.pollUnsafe() === undefined).toBe(theirs || pressed.rendering === true)
                yield* endSubmit(rb, submit, ending)
                const expected =
                  theirs && ending !== THROUGH
                    ? [notSubmitted(ending), [], pressed.untouched]
                    : pressed.through
                expect([yield* answer(asking), given(), yield* written]).toEqual(expected)
              }),
            pressed.settings,
          ))
})

describe("a person's Run beside a second Submit of theirs", () => {
  const gen = step({ V_NAME: "{{ .outputs.src.Name }}", V_SLOW: "{{ .outputs.src.Slow }}" })
  for (const ending of [REFUSED, GIVEN_UP])
    it(`is refused when the second ${ending.name}`, () =>
      test(page('<Give id="up" />', SRC_FROM_UP, gen), (rb) =>
        Effect.gen(function* () {
          yield* rb.give("g0")
          yield* rb.set("src", { Name: "one" })
          yield* rb.submit("src")
          yield* world.renders.hold("api")
          yield* rb.give("api")
          const second = yield* openSubmit(rb, "person", ending)
          const running = yield* rb.run()
          waiting(running)
          yield* endSubmit(rb, second, ending)
          expect([yield* answer(running), given()]).toEqual([notSubmitted(ending), []])
        }),
      ))
})

describe("what an agent asks for while a Submit is open", () => {
  const ASKED = [
    { name: "a Run", blocks: [read("src")], through: ["Started", [{ V_NAME: "web" }]] },
    { name: "a Submit of a form that reads it", blocks: [MID], through: ["Submitted", []] },
  ]
  for (const sender of ["agent", "person"] as const)
    for (const ending of ENDINGS)
      for (const asked of ASKED)
        it(`${sender === "agent" ? "an agent's" : "the person's"} Submit ${ending.name}: ${asked.name}`, () =>
          rendersAgain(asked.blocks, (rb) =>
            Effect.gen(function* () {
              if (rb.has("mid")) yield* asAgent(rb.engine.confirmValues(rb.target("mid")))
              const submit = yield* openSubmit(rb, sender, ending)
              const asking = yield* asAgent(rb.has("mid") ? rb.submit("mid") : rb.run())
              waiting(asking)
              yield* endSubmit(rb, submit, ending)
              expect([yield* answer(asking), given()]).toEqual(
                ending === THROUGH ? asked.through : [notSubmitted(ending), []],
              )
            }),
          ))
})

describe("a folder named in a task's own form", () => {
  const FROM = form("src", [
    ["Name", "web"],
    ["Token", TOKEN, ["sensitive: true"]],
  ])
  const saving = (tag: "Save" | "SaveAsking", folder: string) =>
    page('<Mark id="up" />', FROM, `<${tag} id="gen" inputsId="src" folder="${folder}" />`)
  const fetching = (ref: string) =>
    page('<Mark id="up" />', FROM, `<FetchRef id="gen" inputsId="src" ref="${ref}" />`)
  const ran = (rb: Rb, answers: unknown) =>
    Effect.gen(function* () {
      const { engine, session, target } = rb
      const all = Effect.all([
        engine.getSession({ session }),
        engine.getBlock(target("gen")),
        engine.getOutputs({ session }),
        engine.readEvents({ session, timeoutMillis: 0, limit: LIMITS.maxEventPage }),
      ])
      const { status, outputs } = asTask(yield* engine.getBlock(target("gen")))
      return {
        status,
        outputs,
        readable: JSON.stringify([answers, yield* all, yield* asAgent(all)]),
      }
    })
  const refusedFor = (text: string, reference: string) => ({
    _tag: "Failed",
    error: {
      message: `The name \`${text}\` reads \`${reference}\`, which is sensitive. A file's or folder's name is shown wherever its files are listed, so it can't hold a secret. Name it from a value that isn't sensitive.`,
    },
  })
  const saved = (folder: string) => ({
    status: { _tag: "Done", outcome: "success" },
    outputs: { folder: { _tag: "Shown", value: folder } },
  })
  type Entered = Readonly<Record<string, string | boolean>>
  const typing = (
    by: "person" | "agent",
    tag: "Save" | "SaveAsking",
    ...entered: ReadonlyArray<Entered>
  ) =>
    test(saving(tag, "app"), (rb) =>
      Effect.gen(function* () {
        const as = by === "agent" ? asAgent : <A, E, R>(command: Effect.Effect<A, E, R>) => command
        yield* rb.submit("src")
        for (const values of entered)
          yield* as(rb.engine.setValues({ ...rb.target("gen"), values }))
        if (by === "agent")
          for (const block of ["src", "gen"])
            yield* asAgent(rb.engine.confirmValues(rb.target(block)))
        const answered = yield* answer(yield* as(rb.run()))
        return { answered, ...(yield* ran(rb, answered)) }
      }),
    )
  const TYPED = "{{ .inputs.Name }}/{{ .inputs.Token }}"

  for (const by of ["person", "agent"] as const) {
    it(`is refused, and shown nowhere, when the ${by} types a sensitive value in it`, async () => {
      const { status, outputs, readable } = await typing(by, "Save", { Folder: TYPED })
      expect(readable).not.toContain(TOKEN)
      expect(status).toMatchObject(refusedFor(TYPED, ".inputs.Token"))
      expect(outputs).toEqual({})
    })

    it(`asks the ${by} nothing when it is refused`, async () => {
      const { answered, status, readable } = await typing(by, "SaveAsking", { Folder: TYPED })
      expect(answered).toBe("Started")
      expect(status).toMatchObject(refusedFor(TYPED, ".inputs.Token"))
      expect(readable).not.toContain(TOKEN)
    })
  }

  it("asks its question when it is not refused", async () => {
    expect((await typing("person", "SaveAsking", { Folder: "lib" })).answered).toBe("Asked")
  })

  it("is written once a literal is typed in place of the sensitive value", async () => {
    expect(
      await typing("person", "Save", { Folder: TYPED }, { Folder: "{{ .inputs.Name }}/lib" }),
    ).toMatchObject(saved("web/lib"))
  })

  it("is written from its default when what was typed is no longer asked for", async () => {
    expect(await typing("person", "Save", { Folder: TYPED }, { Custom: false })).toMatchObject(
      saved("app"),
    )
  })

  const DEFAULT = "{{ .outputs.up.v }}"
  const fromMarked = (runbook: string, values: Entered) =>
    test(runbook, (rb) =>
      Effect.gen(function* () {
        yield* rb.submit("src")
        yield* rb.give("")
        yield* rb.engine.setValues({ ...rb.target("gen"), values })
        return yield* ran(rb, yield* answer(yield* rb.run()))
      }),
    )
  for (const [name, values] of [
    ["is untouched", {}],
    ["is no longer asked for, whatever was typed", { Folder: "lib", Custom: false }],
  ] as const)
    it(`is refused when its default reads an output its script marks sensitive, and it ${name}`, async () => {
      const { status, readable } = await fromMarked(saving("Save", DEFAULT), values)
      expect(status).toMatchObject(refusedFor(DEFAULT, ".outputs.up.v"))
      expect(readable).not.toContain(TOKEN)
    })

  it("is a configuration error when its default reads a sensitive value", async () => {
    const { blocks } = await test(saving("Save", TYPED), ({ engine, session }) =>
      engine.getDocument({ session }),
    )
    expect(
      blocks.flatMap((block) =>
        block._tag === "Misconfigured"
          ? block.errors.map(({ code, location }) => [block.tag, code, location.prop])
          : [],
      ),
    ).toEqual([["Save", "badProp", "folder"]])
  })

  const REF_REFUSED = (text: string, reference: string) =>
    `The Ref \`${text}\` reads \`${reference}\`, which is sensitive. A branch's name is shown with its repository, so it can't hold a secret. Name it from a value that isn't sensitive.`
  const ADOPT_REFUSED = (text: string, reference: string) =>
    `The Adopt Checkout \`${text}\` reads \`${reference}\`, which is sensitive. A file's or folder's name is shown wherever its files are listed, so it can't hold a secret. Name it from a value that isn't sensitive.`
  for (const [field, sentence] of [
    ["ref", REF_REFUSED],
    ["adopt", ADOPT_REFUSED],
  ] as const)
    for (const [value, reference] of [
      ["a sensitive input", ".inputs.Token"],
      ["an output its script marks sensitive", ".outputs.up.v"],
    ] as const)
      it(`is refused by its field's label when ${field} reads ${value}`, async () => {
        const text = `{{ ${reference} }}`
        const { status, readable } = await fromMarked(fetching("main"), { [field]: text })
        expect(status).toMatchObject({
          _tag: "Failed",
          error: { message: sentence(text, reference) },
        })
        expect(readable).not.toContain(TOKEN)
      })

  it("is a configuration error by its field's label when a prop fills it from a sensitive value", async () => {
    const text = "{{ .inputs.Token }}"
    const { blocks } = await test(fetching(text), ({ engine, session }) =>
      engine.getDocument({ session }),
    )
    expect(
      blocks.flatMap((block) =>
        block._tag === "Misconfigured"
          ? block.errors.map(({ message, location }) => [location.prop, message])
          : [],
      ),
    ).toEqual([["ref", REF_REFUSED(text, ".inputs.Token")]])
  })
})
