import { describe, expect, it, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { inspect } from "node:util"
import {
  Cause,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Queue,
  Redacted,
  Result,
  Schema,
  SchemaGetter,
  SchemaIssue,
  SchemaRepresentation,
  Scope,
  Stream,
  SubscriptionRef,
  Tracer,
} from "effect"
import { FetchHttpClient, HttpEffect } from "effect/http"
import { type Rpc, RpcClient, RpcSchema, RpcSerialization, RpcServer } from "effect/rpc"
import {
  BlockId,
  CredentialError,
  defineCredential,
  defineDisplay,
  defineForm,
  defineTask,
  type OutputDecls,
  PropError,
  type TaskError,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import type { ProviderConfig, ProviderInfo } from "../credential/provider.ts"
import * as configErrorModule from "../document/configError.ts"
import { MAX_ERRORS } from "../document/configError.ts"
import { MAX_INLINE_MARKS, MAX_LIST_ITEMS } from "../document/markdownWork.ts"
import { MAX_NESTING } from "../document/mdx.ts"
import { CliInstaller } from "../domain/system/cliInstaller.ts"
import { PathPicker } from "../domain/system/pathPicker.ts"
import { FirstLaunch } from "../domain/system/firstLaunch.ts"
import { RemoteRunbooks } from "../domain/system/remoteRunbooks.ts"
import {
  CliInstallError,
  MarkdownNotPreviewed,
  PickPathError,
  PreviewFailed,
  RemoteSourceError,
} from "../errors/index.ts"
import { PreviewParser, type PreviewParserShape } from "../services/PreviewParser.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, asTask, statusOf } from "../test-utils/views.ts"
import { Engine, type LiveEnvironment } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"
import {
  AgentAccessMiddleware,
  ApprovalId,
  Caller,
  CallerMiddleware,
  DocumentView,
  type EngineClient,
  type EngineCommand,
  type EngineServed,
  EngineProtocol,
  type BlockView,
  type EventEnvelope,
  Forbidden,
  LIMITS,
  type LoginPathState,
  NextFilesVersion,
  PERSON_ONLY,
  PersonOnlyMiddleware,
  SessionId,
  SessionName,
  type SessionView,
  type SettingsChange,
  type ShownView,
  TickKey,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const STREAM_BUFFER = 16
const blockId = Schema.decodeSync(BlockId)
const sessionId = Schema.decodeSync(SessionId)
const sessionName = Schema.decodeSync(SessionName)

type Script = () => Stream.Stream<TaskEvent<string>, TaskError>

const Found = Schema.Struct({
  count: Schema.FiniteFromString,
  note: Schema.optionalKey(Schema.String),
})

const NOTE_OVERHEAD = JSON.stringify({ count: "6", note: "" }).length

const finding = (count: number, note?: string): TaskEvent<never, typeof Found.Type> => ({
  _tag: "Findings",
  findings: note === undefined ? { count } : { count, note },
})

const FINDERS: Readonly<
  Record<string, () => Stream.Stream<TaskEvent<never, typeof Found.Type>, TaskError>>
> = {
  twice: () => Stream.make(finding(1), finding(2)),
  fails: () =>
    Stream.concat(
      Stream.make(finding(3)),
      Stream.fail(new TaskFailed({ message: "the check failed" })),
    ),
  hangs: () =>
    Stream.concat(
      Stream.make(finding(4), { _tag: "Log", stream: "stdout", line: "found 4" } as const),
      Stream.never,
    ),
  fits: () => Stream.make(finding(6, "x".repeat(LIMITS.maxFindingsChars - NOTE_OVERHEAD))),
  large: () => Stream.make(finding(5, "x".repeat(LIMITS.maxFindingsChars - NOTE_OVERHEAD + 1))),
  infinite: () => Stream.make(finding(Number.POSITIVE_INFINITY)),
  thenLarge: () => Stream.make(finding(7), finding(8, "x".repeat(LIMITS.maxFindingsChars))),
  counts: (() => {
    let runs = 0
    return () => {
      runs += 1
      return runs <= 2 ? Stream.make(finding(runs)) : Stream.empty
    }
  })(),
}

const registryWith = (scripts: Readonly<Record<string, Script>>) => {
  const blocks = {
    ...TOY_REGISTRY,
    Run: defineTask({
      ...TOY_REGISTRY.Run,
      outputs: (p) =>
        Object.fromEntries(
          (p.outputs ?? []).map((key) => [key, { sensitive: key.startsWith("secret") }]),
        ),
      run: (p) => scripts[p.command ?? ""]?.() ?? Stream.empty,
    }),
    CloudLogin: defineCredential({
      ...TOY_REGISTRY.CloudLogin,
      instruction: (p) => [
        { kind: "text", markdown: `Sign in to the account ${p.account ?? "you use"}.` },
        { kind: "link", label: "The cloud's console", url: "https://console.example.com/" },
      ],
    }),
    Finds: defineTask({
      ...TOY_REGISTRY.Run,
      name: "Finds",
      findings: Found,
      run: (p) => FINDERS[p.command ?? ""]?.() ?? Stream.empty,
    }),
    FindsAgain: defineTask({
      ...TOY_REGISTRY.Run,
      name: "FindsAgain",
      findings: Found,
      run: (_p, { findings }) =>
        Stream.make(finding(9), {
          _tag: "Log",
          stream: "stdout",
          line: `before: ${JSON.stringify(findings)}`,
        } as const),
    }),
    FindsUndeclared: defineTask({
      ...TOY_REGISTRY.Run,
      name: "FindsUndeclared",
      run: () =>
        Stream.make({ _tag: "Findings", findings: { count: "1" } } as unknown as TaskEvent<never>),
    }),
    FindsNumber: defineTask({
      ...TOY_REGISTRY.Run,
      name: "FindsNumber",
      findings: Schema.Struct({ count: Schema.Number }),
      run: () => Stream.make({ _tag: "Findings", findings: { count: Number.NaN } } as const),
    }),
    FindsBigInt: defineTask({
      ...TOY_REGISTRY.Run,
      name: "FindsBigInt",
      findings: Schema.Struct({ count: Schema.BigInt }) as unknown as Schema.Codec<
        { readonly count: bigint },
        Schema.Json
      >,
      run: () => Stream.make({ _tag: "Findings", findings: { count: 1n } } as const),
    }),
    Probe: defineTask({
      ...TOY_REGISTRY.Run,
      name: "Probe",
      labels: () => ({ run: "Probe", running: "Probing", again: "Probe again", size: "default" }),
    }),
    Deploys: defineTask({
      ...TOY_REGISTRY.Run,
      name: "Deploys",
      fields: () =>
        Effect.succeed(
          toyFormSpec([
            { name: "target", type: "string" },
            { name: "token", type: "string", sensitive: true },
          ]),
        ),
      labels: (_p, values) => ({
        run: `Deploy (${Array.from(values, ([name, value]) => `${name}=${JSON.stringify(Redacted.value(value))}`).join(", ")})`,
        running: "Deploying",
      }),
    }),
    Ships: defineTask({
      ...TOY_REGISTRY.Run,
      name: "Ships",
      fields: () =>
        Effect.succeed(
          toyFormSpec([
            { name: "key", type: "string", default: "{{ .outputs.greet.secret_token }}" },
            { name: "note", type: "string", default: "{{ .outputs.greet.greeting }}!" },
          ]),
        ),
      labels: (_p, values) => ({
        run: `Ship (${Array.from(values, ([name, value]) => `${name}=${JSON.stringify(Redacted.value(value))}`).join(", ")})`,
        running: "Shipping",
      }),
    }),
    Opens: defineTask({
      name: "Opens",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({ provider: Schema.optionalKey(Schema.Literals(["github", "gitlab"])) }),
      children: { kind: "none" },
      references: {},
      effects: [],
      outputs: (): OutputDecls<string> => ({}),
      run: () => Stream.empty,
      instruction: () => [],
      labels: (p) =>
        p.provider === "gitlab"
          ? { run: "Create Merge Request", running: "Creating Merge Request" }
          : { run: "Create Pull Request", running: "Creating Pull Request" },
    }),
    Tells: defineTask({ ...TOY_REGISTRY.Run, name: "Tells", messages: { success: "doneMessage" } }),
    Pictured: defineTask({ ...TOY_REGISTRY.Run, name: "Pictured", icon: "square-terminal" }),
    Wrap: defineTask({ ...TOY_REGISTRY.Run, name: "Wrap", finishesSession: true }),
    Folds: defineTask({ ...TOY_REGISTRY.Run, name: "Folds", folds: ["form", "outputs", "form"] }),
    FoldsNone: defineTask({ ...TOY_REGISTRY.Run, name: "FoldsNone", folds: [] }),
    Seeds: defineTask({
      ...TOY_REGISTRY.Run,
      name: "Seeds",
      question: {
        choices: [
          { key: "keep", label: "Keep", does: "It keeps the folder." },
          { key: "seed", label: "Create default branch", personOnly: true, effects: ["push"] },
        ],
        ask: () => Effect.succeed(Option.none()),
      },
    }),
    Says: defineTask({
      name: "Says",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({}),
      children: { kind: "none" },
      references: {},
      effects: [],
      outputs: (): OutputDecls<string> => ({}),
      run: () => Stream.empty,
      instruction: (_p, reads) => [
        {
          kind: "text",
          markdown: Array.from(
            reads.values,
            ([name, value]) => `${name}=${JSON.stringify(value)}`,
          ).join(" "),
        },
      ],
    }),
    Writes: defineTask({
      name: "Writes",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({ markdown: Schema.String }),
      children: { kind: "none" },
      references: {},
      effects: [],
      outputs: (): OutputDecls<string> => ({}),
      run: () => Stream.empty,
      instruction: (p) => [{ kind: "text", markdown: p.markdown }],
    }),
    Gauge: defineDisplay({
      name: "Gauge",
      since: "0.1.0",
      class: "display",
      props: Schema.Struct({ count: Schema.NumberFromString }),
      children: { kind: "none" },
      references: {},
    }),
    OneWay: defineTask({
      name: "OneWay",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({
        value: Schema.String.pipe(
          Schema.decodeTo(Schema.String, {
            decode: SchemaGetter.passthrough(),
            encode: SchemaGetter.forbiddenEncoding,
          }),
        ),
      }),
      children: { kind: "none" },
      references: {},
      effects: [],
      outputs: (): OutputDecls<string> => ({}),
      run: () => Stream.empty,
      instruction: () => [],
    }),
    Dated: defineDisplay({
      name: "Dated",
      since: "0.1.0",
      class: "display",
      props: Schema.Struct({
        at: Schema.Unknown.pipe(
          Schema.decodeTo(Schema.String, {
            decode: SchemaGetter.transform(String),
            encode: SchemaGetter.transform(() => new Date(0)),
          }),
        ),
      }),
      children: { kind: "none" },
      references: {},
    }),
    ManyBad: defineForm({
      name: "ManyBad",
      since: "0.1.0",
      class: "form",
      props: Schema.Struct({ count: Schema.Number, file: Schema.optionalKey(Schema.String) }),
      children: { kind: "none" },
      references: {},
      outputs: () => ({}),
      fields: ({ count, file = "form.yml" }) =>
        Effect.fail([
          new PropError({
            prop: "path",
            message: "Problem 1",
            at: { file, line: 1, column: 1 },
          }),
          ...Array.from(
            { length: count - 1 },
            (_, index) =>
              new PropError({
                prop: "path",
                message: `Problem ${index + 2}`,
                at: { file, line: index + 2, column: 1 },
              }),
          ),
        ]),
    }),
    BadForm: defineForm({
      name: "BadForm",
      since: "0.1.0",
      class: "form",
      props: Schema.Struct({}),
      children: { kind: "none" },
      references: {},
      outputs: () => ({}),
      fields: () =>
        Effect.fail([
          new PropError({ prop: "path", message: "There is no boilerplate.yml at ./gone." }),
        ]),
    }),
  }
  return {
    ...blocks,
    Bash: { ...TOY_REGISTRY.Bash, of: blocks.Run },
    Prober: { name: "Prober", since: "0.1.0", of: blocks.Probe, locked: { shell: "sh" } },
    OpensOnGitLab: {
      name: "OpensOnGitLab",
      since: "0.1.0",
      of: blocks.Opens,
      locked: { provider: "gitlab" },
    },
    Teller: { name: "Teller", since: "0.1.0", of: blocks.Tells, locked: { shell: "sh" } },
    PicturedAlias: {
      name: "PicturedAlias",
      since: "0.1.0",
      of: blocks.Pictured,
      locked: { shell: "sh" },
    },
    Wrapper: { name: "Wrapper", since: "0.1.0", of: blocks.Wrap, locked: { shell: "sh" } },
    Folder: { name: "Folder", since: "0.1.0", of: blocks.Folds, locked: { shell: "sh" } },
    Seeder: { name: "Seeder", since: "0.1.0", of: blocks.Seeds, locked: { shell: "sh" } },
  }
}

const CLOUD_INFO: ProviderInfo = {
  methods: [
    {
      name: "keys",
      label: "Access keys",
      fields: [
        { name: "accessKey", label: "Access key", required: true, secret: false },
        { name: "secretKey", label: "Secret key", required: true, secret: true },
      ],
    },
  ],
  levels: [],
  sources: [],
  requirements: [],
  names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "account", "token"],
}

const cloud = (signedInWith: Array<Readonly<Record<string, Redacted.Redacted<string>>>>) => ({
  cloud: (_config: ProviderConfig) => ({
    info: CLOUD_INFO,
    signIn: (_method: string, fields: Readonly<Record<string, Redacted.Redacted<string>>>) => {
      signedInWith.push(fields)
      return Stream.make({
        _tag: "SignedIn" as const,
        identity: { principal: "ada", kind: "user" as const, method: "keys", targets: {} },
      })
    },
    env: Effect.succeed({
      values: [
        {
          name: "account",
          value: Redacted.make("111"),
          sensitive: false,
          to: ["output" as const],
          file: false,
        },
        {
          name: "token",
          value: Redacted.make("tok-SECRET"),
          sensitive: true,
          to: ["output" as const],
          file: false,
        },
      ],
      expiresAt: Option.none(),
    }),
  }),
})

interface Harness {
  readonly runbook: string
  readonly scripts?: Readonly<Record<string, Script>>
  readonly signedInWith?: Array<Readonly<Record<string, Redacted.Redacted<string>>>>
  readonly settings?: SettingsChange
  readonly liveEnvironment?: LiveEnvironment
  readonly previewParser?: PreviewParserShape
}

const AGENTS_ALLOWED: SettingsChange = { agentAccess: true }

const served = ({
  runbook,
  scripts = {},
  signedInWith = [],
  settings = {},
  liveEnvironment,
  previewParser,
}: Harness) =>
  EngineHandlers.pipe(
    Layer.provideMerge(
      Engine.layer({
        registry: registryWith(scripts),
        appVersion: "0.31.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: {},
        ...(liveEnvironment === undefined ? {} : { liveEnvironment }),
      }),
    ),
    Layer.provideMerge(testSettingsStore(settings)),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provide(testCredentialProviders(cloud(signedInWith), [])),
    Layer.provide(testSessionStore()),
    Layer.provide(makeTestFileSystem({ [RUNBOOK]: runbook })),
    (engine) =>
      previewParser === undefined
        ? engine
        : Layer.provide(engine, Layer.succeed(PreviewParser, previewParser)),
  )

const withClients = <A, E>(
  harness: Harness,
  use: (clients: {
    readonly person: EngineClient
    readonly agent: EngineClient
  }) => Effect.Effect<A, E, Scope.Scope>,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const person = yield* makeInProcessClient("person")
      const agent = yield* makeInProcessClient("agent")
      return yield* use({ person, agent })
    }).pipe(Effect.scoped, Effect.provide(served(harness))),
  )

const opened = (client: EngineClient) =>
  Effect.gen(function* () {
    const result = yield* client.OpenSession({ path: RUNBOOK })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    return result.session
  })

const subscribed = <A, E>(
  subscribe: Effect.Effect<Queue.Dequeue<A, E | Cause.Done>, never, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const queue = yield* subscribe
    const first = yield* Queue.take(queue)
    return Effect.map(Stream.runCollect(Stream.fromQueue(queue)), (rest) => [first, ...rest])
  })

/** Until it hears one, the watch may not be open yet, so this sends `find` until it does. */
const windowWatch = (person: EngineClient) =>
  Effect.gen(function* () {
    const watched = yield* person.WatchWindowCommands(undefined, { asQueue: true })
    let heard = Option.none<unknown>()
    while (Option.isNone(heard)) {
      yield* person.SendWindowCommand({ command: "find" })
      heard = yield* Queue.take(watched).pipe(Effect.timeoutOption(Duration.seconds(1)))
    }
    return watched
  })

