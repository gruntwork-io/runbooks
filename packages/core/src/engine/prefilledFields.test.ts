import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema, type Scope, Stream } from "effect"
import { BlockId, CredentialError, defineTask, RunbookPath } from "@runbooks/blocks-core/contract"
import { fill } from "../document/fill.ts"
import { templateText } from "@runbooks/blocks-core/form"
import type { CredentialAction, CredentialStateTag } from "../credential/lifecycle.ts"
import type { Identity, ProviderConfig, ProviderInfo } from "../credential/provider.ts"
import { FileSystem } from "../services/FileSystem.ts"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { asCredential, withLifecycle } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"
import type { EngineServed, SessionId } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const ran: Array<{ readonly block: string; readonly text: string }> = []

const probe = defineTask({
  name: "Probe",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    as: Schema.String,
    text: Schema.String,
    variables: Schema.optionalKey(Schema.Array(ToyField)),
    file: Schema.optionalKey(RunbookPath),
  }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  ignoredSettings: () => [],
  inheritsFields: true,
  runbookFiles: (p) => (p.file === undefined ? [] : [p.file]),
  effects: [],
  outputs: () => ({}),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables ?? [])),
  run: (p, input) =>
    Stream.fromEffectDrain(
      Effect.sync(() => {
        const reveal = <A>(held: Redacted.Redacted<A> | undefined) =>
          held === undefined ? undefined : Redacted.value(held)
        const { value } = fill(p.text, {
          input: ([name]) => templateText(reveal(input.values.get(name ?? "")) ?? "nothing"),
          output: (block, key) => reveal(input.outputs.get(block)?.get(key)),
        })
        ran.push({ block: p.as, text: value })
      }),
    ),
  instruction: () => [],
})

const signIn = (name: string, provider: string) => ({
  ...TOY_REGISTRY.CloudLogin,
  name,
  provider,
  outputs: () => ({
    account: { sensitive: false },
    accountName: { sensitive: false },
    token: { sensitive: true },
  }),
  suggests: () => ({
    lists: {
      account: { from: "targets" as const, current: { id: "account", name: "accountName" } },
    },
  }),
})

const registry = {
  ...TOY_REGISTRY,
  Probe: probe,
  CloudLogin: signIn("CloudLogin", "cloud"),
  SecondLogin: signIn("SecondLogin", "second"),
}

const INFO: ProviderInfo = {
  methods: [{ name: "sso", label: "SSO", fields: [] }],
  levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
  sources: [],
  requirements: [],
  names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "account", "accountName", "token"],
}

const identityAt = (account: string): Identity => ({
  principal: "ada@example.com",
  kind: "user",
  method: "sso",
  targets: { account: { id: account, name: `name-${account}` } },
})

interface World {
  signsInto: string
  lost: boolean
  foundAs: string | undefined
}

const providerIn =
  (world: World) =>
  (_config: ProviderConfig): ScriptedProvider => {
    let at = world.signsInto
    return {
      info: INFO,
      detect: (sources) =>
        Effect.sync(() => {
          const saved = sources.flatMap((source) =>
            source.kind === "values" && source.values["CLOUD_ACCOUNT"] !== undefined
              ? [Redacted.value(source.values["CLOUD_ACCOUNT"].value)]
              : [],
          )[0]
          const found = world.foundAs ?? saved
          if (found === undefined) return Option.none()
          at = found
          return Option.some({ identity: identityAt(at), source: "saved" })
        }),
      signIn: () =>
        Stream.unwrap(
          Effect.sync(() => {
            at = world.signsInto
            return Stream.make({ _tag: "SignedIn" as const, identity: identityAt(at) })
          }),
        ),
      targets: () =>
        Effect.succeed(["111", "222", "333"].map((id) => ({ id, name: `name-${id}` }))),
      select: ({ account }) =>
        Effect.sync(() => {
          at = account ?? at
          return identityAt(at)
        }),
      env: Effect.suspend(() => {
        if (world.lost) {
          world.lost = false
          return Effect.fail(new CredentialError({ kind: "notSignedIn", message: "It is gone." }))
        }
        const given = (name: string, value: string, to: "env" | "output", sensitive = false) => ({
          name,
          value: Redacted.make(value),
          sensitive,
          to: [to],
          file: false,
        })
        return Effect.succeed({
          values: [
            given("CLOUD_ACCOUNT", at, "env"),
            given("CLOUD_TOKEN", `tok-${at}`, "env", true),
            given("account", at, "output"),
            given("accountName", `name-${at}`, "output"),
          ],
          expiresAt: Option.none(),
        })
      }),
    }
  }

