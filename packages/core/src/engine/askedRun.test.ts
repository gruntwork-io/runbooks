import { describe, expect, it } from "bun:test"
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import type { ScriptedProvider } from "../test-utils/TestCredentialProviders.ts"
import { blockOfStateDir, testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import {
  type Fields,
  form,
  madeBlock,
  ownBlock,
  PROBE_PROPS,
  type Ran,
  reachLoginBlock,
  recording,
  stepBlock,
  textOf,
  yaml,
} from "../test-utils/probeBlocks.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller, type RunResult } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const WARNING = 5 * 60_000
const blockId = Schema.decodeSync(BlockId)

const VALUE_CHANGED = { _tag: "Refused", reason: { _tag: "ValueChanged" } }

const newWorld = () => ({
  ran: [] as Ran[],
  checks: new Map<string, Deferred.Deferred<void>>(),
  render: undefined as Deferred.Deferred<void> | undefined,
  renders: 0,
  random: 0,
  envReads: 0,
  token: "",
  lifetime: undefined as number | undefined,
  principal: "me",
  rows: 0,
  ticks: false,
  logs: [] as string[],
})

let world = newWorld()

const noted = recording((ran) => void world.ran.push(ran))

const repo = defineTask({
  name: "Repo",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({}),
  paths: (_p, values) => ({
    target: { root: "working" as const, path: textOf(Redacted.value(values.get("Dir")!)) },
  }),
  repository: { path: "target" },
  run: () => Stream.empty,
  instruction: () => [],
})

const asker = defineTask({
  name: "Asker",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct(PROBE_PROPS),
  children: { kind: "none" },
  references: { repository: "repository" },
  effects: ["process"],
  outputs: () => ({}),
  question: {
    choices: [{ key: "go", label: "Go", does: "It goes." }],
    ask: () =>
      Effect.succeed(
        Option.some({
          subject: "it",
          heading: "Go?",
          message: "It asks.",
          choices: ["go" as const],
        }),
      ),
  },
  run: (p, input) => noted(input.env, p.tag),
  instruction: () => [],
})

const REGISTRY = {
  ...TOY_REGISTRY,
  ReachLogin: reachLoginBlock,
  Step: stepBlock(noted),
  Own: ownBlock(noted),
  Made: madeBlock,
  Repo: repo,
  Asker: asker,
}

const identityAt = (account: string) => ({
  principal: world.principal,
  kind: "user" as const,
  method: "sso",
  targets: { account: { id: account, name: account } },
})

const cloud = (config: { readonly stateDir: string }): ScriptedProvider => {
  const block = blockOfStateDir(config.stateDir)
  let account = "own"
  return {
    info: {
      methods: [{ name: "sso", label: "SSO", fields: [] }],
      levels: [
        { name: "account", label: "Account", chosen: "afterSignIn", reach: block === "cloud" },
      ],
      sources: [],
      requirements: [],
      names: ["CLOUD_TOKEN", "account"],
    },
    detect: () => Effect.succeed(Option.some({ identity: identityAt(account), source: "env" })),
    signIn: () =>
      Stream.suspend(() =>
        Stream.make({ _tag: "SignedIn" as const, identity: identityAt(account) }),
      ),
    targets: () => Effect.succeed(["own", "second"].map((id) => ({ id, name: id }))),
    select: (targets) => Effect.sync(() => identityAt((account = targets["account"] ?? account))),
    env: Effect.gen(function* () {
      world.envReads += 1
      const now = DateTime.toEpochMillis(yield* DateTime.now)
      return {
        values: [
          {
            name: "CLOUD_TOKEN",
            value: Redacted.make(`${block}-${account}-${world.principal}${world.token}`),
            sensitive: false,
            to: ["env" as const],
            file: false,
          },
          {
            name: "account",
            value: Redacted.make(account),
            sensitive: false,
            to: ["output" as const],
            file: false,
          },
        ],
        expiresAt:
          world.lifetime === undefined
            ? Option.none()
            : Option.some(DateTime.makeUnsafe(now + WARNING + world.lifetime)),
      }
    }),
    reach: (_level, ids) =>
      Effect.gen(function* () {
        for (const id of ids) {
          const gate = world.checks.get(id)
          if (gate !== undefined) yield* Deferred.await(gate)
        }
        if (world.ticks) world.rows += 1
        return ids.map((id) => ({
          id,
          name: `${id} ${world.rows}`,
          status: "reachable" as const,
        }))
      }),
  }
}

const at = (variables: Record<string, unknown>, path: string): string =>
  textOf(
    path
      .split(".")
      .reduce<unknown>(
        (value, key) => (value as Record<string, unknown> | undefined)?.[key],
        variables,
      ) ?? "",
  )

/** `{{ random }}` gives another text each time; an `upper` waits for the open render. */
const renderer = Layer.succeed(BoilerplateRenderer, {
  renderFileStrict: () => Effect.die("a value renders within its bounds"),
  renderTemplate: () => Effect.die("a value renders no folder"),
  renderPreview: (template, variables) =>
    Effect.gen(function* () {
      world.renders += 1
      if (template.includes("upper") && world.render !== undefined)
        yield* Deferred.await(world.render)
      const text = template.replace(
        /\{\{\s*(random|\.([\w.]+))(\s*\|\s*upper)?\s*\}\}/g,
        (_all, _read, path: string | undefined, upper: string | undefined) => {
          if (path === undefined) return `r${(world.random += 1)}`
          const value = at(variables as Record<string, unknown>, path)
          return upper === undefined ? value : value.toUpperCase()
        },
      )
      return { text, length: text.length }
    }),
})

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

interface Page {
  readonly forms?: ReadonlyArray<string>
  /** The step reads these forms, besides `slow`. */
  readonly reads?: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
  readonly envFrom?: ReadonlyArray<string>
  readonly attributes?: string
  /** A form inside the step, read without being named. */
  readonly nested?: Fields
  /** Makes the step one with fields of its own. */
  readonly own?: Fields
  readonly role?: string
  readonly roleForm?: string
  readonly text?: string
  /** Makes the step one that asks a question. */
  readonly asks?: true
  /** The renders that can be open are of the step's own fields, so that an approval stays. */
  readonly ownRender?: true
  readonly slow?: Fields
  /** A form the step reads renders again when the vault is entered. */
  readonly rerenders?: true
  /** A form left without a Submit as the page opens. */
  readonly neverSubmitted?: string
}

/** Sensitive, so that the vault's entry renders `Shout` again. */
const SLOW: Fields = [
  ["Seed", "s0", ["sensitive: true"]],
  ["Shout", "{{ .Seed | upper }}"],
]

/** A sensitive value entered in a form nothing reads makes each value render again. */
let passwords = 0
const password = () => ({ Pw: `pw-${(passwords += 1)}-0123456789` })

const pageOf = (page: Page): string => {
  const inOwn = page.ownRender === true
  const reads = [...(page.reads ?? []), ...(inOwn ? [] : ["slow"])]
  const env = { V_SHOUT: "{{ .inputs.Shout }}", ...page.env }
  const attributes = [
    'id="gen"',
    `inputsId={[${reads.map((id) => `"${id}"`).join(", ")}]}`,
    `envFrom={[${['{ id: "cloud", tenants: ["billing"] }', ...(page.envFrom ?? []).map((id) => `"${id}"`)].join(", ")}]}`,
    `env={{ ${Object.entries(env)
      .map(([name, value]) => `${name}: "${value}"`)
      .join(", ")} }}`,
    page.attributes ?? "",
  ].join(" ")
  const fields = inOwn ? [...(page.own ?? []), ...(page.slow ?? SLOW)] : page.own
  const tag = fields !== undefined ? "Own" : page.asks === true ? "Asker" : "Step"
  const body =
    fields !== undefined
      ? yaml(fields)
      : page.nested !== undefined
        ? [form("nested", page.nested)]
        : []
  const gen =
    body.length === 0
      ? `<${tag} ${attributes} />`
      : [`<${tag} ${attributes}>`, ...body, `</${tag}>`].join("\n")
  const roleForm = page.roleForm === undefined ? "" : ` inputsId="${page.roleForm}"`
  return [
    ...(inOwn ? [] : [form("slow", page.slow ?? SLOW)]),
    form("vault", [["Pw", undefined, ["sensitive: true"]]]),
    ...(page.forms ?? []),
    `<ReachLogin id="cloud"${roleForm} tenants={[{ role: "billing", id: "${page.role ?? "t1"}" }]} />`,
    gen,
    ...(page.text === undefined ? [] : [page.text]),
  ].join("\n\n")
}

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const openedPage = (page: Page, shape: (page: Page) => Page) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const reloads = yield* RunbookReloads
    const fs = yield* FileSystem
    const opened = yield* engine.openSession({ path: RUNBOOK })
    if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join("\n"))
    const { session, trust } = opened.session
    yield* engine.trustSession({ session, hash: trust.hash })
    const target = (block: string) => ({ session, block: blockId(block) })
    const ids = (yield* engine.getDocument({ session })).blocks.flatMap((node) =>
      node.id === undefined ? [] : [{ id: node.id as string, class: node.class }],
    )
    const has = (id: string) => ids.some((block) => block.id === id)
    const signIns = ids.filter((block) => block.class === "credential").map(({ id }) => id)
    const forms = ids.filter(
      (block) =>
        block.class === "form" && block.id !== "nested" && block.id !== page.neverSubmitted,
    )
    yield* settle
    for (const block of signIns)
      yield* engine.actOnCredential({ ...target(block), action: { _tag: "Confirm" } })
    yield* settle
    for (const { id } of forms) {
      yield* engine.runBlock(target(id))
      yield* settle
    }
    for (const block of ["made", "repo"].filter(has)) {
      yield* engine.runBlock(target(block))
      yield* settle
    }
    const rb = {
      engine,
      session,
      target,
      /** An agent's run needs the values seen. */
      review: Effect.forEach(
        ids.filter(
          (block) =>
            block.class === "form" ||
            (block.id === "gen" && (page.own !== undefined || shape(page).ownRender === true)),
        ),
        ({ id }) => asAgent(engine.confirmValues(target(id))),
        { discard: true },
      ),
      set: (block: string, values: Record<string, string>) =>
        Effect.andThen(engine.setValues({ ...target(block), values }), settle),
      agentSets: (block: string, values: Record<string, string>) =>
        Effect.andThen(asAgent(engine.setValues({ ...target(block), values })), settle),
      run: (block: string) => Effect.andThen(engine.runBlock(target(block)), settle),
      reset: (block: string) => Effect.andThen(engine.resetBlock(target(block)), settle),
      act: (block: string, action: Parameters<typeof engine.actOnCredential>[0]["action"]) =>
        Effect.andThen(engine.actOnCredential({ ...target(block), action }), settle),
      reload: (next: Page) =>
        Effect.gen(function* () {
          yield* fs.writeFile(RUNBOOK, pageOf(shape(next)))
          const result = yield* reloads.reload(session, "read", "watcher")
          if (result._tag !== "Reloaded") throw new Error(`not reloaded: ${JSON.stringify(result)}`)
          yield* settle
        }),
    }
    return rb
  })