const appWatch = (person: EngineClient) =>
  Effect.gen(function* () {
    const watched = yield* person.WatchAppCommands(undefined, { asQueue: true })
    let heard = Option.none<unknown>()
    while (Option.isNone(heard)) {
      yield* person.SendAppCommand({ command: "openRunbook" })
      heard = yield* Queue.take(watched).pipe(Effect.timeoutOption(Duration.seconds(1)))
    }
    return watched
  })

const redactedIn = (schema: Schema.Top): ReadonlyArray<string> => {
  const found: Array<string> = []
  const seen = new Set<object>()
  const walk = (node: unknown, path: string): void => {
    if (typeof node !== "object" || node === null || seen.has(node)) return
    seen.add(node)
    if ("id" in node && node.id === "effect/schema/Redacted") found.push(path)
    for (const [key, inner] of Object.entries(node)) walk(inner, `${path}.${key}`)
  }
  walk(SchemaRepresentation.toRepresentation(schema.ast), "")
  return found
}

const defectOf = <A, E>(exit: Exit.Exit<A, E>): unknown =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined

const FORM = [
  '<Form id="config">',
  "```yaml",
  "- name: region",
  "  type: string",
  "  default: us-east-1",
  "- name: password",
  "  type: string",
  "  sensitive: true",
  "```",
  "</Form>",
].join("\n")

const RUNBOOK_TEXT = [
  FORM,
  '<Run id="greet" command="greet" outputs={["greeting", "secret_token"]} />',
  '<Run id="hang" command="hang" />',
  '<CloudLogin id="cloud" detect={false} />',
].join("\n\n")

const greet: Script = () =>
  Stream.make(
    { _tag: "Log", stream: "stdout", line: "hello" },
    { _tag: "Log", stream: "stderr", line: "warn" },
    { _tag: "Output", key: "greeting", value: "hi" },
    { _tag: "Output", key: "secret_token", value: "s3cr3t-value" },
  )

const hang: Script = () => Stream.never

describe("the in-process transport", () => {
  it("opens, lists, shows and closes sessions, and answers a fault as a typed error", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        expect(view.trust.trusted).toBe(false)
        expect(view.blocks.map((b) => b.block)).toEqual(
          ["config", "greet", "hang", "cloud"].map((id) => blockId(id)),
        )
        expect(yield* person.ListSessions()).toEqual([
          { session: view.session, name: view.name, path: RUNBOOK, blocks: 4, openedBy: "person" },
        ])
        expect(yield* person.GetSession({ session: view.session })).toEqual(view)

        const missing = yield* Effect.flip(person.OpenSession({ path: "/rb/missing.mdx" }))
        expect(missing).toMatchObject({ _tag: "RunbookUnreadable", path: "/rb/missing.mdx" })

        yield* person.CloseSession({ session: view.session })
        expect(yield* person.ListSessions()).toEqual([])
        expect(yield* Effect.flip(person.GetSession({ session: view.session }))).toMatchObject({
          _tag: "UnknownSession",
          session: view.session,
        })
      }),
    )
  })

  it("gives a runbook's heading as its title in the list, the session and the document", async () => {
    await withClients({ runbook: `# Ship it\n\n${RUNBOOK_TEXT}` }, ({ person }) =>
      Effect.gen(function* () {
        const { session } = yield* opened(person)
        const listed = yield* person.ListSessions()
        expect(listed.map((summary) => summary.title)).toEqual(["Ship it"])
        expect((yield* person.GetSession({ session })).title).toBe("Ship it")
        expect((yield* person.GetDocument({ session })).title).toBe("Ship it")
      }),
    )
  })

  it("reloads no files of a block that shows none changed on disk, and names a block the session lacks", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const { session } = view
        const { hash } = yield* person.GetDocument({ session })
        expect(yield* person.ReloadFiles({ session, block: blockId("greet"), hash })).toEqual({
          _tag: "NotShown",
        })
        const gone = yield* Effect.flip(
          person.ReloadFiles({ session, block: blockId("gone"), hash }),
        )
        expect(gone).toMatchObject({ _tag: "UnknownBlock", session, block: "gone" })
        expect(yield* person.GetSession({ session })).toEqual(view)
      }),
    )
  })

  it("reads a block's script files for a person and an agent alike, from the document the session holds, and names a block it lacks", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const { session } = view
        const { hash } = yield* person.GetDocument({ session })
        for (const client of [person, agent]) {
          expect(yield* client.GetScriptFiles({ session, block: blockId("greet") })).toEqual({
            document: hash,
            files: [],
          })
          const gone = yield* Effect.flip(
            client.GetScriptFiles({ session, block: blockId("gone") }),
          )
          expect(gone).toMatchObject({ _tag: "UnknownBlock", session, block: "gone" })
        }
        const closed = sessionId("00000000-0000-7000-8000-0000000000ff")
        expect(
          yield* Effect.flip(person.GetScriptFiles({ session: closed, block: blockId("greet") })),
        ).toMatchObject({ _tag: "UnknownSession", session: closed })
        expect(yield* person.GetSession({ session })).toEqual(view)
      }),
    )
  })

  it("refuses an agent's reload of a block's files, which only a person chooses", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const { session } = view
        const { hash } = yield* person.GetDocument({ session })
        for (const block of [blockId("greet"), blockId("gone")])
          expect(yield* Effect.flip(agent.ReloadFiles({ session, block, hash }))).toMatchObject({
            _tag: "Forbidden",
            command: "ReloadFiles",
            origin: "agent",
            reason: "personOnly",
          })
        expect(yield* person.GetSession({ session })).toEqual(view)
      }),
    )
  })

  it("answers a runbook it refuses with its errors, as a result", async () => {
    await withClients({ runbook: "<Nope />" }, ({ person }) =>
      Effect.gen(function* () {
        const result = yield* person.OpenSession({ path: RUNBOOK })
        expect(result._tag).toBe("Invalid")
      }),
    )
  })

  it("opens a session that reloads its runbook, keeping its trust, only for a person", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        for (const watch of ["runbook", "runbookAndFiles"] as const)
          expect(yield* Effect.flip(agent.OpenSession({ path: RUNBOOK, watch }))).toMatchObject({
            _tag: "Forbidden",
            command: "OpenSession",
            origin: "agent",
            reason: "watchReloads",
          })
        expect(yield* person.ListSessions()).toEqual([])
        for (const watch of ["off", "notice"] as const)
          expect((yield* agent.OpenSession({ path: RUNBOOK, watch }))._tag).toBe("Opened")
        expect((yield* person.OpenSession({ path: RUNBOOK, watch: "runbookAndFiles" }))._tag).toBe(
          "Opened",
        )
      }),
    )
  })

  it("lists who opened each session, as its OpenSession's caller was", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const persons = yield* opened(person)
        const agents = yield* opened(agent)
        const openers = Effect.map(person.ListSessions(), (all) =>
          all.map(({ session, openedBy }) => [session, openedBy]),
        )
        expect(yield* openers).toEqual([
          [persons.session, "person"],
          [agents.session, "agent"],
        ])
        expect((yield* agent.ListSessions()).map(({ openedBy }) => openedBy)).toEqual([
          "person",
          "agent",
        ])
        yield* person.CloseSession({ session: persons.session })
        const again = yield* opened(person)
        expect(yield* openers).toEqual([
          [agents.session, "agent"],
          [again.session, "person"],
        ])
      }),
    )
  })

  it("lets an agent close a session an agent opened, and no other; a person closes either", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const persons = yield* opened(person)
        const agents = yield* opened(agent)
        const sessions = Effect.map(person.ListSessions(), (all) => all.map((s) => s.session))
        expect(yield* Effect.flip(agent.CloseSession({ session: persons.session }))).toEqual(
          new Forbidden({ command: "CloseSession", origin: "agent", reason: "openedByPerson" }),
        )
        expect(yield* sessions).toEqual([persons.session, agents.session])
        yield* agent.CloseSession({ session: agents.session })
        expect(yield* sessions).toEqual([persons.session])
        const again = yield* opened(agent)
        yield* person.CloseSession({ session: again.session })
        yield* person.CloseSession({ session: persons.session })
        expect(yield* sessions).toEqual([])
      }),
    )
  })

  it("runs a block, streams its events, and pages its log", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, scripts: { greet } }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const target = { session: view.session, block: blockId("greet") }
        const recording = yield* subscribed(
          person.Events({ session: view.session }, { asQueue: true }),
        )
        expect(yield* person.RunBlock(target)).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [{ _tag: "Untrusted" }] },
        })
        expect(
          yield* person.TrustSession({ session: view.session, hash: view.trust.hash }),
        ).toEqual({ _tag: "Trusted" })
        const started = yield* person.RunBlock(target)
        if (started._tag !== "Started") throw new Error(`not started: ${started._tag}`)
        const done = yield* person.WaitForBlock({ ...target, timeoutMillis: 5000 })
        expect(done.timedOut).toBe(false)
        expect(statusOf(done.block)).toEqual({ _tag: "Done", outcome: "success" })

        const page = asTask(yield* person.GetBlock({ ...target, logOffset: 1, logLimit: 1 }))
        expect(page.log).toEqual({
          run: started.run,
          offset: 1,
          total: 2,
          lines: [{ stream: "stderr", text: "warn", at: expect.anything() }],
        })
        const shown = {
          greeting: { _tag: "Shown", value: "hi" },
          secret_token: { _tag: "Hidden" },
        } as const
        expect(page.outputs).toEqual(shown)
        expect(yield* person.GetOutputs({ session: view.session })).toEqual({ greet: shown })

        yield* person.ResetBlock(target)
        expect(statusOf(yield* person.GetBlock(target))).toEqual({ _tag: "Idle" })

        yield* person.CloseSession({ session: view.session })
        const events = yield* recording
        const tags = events.map(({ event }) => event._tag)
        expect(tags).toContain("TrustChanged")
        expect(tags).toContain("LogLines")
        expect(tags).toContain("OutputsPublished")
        expect(tags).toContain("OutputsWithdrawn")
        expect(tags.at(-1)).toBe("SessionClosed")
        expect(events.map(({ sequence }) => sequence)).toEqual(events.map((_, i) => i))
        expect(events.every((e) => e.session === view.session)).toBe(true)
      }),
    )
  })

  it("cancels a run, and names the block or class a command does not apply to", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, scripts: { hang } }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const on = (block: string) => ({ session: view.session, block: blockId(block) })
        yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
        expect((yield* person.RunBlock(on("hang")))._tag).toBe("Started")
        expect(yield* person.CancelBlock(on("hang"))).toBe("cancelled")
        expect(yield* person.CancelBlock(on("hang"))).toBe("notRunning")

        expect(yield* Effect.flip(person.GetBlock(on("nope")))).toMatchObject({
          _tag: "UnknownBlock",
          block: "nope",
        })
        expect(yield* Effect.flip(person.CancelBlock(on("config")))).toMatchObject({
          _tag: "WrongClass",
          class: "form",
          expected: ["task"],
        })
      }),
    )
  })

  it("carries a failed run's error and an unavailable credential's error as the values they are", async () => {
    const fail: Script = () => Stream.fail(new TaskFailed({ message: "exit 2", exitCode: 2 }))
    await withClients(
      { runbook: '<Run id="bad" command="fail" />\n\n<GitLogin id="git" />', scripts: { fail } },
      ({ person }) =>
        Effect.gen(function* () {
          const view = yield* opened(person)
          const on = (block: string) => ({ session: view.session, block: blockId(block) })
          yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
          yield* person.RunBlock(on("bad"))
          const failed = (yield* person.WaitForBlock({ ...on("bad"), timeoutMillis: 5000 })).block
          expect(statusOf(failed)).toEqual({
            _tag: "Failed",
            error: new TaskFailed({ message: "exit 2", exitCode: 2 }),
          })
          const git = asCredential(
            (yield* person.WaitForBlock({ ...on("git"), timeoutMillis: 5000 })).block,
          )
          expect(git.credential).toMatchObject({ _tag: "Unavailable" })
          expect(git.credential?._tag === "Unavailable" && git.credential.error).toBeInstanceOf(
            CredentialError,
          )
        }),
    )
  })

  it("enters and confirms values, counting an agent's as reviewed, and shows a sensitive one hidden", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(agent)
        const config = { session: view.session, block: blockId("config") }
        const set = yield* agent.SetValues({
          ...config,
          values: { password: "hunter2", nope: "x" },
        })
        expect(set.rejected).toHaveProperty("nope")
        expect(set.unreviewed).toEqual(["region"])
        const fields = yield* agent.ConfirmValues(config)
        expect(fields.map((f) => [f.name, f.reviewed])).toEqual([
          ["region", true],
          ["password", true],
        ])
        expect(fields.find((f) => f.name === "password")?.value).toEqual({ _tag: "Hidden" })
        expect(JSON.stringify(yield* agent.GetBlock(config))).not.toContain("hunter2")
      }),
    )
  })

  it("signs in with a secret that crosses one way, in, and shows the credential's secret output hidden", async () => {
    const signedInWith: Array<Readonly<Record<string, Redacted.Redacted<string>>>> = []
    await withClients({ runbook: RUNBOOK_TEXT, signedInWith }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const cloudBlock = { session: view.session, block: blockId("cloud") }
        const recording = yield* subscribed(
          person.Events({ session: view.session }, { asQueue: true }),
        )
        yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
        const signedOut = yield* person.WaitForBlock({ ...cloudBlock, timeoutMillis: 5000 })
        expect(asCredential(signedOut.block).credential?._tag).toBe("SignedOut")

        const fields = { accessKey: Redacted.make("AKIA-ID"), secretKey: Redacted.make("hunter2") }
        expect(
          yield* person.ActOnCredential({
            ...cloudBlock,
            action: { _tag: "SignIn", method: "keys", fields },
          }),
        ).toEqual({ _tag: "Accepted" })
        const ready = yield* person.WaitForBlock({ ...cloudBlock, timeoutMillis: 5000 })
        expect(asCredential(ready.block).credential?._tag).toBe("Ready")
        const outputs = yield* person.GetOutputs({ session: view.session })
        expect(outputs.cloud).toEqual({
          account: { _tag: "Shown", value: "111" },
          token: { _tag: "Hidden" },
        })

        yield* person.CloseSession({ session: view.session })
        const events = yield* recording
        const seen = JSON.stringify([events, ready, outputs])
        expect(seen).not.toContain("hunter2")
        expect(seen).not.toContain("tok-SECRET")
      }),
    )
    expect(signedInWith).toHaveLength(1)
    const [fields] = signedInWith
    expect(Redacted.isRedacted(fields?.secretKey)).toBe(true)
    expect(fields?.secretKey === undefined ? "" : Redacted.value(fields.secretKey)).toBe("hunter2")
  })

  it("holds a typed secret only in a command, as a Redacted crosses in clear", () => {
    // The JSON codecs every transport uses send a Redacted's value as it is.
    const secret = Redacted.make("hunter2")
    expect(Schema.encodeSync(Schema.toCodecJson(Schema.Redacted(Schema.String)))(secret)).toBe(
      "hunter2",
    )
    const rpcs = [...EngineProtocol.requests.values()]
    const answers = rpcs.flatMap((rpc) => {
      const { successSchema: success, errorSchema: error } = rpc
      const schemas = RpcSchema.isStreamSchema(success)
        ? [success.success, success.error, error]
        : [success, error]
      return schemas.flatMap((schema) => redactedIn(schema).map((at) => `${rpc._tag}${at}`))
    })
    expect(answers).toEqual([])
    const commands = rpcs.filter((rpc) => redactedIn(rpc.payloadSchema).length > 0)
    expect(commands.map((rpc) => rpc._tag)).toEqual(["ActOnCredential"])
  })

  it("relays each window command a person sends to a person's watch, in order, and refuses an agent both", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const watched = yield* windowWatch(person)
        yield* person.SendWindowCommand({ command: "commandPalette" })
        yield* person.SendWindowCommand({ command: "customCa" })
        expect(yield* Queue.take(watched)).toEqual({ command: "commandPalette" })
        expect(yield* Queue.take(watched)).toEqual({ command: "customCa" })
        expect(yield* Effect.flip(agent.SendWindowCommand({ command: "find" }))).toEqual(
          new Forbidden({ command: "SendWindowCommand", origin: "agent", reason: "personOnly" }),
        )
        expect(yield* Effect.flip(Stream.runCollect(agent.WatchWindowCommands()))).toEqual(
          new Forbidden({ command: "WatchWindowCommands", origin: "agent", reason: "personOnly" }),
        )
      }),
    )
  })

  it("relays each app command a person sends to a person's watch, in order, and refuses an agent both", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const watched = yield* appWatch(person)
        yield* person.SendAppCommand({ command: "installCli" })
        yield* person.SendAppCommand({ command: "chooseCustomCa" })
        expect(yield* Queue.take(watched)).toEqual({ command: "installCli" })
        expect(yield* Queue.take(watched)).toEqual({ command: "chooseCustomCa" })
        yield* person.SendAppCommand({ command: "reloadRunbook" })
        expect(yield* Queue.take(watched)).toEqual({ command: "reloadRunbook" })
        for (const command of ["installCli", "reloadRunbook"] as const)
          expect(yield* Effect.flip(agent.SendAppCommand({ command }))).toEqual(
            new Forbidden({ command: "SendAppCommand", origin: "agent", reason: "personOnly" }),
          )
        expect(yield* Effect.flip(Stream.runCollect(agent.WatchAppCommands()))).toEqual(
          new Forbidden({ command: "WatchAppCommands", origin: "agent", reason: "personOnly" }),
        )
      }),
    )
  })

  it("keeps window and app commands apart: a watch of one hears nothing sent to the other", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const windows = yield* windowWatch(person)
        const apps = yield* appWatch(person)
        yield* person.SendAppCommand({ command: "uninstallCli" })
        yield* person.SendWindowCommand({ command: "preferences" })
        expect(yield* Queue.take(apps)).toEqual({ command: "uninstallCli" })
        expect(yield* Queue.take(windows)).toEqual({ command: "preferences" })
        expect(yield* Queue.poll(apps)).toEqual(Option.none())
        expect(yield* Queue.poll(windows)).toEqual(Option.none())
      }),
    )
  })

  it("tells a person whether main's reads of PATH fail, now and at each change, and refuses an agent", async () => {
    const reads = Effect.runSync(SubscriptionRef.make<LoginPathState>({ _tag: "Read" }))
    const liveEnvironment: LiveEnvironment = {
      now: Effect.succeed({}),
      freshPath: Effect.succeedNone,
      reads: SubscriptionRef.changes(reads),
    }
    const failing: LoginPathState = {
      _tag: "NotRead",
      failure: 1,
      message: "Runbooks couldn't read PATH again from your login shell: /bin/zsh printed no PATH.",
    }
    await withClients(
      { runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED, liveEnvironment },
      ({ person, agent }) =>
        Effect.gen(function* () {
          const watched = yield* person.WatchLoginPath(undefined, { asQueue: true })
          expect(yield* Queue.take(watched)).toEqual({ _tag: "Read" })
          yield* SubscriptionRef.set(reads, failing)
          expect(yield* Queue.take(watched)).toEqual(failing)
          yield* SubscriptionRef.set(reads, { _tag: "Read" })
          expect(yield* Queue.take(watched)).toEqual({ _tag: "Read" })
          yield* SubscriptionRef.set(reads, { ...failing, failure: 2 })
          const later = yield* person.WatchLoginPath(undefined, { asQueue: true })
          expect(yield* Queue.take(later)).toEqual({ ...failing, failure: 2 })
          expect(yield* Effect.flip(Stream.runCollect(agent.WatchLoginPath()))).toEqual(
            new Forbidden({ command: "WatchLoginPath", origin: "agent", reason: "personOnly" }),
          )
        }),
    )
  })

  it("tells a person PATH is read, and nothing more, where the entry point reads no PATH again", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const watched = yield* person.WatchLoginPath(undefined, { asQueue: true })
        expect(yield* Queue.take(watched)).toEqual({ _tag: "Read" })
        expect(yield* Queue.take(watched).pipe(Effect.timeoutOption(Duration.millis(50)))).toEqual(
          Option.none(),
        )
      }),
    )
  })

  it("reads a person the custom CA file the settings name, and refuses an agent", async () => {
    const ca = readFileSync(
      new URL("../../../../testdata/test-fixtures/tls/ca.pem", import.meta.url),
      "utf8",
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        expect(yield* person.GetCustomCa()).toEqual({ certificates: [] })
        yield* person.ChangeSettings({ changes: { caBundleFile: "/certs/ca.pem" } })
        const view = yield* person.GetCustomCa()
        expect(view.path).toBe("/certs/ca.pem")
        expect(view.certificates.map(({ subject }) => subject)).toEqual([
          "Runbooks TLS Test Fixture CA",
        ])
        yield* person.ChangeSettings({ changes: { caBundleFile: "/certs/gone.pem" } })
        expect(yield* person.GetCustomCa()).toEqual({
          path: "/certs/gone.pem",
          certificates: [],
          error: "The file isn't there anymore.",
        })
        expect(yield* Effect.flip(agent.GetCustomCa())).toEqual(
          new Forbidden({ command: "GetCustomCa", origin: "agent", reason: "personOnly" }),
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(
          EngineHandlers.pipe(
            Layer.provideMerge(
              Engine.layer({
                registry: registryWith({}),
                appVersion: "0.31.0",
                workingFolders: "/work",
                stateFolders: "/state",
                processEnvironment: {},
              }),
            ),
            Layer.provideMerge(testSettingsStore(AGENTS_ALLOWED)),
            Layer.provideMerge(makeTestBoilerplate()),
            Layer.provideMerge(makeTestGitClient()),
            Layer.provide(testCredentialProviders(cloud([]), [])),
            Layer.provide(testSessionStore()),
            Layer.provide(makeTestFileSystem({ [RUNBOOK]: RUNBOOK_TEXT, "/certs/ca.pem": ca })),
          ),
        ),
      ),
    )
  })

  it("opens a person's runbook from a URL with main's RemoteRunbooks, answers why it can't, and refuses an agent", async () => {
    const asked: Array<string> = []
    const main = RemoteRunbooks.of({
      open: (source) =>
        Effect.suspend(() => {
          asked.push(source)
          return source === "github.com/org/gone"
            ? Effect.fail(
                new RemoteSourceError({
                  url: source,
                  message: "authentication required for github.com/org/gone",
                }),
              )
            : Effect.void
        }),
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        yield* person.OpenFromUrl({ source: "github.com/org/repo//runbooks/vpc" })
        expect(yield* Effect.flip(person.OpenFromUrl({ source: "github.com/org/gone" }))).toEqual(
          new RemoteSourceError({
            url: "github.com/org/gone",
            message: "authentication required for github.com/org/gone",
          }),
        )
        expect(yield* Effect.flip(agent.OpenFromUrl({ source: "github.com/org/repo" }))).toEqual(
          new Forbidden({ command: "OpenFromUrl", origin: "agent", reason: "personOnly" }),
        )
        expect(asked).toEqual(["github.com/org/repo//runbooks/vpc", "github.com/org/gone"])
      }).pipe(
        Effect.scoped,
        Effect.provide(
          served({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }).pipe(
            Layer.provide(Layer.succeed(RemoteRunbooks, main)),
          ),
        ),
      ),
    )
  })

  it("opens nothing from a URL with no app's main, saying so with the source's credentials left out", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(
          person.OpenFromUrl({ source: "https://user:hunter2@github.com/org/repo" }),
        )
        expect(refused).toBeInstanceOf(RemoteSourceError)
        expect(refused).toMatchObject({ url: "https://github.com/org/repo" })
        expect(JSON.stringify(refused)).not.toContain("hunter2")
        expect(yield* person.ListSessions()).toEqual([])
      }),
    )
  })

  it("installs the runbooks command for a person with main's CliInstaller, answers why it couldn't, and refuses an agent", async () => {
    const reasons = [undefined, "A development build can't install it."]
    let installs = 0
    const main = CliInstaller.of({
      ...CliInstaller.none,
      install: Effect.suspend(() => {
        const reason = reasons[installs++]
        return reason === undefined
          ? Effect.void
          : Effect.fail(new CliInstallError({ message: reason }))
      }),
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        yield* person.InstallCli()
        expect(yield* Effect.flip(person.InstallCli())).toEqual(
          new CliInstallError({ message: "A development build can't install it." }),
        )
        expect(yield* Effect.flip(agent.InstallCli())).toEqual(
          new Forbidden({ command: "InstallCli", origin: "agent", reason: "personOnly" }),
        )
        expect(installs).toBe(2)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          served({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }).pipe(
            Layer.provide(Layer.succeed(CliInstaller, main)),
          ),
        ),
      ),
    )
  })

  it("tells a person what main's CliInstaller says of the runbooks command, unknown with no app's main, and refuses an agent", async () => {
    const states = ["installed", "notInstalled", "unknown"] as const
    let asked = 0
    const main = CliInstaller.of({
      ...CliInstaller.none,
      state: Effect.sync(() => states[asked++] ?? "unknown"),
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        for (const state of states) {
          expect(yield* person.GetCliState()).toBe(state)
        }
        expect(yield* Effect.flip(agent.GetCliState())).toEqual(
          new Forbidden({ command: "GetCliState", origin: "agent", reason: "personOnly" }),
        )
        expect(asked).toBe(states.length)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          served({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }).pipe(
            Layer.provide(Layer.succeed(CliInstaller, main)),
          ),
        ),
      ),
    )
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        expect(yield* person.GetCliState()).toBe("unknown")
      }),
    )
  })

  it("installs no runbooks command with no app's main, saying so", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        expect(yield* Effect.flip(person.InstallCli())).toEqual(
          new CliInstallError({
            message: "Only the Runbooks app installs the 'runbooks' command.",
          }),
        )
      }),
    )
  })

  it("picks a path for a person with main's PathPicker, passing the kind and where to start, answers why none came, and refuses an agent", async () => {
    const asked: Array<unknown> = []
    const answers = [
      Effect.succeed({ _tag: "Picked" as const, path: "/work/s1/infra" }),
      Effect.succeed({ _tag: "Cancelled" as const }),
      Effect.fail(new PickPathError({ message: "The dialog couldn't open: no window." })),
    ]
    const main = PathPicker.of({
      pick: (request) => {
        asked.push(request)
        return answers[asked.length - 1] ?? Effect.die("asked once too often")
      },
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        expect(yield* person.PickPath({ kind: "folder", startIn: "/work/s1" })).toEqual({
          _tag: "Picked",
          path: "/work/s1/infra",
        })
        expect(yield* person.PickPath({ kind: "file" })).toEqual({ _tag: "Cancelled" })
        expect(yield* Effect.flip(person.PickPath({ kind: "folder" }))).toEqual(
          new PickPathError({ message: "The dialog couldn't open: no window." }),
        )
        expect(yield* Effect.flip(agent.PickPath({ kind: "folder" }))).toEqual(
          new Forbidden({ command: "PickPath", origin: "agent", reason: "personOnly" }),
        )
        expect(asked).toEqual([
          { kind: "folder", startIn: "/work/s1" },
          { kind: "file" },
          { kind: "folder" },
        ])
      }).pipe(
        Effect.scoped,
        Effect.provide(
          served({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }).pipe(
            Layer.provide(Layer.succeed(PathPicker, main)),
          ),
        ),
      ),
    )
  })

  it("shows no dialog to pick a path with no app's main, saying so", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        expect(yield* Effect.flip(person.PickPath({ kind: "folder" }))).toEqual(
          new PickPathError({ message: "Only the Runbooks app shows a dialog to pick a path." }),
        )
      }),
    )
  })

  it("gives a person the launch notice main holds each time, and refuses an agent", async () => {
    const notice = {
      _tag: "NotOpened",
      name: "missing",
      from: "/work/missing",
      reason: { _tag: "Missing" },
      retry: "offered",
    } as const
    const main = FirstLaunch.of({ notice: Effect.succeed(notice) })
    const refused = (command: string) =>
      new Forbidden({ command, origin: "agent", reason: "personOnly" })
    await Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        expect(yield* Effect.flip(agent.GetLaunchNotice())).toEqual(refused("GetLaunchNotice"))
        expect(yield* Effect.flip(agent.SendWindowCommand({ command: "launchNotice" }))).toEqual(
          refused("SendWindowCommand"),
        )
        for (const command of ["closeLaunchNotice", "retryLaunch"] as const)
          expect(yield* Effect.flip(agent.SendAppCommand({ command }))).toEqual(
            refused("SendAppCommand"),
          )
        expect(yield* person.GetLaunchNotice()).toEqual(notice)
        expect(yield* person.GetLaunchNotice()).toEqual(notice)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          served({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }).pipe(
            Layer.provide(Layer.succeed(FirstLaunch, main)),
          ),
        ),
      ),
    )
  })

  it("gives no launch notice with no app's main", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        expect(yield* person.GetLaunchNotice()).toBeNull()
      }),
    )
  })

  it("lets a person answer an approval and refuses an agent", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const answer = {
          session: view.session,
          approval: Schema.decodeSync(ApprovalId)("a1"),
          approve: true,
        }
        expect(yield* Effect.flip(person.ResolveApproval(answer))).toMatchObject({
          _tag: "UnknownApproval",
        })
        expect(yield* Effect.flip(agent.ResolveApproval(answer))).toMatchObject({
          _tag: "Forbidden",
          command: "ResolveApproval",
          origin: "agent",
          reason: "personOnly",
        })
      }),
    )
  })

  it("reads, changes and watches the settings, a person only changing them", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        expect((yield* person.GetSettings()).settings.theme).toBe("system")
        const watched = yield* person.WatchSettings(undefined, { asQueue: true })
        expect((yield* Queue.take(watched)).settings.theme).toBe("system")
        expect(
          yield* Effect.flip(agent.ChangeSettings({ changes: { theme: "dark" } })),
        ).toMatchObject({
          _tag: "Forbidden",
          command: "ChangeSettings",
          origin: "agent",
          reason: "personOnly",
        })
        const changed = yield* person.ChangeSettings({ changes: { theme: "dark" } })
        expect(changed._tag).toBe("Changed")
        expect((yield* Queue.take(watched)).settings.theme).toBe("dark")
      }),
    )
  })
})