const prefill = (name: string, provider = "cloud", more = {}, value = "id") => ({
  name,
  type: "string",
  suggest: { provider, list: "account", value, prefill: "current" },
  ...more,
})
const yaml = (fields: ReadonlyArray<object>) => `\n\`\`\`yaml\n${JSON.stringify(fields)}\n\`\`\`\n`
const tag = (name: string, props: string, fields: ReadonlyArray<object>) =>
  `<${name} ${props}>\n${yaml(fields)}\n</${name}>`

const FIELDS = [
  prefill("Account"),
  prefill("AccountName", "cloud", {}, "name"),
  prefill("Other", "second"),
  { name: "Derived", type: "string", default: "{{ .Account }}-x" },
  { name: "Plain", type: "string" },
]

const pageOf = ({
  fields = FIELDS,
  form = 'suggestFrom={["cloud", "second"]}',
  first = '<CloudLogin id="cloud" detect={false} />',
  second = '<SecondLogin id="second" detect={false} />',
  more = "",
} = {}) =>
  [
    first,
    second,
    tag("Form", `id="form" ${form}`, fields),
    '<Probe id="reads" as="reads" inputsId="form" text="{{ .inputs.Account }}|{{ .inputs.AccountName }}|{{ .inputs.Other }}|{{ .inputs.Derived }}" />',
    tag("Probe", 'id="own" as="own" suggestFrom="cloud" text="{{ .inputs.Account }}"', [
      prefill("Account"),
    ]),
    tag(
      "Probe",
      'id="inherits" as="inherits" inputsId="form" suggestFrom="cloud" text="{{ .inputs.Account }}"',
      [prefill("Account")],
    ),
    more,
  ].join("\n\n")

interface Machine {
  readonly files: Record<string, string>
  readonly worlds: Record<"cloud" | "second", World>
  readonly start: <A, E>(
    program: Effect.Effect<A, E, EngineServed | RunbookReloads | Scope.Scope>,
  ) => Promise<A>
}

const machine = (page = pageOf()): Machine => {
  const files: Record<string, string> = { [RUNBOOK]: page }
  const database = memorySessionDatabase()
  const world = (signsInto: string): World => ({ signsInto, lost: false, foundAs: undefined })
  const worlds = { cloud: world("111"), second: world("901") }
  const fileSystem = Layer.succeed(FileSystem, testFileSystem(files, ["/rb"]))
  return {
    files,
    worlds,
    start: (program) =>
      Effect.runPromise(
        Effect.scoped(program).pipe(
          Effect.provide(
            EngineHandlers.pipe(
              Layer.provideMerge(
                Engine.layer({
                  registry,
                  appVersion: "0.36.0",
                  workingFolders: "/work",
                  stateFolders: "/state",
                  processEnvironment: {},
                }),
              ),
              Layer.provideMerge(testSettingsStore({ agentAccess: true })),
              Layer.provideMerge(makeTestBoilerplate()),
              Layer.provideMerge(makeTestGitClient()),
              Layer.provide(
                testCredentialProviders(
                  { cloud: providerIn(worlds.cloud), second: providerIn(worlds.second) },
                  [],
                ),
              ),
              Layer.provide(testSessionStore({ database })),
              Layer.provideMerge(fileSystem),
            ),
          ),
        ),
      ),
  }
}