type Rb = Effect.Success<ReturnType<typeof openedPage>>

const WAITS = ["sign-in check", "render"] as const
type Wait = (typeof WAITS)[number]
const ROUTES = ["person", "agent", "approval"] as const
type Route = (typeof ROUTES)[number]

/** Makes the next run wait, until what it gives back is run. */
const hold = (rb: Rb, wait: Wait, route: Route, tenant = "t1") =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    if (wait === "sign-in check") world.checks.set(tenant, gate)
    else {
      world.render = gate
      // An entry is answered once its render ends.
      yield* Effect.forkChild(
        route === "approval" ? rb.set("vault", password()) : rb.agentSets("slow", { Seed: "s1" }),
      )
      yield* settle
    }
    return Effect.suspend(() => {
      world.checks.delete(tenant)
      world.render = undefined
      return Effect.andThen(Deferred.succeed(gate, undefined), settle)
    })
  })

const said = <E, R>(
  command: Effect.Effect<RunResult | { readonly _tag: string } | undefined, E, R>,
) =>
  Effect.match(command, {
    onFailure: (error): unknown => ({ _tag: (error as { readonly _tag: string })._tag }),
    onSuccess: (result): unknown =>
      result === undefined || result._tag === "Started" ? { _tag: "Started" } : result,
  })