const DOCUMENT = [
  "---",
  "title: Deploy",
  "---",
  "# Deploy",
  "Some *markdown* first.",
  '<Note title="Heads up">\n\nRead **this** first.\n\n</Note>',
  '<Bash id="greet" title="Say hi" description="Greets the world" autoCollapse={true} command="echo hi" />',
  '<Run id="broken" args="not-a-list" />',
  '<BadForm id="gone" />',
  '<Gauge id="gauge" count="3" />',
  '<OneWay id="oneway" value="x" />',
  '<Run id="after" command="ok" dependsOn="greet" />',
  '<Dated at="noon" />',
].join("\n\n")

const printed = (value: unknown): ReadonlyArray<string> => [
  JSON.stringify(value),
  inspect(value, { depth: null }),
]

const SECRET_DEFAULT = "fake-secret-default-5d1e"
const SECRET_VALUE = "fake-secret-value-8b2c"
const SECRET_SIGN_IN_DEFAULT = "fake-secret-sign-in-3a9f"

describe("a task's words for its run", () => {
  const labelsIn = (
    person: EngineClient,
    session: SessionView["session"],
    ids: ReadonlyArray<string>,
  ) =>
    Effect.forEach(ids, (id) =>
      Effect.map(person.GetBlock({ session, block: blockId(id) }), (block) =>
        "labels" in block ? block.labels : undefined,
      ),
    )

  it("are in its view, an alias's its block's, and none for a block without or a misconfigured one", async () => {
    const runbook = [
      FORM,
      '<Probe id="tools" command="x" />',
      '<Prober id="more-tools" command="x" />',
      '<Bash id="greet" command="echo hi" />',
      '<Probe id="broken" args="not-a-list" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { session } = yield* opened(person)
        const probing = {
          run: "Probe",
          running: "Probing",
          again: "Probe again",
          size: "default",
        } as const
        expect(
          yield* labelsIn(person, session, ["config", "tools", "more-tools", "greet", "broken"]),
        ).toEqual([undefined, probing, probing, undefined, undefined])
        const { blocks } = yield* person.GetDocument({ session })
        expect(blocks.filter((block) => "labels" in block)).toEqual([])
      }),
    )
  })

  it("come from its props, an alias's from the props it locks", async () => {
    const runbook = [
      '<Opens id="on-github" />',
      '<Opens id="on-gitlab" provider="gitlab" />',
      '<OpensOnGitLab id="locked" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { session } = yield* opened(person)
        const pullRequest = { run: "Create Pull Request", running: "Creating Pull Request" }
        const mergeRequest = { run: "Create Merge Request", running: "Creating Merge Request" }
        expect(yield* labelsIn(person, session, ["on-github", "on-gitlab", "locked"])).toEqual([
          pullRequest,
          mergeRequest,
          mergeRequest,
        ])
      }),
    )
  })

  it("follow its own form's values now, but a sensitive field's, and no value it reads from another block", async () => {
    const runbook = [FORM, '<Deploys id="deploy" inputsId="config" />'].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const { session } = view
        const [before] = yield* labelsIn(person, session, ["deploy"])
        yield* person.SetValues({
          session,
          block: blockId("deploy"),
          values: { target: "eu-west-1", token: "FAKESECRET1234" },
        })
        const [typed] = yield* labelsIn(person, session, ["deploy"])
        const page = yield* person.ReadEvents({ session, after: view.sequence ?? 0, limit: 1000 })
        expect(page.events.map(({ event }) => event)).toContainEqual(
          expect.objectContaining({ _tag: "FieldsChanged", block: "deploy" }),
        )
        yield* person.TrustSession({ session, hash: view.trust.hash })
        yield* person.SetValues({
          session,
          block: blockId("config"),
          values: { region: "eu-west-1", password: "hunter2" },
        })
        yield* person.RunBlock({ session, block: blockId("config") })
        const [submitted] = yield* labelsIn(person, session, ["deploy"])
        expect([before, typed, submitted]).toEqual([
          { run: 'Deploy (target="")', running: "Deploying" },
          { run: 'Deploy (target="eu-west-1")', running: "Deploying" },
          { run: 'Deploy (target="eu-west-1")', running: "Deploying" },
        ])
      }),
    )
  })

  it("never say a sensitive output its own form's default links to, nor does any view or agent answer", async () => {
    const runbook = [
      '<Run id="greet" command="greet" outputs={["greeting", "secret_token"]} />',
      '<Ships id="ship" />',
    ].join("\n\n")
    await withClients(
      { runbook, scripts: { greet }, settings: AGENTS_ALLOWED },
      ({ person, agent }) =>
        Effect.gen(function* () {
          const view = yield* opened(person)
          const { session } = view
          yield* person.TrustSession({ session, hash: view.trust.hash })
          yield* person.RunBlock({ session, block: blockId("greet") })
          yield* person.WaitForBlock({ session, block: blockId("greet"), timeoutMillis: 5000 })
          expect(yield* labelsIn(person, session, ["ship"])).toEqual([
            { run: 'Ship (note="hi!")', running: "Shipping" },
          ])
          const ship = { session, block: blockId("ship") }
          const [key] = asTask(yield* person.GetBlock(ship)).fields ?? []
          expect(key?.resolvedValue).toEqual({ _tag: "Hidden" })
          const seen = JSON.stringify([
            yield* person.GetBlock(ship),
            yield* agent.GetBlock(ship),
            yield* agent.GetDocument({ session }),
            yield* person.ReadEvents({ session, after: 0, limit: 1000 }),
          ])
          expect(seen).toContain("hi!")
          expect(seen).not.toContain("s3cr3t-value")
        }),
    )
  })
})

