import { describe, expect, it } from "bun:test"
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential, asTask } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import {
  type ApprovalId,
  Caller,
  type EngineEvent,
  type NextFilesVersion,
  OutputPath,
  type SettingsChange,
} from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const SEEDS = 60
const RUNBOOK = "/rb/runbook.mdx"
const WARNING = 5 * 60_000
/** A run waits 4 s for a value to render, and a render waits 250 ms after the last. */
const ANSWERS_WITHIN = 10_000
const blockId = Schema.decodeSync(BlockId)
const outputPath = Schema.decodeSync(OutputPath)

const randomFrom = (seed: number) => {
  let state = Math.imul(seed, 0x9e3779b1)
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

interface Render {
  readonly folder: string
  /** Rendered by a run for itself: nobody was shown it. */
  readonly byRun: boolean
  readonly gives: Map<string, string>
  done: boolean
  removed: number
}

interface Shown {
  readonly version: NextFilesVersion
  readonly folder: string | undefined
  readonly files: ReadonlyArray<typeof OutputPath.Type>
  readonly edited: ReadonlySet<string>
}

interface Wrote {
  readonly render: Render | undefined
  readonly files: ReadonlyArray<string>
}

interface Pressed {
  readonly name: string
  readonly allows: ((wrote: Wrote) => boolean) | undefined
  /** It names no version, so any render that was kept may be what it wrote. */
  readonly anyRender: boolean
  answer: Exit.Exit<unknown, unknown> | undefined
}

const newWorld = (seed: number) => ({
  random: randomFrom(seed),
  holding: 0,
  gates: new Set<Deferred.Deferred<void>>(),
  running: Effect.succeed(false),
  renders: [] as Render[],
  wrote: [] as Wrote[],
  wrong: [] as string[],
  user: "u0",
  expired: false,
})

let world = newWorld(0)

const held = Effect.gen(function* () {
  if (world.random() >= world.holding) return
  const gate = yield* Deferred.make<void>()
  const { gates } = world
  gates.add(gate)
  yield* Effect.ensuring(
    Deferred.await(gate),
    Effect.sync(() => gates.delete(gate)),
  )
})

const openGates = Effect.suspend(() =>
  Effect.forEach([...world.gates], (gate) => Deferred.succeed(gate, undefined), { discard: true }),
)

const renderer = Layer.succeed(BoilerplateRenderer, {
  renderFile: () => Effect.die("a value renders within its bounds"),
  renderFileStrict: () => Effect.die("a value renders within its bounds"),
  renderTemplate: () => Effect.die("a value renders no folder"),
  renderPreview: (template) =>
    Effect.gen(function* () {
      const value = /"([^"]*)" \| upper/.exec(template)?.[1]
      if (value !== undefined) yield* held
      const text = value?.toUpperCase() ?? template
      return { text, length: text.length }
    }),
})

const textOf = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value))

const writer = defineTask({
  name: "Writer",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["files", "process"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const { renders } = world
      const byRun = yield* world.running
      const render: Render = { folder: into, byRun, gives: new Map(), done: false, removed: 0 }
      renders.push(render)
      for (const [name, value] of reads.values)
        render.gives.set(`${name}.txt`, textOf(Redacted.value(value)))
      for (const [block, outputs] of reads.outputs)
        for (const [key, value] of outputs)
          render.gives.set(`${block}.${key}.txt`, String(Redacted.value(value)))
      for (const [at, text] of render.gives)
        yield* Effect.orDie(fs.writeFile(`${into}/${at}`, text))
      yield* held
      render.done = true
    }),
  run: (_p, { rendered, paths }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (rendered === undefined) return yield* Effect.die("A Writer's run is given its render.")
        const fs = yield* FileSystem
        const { wrote, wrong } = world
        const render = world.renders.find(({ folder }) => folder === rendered.folder)
        wrote.push({ render, files: [...rendered.files, ...rendered.removed] })
        for (const at of rendered.files) {
          yield* held
          const text = yield* Effect.option(fs.readFile(`${rendered.folder}/${at}`))
          if (Option.getOrUndefined(text) !== render?.gives.get(at))
            wrong.push(`${at} isn't written as it was shown`)
          else yield* Effect.orDie(fs.copyFile(`${rendered.folder}/${at}`, `${paths.output}/${at}`))
        }
        return Stream.empty
      }),
    ),
  instruction: () => [],
})

const form = (id: string, fields: Readonly<Record<string, string>>) =>
  [
    `<Form id="${id}">`,
    "```yaml",
    ...Object.entries(fields).flatMap(([name, value]) => [
      `- name: ${name}`,
      "  type: string",
      `  default: ${value}`,
    ]),
    "```",
    "</Form>",
  ].join("\n")