/** A run by `route` that is waiting, with what ends the wait and the answer to come. */
const pressed = (rb: Rb, wait: Wait, route: Route, tenant?: string) =>
  Effect.gen(function* () {
    let command: Effect.Effect<unknown, never, never>
    let release: Effect.Effect<void>
    if (route === "approval") {
      yield* rb.review
      const asked = yield* asAgent(rb.engine.runBlock(rb.target("gen")))
      if (asked._tag !== "AwaitingApproval")
        return yield* Effect.die(`not asked: ${JSON.stringify(asked)}`)
      release = yield* hold(rb, wait, route, tenant)
      command = said(
        rb.engine.resolveApproval({
          session: rb.session,
          approval: asked.approval,
          approve: true,
        }),
      ) as never
    } else {
      release = yield* hold(rb, wait, route, tenant)
      if (route === "agent") yield* rb.review
      const run = rb.engine.runBlock(rb.target("gen"))
      command = said(route === "agent" ? asAgent(run) : run) as never
    }
    const running = yield* Effect.forkChild(command)
    yield* settle
    expect({ answered: running.pollUnsafe()?._tag, ran: world.ran }).toEqual({
      answered: undefined,
      ran: [],
    })
    return { release, running }
  })

const shapeOf =
  (wait: Wait, route: Route) =>
  (page: Page): Page =>
    wait === "render" && route === "approval" ? { ...page, ownRender: true } : page