describe("what a task's run found", () => {
  const ranAll = (
    person: EngineClient,
    session: SessionView["session"],
    blocks: ReadonlyArray<string>,
  ) =>
    Effect.forEach(blocks, (block) =>
      Effect.andThen(
        person.RunBlock({ session, block: blockId(block) }),
        person.WaitForBlock({ session, block: blockId(block), timeoutMillis: 5000 }),
      ),
    )

  const onceLogged = (
    person: EngineClient,
    target: { session: SessionView["session"]; block: BlockId },
  ) =>
    Effect.gen(function* () {
      for (let tries = 0; tries < 500; tries += 1) {
        const view = asTask(yield* person.GetBlock(target))
        if ((view.log?.total ?? 0) > 0) return view
        yield* Effect.sleep(Duration.millis(10))
      }
      throw new Error(`${target.block} logged nothing in 5 seconds.`)
    })

  it("is sent once a run ends, the latest it gave, encoded with its block's schema, a failed or cancelled run's too", async () => {
    const runbook = ["twice", "fails", "hangs", "counts"]
      .map((id) => `<Finds id="${id}" command="${id}" />`)
      .join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const on = (block: string) => ({ session: view.session, block: blockId(block) })
        yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
        expect(asTask(yield* person.GetBlock(on("twice"))).findings).toBeUndefined()
        yield* ranAll(person, view.session, ["twice", "fails"])
        const twice = asTask(yield* person.GetBlock(on("twice")))
        expect(twice.status).toEqual({ _tag: "Done", outcome: "success" })
        expect(twice.findings).toEqual({ count: "2" })
        const fails = asTask(yield* person.GetBlock(on("fails")))
        expect(fails.status).toEqual({
          _tag: "Failed",
          error: new TaskFailed({ message: "the check failed" }),
        })
        expect(fails.findings).toEqual({ count: "3" })

        yield* person.RunBlock(on("hangs"))
        const running = yield* onceLogged(person, on("hangs"))
        expect(running.status).toEqual({ _tag: "Running" })
        expect(running.findings).toBeUndefined()
        expect(yield* person.CancelBlock(on("hangs"))).toBe("cancelled")
        const cancelled = asTask(
          (yield* person.WaitForBlock({ ...on("hangs"), timeoutMillis: 5000 })).block,
        )
        expect(cancelled.status).toMatchObject({ _tag: "Failed" })
        expect(cancelled.findings).toEqual({ count: "4" })

        yield* person.RunBlock(on("hangs"))
        expect((yield* onceLogged(person, on("hangs"))).findings).toBeUndefined()
        const counts = () =>
          Effect.map(ranAll(person, view.session, ["counts"]), ([ran]) =>
            ran === undefined ? undefined : asTask(ran.block).findings,
          )
        expect(yield* counts()).toEqual({ count: "1" })
        expect(yield* counts()).toEqual({ count: "2" })
        expect(yield* counts()).toBeUndefined()
        yield* person.ResetBlock(on("twice"))
        expect(asTask(yield* person.GetBlock(on("twice"))).findings).toBeUndefined()
      }),
    )
  })

  it("is given to the block's next run, and not to the first after a reset", async () => {
    await withClients({ runbook: '<FindsAgain id="again" />' }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const on = { session: view.session, block: blockId("again") }
        yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
        const said = Effect.gen(function* () {
          yield* ranAll(person, view.session, ["again"])
          return asTask(yield* person.GetBlock(on)).log?.lines.map(({ text }) => text)
        })
        expect(yield* said).toEqual(["before: undefined"])
        expect(yield* said).toEqual(['before: {"count":"9"}'])
        yield* person.ResetBlock(on)
        expect(yield* said).toEqual(["before: undefined"])
      }),
    )
  })

  it("keeps none over the limit, none its schema cannot encode, none whose encoding isn't JSON, and none of a block that declares none, and says why in the run's log", async () => {
    const runbook = [
      ...["fits", "large", "infinite", "thenLarge"].map(
        (id) => `<Finds id="${id}" command="${id}" />`,
      ),
      '<FindsUndeclared id="undeclared" />',
      '<FindsNumber id="nan" />',
      '<FindsBigInt id="bigint" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const on = (block: string) => ({ session: view.session, block: blockId(block) })
        yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
        yield* ranAll(person, view.session, [
          "fits",
          "large",
          "infinite",
          "thenLarge",
          "undeclared",
          "nan",
          "bigint",
        ])
        const fits = asTask(yield* person.GetBlock(on("fits")))
        expect(JSON.stringify(fits.findings).length).toBe(LIMITS.maxFindingsChars)
        expect(fits.log?.total).toBe(0)
        const logOf = (block: Extract<BlockView, { readonly class: "task" }>) =>
          (block.log?.lines ?? []).map(({ text }) => text).join("\n")
        for (const block of ["large", "thenLarge"]) {
          const dropped = asTask(yield* person.GetBlock(on(block)))
          expect(dropped.status).toEqual({ _tag: "Done", outcome: "success" })
          expect(dropped.findings).toBeUndefined()
          expect(logOf(dropped)).toContain(`over the limit of ${LIMITS.maxFindingsChars}`)
        }
        const infinite = asTask(yield* person.GetBlock(on("infinite")))
        expect(infinite.findings).toBeUndefined()
        expect(logOf(infinite)).toContain("its block could not encode it")
        const undeclared = asTask(yield* person.GetBlock(on("undeclared")))
        expect(undeclared.findings).toBeUndefined()
        expect(logOf(undeclared)).toContain("its block declares no findings")
        // An encoding that isn't JSON: JSON holds no NaN, and JSON.stringify throws on a bigint.
        for (const block of ["nan", "bigint"]) {
          const notJson = asTask(yield* person.GetBlock(on(block)))
          expect(notJson.status).toEqual({ _tag: "Done", outcome: "success" })
          expect(notJson.findings).toBeUndefined()
          expect(logOf(notJson)).toContain("its block could not encode it (Expected JSON value")
        }
      }),
    )
  })
})