const open = (on: Machine) =>
  Effect.gen(function* () {
    const person = yield* makeInProcessClient("person")
    const agent = yield* makeInProcessClient("agent")
    const reloads = yield* RunbookReloads
    const opened = yield* person.OpenSession({ path: RUNBOOK })
    if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join("\n"))
    let session: SessionId = opened.session.session
    const at = (block: string) => ({ session, block: blockId(block) })
    const trust = Effect.suspend(() =>
      Effect.flatMap(person.GetSession({ session }), ({ trust: { hash } }) =>
        person.TrustSession({ session, hash }),
      ),
    )
    const state = (block: string) =>
      Effect.map(person.GetBlock(at(block)), (view) => asCredential(view).credential?._tag)
    const until = (block: string, wanted: ReadonlyArray<CredentialStateTag>) =>
      Effect.gen(function* () {
        for (let look = 0; look < 200; look++) {
          const now = yield* state(block)
          if (now !== undefined && wanted.includes(now)) return now
          yield* settle
        }
        throw new Error(`${block} is ${String(yield* state(block))}, not ${wanted.join(" or ")}`)
      })
    const act = (block: string, action: CredentialAction) =>
      person.ActOnCredential({ ...at(block), action })
    const fields = (block = "form", as = person) =>
      Effect.map(as.GetBlock(at(block)), (view) =>
        view.class === "form" || view.class === "task" ? (view.fields ?? []) : [],
      )
    return {
      person,
      agent,
      at,
      trust,
      state,
      until,
      act,
      fields,
      signIn: (block: string) =>
        Effect.gen(function* () {
          yield* until(block, ["SignedOut"])
          yield* act(block, { _tag: "SignIn", method: "sso", fields: {} })
          yield* until(block, ["Ready"])
        }),
      change: (block: string, id: string) =>
        Effect.gen(function* () {
          yield* act(block, { _tag: "ChangeTarget", level: "account" })
          yield* until(block, ["ChoosingTarget"])
          yield* act(block, { _tag: "ChooseTarget", level: "account", id })
          yield* until(block, ["Ready"])
        }),
      shows: (name: string, block = "form", as = person) =>
        Effect.map(fields(block, as), (all) => {
          const field = all.find((each) => each.name === name)
          if (field === undefined) return "absent"
          const { resolvedValue, unresolved, value } = field
          if (unresolved.length > 0) return "waits"
          const held = resolvedValue ?? value
          return held === undefined ? "" : held._tag === "Shown" ? held.value : held._tag
        }),
      type: (values: Readonly<Record<string, string>>, block = "form", as = person) =>
        as.SetValues({ ...at(block), values }),
      status: (block: string) =>
        Effect.map(person.GetBlock(at(block)), (view) => withLifecycle(view).status),
      run: (block: string) =>
        Effect.gen(function* () {
          ran.length = 0
          const answer = yield* person.RunBlock(at(block))
          for (let look = 0; look < 200; look++) {
            const { _tag } = withLifecycle(yield* person.GetBlock(at(block))).status
            if (_tag !== "Running") break
            yield* settle
          }
          return ran.at(-1)?.text ?? answer
        }),
      reset: (block: string) => person.ResetBlock(at(block)),
      save: (text: string) =>
        Effect.suspend(() => {
          on.files[RUNBOOK] = text
          return reloads.reload(session, "read", "watcher")
        }),
      startOver: Effect.suspend(() =>
        Effect.gen(function* () {
          const next = yield* person.ResetSession({ session })
          if (next._tag !== "Opened") throw new Error("it did not open again")
          session = next.session.session
          if (!next.session.trust.trusted) yield* trust
        }),
      ),
      login: (block: string) =>
        Effect.map(person.GetBlock(at(block)), (view) => {
          const { credential } = asCredential(view)
          return credential?._tag === "Ready"
            ? credential.identity.targets["account"]?.id
            : undefined
        }),
      reopen: Effect.suspend(() =>
        Effect.gen(function* () {
          yield* person.CloseSession({ session })
          const next = yield* person.OpenSession({ path: RUNBOOK })
          if (next._tag !== "Opened") throw new Error("it did not open again")
          expect(next.session.resumed).toBeDefined()
          session = next.session.session
          if (!next.session.trust.trusted) yield* trust
        }),
      ),
      close: Effect.suspend(() => person.CloseSession({ session })),
    }
  })