const run = <A, E>(
  page: Page,
  route: Route,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem | RunbookReloads>,
): Promise<A> => {
  world = { ...world, ran: [], checks: new Map(), render: undefined, renders: 0, logs: [] }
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
      Effect.provide(testCredentialProviders({ cloud }, [])),
      Effect.provide(
        testSettingsStore({ agentAccess: true, confirmAgentRuns: route === "approval" }),
      ),
      Effect.provide(testSessionStore({})),
      Effect.provide(makeTestGitClient()),
      Effect.provide(renderer),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: pageOf(page) }, ["/rb", "/work"])),
      ),
      Effect.provide(
        Logger.layer([
          Logger.make(({ message, cause }) => {
            world.logs.push(`${JSON.stringify(message)} ${String(cause)}`)
          }),
        ]),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const enters = (block: string, values: Record<string, string>) => (rb: Rb, route: Route) =>
  route === "agent" ? rb.agentSets(block, values) : rb.set(block, values)

interface Case {
  readonly name: string
  readonly page: Page
  /** Before the press. */
  readonly first?: (rb: Rb, route: Route) => Effect.Effect<unknown, unknown, any>
  /** While the run waits. */
  readonly change?: (rb: Rb, route: Route) => Effect.Effect<unknown, unknown, any>
  /** The tenant whose check is held, where it isn't t1. */
  readonly tenant?: string
}

interface Changed extends Case {
  /** What a run sent after the refusal is given, after `repair`. */
  readonly after: Readonly<Record<string, unknown>>
  /** For an agent's run, where its review keeps what `after` says changes. */
  readonly agentAfter?: Readonly<Record<string, unknown>>
  readonly repair?: (rb: Rb, route: Route) => Effect.Effect<unknown, unknown, any>
  /** The change blocks the step too, so another refusal may say more. */
  readonly blocks?: true
  /** It takes the agent's review of the form, or the person's Submit, from the agent's run. */
  readonly agentAlso?: "Blocked"
  /** It takes a waiting approval away at once. */
  readonly reloads?: true
  readonly waits?: ReadonlyArray<Wait>
  readonly routes?: ReadonlyArray<Route>
}

const NAME = form("cfg", [["Name", "api"]])
const byId = { forms: [NAME], reads: ["cfg"], env: { V_NAME: "{{ .inputs.Name }}" } }
const byOutput = { forms: [NAME], env: { V_NAME: "{{ .outputs.cfg.Name }}" } }
const chain = {
  forms: [form("base", [["Name", "api"]]), form("mid", [["Full", "{{ .outputs.base.Name }}-x"]])],
  reads: ["mid"],
  env: { V_NAME: "{{ .inputs.Full }}" },
}
const chainByInput = {
  forms: [
    form("base", [["Name", "api"]]),
    form("mid", [["Full", "{{ .inputs.Name }}-x"]], ' inputsId="base"'),
  ],
  reads: ["mid"],
  env: { V_NAME: "{{ .inputs.Full }}" },
}
const nested = { nested: [["Name", "api"]] as Fields, env: { V_NAME: "{{ .inputs.Name }}" } }
const owned = { own: [["Name", "api"]] as Fields, env: { V_NAME: "{{ .inputs.Name }}" } }
const fromMade = (env: NonNullable<Page["env"]>, envFrom?: ReadonlyArray<string>): Page => ({
  forms: [form("src", [["Zone", "z0"]]), '<Made id="made" inputsId="src" />'],
  env,
  ...(envFrom === undefined ? {} : { envFrom }),
})
const madeOutput = fromMade({ V_ZONE: "{{ .outputs.made.zone }}" })
const madeExport = fromMade({}, ["made"])
const withRepo: Page = {
  forms: [form("dirs", [["Dir", "one"]]), '<Repo id="repo" inputsId="dirs" />'],
  attributes: 'repository="repo"',
}
const OTHER = '<CloudLogin id="other" />'
const switching: Page = { forms: [OTHER], envFrom: ["other"] }
const switched: Page = {
  forms: [OTHER],
  env: { V_ACCOUNT: "{{ .outputs.other.account }}" },
  envFrom: ["other"],
}
const roled: Page = {
  forms: [form("who", [["Tenant", "t1"]])],
  roleForm: "who",
  role: "{{ .inputs.Tenant }}",
}
const plain = { env: { V_FIXED: "one" }, attributes: 'tag="one"' }

const toSecond = (rb: Rb) =>
  Effect.andThen(
    rb.act("other", { _tag: "ChangeTarget", level: "account" }),
    rb.act("other", { _tag: "ChooseTarget", level: "account", id: "second" }),
  )

const CHANGES: ReadonlyArray<Changed> = [
  {
    name: "an entry in a form named by inputsId and read as an input",
    page: byId,
    change: (rb) => rb.set("cfg", { Name: "web" }),
    after: { V_NAME: "web" },
  },
  {
    name: "an entry in a form named only by its output",
    page: byOutput,
    change: (rb) => rb.set("cfg", { Name: "web" }),
    after: { V_NAME: "web" },
  },
  {
    name: "an entry in a form that a form the step reads takes an output of",
    page: chain,
    change: (rb) => rb.set("base", { Name: "web" }),
    after: { V_NAME: "web-x" },
  },
  {
    name: "an entry in a form that a form the step reads takes an input of",
    page: chainByInput,
    change: (rb) => rb.set("base", { Name: "web" }),
    after: { V_NAME: "web-x" },
  },
  {
    name: "an entry in a form nested in the step",
    page: nested,
    change: (rb) => rb.set("nested", { Name: "web" }),
    after: { V_NAME: "web" },
    // While sign-ins are checked the form takes no entry.
    waits: ["render"],
  },
  {
    name: "an entry in the step's own form",
    page: owned,
    change: (rb) => rb.set("gen", { Name: "web" }),
    after: { V_NAME: "web" },
    waits: ["render"],
  },
  {
    name: "an agent's set_inputs",
    page: byId,
    change: (rb) => rb.agentSets("cfg", { Name: "web" }),
    after: { V_NAME: "web" },
  },
  {
    name: "a reset, another entry and a Submit of a form the step reads",
    page: byId,
    first: (rb) => rb.set("cfg", { Name: "typed" }),
    change: (rb) =>
      Effect.gen(function* () {
        yield* rb.reset("cfg")
        yield* rb.set("cfg", { Name: "other" })
        yield* rb.run("cfg")
      }),
    after: { V_NAME: "other" },
  },
  {
    name: "another step's output, changed by running it again",
    page: madeOutput,
    change: (rb) => Effect.andThen(rb.set("src", { Zone: "z1" }), rb.run("made")),
    after: { V_ZONE: "z1" },
  },
  {
    name: "another step's output, reset",
    page: madeOutput,
    change: (rb) => rb.reset("made"),
    repair: (rb) => rb.run("made"),
    after: { V_ZONE: "z0" },
    blocks: true,
  },
  {
    name: "an output entered by hand",
    page: madeOutput,
    change: (rb) =>
      Effect.andThen(
        rb.engine.enterOutputs({
          ...rb.target("gen"),
          outputs: [{ block: blockId("made"), key: "zone", value: "by-hand" }],
        }),
        settle,
      ),
    after: { V_ZONE: "by-hand" },
  },
  {
    name: "a variable that an envFrom task exports",
    page: madeExport,
    change: (rb) => Effect.andThen(rb.set("src", { Zone: "z1" }), rb.run("made")),
    after: { X_ZONE: "z1" },
  },
  {
    name: "the step's repository",
    page: withRepo,
    change: (rb) => Effect.andThen(rb.set("dirs", { Dir: "two" }), rb.run("repo")),
    after: { REPO_FILES: expect.stringContaining("/two") },
  },
  {
    name: "a sign-in's login after it is changed to another account",
    page: switching,
    change: toSecond,
    after: { CLOUD_TOKEN: "other-second-me" },
  },
  {
    name: "a sign-in's output after it is changed to another account",
    page: switched,
    change: toSecond,
    after: { V_ACCOUNT: "second" },
  },
  {
    name: "a sign-in's login after it signs out and in as someone else",
    page: switching,
    change: (rb) =>
      Effect.gen(function* () {
        yield* rb.act("other", { _tag: "SignOut" })
        world.principal = "them"
        yield* rb.act("other", { _tag: "SignIn", method: "sso", fields: {} })
      }),
    after: { CLOUD_TOKEN: "other-own-them" },
  },
  {
    name: "a role's id that comes from a form",
    page: roled,
    change: (rb) => Effect.andThen(rb.set("who", { Tenant: "t2" }), rb.run("who")),
    after: { TENANT_BILLING: "t2" },
  },
  {
    name: "a Reload that changes a default",
    page: byId,
    change: (rb) => rb.reload({ ...byId, forms: [form("cfg", [["Name", "web"]])] }),
    // A Submit after the reload would put back what was submitted before it.
    repair: (rb, route) => (route === "person" ? rb.set("cfg", { Name: "web" }) : rb.run("cfg")),
    after: { V_NAME: "web" },
    // What an agent reviewed stays as entered, whatever the default becomes.
    agentAfter: { V_NAME: "api" },
    agentAlso: "Blocked",
    reloads: true,
  },
  {
    name: "a Reload that changes a prop of the step",
    page: plain,
    change: (rb) => rb.reload({ ...plain, attributes: 'tag="two"' }),
    after: { V_FIXED: "one" },
    reloads: true,
  },
  {
    name: "a Reload that changes the step's env",
    page: plain,
    change: (rb) => rb.reload({ ...plain, env: { V_FIXED: "two" } }),
    after: { V_FIXED: "two" },
    reloads: true,
  },
  {
    name: "a Reload that changes only text, while a value the step reads still renders",
    page: { ...byId, text: "Words." },
    change: (rb) => rb.reload({ ...byId, text: "Other words." }),
    after: { V_NAME: "api" },
    waits: ["render"],
    routes: ["person", "agent"],
  },
  {
    name: "a Reload that changes only text, after an approval",
    page: { ...byId, text: "Words." },
    change: (rb) => rb.reload({ ...byId, text: "Other words." }),
    after: { V_NAME: "api" },
    routes: ["approval"],
    reloads: true,
  },
]

const expectRefused = (found: unknown, change: Changed, route: Route, name: string) => {
  const answer = found as { readonly _tag: string; readonly reason?: { readonly _tag: string } }
  if (change.reloads === true && route === "approval") {
    expect({ name, answer: answer._tag, ran: world.ran }).toEqual({
      name,
      answer: "UnknownApproval",
      ran: [],
    })
    return
  }
  const saysMore =
    (change.blocks === true &&
      (answer._tag === "Refused" || (route === "approval" && answer._tag === "UnknownApproval"))) ||
    (route === "agent" &&
      (answer.reason?._tag === "NeedsReview" || answer.reason?._tag === change.agentAlso))
  expect({ name, answer: saysMore ? "refused" : answer, ran: world.ran }).toEqual({
    name,
    answer: saysMore ? "refused" : VALUE_CHANGED,
    ran: [],
  })
}

/** A run sent after the refusal, by the same route. */
const again = (rb: Rb, route: Route) =>
  Effect.gen(function* () {
    if (route === "person") return yield* said(rb.engine.runBlock(rb.target("gen")))
    yield* rb.review
    const asked = yield* asAgent(rb.engine.runBlock(rb.target("gen")))
    if (route === "agent") return yield* said(Effect.succeed(asked))
    if (asked._tag !== "AwaitingApproval") return asked as unknown
    return yield* said(
      rb.engine.resolveApproval({ session: rb.session, approval: asked.approval, approve: true }),
    )
  })

/**
 * An approval waits for a render only of the step's own fields: a form that renders again blocks the
 * step and withdraws it, and a step with a form nested in it has no fields of its own.
 */
const routesFor = (wait: Wait, page: Page, routes: ReadonlyArray<Route> = ROUTES) =>
  routes.filter(
    (route) =>
      !(route === "approval" && wait === "render" && (page.nested !== undefined || page.rerenders)),
  )

for (const wait of WAITS)
  describe(`a value that changes while a run waits for a ${wait}`, () => {
    for (const change of CHANGES.filter((each) => each.waits?.includes(wait) ?? true))
      for (const route of routesFor(wait, change.page, change.routes))
        it(`${route}: ${change.name} refuses it`, () => {
          world = newWorld()
          return run(
            shapeOf(wait, route)(change.page),
            route,
            Effect.gen(function* () {
              const rb = yield* openedPage(change.page, shapeOf(wait, route))
              if (change.first !== undefined) yield* change.first(rb, route)
              const { release, running } = yield* pressed(rb, wait, route, change.tenant)
              yield* change.change!(rb, route)
              yield* release
              expectRefused(yield* Fiber.join(running), change, route, change.name)
              if (change.repair !== undefined) yield* change.repair(rb, route)
              yield* settle
              const next = yield* again(rb, route)
              yield* settle
              expect({ next, ran: world.ran.map(({ env }) => env) }).toMatchObject({
                next: { _tag: "Started" },
                ran: [route === "person" ? change.after : (change.agentAfter ?? change.after)],
              })
              if (change.name.includes("prop")) expect(world.ran[0]?.tag).toBe("two")
            }),
          )
        })
  })

describe("an output published while a run waits for a render, that wasn't there at the press", () => {
  const page = madeOutput
  for (const route of ["person", "agent"] as const)
    it(`${route}: refuses it`, () => {
      world = newWorld()
      return run(
        page,
        route,
        Effect.gen(function* () {
          const rb = yield* openedPage(page, (next) => next)
          yield* rb.reset("made")
          const { release, running } = yield* pressed(rb, "render", route)
          yield* rb.run("made")
          yield* release
          const answer = (yield* Fiber.join(running)) as { readonly _tag: string }
          expect({ answer: answer._tag, ran: world.ran }).toEqual({ answer: "Refused", ran: [] })
        }),
      )
    })
})

interface Kept extends Case {
  readonly seen: Readonly<Record<string, unknown>>
  /** Where an approval waits for a render, which the vault opens with `Seed` as it was. */
  readonly approved?: Readonly<Record<string, unknown>>
  readonly waits?: ReadonlyArray<Wait>
  readonly routes?: ReadonlyArray<Route>
  /** Holds the case to having done what it names. */
  readonly happened?: () => unknown
}

const renewed = Effect.gen(function* () {
  const reads = world.envReads
  world.token = "-renewed"
  yield* TestClock.adjust(1_000)
  yield* settle
  expect(world.envReads).toBeGreaterThan(reads)
})

/** An entry, by the run's route, in a form that the step holds. */
const refusedEntry = (block: string) => (rb: Rb, route: Route) =>
  Effect.gen(function* () {
    const send = rb.engine.setValues({ ...rb.target(block), values: { Name: "web" } })
    const { rejected } = yield* route === "agent" ? asAgent(send) : send
    expect(rejected).toEqual({ Name: expect.stringContaining("gen is about to run") })
    yield* settle
  })

const KEPT: ReadonlyArray<Kept> = [
  { name: "nothing changes", page: byId, seen: { V_NAME: "api" } },
  {
    name: "an entry in a form nested in the step is refused",
    page: nested,
    change: refusedEntry("nested"),
    seen: { V_NAME: "api" },
    waits: ["sign-in check"],
  },
  {
    name: "an entry in the step's own form is refused",
    page: owned,
    change: refusedEntry("gen"),
    seen: { V_NAME: "api" },
    waits: ["sign-in check"],
  },
  {
    name: "an entry is changed back before the wait ends",
    page: byId,
    change: (rb, route) =>
      Effect.andThen(
        enters("cfg", { Name: "web" })(rb, route),
        enters("cfg", { Name: "api" })(rb, route),
      ),
    seen: { V_NAME: "api" },
  },
  {
    name: "a form the step reads is reset, which leaves its entries as they are",
    page: byId,
    first: enters("cfg", { Name: "typed" }),
    change: (rb) => rb.reset("cfg"),
    seen: { V_NAME: "typed" },
  },
  {
    name: "a form the step reads is reset and submitted again before the wait ends",
    page: byId,
    change: (rb) => Effect.andThen(rb.reset("cfg"), rb.run("cfg")),
    seen: { V_NAME: "api" },
  },
  {
    name: "another step runs again and gives the same outputs in another order",
    page: fromMade({ V_ZONE: "{{ .outputs.made.zone }}", V_FIXED: "{{ .outputs.made.fixed }}" }),
    change: (rb) => rb.run("made"),
    seen: { V_ZONE: "z0", V_FIXED: "same" },
  },
  {
    name: "an envFrom task runs again and exports the same variables in another order",
    page: madeExport,
    change: (rb) => rb.run("made"),
    seen: { X_ZONE: "z0", X_FIXED: "same" },
  },
  {
    name: "an entry in a form the step doesn't read",
    page: { ...byId, forms: [NAME, form("unread", [["Note", "n0"]])] },
    change: enters("unread", { Note: "n1" }),
    seen: { V_NAME: "api" },
  },
  {
    name: "a sign-in's token is renewed",
    page: switching,
    first: (rb) =>
      Effect.gen(function* () {
        world.lifetime = 500
        yield* rb.act("other", { _tag: "SignOut" })
        yield* rb.act("other", { _tag: "SignIn", method: "sso", fields: {} })
        world.lifetime = 500
      }),
    change: () => renewed,
    seen: { CLOUD_TOKEN: expect.stringMatching(/^other-own-me/) },
  },
  {
    name: "the sign-in's check gives its rows again, with another name",
    page: { ...byId },
    first: () => Effect.sync(() => void (world.ticks = true)),
    change: (rb) => rb.act("cloud", { _tag: "CheckAgain" }),
    seen: { V_NAME: "api" },
    happened: () => expect(world.rows).toBeGreaterThan(0),
  },
  {
    name: "a Reload that changes only text",
    page: { ...byId, text: "Words." },
    change: (rb) => rb.reload({ ...byId, text: "Other words." }),
    waits: ["sign-in check"],
    routes: ["person", "agent"],
    seen: { V_NAME: "api" },
  },
  {
    name: "a default whose render gives another text each time it renders",
    page: {
      forms: [
        form("cfg", [
          ["Key", "k", ["sensitive: true"]],
          ["Name", "{{ random }}-{{ .Key }}", ["sensitive: true"]],
        ]),
      ],
      reads: ["cfg"],
      env: { V_NAME: "{{ .inputs.Name }}" },
      rerenders: true,
    },
    change: (rb) => Effect.andThen(Effect.forkChild(rb.set("vault", password())), settle),
    seen: { V_NAME: expect.stringMatching(/^r\d+-k$/) },
    happened: () => expect(world.random).toBeGreaterThan(1),
  },
  {
    name: "a render ends by itself in a form the step reads",
    page: byId,
    waits: ["render"],
    seen: { V_SHOUT: "S1" },
    approved: { V_SHOUT: "S0" },
  },
  {
    name: "a render ends by itself through a chain of two renders",
    page: {
      slow: [...SLOW, ["Louder", "{{ .Shout | upper }}!"]],
      env: { V_LOUD: "{{ .inputs.Louder }}" },
    },
    waits: ["render"],
    seen: { V_LOUD: "S1!" },
    approved: { V_LOUD: "S0!" },
  },
  {
    name: "a field that nothing the step reads uses, in a chain's form, while something renders",
    page: {
      forms: [
        form("base", [
          ["Name", "api"],
          ["Spare", "p0"],
        ]),
        form("mid", [["Full", "{{ .outputs.base.Name }}-x"]]),
      ],
      reads: ["mid"],
      env: { V_NAME: "{{ .inputs.Full }}" },
    },
    change: enters("base", { Spare: "p1" }),
    seen: { V_NAME: "api-x" },
  },
]

/** A render that ends by itself in the step's own form. */
const OWN_RENDER: Page = {
  own: [
    ["Name", "api"],
    ["Loud", "{{ .Name | upper }}"],
  ],
  env: { V_LOUD: "{{ .inputs.Loud }}" },
}

for (const wait of WAITS)
  describe(`a run that waits for a ${wait} starts with the values of the press`, () => {
    for (const kept of KEPT.filter((each) => each.waits?.includes(wait) ?? true))
      for (const route of routesFor(wait, kept.page, kept.routes))
        it(`${route}: ${kept.name}`, () => {
          world = newWorld()
          return run(
            shapeOf(wait, route)(kept.page),
            route,
            Effect.gen(function* () {
              const rb = yield* openedPage(kept.page, shapeOf(wait, route))
              if (kept.first !== undefined) yield* kept.first(rb, route)
              const { release, running } = yield* pressed(rb, wait, route, kept.tenant)
              if (kept.change !== undefined) yield* kept.change(rb, route)
              yield* release
              const answer = yield* Fiber.join(running)
              yield* settle
              expect({ answer, ran: world.ran.map(({ env }) => env) }).toMatchObject({
                answer: { _tag: "Started" },
                ran: [
                  wait === "render" && route === "approval"
                    ? (kept.approved ?? kept.seen)
                    : kept.seen,
                ],
              })
              kept.happened?.()
            }),
          )
        })
  })

describe("a run that waits for a render of the step's own form", () => {
  for (const route of ["person", "agent"] as const)
    it(`${route}: starts once it ends by itself`, () => {
      world = newWorld()
      return run(
        OWN_RENDER,
        route,
        Effect.gen(function* () {
          const rb = yield* openedPage(OWN_RENDER, (next) => next)
          const gate = yield* Deferred.make<void>()
          world.render = gate
          yield* Effect.forkChild(rb.set("gen", { Name: "web" }))
          yield* settle
          yield* rb.review
          const press = rb.engine.runBlock(rb.target("gen"))
          const running = yield* Effect.forkChild(said(route === "agent" ? asAgent(press) : press))
          yield* settle
          expect(running.pollUnsafe()).toBeUndefined()
          world.render = undefined
          yield* Deferred.succeed(gate, undefined)
          yield* settle
          expect({ answer: yield* Fiber.join(running), ran: world.ran }).toMatchObject({
            answer: { _tag: "Started" },
            ran: [{ env: { V_LOUD: "WEB" } }],
          })
        }),
      )
    })
})

describe("what changed before a question or a request for approval appeared", () => {
  const approve = (rb: Rb, approval: string) =>
    said(
      rb.engine.resolveApproval({
        session: rb.session,
        approval: approval as never,
        approve: true,
      }),
    )

  it("starts an agent's approved run that waited for a render before it asked for approval", () => {
    world = newWorld()
    return run(
      byId,
      "approval",
      Effect.gen(function* () {
        const rb = yield* openedPage(byId, (next) => next)
        const release = yield* hold(rb, "render", "person")
        yield* rb.review
        const running = yield* Effect.forkChild(asAgent(rb.engine.runBlock(rb.target("gen"))))
        yield* settle
        expect(running.pollUnsafe()).toBeUndefined()
        yield* rb.agentSets("cfg", { Name: "web" })
        yield* release
        const asked = yield* Fiber.join(running)
        if (asked._tag !== "AwaitingApproval")
          return yield* Effect.die(`not asked: ${JSON.stringify(asked)}`)
        const answer = yield* approve(rb, asked.approval)
        yield* settle
        expect({ answer, ran: world.ran.map(({ env }) => env) }).toMatchObject({
          answer: { _tag: "Started" },
          ran: [{ V_NAME: "web" }],
        })
      }),
    )
  })

  const asking: Page = { ...byId, asks: true }
  for (const wait of WAITS)
    it(`takes the answer to a question that appeared after a ${wait} as the moment that counts`, () => {
      world = newWorld()
      return run(
        asking,
        "person",
        Effect.gen(function* () {
          const rb = yield* openedPage(asking, (next) => next)
          const release = yield* hold(rb, wait, "person")
          const running = yield* Effect.forkChild(rb.engine.runBlock(rb.target("gen")))
          yield* settle
          expect(running.pollUnsafe()).toBeUndefined()
          yield* rb.set("cfg", { Name: "web" })
          yield* release
          expect((yield* Fiber.join(running))._tag).toBe("Asked")
          const answer = yield* said(
            rb.engine.runBlock({
              ...rb.target("gen"),
              answer: { subject: "it", choice: "go" },
            }),
          )
          yield* settle
          expect({ answer, ran: world.ran.map(({ env }) => env) }).toMatchObject({
            answer: { _tag: "Started" },
            ran: [{ V_NAME: "web" }],
          })
        }),
      )
    })
})

describe("what is kept of a sensitive value while a run waits", () => {
  const page: Page = {
    forms: [form("cfg", [["Name", undefined, ["sensitive: true"]]])],
    reads: ["cfg"],
    env: { V_NAME: "{{ .inputs.Name }}" },
  }
  for (const wait of WAITS)
    for (const route of ROUTES)
      it(`${route}: is in no event and no log line after a ${wait} and a refusal`, () => {
        world = newWorld()
        return run(
          shapeOf(wait, route)(page),
          route,
          Effect.gen(function* () {
            const rb = yield* openedPage(page, shapeOf(wait, route))
            yield* rb.set("cfg", { Name: "kept-SECRET-before" })
            const { release, running } = yield* pressed(rb, wait, route)
            yield* rb.set("cfg", { Name: "kept-SECRET-after" })
            yield* release
            const answer = yield* Fiber.join(running)
            const events = yield* rb.engine.readEvents({ session: rb.session, timeoutMillis: 0 })
            const kept = [JSON.stringify(events), JSON.stringify(answer), ...world.logs]
            const reviews =
              route === "agent" &&
              (answer as { readonly reason?: { readonly _tag: string } }).reason?._tag ===
                "NeedsReview"
            expect({
              answer: reviews ? VALUE_CHANGED : answer,
              ran: world.ran.length,
              leaked: kept.filter((text) => text.includes("kept-SECRET")),
            }).toEqual({ answer: VALUE_CHANGED, ran: 0, leaked: [] })
          }),
        )
      })
})

describe("changes nobody submitted, in a form a waiting run reads", () => {
  const FRESH = form("fresh", [["Zone", "z0"]])
  const itself: Page = {
    neverSubmitted: "fresh",
    forms: [FRESH],
    reads: ["fresh"],
    env: { V_ZONE: "{{ .inputs.Zone }}" },
  }
  /** An agent may only ask for a step whose own forms are submitted. */
  const throughDefault: Page = {
    neverSubmitted: "fresh",
    forms: [FRESH, form("via", [["Via", "{{ .inputs.Zone }}"]], ' inputsId="fresh"')],
    reads: ["via"],
    env: { V_ZONE: "{{ .inputs.Via }}" },
  }
  const zones = () => world.ran.map(({ env }) => env["V_ZONE"])

  for (const [wait, route, page] of [
    ["sign-in check", "person", itself],
    ["sign-in check", "person", throughDefault],
    ["render", "person", itself],
    ["sign-in check", "approval", throughDefault],
    ["render", "approval", throughDefault],
  ] as const)
    it(`don't refuse it when they come after the press: ${wait}, ${route}, reads ${page.reads?.join()}`, () => {
      const shape = shapeOf(wait, route)
      return run(
        shape(page),
        route,
        Effect.gen(function* () {
          const rb = yield* openedPage(shape(page), shape)
          const { release, running } = yield* pressed(rb, wait, route)
          yield* rb.set("fresh", { Zone: "z1" })
          yield* release
          expect(yield* Fiber.join(running)).toEqual({ _tag: "Started" })
          yield* settle
          expect(zones()).toEqual(["z0"])
        }),
      )
    })

  it("keep an agent's request from starting when they come before Approve", () =>
    run(
      throughDefault,
      "approval",
      Effect.gen(function* () {
        const rb = yield* openedPage(throughDefault, (page) => page)
        yield* rb.review
        const asked = yield* asAgent(rb.engine.runBlock(rb.target("gen")))
        if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
        yield* rb.set("fresh", { Zone: "z1" })
        const answer = yield* said(
          rb.engine.resolveApproval({
            session: rb.session,
            approval: asked.approval,
            approve: true,
          }),
        )
        yield* settle
        expect(answer).not.toEqual({ _tag: "Started" })
        expect(zones()).toEqual([])
      }),
    ))
})