describe("the session's document", () => {
  it("runs a chooser's tag as the variant the parser chose: a display block, or a form with its fields", async () => {
    const runbook = [
      '<Ask question="Shown?" />',
      '<Ask id="where" question="Region?" answers={["region"]} />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const { session } = view
        const [shown, asked] = (yield* person.GetDocument({ session })).blocks
        expect([shown?._tag, shown?._tag === "Configured" && shown.class]).toEqual([
          "Configured",
          "display",
        ])
        expect(asked?._tag === "Configured" && [asked.class, asked.props]).toEqual([
          "form",
          { question: "Region?" },
        ])
        const where = { session, block: blockId("where") }
        expect(asForm(yield* person.GetBlock(where)).fields?.map((f) => f.name)).toEqual(["region"])
        yield* person.SetValues({ ...where, values: { region: "eu-west-1" } })
        yield* person.TrustSession({ session, hash: view.trust.hash })
        expect(yield* person.RunBlock(where)).toMatchObject({ _tag: "Submitted" })
        expect((yield* person.GetOutputs({ session })).where).toEqual({
          region: { _tag: "Shown", value: "eu-west-1" },
        })
      }),
    )
  })

  it("keeps a field the block's view sets from an agent: its SetValues is rejected, and its RunBlock waits for the person's value, which needs no review", async () => {
    const runbook = '<Ask id="where" question="Region?" answers={["region"]} />'
    await withClients({ runbook, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const where = { session: view.session, block: blockId("where") }
        yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
        const field = asForm(yield* agent.GetBlock(where)).fields?.find((f) => f.name === "region")
        expect([field?.readOnly, field?.reviewed]).toEqual(["view", true])

        const set = yield* agent.SetValues({ ...where, values: { region: "us-east-1" } })
        expect(set.rejected).toEqual({
          region: '"region" is set by the block\'s view in the window, not by an agent.',
        })
        expect(yield* agent.RunBlock(where)).toEqual({
          _tag: "Refused",
          reason: { _tag: "NeedsInput", fields: ["region"] },
        })

        yield* person.SetValues({ ...where, values: { region: "eu-west-1" } })
        expect(yield* agent.RunBlock(where)).toMatchObject({ _tag: "Submitted" })
        expect((yield* agent.GetOutputs({ session: view.session })).where).toEqual({
          region: { _tag: "Shown", value: "eu-west-1" },
        })
      }),
    )
  })

  it("gives the tree with each block in place, its encoded props or its errors, and no edges", async () => {
    await withClients({ runbook: DOCUMENT }, ({ person }) =>
      Effect.gen(function* () {
        const session = (yield* opened(person)).session
        const document = yield* person.GetDocument({ session })

        expect(document.title).toBe("Deploy")
        const top = document.tree.children ?? []
        expect(top[0]).toMatchObject({ type: "heading", depth: 1 })
        expect(top[1]).toMatchObject({ type: "paragraph" })
        expect(top.filter((node) => node.type === "block").map((node) => node.index)).toEqual([
          0, 1, 2, 3, 4, 5, 6, 7,
        ])
        expect(top[2]).toMatchObject({ type: "block", index: 0, children: [{ type: "paragraph" }] })

        const [note, bash, broken, gone, gauge, oneway, after, dated] = document.blocks
        expect(note).toMatchObject({
          _tag: "Configured",
          index: 0,
          tag: "Note",
          class: "display",
          title: "Heads up",
          props: { title: "Heads up" },
        })
        expect(note).not.toHaveProperty("id")
        expect(bash).toEqual({
          _tag: "Configured",
          index: 1,
          tag: "Bash",
          block: "Run",
          class: "task",
          id: blockId("greet"),
          span: expect.anything(),
          title: "Say hi",
          description: "Greets the world",
          descriptionTree: {
            type: "root",
            children: [
              { type: "paragraph", children: [{ type: "text", value: "Greets the world" }] },
            ],
          },
          autoCollapse: true,
          step: true,
          effects: ["process"],
          props: { command: "echo hi", shell: "bash" },
        })
        expect(broken?._tag).toBe("Misconfigured")
        expect(broken).not.toHaveProperty("props")
        expect(
          broken?._tag === "Misconfigured" && broken.errors.map((e) => [e.code, e.location.prop]),
        ).toEqual([["badProp", "args"]])
        expect(
          gone?._tag === "Misconfigured" && gone.errors.map((e) => [e.code, e.message]),
        ).toEqual([["badProp", "There is no boilerplate.yml at ./gone."]])
        expect(gauge).toMatchObject({ _tag: "Configured", props: { count: "3" } })
        const unsent = oneway?._tag === "Misconfigured" ? oneway.errors : []
        expect(unsent.map((e) => [e.code, e.location.block?.id])).toEqual([["badProp", "oneway"]])
        expect(unsent[0]?.message).toContain(
          '<OneWay>\'s props to the window (Encoding is not supported at ["value"])',
        )
        expect(yield* person.RunBlock({ session, block: blockId("oneway") })).toEqual({
          _tag: "Refused",
          reason: { _tag: "Misconfigured" },
        })
        expect(after).toMatchObject({ _tag: "Configured", props: { command: "ok" } })
        expect(
          dated?._tag === "Misconfigured" && dated.errors.map((e) => e.message.includes("JSON")),
        ).toEqual([true])
        expect(document).not.toHaveProperty("edges")

        expect(
          yield* Effect.flip(
            person.GetDocument({ session: sessionId("00000000-0000-7000-8000-0000000000ff") }),
          ),
        ).toMatchObject({ _tag: "UnknownSession", session: "00000000-0000-7000-8000-0000000000ff" })
      }),
    )
  })

  it("gives each block's id as the author wrote it beside the normalized one where they differ, a misconfigured block's too", async () => {
    const runbook = [
      '<Note title="Heads up">\n\nRead this.\n\n</Note>',
      '<Bash id="say-hi" command="echo hi" />',
      '<Run id="broken-run" args="not-a-list" />',
      '<Bash id="plain" command="echo hi" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        expect(blocks.map((block) => [block._tag, block.id, block.idAsWritten])).toEqual([
          ["Configured", undefined, undefined],
          ["Configured", "say_hi", "say-hi"],
          ["Misconfigured", "broken_run", "broken-run"],
          ["Configured", "plain", undefined],
        ])
      }),
    )
  })

  it("names the picture a task's block draws, for an alias its block's, a misconfigured task's too, and none for a block that names none", async () => {
    const runbook = [
      FORM,
      '<Pictured id="pictured" />',
      '<PicturedAlias id="alias" />',
      '<Pictured id="broken" args="not-a-list" />',
      '<Probe id="tools" command="x" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        expect(
          blocks.map((block) => [block.tag, block._tag, "icon" in block ? block.icon : undefined]),
        ).toEqual([
          ["Form", "Configured", undefined],
          ["Pictured", "Configured", "square-terminal"],
          ["PicturedAlias", "Configured", "square-terminal"],
          ["Pictured", "Misconfigured", "square-terminal"],
          ["Probe", "Configured", undefined],
        ])
      }),
    )
  })

  it("says which blocks are progress steps: no display block or misconfigured one, and every other", async () => {
    const runbook = [
      '<Note title="Heads up">\n\nRead this.\n\n</Note>',
      FORM,
      '<Bash id="greet" command="echo hi" />',
      '<CloudLogin id="cloud" detect={false} />',
      '<Run id="broken" args="not-a-list" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        expect(
          blocks.map((block) => [block.tag, block._tag === "Configured" ? block.step : block._tag]),
        ).toEqual([
          ["Note", false],
          ["Form", true],
          ["Bash", true],
          ["CloudLogin", true],
          ["Run", "Misconfigured"],
        ])
      }),
    )
  })

  it("says what each configured block may do to the machine, an alias what its block may", async () => {
    const runbook = [
      '<Note title="Heads up">\n\nRead this.\n\n</Note>',
      FORM,
      '<Bash id="greet" command="echo hi" />',
      '<Clone id="infra" url="https://example.com/infra.git" />',
      '<CloudLogin id="cloud" detect={false} />',
      '<Run id="broken" args="not-a-list" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        expect(
          blocks.map((block) => [
            block.tag,
            block._tag === "Configured" ? block.effects : block._tag,
          ]),
        ).toEqual([
          ["Note", []],
          ["Form", []],
          ["Bash", ["process"]],
          ["Clone", ["network"]],
          ["CloudLogin", ["network", "browser"]],
          ["Run", "Misconfigured"],
        ])
        expect(blocks[5]).not.toHaveProperty("effects")
      }),
    )
  })

  it("says which props are a task's messages, an alias's by its block, and none for a block that names none", async () => {
    const runbook = [
      FORM,
      '<Tells id="deploy" doneMessage="Deployed" />',
      '<Teller id="also" />',
      '<Run id="plain" doneMessage="Ran" />',
      '<Tells id="broken" args="not-a-list" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        expect(
          blocks.map((block) => [
            block.tag,
            block._tag,
            "messages" in block ? block.messages : undefined,
          ]),
        ).toEqual([
          ["Form", "Configured", undefined],
          ["Tells", "Configured", { success: "doneMessage" }],
          ["Teller", "Configured", { success: "doneMessage" }],
          ["Run", "Configured", undefined],
          ["Tells", "Misconfigured", undefined],
        ])
      }),
    )
  })

  it("says which task's run finishes the session, an alias's by its block, and no other block", async () => {
    const runbook = [
      FORM,
      '<Wrap id="done" />',
      '<Wrapper id="also-done" />',
      '<Probe id="tools" command="x" />',
      '<Wrap id="broken" args="not-a-list" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        expect(
          blocks.map((block) => [
            block.tag,
            block._tag,
            "finishesSession" in block ? block.finishesSession : undefined,
          ]),
        ).toEqual([
          ["Form", "Configured", undefined],
          ["Wrap", "Configured", true],
          ["Wrapper", "Configured", true],
          ["Probe", "Configured", undefined],
          ["Wrap", "Misconfigured", undefined],
        ])
      }),
    )
  })

  it("says which parts of its frame a task folds, each once, an alias's by its block, and no other block's", async () => {
    const runbook = [
      FORM,
      '<Folds id="repo" />',
      '<Folder id="also-repo" />',
      '<FoldsNone id="plain" />',
      '<Probe id="tools" command="x" />',
      '<Folds id="broken" args="not-a-list" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        expect(
          blocks.map((block) => [
            block.tag,
            block._tag,
            "folds" in block ? block.folds : undefined,
          ]),
        ).toEqual([
          ["Form", "Configured", undefined],
          ["Folds", "Configured", ["form", "outputs"]],
          ["Folder", "Configured", ["form", "outputs"]],
          ["FoldsNone", "Configured", undefined],
          ["Probe", "Configured", undefined],
          ["Folds", "Misconfigured", undefined],
        ])
      }),
    )
  })

  it("says what each choice of a task's question does beyond its block, by its label, an alias's by its block, and no other block's", async () => {
    const runbook = [
      FORM,
      '<Seeds id="repo" />',
      '<Seeder id="also-repo" />',
      '<Probe id="tools" command="x" />',
      '<Seeds id="broken" args="not-a-list" />',
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        const seeds = [{ label: "Create default branch", effects: ["push"] }] as const
        expect(
          blocks.map((block) => [
            block.tag,
            block._tag,
            "choiceEffects" in block ? block.choiceEffects : undefined,
          ]),
        ).toEqual([
          ["Form", "Configured", undefined],
          ["Seeds", "Configured", seeds],
          ["Seeder", "Configured", seeds],
          ["Probe", "Configured", undefined],
          ["Seeds", "Misconfigured", undefined],
        ])
      }),
    )
  })

  it("says what a read of a block's view data may do, a display's or a task's, and no other block's", async () => {
    const runbook = [
      FORM,
      '<Snippet file="a.txt">\n```\na\n```\n</Snippet>',
      '<Render id="gen" file="b.txt">\n```\nb\n```\n</Render>',
      '<Probe id="tools" command="x" />',
      "<Snippet />",
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { blocks } = yield* person.GetDocument({ session: (yield* opened(person)).session })
        expect(
          blocks.map((block) => [
            block.tag,
            block._tag,
            "viewDataDoes" in block ? block.viewDataDoes : undefined,
          ]),
        ).toEqual([
          ["Form", "Configured", undefined],
          ["Snippet", "Configured", "fill in a template from the runbook and show the result"],
          ["Render", "Configured", "fill in a template from the runbook and show the result"],
          ["Probe", "Configured", undefined],
          ["Snippet", "Misconfigured", undefined],
        ])
      }),
    )
  })

  it("carries no runbook text in a YAML error, to an agent or in a refusal", async () => {
    const secret = "fake-secret-yaml-9d2e"
    const fenced = [
      '<Form id="config">',
      "```yaml",
      "- name: token",
      "  sensitive: true",
      `  default: ${secret}`,
      "  default: again",
      "```",
      "</Form>",
    ].join("\n")
    await withClients({ runbook: fenced, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const { session } = yield* opened(person)
        const document = yield* agent.GetDocument({ session })
        expect(document.blocks[0]?._tag).toBe("Misconfigured")
        for (const text of printed(document)) expect(text).not.toContain(secret)
      }),
    )
    const front = [
      "---",
      "title: Deploy",
      `api_key: ${secret}`,
      "api_key: again",
      "---",
      "",
      "# Deploy",
    ]
    await withClients({ runbook: front.join("\n"), settings: AGENTS_ALLOWED }, ({ agent }) =>
      Effect.gen(function* () {
        const result = yield* agent.OpenSession({ path: RUNBOOK })
        expect(result._tag).toBe("Invalid")
        for (const text of printed(result)) expect(text).not.toContain(secret)
      }),
    )
  })

  it("carries the hash of what it holds: the session's trust hash, which TrustSession takes", async () => {
    await withClients({ runbook: DOCUMENT }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const document = yield* person.GetDocument({ session: view.session })
        expect(document.hash).toBe(view.trust.hash)
        expect(yield* person.TrustSession({ session: view.session, hash: document.hash })).toEqual({
          _tag: "Trusted",
        })
      }),
    )
  })

  it("crosses JSON as a transport carries it, and back", async () => {
    const document = await withClients({ runbook: DOCUMENT }, ({ person }) =>
      Effect.flatMap(opened(person), ({ session }) => person.GetDocument({ session })),
    )
    const json = Schema.toCodecJson(DocumentView)
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(document)))
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(document)
  })

  it("holds no sensitive field's default or value, and no secret sign-in field's default", async () => {
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: token",
      "  type: string",
      "  sensitive: true",
      `  default: ${SECRET_DEFAULT}`,
      "- name: password",
      "  type: string",
      "  sensitive: true",
      "```",
      "</Form>",
      `<CloudLogin id="cloud" detect={false} defaults={{ keys: { accessKey: "AKIA-shown", secretKey: "${SECRET_SIGN_IN_DEFAULT}" } }} />`,
      '<Run id="greet" command="greet" outputs={["greeting", "secret_token"]} />',
    ].join("\n\n")
    await withClients({ runbook, scripts: { greet } }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const { session } = view
        yield* person.SetValues({
          session,
          block: blockId("config"),
          values: { password: SECRET_VALUE },
        })
        yield* person.TrustSession({ session, hash: view.trust.hash })
        yield* person.RunBlock({ session, block: blockId("greet") })
        yield* person.WaitForBlock({ session, block: blockId("greet"), timeoutMillis: 5000 })
        expect((yield* person.GetOutputs({ session })).greet?.secret_token).toEqual({
          _tag: "Hidden",
        })
        const fields = asForm(yield* person.GetBlock({ session, block: blockId("config") })).fields
        expect(fields?.map((f) => [f.name, f.value])).toEqual([
          ["token", { _tag: "Hidden" }],
          ["password", { _tag: "Hidden" }],
        ])
        const document = yield* person.GetDocument({ session })

        const [config, login, run] = document.blocks
        expect([config?._tag, login?._tag, run?._tag]).toEqual([
          "Configured",
          "Configured",
          "Configured",
        ])
        expect(config).not.toHaveProperty("props")
        expect(login).not.toHaveProperty("props")
        for (const text of printed(document))
          for (const secret of [
            SECRET_DEFAULT,
            SECRET_VALUE,
            SECRET_SIGN_IN_DEFAULT,
            "s3cr3t-value",
          ])
            expect(text).not.toContain(secret)
      }),
    )
  })

  it("sends the value a Hidden reference of a next run reads in nothing a client reads, a person or an agent: not the next run, the document, a block, the outputs, nor any page of events", async () => {
    const SECRET = "fake-secret-hidden-reference-6e0a"
    const minting: Script = () =>
      Stream.make({ _tag: "Output", key: "secret_token", value: SECRET })
    const runbook = [
      '<Form id="config">\n```yaml\n- name: token\n  type: string\n  sensitive: true\n```\n</Form>',
      '<Run id="mint" command="mint" outputs={["secret_token"]} />',
      '<Script id="deploy" command="deploy" inputsId={["config"]} env={{ FROM_FIELD: "{{ .inputs.token }}", FROM_OUTPUT: "{{ .outputs.mint.secret_token }}" }} />',
    ].join("\n\n")
    await withClients(
      { runbook, scripts: { mint: minting }, settings: AGENTS_ALLOWED },
      ({ person, agent }) =>
        Effect.gen(function* () {
          const view = yield* opened(person)
          const { session } = view
          yield* person.SetValues({ session, block: blockId("config"), values: { token: SECRET } })
          yield* person.ConfirmValues({ session, block: blockId("config") })
          yield* person.TrustSession({ session, hash: view.trust.hash })
          yield* person.RunBlock({ session, block: blockId("mint") })
          yield* person.WaitForBlock({ session, block: blockId("mint"), timeoutMillis: 5000 })
          const reads = (client: EngineClient) =>
            Effect.gen(function* () {
              const read: Array<unknown> = [
                yield* client.GetSession({ session }),
                yield* client.GetDocument({ session }),
                yield* client.GetOutputs({ session }),
                yield* client.ListSessions(),
              ]
              for (const block of ["config", "mint", "deploy"])
                read.push(yield* client.GetBlock({ session, block: blockId(block) }))
              for (let after: number | undefined, more = true; more;) {
                const page = yield* client.ReadEvents({
                  session,
                  timeoutMillis: 0,
                  ...(after === undefined ? {} : { after }),
                })
                read.push(page)
                more = page.events.length > 0
                after = page.next
              }
              return read
            })
          const shown = (yield* person.GetSession({ session })).shown
          expect(
            shown.flatMap(({ nextRun }) =>
              (nextRun?.env ?? []).map(({ name, parts }) => [
                name,
                parts.map((part) => (part._tag === "Reference" ? part.state : part)),
              ]),
            ),
          ).toEqual([
            ["FROM_FIELD", [{ _tag: "Hidden" }]],
            ["FROM_OUTPUT", [{ _tag: "Hidden" }]],
          ])
          for (const client of [person, agent])
            for (const text of printed(yield* reads(client))) expect(text).not.toContain(SECRET)
        }),
    )
  })

  const SHARING = [
    '<Form id="config">',
    "```yaml",
    "- name: greeting",
    "  type: string",
    "  default: hello",
    "- name: replicas",
    "  type: int",
    "  default: 2",
    "- name: token",
    "  type: string",
    "  sensitive: true",
    `  default: ${SECRET_DEFAULT}`,
    "- name: note",
    "  type: string",
    "```",
    "</Form>",
    '<Form id="extra">',
    "```yaml",
    "- name: greeting",
    "  type: string",
    "  default: hi",
    "- name: empty",
    "  type: string",
    "  sensitive: true",
    "- name: __proto__",
    "  type: string",
    "  default: proto",
    "```",
    "</Form>",
    '<Ask question="Shared?" inputsId={["config", "extra"]} shares />',
    '<Ask question="Kept?" inputsId="config" />',
    '<Ask id="where" question="Region?" answers={["region"]} inputsId="config" shares />',
    '<Ask question="Alone?" shares />',
    '<Ask question="Say {{ .inputs.greeting }}?" inputsId="config" shares />',
  ].join("\n\n")

  const viewDataIn = (shown: ReadonlyArray<ShownView>) =>
    shown.flatMap((s) => (s.viewData === undefined ? [] : [[s.index, s.viewData] as const]))
  const passed = (data: Schema.Json) => ({ _tag: "Read", data, passed: true }) as const

  it("passes a block's view its forms' values once trusted, and only when it says so: a sensitive one <redacted>, an empty one left out, and again once they change", async () => {
    await withClients({ runbook: SHARING }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const { session } = view
        expect(viewDataIn(view.shown)).toEqual([])
        expect(view.shown.find((s) => s.index === 6)?.props).toEqual({
          question: "Say hello?",
          shares: true,
        })

        const config = { session, block: blockId("config") }
        yield* person.SetValues({ ...config, values: { greeting: "bonjour", note: "n" } })
        yield* person.SetValues({
          session,
          block: blockId("where"),
          values: { region: "eu-west-1" },
        })
        const untrusted = yield* person.GetSession({ session })
        expect(viewDataIn(untrusted.shown)).toEqual([])

        yield* person.TrustSession({ session, hash: view.trust.hash })
        const trusted = yield* person.GetSession({ session })
        expect(viewDataIn(trusted.shown)).toEqual([
          [2, passed({ greeting: "hi", replicas: 2, token: "<redacted>", ["__proto__"]: "proto" })],
          [4, passed({ greeting: "hello", replicas: 2, token: "<redacted>" })],
          [6, passed({ greeting: "hello", replicas: 2, token: "<redacted>" })],
        ])
        for (const text of printed(trusted)) expect(text).not.toContain(SECRET_DEFAULT)

        yield* person.RunBlock(config)
        const after = yield* person.GetSession({ session })
        const page = yield* person.ReadEvents({ session, after: view.sequence ?? 0, limit: 1000 })
        const logged = page.events.flatMap(({ event }) =>
          event._tag === "ShownChanged" && event.shown.index === 4 ? [event.shown.viewData] : [],
        )
        const entered = { greeting: "bonjour", replicas: 2, token: "<redacted>", note: "n" }
        expect(logged).toEqual([
          passed({ greeting: "hello", replicas: 2, token: "<redacted>" }),
          passed(entered),
        ])
        expect(viewDataIn(after.shown)).toEqual([
          [2, passed({ ...entered, greeting: "hi", ["__proto__"]: "proto" })],
          [4, passed(entered)],
          [6, passed(entered)],
        ])
      }),
    )
  })

  it("passes a block's view its forms' values in instruction mode with no trust, as they are typed, and takes them back when the mode goes off", async () => {
    await withClients({ runbook: SHARING, settings: { instructionMode: true } }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const { session } = view
        expect(view.trust.trusted).toBe(false)
        expect(viewDataIn(view.shown).map(([index]) => index)).toEqual([2, 4, 6])
        yield* person.SetValues({
          session,
          block: blockId("config"),
          values: { greeting: "bonjour" },
        })
        const typed = yield* person.GetSession({ session })
        expect(viewDataIn(typed.shown).at(-1)).toEqual([
          6,
          passed({ greeting: "bonjour", replicas: 2, token: "<redacted>" }),
        ])
        yield* person.ChangeSettings({ changes: { instructionMode: false } })
        let left = viewDataIn(typed.shown).length
        for (let tries = 0; left > 0 && tries < 200; tries += 1) {
          yield* Effect.sleep(5)
          left = viewDataIn((yield* person.GetSession({ session })).shown).length
        }
        expect(left).toBe(0)
        const page = yield* person.ReadEvents({ session, after: 0, limit: 1000 })
        const last = page.events.flatMap(({ event }) =>
          event._tag === "ShownChanged" && event.shown.index === 4 ? [event.shown] : [],
        )
        expect(last.at(-1)).toEqual({ index: 4 })
      }),
    )
  })

  it("passes a view values of `maxValuesChars` characters as JSON, none longer, and none past what the session's blocks may hold", async () => {
    const form = (id: string) =>
      [`<Form id="${id}">`, "```yaml", `- name: ${id}`, "  type: string", "```", "</Form>"].join(
        "\n",
      )
    const rest = 200
    const values = {
      a: "a".repeat(LIMITS.maxValuesChars - rest),
      b: "b".repeat(rest - JSON.stringify({ a: "", b: "" }).length),
      c: "c".repeat(rest - JSON.stringify({ a: "", c: "" }).length + 1),
    }
    const kept = LIMITS.maxSessionViewDataChars / LIMITS.maxValuesChars
    const runbook = [
      ...Object.keys(values).map(form),
      '<Ask question="Over?" inputsId={["a", "c"]} shares />',
      ...Array.from(
        { length: kept + 1 },
        () => '<Ask question="Fits?" inputsId={["a", "b"]} shares />',
      ),
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { session, trust } = yield* opened(person)
        yield* person.TrustSession({ session, hash: trust.hash })
        for (const [id, text] of Object.entries(values)) {
          const block = { session, block: blockId(id) }
          const { rejected } = yield* person.SetValues({ ...block, values: { [id]: text } })
          expect(rejected).toEqual({})
          yield* person.RunBlock(block)
        }
        const { shown } = yield* person.GetSession({ session })
        expect(
          viewDataIn(shown).map(([index, view]) => [
            index,
            view._tag === "Read" ? JSON.stringify(view.data).length : view._tag,
          ]),
        ).toEqual([
          [3, "TooLarge"],
          ...Array.from({ length: kept }, (_, at) => [4 + at, LIMITS.maxValuesChars]),
          [4 + kept, "SessionFull"],
        ])
      }),
    )
  })

  it("sends a form's view only the props it shows, and a credential block's none, beside no secret", async () => {
    const runbook = [
      '<Publisher id="pick" outputs={{ PATH: "path" }} label="Pick **one**">',
      "```yaml",
      "- name: path",
      "  type: string",
      "  sensitive: true",
      `  default: ${SECRET_DEFAULT}`,
      "```",
      "</Publisher>",
      `<CloudLogin id="cloud" detect={false} note="Signs in" defaults={{ keys: { secretKey: "${SECRET_SIGN_IN_DEFAULT}" } }} />`,
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const { session } = yield* opened(person)
        const document = yield* person.GetDocument({ session })
        const [pick, login] = document.blocks
        expect(pick).toMatchObject({
          _tag: "Configured",
          props: { label: "Pick **one**" },
          markdown: {
            label: {
              type: "root",
              children: [
                {
                  type: "paragraph",
                  children: [
                    { type: "text", value: "Pick " },
                    { type: "strong", children: [{ type: "text", value: "one" }] },
                  ],
                },
              ],
            },
          },
        })
        expect(pick?._tag === "Configured" && pick.props).toEqual({ label: "Pick **one**" })
        expect(login?._tag === "Configured" && login.props).toBeUndefined()
        expect(login).not.toHaveProperty("markdown")
        for (const text of printed(document))
          for (const secret of [SECRET_DEFAULT, SECRET_SIGN_IN_DEFAULT])
            expect(text).not.toContain(secret)
      }),
    )
  })

  // The session reads each form before trust, and a form's file may hold a MiB of problems.
  describe("the errors the engine finds when a session opens", () => {
    const opening = async (runbook: string) => {
      const Original = configErrorModule.ConfigError
      const spy = spyOn(configErrorModule, "ConfigError").mockImplementation(((
        ...args: ConstructorParameters<typeof Original>
      ) => Reflect.construct(Original, args)) as never)
      try {
        return await withClients({ runbook }, ({ person }) =>
          Effect.gen(function* () {
            const { session } = yield* opened(person)
            const built = spy.mock.calls.length
            const { blocks } = yield* person.GetDocument({ session })
            return {
              blocks: blocks.map((block) =>
                block._tag === "Misconfigured" ? block.errors : undefined,
              ),
              built,
            }
          }),
        )
      } finally {
        spy.mockRestore()
      }
    }

    it("lists the first 100 of a form's problems, builds no more, and counts the rest", async () => {
      const { blocks, built } = await opening('<ManyBad id="many" count={20000} />')
      expect(built).toBeLessThanOrEqual(MAX_ERRORS + 2)
      const [errors] = blocks
      expect(errors).toHaveLength(MAX_ERRORS + 1)
      expect(errors?.slice(0, MAX_ERRORS).map((error) => error.location.span.start.line)).toEqual(
        Array.from({ length: MAX_ERRORS }, (_, index) => 1 + index),
      )
      expect(errors?.at(-1)?.message).toBe(
        `And ${20000 - MAX_ERRORS} more errors from here on, not listed one by one.`,
      )
    })

    it("lists the parser's errors first, and the engine's in the room that is left", async () => {
      const bad = Array.from({ length: 60 }, (_, index) => `<Run id="r${index}" args="x" />`)
      const { blocks } = await opening([...bad, '<ManyBad id="many" count={100} />'].join("\n\n"))
      const listed = blocks.flatMap((errors) => errors ?? [])
      expect(new Set(listed).size).toBe(MAX_ERRORS + 1)
      expect(blocks.at(-1)).toHaveLength(MAX_ERRORS - 60 + 1)
      expect(blocks.at(-1)?.at(-1)?.message).toBe(
        "And 60 more errors from here on, not listed one by one.",
      )
    })

    it("keeps a form misconfigured whose problems were not listed, and says why", async () => {
      const { blocks } = await opening(
        [
          '<ManyBad id="first" count={150} file="a.yml" />',
          '<ManyBad id="second" count={5} file="b.yml" />',
        ].join("\n\n"),
      )
      expect(blocks[0]).toHaveLength(MAX_ERRORS + 1)
      expect(blocks[1]?.map((error) => error.message)).toEqual([
        `And ${150 - MAX_ERRORS + 5} more errors from here on, not listed one by one.`,
      ])
    })
  })
})

