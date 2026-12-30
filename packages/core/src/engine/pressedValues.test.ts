import { describe, expect, it } from "bun:test"
import {
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asForm } from "../test-utils/views.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { type ApprovalId, Caller } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const reachLogin = {
  ...TOY_REGISTRY.CloudLogin,
  name: "ReachLogin",
  props: Schema.Struct({
    tenants: Schema.optionalKey(
      Schema.Array(Schema.Struct({ role: Schema.String, id: Schema.String })),
    ),
  }),
  references: {},
  reach: {
    prop: "tenants",
    level: "account",
    noun: { one: "tenant", many: "tenants" },
    env: "TENANT_",
    roles: (p: { readonly tenants?: ReadonlyArray<{ readonly role: string }> }) => p.tenants ?? [],
  },
} as never

const formOf = (id: string, ...fields: ReadonlyArray<readonly [string, string]>) =>
  [
    `<Form id="${id}">`,
    "```yaml",
    ...fields.flatMap(([name, value]) => [
      `- name: ${name}`,
      "  type: string",
      `  default: ${JSON.stringify(value)}`,
    ]),
    "```",
    "</Form>",
  ].join("\n")

const pressing = (seed: number) => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  const asksFirst = seed % 3 === 0
  const wrong: string[] = []
  const done: string[] = []
  const tally = { ran: 0, refused: 0 }

  let who = "me"
  let issued = 0
  let rendered = 0
  let slowChecks = false
  let slowRenders = false
  const checks: Array<Deferred.Deferred<void>> = []
  const renders: Array<Deferred.Deferred<void>> = []
  const got: string[] = []

  let name = "n0"
  let label: string | undefined
  let size: string | undefined
  let x = "x0"
  let y = "y0"
  let src: "given" | "gone" = "given"
  let turned = false
  const submitted = true
  let undone = false
  let signedIn = true
  const layout = { words: 0, note: false, misc: "m0", said: "said" }
  const reloaded = (from: number) =>
    done.slice(from).some((each) => ["words", "note", "miscDefault", "said"].includes(each))
  const now = () =>
    JSON.stringify({
      name,
      label: label ?? `up(${name})`,
      size: size ?? (src === "given" ? x : null),
      x: src === "given" ? x : null,
      y: src === "given" ? y : null,
      said: layout.said,
      who: signedIn ? who : null,
      submitted,
    })

  const provider = (): ScriptedProvider => ({
    info: {
      methods: [{ name: "sso", label: "SSO", fields: [] }],
      levels: [{ name: "account", label: "Account", chosen: "afterSignIn", reach: true }],
      sources: [],
      requirements: [],
      names: ["CLOUD_TOKEN"],
    },
    detect: () =>
      Effect.sync(() =>
        Option.some({
          identity: {
            principal: who,
            kind: "user" as const,
            method: "sso",
            targets: { account: { id: "own", name: "own" } },
          },
          source: "env" as const,
        }),
      ),
    env: Effect.sync(() => {
      issued += 1
      return {
        values: [
          {
            name: "CLOUD_TOKEN",
            value: Redacted.make(`token-${issued}`),
            sensitive: true,
            to: ["env"],
            file: false,
          },
        ],
        expiresAt: Option.some(DateTime.makeUnsafe(1e12 + issued * 60_000)),
      }
    }),
    signOut: Effect.void,
    reach: (_level, ids) =>
      Effect.gen(function* () {
        if (slowChecks) {
          const gate = Deferred.makeUnsafe<void>()
          checks.push(gate)
          yield* Deferred.await(gate)
        }
        return ids.map((id) => ({ id, status: "reachable" as const }))
      }),
  })

  const step = defineTask({
    name: "Step",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ said: Schema.String }),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({}),
    run: ({ said }, input) =>
      Stream.unwrap(
        Effect.sync(() => {
          const value = (key: string) => {
            const held = input.values.get(key)
            return held === undefined ? null : Redacted.value(held)
          }
          const given = (key: string) => {
            const held = input.outputs.get(blockId("src"))?.get(key)
            return held === undefined ? null : Redacted.value(held)
          }
          got.push(
            JSON.stringify({
              name: value("name"),
              label: value("label"),
              size: value("size"),
              x: given("x"),
              y: given("y"),
              said: said.split("|")[0],
              who,
              submitted: true,
            }),
          )
          return Stream.empty
        }),
      ),
    instruction: () => [],
  })
  const other = defineTask({
    ...step,
    name: "Other",
    props: Schema.Struct({}),
    run: () => Stream.empty,
  } as never) as never
  const source = defineTask({
    name: "Source",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({ x: { sensitive: false }, y: { sensitive: false } }),
    run: () =>
      Stream.suspend(() => {
        const both = [
          { _tag: "Output" as const, key: "x", value: x },
          { _tag: "Output" as const, key: "y", value: y },
        ]
        return Stream.fromIterable(turned ? both.reverse() : both)
      }),
    instruction: () => [],
  } as never) as never

  const page = () =>
    [
      ...(layout.note ? ["<Note>x</Note>"] : []),
      `Words ${layout.words}.`,
      '<ReachLogin id="cloud" tenants={[{ role: "billing", id: "t1" }]} />',
      '<Source id="src" />',
      formOf("a", ["name", "n0"], ["label", "{{ .name | upper }}"], ["rid", "{{ uuidv4 }}"]),
      formOf("b", ["size", "{{ .outputs.src.x }}"]),
      formOf("misc", ["any", layout.misc]),
      `<Step id="gen" said="${layout.said}|{{ .outputs.src.x }}|{{ .outputs.src.y }}" inputsId={["a", "b"]} envFrom={[{ id: "cloud", tenants: ["billing"] }]} />`,
      '<Other id="other" envFrom="cloud" />',
    ].join("\n\n")

  return Effect.gen(function* () {
    const engine = yield* Engine
    const files = yield* FileSystem
    const reloads = yield* RunbookReloads
    const opened = yield* engine.openSession({ path: RUNBOOK })
    if (opened._tag !== "Opened") return yield* Effect.die(new Error(JSON.stringify(opened)))
    const { session, trust } = opened.session
    yield* engine.trustSession({ session, hash: trust.hash })
    yield* settle
    const at = (block: string) => ({ session, block: blockId(block) })
    const act = (tag: "Confirm" | "SignOut" | "CheckAgain") =>
      Effect.andThen(
        Effect.exit(engine.actOnCredential({ ...at("cloud"), action: { _tag: tag } })),
        settle,
      )
    const gen = () => engine.runBlock(at("gen"))
    const run = (block: string) => Effect.andThen(Effect.exit(engine.runBlock(at(block))), settle)
    yield* act("Confirm")
    yield* run("src")
    for (const form of ["a", "b", "misc"]) yield* run(form)
    yield* TestClock.adjust(10)
    yield* settle

    const save = Effect.gen(function* () {
      yield* files.writeFile(RUNBOOK, page())
      const said = yield* reloads.reload(session, "read", "watcher")
      if (said._tag !== "Reloaded" && said._tag !== "Unchanged")
        wrong.push(`seed ${seed}: reload ${said._tag}`)
      yield* settle
    })
    const type = (form: string, field: string, value: string) =>
      Effect.andThen(
        Effect.exit(
          Effect.provideService(
            engine.setValues({ ...at(form), values: { [field]: value } }),
            Caller,
            {
              // A person's entry behind their own held one enters late.
              origin: (asksFirst || random() < 0.7) && !slowRenders ? "person" : "agent",
            },
          ),
        ),
        settle,
      )
    const free = Effect.gen(function* () {
      slowChecks = false
      slowRenders = false
      for (let round = 0; round < 6; round++) {
        for (const gate of [...checks.splice(0), ...renders.splice(0)])
          yield* Deferred.succeed(gate, undefined)
        yield* settle
        yield* TestClock.adjust(1)
      }
    })

    const ops: Record<string, () => Effect.Effect<unknown, unknown, Caller>> = {
      name: () => {
        name = pick(["n0", "n1", "n2"])
        return type("a", "name", name)
      },
      label: () => {
        label = pick(["l1", "l2"])
        return type("a", "label", label)
      },
      size: () => {
        size = pick(["s1", "s2"])
        return type("b", "size", size)
      },
      misc: () => type("misc", "any", `m${random()}`),
      again: () => {
        src = "given"
        return run("src")
      },
      turned: () => {
        turned = !turned
        src = "given"
        return run("src")
      },
      src: () => {
        x = pick(["x0", "x1"])
        y = pick(["y0", "y1"])
        src = "given"
        return run("src")
      },
      resetSrc: () => {
        src = "gone"
        return Effect.andThen(Effect.exit(engine.resetBlock(at("src"))), settle)
      },
      undo: () =>
        Effect.andThen(Effect.andThen(Effect.exit(engine.resetBlock(at("a"))), settle), run("a")),
      undoOnly: () => {
        undone = true
        return Effect.andThen(Effect.exit(engine.resetBlock(at("a"))), settle)
      },
      other: () => run("other"),
      signAgain: () =>
        Effect.andThen(act("SignOut"), Effect.andThen(act("CheckAgain"), act("Confirm"))),
      signOther: () => {
        who = who === "me" ? "you" : "me"
        return Effect.andThen(act("SignOut"), Effect.andThen(act("CheckAgain"), act("Confirm")))
      },
      words: () => {
        layout.words += 1
        return save
      },
      note: () => {
        layout.note = !layout.note
        return save
      },
      miscDefault: () => {
        layout.misc = `d${layout.words++}`
        return save
      },
      said: () => {
        layout.said = pick(["said", "told"])
        return save
      },
      time: () => TestClock.adjust(200),
    }
    const names = Object.keys(ops)
    const doOne = Effect.suspend(() => doThis(pick(names)))
    const doThis = (what: string) =>
      Effect.gen(function* () {
        done.push(what)
        yield* Effect.forkChild(Effect.orDie(ops[what]!()))
        for (let turn = 0; turn < 8; turn++) yield* settle
      })

    for (let press = 0; press < 5; press++) {
      done.push("|")
      if (src === "gone") {
        src = "given"
        yield* run("src")
      }
      if (undone) yield* run("a")
      undone = false
      yield* free
      const from = done.length
      slowRenders = random() < 0.3
      if (slowRenders)
        for (let i = 0; i < 1 + random() * 2; i++) yield* random() < 0.6 ? doThis("name") : doOne
      const rendering = renders.length > 0
      slowChecks = random() < 0.8
      const upTo = got.length
      done.push(asksFirst ? "approve" : "press")
      let fiber: Fiber.Fiber<
        { readonly _tag: string; readonly reason?: unknown } | undefined,
        unknown
      >
      if (asksFirst) {
        const slowed = slowChecks
        slowChecks = false
        label ??= `up(${name})`
        size ??= x
        for (const [form, values] of [
          ["a", { name, label, rid: "r" }],
          ["b", { size }],
        ] as const)
          yield* Effect.forkChild(
            Effect.provideService(Effect.exit(engine.setValues({ ...at(form), values })), Caller, {
              origin: "agent",
            }),
          )
        yield* settle
        const asking = yield* Effect.forkChild(
          Effect.provideService(gen(), Caller, { origin: "agent" }),
        )
        yield* settle
        const asked = asking.pollUnsafe()
        slowChecks = slowed
        if (
          asked === undefined ||
          Exit.isFailure(asked) ||
          asked.value._tag !== "AwaitingApproval"
        ) {
          yield* free
          yield* Fiber.await(asking)
          continue
        }
        const approval: ApprovalId = asked.value.approval
        fiber = yield* Effect.forkChild(
          engine.resolveApproval({ session, approval, approve: true }),
        )
      } else fiber = yield* Effect.forkChild(gen())
      const before = now()
      yield* settle
      const waited = fiber.pollUnsafe() === undefined
      if (waited) for (let i = 0; i < random() * 4; i++) yield* doOne
      yield* free
      if (fiber.pollUnsafe() === undefined) {
        wrong.push(`seed ${seed} [${done.slice(from).join(" ")}] still waits with nothing held`)
        yield* TestClock.adjust(50_000)
        yield* settle
      }
      const exit = yield* Fiber.await(fiber)
      yield* settle
      const after = now()
      const shown = new Map<string, unknown>()
      for (const form of ["a", "b"]) {
        const { fields } = asForm(yield* engine.getBlock(at(form)))
        for (const field of fields ?? []) {
          const value = field.resolvedValue ?? field.value
          shown.set(field.name, value?._tag === "Shown" ? value.value : value)
        }
      }
      const holds: Readonly<Record<string, unknown>> = JSON.parse(after)
      const said = Exit.isFailure(exit)
        ? `failed ${JSON.stringify(exit.cause)
            .replace(/"(approval|session|stack)":"[^"]*",?/g, "")
            .slice(0, 160)}`
        : JSON.stringify(exit.value ?? "approved")
      const ran = got.slice(upTo)
      if (waited) tally[ran.length > 0 ? "ran" : "refused"] += 1
      const tell = (what: string) =>
        wrong.push(
          `seed ${seed} [${done.slice(from).join(" ")}] ${what}\n  press ${before}\n  end   ${after}\n  said  ${said.slice(0, 200)}${ran[0] === undefined ? "" : `\n  ran   ${ran[0]}`}`,
        )
      for (const field of ["name", "label", "size"])
        if (holds[field] !== null && shown.get(field) !== holds[field])
          tell(`the form shows ${JSON.stringify(shown.get(field))} for ${field}`)
      if (ran.length > 1) tell("ran twice")
      if (ran[0] !== undefined && ran[0] !== before) tell("ran with other values than at the press")
      if (
        ran.length === 0 &&
        said.includes("ValueChanged") &&
        after === before &&
        !(rendering && reloaded(from))
      )
        tell("refused though nothing changed")
      if (
        (Exit.isFailure(exit) && !reloaded(from)) ||
        (ran.length === 0 && said === '"approved"' && after === before && !reloaded(from))
      )
        tell("no answer that says why")
    }
    return { wrong, tally }
  }).pipe(
    Effect.provide(
      Engine.layer({
        registry: {
          ...TOY_REGISTRY,
          ReachLogin: reachLogin,
          Step: step,
          Other: other,
          Source: source,
        },
        appVersion: "0.31.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: {},
      }),
    ),
    Effect.provide(testCredentialProviders({ cloud: provider }, [])),
    Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns: asksFirst })),
    Effect.provide(testSessionStore({})),
    Effect.provide(makeTestGitClient()),
    Effect.provide(
      makeTestBoilerplate({
        renderPreview: (template, variables) =>
          Effect.gen(function* () {
            if (slowRenders) {
              const gate = Deferred.makeUnsafe<void>()
              renders.push(gate)
              yield* Deferred.await(gate)
            }
            const held = (variables as { readonly name?: unknown }).name
            const text = template.includes("uuid") ? `id-${(rendered += 1)}` : `up(${String(held)})`
            return { text, length: text.length }
          }),
      }),
    ),
    Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: page() }, ["/rb"]))),
    Effect.provideService(Caller, { origin: "person" }),
    Effect.provide(TestClock.layer()),
  )
}

const ORDERS = 60

describe("a run that waits", () => {
  it(
    "has the values of its press, or is refused, whatever happens meanwhile",
    async () => {
      const wrong: string[] = []
      const waited = { ran: 0, refused: 0 }
      for (let seed = 0; seed < ORDERS; seed++) {
        const order = await Effect.runPromise(pressing(seed))
        wrong.push(...order.wrong.slice(0, 1))
        waited.ran += order.tally.ran
        waited.refused += order.tally.refused
      }
      expect(wrong.slice(0, 5).join("\n")).toEqual("")
      expect(waited.ran).toBeGreaterThan(ORDERS / 2)
      expect(waited.refused).toBeGreaterThan(ORDERS / 2)
    },
    ORDERS * 5_000,
  )
})