const runbook = (text: string) =>
  [
    '<GitLogin id="git" form />',
    form("cfg", { main: "m0", extra: "e0" }),
    form("src", { Label: "l0" }),
    `<Writer id="gen" inputsId={["cfg"]} env={{ A: "{{ .outputs.git.user }}", B: "{{ .outputs.src.Label }}" }} />`,
    text,
  ].join("\n\n")

const HOST = { id: "github.com", name: "GitHub" }

const providers = {
  git: () => ({
    info: {
      methods: [{ name: "token", label: "Token", fields: [] }],
      levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" as const }],
      sources: [],
      requirements: [],
      names: ["GITHUB_TOKEN", "user"],
    },
    targets: () => Effect.succeed([HOST]),
    signIn: () =>
      Stream.make({
        _tag: "SignedIn" as const,
        identity: {
          principal: "me",
          kind: "user" as const,
          method: "token",
          targets: { host: HOST },
        },
      }),
    env: Effect.gen(function* () {
      yield* held
      const now = yield* Clock.currentTimeMillis
      return {
        values: [
          {
            name: "user",
            value: Redacted.make(world.user),
            sensitive: false,
            to: ["output" as const],
            file: false,
          },
        ],
        expiresAt: Option.some(
          DateTime.makeUnsafe(world.expired ? 0 : now + WARNING + 3_000 + world.random() * 5_000),
        ),
      }
    }),
  }),
}

const heldFiles = (fs: FileSystemShape): FileSystemShape => ({
  ...fs,
  stat: (at) => (at.includes("/generated") ? Effect.andThen(held, fs.stat(at)) : fs.stat(at)),
  rm: (at, options) =>
    Effect.andThen(
      Effect.sync(() => {
        for (const render of world.renders) if (render.folder === at) render.removed++
      }),
      fs.rm(at, options),
    ),
})

const heldSettings = Layer.effect(
  SettingsStore,
  Effect.map(SettingsStore, (store) =>
    SettingsStore.of({ ...store, get: Effect.andThen(held, store.get) }),
  ),
).pipe(Layer.provide(testSettingsStore({ autoAccept: false, agentAccess: true })))

const turns = (count: number) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < count; turn++) yield* Effect.yieldNow
  })