type Session = Effect.Success<ReturnType<typeof open>>

const WAITS = "waits"
const LINKED = "{{ .outputs.cloud.account }}"

const random = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff
    return Math.floor((state / 0x8000_0000) * below)
  }
}

interface Model {
  typed: string | undefined
  ownTyped: string | undefined
  submitted: boolean
  described: number
}

type Step = readonly [string, Effect.Effect<unknown, unknown>]

const settled = ["Ready", "SignedOut", "ChoosingTarget", "Found"] as const

const described = (as: number) =>
  pageOf({ fields: [prefill("Account", "cloud", { description: `${as}` }), ...FIELDS.slice(1)] })

const stepsOf = (on: Machine, rb: Session, model: Model, pick: (below: number) => number) => {
  const account = () => ["111", "222", "333"][pick(3)]!
  const from = (state: string | undefined, wanted: ReadonlyArray<string>, act: Step[1]) =>
    state !== undefined && wanted.includes(state) ? act : Effect.void
  const inState = (block: string, wanted: ReadonlyArray<string>, act: Step[1]) =>
    Effect.flatMap(rb.state(block), (state) => from(state, wanted, act))
  const page = () => described(model.described)
  const block = pick(4) === 0 ? "second" : "cloud"
  const steps: ReadonlyArray<Step> = [
    [
      `sign in to ${block}`,
      Effect.suspend(() => {
        on.worlds[block].signsInto = account()
        return inState(block, ["SignedOut"], rb.signIn(block))
      }),
    ],
    [`sign out of ${block}`, inState(block, ["Ready"], rb.act(block, { _tag: "SignOut" }))],
    [
      `change the account of ${block}`,
      inState(
        block,
        ["Ready"],
        Effect.suspend(() => rb.change(block, account())),
      ),
    ],
    [
      "leave an account to choose",
      inState("cloud", ["Ready"], rb.act("cloud", { _tag: "ChangeTarget", level: "account" })),
    ],
    ["keep the account", inState("cloud", ["ChoosingTarget"], rb.act("cloud", { _tag: "Cancel" }))],
    [
      "lose the login, and find another",
      inState(
        "cloud",
        ["Ready"],
        Effect.suspend(() => {
          on.worlds.cloud.lost = true
          on.worlds.cloud.foundAs = pick(3) === 0 ? undefined : account()
          return rb.act("cloud", { _tag: "CheckAgain" })
        }),
      ),
    ],
    [
      "confirm a login that was found",
      inState("cloud", ["Found"], rb.act("cloud", { _tag: "Confirm" })),
    ],
    [
      "type a value",
      Effect.suspend(() => {
        model.typed = ["typed", account(), ""][pick(3)]!
        return rb.type({ Account: model.typed })
      }),
    ],
    [
      "put the default back",
      Effect.suspend(() => {
        model.typed = undefined
        return rb.type({ Account: LINKED })
      }),
    ],
    [
      "type in the task",
      Effect.suspend(() => {
        model.ownTyped = "own"
        return rb.type({ Account: "own" }, "own")
      }),
    ],
    [
      "submit",
      Effect.suspend(() => {
        model.submitted = true
        return rb.run("form")
      }),
    ],
    ["reset the form", rb.reset("form")],
    ["reset the task", rb.reset("own")],
    [
      "put the task's default back",
      Effect.suspend(() => {
        model.ownTyped = undefined
        return rb.type({ Account: LINKED }, "own")
      }),
    ],
    [
      "reload another block",
      Effect.suspend(() => rb.save(`${page()}\n\n<Note type="note">${pick(1_000)}</Note>`)),
    ],
    [
      "reload the field",
      Effect.suspend(() => {
        model.described += 1
        model.submitted = false
        return rb.save(page())
      }),
    ],
    [
      "start over",
      Effect.suspend(() => {
        Object.assign(model, { typed: undefined, ownTyped: undefined, submitted: false })
        return rb.startOver
      }),
    ],
    ["close and resume", rb.reopen],
  ]
  return steps[pick(steps.length)]!
}