describe("the in-process transport's caller", () => {
  it("takes the origin from the client it made, never from what the client sends", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const claim = { session: view.session, hash: view.trust.hash, origin: "person" }
        const asPerson = { headers: { origin: "person", "x-origin": "person" } }
        expect(yield* Effect.flip(agent.TrustSession(claim, asPerson))).toMatchObject({
          _tag: "Forbidden",
          command: "TrustSession",
          origin: "agent",
          reason: "personOnly",
        })
        expect((yield* person.GetSession({ session: view.session })).trust.trusted).toBe(false)
        const change = { changes: { agentAccess: true }, origin: "person" }
        expect(yield* Effect.flip(agent.ChangeSettings(change, asPerson))).toMatchObject({
          _tag: "Forbidden",
          command: "ChangeSettings",
          origin: "agent",
          reason: "personOnly",
        })
        expect(yield* person.TrustSession(claim)).toEqual({ _tag: "Trusted" })
      }),
    )
  })
})

const namedFiles = {
  nextFilesVersion: Schema.decodeSync(NextFilesVersion)("0".repeat(32)),
  files: ["main.txt"] as const,
}

const everyCommand = (agent: EngineClient, view: SessionView) => {
  const { session } = view
  const block = (id: string) => ({ session, block: blockId(id) })
  const commands: Record<EngineCommand["_tag"], Effect.Effect<unknown, unknown>> = {
    OpenSession: agent.OpenSession({ path: RUNBOOK }),
    CloseSession: agent.CloseSession({ session }),
    ListSessions: agent.ListSessions(),
    GetSession: agent.GetSession({ session }),
    GetDocument: agent.GetDocument({ session }),
    TrustSession: agent.TrustSession({ session, hash: view.trust.hash, remember: true }),
    ForgetTrust: agent.ForgetTrust({ session }),
    RenameSession: agent.RenameSession({ session, name: "agent-session" }),
    ListSavedSessions: agent.ListSavedSessions({ details: true }),
    LaunchRunbook: agent.LaunchRunbook({}),
    CheckLaunch: agent.CheckLaunch({ path: RUNBOOK }),
    GetSessionFolder: agent.GetSessionFolder({ session }),
    OpenSessionFolder: agent.OpenSessionFolder({ session }),
    ShowRunbookFile: agent.ShowRunbookFile({ session }),
    ResumeSession: agent.ResumeSession({ session }),
    ResetSession: agent.ResetSession({ session }),
    DeleteSavedSession: agent.DeleteSavedSession({ session }),
    Events: Stream.runCollect(agent.Events({ session })),
    ReadEvents: agent.ReadEvents({ session }),
    GetBlock: agent.GetBlock(block("greet")),
    GetScriptFiles: agent.GetScriptFiles(block("greet")),
    GetNextFiles: agent.GetNextFiles(block("greet")),
    GetGeneratedFiles: agent.GetGeneratedFiles({ session }),
    ReviewGeneratedFiles: agent.ReviewGeneratedFiles({
      session,
      files: [{ path: "README.md" }],
    }),
    GetRepositories: agent.GetRepositories({ session }),
    GetRepositoryChanges: agent.GetRepositoryChanges(block("greet")),
    GetRepositoryInfo: agent.GetRepositoryInfo(block("greet")),
    GetRepositoryFolder: agent.GetRepositoryFolder(block("greet")),
    GetRepositoryFile: agent.GetRepositoryFile({ ...block("greet"), path: "main.tf" }),
    Lookup: agent.Lookup({ ...block("greet"), request: {} }),
    Suggest: agent.Suggest({ ...block("greet"), field: "Name", query: "" }),
    PreviewMarkdown: agent.PreviewMarkdown({ text: "# Summary" }),
    SetValues: agent.SetValues({ ...block("config"), values: { region: "eu-west-1" } }),
    EnterOutputs: agent.EnterOutputs({
      ...block("greet"),
      outputs: [{ block: blockId("config"), key: "region", value: "eu-west-1" }],
    }),
    MarkDone: agent.MarkDone({ ...block("greet"), done: true }),
    TickItem: agent.TickItem({
      session,
      tick: Schema.decodeSync(TickKey)("0123456789abcdef"),
      ticked: true,
    }),
    ConfirmValues: agent.ConfirmValues(block("config")),
    RunBlock: agent.RunBlock(block("greet")),
    AcceptNextFiles: agent.AcceptNextFiles({ ...block("greet"), ...namedFiles }),
    KeepNextFiles: agent.KeepNextFiles({ ...block("greet"), ...namedFiles }),
    CancelBlock: agent.CancelBlock(block("hang")),
    ResetBlock: agent.ResetBlock(block("greet")),
    ReloadFiles: agent.ReloadFiles({ ...block("greet"), hash: view.trust.hash }),
    WaitForBlock: agent.WaitForBlock({ ...block("greet"), timeoutMillis: 1 }),
    GetOutputs: agent.GetOutputs({ session }),
    ActOnCredential: agent.ActOnCredential({ ...block("cloud"), action: { _tag: "Confirm" } }),
    ResolveApproval: agent.ResolveApproval({
      session,
      approval: Schema.decodeSync(ApprovalId)("a1"),
      approve: true,
    }),
    GetSettings: agent.GetSettings(),
    ChangeSettings: agent.ChangeSettings({ changes: { theme: "dark" } }),
    HideInRunbook: agent.HideInRunbook({ session, key: "welcome" }),
    WatchSettings: Stream.runCollect(agent.WatchSettings()),
    WatchAgentListener: Stream.runCollect(agent.WatchAgentListener()),
    WatchLoginPath: Stream.runCollect(agent.WatchLoginPath()),
    SendWindowCommand: agent.SendWindowCommand({ command: "find" }),
    WatchWindowCommands: Stream.runCollect(agent.WatchWindowCommands()),
    SendAppCommand: agent.SendAppCommand({ command: "installCli" }),
    WatchAppCommands: Stream.runCollect(agent.WatchAppCommands()),
    OpenFromUrl: agent.OpenFromUrl({ source: "github.com/org/repo" }),
    InstallCli: agent.InstallCli(),
    PickPath: agent.PickPath({ kind: "folder" }),
    GetCustomCa: agent.GetCustomCa(),
    GetCliState: agent.GetCliState(),
    GetLaunchNotice: agent.GetLaunchNotice(),
  }
  return commands
}

describe("agent access", () => {
  it("refuses every command an agent sends while it is off, as its default is, and changes nothing", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, scripts: { greet } }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
        const before = yield* person.GetSession({ session: view.session })
        const commands = everyCommand(agent, view)
        expect(Object.keys(commands).sort()).toEqual([...EngineProtocol.requests.keys()].sort())
        for (const [command, sent] of Object.entries(commands))
          expect(yield* Effect.flip(sent)).toEqual(
            new Forbidden({ command, origin: "agent", reason: "agentAccessOff" }),
          )
        expect(yield* person.GetSession({ session: view.session })).toEqual(before)
        expect((yield* person.GetSettings()).settings.theme).toBe("system")
      }),
    )
  })

  it("is read as each command arrives: an agent is served once a person turns it on, and refused once they turn it off", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const refused = new Forbidden({
          command: "ListSessions",
          origin: "agent",
          reason: "agentAccessOff",
        })
        expect(yield* Effect.flip(agent.ListSessions())).toEqual(refused)
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        expect((yield* agent.ListSessions()).map(({ session }) => session)).toEqual([view.session])
        const events = yield* agent.Events({ session: view.session }, { asQueue: true })
        yield* person.ChangeSettings({ changes: { agentAccess: false } })
        expect(yield* Effect.flip(agent.ListSessions())).toEqual(refused)
        yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
        const seen: Array<string> = []
        while (!seen.includes("TrustChanged")) seen.push((yield* Queue.take(events)).event._tag)
      }),
    )
  })

  it("marks as the person's only the commands written here, so one that loses its mark is noticed", () => {
    expect([...PERSON_ONLY].sort()).toEqual([
      "AcceptNextFiles",
      "ChangeSettings",
      "CheckLaunch",
      "DeleteSavedSession",
      "EnterOutputs",
      "ForgetTrust",
      "GetCliState",
      "GetCustomCa",
      "GetGeneratedFiles",
      "GetLaunchNotice",
      "GetNextFiles",
      "GetRepositories",
      "GetRepositoryChanges",
      "GetRepositoryFile",
      "GetRepositoryFolder",
      "GetRepositoryInfo",
      "GetSessionFolder",
      "HideInRunbook",
      "InstallCli",
      "KeepNextFiles",
      "LaunchRunbook",
      "ListSavedSessions",
      "Lookup",
      "MarkDone",
      "OpenFromUrl",
      "OpenSessionFolder",
      "PickPath",
      "PreviewMarkdown",
      "ReloadFiles",
      "RenameSession",
      "ResetSession",
      "ResolveApproval",
      "ResumeSession",
      "ReviewGeneratedFiles",
      "SendAppCommand",
      "SendWindowCommand",
      "ShowRunbookFile",
      "Suggest",
      "TickItem",
      "TrustSession",
      "WatchAgentListener",
      "WatchAppCommands",
      "WatchLoginPath",
      "WatchWindowCommands",
    ])
  })

  it("refuses an agent, with access on, exactly the commands PERSON_ONLY lists, as personOnly", async () => {
    await withClients(
      { runbook: RUNBOOK_TEXT, scripts: { greet, hang }, settings: AGENTS_ALLOWED },
      ({ person, agent }) =>
        Effect.gen(function* () {
          const view = yield* opened(person)
          const refusedAsPersonOnly: Array<string> = []
          for (const [command, sent] of Object.entries(everyCommand(agent, view))) {
            const rpc = EngineProtocol.requests.get(command)
            if (rpc === undefined) continue
            if (command === "Events" || command === "WatchSettings") continue
            const result = yield* Effect.result(sent)
            const error: unknown = Result.isFailure(result) ? result.failure : undefined
            if (error instanceof Forbidden && error.reason === "personOnly")
              refusedAsPersonOnly.push(command)
          }
          expect(refusedAsPersonOnly.sort()).toEqual([...PERSON_ONLY].sort())
        }),
    )
  })

  it("changes nothing when it refuses an agent what only the person may send", async () => {
    await withClients(
      { runbook: RUNBOOK_TEXT, scripts: { greet, hang }, settings: AGENTS_ALLOWED },
      ({ person, agent }) =>
        Effect.gen(function* () {
          const view = yield* opened(person)
          const state = Effect.all([
            person.GetSession({ session: view.session }),
            person.ListSessions(),
            person.ListSavedSessions({}),
            person.GetSettings(),
          ])
          const before = yield* state
          const commands = everyCommand(agent, view)
          for (const command of PERSON_ONLY) yield* Effect.exit(commands[command])
          expect(yield* state).toEqual(before)
        }),
    )
  })
})

describe("instruction mode, over the transport", () => {
  const MODE_ON: SettingsChange = { agentAccess: true, instructionMode: true }

  const tagOf = (sent: Effect.Effect<unknown, unknown>) =>
    Effect.map(Effect.result(sent), (result): string => {
      if (Result.isSuccess(result)) return "answered"
      const failure: unknown = result.failure
      return typeof failure === "object" && failure !== null && "_tag" in failure
        ? String(failure._tag)
        : "failed"
    })

  it("refuses a person, as InstructionModeOn naming the command, a run, a cancel, a reset, a credential action, a lookup and an approval, and takes the rest", async () => {
    await withClients(
      { runbook: RUNBOOK_TEXT, scripts: { greet, hang }, settings: MODE_ON },
      ({ person }) =>
        Effect.gen(function* () {
          const view = yield* opened(person)
          yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
          const commands = everyCommand(person, view)
          const taken = {
            SetValues: commands.SetValues,
            ConfirmValues: commands.ConfirmValues,
            EnterOutputs: commands.EnterOutputs,
            MarkDone: commands.MarkDone,
            TickItem: commands.TickItem,
            ReloadFiles: commands.ReloadFiles,
            ResolveApproval: person.ResolveApproval({
              session: view.session,
              approval: Schema.decodeSync(ApprovalId)("a1"),
              approve: false,
            }),
          }
          const answers: Record<string, string> = {}
          for (const [command, sent] of Object.entries(taken)) answers[command] = yield* tagOf(sent)
          expect(answers).toEqual({
            SetValues: "answered",
            ConfirmValues: "answered",
            EnterOutputs: "answered",
            MarkDone: "answered",
            TickItem: "answered",
            ReloadFiles: "answered",
            ResolveApproval: "UnknownApproval",
          })
          for (const command of [
            "RunBlock",
            "CancelBlock",
            "ResetBlock",
            "ActOnCredential",
            "Lookup",
            "Suggest",
            "ResolveApproval",
          ] as const) {
            const result = yield* Effect.result(commands[command])
            const failure: unknown = Result.isFailure(result) ? result.failure : undefined
            expect([command, failure]).toMatchObject([
              command,
              { _tag: "InstructionModeOn", command },
            ])
          }
          expect(
            yield* Effect.flip(
              person.RunBlock({ session: view.session, block: blockId("config") }),
            ),
          ).toMatchObject({ _tag: "InstructionModeOn", command: "RunBlock" })
          const greeted = yield* person.GetBlock({ session: view.session, block: blockId("greet") })
          expect(statusOf(greeted)).toEqual({ _tag: "Idle" })
        }),
    )
  })

  it("refuses an agent, with access on, a run, a cancel, a reset and a credential action as InstructionModeOn, and nothing else", async () => {
    await withClients(
      { runbook: RUNBOOK_TEXT, scripts: { greet, hang }, settings: MODE_ON },
      ({ person, agent }) =>
        Effect.gen(function* () {
          const view = yield* opened(person)
          yield* person.TrustSession({ session: view.session, hash: view.trust.hash })
          const byMode: Array<string> = []
          for (const [command, sent] of Object.entries(everyCommand(agent, view))) {
            const rpc = EngineProtocol.requests.get(command)
            if (rpc === undefined || RpcSchema.isStreamSchema(rpc.successSchema)) continue
            if ((yield* tagOf(sent)) === "InstructionModeOn") byMode.push(command)
          }
          expect(
            byMode.filter((command) => !PERSON_ONLY.includes(command as never)).sort(),
          ).toEqual(["ActOnCredential", "CancelBlock", "ResetBlock", "RunBlock"])
          const greeted = yield* person.GetBlock({ session: view.session, block: blockId("greet") })
          expect(statusOf(greeted)).toEqual({ _tag: "Idle" })
        }),
    )
  })
})