const settle = Effect.gen(function* () {
  for (let step = 0; step < 24; step++) {
    yield* turns(12)
    yield* TestClock.adjust(25)
  }
  yield* turns(12)
})

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const sequence = Effect.gen(function* () {
  const engine = yield* Engine
  const fs = yield* FileSystem
  const settings = yield* SettingsStore
  const opened = yield* engine.openSession({ path: RUNBOOK })
  if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join("\n"))
  const { session, trust } = opened.session
  const target = (block: string) => ({ session, block: blockId(block) })
  const gen = target("gen")
  const { random, wrong, renders } = world
  const oneOf = <A>(from: ReadonlyArray<A>) => from[Math.floor(random() * from.length)]
  const signIn = engine.actOnCredential({
    ...target("git"),
    action: { _tag: "SignIn", method: "token", fields: {}, targets: { host: HOST.id } },
  })
  world.running = Effect.match(engine.getBlock(gen), {
    onSuccess: (view) => asTask(view).status?._tag === "Running",
    onFailure: () => false,
  })

  const shown: Shown[] = []
  const pressed: Pressed[] = []
  const approvals = new Map<ApprovalId, NextFilesVersion | undefined>()
  const approved = new Set<ApprovalId>()
  let autoAccepts = false
  let autoAccepted = false
  let made = 0
  let read: number | undefined

  const observe = Effect.gen(function* () {
    const { holding } = world
    world.holding = 0
    const next = yield* Effect.option(engine.getNextFiles(gen))
    const events: EngineEvent[] = []
    for (;;) {
      const page = yield* engine.readEvents({
        session,
        timeoutMillis: 0,
        ...(read === undefined ? {} : { after: read }),
      })
      const newest = page.events.at(-1)
      if (newest === undefined) break
      read = newest.sequence
      events.push(...page.events.map(({ event }) => event))
    }
    world.holding = holding
    for (const event of events) {
      if (event._tag === "ApprovalRequested" && event.approval.action === "run")
        approvals.set(event.approval.approval, event.approval.nextFilesVersion)
      if (event._tag === "ApprovalResolved" && event.approved) approved.add(event.approval)
    }
    if (Option.isNone(next) || shown.some(({ version }) => version === next.value.version)) return
    shown.push({
      version: next.value.version,
      folder: renders.filter(({ done, byRun, removed }) => done && !byRun && removed === 0).at(-1)
        ?.folder,
      files: next.value.files.map(({ path }) => path),
      edited: new Set(
        next.value.files.flatMap(({ path, edited }) => (edited === undefined ? [] : [path])),
      ),
    })
  })

  const press = <A, E, R>(
    name: string,
    command: Effect.Effect<A, E, R>,
    allows?: Pressed["allows"],
    anyRender = false,
  ) =>
    Effect.suspend(() => {
      const one: Pressed = { name, allows, anyRender, answer: undefined }
      pressed.push(one)
      return Effect.forkChild(
        Effect.onExit(command, (exit) => Effect.sync(() => void (one.answer = exit))),
      )
    })

  const from = (version: NextFilesVersion | undefined, wrote: Wrote) => {
    const seen = shown.find((one) => one.version === version)
    return seen !== undefined && seen.folder === wrote.render?.folder ? seen : undefined
  }
  const allOf = (version: NextFilesVersion | undefined) => (wrote: Wrote) => {
    const seen = from(version, wrote)
    return (
      seen !== undefined &&
      wrote.files.every((at) => seen.files.some((path) => path === at)) &&
      seen.files.every((at) => wrote.files.includes(at) || seen.edited.has(at))
    )
  }
  const change = (name: string, to: SettingsChange) => press(name, settings.change(to))
  const enter = (block: string, name: string) => {
    made++
    const value = random() < 0.3 ? `{{ "v${made}" | upper }}` : `p${made}`
    return engine.setValues({ ...target(block), values: { [name]: value } })
  }
  const review = Effect.forEach(["cfg", "src"], (block) =>
    asAgent(engine.confirmValues(target(block))),
  )

  const accept = () => {
    const seen = random() < 0.85 ? shown.at(-1) : oneOf(shown)
    const [first, ...rest] = (seen?.files ?? []).filter(() => random() < 0.5)
    if (seen === undefined || first === undefined) return Effect.void
    const files = [first, ...rest] as const
    const wanted = new Set<string>(files)
    return press(
      `accept ${files.join(" ")}`,
      engine.acceptNextFiles({ ...gen, nextFilesVersion: seen.version, files }),
      (wrote) =>
        from(seen.version, wrote) !== undefined &&
        wrote.files.length === wanted.size &&
        wrote.files.every((at) => wanted.has(at)),
    )
  }
  const acceptAll = () => {
    const seen = shown.at(-1)
    return seen === undefined
      ? Effect.void
      : press(
          "accept all",
          engine.runBlock({ ...gen, nextFilesVersion: seen.version }),
          allOf(seen.version),
        )
  }
  const agentRuns = () =>
    press(
      "an agent's run",
      Effect.andThen(review, asAgent(engine.runBlock(gen))),
      ({ render }) => render?.byRun === false,
      true,
    )
  const resolve = () => {
    const [approval, version] = Array.from(approvals).at(-1) ?? []
    if (approval === undefined) return Effect.void
    return press(
      "an approval",
      engine.resolveApproval({ session, approval, approve: random() < 0.8 }),
      (wrote) => approved.has(approval) && from(version, wrote) !== undefined,
    )
  }

  const steps: ReadonlyArray<() => Effect.Effect<unknown, unknown, Caller>> = [
    accept,
    accept,
    acceptAll,
    agentRuns,
    resolve,
    resolve,
    () => {
      autoAccepts = !autoAccepts
      autoAccepted = true
      return change(`auto-accept ${autoAccepts}`, { autoAccept: autoAccepts })
    },
    () => change("confirm runs", { confirmAgentRuns: random() < 0.7 }),
    () => press("a value", enter("cfg", oneOf(["main", "extra"]) ?? "main")),
    () => press("a value read by output", enter("src", "Label")),
    () => press("an agent's value", asAgent(enter("cfg", "extra"))),
    () => {
      world.user = `u${++made}`
      return TestClock.adjust(8_000)
    },
    () => {
      world.user = `u${++made}`
      return TestClock.adjust(8_000)
    },
    () => {
      world.expired = random() < 0.3
      return press("a sign-in", signIn)
    },
    () =>
      press(
        "a reload",
        Effect.andThen(
          fs.writeFile(RUNBOOK, runbook(`Text ${++made}.`)),
          engine.reloadRunbook(session, "read"),
        ),
      ),
    () => press("a reset", engine.resetBlock(gen)),
    () => press("a stop", engine.cancelBlock(gen)),
    () =>
      fs.writeFile(`/work/${session}/generated/${oneOf(["main", "extra"])}.txt`, `mine ${++made}`),
    () => openGates,
  ]

  const drained = Effect.gen(function* () {
    world.holding = 0
    for (let waited = 0; waited < ANSWERS_WITHIN; waited += 100) {
      yield* openGates
      if (pressed.every(({ answer }) => answer !== undefined)) break
      yield* turns(12)
      yield* TestClock.adjust(100)
    }
    yield* settle
    yield* observe
    const allowed = pressed.filter(({ allows, answer }) => {
      if (answer === undefined) return false
      if (allows === undefined || Exit.isFailure(answer)) return false
      const said = answer.value as { readonly _tag?: string } | undefined
      return said === undefined || said._tag === "Started"
    })
    for (const { name, answer } of pressed) if (answer === undefined) wrong.push(`${name} hangs`)
    allowed.sort((a, b) => Number(a.anyRender) - Number(b.anyRender))
    for (const wrote of world.wrote) {
      const by = allowed.findIndex(({ allows }) => allows?.(wrote) === true)
      if (by >= 0) allowed.splice(by, 1)
      else if (wrote.render?.byRun !== false || !autoAccepted)
        wrong.push(`nobody accepted a run that wrote ${wrote.files.join(" ")}`)
    }
    pressed.length = 0
    world.wrote.length = 0
  })

  const last = Effect.gen(function* () {
    yield* settings.change({ autoAccept: false, confirmAgentRuns: false, editedFiles: "template" })
    world.expired = false
    if (asCredential(yield* engine.getBlock(target("git"))).credential?._tag !== "Ready")
      yield* signIn
    const now = yield* engine.getSession({ session })
    if (!now.trust.trusted) yield* engine.trustSession({ session, hash: now.trust.hash })
    yield* settle
    made++
    yield* engine.setValues({ ...target("cfg"), values: { main: `m${made}`, extra: `e${made}` } })
    yield* engine.setValues({ ...target("src"), values: { Label: `l${made}` } })
    yield* settle
    return made
  })

  yield* engine.trustSession({ session, hash: trust.hash })
  yield* settle
  yield* signIn
  yield* settle
  yield* engine.runBlock(target("cfg"))
  yield* engine.runBlock(target("src"))
  yield* settle
  yield* engine.runBlock(gen)
  yield* settle
  world.wrote.length = 0

  for (let round = 0; round < 3; round++) {
    yield* settings.change({ autoAccept: false })
    autoAccepts = false
    autoAccepted = false
    yield* last
    yield* observe
    const lets = random() < 0.3
    if (lets) yield* settings.change({ confirmAgentRuns: true })
    if (lets) yield* review
    if (lets) yield* asAgent(engine.runBlock(gen))
    yield* settle
    yield* observe
    world.wrote.length = 0
    world.holding = oneOf([0.03, 0.1, 0.3]) ?? 0
    yield* lets ? resolve() : (oneOf([accept, acceptAll, agentRuns]) ?? accept)()
    const length = 3 + Math.floor(random() * 9)
    for (let step = 0; step < length; step++) {
      yield* turns(Math.floor(random() * 30))
      yield* (oneOf(steps) ?? accept)()
      yield* observe
    }
    yield* drained
  }

  const mark = yield* last
  yield* observe
  const seen = shown.at(-1)
  if (seen === undefined) throw new Error("There are no next files to accept at the end.")
  const extra = outputPath("extra.txt")
  const later = yield* engine.acceptNextFiles({
    ...gen,
    nextFilesVersion: seen.version,
    files: [extra],
  })
  yield* settle
  const onDisk = (at: string) =>
    Effect.orElseSucceed(fs.readFile(`/work/${session}/generated/${at}`), () => "nothing")
  if (later._tag !== "Started" || (yield* onDisk("extra.txt")) !== `e${mark}`)
    wrong.push(`a later accept doesn't work: ${JSON.stringify(later)}`)
  if ((yield* onDisk("main.txt")) === `m${mark}`) wrong.push("a later accept wrote another file")
  yield* engine.closeSession({ session })
  yield* settle
  for (const { removed } of renders)
    if (removed !== 1) wrong.push(`a render's folder was removed ${removed} times`)
  return wrong
})

const wrongOf = (seed: number): Promise<ReadonlyArray<string>> => {
  world = newWorld(seed)
  return Effect.runPromise(
    sequence.pipe(
      Effect.provide(
        Engine.layer({
          registry: { ...TOY_REGISTRY, Writer: writer },
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders(providers, [])),
      Effect.provide(heldSettings),
      Effect.provide(renderer),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({})),
      Effect.provide(
        Layer.succeed(
          FileSystem,
          heldFiles(testFileSystem({ [RUNBOOK]: runbook("Text.") }, ["/rb"])),
        ),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
}

describe("accepts in random orders, held at each wait, while what they read moves", () => {
  it("write what was accepted as it was shown or nothing, always answer, and leave no render", async () => {
    const found: Record<number, ReadonlyArray<string>> = {}
    for (let seed = 1; seed <= SEEDS; seed++) {
      const wrong = await wrongOf(seed)
      if (wrong.length > 0) found[seed] = wrong
    }
    expect(found).toEqual({})
  }, 60_000)
})