const agrees = (rb: Session, model: Model) =>
  Effect.gen(function* () {
    yield* rb.until("cloud", settled)
    yield* rb.until("second", settled)
    yield* settle
    const login = yield* rb.login("cloud")
    const second = yield* rb.login("second")
    const account = model.typed ?? login ?? WAITS
    const name = login === undefined ? WAITS : `name-${login}`
    const other = second ?? WAITS
    const derived = account === WAITS ? WAITS : `${account}-x`
    const read = model.submitted ? account : (login ?? WAITS)
    const shown = { Account: account, AccountName: name, Other: other, Derived: derived }
    for (const as of [rb.person, rb.agent])
      for (const [field, value] of Object.entries(shown))
        expect({ field, shows: yield* rb.shows(field, "form", as) }).toEqual({
          field,
          shows: value,
        })
    const own = model.ownTyped ?? login ?? WAITS
    expect(yield* rb.shows("Account", "own")).toBe(own)
    expect(yield* rb.shows("Account", "inherits")).toBe(read === WAITS ? "" : read)
    const given = [read, name, other, read === WAITS ? WAITS : `${read}-x`]
    const held = (!model.submitted && model.typed !== undefined) || given.includes(WAITS)
    const runs = {
      own: own === WAITS ? "refused" : own,
      inherits: held ? "refused" : read,
      reads: held ? "refused" : given.join("|"),
    }
    for (const [block, value] of Object.entries(runs)) {
      const gave = yield* rb.run(block)
      expect({ block, gave: typeof gave === "string" ? gave : "refused" }).toEqual({
        block,
        gave: value,
      })
    }
  })