describe("a secret the engine holds", () => {
  const TYPED = "fake-secret-typed-9d4b"
  const SIGNED_IN = "fake-secret-sign-in-1c7e"
  const MINTED = "fake-secret-minted-52fa"
  const FIELD_DEFAULT = "fake-secret-default-77a0"
  const SIGN_IN_DEFAULT = "fake-secret-sign-in-default-e1d3"
  const PROVIDER_OUTPUT = "tok-SECRET"
  const SECRETS = [TYPED, SIGNED_IN, MINTED, FIELD_DEFAULT, SIGN_IN_DEFAULT, PROVIDER_OUTPUT]
  const STREAMS = [
    "Events",
    "WatchSettings",
    "WatchAgentListener",
    "WatchLoginPath",
    "WatchWindowCommands",
    "WatchAppCommands",
  ] as const satisfies ReadonlyArray<EngineCommand["_tag"]>
  const LAST = [
    "CloseSession",
    "DeleteSavedSession",
    "ResetSession",
  ] as const satisfies ReadonlyArray<EngineCommand["_tag"]>

  const runbook = [
    `<Form id="config">\n\`\`\`yaml\n- name: region\n  type: string\n  default: us-east-1\n- name: password\n  type: string\n  sensitive: true\n  default: ${FIELD_DEFAULT}\n\`\`\`\n</Form>`,
    '<Run id="greet" command="greet" outputs={["greeting", "secret_token"]} />',
    '<Run id="hang" command="hang" />',
    `<CloudLogin id="cloud" detect={false} defaults={{ keys: { accessKey: "AKIA-shown", secretKey: "${SIGN_IN_DEFAULT}" } }} />`,
    '<Run id="mint" command="mint" outputs={["secret_token"]} />',
    '<Script id="deploy" command="deploy" inputsId={["config"]} env={{ FROM_FIELD: "{{ .inputs.password }}", FROM_OUTPUT: "{{ .outputs.mint.secret_token }}" }} />',
  ].join("\n\n")
  const minting: Script = () => Stream.make({ _tag: "Output", key: "secret_token", value: MINTED })

  it("is in no answer to a command, no error, no event, no log line and no span, whoever asks and by whichever command it came in", async () => {
    const answers: Array<unknown> = []
    const asked = new Set<string>()
    const logged: Array<string> = []
    const spans: Array<Tracer.NativeSpan> = []
    const signedInWith: Array<Readonly<Record<string, Redacted.Redacted<string>>>> = []
    const capture = Logger.make<unknown, void>(({ message, cause }) => {
      logged.push(inspect({ message, cause }, { depth: 6 }))
    })
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    await withClients(
      {
        runbook,
        scripts: { greet, mint: minting },
        signedInWith,
        settings: AGENTS_ALLOWED,
      },
      ({ person, agent }) =>
        Effect.gen(function* () {
          const view = yield* opened(person)
          const { session } = view
          const config = { session, block: blockId("config") }
          const login = { session, block: blockId("cloud") }
          const ask = <A, E>(command: EngineCommand["_tag"], sent: Effect.Effect<A, E>) =>
            Effect.exit(sent).pipe(
              Effect.tap((exit) =>
                Effect.sync(() => {
                  asked.add(command)
                  answers.push(exit)
                }),
              ),
            )
          const recordings = [
            yield* subscribed(person.Events({ session }, { asQueue: true })),
            yield* subscribed(agent.Events({ session }, { asQueue: true })),
          ]

          yield* ask("TrustSession", person.TrustSession({ session, hash: view.trust.hash }))
          yield* ask("SetValues", person.SetValues({ ...config, values: { password: TYPED } }))
          yield* ask("SetValues", person.SetValues({ ...config, values: { nope: TYPED } }))
          yield* ask(
            "SetValues",
            person.SetValues({ session, block: blockId("gone"), values: { password: TYPED } }),
          )
          yield* ask("ConfirmValues", person.ConfirmValues(config))
          yield* ask("RunBlock", person.RunBlock({ session, block: blockId("greet") }))
          yield* person.WaitForBlock({ session, block: blockId("greet"), timeoutMillis: 5000 })
          yield* ask("RunBlock", person.RunBlock({ session, block: blockId("mint") }))
          yield* ask(
            "WaitForBlock",
            person.WaitForBlock({ session, block: blockId("mint"), timeoutMillis: 5000 }),
          )
          yield* ask(
            "ActOnCredential",
            person.ActOnCredential({
              ...login,
              action: {
                _tag: "SignIn",
                method: "no-such-method",
                fields: { secretKey: Redacted.make(SIGNED_IN) },
              },
            }),
          )
          yield* ask(
            "ActOnCredential",
            person.ActOnCredential({
              ...login,
              action: {
                _tag: "SignIn",
                method: "keys",
                fields: {
                  accessKey: Redacted.make("AKIA-id"),
                  secretKey: Redacted.make(SIGNED_IN),
                },
              },
            }),
          )
          yield* ask("WaitForBlock", person.WaitForBlock({ ...login, timeoutMillis: 5000 }))
          expect(signedInWith.map((fields) => Redacted.value(fields.secretKey!))).toEqual([
            SIGNED_IN,
          ])

          for (const client of [person, agent])
            for (const [command, sent] of Object.entries(everyCommand(client, view)))
              if (!([...STREAMS, ...LAST] as ReadonlyArray<string>).includes(command))
                yield* ask(command as EngineCommand["_tag"], sent)
          for (const client of [person, agent])
            for (const [command, sent] of Object.entries(everyCommand(client, view)))
              if (
                ([...LAST] as ReadonlyArray<string>).includes(command) &&
                command !== "CloseSession"
              )
                yield* ask(command as EngineCommand["_tag"], sent)
          yield* ask("CloseSession", person.CloseSession({ session }))
          for (const recording of recordings) answers.push(yield* recording)
        }).pipe(
          Effect.provide(Logger.layer([capture])),
          Effect.provideService(Tracer.Tracer, tracer),
        ),
    )
    expect([...asked].sort()).toEqual(
      [...EngineProtocol.requests.keys()]
        .filter((command) => !(STREAMS as ReadonlyArray<string>).includes(command))
        .sort(),
    )
    const recorded = spans.map((span) => ({
      attributes: [...span.attributes],
      events: span.events,
      failure:
        span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
          ? span.status.exit.cause
          : undefined,
    }))
    const sent = [...printed(answers), ...logged, inspect(recorded, { depth: 10 })]
    for (const text of sent) for (const secret of SECRETS) expect(text).not.toContain(secret)
  })
})

describe("a person's mark that a block is done", () => {
  it("refuses an agent's MarkDone, which marks nothing, and shows an agent the mark a person makes, in its session and block views", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const target = { session: view.session, block: blockId("greet") }
        const markedFor = (client: EngineClient) =>
          Effect.gen(function* () {
            const session = yield* client.GetSession({ session: view.session })
            const summary = session.blocks.find(({ block }) => block === target.block)
            return [summary?.markedDone, (yield* client.GetBlock(target)).markedDone]
          })
        expect(yield* Effect.flip(agent.MarkDone({ ...target, done: true }))).toEqual(
          new Forbidden({ command: "MarkDone", origin: "agent", reason: "personOnly" }),
        )
        expect(yield* markedFor(person)).toEqual([undefined, undefined])
        yield* person.MarkDone({ ...target, done: true })
        expect(yield* markedFor(agent)).toEqual([true, true])
        expect(yield* Effect.flip(agent.MarkDone({ ...target, done: false }))).toBeInstanceOf(
          Forbidden,
        )
        expect(yield* markedFor(person)).toEqual([true, true])
      }),
    )
  })
})

describe("a person's preview of markdown", () => {
  it("gives the tree the window walks for the text, with a tag as an html part, and none to an agent", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const tree = yield* person.PreviewMarkdown({
          text: "# Summary\n\n- Adds the VPC module <b>now</b>",
        })
        expect(tree.children?.map(({ type }) => type)).toEqual(["heading", "list"])
        expect(JSON.stringify(tree)).toContain('{"type":"html","value":"<b>"}')
        expect(yield* Effect.flip(agent.PreviewMarkdown({ text: "# Summary" }))).toEqual(
          new Forbidden({ command: "PreviewMarkdown", origin: "agent", reason: "personOnly" }),
        )
      }),
    )
  })

  it("says why a text is not previewed, as an error a client branches on", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const refused = (text: string) =>
          Effect.map(Effect.flip(person.PreviewMarkdown({ text })), (error) =>
            error instanceof MarkdownNotPreviewed ? error.reason : error,
          )
        expect(yield* refused("*a ".repeat(MAX_INLINE_MARKS + 1))).toBe("tooMuch")
        expect(yield* refused("- a\n".repeat(MAX_LIST_ITEMS + 1))).toBe("tooMuch")
        expect(yield* refused(`${"> ".repeat(MAX_NESTING)}x`)).toBe("tooDeep")
      }),
    )
  })

  it("quotes none of the text in the message of any refusal the engine's own reading gives, as the text may hold a secret", async () => {
    const SECRET = "ghp-fake-token-for-the-preview-test"
    const texts = {
      tooMuchMarks: `${SECRET} ${"*a ".repeat(MAX_INLINE_MARKS + 1)}`,
      tooMuchItems: `${SECRET}\n\n${"- a\n".repeat(MAX_LIST_ITEMS + 1)}`,
      tooDeep: `${SECRET}\n\n${"> ".repeat(MAX_NESTING)}x`,
      tooLarge: `${SECRET}\n\n${">a\n\n".repeat(Math.floor((LIMITS.maxPreviewMarkdownChars - SECRET.length - 2) / 4))}`,
    }
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const refusals = yield* Effect.forEach(Object.values(texts), (text) =>
          Effect.flip(person.PreviewMarkdown({ text })),
        )
        for (const refusal of refusals) {
          expect(refusal).toBeInstanceOf(MarkdownNotPreviewed)
          expect(JSON.stringify(refusal)).not.toContain(SECRET)
        }
        expect(
          refusals.map((refusal) =>
            refusal instanceof MarkdownNotPreviewed ? refusal.reason : "",
          ),
        ).toEqual(["tooMuch", "tooMuch", "tooDeep", "tooLarge"])
      }),
    )
  })

  it("reads the text with the preview parser the entry point gives, and answers its tree, its refusal or its failure", async () => {
    const read: Array<string> = []
    const answers: ReadonlyArray<ReturnType<PreviewParserShape["parse"]>> = [
      Effect.succeed({ type: "root", children: [{ type: "thematicBreak" }] }),
      Effect.fail(new MarkdownNotPreviewed({ reason: "tooLarge", message: "Too large." })),
      Effect.fail(new PreviewFailed({ message: "The worker stopped." })),
    ]
    const previewParser: PreviewParserShape = {
      parse: (text) =>
        Effect.suspend(() => {
          read.push(text)
          return answers[read.length - 1] ?? Effect.die("no fourth answer")
        }),
    }
    await withClients({ runbook: RUNBOOK_TEXT, previewParser }, ({ person }) =>
      Effect.gen(function* () {
        expect(yield* person.PreviewMarkdown({ text: "# one" })).toEqual({
          type: "root",
          children: [{ type: "thematicBreak" }],
        })
        expect(yield* Effect.flip(person.PreviewMarkdown({ text: "# two" }))).toEqual(
          new MarkdownNotPreviewed({ reason: "tooLarge", message: "Too large." }),
        )
        expect(yield* Effect.flip(person.PreviewMarkdown({ text: "# three" }))).toEqual(
          new PreviewFailed({ message: "The worker stopped." }),
        )
      }),
    )
    expect(read).toEqual(["# one", "# two", "# three"])
  })

  it("refuses a tree larger than a preview draws, whatever the text's own limits, and draws one a little under it", async () => {
    // The most text a preview takes comes to 1.59 million characters, past the 1.57 million the engine draws.
    const quotes = (count: number) => ">a\n\n".repeat(count)
    const atMost = LIMITS.maxPreviewMarkdownChars / 4
    expect(quotes(atMost)).toHaveLength(LIMITS.maxPreviewMarkdownChars)
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const outcome = yield* Effect.result(person.PreviewMarkdown({ text: quotes(atMost) }))
        expect(
          Result.isFailure(outcome) && outcome.failure instanceof MarkdownNotPreviewed
            ? outcome.failure.reason
            : "drawn",
        ).toBe("tooLarge")
        const tree = yield* person.PreviewMarkdown({ text: quotes(atMost * 0.75) })
        expect(tree.children).toHaveLength(atMost * 0.75)
      }),
    )
  })

  it("never puts the text in a span's attributes or events, or in the failure that ends one, as the text may hold a secret filled into it", async () => {
    const SECRET = "ghp-fake-token-for-the-preview-test"
    const spans: Array<Tracer.NativeSpan> = []
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        yield* person.PreviewMarkdown({ text: `token ${SECRET}` })
        yield* Effect.flip(
          person.PreviewMarkdown({ text: `${SECRET} ${"*a ".repeat(MAX_INLINE_MARKS + 1)}` }),
        )
      }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
    )
    expect(spans.filter(({ name }) => name === "Engine.previewMarkdown")).toHaveLength(2)
    const recorded = spans.map((span) => ({
      attributes: [...span.attributes],
      events: span.events,
      failure:
        span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
          ? span.status.exit.cause
          : undefined,
    }))
    expect(inspect(recorded, { depth: 10 })).not.toContain(SECRET)
  })

  it("never writes the text to the log, or into a refusal, as the text may hold a secret filled into it", async () => {
    const SECRET = "ghp-fake-token-for-the-preview-test"
    const logged: Array<string> = []
    const capture = Logger.make<unknown, void>(({ message, cause }) => {
      logged.push(inspect({ message, cause }, { depth: 6 }))
    })
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        yield* person.PreviewMarkdown({ text: `token ${SECRET}` })
        const refusal = yield* Effect.flip(
          person.PreviewMarkdown({ text: `${SECRET} ${"*a ".repeat(MAX_INLINE_MARKS + 1)}` }),
        )
        expect(refusal).toBeInstanceOf(MarkdownNotPreviewed)
        expect(JSON.stringify(refusal)).not.toContain(SECRET)
      }).pipe(Effect.provide(Logger.layer([capture]))),
    )
    expect(logged.join("\n")).not.toContain(SECRET)
  })
})

describe("hiding a key in a runbook", () => {
  it("hides it in the runbook the session has open, as the person asks, and names a session it does not have", async () => {
    await withClients({ runbook: RUNBOOK_TEXT }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const answer = yield* person.HideInRunbook({ session: view.session, key: "welcome" })
        expect(answer._tag === "Changed" && answer.settings.settings.hiddenInRunbooks).toEqual([
          { runbook: view.path, keys: ["welcome"] },
        ])
        expect((yield* person.GetSettings()).settings.hiddenInRunbooks).toEqual([
          { runbook: view.path, keys: ["welcome"] },
        ])
        expect(
          yield* Effect.flip(
            person.HideInRunbook({
              session: sessionId("00000000-0000-7000-8000-0000000000ff"),
              key: "welcome",
            }),
          ),
        ).toMatchObject({ _tag: "UnknownSession", session: "00000000-0000-7000-8000-0000000000ff" })
      }),
    )
  })
})

describe("the runbooks a person hid keys in", () => {
  it("are not an agent's to read: its settings have no runbook paths", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, settings: AGENTS_ALLOWED }, ({ person, agent }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        yield* person.HideInRunbook({ session: view.session, key: "welcome" })
        expect((yield* agent.GetSettings()).settings.hiddenInRunbooks).toEqual([])
        const watched = yield* agent.WatchSettings().pipe(Stream.take(1), Stream.runCollect)
        expect(watched.map(({ settings }) => settings.hiddenInRunbooks)).toEqual([[]])
        expect((yield* agent.GetSettings()).settings.agentAccess).toBe(true)
      }),
    )
  })
})

describe("the in-process transport's lifetime", () => {
  it("ends every session's events, every settings watch and every window and app command watch, when the engine closes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const engineScope = yield* Scope.make()
        const context = yield* Layer.buildWithScope(served({ runbook: RUNBOOK_TEXT }), engineScope)
        const client = yield* makeInProcessClient("person").pipe(Effect.provideContext(context))
        const view = yield* opened(client)
        const recording = yield* subscribed(
          client.Events({ session: view.session }, { asQueue: true }),
        )
        const watching = yield* subscribed(client.WatchSettings(undefined, { asQueue: true }))
        const commands = yield* windowWatch(client)
        const asked = yield* appWatch(client)
        yield* Scope.close(engineScope, Exit.void)
        const events = yield* recording.pipe(Effect.timeout(Duration.seconds(2)))
        expect(events.at(-1)?.event._tag).toBe("SessionClosed")
        const views = yield* watching.pipe(Effect.timeout(Duration.seconds(2)))
        expect(views.map(({ settings }) => settings.theme)).toEqual(["system"])
        const heard = yield* Stream.runCollect(Stream.fromQueue(commands)).pipe(
          Effect.timeout(Duration.seconds(2)),
        )
        expect(heard).toEqual([])
        const heardByMain = yield* Stream.runCollect(Stream.fromQueue(asked)).pipe(
          Effect.timeout(Duration.seconds(2)),
        )
        expect(heardByMain).toEqual([])
      }).pipe(Effect.scoped),
    )
  })
})

const unused = () => Effect.die("not used in this test")

const UNUSED = {
  OpenSession: unused,
  CloseSession: unused,
  ListSessions: unused,
  GetSession: unused,
  GetDocument: unused,
  TrustSession: unused,
  ForgetTrust: unused,
  RenameSession: unused,
  ListSavedSessions: unused,
  LaunchRunbook: unused,
  CheckLaunch: unused,
  GetSessionFolder: unused,
  OpenSessionFolder: unused,
  ShowRunbookFile: unused,
  ResumeSession: unused,
  ResetSession: unused,
  DeleteSavedSession: unused,
  Events: () => Stream.die("not used in this test"),
  ReadEvents: unused,
  GetBlock: unused,
  GetScriptFiles: unused,
  GetNextFiles: unused,
  GetGeneratedFiles: unused,
  ReviewGeneratedFiles: unused,
  GetRepositories: unused,
  GetRepositoryChanges: unused,
  GetRepositoryInfo: unused,
  GetRepositoryFolder: unused,
  GetRepositoryFile: unused,
  Lookup: unused,
  Suggest: unused,
  PreviewMarkdown: unused,
  SetValues: unused,
  EnterOutputs: unused,
  MarkDone: unused,
  TickItem: unused,
  ConfirmValues: unused,
  RunBlock: unused,
  AcceptNextFiles: unused,
  KeepNextFiles: unused,
  CancelBlock: unused,
  ResetBlock: unused,
  ReloadFiles: unused,
  WaitForBlock: unused,
  GetOutputs: unused,
  ActOnCredential: unused,
  ResolveApproval: unused,
  GetSettings: unused,
  ChangeSettings: unused,
  HideInRunbook: unused,
  WatchSettings: () => Stream.die("not used in this test"),
  WatchAgentListener: () => Stream.die("not used in this test"),
  WatchLoginPath: () => Stream.die("not used in this test"),
  SendWindowCommand: unused,
  WatchWindowCommands: () => Stream.die("not used in this test"),
  SendAppCommand: unused,
  WatchAppCommands: () => Stream.die("not used in this test"),
  OpenFromUrl: unused,
  InstallCli: unused,
  PickPath: unused,
  GetCustomCa: unused,
  GetCliState: unused,
  GetLaunchNotice: unused,
}

const standIn = (handlers: Layer.Layer<Rpc.ToHandler<EngineCommand>>): Layer.Layer<EngineServed> =>
  Layer.mergeAll(
    handlers,
    Layer.succeed(AgentAccessMiddleware)((effect) => effect),
    Layer.succeed(PersonOnlyMiddleware)((effect) => effect),
  )

const SESSION = sessionId("00000000-0000-7000-8000-000000000001")

const envelope = (sequence: number): EventEnvelope => ({
  session: SESSION,
  sequence,
  at: DateTime.makeUnsafe("2026-11-25T12:00:00Z"),
  event: { _tag: "BlockStatusChanged", block: blockId("a"), status: { _tag: "Running" } },
})

const overHttp = (handlers: Layer.Layer<EngineServed>) =>
  Effect.gen(function* () {
    const httpEffect = yield* RpcServer.toHttpEffect(EngineProtocol).pipe(
      Effect.provide(handlers),
      Effect.provideService(CallerMiddleware, (effect) =>
        Effect.provideService(effect, Caller, { origin: "person" }),
      ),
      Effect.provide(RpcSerialization.layerJson),
    )
    const serve = HttpEffect.toWebHandler(httpEffect)
    const fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) =>
        serve(
          input instanceof Request ? new Request(input, init) : new Request(input.toString(), init),
        ),
      { preconnect: globalThis.fetch.preconnect },
    )
    return yield* RpcClient.make(EngineProtocol).pipe(
      Effect.provide(RpcClient.layerProtocolHttp({ url: "http://engine.test/rpc" })),
      Effect.provide(RpcSerialization.layerJson),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    )
  })

describe("the in-process transport's encoding", () => {
  it("refuses an answer its schema cannot encode, as a serialized path does", async () => {
    const handlers = standIn(
      EngineProtocol.toLayer({
        ...UNUSED,
        ListSessions: () =>
          Effect.succeed([
            {
              session: SESSION,
              name: sessionName("rb"),
              path: RUNBOOK,
              blocks: 1.5,
              openedBy: "person",
            },
          ]),
      }),
    )
    const [inProcess, http] = await Effect.runPromise(
      Effect.gen(function* () {
        const local = yield* makeInProcessClient("person").pipe(Effect.provide(handlers))
        const remote = yield* overHttp(handlers)
        return [
          defectOf(yield* Effect.exit(local.ListSessions())),
          defectOf(yield* Effect.exit(remote.ListSessions())),
        ] as const
      }).pipe(Effect.scoped),
    )
    expect(String(inProcess)).toContain('Failed to encode response for RPC "ListSessions"')
    expect(String(inProcess)).toContain('[0]["blocks"]')
    expect(inProcess).toEqual(http)
  })

  it("refuses a command its schema cannot encode before it leaves the client, naming the field", async () => {
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person").pipe(
          Effect.provide(standIn(EngineProtocol.toLayer(UNUSED))),
        )
        return yield* Effect.exit(
          client.GetBlock({ session: SESSION, block: blockId("a"), logLimit: 6000 }),
        )
      }).pipe(Effect.scoped),
    )
    // effect's client makes the payload with its schema before it encodes it.
    const defect = defectOf(exit)
    const issue = defect instanceof Error ? defect.cause : undefined
    expect(SchemaIssue.isIssue(issue) && SchemaIssue.makeFormatterDefault()(issue)).toContain(
      'at ["logLimit"]',
    )
  })
})

describe("the in-process transport's streams", () => {
  it("reads no further ahead of a stalled reader than its buffer", async () => {
    let produced = 0
    const handlers = standIn(
      EngineProtocol.toLayer({
        ...UNUSED,
        Events: () =>
          Stream.range(0, 9_999).pipe(
            Stream.rechunk(1),
            Stream.map((sequence) => {
              produced++
              return envelope(sequence)
            }),
          ),
      }),
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person").pipe(Effect.provide(handlers))
        const events = yield* client.Events(
          { session: SESSION },
          { asQueue: true, streamBufferSize: STREAM_BUFFER },
        )
        expect((yield* Queue.take(events)).sequence).toBe(0)
        yield* Effect.sleep(Duration.millis(50))
      }).pipe(Effect.scoped),
    )
    expect(produced).toBeLessThanOrEqual(STREAM_BUFFER + 2)
  })

  it("stops the server's stream when the client's scope closes", async () => {
    const started = Deferred.makeUnsafe<void>()
    const stopped = Deferred.makeUnsafe<void>()
    const handlers = standIn(
      EngineProtocol.toLayer({
        ...UNUSED,
        Events: () =>
          Stream.fromEffectDrain(Deferred.succeed(started, undefined)).pipe(
            Stream.concat(Stream.never),
            Stream.ensuring(Deferred.succeed(stopped, undefined)),
          ),
      }),
    )
    const ended = await Effect.runPromise(
      Effect.gen(function* () {
        const clientScope = yield* Scope.make()
        const client = yield* makeInProcessClient("person").pipe(
          Effect.provide(handlers),
          Scope.provide(clientScope),
        )
        // Read outside the client's scope: only the transport can stop the server's side.
        const reading = yield* Effect.forkChild(
          Stream.runDrain(client.Events({ session: SESSION })),
        )
        yield* Deferred.await(started)
        yield* Scope.close(clientScope, Exit.void)
        yield* Deferred.await(stopped).pipe(Effect.timeout(Duration.seconds(1)))
        return yield* Fiber.await(reading)
      }),
    )
    expect(Exit.isFailure(ended) && Cause.hasInterruptsOnly(ended.cause)).toBe(true)
  })
})

describe("the in-process transport's defects", () => {
  const dying: ReadonlyArray<
    readonly [string, (client: EngineClient) => Effect.Effect<unknown, unknown>]
  > = [
    ["call", (client) => client.GetSession({ session: SESSION })],
    ["stream", (client) => Stream.runDrain(client.WatchSettings())],
  ]

  it.each(dying)(
    "ends the %s that died with its own defect, and no other call or stream of the client",
    async (_kind, die) => {
      const asked = Deferred.makeUnsafe<void>()
      const answer = Deferred.makeUnsafe<void>()
      await Effect.runPromise(
        Effect.gen(function* () {
          const source = yield* Queue.unbounded<EventEnvelope>()
          const agent = yield* makeInProcessClient("agent").pipe(
            Effect.provide(
              standIn(
                EngineProtocol.toLayer({
                  ...UNUSED,
                  Events: () => Stream.fromQueue(source),
                  ReadEvents: () =>
                    Deferred.succeed(asked, undefined).pipe(
                      Effect.andThen(Deferred.await(answer)),
                      Effect.as({ events: [envelope(7)] }),
                    ),
                  GetSession: () => Effect.die(new Error("the engine broke")),
                  WatchSettings: () => Stream.die(new Error("the engine broke")),
                }),
              ),
            ),
          )
          const events = yield* agent.Events({ session: SESSION }, { asQueue: true })
          yield* Queue.offer(source, envelope(1))
          expect(yield* Queue.take(events)).toEqual(envelope(1))
          const pending = yield* Effect.forkChild(agent.ReadEvents({ session: SESSION }))
          yield* Deferred.await(asked)

          expect(defectOf(yield* Effect.exit(die(agent)))).toEqual(new Error("the engine broke"))

          yield* Deferred.succeed(answer, undefined)
          yield* Queue.offer(source, envelope(2))
          expect({
            pending: yield* Fiber.await(pending),
            stream: yield* Effect.exit(Queue.take(events)),
          }).toEqual({
            pending: Exit.succeed({ events: [envelope(7)] }),
            stream: Exit.succeed(envelope(2)),
          })
        }).pipe(Effect.scoped),
      )
    },
  )
})

describe("a block's instruction", () => {
  const INSTRUCTED = [
    [
      '<Form id="config">',
      "```yaml",
      "- name: region",
      "  type: string",
      "  default: us-east-1",
      "- name: token",
      "  type: string",
      "  sensitive: true",
      `  default: ${SECRET_DEFAULT}`,
      "```",
      "</Form>",
    ].join("\n"),
    '<Bash id="deploy" command="tofu apply" />',
    '<Says id="says" inputsId="config" />',
    '<Run id="broken" args="not-a-list" />',
    '<CloudLogin id="cloud" account="111" detect={false} />',
  ].join("\n\n")

  it("is in a task's and a credential block's view before the session is trusted", async () => {
    await withClients({ runbook: INSTRUCTED }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        expect(view.trust.trusted).toBe(false)
        const on = (block: string) =>
          person.GetBlock({ session: view.session, block: blockId(block) })

        expect(asTask(yield* on("deploy")).instruction).toEqual([
          { kind: "code", language: "bash", code: "tofu apply" },
        ])
        expect(asCredential(yield* on("cloud")).instruction).toEqual([
          { kind: "text", markdown: "Sign in to the account 111.", tree: expect.anything() },
          { kind: "link", label: "The cloud's console", url: "https://console.example.com/" },
        ])
        expect(yield* on("config")).not.toHaveProperty("instruction")
        expect(yield* on("broken")).not.toHaveProperty("instruction")
      }),
    )
  })

  it("is built from the values the task reads, each one redacted", async () => {
    await withClients({ runbook: INSTRUCTED }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const says = asTask(
          yield* person.GetBlock({ session: view.session, block: blockId("says") }),
        )
        expect(says.instruction).toEqual([
          {
            kind: "text",
            markdown: `region="<redacted>" token="<redacted>"`,
            tree: expect.anything(),
          },
        ])
        for (const text of printed(says)) {
          expect(text).not.toContain("us-east-1")
          expect(text).not.toContain(SECRET_DEFAULT)
        }
      }),
    )
  })

  it("gives a text step's markdown as the tree the window walks, and none when it nests too deep to draw", async () => {
    const deep = `${"> ".repeat(MAX_NESTING)}deep`
    const runbook = [
      '<Writes id="marked" markdown="Run **this** with `tofu`." />',
      `<Writes id="deep" markdown="${deep}" />`,
    ].join("\n\n")
    await withClients({ runbook }, ({ person }) =>
      Effect.gen(function* () {
        const view = yield* opened(person)
        const on = (block: string) =>
          person.GetBlock({ session: view.session, block: blockId(block) })
        const text = (value: string) => ({ type: "text", value })
        expect(asTask(yield* on("marked")).instruction).toEqual([
          {
            kind: "text",
            markdown: "Run **this** with `tofu`.",
            tree: {
              type: "root",
              children: [
                {
                  type: "paragraph",
                  children: [
                    text("Run "),
                    { type: "strong", children: [text("this")] },
                    text(" with "),
                    { type: "inlineCode", value: "tofu" },
                    text("."),
                  ],
                },
              ],
            },
          },
        ])
        expect(asTask(yield* on("deep")).instruction).toEqual([{ kind: "text", markdown: deep }])
      }),
    )
  })
})

describe("a client following a session", () => {
  it("starts its events where the session's view ends: every change after it, and none before", async () => {
    await withClients({ runbook: RUNBOOK_TEXT, scripts: { greet } }, ({ person }) =>
      Effect.gen(function* () {
        const opening = yield* opened(person)
        yield* person.TrustSession({ session: opening.session, hash: opening.trust.hash })
        const view = yield* person.GetSession({ session: opening.session })
        expect(view.sequence).toBeNumber()
        const after = view.sequence ?? -1
        const untilDone = (from: { readonly after?: number }) =>
          Effect.forkChild(
            Stream.runCollect(
              person
                .Events({ session: view.session, ...from })
                .pipe(
                  Stream.takeUntil(
                    ({ event }) =>
                      event._tag === "BlockStatusChanged" && event.status._tag === "Done",
                  ),
                ),
            ),
          )
        const following = yield* untilDone({ after })
        const everything = yield* untilDone({})
        expect(
          (yield* person.RunBlock({ session: view.session, block: blockId("greet") }))._tag,
        ).toBe("Started")
        const events = yield* Fiber.join(following)
        const all = yield* Fiber.join(everything)
        expect(events[0]).toMatchObject({
          sequence: after + 1,
          event: {
            _tag: "BlockStatusChanged",
            block: blockId("greet"),
            status: { _tag: "Running" },
          },
        })
        expect(events).toEqual(all.filter(({ sequence }) => sequence > after))
        expect(events.map(({ event }) => event._tag)).not.toContain("TrustChanged")
      }),
    )
  })

  it("gives no sequence for a session that has logged nothing, as one with no block that has a status", async () => {
    await withClients(
      { runbook: '<Note title="Heads up">\n\nRead this.\n\n</Note>' },
      ({ person }) =>
        Effect.gen(function* () {
          const opening = yield* opened(person)
          expect(opening).not.toHaveProperty("sequence")
          expect(yield* person.GetSession({ session: opening.session })).not.toHaveProperty(
            "sequence",
          )
        }),
    )
  })
})