describe("a field that starts with the sign-in's current item", () => {
  it.each(Array.from({ length: 12 }, (_, at) => at + 1))(
    "shows, and gives each block that reads it, what the sign-in is in or what was typed, after any steps (%i)",
    (seed) => {
      const on = machine(described(0))
      const took: string[] = []
      return on.start(
        Effect.gen(function* () {
          const rb = yield* open(on)
          yield* rb.trust
          const model: Model = {
            typed: undefined,
            ownTyped: undefined,
            submitted: false,
            described: 0,
          }
          const pick = random(seed * 7_919)
          for (const block of ["cloud", "second"]) yield* rb.signIn(block)
          for (let step = 0; step < 25; step++) {
            const [name, act] = stepsOf(on, rb, model, pick)
            took.push(name)
            yield* act
            yield* agrees(rb, model)
          }
        }).pipe(Effect.tapCause(() => Effect.sync(() => console.error(took.join(" > "))))),
      )
    },
  )

  it("withdraws what an agent asked to run with the old account once the sign-in moves to another, and an agent sets the field as a person does", () => {
    const on = machine()
    return on.start(
      Effect.gen(function* () {
        const rb = yield* open(on)
        yield* rb.trust
        for (const block of ["cloud", "second"]) yield* rb.signIn(block)
        yield* rb.run("form")
        const asks = rb.agent.RunBlock(rb.at("reads"))
        expect(yield* asks).toMatchObject({ reason: { _tag: "NeedsReview", form: "form" } })
        yield* rb.agent.ConfirmValues(rb.at("form"))
        expect(yield* asks).toMatchObject({ _tag: "AwaitingApproval" })
        const waiting = Effect.map(
          rb.person.GetBlock(rb.at("reads")),
          (view) => "approval" in view && view.approval !== undefined,
        )
        expect(yield* waiting).toBe(true)
        yield* rb.change("cloud", "222")
        expect(yield* waiting).toBe(false)
        yield* rb.type({ Account: "from-agent" }, "form", rb.agent)
        yield* rb.change("cloud", "333")
        expect(yield* rb.shows("Account")).toBe("from-agent")
      }),
    )
  })

  it("holds a task for its own field while it is shown, and never while its condition hides it", () => {
    const on = machine(
      [
        '<CloudLogin id="cloud" detect={false} />',
        tag("Probe", 'id="own" as="own" suggestFrom="cloud" text="{{ .inputs.Account }}"', [
          { name: "On", type: "string" },
          prefill("Account", "cloud", { showWhen: { On: ["yes"] } }),
        ]),
      ].join("\n\n"),
    )
    const held = { _tag: "Blocked", by: [{ _tag: "EmptyInput", block: "own", input: "Account" }] }
    return on.start(
      Effect.gen(function* () {
        const rb = yield* open(on)
        yield* rb.trust
        expect(yield* rb.status("own")).toEqual({ _tag: "Idle" })
        yield* rb.type({ On: "yes" }, "own")
        expect(yield* rb.status("own")).toMatchObject(held)
        yield* rb.signIn("cloud")
        expect(yield* rb.run("own")).toBe("111")
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.until("cloud", ["SignedOut"])
        expect(yield* rb.run("own")).toMatchObject({ _tag: "Refused", reason: held })
        yield* rb.type({ On: "no" }, "own")
        expect(yield* rb.status("own")).toMatchObject({ _tag: "Done" })
      }),
    )
  })
})

const CLOUD = '<CloudLogin id="cloud" detect={false} />'
const URL_FIELD = { name: "Url", type: "string", default: LINKED }
const waitsForCloud = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: "cloud", capability: "run" }],
}

describe("a task with a form of its own that reads a sign-in", () => {
  const clone = (text = "{{ .inputs.Url }}", props = "", more: ReadonlyArray<object> = []) =>
    tag("Probe", `id="clone" as="clone" text="${text}" ${props}`, [URL_FIELD, ...more])

  it("runs with a value typed over the field that reads the sign-in", () => {
    const on = machine([CLOUD, clone()].join("\n\n"))
    return on.start(
      Effect.gen(function* () {
        const rb = yield* open(on)
        yield* rb.trust
        expect(yield* rb.status("clone")).toMatchObject(waitsForCloud)
        yield* rb.type({ Url: "typed" }, "clone")
        expect(yield* rb.status("clone")).toEqual({ _tag: "Idle" })
        expect(yield* rb.run("clone")).toBe("typed")
      }),
    )
  })

  const pick = {
    name: "Pick",
    type: "enum",
    options: { _tag: "FromOutput", block: "cloud", output: "account" },
  }

  it.each([
    ["a prop", clone(`{{ .inputs.Url }} ${LINKED}`)],
    ["a file", clone(undefined, 'file="read.txt"')],
    ["a list of options", clone(undefined, "", [pick])],
  ])("goes on waiting when %s reads the sign-in too", (_reader, task) => {
    const on = machine([CLOUD, task].join("\n\n"))
    on.files["/rb/read.txt"] = LINKED
    return on.start(
      Effect.gen(function* () {
        const rb = yield* open(on)
        yield* rb.trust
        yield* rb.type({ Url: "typed" }, "clone")
        expect(yield* rb.status("clone")).toMatchObject(waitsForCloud)
      }),
    )
  })
})
