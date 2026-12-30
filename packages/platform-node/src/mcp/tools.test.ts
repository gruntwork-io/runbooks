import { describe, expect, it } from "bun:test"
import {
  Client,
  DEFAULT_REQUEST_TIMEOUT_MSEC,
  InMemoryTransport,
} from "@modelcontextprotocol/client"
import { Deferred, Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import {
  ONLY_MARKS_DONE,
  BlockId,
  CredentialError,
  defineTask,
  type TaskError,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import { MAX_PROVIDER_WORDS, MAX_ROW_NAME } from "@runbooks/core/credential/lifecycle"
import { writeRendered } from "@runbooks/core/domain/files/writeRendered"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type EngineClient,
  type EngineEvent,
  FieldView,
  LIMITS,
  type SessionId,
  type SettingsChange,
  type ShownView,
  TickKey,
  ValidationView,
} from "@runbooks/core/protocol"
import {
  blockOfStateDir,
  type ScriptedProvider,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import { CredentialProviders, type ProviderConfig } from "@runbooks/core/credential/provider"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { TOY_REGISTRY, toyFormSpec } from "@runbooks/core/test-utils/toyRegistry"
import { runbookHash } from "@runbooks/core/document/parse"
import { INVISIBLE_CHARACTER, MAX_MARKS, markedInvisible } from "@runbooks/core/document/invisible"
import { HOSTILE_NAME, isGivenAsName } from "../test-utils/hostileName.ts"
import { AGENT_RESULTS } from "./agentViews.ts"
import { MCP_LIMITS, TOOLS, type ToolsServed } from "./contract.ts"
import { makeMcpServer } from "./tools.ts"

const RUNBOOK = "/rb/runbook.mdx"
const PLAIN = "/rb/todo.txt"

const HOSTILE_CHARACTERS = "\u202e\u200b\u{e0041}"
const MARKED_CHARACTERS = "[U+202E][U+200B][U+E0041]"
const h = (label: string) => `${label}${HOSTILE_CHARACTERS}`
const marked = (label: string) => `${label}${MARKED_CHARACTERS}`
const SECRET_FIELD = "s3cr3t-field-value"
const SECRET_OUTPUT = "s3cr3t-output-value"
const SECRET_TYPED = "s3cr3t-typed-in-a-wrong-place"
const SECRET_RERUN = "s3cr3t-of-a-cancelled-run"

type Script = () => Stream.Stream<TaskEvent<string>, TaskError>

const LOUD = Array.from({ length: 200 }, (_, i) => `${i} `.padEnd(16_000, "x"))

let againRuns = 0

const greeting: Script = () =>
  Stream.make(
    { _tag: "Log", stream: "stdout", line: "hello" },
    { _tag: "Output", key: "greeting", value: "hi" },
    { _tag: "Output", key: "secret_token", value: SECRET_OUTPUT },
  )

const SCRIPTS: Readonly<Record<string, Script>> = {
  greet: greeting,
  again: () =>
    againRuns++ === 0
      ? greeting()
      : Stream.make(
          { _tag: "Output", key: "greeting", value: "bye" },
          { _tag: "Output", key: "secret_token", value: SECRET_RERUN },
        ).pipe(Stream.concat(Stream.never)),
  loud: () =>
    Stream.fromIterable(LOUD.map((line) => ({ _tag: "Log", stream: "stdout", line }) as const)),
  regions: () => Stream.make({ _tag: "Output", key: "names", value: '["us-east-1", "eu-west-1"]' }),
  hostile: () =>
    Stream.make(
      { _tag: "Log", stream: "stdout", line: h("log_line") },
      { _tag: "Output", key: "made", value: h("output_value") },
    ),
}

const planCreating = (resources: ReadonlyArray<readonly [address: string, after: object]>) =>
  JSON.stringify({
    format_version: "1.2",
    resource_changes: resources.map(([address, after]) => ({
      address,
      change: { actions: ["create"], before: null, after },
    })),
  })

const HOSTILE_ADDRESS = "aws_instance.web\u202e[evil]\u0000"
const HOSTILE_VALUE = "x\u200b\u200b\u200by"
const HOSTILE_UNIT = "live\u202e"

/** `marked` is 200 resources of a 2,000-character address: 1.8 MB with its marks and 0.4 MB without. */
const PLAN_FILES: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  hostile: [
    [`${HOSTILE_UNIT}/tfplan.json`, planCreating([[HOSTILE_ADDRESS, { name: HOSTILE_VALUE }]])],
  ],
  marked: [
    [
      "marked/tfplan.json",
      planCreating(
        Array.from(
          { length: 200 },
          (_, i) => [`${i}.${"a\u200b".repeat(1_000)}`, { name: "n" }] as const,
        ),
      ),
    ],
  ],
  outputs: [
    [
      "live/tfplan.json",
      JSON.stringify({
        format_version: "1.2",
        resource_changes: [],
        output_changes: Object.fromEntries(
          Array.from({ length: 500 }, (_, i) => [
            `output_${i}_${"x".repeat(2_500)}`,
            { actions: ["create"] },
          ]),
        ),
      }),
    ],
  ],
}

const REGISTRY = {
  ...TOY_REGISTRY,
  ReachNamed: {
    ...(TOY_REGISTRY.CloudLogin as object),
    name: "ReachNamed",
    props: Schema.Struct({
      tenants: Schema.Array(
        Schema.Struct({
          role: Schema.String,
          label: Schema.optionalKey(Schema.String),
          id: Schema.String,
        }),
      ),
    }),
    references: {},
    reach: {
      prop: "tenants",
      level: "account",
      noun: { one: "tenant", many: "tenants" },
      env: "TENANT_",
      roles: (p: { readonly tenants: ReadonlyArray<{ readonly role: string }> }) => p.tenants,
    },
  } as never,
  Run: defineTask({
    ...TOY_REGISTRY.Run,
    outputs: (p) =>
      Object.fromEntries(
        (p.outputs ?? []).map((key) => [key, { sensitive: key.startsWith("secret") }]),
      ),
    scripts: {
      sources: (p) =>
        p.path !== undefined
          ? [{ _tag: "File", path: p.path }]
          : p.command === undefined
            ? ONLY_MARKS_DONE
            : [{ _tag: "Prop", prop: "command" }],
    },
    run: (p) => SCRIPTS[p.command ?? ""]?.() ?? Stream.empty,
  }),
  Script: defineTask({
    ...TOY_REGISTRY.Script,
    outputs: (p) => Object.fromEntries((p.outputs ?? []).map((key) => [key, { sensitive: false }])),
    run: (p) => SCRIPTS[p.command ?? ""]?.() ?? Stream.empty,
  }),
  Wrap: defineTask({ ...TOY_REGISTRY.Run, name: "Wrap", finishesSession: true }),
  Tune: defineTask({
    ...TOY_REGISTRY.Run,
    name: "Tune",
    fields: () => Effect.succeed(toyFormSpec([{ name: "region", type: "string", default: "eu" }])),
    run: () => Stream.never,
  }),
  Plan: defineTask({
    ...TOY_REGISTRY.Run,
    name: "Plan",
    run: (p, input) =>
      Stream.fromEffectDrain(
        Effect.gen(function* () {
          const folder = input.env["RUNBOOK_PLAN_DIR"]
          if (folder === undefined)
            return yield* new TaskFailed({ message: "The run has no RUNBOOK_PLAN_DIR." })
          const fs = yield* FileSystem
          for (const [path, text] of PLAN_FILES[p.command ?? ""] ?? []) {
            const at = `${Redacted.value(folder)}/${path}`
            yield* fs.mkdir(at.slice(0, at.lastIndexOf("/")), { recursive: true })
            yield* fs.writeFile(at, text)
          }
        }).pipe(Effect.mapError(() => new TaskFailed({ message: "The plan was not written." }))),
      ),
  }),
  Notes: defineTask({
    name: "Notes",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    effects: ["files"],
    outputs: () => ({}),
    paths: () => ({ output: { root: "generated" as const, path: "." } }),
    renderOutput: (_p, reads, into) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const region = reads.values.get("region")
        const text = region === undefined ? "" : JSON.stringify(Redacted.value(region)).slice(1, -1)
        yield* Effect.orDie(fs.writeFile(`${into}/region.txt`, `${text}\n`))
      }),
    run: (_p, input) =>
      input.rendered === undefined
        ? Stream.fail(new TaskFailed({ message: "Notes is given its render." }))
        : writeRendered(input.rendered, input.paths.output, {
            root: "generated",
            noun: "file",
            renderer: "Notes",
            shown: (at) => at,
          }),
    instruction: () => [],
  }),
}

const RUNBOOK_TEXT = [
  [
    '<Form id="config">',
    "```yaml",
    "- name: region",
    "  type: string",
    "  default: us-east-1",
    "- name: password",
    "  type: string",
    "  sensitive: true",
    `  default: ${SECRET_FIELD}-default`,
    "```",
    "</Form>",
  ].join("\n"),
  '<Run id="greet" command="greet" outputs={["greeting", "secret_token"]} />',
  '<Run id="loud" command="loud" />',
].join("\n\n")

const AGAIN = "/rb/again.mdx"
const AGAIN_TEXT = [
  '<Run id="again" command="again" outputs={["greeting", "secret_token"]} />',
  '<Run id="after" command="greet" dependsOn={["again"]} />',
  '<Run id="reply" command="reply {{ .outputs.again.greeting }}" />',
].join("\n\n")

const NOTES = "/rb/notes.mdx"

const TUNING = "/rb/tuning.mdx"

const HELD = "/rb/held.mdx"
const HELD_TEXT = [
  '<Form id="config">\n```yaml\n- name: region\n  type: string\n  default: us-east-1\n```\n</Form>',
  '<Run id="greet" command="greet" inputsId="config" />',
].join("\n\n")

const HOSTILE = "/rb/hostile.mdx"
const HOSTILE_SCRIPT = "/rb/scripts/hostile.sh"
const HOSTILE_TEXT = [
  `---\ntitle: ${h("doc_title")}\n---`,
  `<Run id="hostile" title="${h("block_title")}" description="${h("block_description")}" command="hostile" path="scripts/hostile.sh" outputs={["made"]} doneMessage="${h("done_message")}" />`,
  [
    '<Form id="config" title="Form">',
    "```yaml",
    `- name: "${h("field_name")}"`,
    "  type: string",
    `  description: "${h("field_description")}"`,
    `  default: "${h("field_default")}"`,
    "  validations:",
    "    - kind: regex",
    `      pattern: "^${h("field_pattern")}$"`,
    `      message: "${h("field_message")}"`,
    "- name: pick",
    "  type: enum",
    `  options: { _tag: Listed, values: ["${h("option_value")}", "plain"], labels: { "${h("option_value")}": "${h("option_label")}" } }`,
    "  default: plain",
    "```",
    "</Form>",
  ].join("\n"),
  `Paragraph ${h("markdown_text")}`,
].join("\n\n")

const HOSTILE_CONFIG = "/rb/hostile-config.mdx"
const HOSTILE_CONFIG_TEXT = [
  `<Run id="bad" env={{ "A${HOSTILE_CHARACTERS}": "x" }} />`,
  `<Run id="missing" dependsOn={["no${HOSTILE_CHARACTERS}such"]} path="scripts/${h("absent")}.sh" />`,
].join("\n\n")

const HOSTILE_SYNTAX = "/rb/hostile-syntax.mdx"
const HOSTILE_SYNTAX_TEXT = `<Run id="bad" a${HOSTILE_CHARACTERS}b="1" />`

const LEGIT = "/rb/legit.mdx"
const LEGIT_TEXT = [
  '<Form id="config">',
  "```yaml",
  "- name: city",
  "  type: string",
  '  default: "Caf\u00ADe"',
  "- name: persian",
  "  type: string",
  '  default: "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"',
  "- name: family",
  "  type: string",
  '  default: "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"',
  '- name: "na\u200Dme"',
  "  type: string",
  "  default: x",
  "- name: pick",
  "  type: enum",
  '  options: { _tag: Listed, values: ["a\u200Db", "plain"] }',
  "  default: plain",
  "```",
  "</Form>",
  '<Run id="greet" command="greet" outputs={["greeting"]} />',
].join("\n")

const EARLIER = "/rb/earlier.mdx"
const EARLIER_TEXT = [
  '<Clone id="clone" url="https://example.com/acme/repo.git" />',
  '<Script id="scan" repository="clone" command="greet" outputs={["greeting"]} />',
  [
    '<Form id="report">',
    "```yaml",
    "- name: title",
    "  type: string",
    '  default: "{{ .outputs.scan.greeting }}"',
    "- name: subtitle",
    "  type: string",
    '  default: "{{ .outputs.scan.greeting }}, again"',
    "```",
    "</Form>",
  ].join("\n"),
].join("\n\n")

const FINISHING = "/rb/finishing.mdx"

/**
 * Two display blocks that read view data, each text `fill` `size` times
 * over: one whose marks fit, and one whose marks take it past the bound.
 */
const GAUGES = "/rb/gauges.mdx"
const LARGE_FILL = `a\u200b${"x".repeat(519)}`
const GAUGES_TEXT = [
  '<Gauge id="small" value="1" size={2} fill={"a\\u202e"} />',
  `<Gauge id="large" value="2" size={${MAX_MARKS}} fill={"a\\u200b${"x".repeat(519)}"} />`,
].join("\n\n")

const SHARING = "/rb/sharing.mdx"
const SHARING_TEXT = [
  '<Form id="config">',
  "```yaml",
  "- name: environment",
  "  type: string",
  '  default: "stag\\u202eing"',
  "- name: token",
  "  type: string",
  "  sensitive: true",
  "  default: shared-token",
  "```",
  "</Form>",
  "",
  '<Ask id="page" question="Region?" inputsId="config" shares />',
].join("\n")

const ASKING = "/rb/asking.mdx"

const PERSONS = "/rb/persons.mdx"
const PERSONS_TEXT = [
  '<Form id="pick">',
  "```yaml",
  "- name: project",
  "  type: string",
  "  default: acme",
  "- name: checkout",
  "  type: string",
  "  setBy: person",
  '  default: "/home/{{ .project }}"',
  "```",
  "</Form>",
].join("\n")

const DESCRIBED = "/rb/described.mdx"
const DESCRIBED_TEXT = [
  '<Form id="pr">',
  "```yaml",
  "- name: body",
  "  type: string",
  "  multiline: true",
  "  markdown: true",
  "```",
  "</Form>",
].join("\n")

const LINKED = "/rb/linked.mdx"
const LINKED_TEXT = [
  '<Run id="regions" command="regions" outputs={["names"]} />',
  [
    '<Form id="config">',
    "```yaml",
    "- name: project",
    "  type: string",
    "  default: acme",
    "- name: bucket",
    "  type: string",
    '  default: "{{ .project }}-state"',
    "- name: password",
    "  type: string",
    "  sensitive: true",
    `  default: ${SECRET_FIELD}-default`,
    "- name: login",
    "  type: string",
    '  default: "admin:{{ .password }}"',
    "- name: region",
    "  type: enum",
    "  options: { _tag: FromOutput, block: regions, output: names }",
    "  default: eu-west-1",
    "```",
    "</Form>",
  ].join("\n"),
].join("\n\n")

const PLANNING = "/rb/planning.mdx"

const SIGNIN = "/rb/signin.mdx"

const SWITCHING = "/rb/switching.mdx"

const TICKING = "/rb/ticking.mdx"
const TICKING_TEXT = ["# Setup", "", "- [ ] Install tools", "- [x] Log in"].join("\n")

const gitProvider = (): ScriptedProvider => ({
  info: {
    methods: [
      {
        name: "token",
        label: "Token",
        fields: [{ name: "token", label: "Token", required: true, secret: true }],
      },
    ],
    levels: [
      {
        name: "host",
        label: "Host",
        chosen: "beforeSignIn",
        typed: { label: "Other instance…", placeholder: "git.example.com" },
      },
    ],
    sources: [],
    requirements: [],
    names: ["GITHUB_TOKEN"],
  },
  targets: (_level, _parent, typed) =>
    Option.match(typed, {
      onNone: () => Effect.succeed([{ id: "github.com", name: "github.com" }]),
      onSome: (host) => Effect.die(new Error(`An agent's host ${host} reached the provider.`)),
    }),
  signIn: (_method, _fields, { pins }) =>
    Stream.make({
      _tag: "SignedIn",
      identity: {
        principal: "octocat",
        kind: "user",
        method: "token",
        targets: { host: { id: pins.host ?? "", name: pins.host ?? "" } },
      },
    }),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
})

const CHANGING = "/rb/changing.mdx"

const ROLES = [
  { id: "Admin", name: "Admin" },
  { id: "ReadOnly", name: "ReadOnly" },
]

const roleIdentity = (role: string) => ({
  principal: "arn:cloud::111:role/dev",
  kind: "role" as const,
  method: "sso",
  targets: { account: { id: "111", name: "acct-111" }, role: { id: role, name: role } },
})

const changingProvider = (): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [
      { name: "account", label: "Account", chosen: "afterSignIn" },
      { name: "role", label: "Role", chosen: "afterSignIn" },
    ],
    sources: [],
    requirements: [],
    names: [],
  },
  detect: () => Effect.succeed(Option.some({ identity: roleIdentity("Admin"), source: "env" })),
  targets: () => Effect.succeed(ROLES),
  select: (targets) => Effect.succeed(roleIdentity(targets.role ?? "Admin")),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
})

const UNREACHED = "/rb/unreached.mdx"
const SECRET_TENANT = "s3cr3t-tenant-id"
const UNREACHED_TEXT = [
  `<Form id="f">\n\n\`\`\`yaml\n- name: hidden\n  type: string\n  sensitive: true\n  default: plain\n\`\`\`\n\n</Form>`,
  `<ReachNamed id="unreached" inputsId="f" tenants={[{ role: "billing", label: "The ${SECRET_TENANT} books", id: "t1" }, { role: "audit", id: "{{ .inputs.hidden }}" }]} />`,
  `<Run id="deploy" command="greet" envFrom={[{ id: "unreached", tenants: ["billing"] }]} />`,
].join("\n\n")

const unreachedProvider = (): ScriptedProvider => ({
  ...changingProvider(),
  info: {
    ...changingProvider().info,
    levels: [{ name: "account", label: "Account", chosen: "afterSignIn", reach: true }],
  },
  detect: () =>
    Effect.succeedSome({
      identity: {
        principal: "me",
        kind: "user",
        method: "sso",
        targets: { account: { id: "own", name: "own" } },
      },
      source: "env",
    }),
  reach: (_level, ids) =>
    Effect.succeed(
      ids.map((id) =>
        id === "t1"
          ? {
              id,
              status: "noAccess" as const,
              message: `Ask who owns ${SECRET_TENANT}.`,
            }
          : { id, status: "reachable" as const },
      ),
    ),
})

const OFFLINE = "/rb/offline.mdx"

const offlineProvider = (): ScriptedProvider => ({
  ...changingProvider(),
  targets: () => Effect.fail(new CredentialError({ kind: "network", message: "Offline." })),
})

const REFUSING = "/rb/refusing.mdx"

const MEGABYTE = "x".repeat(1_048_000)
const NOTE = "… cut here: the provider's text is 1,048,000 characters long."
const PAGE = `${"x".repeat(MAX_PROVIDER_WORDS - NOTE.length)}${NOTE}`

const refusingProvider = (): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [],
    sources: [],
    requirements: ["scopes"],
    names: [],
  },
  detect: () =>
    Effect.fail(
      new CredentialError({
        kind: "requirementNotMet",
        message: MEGABYTE,
        unmet: [{ kind: "scopes", scopes: ["repo"] }],
      }),
    ),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
})

const RESTARTING = "/rb/restarting.mdx"
const RESTARTING_TEXT = [
  '<Form id="form">',
  "```yaml",
  "- name: region",
  "  type: string",
  "  default: eu-west-1",
  "```",
  "</Form>",
  "",
  '<CloudLogin id="swap" account="111" region="{{ .inputs.region }}" inputsId="form" />',
].join("\n")

const HOSTILE_RUNBOOK = "/rb/hostile-signin.mdx"

const INVISIBLE = "\u202e\u200b\u0007"

const HOSTILE_IDENTITY = {
  principal: `user${INVISIBLE}@fabrikam.example`,
  kind: "user" as const,
  method: "sso",
  targets: {
    tenant: { id: "t-1", name: `Fake${INVISIBLE}Fabrikam` },
    subscription: { id: "s-1", name: `Prod${INVISIBLE}uction` },
  },
  warnings: [{ message: `Verify${INVISIBLE} the roles.` }],
}

const MARKED = "[U+202E][U+200B][U+0007]"
const HOSTILE_IDENTITY_MARKED = {
  ...HOSTILE_IDENTITY,
  principal: `user${MARKED}@fabrikam.example`,
  targets: {
    tenant: { id: "t-1", name: `Fake${MARKED}Fabrikam` },
    subscription: { id: "s-1", name: `Prod${MARKED}uction` },
  },
  warnings: [{ message: `Verify${MARKED} the roles.` }],
}

const hostileProvider = (identity: typeof HOSTILE_IDENTITY): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [
      { name: "tenant", label: "Tenant", chosen: "afterSignIn" },
      { name: "subscription", label: "Subscription", chosen: "afterSignIn" },
    ],
    sources: [],
    requirements: [],
    names: [],
  },
  detect: () => Effect.succeed(Option.some({ identity, source: "env" })),
  targets: () =>
    Effect.succeed([
      { id: "t-1", name: HOSTILE_NAME },
      { id: "t-2", name: HOSTILE_NAME },
    ]),
  select: (chosen) =>
    Effect.succeed({
      ...identity,
      targets: { ...identity.targets, tenant: { id: chosen.tenant ?? "t-1", name: HOSTILE_NAME } },
    }),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
})

const closingWith =
  (closing: Effect.Effect<void>) =>
  (...scripted: Parameters<typeof testCredentialProviders>) =>
    Layer.effect(
      CredentialProviders,
      Effect.map(CredentialProviders, (inner) => ({
        open: (name: string, config: ProviderConfig) =>
          Effect.tap(inner.open(name, config), () => Effect.addFinalizer(() => closing)),
      })),
    ).pipe(Layer.provide(testCredentialProviders(...scripted)))

const served = (
  settings: SettingsChange,
  fs: FileSystemShape,
  database = memorySessionDatabase(),
  encrypts = true,
  closing: Effect.Effect<void> = Effect.void,
) =>
  serveEngine({
    registry: REGISTRY,
    appVersion: "0.31.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provideMerge(testSettingsStore(settings)),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provide(
      closingWith(closing)(
        {
          git: gitProvider,
          cloud: (config) => {
            const block = blockOfStateDir(config.stateDir)
            return block === "swap"
              ? changingProvider()
              : block === "unreached"
                ? unreachedProvider()
                : block === "offline"
                  ? offlineProvider()
                  : block === "hostile"
                    ? hostileProvider(HOSTILE_IDENTITY)
                    : block === "huge"
                      ? hostileProvider({
                          ...HOSTILE_IDENTITY,
                          principal: "p".repeat(MCP_LIMITS.maxResultChars),
                        })
                      : refusingProvider()
          },
        },
        [],
      ),
    ),
    Layer.provide(testSessionStore({ database, cipher: { available: encrypts } })),
    Layer.provide(Layer.succeed(FileSystem, fs)),
  )

const FILES = () =>
  testFileSystem(
    {
      [RUNBOOK]: RUNBOOK_TEXT,
      [PLAIN]: "# Todo",
      [HELD]: HELD_TEXT,
      [TUNING]: '<Tune id="tune" />',
      [FINISHING]: '<Wrap id="done" />',
      [LEGIT]: LEGIT_TEXT,
      [GAUGES]: GAUGES_TEXT,
      [SHARING]: SHARING_TEXT,
      [HOSTILE]: HOSTILE_TEXT,
      [HOSTILE_SCRIPT]: `echo ${h("script_text")}`,
      [HOSTILE_CONFIG]: HOSTILE_CONFIG_TEXT,
      [HOSTILE_SYNTAX]: HOSTILE_SYNTAX_TEXT,
      [ASKING]: '<Ask id="where" question="Region?" answers={["region"]} />',
      [PERSONS]: PERSONS_TEXT,
      [DESCRIBED]: DESCRIBED_TEXT,
      [LINKED]: LINKED_TEXT,
      [AGAIN]: AGAIN_TEXT,
      [EARLIER]: EARLIER_TEXT,
      [SIGNIN]: '<GitLogin id="git" />',
      [SWITCHING]: '<GitLogin id="git" form />',
      [TICKING]: TICKING_TEXT,
      [REFUSING]: '<CloudLogin id="cloud" scopes={["repo"]} />',
      [CHANGING]: '<CloudLogin id="swap" account="111" />',
      [RESTARTING]: RESTARTING_TEXT,
      [UNREACHED]: UNREACHED_TEXT,
      [OFFLINE]: '<CloudLogin id="offline" account="111" />',
      [HOSTILE_RUNBOOK]: '<CloudLogin id="hostile" />\n\n<CloudLogin id="huge" />',
      [PLANNING]: [
        '<Plan id="hostile" command="hostile" />',
        '<Plan id="marked" command="marked" />',
        '<Plan id="outputs" command="outputs" />',
      ].join("\n\n"),
      [NOTES]: [RUNBOOK_TEXT.split("\n\n")[0], '<Notes id="notes" inputsId={["config"]} />'].join(
        "\n\n",
      ),
    },
    ["/rb", "/rb/scripts"],
  )

const AGENTS: SettingsChange = { agentAccess: true }

const propertyNames = (schema: unknown): ReadonlyArray<string> => {
  if (Array.isArray(schema)) return schema.flatMap(propertyNames)
  if (typeof schema !== "object" || schema === null) return []
  const named = "properties" in schema ? schema.properties : undefined
  return [
    ...(typeof named === "object" && named !== null ? Object.keys(named) : []),
    ...Object.values(schema).flatMap(propertyNames),
  ]
}

interface Harness {
  readonly mcp: Client
  readonly person: <A, E>(command: (client: EngineClient) => Effect.Effect<A, E>) => Promise<A>
  readonly fs: FileSystemShape
}

const withTools = (
  settings: SettingsChange,
  use: (harness: Harness) => Promise<void>,
  where: ToolsServed = "window",
  database?: MemorySessionDatabase,
  encrypts?: boolean,
  closing?: Effect.Effect<void>,
) => {
  const fs = FILES()
  return Effect.runPromise(
    Effect.gen(function* () {
      const person = yield* makeInProcessClient("person")
      const agent = yield* makeInProcessClient("agent")
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      yield* Effect.promise(() => makeMcpServer(agent, "0.31.0", where).connect(serverSide))
      const mcp = new Client({ name: "test", version: "0.0.0" })
      yield* Effect.acquireRelease(
        Effect.promise(() => mcp.connect(clientSide)),
        () => Effect.promise(() => mcp.close()),
      )
      yield* Effect.tryPromise(() =>
        use({ mcp, person: (command) => Effect.runPromise(command(person)), fs }),
      )
    }).pipe(Effect.scoped, Effect.provide(served(settings, fs, database, encrypts, closing))),
  )
}

const openTrusted = (client: EngineClient, path = RUNBOOK) =>
  Effect.gen(function* () {
    const result = yield* client.OpenSession({ path })
    if (result._tag !== "Opened") throw new Error("the runbook did not open")
    const { session } = result.session
    yield* client.TrustSession({ session, hash: result.session.trust.hash })
    return session
  })

const call = async (mcp: Client, name: string, args: Record<string, unknown>) => {
  const result = await mcp.callTool({ name, arguments: args })
  const content = result.content as ReadonlyArray<{ readonly type: string; readonly text: string }>
  return {
    isError: result.isError === true,
    text: content.map((part) => part.text).join("\n"),
    structured: result.structuredContent as Record<string, any> | undefined,
  }
}

const blockId = Schema.decodeSync(BlockId)

describe("the MCP tools", () => {
  it("lists one tool per agent command, each taking no key its payload lacks and answering a result", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const described = Object.values(TOOLS)
      expect(tools.map((tool) => tool.name).sort()).toEqual(described.map((t) => t.name).sort())
      for (const tool of tools) {
        const descriptor = described.find((t) => t.name === tool.name)
        expect(tool.title).toBe(descriptor?.title)
        expect(tool.description).toBe(descriptor?.description)
        expect(tool.inputSchema.additionalProperties).toBe(false)
        expect(JSON.stringify(tool.inputSchema)).not.toContain('"additionalProperties":true')
        expect(tool.outputSchema?.required).toEqual(["result"])
        expect(tool.annotations?.readOnlyHint).toBe(descriptor?.hints.readOnlyHint)
        expect(tool.annotations?.destructiveHint).toBe(descriptor?.hints.destructiveHint)
      }
      const reset = tools.find((tool) => tool.name === "reset_block")
      expect(JSON.stringify(reset?.outputSchema?.properties)).toContain('"enum":["reset"]')
      for (const name of ["cancel_block", "reset_block"])
        expect(tools.find((tool) => tool.name === name)?.annotations?.destructiveHint).toBe(true)
    })
  })

  it("holds once, in its `$defs`, each big schema every member of a field's view has, in a tool that answers field views", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      for (const name of ["confirm_inputs", "get_block"]) {
        const schema = tools.find((tool) => tool.name === name)?.outputSchema
        const text = JSON.stringify(schema)
        const defs: Record<string, unknown> = Object.assign({}, schema?.["$defs"])
        const times = (part: string) => text.split(part).length - 1
        expect(
          ["ValueLine", "ValidationView", "FieldValueView"].map((id) => [
            name,
            id,
            defs[id] === undefined ? 0 : times(JSON.stringify(defs[id])),
          ]),
        ).toEqual(["ValueLine", "ValidationView", "FieldValueView"].map((id) => [name, id, 1]))
        expect(times(`"$ref":"#/$defs/ValueLine"`)).toBe(FieldView.members.length)
      }
    })
  })

  it("takes no key of a field's view, or of its rules, in any tool's input, but the value and parts a field is set with", async () => {
    const rules = Schema.toStandardJSONSchemaV1(Schema.toCodecJson(ValidationView))["~standard"]
    const shown = new Set([
      ...FieldView.members.flatMap((member) => Object.keys(member.fields)),
      ...propertyNames(rules.jsonSchema.input({ target: "draft-2020-12" })),
    ])
    for (const setWith of ["value", "parts"]) shown.delete(setWith)
    expect([...shown]).toEqual(expect.arrayContaining(["multiline", "items", "min", "pattern"]))
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      expect(tools.length).toBeGreaterThan(0)
      for (const tool of tools)
        expect([
          tool.name,
          propertyNames(tool.inputSchema).filter((key) => shown.has(key)),
        ]).toEqual([tool.name, []])
    })
  })

  it("says where no window is open that nothing awaits approval and the agent answers a block's question itself, and beside the window that the person answers there, with the same tools either way", async () => {
    const listed = async (where: ToolsServed) => {
      let said = {
        tools: [] as Awaited<ReturnType<Client["listTools"]>>["tools"],
        instructions: "",
      }
      await withTools(
        AGENTS,
        async ({ mcp }) => {
          said = { tools: (await mcp.listTools()).tools, instructions: mcp.getInstructions() ?? "" }
        },
        where,
      )
      const of = (name: string) => said.tools.find((tool) => tool.name === name)?.description ?? ""
      return { ...said, of }
    }
    const [headless, window] = [await listed("headless"), await listed("window")]
    expect(headless.tools.map((tool) => [tool.name, tool.inputSchema, tool.outputSchema])).toEqual(
      window.tools.map((tool) => [tool.name, tool.inputSchema, tool.outputSchema]),
    )
    const NO_WINDOW = /no window is open/i
    const NO_APPROVAL = /nothing awaits the person's approval/i
    const ANSWER_IT = "`answer: { choice, subject }`"

    for (const text of [
      headless.instructions,
      headless.of("run_block"),
      headless.of("act_on_block"),
    ]) {
      expect(text).toMatch(NO_WINDOW)
      expect(text).toMatch(NO_APPROVAL)
      expect(text).not.toContain("wait_for_block")
    }
    expect(headless.of("open_session")).toMatch(NO_WINDOW)
    expect(headless.instructions).toMatch(/you answer a block's question yourself/i)
    const run = headless.of("run_block")
    expect(run).toContain(ANSWER_IT)
    expect(run).toContain("cancel_block")
    expect(run.indexOf(ANSWER_IT)).toBeLessThan(run.indexOf("ahead: true"))
    expect(headless.of("wait_for_block")).toMatch(NO_WINDOW)
    expect(headless.of("wait_for_block")).toMatch(/don't wait/i)
    expect(run).toMatch(/no window is open to answer, so you do/i)
    expect(run).toMatch(
      /`ahead: true`[^]*only as your own explicit answer to any question the block may ask/,
    )
    expect(run).toContain("OutputChanged means nothing was written")
    expect(run).toMatch(/No window is open for the person to accept in: put the files back/)
    expect(window.of("run_block")).toContain("OutputChanged means nothing was written")
    expect(window.of("run_block")).toMatch(/they can accept it in the window's Pending tab/)
    expect(window.of("run_block")).not.toMatch(/put the files back/)
    for (const said of [headless, window])
      expect(said.of("run_block")).toMatch(
        /While `nextFiles` is `Rendering` or `Failed`, it is refused NextFilesChanged/,
      )
    expect(headless.of("act_on_block")).not.toMatch(/may await/i)
    expect(window.of("run_block")).toMatch(
      /The person may answer in the window: follow with wait_for_block\./,
    )
    expect(window.of("run_block")).toContain(
      "Or answer it yourself: run it again with `answer: { choice, subject }`, the key of a choice that isn't personOnly and the subject the block asks about, or withdraw the question with cancel_block, unless the person's own run met it.",
    )

    for (const text of [
      window.instructions,
      window.of("run_block"),
      window.of("act_on_block"),
      window.of("open_session"),
      window.of("wait_for_block"),
    ]) {
      expect(text).not.toMatch(NO_WINDOW)
      expect(text).not.toMatch(NO_APPROVAL)
    }
    for (const text of [window.instructions, window.of("run_block"), window.of("act_on_block")]) {
      expect(text).toMatch(/window/)
      expect(text).toContain("wait_for_block")
    }
    for (const said of [headless, window]) {
      expect(said.of("run_block")).toContain(
        "Only the person gives a `personOnly` choice: yours is Forbidden. A choice the block, or in a reply the question, doesn't offer is Refused NotOffered.",
      )
      expect(said.of("run_block")).toContain(
        "Asked means the block asks a question before its run, and nothing ran: get_block's `question` says what it is about (`subject`), its heading and message, and its `choices`, each a `key` and `label` with what it `does`, or `personOnly` with any `effects` it has beyond the block's.",
      )
      expect(said.of("cancel_block")).toContain(
        "With `subject`, what that question is about, it withdraws that question only, and nothing else: `notAsked` when the block no longer asks it, as once the person answered it.",
      )
      for (const name of ["run_block", "cancel_block", "reset_block", "wait_for_block"])
        expect(said.of(name)).not.toMatch(/folder/i)
    }
  })

  it("answers a success as { result }, its text the same JSON, and a typed error as { error }", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const { name } = await person((client) => client.GetSession({ session }))
      const listed = await call(mcp, "list_sessions", {})
      expect(listed.isError).toBe(false)
      expect(name).toMatch(/^[a-z]+-[a-z]+$/)
      expect(listed.structured).toEqual({
        result: [{ session, name, path: RUNBOOK, blocks: 3, openedBy: "person" }],
      })
      expect(JSON.parse(listed.text)).toEqual(listed.structured)
      expect(
        await call(mcp, "get_session", { session: "00000000-0000-7000-8000-0000000000ff" }),
      ).toMatchObject({
        isError: true,
        structured: {
          error: { _tag: "UnknownSession", session: "00000000-0000-7000-8000-0000000000ff" },
        },
      })
      expect((await call(mcp, "get_session", { session: "nope" })).text).toBe(
        "Input validation error: Invalid arguments for tool get_session: session: Expected a session id",
      )
      expect(await call(mcp, "close_session", { session })).toMatchObject({
        isError: true,
        structured: {
          error: { _tag: "Forbidden", command: "CloseSession", reason: "openedByPerson" },
        },
      })
      expect((await call(mcp, "reset_block", { session, block: "greet" })).structured).toEqual({
        result: "reset",
      })
    })
  })

  it("sends every call as an agent: with confirmAgentRuns on, a run waits for the person's approval", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const run = await call(mcp, "run_block", { session, block: "greet" })
      expect(run.structured?.result._tag).toBe("AwaitingApproval")
      const view = await call(mcp, "get_session", { session })
      const greet = view.structured?.result.blocks.find(
        (b: { block: string }) => b.block === "greet",
      )
      expect(greet?.approval).toEqual({
        approval: run.structured?.result.approval,
        block: "greet",
        action: "run",
        nextRunVersion: expect.any(String),
      })
      const claimed = await call(mcp, "run_block", { session, block: "greet", origin: "person" })
      expect(claimed.isError).toBe(true)
      expect(claimed.text).toContain("origin")
    })
  })

  it("refuses set_inputs on a step's own form while the step runs, with setValues out of its actions until the run ends", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, TUNING))
      const tune = { session, block: "tune" }
      const block = async () => (await call(mcp, "get_block", tune)).structured?.result
      const enter = async (region: string) =>
        (await call(mcp, "set_inputs", { ...tune, values: { region } })).structured?.result
      await person((client) => client.RunBlock({ session, block: blockId("tune") }))

      expect((await enter("us"))?.rejected).toEqual({
        region: "Not entered, because tune is running. Try again when the run ends.",
      })
      const running = await block()
      expect(running?.status._tag).toBe("Running")
      expect(running?.actions).not.toContain("setValues")
      expect(running?.fields).toMatchObject([
        { name: "region", value: { _tag: "Shown", value: "eu" } },
      ])

      await person((client) => client.CancelBlock({ session, block: blockId("tune") }))
      await call(mcp, "wait_for_block", tune)
      expect((await block())?.actions).toContain("setValues")
      expect((await enter("us"))?.rejected).toEqual({})
      expect((await block())?.fields).toMatchObject([
        { name: "region", value: { _tag: "Shown", value: "us" } },
      ])
    })
  })

  it("says in `canRun`, in get_session and get_block, whether a block can run", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, TUNING))
      const tune = { session, block: "tune" }
      const read = async () => {
        const view = await call(mcp, "get_session", { session })
        const summary = view.structured?.result.blocks.find(
          (b: { block: string }) => b.block === "tune",
        )
        const block = (await call(mcp, "get_block", tune)).structured?.result
        return [summary?.canRun, block?.canRun]
      }
      const ready = { _tag: "Ready" }
      expect(await read()).toEqual([ready, ready])

      await person((client) => client.RunBlock({ session, block: blockId("tune") }))
      const running = { _tag: "Running" }
      expect(await read()).toEqual([running, running])
    })
  })

  it("offers no `submit`, `follows` or `values` in run_block, and refuses each as any key it doesn't name", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const { tools } = await mcp.listTools()
      const offered = propertyNames(tools.find((tool) => tool.name === "run_block")?.inputSchema)
      expect(offered).toContain("block")
      expect(offered).not.toContain("submit")
      expect(offered).not.toContain("follows")
      expect(offered).not.toContain("values")
      const name = "00000000-0000-4000-8000-000000000001"
      const refusal = async (key: string, value: unknown) => {
        const run = await call(mcp, "run_block", { session, block: "greet", [key]: value })
        return [run.isError, run.structured, run.text.replaceAll(key, "KEY")]
      }
      const unknown = await refusal("nonsense", name)
      expect(unknown[0]).toBe(true)
      expect(await refusal("submit", name)).toEqual(unknown)
      expect(await refusal("follows", [{ form: "greet", submit: name }])).toEqual(unknown)
      expect(await refusal("values", { name: "World" })).toEqual(unknown)
      const view = await call(mcp, "get_session", { session })
      expect(view.text).not.toContain('"approval"')
    })
  })

  it("names no refused forms in run_block's output schema or in its answer", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const offered = propertyNames(tools.find((tool) => tool.name === "run_block")?.outputSchema)
      expect(offered).toContain("by")
      expect(offered).not.toContain("refusedForms")
    })
    const config = blockId("config")
    const by = [{ _tag: "WaitingFor", block: config, capability: "values" }] as const
    const answer = AGENT_RESULTS.RunBlock?.encode?.({
      _tag: "Refused",
      reason: { _tag: "Blocked", by, refusedForms: [config] },
    })
    expect(await Effect.runPromise(answer ?? Effect.void)).toStrictEqual({
      _tag: "Refused",
      reason: { _tag: "Blocked", by },
    })
  })

  it("refuses at once, in words that send the agent to the window, a run in a session the agent opened, and takes no approval for it", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      await person(openTrusted)
      const opened = await call(mcp, "open_session", { path: RUNBOOK })
      const session = opened.structured?.result.session.session
      const listed = await call(mcp, "list_sessions", {})
      expect(listed.structured?.result.map((s: { openedBy: string }) => s.openedBy)).toEqual([
        "person",
        "agent",
      ])
      const run = await call(mcp, "run_block", { session, block: "greet" })
      expect(run.isError).toBe(false)
      expect(run.structured?.result).toEqual({
        _tag: "Refused",
        reason: {
          _tag: "OpenedByAgent",
          message: expect.stringContaining("ask them to open the runbook in the window"),
        },
      })
      const view = await call(mcp, "get_session", { session })
      expect(view.text).not.toContain('"approval"')
    })
  })

  it("refuses an agent's run_block, cancel_block and reset_block in instruction mode at once, as a tool error saying it is on, and asks the person nothing", async () => {
    await withTools({ agentAccess: true, instructionMode: true }, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      for (const [tool, command] of [
        ["run_block", "RunBlock"],
        ["cancel_block", "CancelBlock"],
        ["reset_block", "ResetBlock"],
      ] as const) {
        const refused = await call(mcp, tool, { session, block: "greet" })
        expect([tool, refused.isError, refused.structured]).toMatchObject([
          tool,
          true,
          { error: { _tag: "InstructionModeOn", command } },
        ])
        expect(refused.text).toMatch(/instruction mode/i)
      }
      const view = await call(mcp, "get_session", { session })
      const greet = view.structured?.result.blocks.find(
        (b: { block: string }) => b.block === "greet",
      )
      expect(greet?.approval).toBeUndefined()
      expect(greet?.status).toEqual({ _tag: "Idle" })
    })
  })

  it("describes an answer to a block's question, saying an agent's personOnly choice is Forbidden, the subject a reply names, and what an answer ahead skips", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const run = tools.find((tool) => tool.name === "run_block")
      type Described = { readonly description?: string }
      const answer = run?.inputSchema.properties?.["answer"] as
        | (Described & {
            readonly anyOf?: ReadonlyArray<{
              readonly properties?: Record<string, Described>
              readonly required?: ReadonlyArray<string>
            }>
          })
        | undefined
      expect(answer?.description).toContain("get_block's question")
      const [reply, ahead] = answer?.anyOf ?? []
      expect([reply?.required, ahead?.required]).toEqual([
        ["choice", "subject"],
        ["choice", "ahead"],
      ])
      for (const variant of [reply, ahead])
        expect(variant?.properties?.["choice"]?.description).toContain(
          "An agent's choice that is personOnly is Forbidden; one the block doesn't offer is Refused NotOffered.",
        )
      expect(reply?.properties?.["subject"]?.description).toContain("get_block's question.subject")
      expect(ahead?.properties?.["ahead"]?.description).toContain(
        "It skips the question and its checks",
      )
      expect(run?.description).toContain("`ahead: true` in place of `subject`")
    })
  })

  it("holds a question's choice and a block's notice once each, in its `$defs`, though a non-empty list names its element twice", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const held = {
        open_session: ["ChoiceView"],
        get_session: ["ChoiceView"],
        get_block: ["ChoiceView", "NoticeView"],
        wait_for_block: ["ChoiceView", "NoticeView"],
        read_events: ["ChoiceView"],
      }
      for (const [name, ids] of Object.entries(held)) {
        const schema = tools.find((tool) => tool.name === name)?.outputSchema
        const text = JSON.stringify(schema)
        const defs: Record<string, unknown> = Object.assign({}, schema?.["$defs"])
        const times = (part: string) => text.split(part).length - 1
        for (const id of ids) {
          expect([name, id, defs[id] === undefined ? 0 : times(JSON.stringify(defs[id]))]).toEqual([
            name,
            id,
            1,
          ])
          expect([name, id, times(`"$ref":"#/$defs/${id}"`)]).toEqual([name, id, 2])
        }
      }
    })
  })

  it("holds a file a session's trust names as changed once, in its `$defs`, though a non-empty list names its element twice", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      for (const name of ["open_session", "get_session", "read_events"]) {
        const schema = tools.find((tool) => tool.name === name)?.outputSchema
        const text = JSON.stringify(schema)
        const defs: Record<string, unknown> = Object.assign({}, schema?.["$defs"])
        const times = (part: string) => text.split(part).length - 1
        expect([name, times('"added"'), times(`"$ref":"#/$defs/TrustChange"`)]).toEqual([
          name,
          1,
          2,
        ])
        expect([name, JSON.stringify(defs["TrustChange"]).includes('"added"')]).toEqual([
          name,
          true,
        ])
      }
    })
  })

  it("holds in its `$defs`, once, each part a block's summary, view or place in the document repeats, and refers to it from each class that has it", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const summary = { BlockStatus: 3, Actions: 4, RunNeedsInput: 2 }
      const view = {
        ...summary,
        FieldView: 2,
        Sections: 2,
        FilesOnDisk: 4,
        Sequence: 4,
        ViewDataView: 3,
        Instruction: 2,
        Outputs: 3,
      }
      const held = {
        get_block: view,
        wait_for_block: view,
        get_session: summary,
        open_session: summary,
        get_document: {
          Span: 9,
          Index: 11,
          MarkdownTrees: 5,
          ShowCondition: 2,
          Effects: 2,
          Page: 2,
          ConfigErrors: 4,
        },
      }
      for (const [name, ids] of Object.entries(held)) {
        const schema = tools.find((tool) => tool.name === name)?.outputSchema
        const text = JSON.stringify(schema)
        const defs: Record<string, unknown> = Object.assign({}, schema?.["$defs"])
        for (const [id, classes] of Object.entries(ids))
          expect([name, id, id in defs, text.split(`"$ref":"#/$defs/${id}"`).length - 1]).toEqual([
            name,
            id,
            true,
            classes,
          ])
      }
    })
  })

  it("says what a task's question and notices are where an agent reads them: get_block, get_session and read_events, wherever served", async () => {
    for (const where of ["window", "headless"] as const)
      await withTools(
        AGENTS,
        async ({ mcp }) => {
          const { tools } = await mcp.listTools()
          const of = (name: string) => tools.find((tool) => tool.name === name)?.description ?? ""
          expect(of("get_block")).toContain(
            "Present only while it holds: a task's `question`, the question it asks before its run, which run_block answers and cancel_block withdraws; and its `notices`, the warnings under its description, each a heading and a message, such as that its run used the PATH from before, until its next run starts or it is reset.",
          )
          expect(of("get_session")).toContain(
            "A task's `question` is the question it asks before its run, which run_block answers and cancel_block withdraws; the warnings under its description, its `notices`, show in get_block.",
          )
          expect(of("read_events")).toContain(
            "QuestionChanged gives a task's `question` as it is now, or none once it went, and NoticesChanged says its `notices` changed: get_block reads them.",
          )
        },
        where,
      )
  })

  it("tells an agent which outputs a resumed session took back from an earlier run: get_block's `fromEarlierRun`, with the outputs still given", async () => {
    const database = memorySessionDatabase()
    await withTools(
      AGENTS,
      async ({ person }) => {
        await person((client) =>
          Effect.gen(function* () {
            const session = yield* openTrusted(client, EARLIER)
            for (const block of ["clone", "scan"]) {
              yield* client.RunBlock({ session, block: blockId(block) })
              yield* client.WaitForBlock({ session, block: blockId(block), timeoutMillis: 10_000 })
            }
          }),
        )
      },
      "window",
      database,
    )
    await withTools(
      AGENTS,
      async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, EARLIER))
        const scan = await call(mcp, "get_block", { session, block: "scan" })
        expect(scan.structured?.result.status).toEqual({ _tag: "Done", outcome: "success" })
        expect(scan.structured?.result.fromEarlierRun).toBe(true)
        expect(scan.structured?.result.outputs).toEqual({
          greeting: { _tag: "Shown", value: "hi" },
        })
        const clone = await call(mcp, "get_block", { session, block: "clone" })
        expect(clone.structured?.result.fromEarlierRun).toBeUndefined()
        const outputs = await call(mcp, "get_outputs", { session })
        expect(outputs.structured?.result.scan).toEqual({
          greeting: { _tag: "Shown", value: "hi" },
        })
        const { tools } = await mcp.listTools()
        const of = (name: string) => tools.find((tool) => tool.name === name)?.description ?? ""
        expect(of("get_block")).toContain("`fromEarlierRun`")
        expect(of("get_outputs")).toContain("get_block's `fromEarlierRun`")
      },
      "window",
      database,
    )
  })

  it("lists in a field's `fromEarlierRun` only the blocks whose outputs a chip of it still reads: one the agent entered a value in place of is dropped", async () => {
    const database = memorySessionDatabase()
    await withTools(
      AGENTS,
      async ({ person }) => {
        await person((client) =>
          Effect.gen(function* () {
            const session = yield* openTrusted(client, EARLIER)
            for (const block of ["clone", "scan"]) {
              yield* client.RunBlock({ session, block: blockId(block) })
              yield* client.WaitForBlock({ session, block: blockId(block), timeoutMillis: 10_000 })
            }
          }),
        )
      },
      "window",
      database,
    )
    await withTools(
      AGENTS,
      async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, EARLIER))
        const marks = async () => {
          const { structured } = await call(mcp, "get_block", { session, block: "report" })
          const listed: Array<Record<string, any>> = structured?.result.fields ?? []
          return Object.fromEntries(listed.map((field) => [field["name"], field["fromEarlierRun"]]))
        }
        expect(await marks()).toEqual({ title: ["scan"], subtitle: ["scan"] })
        const replaced = await call(mcp, "set_inputs", {
          session,
          block: "report",
          values: {},
          parts: { title: [{ key: "outputs.scan.greeting", value: "mine" }] },
        })
        expect(replaced.structured?.result.rejected).toEqual({})
        expect(await marks()).toEqual({ title: undefined, subtitle: ["scan"] })
      },
      "window",
      database,
    )
  })

  it("refuses an agent's answer to a block that asks no question as NotOffered, naming no choice, and runs nothing", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const run = await call(mcp, "run_block", {
        session,
        block: "greet",
        answer: { choice: "delete", ahead: true },
      })
      expect(run.structured).toEqual({
        result: { _tag: "Refused", reason: { _tag: "NotOffered", offered: [] } },
      })
      const subjectless = await call(mcp, "run_block", {
        session,
        block: "greet",
        answer: { choice: "use" },
      })
      expect(subjectless.isError).toBe(true)
      expect(subjectless.text).toContain("Input validation error")
      expect(subjectless.text).toContain("answer")
      const view = await call(mcp, "get_block", { session, block: "greet" })
      expect(view.structured?.result.approval).toBeUndefined()
      expect(view.structured?.result.log).toBeUndefined()
    })
  })

  it("runs an agent's Update over a block's files as it wrote them, and refuses one over a person's change OutputChanged, naming no file and quoting none", async () => {
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person, fs }) => {
      const session = await person((client) => openTrusted(client, NOTES))
      await person((client) => client.RunBlock({ session, block: blockId("config") }))
      const notes = { session, block: "notes" }
      const written = `/work/${session}/generated/region.txt`
      const update = async (region: string) => {
        await call(mcp, "set_inputs", { session, block: "config", values: { region } })
        await call(mcp, "wait_for_block", notes)
        const run = await call(mcp, "run_block", notes)
        await call(mcp, "wait_for_block", notes)
        return run
      }
      await call(mcp, "confirm_inputs", { session, block: "config" })
      expect((await call(mcp, "run_block", notes)).structured?.result._tag).toBe("Started")
      await call(mcp, "wait_for_block", notes)
      expect((await update("eu-west-1")).structured?.result._tag).toBe("Started")
      expect(await Effect.runPromise(fs.readFile(written))).toBe("eu-west-1\n")

      await Effect.runPromise(fs.writeFile(written, `${SECRET_TYPED}\n`))
      const refused = await update("ap-south-1")
      expect(refused.isError).toBe(false)
      expect(refused.structured).toEqual({
        result: { _tag: "Refused", reason: { _tag: "OutputChanged" } },
      })
      expect(refused.text).not.toContain(SECRET_TYPED)
      expect(refused.text).not.toContain("region.txt")
      expect(await Effect.runPromise(fs.readFile(written))).toBe(`${SECRET_TYPED}\n`)
    })
  })

  it("refuses arguments that do not decode before the engine sees them, naming each path and quoting no value", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const before = await person((client) => client.GetSession({ session }))
      const malformed = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: SECRET_TYPED,
        token: SECRET_TYPED,
      })
      expect(malformed.isError).toBe(true)
      expect(malformed.text).toContain("Input validation error")
      expect(malformed.text).toContain("values")
      expect(malformed.text).toContain("token")
      const nested = await call(mcp, "act_on_block", {
        session,
        block: "config",
        action: { _tag: "Cancel", password: SECRET_TYPED },
      })
      expect(nested.isError).toBe(true)
      expect(nested.text).toContain("password")
      const tooMany = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`f${i}`, SECRET_TYPED])),
      })
      expect(tooMany.isError).toBe(true)
      expect(tooMany.text).toContain("Expected at most 256 values, got 257.")
      const wide = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: {
          region: Array.from({ length: MCP_LIMITS.maxArgumentElements }, () => SECRET_TYPED),
        },
      })
      expect(wide.isError).toBe(true)
      expect(wide.text).toContain(
        `more than the maximum of ${MCP_LIMITS.maxArgumentElements} elements`,
      )
      for (const refused of [malformed, nested, tooMany, wide]) {
        expect(refused.text).not.toContain(SECRET_TYPED)
        expect(JSON.stringify(refused.structured ?? {})).not.toContain(SECRET_TYPED)
      }
      expect(await person((client) => client.GetSession({ session }))).toEqual(before)
    })
  })

  it("rejects an agent's value for a field the block's view sets, and says so in the field", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, ASKING))
      const set = await call(mcp, "set_inputs", {
        session,
        block: "where",
        values: { region: "us-east-1" },
      })
      expect(set.structured?.result.rejected).toEqual({
        region: '"region" is set by the block\'s view in the window, not by an agent.',
      })
      const block = await call(mcp, "get_block", { session, block: "where" })
      expect(block.structured?.result.fields).toEqual([
        expect.objectContaining({ name: "region", readOnly: "view" }),
      ])
      expect(block.structured?.result.fields[0]).not.toHaveProperty("value")
    })
  })

  it("tells an agent a text field is markdown, in get_block's field", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, DESCRIBED))
      const block = await call(mcp, "get_block", { session, block: "pr" })
      expect(block.structured?.result.fields).toEqual([
        expect.objectContaining({ name: "body", multiline: true, markdown: true }),
      ])
    })
  })

  it("rejects an agent's value and its parts for a field only the person sets, and enters neither", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, PERSONS))
      const set = await call(mcp, "set_inputs", {
        session,
        block: "pick",
        values: { checkout: "/tmp/elsewhere" },
      })
      const parts = await call(mcp, "set_inputs", {
        session,
        block: "pick",
        values: {},
        parts: { checkout: [{ key: "inputs.project", value: "elsewhere" }] },
      })
      const refused = {
        checkout: '"checkout" is set by the person, in the window, not by an agent.',
      }
      expect(set.structured?.result.rejected).toEqual(refused)
      expect(parts.structured?.result.rejected).toEqual(refused)
      const block = await call(mcp, "get_block", { session, block: "pick" })
      const checkout = block.structured?.result.fields.find(
        (field: Record<string, unknown>) => field["name"] === "checkout",
      )
      expect(checkout).toMatchObject({
        setBy: "person",
        resolvedValue: { _tag: "Shown", value: "/home/acme" },
      })
      expect(checkout?.parts?.[0]?.value[1]).toMatchObject({
        _tag: "Part",
        key: "inputs.project",
        state: { _tag: "Ready", value: { _tag: "Shown", value: "acme" } },
      })
    })
  })

  it("shows an agent the ticks a person makes, in get_session and read_events, and has no tool that ticks, as a tool nor a call", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const { tools } = await mcp.listTools()
      expect(tools.filter((tool) => /tick/i.test(tool.name))).toEqual([])
      expect(tools.find((tool) => tool.name === "get_session")?.description).toContain("`ticks`")
      expect(tools.find((tool) => tool.name === "read_events")?.description).toContain(
        "TickChanged",
      )
      const session = await person((client) => openTrusted(client, TICKING))
      const { tree } = await person((client) => client.GetDocument({ session }))
      const keys = Array.from(
        JSON.stringify(tree).matchAll(/"tick":"([0-9a-f]{16})"/g),
        ([, key]) => Schema.decodeSync(TickKey)(key!),
      )
      expect(keys).toHaveLength(2)
      expect((await call(mcp, "get_session", { session })).structured?.result).not.toHaveProperty(
        "ticks",
      )
      const refused = await call(mcp, "tick_item", { session, tick: keys[0], ticked: true }).then(
        () => "answered",
        (error: Error) => error.message,
      )
      expect(refused).toMatch(/tick_item not found/)
      await person((client) => client.TickItem({ session, tick: keys[0]!, ticked: true }))
      await person((client) => client.TickItem({ session, tick: keys[1]!, ticked: false }))
      const view = await call(mcp, "get_session", { session })
      expect(view.isError).toBe(false)
      expect(view.structured?.result.ticks).toEqual({ [keys[0]!]: true, [keys[1]!]: false })
      const read = await call(mcp, "read_events", { session, limit: 1000 })
      expect(
        read.structured?.result.events
          .filter((envelope: { event: { _tag: string } }) => envelope.event._tag === "TickChanged")
          .map((envelope: { event: object }) => envelope.event),
      ).toEqual([
        { _tag: "TickChanged", tick: keys[0], ticked: true },
        { _tag: "TickChanged", tick: keys[1], ticked: false },
      ])
    })
  })

  it("says through get_session's schema that a save reloads a session the person opened so, and gives an agent no way to reload it", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) =>
        Effect.map(client.OpenSession({ path: RUNBOOK, watch: "runbook" }), (result) => {
          if (result._tag !== "Opened") throw new Error("the runbook did not open")
          return result.session.session
        }),
      )
      const view = await call(mcp, "get_session", { session })
      expect(view.isError).toBe(false)
      expect(view.structured?.result.reloadsOnSave).toBe(true)
      const { tools } = await mcp.listTools()
      expect(
        tools.map((tool) => tool.name).filter((name) => /reload|app_command/.test(name)),
      ).toEqual([])
    })
  })

  it("says, through each tool's schema, which block finished the session: get_session's `finished` and read_events' SessionFinished", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, FINISHING))
      expect((await call(mcp, "get_session", { session })).structured?.result).not.toHaveProperty(
        "finished",
      )
      await person((client) =>
        Effect.andThen(client.RunBlock({ session, block: blockId("done") }), () =>
          client.WaitForBlock({ session, block: blockId("done"), timeoutMillis: 10_000 }),
        ),
      )
      const view = await call(mcp, "get_session", { session })
      expect(view.isError).toBe(false)
      const finished = view.structured?.result.finished
      expect(finished).toEqual({ at: expect.any(String), block: "done" })
      const read = await call(mcp, "read_events", { session, limit: 1000 })
      const ended = read.structured?.result.events.filter(
        (envelope: { event: { _tag: string } }) => envelope.event._tag === "SessionFinished",
      )
      expect(ended).toEqual([
        expect.objectContaining({
          at: finished.at,
          event: { _tag: "SessionFinished", block: "done" },
        }),
      ])
    })
  })

  it("says, through get_block's schema, the exit code that made a run a warning, on a Done status", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const tagged = (schema: unknown, tag: string): ReadonlyArray<Record<string, unknown>> => {
        if (typeof schema !== "object" || schema === null) return []
        const parts = Object.values(schema).flatMap((part) => tagged(part, tag))
        const props = (schema as { properties?: { _tag?: { enum?: unknown; const?: unknown } } })
          .properties
        const named =
          props?._tag?.const === tag || JSON.stringify(props?._tag?.enum) === `["${tag}"]`
        return named ? [props as Record<string, unknown>, ...parts] : parts
      }
      const done = tagged(tools.find((tool) => tool.name === "get_block")?.outputSchema, "Done")
      expect(done.length).toBeGreaterThan(0)
      for (const props of done) expect(Object.keys(props)).toContain("exitCode")
    })
  })

  it("says, through each tool's schema, that the session is not being saved, and why: get_session's `notSaved` and read_events' NotSavedChanged", async () => {
    const database = memorySessionDatabase()
    await withTools(
      AGENTS,
      async ({ mcp, person }) => {
        const session = await person(openTrusted)
        database.failing.add("putEvent")
        await person((client) =>
          client.SetValues({ session, block: blockId("config"), values: { region: "eu-west-1" } }),
        )
        const view = await call(mcp, "get_session", { session })
        expect(view.isError).toBe(false)
        const notSaved = view.structured?.result.notSaved
        expect(notSaved).toEqual({
          message: expect.stringContaining("The session store could not putEvent: disk error"),
        })
        const read = await call(mcp, "read_events", { session, limit: 1000 })
        expect(
          read.structured?.result.events
            .map((envelope: { event: { _tag: string } }) => envelope.event)
            .filter((event: { _tag: string }) => event._tag === "NotSavedChanged"),
        ).toEqual([{ _tag: "NotSavedChanged", notSaved }])
      },
      "window",
      database,
    )
  })

  it("says that the runbook's file changed since the session read it: get_session's `runbookOnDisk` and read_events' RunbookOnDiskChanged", async () => {
    await withTools(AGENTS, async ({ mcp, fs }) => {
      const opened = await call(mcp, "open_session", { path: RUNBOOK, watch: "notice" })
      const session = opened.structured?.result.session.session
      const onDisk = async () =>
        (await call(mcp, "get_session", { session })).structured?.result.runbookOnDisk
      expect(await onDisk()).toBeUndefined()
      await Effect.runPromise(fs.writeFile(RUNBOOK, "# Saved since"))
      for (let i = 0; i < 300 && (await onDisk()) === undefined; i++) await Bun.sleep(10)
      const changed = { _tag: "Changed", hash: runbookHash("# Saved since") }
      expect(await onDisk()).toEqual(changed)
      const read = await call(mcp, "read_events", { session, limit: 1000 })
      expect(
        read.structured?.result.events
          .map((envelope: { event: { _tag: string } }) => envelope.event)
          .filter((event: { _tag: string }) => event._tag === "RunbookOnDiskChanged"),
      ).toEqual([{ _tag: "RunbookOnDiskChanged", runbookOnDisk: changed }])
    })
  })

  it("says in get_session that an app that can't encrypt saves no progress", async () => {
    await withTools(
      AGENTS,
      async ({ mcp, person }) => {
        const session = await person(openTrusted)
        const { isError, structured } = await call(mcp, "get_session", { session })
        expect(isError).toBe(false)
        expect(structured?.result.notSaved).toEqual({
          message:
            "Your progress isn't being saved. Runbooks will forget what you do here when you close this runbook, switch sessions or quit. The session's files are kept.",
          unencrypted: true,
        })
      },
      "window",
      undefined,
      false,
    )
  })

  it("says, through each tool's schema, what a block reads for its view: get_block's `viewData`, and get_session's `shown`", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const schemaOf = (name: string) =>
        JSON.stringify(tools.find((tool) => tool.name === name)?.outputSchema)
      for (const name of ["get_block", "get_session"]) {
        const schema = schemaOf(name)
        expect(schema).toContain('"viewData"')
        for (const state of [
          "Waiting",
          "Reading",
          "Read",
          "TooLarge",
          "SessionFull",
          "Unencodable",
          "ReadFailed",
          "TookTooLong",
        ])
          expect(schema).toContain(`"${state}"`)
        expect(schema).not.toContain('"folders"')
        expect(schema).not.toContain('"preview"')
      }
      const getBlock = tools.find((tool) => tool.name === "get_block")?.description
      expect(getBlock).toContain(
        "has `viewData` once the session is trusted, and the values in instruction mode too:",
      )
      expect(getBlock).toContain(
        "the block's own, given under View data on its page: https://runbooks.gruntwork.io/authoring/blocks/ and the block's tag in lower case",
      )
    })
  })

  it("opens an agent's session trusted on a runbook the person trusts until it changes, and says so, as open_session's words do", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      await person((client) =>
        Effect.gen(function* () {
          const result = yield* client.OpenSession({ path: RUNBOOK })
          if (result._tag !== "Opened") throw new Error("the runbook did not open")
          const { session, trust } = result.session
          yield* client.TrustSession({ session, hash: trust.hash, remember: true })
        }),
      )
      const opened = await call(mcp, "open_session", { path: RUNBOOK })
      expect(opened.isError).toBe(false)
      const trust = opened.structured?.["result"]?.session?.trust
      expect(trust).toEqual({ trusted: true, hash: trust?.hash, remembered: true })
      const { tools } = await mcp.listTools()
      const words = tools.find((tool) => tool.name === "open_session")?.description
      expect(words).toContain(
        "unless they chose to trust this runbook until it changes and it hasn't (its `trust` says `remembered`)",
      )
      expect(words).toContain("its `trust` names what `changed`")
    })
  })

  it("opens for an agent a runbook in a file that isn't .mdx or .md, which the app refuses a person", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const opened = await call(mcp, "open_session", { path: PLAIN })
      expect(opened.isError).toBe(false)
      expect(opened.structured?.["result"]?.session?.path).toBe(PLAIN)
    })
  })

  it("opens an agent's session untrusted when the person trusted the runbook only in their own session", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      await person((client) => Effect.asVoid(openTrusted(client)))
      const opened = await call(mcp, "open_session", { path: RUNBOOK })
      const trust = opened.structured?.["result"]?.session?.trust
      expect(trust).toEqual({ trusted: false, hash: trust?.hash })
    })
  })

  it("says a session is on a remote runbook in list_sessions only, the one tool that gives it", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const declares = (name: string) =>
        JSON.stringify(tools.find((tool) => tool.name === name)?.outputSchema).includes(
          '"remote":{',
        )
      expect(
        ["list_sessions", "open_session", "get_session"].map((name) => [name, declares(name)]),
      ).toEqual([
        ["list_sessions", true],
        ["open_session", false],
        ["get_session", false],
      ])
    })
  })

  it("says, through each schema that gives a session's trust, whether it is remembered, and what changed since the person chose to trust it until it changed", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      for (const name of ["open_session", "get_session", "read_events"]) {
        const schema = JSON.stringify(tools.find((tool) => tool.name === name)?.outputSchema)
        for (const part of [
          '"remembered"',
          '"changed"',
          '"Named"',
          '"Unnamed"',
          '"added"',
          '"removed"',
          '"more"',
        ])
          expect(`${name}: ${schema.includes(part)}`).toBe(`${name}: true`)
      }
    })
  })

  it("marks each string of a block's view data in get_block and wait_for_block, and gives TooLarge once marks take it past the bound, where a window gets it as read", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, GAUGES))
      expect(LARGE_FILL.length * MAX_MARKS).toBeLessThanOrEqual(LIMITS.maxViewDataChars)
      expect(markedInvisible(LARGE_FILL).length * MAX_MARKS).toBeGreaterThan(
        LIMITS.maxViewDataChars,
      )
      const read = async (block: string) => {
        for (let tries = 0; tries < 500; tries++) {
          const viewData = (await call(mcp, "get_block", { session, block })).structured?.result
            .viewData
          if (viewData !== undefined && viewData._tag !== "Reading") return viewData
          await Bun.sleep(10)
        }
        throw new Error(`${block} read nothing`)
      }
      expect(await read("small")).toEqual({
        _tag: "Read",
        data: { value: 1, text: "a[U+202E]a[U+202E]" },
      })
      expect(await read("large")).toEqual({ _tag: "TooLarge" })
      const waited = await call(mcp, "wait_for_block", { session, block: "small" })
      expect(waited.structured?.result.timedOut).toBe(false)
      expect(waited.structured?.result.block.viewData).toEqual({
        _tag: "Read",
        data: { value: 1, text: "a[U+202E]a[U+202E]" },
      })
      expect(waited.text).not.toContain("\u202e")
      expect(waited.text).not.toContain("\\u202e")
      const { shown } = await person((client) => client.GetSession({ session }))
      expect(shown.map(({ viewData }) => viewData)).toEqual([
        { _tag: "Read", data: { value: 1, text: "a\u202ea\u202e" } },
        { _tag: "Read", data: { value: 2, text: LARGE_FILL.repeat(MAX_MARKS) } },
      ])
    })
  })

  it("gives an agent the values a block's view is passed in get_block once the runbook is trusted, marked and a sensitive one redacted, and only their state in get_session", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const page = async (session: string) => {
        const view = await call(mcp, "get_session", { session })
        const block = await call(mcp, "get_block", { session, block: "page" })
        for (const { text } of [view, block]) expect(text).not.toContain("shared-token")
        return {
          shown: view.structured?.result.shown.map(({ viewData }: ShownView) => viewData),
          viewData: block.structured?.result.viewData,
        }
      }
      const { session, trust } = await person((client) =>
        Effect.gen(function* () {
          const result = yield* client.OpenSession({ path: SHARING })
          if (result._tag !== "Opened") throw new Error("the runbook did not open")
          return result.session
        }),
      )
      expect(await page(session)).toEqual({ shown: [], viewData: undefined })
      await person((client) => client.TrustSession({ session, hash: trust.hash }))
      expect(await page(session)).toEqual({
        shown: [{ _tag: "Read" }],
        viewData: {
          _tag: "Read",
          data: { environment: "stag[U+202E]ing", token: "<redacted>" },
          passed: true,
        },
      })
    })
  })

  describe("a run's plan, which a script writes", () => {
    const runPlan = async (mcp: Client, session: string, block: string) => {
      await call(mcp, "run_block", { session, block })
      return call(mcp, "wait_for_block", { session, block, timeoutMillis: 10_000 })
    }

    it("has each invisible character in its text marked in get_block and wait_for_block, as a block's view data has, where a window gets it as the engine holds it", async () => {
      await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, PLANNING))
        const waited = await runPlan(mcp, session, "hostile")
        const got = await call(mcp, "get_block", { session, block: "hostile" })
        const expected = {
          unit: "live[U+202E]",
          address: "aws_instance.web[U+202E][evil][U+0000]",
          after: '"x[U+200B ×3]y"',
        }
        for (const answer of [waited.structured?.result.block, got.structured?.result]) {
          const [unit] = answer.plan.summary.units
          expect([
            unit.name,
            unit.resources[0].address,
            unit.resources[0].attributes[0].after,
          ]).toEqual([expected.unit, expected.address, expected.after])
        }
        for (const { text } of [waited, got])
          for (const hidden of ["\u202e", "\u0000", "\u200b", "\\u0000", "\\u202e"])
            expect(text).not.toContain(hidden)
        const { plan } = await person((client) =>
          client.GetBlock({ session, block: blockId("hostile") }),
        ).then((view) => view as { plan?: { summary: { units: Array<{ name: string }> } } })
        expect(plan?.summary.units[0]?.name).toBe(HOSTILE_UNIT)
      })
    })

    it("says in get_block and wait_for_block that a unit planned when its outputs, its only changes, are too many to list", async () => {
      await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, PLANNING))
        const waited = await runPlan(mcp, session, "outputs")
        const got = await call(mcp, "get_block", { session, block: "outputs" })
        for (const answer of [waited.structured?.result.block, got.structured?.result]) {
          expect(answer.plan.summary.units).toMatchObject([
            { outcome: "planned", outputs: [], omittedOutputs: 500 },
          ])
        }
      })
    })

    it("is cut to fit LIMITS.maxPlanChars again once its marks have made it longer, its totals whole", async () => {
      await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, PLANNING))
        await runPlan(mcp, session, "marked")
        const live = await person((client) =>
          client.GetBlock({ session, block: blockId("marked") }),
        )
        expect(JSON.stringify((live as { plan?: unknown }).plan).length).toBeLessThan(600_000)
        const got = await call(mcp, "get_block", { session, block: "marked" })
        expect(got.isError).toBe(false)
        const summary = got.structured?.result.plan.summary
        expect(JSON.stringify(summary).length).toBeLessThanOrEqual(1_048_576)
        expect(summary.totals.add).toBe(200)
        expect([summary.units[0].resources.length, summary.units[0].omittedResources]).toEqual([
          0, 200,
        ])
      })
    })
  })

  it("holds a block's view data's schema once in each tool's `$defs`: its state only where a session's view or its events give it, whole in get_block, as each tool says", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const toolOf = (name: string) => tools.find((tool) => tool.name === name)
      const STATES = [
        "Waiting",
        "Reading",
        "Read",
        "TooLarge",
        "SessionFull",
        "Unencodable",
        "ReadFailed",
        "TookTooLong",
      ]
      for (const [name, id] of [
        ["open_session", "ViewDataState"],
        ["get_session", "ViewDataState"],
        ["read_events", "ViewDataState"],
        ["get_block", "ViewDataView"],
        ["wait_for_block", "ViewDataView"],
      ] as const) {
        const schema = toolOf(name)?.outputSchema
        const defs: Record<string, unknown> = Object.assign({}, schema?.["$defs"])
        const def = JSON.stringify(defs[id])
        const text = JSON.stringify(schema)
        expect([name, Object.keys(defs).filter((key) => key.startsWith("ViewData"))]).toEqual([
          name,
          [id],
        ])
        expect([name, text.split(def).length - 1]).toEqual([name, 1])
        for (const state of STATES) expect(def).toContain(`"${state}"`)
        expect([name, defs["Blocker"] === undefined]).toEqual([name, false])
        expect([name, def.includes('"data"')]).toEqual([name, id === "ViewDataView"])
      }
      expect(toolOf("get_session")?.description).toContain(
        "A block that reads data for its view has its `viewData` state here: a `Read` without its `data`, which get_block gives, or why its latest read kept none, such as `TooLarge`, `SessionFull` or `ReadFailed`.",
      )
      expect(toolOf("open_session")?.description).toContain(
        "It gives the session as get_session does.",
      )
      expect(toolOf("read_events")?.description).toContain(
        "ShownChanged gives a block's `viewData` state as get_session does, without a `Read`'s `data`.",
      )
      expect(toolOf("get_block")?.description).toContain(
        "Each character a reader doesn't see in a string of `data`, such as U+202E, is written as its code point, `[U+202E]`, so a folder whose name holds one can't be named by it in a path. A read that kept no data says why, such as `TooLarge`, data past 524,288 characters as JSON with its marks, or 1,048,576 for forms' values; `SessionFull`, when the session's blocks already hold all the data it keeps; or `ReadFailed`.",
      )
    })
  })

  it("gives an agent in get_block the form a step that has run waits for, and refuses its run as before", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) =>
        Effect.gen(function* () {
          const held = yield* openTrusted(client, HELD)
          yield* client.RunBlock({ session: held, block: blockId("greet") })
          yield* client.WaitForBlock({ session: held, block: blockId("greet") })
          yield* client.SetValues({
            session: held,
            block: blockId("config"),
            values: { region: "eu" },
          })
          return held
        }),
      )
      const at = { session, block: "greet" }
      const shown = (await call(mcp, "get_block", at)).structured?.result
      expect([shown.status, shown.waitsForSubmit]).toEqual([
        { _tag: "Done", outcome: "success" },
        [{ _tag: "Unsubmitted", block: "config" }],
      ])
      expect((await call(mcp, "run_block", at)).structured?.result).toEqual({
        _tag: "Refused",
        reason: {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: "config", capability: "values" }],
        },
      })
    })
  })

  it("shows an agent a field's placeholder, a description shown as a tip, an enum's tabs and their icons, and a section that folds though it starts open, in get_block's answer", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const answer = JSON.stringify(tools.find((tool) => tool.name === "get_block")?.outputSchema)
      for (const key of ["placeholder", "descriptionAsTip", "tabs", "folder-git-2", "foldable"])
        expect([key, answer.includes(`"${key}"`)]).toEqual([key, true])
    })
  })

  it("tells an agent, through get_session's and get_block's schema, what runNeedsInput means: only the block's own fields hold its run, `run` is still not offered, and a run is refused NeedsInput", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      interface Described {
        readonly description?: unknown
        readonly $ref?: string
      }
      const found = (
        schema: unknown,
        defs: Record<string, Described>,
      ): ReadonlyArray<Described> => {
        if (typeof schema !== "object" || schema === null) return []
        const own = (schema as { properties?: { runNeedsInput?: Described } }).properties
          ?.runNeedsInput
        const resolved = own?.$ref === undefined ? own : defs[own.$ref.replace("#/$defs/", "")]
        return [
          ...(resolved === undefined ? [] : [resolved]),
          ...Object.values(schema).flatMap((each) => found(each, defs)),
        ]
      }
      for (const name of ["get_session", "get_block"]) {
        const schema = tools.find((tool) => tool.name === name)?.outputSchema
        const properties = found(schema, Object.assign({}, schema?.["$defs"]))
        expect([name, properties.length > 0]).toEqual([name, true])
        for (const { description } of properties) {
          expect(description).toEqual(expect.stringContaining("own fields"))
          expect(description).toEqual(expect.stringContaining("`actions` still lack `run`"))
          expect(description).toEqual(expect.stringContaining("NeedsInput"))
        }
      }
    })
  })

  it("shows an agent a question's shorter name for its subject, such as a folder in the session's working folder, beside the subject, in get_block's answer", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const answer = JSON.stringify(tools.find((tool) => tool.name === "get_block")?.outputSchema)
      expect(answer).toContain('"subjectLabel"')
    })
  })

  it("shows an agent a sign-in method's look in get_block's answer: its icon, words, help and fields' placeholders, that detection found nothing and the block's words for it, and the levels its form asks, where each target was found, and the targets a SignIn chooses there", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const answer = JSON.stringify(tools.find((tool) => tool.name === "get_block")?.outputSchema)
      for (const key of [
        "look",
        "submit",
        "question",
        "answer",
        "key-round",
        "nothingFound",
        "nothingFoundHint",
        "choices",
        "foundIn",
      ])
        expect([key, answer.includes(`"${key}"`)]).toEqual([key, true])
      const act = JSON.stringify(tools.find((tool) => tool.name === "act_on_block")?.inputSchema)
      expect(act).toContain('"targets"')
      expect(act).toContain('"typed"')
    })
  })

  it("shows an agent a signed-in block's rows, and what it calls a target, in get_block's answer, and a sign-in to one among act_on_block's actions, which waits for approval", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const act = tools.find((tool) => tool.name === "act_on_block")
      expect(JSON.stringify(act?.inputSchema)).toContain('"SignInTo"')
      expect(act?.description).toContain("SignInTo")
      expect(act?.description).toContain("needsSignIn")
      expect(act?.description).toContain("has a row for each: its target, which `targetNoun` names")
      expect(act?.description).toContain(
        "SignInTo takes a role of a row that needs a sign-in or MFA, or couldn't be checked",
      )
      expect(act?.description).toContain("It is refused (InUse) while a run uses the login")
      const answer = JSON.stringify(tools.find((tool) => tool.name === "get_block")?.outputSchema)
      for (const key of [
        "reach",
        "pendingOn",
        "needsMfa",
        "notNeeded",
        "SigningInTo",
        "needsSignIn",
        "Choice",
        "targetNoun",
      ])
        expect([key, answer.includes(`"${key}"`)]).toEqual([key, true])
    })
  })

  it("shows an agent a level that takes a typed target, in get_block and act_on_block's description, and takes only an id it lists from it", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const { tools } = await mcp.listTools()
      expect(tools.find((tool) => tool.name === "act_on_block")?.description).toContain(
        "At a ChoosingTarget `level` with `typed`, or a SignIn's `targets` at a level SignedOut's `choices` lists, an agent chooses only an `id` in `options`",
      )
      for (const said of [
        "only the person types one it does not list",
        "an agent's SignIn `typed` is NotOffered",
      ])
        expect(tools.find((tool) => tool.name === "act_on_block")?.description).toContain(said)
      expect(
        JSON.stringify(tools.find((tool) => tool.name === "get_block")?.outputSchema),
      ).toContain('"typed"')
      const session = await person((client) => openTrusted(client, SIGNIN))
      const git = blockId("git")
      const stateOf = async () =>
        (await call(mcp, "get_block", { session, block: "git" })).structured?.result.credential
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "SignedOut"; i++) await Bun.sleep(10)
      await person((client) =>
        client.ActOnCredential({
          session,
          block: git,
          action: { _tag: "SignIn", method: "token", fields: { token: Redacted.make("tok") } },
        }),
      )
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "ChoosingTarget"; i++)
        await Bun.sleep(10)
      expect(await stateOf()).toEqual({
        _tag: "ChoosingTarget",
        level: {
          name: "host",
          label: "Host",
          chosen: "beforeSignIn",
          typed: { label: "Other instance…", placeholder: "git.example.com" },
        },
        options: [{ id: "github.com", name: "github.com" }],
        chosen: {},
      })
      const choose = (id: string) =>
        call(mcp, "act_on_block", {
          session,
          block: "git",
          action: { _tag: "ChooseTarget", level: "host", id },
        })
      expect((await choose("git.example.com")).structured).toEqual({
        result: {
          _tag: "NotOffered",
          field: "id",
          value: null,
          offered: ["github.com"],
          message:
            "Host: only the person types one the block does not list, in the window. Choose one it lists.",
        },
      })
      expect((await choose("github.com")).structured).toEqual({ result: { _tag: "Accepted" } })
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "Ready"; i++) await Bun.sleep(10)
      expect(await stateOf()).toMatchObject({
        _tag: "Ready",
        identity: { targets: { host: { id: "github.com" } } },
      })
    })
  })

  it("takes ChangeTarget from an agent once the person approves it, and the block waits for a choice that Cancel gives up", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, CHANGING))
      const stateOf = async () =>
        (await call(mcp, "get_block", { session, block: "swap" })).structured?.result.credential
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "Ready"; i++) await Bun.sleep(10)
      const ready = await stateOf()
      expect(ready).toMatchObject({
        _tag: "Ready",
        identity: { targets: { role: { id: "Admin" } } },
      })
      const act = (await mcp.listTools()).tools.find((tool) => tool.name === "act_on_block")
      expect(JSON.stringify(act?.inputSchema)).toContain('"ChangeTarget"')
      expect(act?.description).toContain("`InUse`")
      const asked = await call(mcp, "act_on_block", {
        session,
        block: "swap",
        action: { _tag: "ChangeTarget", level: "role" },
      })
      expect(asked.structured?.result._tag).toBe("AwaitingApproval")
      expect(await stateOf()).toEqual(ready)
      await person((client) =>
        client.ResolveApproval({
          session,
          approval: asked.structured?.result.approval,
          approve: true,
        }),
      )
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "ChoosingTarget"; i++)
        await Bun.sleep(10)
      expect(await stateOf()).toMatchObject({
        _tag: "ChoosingTarget",
        level: { name: "role" },
        options: ROLES,
        current: "Admin",
      })
      const cancelled = await call(mcp, "act_on_block", {
        session,
        block: "swap",
        action: { _tag: "Cancel" },
      })
      expect(cancelled.structured).toEqual({ result: { _tag: "Accepted" } })
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "Ready"; i++) await Bun.sleep(10)
      expect(await stateOf()).toEqual(ready)
    })
  })

  it("takes Switch from an agent once the person approves it, and the block keeps its login: it waits for a sign-in that Cancel gives up", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, SWITCHING))
      const git = blockId("git")
      const stateOf = async () =>
        (await call(mcp, "get_block", { session, block: "git" })).structured?.result.credential
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "SignedOut"; i++) await Bun.sleep(10)
      await person((client) =>
        client.ActOnCredential({
          session,
          block: git,
          action: {
            _tag: "SignIn",
            method: "token",
            fields: { token: Redacted.make("tok") },
            targets: { host: "github.com" },
          },
        }),
      )
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "Ready"; i++) await Bun.sleep(10)
      const ready = await stateOf()
      expect(ready).toMatchObject({ _tag: "Ready", switch: { level: "host", label: "Host" } })
      const act = (await mcp.listTools()).tools.find((tool) => tool.name === "act_on_block")
      expect(JSON.stringify(act?.inputSchema)).toContain('"Switch"')
      expect(act?.description).toContain("Switch")
      const asked = await call(mcp, "act_on_block", {
        session,
        block: "git",
        action: { _tag: "Switch", level: "host" },
      })
      expect(asked.structured?.result._tag).toBe("AwaitingApproval")
      expect(await stateOf()).toEqual(ready)
      await person((client) =>
        client.ResolveApproval({
          session,
          approval: asked.structured?.result.approval,
          approve: true,
        }),
      )
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "Switching"; i++) await Bun.sleep(10)
      expect(await stateOf()).toMatchObject({
        _tag: "Switching",
        identity: { principal: "octocat", targets: { host: { id: "github.com" } } },
        methods: [{ name: "token" }],
        choices: [{ level: { name: "host" }, options: [{ id: "github.com", default: true }] }],
      })
      const cancelled = await call(mcp, "act_on_block", {
        session,
        block: "git",
        action: { _tag: "Cancel" },
      })
      expect(cancelled.structured).toEqual({ result: { _tag: "Accepted" } })
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "Ready"; i++) await Bun.sleep(10)
      expect(await stateOf()).toEqual(ready)
    })
  })

  it("gives an agent, once the person approves its ChangeTarget, ApprovalResolved and a CredentialChanged when the targets listed; when the provider can't list them, neither the provider's words nor a CredentialChanged, and the block Ready", async () => {
    const afterApproval = async (path: string, name: string) => {
      let seen:
        | { events: ReadonlyArray<string>; resolved: unknown; block: unknown; text: string }
        | undefined
      await withTools(AGENTS, async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, path))
        const block = async () =>
          (await call(mcp, "get_block", { session, block: name })).structured?.result
        for (let i = 0; i < 100 && (await block())?.credential?._tag !== "Ready"; i++)
          await Bun.sleep(10)
        const opened = (await call(mcp, "get_session", { session })).structured?.result
        const asked = await call(mcp, "act_on_block", {
          session,
          block: name,
          action: { _tag: "ChangeTarget", level: "role" },
        })
        expect(asked.structured?.result._tag).toBe("AwaitingApproval")
        await person((client) =>
          client.ResolveApproval({
            session,
            approval: asked.structured?.result.approval,
            approve: true,
          }),
        )
        const read = await call(mcp, "read_events", {
          session,
          after: opened?.sequence,
          limit: 50,
          timeoutMillis: 200,
        })
        const events: ReadonlyArray<{ event: { _tag: string } }> = read.structured?.result.events
        seen = {
          events: events.map(({ event }) => event._tag),
          resolved: events.find(({ event }) => event._tag === "ApprovalResolved")?.event,
          block: await block(),
          text: [read.text, JSON.stringify(await block())].join("\n"),
        }
      })
      if (seen === undefined) throw new Error("the tools ran no call")
      return seen
    }
    const listed = await afterApproval(CHANGING, "swap")
    expect(listed.events).toContain("CredentialChanged")
    expect(listed.block).toMatchObject({ credential: { _tag: "ChoosingTarget" } })
    const offline = await afterApproval(OFFLINE, "offline")
    expect(offline.resolved).toMatchObject({ approved: true })
    expect(offline.events).not.toContain("CredentialChanged")
    expect(offline.block).toMatchObject({ credential: { _tag: "Ready" } })
    expect(offline.text).not.toContain("Offline.")
  })

  it("gives a page of a provider's megabyte of words, in get_block's state and status and in get_session", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, REFUSING))
      const read = () => call(mcp, "get_block", { session, block: "cloud" })
      for (
        let i = 0;
        i < 100 && (await read()).structured?.result.credential?._tag !== "RequirementNotMet";
        i++
      )
        await Bun.sleep(10)
      const block = await read()
      expect(block.structured?.result.credential).toEqual({
        _tag: "RequirementNotMet",
        unmet: [{ kind: "scopes", scopes: ["repo"] }],
        message: PAGE,
      })
      expect(block.structured?.result.status.error.message).toBe(
        `The signed-in identity does not hold what the block requires. The provider said: ${PAGE}`,
      )
      expect(block.text.length).toBeLessThan(4 * MAX_PROVIDER_WORDS)
      expect((await call(mcp, "get_session", { session })).text.length).toBeLessThan(
        4 * MAX_PROVIDER_WORDS,
      )
    })
  })

  it("gives an agent the principal, targets and warnings of a login with each invisible character marked, a name cut to a line's length, and the result they are in bounded", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, HOSTILE_RUNBOOK))
      const read = (block: string) => call(mcp, "get_block", { session, block })
      const found = async (block: string, tag: string) => {
        for (let i = 0; i < 100; i++) {
          const view = await read(block)
          if (view.structured?.result?.credential?._tag === tag || view.isError) return view
          await Bun.sleep(10)
        }
        throw new Error(`${block} did not reach ${tag}`)
      }
      const asFound = await found("hostile", "Found")
      expect(asFound.structured?.result.credential.identity).toEqual(HOSTILE_IDENTITY_MARKED)
      await person((client) =>
        client.ActOnCredential({
          session,
          block: blockId("hostile"),
          action: { _tag: "Confirm" },
        }),
      )
      const ready = await found("hostile", "Ready")
      expect(ready.structured?.result.credential.identity).toEqual(HOSTILE_IDENTITY_MARKED)
      expect(ready.text).toContain("[U+202E]")
      expect(ready.text).not.toContain("\u202e")
      expect(ready.text).not.toContain("\u200b")
      const huge = await found("huge", "Found")
      expect(huge.isError).toBe(false)
      expect(huge.structured?.result.credential.identity.principal).toBe(
        `${"p".repeat(MAX_ROW_NAME - 1)}…`,
      )
    })
  })

  it("gives an agent the targets a choice lists, and what its own choice asks to act on, as lines cut to the length of a row's name, in every tool that gives them", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, HOSTILE_RUNBOOK))
      const read = () => call(mcp, "get_block", { session, block: "hostile" })
      const reach = async (tag: string) => {
        for (let i = 0; i < 100; i++) {
          const view = await read()
          if (view.structured?.result?.credential?._tag === tag) return view
          await Bun.sleep(10)
        }
        throw new Error(`hostile did not reach ${tag}`)
      }
      await reach("Found")
      await person((client) =>
        client.ActOnCredential({ session, block: blockId("hostile"), action: { _tag: "Confirm" } }),
      )
      await reach("Ready")
      const change = await call(mcp, "act_on_block", {
        session,
        block: "hostile",
        action: { _tag: "ChangeTarget", level: "tenant" },
      })
      await person((client) =>
        client.ResolveApproval({
          session,
          approval: change.structured?.result.approval,
          approve: true,
        }),
      )
      const choosing = await reach("ChoosingTarget")
      const { options, identity } = choosing.structured?.result.credential ?? {}
      expect(options.map((option: { name: string }) => isGivenAsName(option.name))).toEqual([
        true,
        true,
      ])
      expect(options.map((option: { id: string }) => option.id)).toEqual(["t-1", "t-2"])
      expect(identity.targets.tenant.name).toBe(`Fake${MARKED}Fabrikam`)
      const asked = await call(mcp, "act_on_block", {
        session,
        block: "hostile",
        action: { _tag: "ChooseTarget", level: "tenant", id: "t-2" },
      })
      expect(asked.structured?.result._tag).toBe("AwaitingApproval")
      const approvalOf = (approval: { target: { id: string; name: string } }) => {
        expect(approval.target.id).toBe("t-2")
        expect(isGivenAsName(approval.target.name)).toBe(true)
        return approval
      }
      const result = (view: Awaited<ReturnType<typeof call>>) => {
        if (view.isError) throw new Error(`the tool answered an error: ${view.text.slice(0, 300)}`)
        return view.structured?.result
      }
      approvalOf(result(await read()).approval)
      approvalOf(
        result(await call(mcp, "wait_for_block", { session, block: "hostile", timeoutMillis: 1 }))
          .block.approval,
      )
      const { blocks } = result(await call(mcp, "get_session", { session }))
      approvalOf(blocks.find((block: { block: string }) => block.block === "hostile").approval)
      const events: Array<{ event: { _tag: string; state?: any; approval?: any } }> = []
      for (let after: number | undefined; ;) {
        const page = result(
          await call(mcp, "read_events", {
            session,
            timeoutMillis: 0,
            ...(after === undefined ? {} : { after }),
          }),
        )
        if (page.events.length === 0) break
        events.push(...page.events)
        after = page.next
      }
      const requested = events.filter(
        (envelope: { event: { _tag: string } }) => envelope.event._tag === "ApprovalRequested",
      )
      expect(requested).toHaveLength(2)
      approvalOf(requested[1]?.event.approval)
      const changed = events.flatMap((envelope: { event: any }) =>
        envelope.event._tag === "CredentialChanged" &&
        envelope.event.state._tag === "ChoosingTarget"
          ? [envelope.event.state]
          : [],
      )
      expect(changed.length).toBeGreaterThan(0)
      for (const state of changed)
        expect(state.options.map((option: { name: string }) => isGivenAsName(option.name))).toEqual(
          [true, true],
        )
    })
  })

  it("answers a result over MCP_LIMITS.maxResultChars as ResultTooLarge, naming its size", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      await person((client) =>
        Effect.andThen(client.RunBlock({ session, block: blockId("loud") }), () =>
          client.WaitForBlock({ session, block: blockId("loud"), timeoutMillis: 10_000 }),
        ),
      )
      const whole = await call(mcp, "get_block", { session, block: "loud", logLimit: 200 })
      expect(whole.isError).toBe(true)
      expect(whole.structured?.error).toMatchObject({
        _tag: "ResultTooLarge",
        limit: MCP_LIMITS.maxResultChars,
      })
      expect(whole.structured?.error.chars).toBeGreaterThan(MCP_LIMITS.maxResultChars)
      const page = await call(mcp, "get_block", { session, block: "loud", logLimit: 10 })
      expect(page.structured?.result.log.lines).toHaveLength(10)
      expect(page.structured?.result.log.lines[0]?.at).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      )
    })
  })

  it("gives an agent each block's description as text, never as the tree a window draws, so a runbook of long descriptions that read a value still opens", async () => {
    // 120 forms, each with 978 characters of inline code and a reference in its description, over 10 KB as a tree.
    const forms = Array.from({ length: 120 }, (_, at) =>
      [
        `<Form id="f${at}" description="${"`a` ".repeat(240)}{{ .inputs.name }}">`,
        "```yaml",
        "- name: name",
        "  type: string",
        "  default: Ada",
        "```",
        "</Form>",
      ].join("\n"),
    )
    await withTools(AGENTS, async ({ mcp, person, fs }) => {
      await Effect.runPromise(fs.writeFile("/rb/described.mdx", forms.join("\n\n")))
      const session = await person((client) => openTrusted(client, "/rb/described.mdx"))
      await person((client) =>
        Effect.gen(function* () {
          yield* client.SetValues({ session, block: blockId("f0"), values: { name: "Grace" } })
          yield* client.RunBlock({ session, block: blockId("f0") })
        }),
      )
      for (const [name, args] of [
        ["get_session", { session }],
        ["get_document", { session }],
        ["read_events", { session, limit: 1000 }],
      ] as const) {
        const got = await call(mcp, name, args)
        expect([name, got.structured?.error]).toEqual([name, undefined])
        expect([name, got.text.includes("descriptionTree")]).toEqual([name, false])
        expect([name, got.text.length < MCP_LIMITS.maxResultChars / 4]).toEqual([name, true])
      }
      const shown = (await call(mcp, "get_session", { session })).structured?.result.shown
      expect(shown?.[0]?.description).toBe(`${"`a` ".repeat(240)}Grace`)
      const { tools } = await mcp.listTools()
      for (const name of ["open_session", "get_session", "read_events", "get_document"])
        expect([
          name,
          propertyNames(tools.find((tool) => tool.name === name)?.outputSchema).includes(
            "descriptionTree",
          ),
        ]).toEqual([name, false])
    })
  })

  it("holds no sensitive value in any result: a field's value and default, and an output, read through every tool", async () => {
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      await person((client) =>
        Effect.gen(function* () {
          yield* client.SetValues({
            session,
            block: blockId("config"),
            values: { password: SECRET_FIELD },
          })
          yield* client.RunBlock({ session, block: blockId("config") })
        }),
      )
      expect(
        (await call(mcp, "run_block", { session, block: "greet" })).structured?.result,
      ).toMatchObject({ _tag: "Started" })
      const reads: Array<[string, Record<string, unknown>]> = [
        ["list_sessions", {}],
        ["get_session", { session }],
        ["get_document", { session }],
        ["get_outputs", { session }],
        ["read_events", { session, limit: 1000 }],
        ["get_settings", {}],
        ["wait_for_block", { session, block: "greet", timeoutMillis: 10_000 }],
        ...["config", "greet", "loud"].flatMap(
          (block): Array<[string, Record<string, unknown>]> => [
            ["get_block", { session, block, logLimit: 10 }],
            ["get_script_files", { session, block }],
          ],
        ),
        ["confirm_inputs", { session, block: "config" }],
      ]
      const seen: Array<string> = []
      for (const [name, args] of reads) {
        const { text, structured } = await call(mcp, name, args)
        seen.push(text, JSON.stringify(structured ?? {}))
      }
      const all = seen.join("\n")
      expect(all).toContain("greeting")
      expect(all).toContain('"hi"')
      for (const secret of [SECRET_FIELD, SECRET_OUTPUT]) expect(all).not.toContain(secret)
    })
  })

  it("shows a cancelled rerun as Cancelled, with the outputs of the done run before it, a sensitive one Hidden, which only a block that reads them runs with", async () => {
    againRuns = 0
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, AGAIN))
      await call(mcp, "run_block", { session, block: "again" })
      await call(mcp, "wait_for_block", { session, block: "again", timeoutMillis: 10_000 })
      expect(
        (await call(mcp, "run_block", { session, block: "again" })).structured?.result,
      ).toMatchObject({ _tag: "Started" })
      expect(
        (await call(mcp, "cancel_block", { session, block: "again" })).structured?.result,
      ).toBe("cancelled")

      const kept = { greeting: { _tag: "Shown", value: "hi" }, secret_token: { _tag: "Hidden" } }
      const again = await call(mcp, "get_block", { session, block: "again" })
      expect(again.structured?.result.status).toEqual({
        _tag: "Failed",
        error: { _tag: "TaskCancelled" },
      })
      expect(again.structured?.result.outputs).toEqual(kept)
      expect(again.structured?.result.keptOutputs).toBe(true)
      const outputs = await call(mcp, "get_outputs", { session })
      expect(outputs.structured?.result).toEqual({ again: kept })
      const statusOf = async (block: string) =>
        (await call(mcp, "get_block", { session, block })).structured?.result.status
      expect(await statusOf("after")).toEqual({
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: "again", capability: "run" }],
      })
      expect(await statusOf("reply")).toEqual({ _tag: "Idle" })
      const events = await call(mcp, "read_events", { session, limit: 1000 })
      const published = events.structured?.result.events.flatMap(
        ({ event }: { event: { _tag: string; outputs?: unknown } }) =>
          event._tag === "OutputsPublished" ? [event.outputs] : [],
      )
      expect(published).toEqual([kept, kept])
      const seen = [again, outputs, events].map(({ text }) => text).join("\n")
      for (const secret of [SECRET_OUTPUT, SECRET_RERUN]) expect(seen).not.toContain(secret)
      expect(seen).not.toContain("bye")
    })
  })

  it("shows what a linked default, or a value typed with `{{ }}`, comes to, and its parts, a sensitive one Hidden, and options from an output once its block runs; takes a value in place of a part", async () => {
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, LINKED))
      const seen: Array<string> = []
      const fields = async () => {
        const { text, structured } = await call(mcp, "get_block", { session, block: "config" })
        seen.push(text)
        const listed: Array<Record<string, any>> = structured?.result.fields ?? []
        return Object.fromEntries(listed.map((field) => [field["name"], field]))
      }
      const before = await fields()
      expect(before["bucket"]?.resolvedValue).toEqual({ _tag: "Shown", value: "acme-state" })
      expect(before["login"]?.resolvedValue).toEqual({ _tag: "Hidden" })
      expect(before["region"]).not.toHaveProperty("options")
      expect(before["region"]?.unresolved).toEqual([
        "Waits for regions to run: the options are its output names.",
      ])
      expect(before["region"]?.optionsWaitFor).toEqual(["regions"])

      await call(mcp, "set_inputs", { session, block: "config", values: { project: "shop" } })
      expect((await call(mcp, "run_block", { session, block: "regions" })).isError).toBe(false)
      await call(mcp, "wait_for_block", { session, block: "regions", timeoutMillis: 10_000 })
      const after = await fields()
      expect(after["bucket"]?.resolvedValue).toEqual({ _tag: "Shown", value: "shop-state" })
      expect(after["region"]?.options).toEqual(["us-east-1", "eu-west-1"])
      expect(after["region"]?.unresolved).toEqual([])
      expect(after["region"]).not.toHaveProperty("optionsWaitFor")

      const typed = "{{ .project }}-logs"
      await call(mcp, "set_inputs", { session, block: "config", values: { bucket: typed } })
      const own = await fields()
      expect(own["bucket"]?.value).toEqual({ _tag: "Shown", value: typed })
      expect(own["bucket"]?.resolvedValue).toEqual({ _tag: "Shown", value: "shop-logs" })
      expect(own["bucket"]?.parts?.[0]?.value[0]).toMatchObject({
        _tag: "Part",
        key: "inputs.project",
        written: "{{ .project }}",
        state: { _tag: "Ready", value: { _tag: "Shown", value: "shop" } },
      })
      const part = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: {},
        parts: { bucket: [{ key: "inputs.project", value: "web" }] },
      })
      expect(part.structured?.result.rejected).toEqual({})
      const entered = await fields()
      expect(entered["bucket"]?.resolvedValue).toEqual({ _tag: "Shown", value: "web-logs" })
      expect(seen.join("\n")).not.toContain(SECRET_FIELD)
    })
  })

  it("answers wait_for_block with the sign-in as it ends, when a form's Submit started it over as the agent asked", async () => {
    const closes = Effect.runSync(Deferred.make<void>())
    const mayClose = Effect.runSync(Deferred.make<void>())
    await withTools(
      AGENTS,
      async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, RESTARTING))
        const submit = (region: string) =>
          person((client) =>
            Effect.gen(function* () {
              yield* client.SetValues({ session, block: blockId("form"), values: { region } })
              yield* client.RunBlock({ session, block: blockId("form") })
            }),
          )
        await submit("eu-west-1")
        const waitFor = () => call(mcp, "wait_for_block", { session, block: "swap" })
        const status = (await waitFor()).structured?.result.block.status
        await submit("us-east-1")
        await Effect.runPromise(Deferred.await(closes))
        const waiting = waitFor()
        await call(mcp, "get_settings", {})
        await Effect.runPromise(Deferred.succeed(mayClose, undefined))
        expect(status).toEqual({ _tag: "Done", outcome: "success" })
        expect((await waiting).structured?.result).toMatchObject({
          block: { block: "swap", status },
          timedOut: false,
        })
      },
      "window",
      undefined,
      undefined,
      Effect.andThen(Deferred.succeed(closes, undefined), Deferred.await(mayClose)),
    )
  })

  it("waits no longer than an MCP client gives a call by default", () => {
    expect(LIMITS.maxWaitMillis).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MSEC)
  })

  it("stops a command when the agent cancels its call, and answers a defect as a tool error", async () => {
    let stopped = false
    const client = {
      WaitForBlock: () =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (stopped = true)))),
      GetSettings: () => Effect.die(new Error("the settings store broke")),
    } as unknown as EngineClient
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await makeMcpServer(client, "0.31.0", "window").connect(serverSide)
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(clientSide)
    try {
      const cancel = new AbortController()
      const waiting = mcp.callTool(
        {
          name: "wait_for_block",
          arguments: { session: "00000000-0000-7000-8000-000000000001", block: "b" },
        },
        { signal: cancel.signal },
      )
      await Bun.sleep(50)
      cancel.abort()
      expect(
        await waiting.then(
          () => "answered",
          () => "cancelled",
        ),
      ).toBe("cancelled")
      for (let i = 0; i < 100 && !stopped; i++) await Bun.sleep(10)
      expect(stopped).toBe(true)
      const broke = await call(mcp, "get_settings", {})
      expect(broke.isError).toBe(true)
      expect(broke.text).toContain("the settings store broke")
    } finally {
      await mcp.close()
    }
  })
})

const unseen = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(new RegExp(INVISIBLE_CHARACTER.source, "gu"))].map(
    (found) => `U+${found[0].codePointAt(0)?.toString(16).toUpperCase()}`,
  )

const readOf = ({ text, structured }: Awaited<ReturnType<typeof call>>): string =>
  `${text}\n${JSON.stringify(structured ?? {})}`

const GIVING: ReadonlyArray<{
  readonly tool: string
  readonly of?: string
  readonly args: (session: string) => Record<string, unknown>
  readonly marks: ReadonlyArray<string>
}> = [
  { tool: "list_sessions", args: () => ({}), marks: ["doc_title"] },
  { tool: "open_session", args: () => ({ path: HOSTILE }), marks: ["doc_title", "block_title"] },
  {
    tool: "get_session",
    args: (session) => ({ session }),
    marks: ["doc_title", "block_title"],
  },
  {
    tool: "get_document",
    args: (session) => ({ session }),
    marks: ["doc_title", "block_title", "block_description", "markdown_text"],
  },
  {
    tool: "get_block",
    of: "a task",
    args: (session) => ({ session, block: "hostile", logLimit: 10 }),
    marks: ["block_title", "log_line", "output_value"],
  },
  {
    tool: "get_block",
    of: "a form",
    args: (session) => ({ session, block: "config" }),
    marks: [
      "field_name",
      "field_description",
      "field_default",
      "field_pattern",
      "field_message",
      "option_value",
      "option_label",
    ],
  },
  {
    tool: "get_script_files",
    args: (session) => ({ session, block: "hostile" }),
    marks: ["script_text"],
  },
  {
    tool: "set_inputs",
    args: (session) => ({ session, block: "config", values: { pick: "plain" } }),
    marks: ["field_name", "field_message"],
  },
  {
    tool: "confirm_inputs",
    args: (session) => ({ session, block: "config" }),
    marks: ["field_name", "field_message"],
  },
  {
    tool: "wait_for_block",
    args: (session) => ({ session, block: "hostile", timeoutMillis: 10_000, logLimit: 10 }),
    marks: ["block_title", "log_line", "output_value"],
  },
  { tool: "get_outputs", args: (session) => ({ session }), marks: ["output_value"] },
  {
    tool: "read_events",
    args: (session) => ({ session, after: 0, limit: 1000 }),
    marks: ["field_name", "log_line", "output_value"],
  },
  { tool: "run_block", args: (session) => ({ session, block: "hostile" }), marks: [] },
  { tool: "cancel_block", args: (session) => ({ session, block: "hostile" }), marks: [] },
  { tool: "reset_block", args: (session) => ({ session, block: "hostile" }), marks: [] },
  { tool: "close_session", args: (session) => ({ session }), marks: [] },
  { tool: "get_settings", args: () => ({}), marks: [] },
]

describe("the MCP tools, given a target a step can't reach", () => {
  it("say which and why, with a sensitive value that its label or the provider's message quotes redacted", async () => {
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
      const session = await person((client) =>
        Effect.gen(function* () {
          const opened = yield* openTrusted(client, UNREACHED)
          const until = (holds: (event: EngineEvent) => boolean) =>
            client.Events({ session: opened }).pipe(
              Stream.filter(({ event }) => holds(event)),
              Stream.runHead,
            )
          yield* until((e) => e._tag === "CredentialChanged" && e.state._tag === "Found")
          yield* client.ActOnCredential({
            session: opened,
            block: blockId("unreached"),
            action: { _tag: "Confirm" },
          })
          yield* until(
            (e) =>
              e._tag === "BlockStatusChanged" &&
              e.status._tag === "Blocked" &&
              e.status.by.some((b) => b._tag === "TargetUnreachable"),
          )
          yield* client.SetValues({
            session: opened,
            block: blockId("f"),
            values: { hidden: SECRET_TENANT },
          })
          yield* client.RunBlock({ session: opened, block: blockId("f") })
          return opened
        }),
      )
      const by = [
        {
          _tag: "TargetUnreachable",
          block: "unreached",
          role: "billing",
          label: "The <redacted> books",
          noun: "tenant",
          why: "which the sign-in has no access to",
        },
      ]
      const read = await call(mcp, "get_block", { session, block: "deploy" })
      expect(read.structured?.result).toMatchObject({
        status: { _tag: "Blocked", by },
        canRun: { _tag: "Blocked", by },
      })
      const refused = await call(mcp, "run_block", { session, block: "deploy" })
      expect(refused.structured?.result).toMatchObject({
        _tag: "Refused",
        reason: { _tag: "Blocked", by: [{ ...by[0], message: "Ask who owns <redacted>." }] },
      })
      const events = await call(mcp, "read_events", { session, timeoutMillis: 0 })
      const told = (
        (events.structured?.result.events ?? []) as ReadonlyArray<Record<string, any>>
      ).flatMap(({ event }) =>
        event._tag === "BlockStatusChanged" && event.block === "deploy" ? [event.status] : [],
      )
      expect(told.at(-1)).toEqual({ _tag: "Blocked", by })
      expect(read.text + refused.text + JSON.stringify(told.at(-1))).not.toContain(SECRET_TENANT)
    })
  })
})

describe("the MCP tools, given a runbook that hides characters in its text", () => {
  it("covers every tool but the sign-in one, which the next test covers", () => {
    expect([...new Set(GIVING.map(({ tool }) => tool))].sort()).toEqual(
      Object.values(TOOLS)
        .map(({ name }) => name)
        .filter((name) => name !== "act_on_block")
        .sort(),
    )
  })

  it.each(GIVING.map((giving) => ({ ...giving, of: giving.of ?? "a session" })))(
    "gives $tool's text, on $of, with each character a reader doesn't see written as its code point",
    async ({ tool, args, marks }) => {
      await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
        const session = await person((client) =>
          Effect.gen(function* () {
            const opened = yield* openTrusted(client, HOSTILE)
            yield* client.RunBlock({ session: opened, block: blockId("hostile") })
            yield* client.WaitForBlock({
              session: opened,
              block: blockId("hostile"),
              timeoutMillis: 10_000,
            })
            return opened
          }),
        )
        const given = readOf(await call(mcp, tool, args(session)))
        expect(unseen(given)).toEqual([])
        for (const label of marks) expect(given).toContain(marked(label))
      })
    },
  )

  it("tells an agent in the server's instructions that a mark stands for a character it can't see", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      expect(mcp.getInstructions()).toContain("[U+202E]")
    })
  })

  it("marks a configuration error's words in the runbook an agent opens, and a syntax error's when the runbook doesn't open", async () => {
    await withTools({ agentAccess: true }, async ({ mcp }) => {
      const configured = await call(mcp, "open_session", { path: HOSTILE_CONFIG })
      expect(configured.structured?.result._tag).toBe("Opened")
      const session = configured.structured?.result.session.session
      const document = readOf(await call(mcp, "get_document", { session }))
      expect(unseen(document)).toEqual([])
      expect(document).toContain("A<U+202E><U+200B><U+E0041>")
      const syntax = await call(mcp, "open_session", { path: HOSTILE_SYNTAX })
      expect(syntax.structured?.result._tag).toBe("Invalid")
      expect(unseen(readOf(syntax))).toEqual([])
      expect(readOf(syntax)).toContain("`[U+202E]`")
    })
  })

  it("marks what an agent's own call quotes back: a field it names that the block doesn't have, and a block it names that the runbook doesn't", async () => {
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, HOSTILE))
      for (const [tool, args] of [
        ["set_inputs", { session, block: "config", values: { [h("nope")]: "x" } }],
        ["get_block", { session, block: h("nope") }],
        ["run_block", { session, block: h("nope") }],
      ] as const) {
        const given = readOf(await call(mcp, tool, { ...args }))
        expect([tool, unseen(given)]).toEqual([tool, []])
      }
    })
  })

  it("marks a typed error's text too: a runbook an agent names that can't be read", async () => {
    await withTools({ agentAccess: true }, async ({ mcp }) => {
      const unread = await call(mcp, "open_session", { path: h("/rb/no_such.mdx") })
      expect(unread.isError).toBe(true)
      expect(unread.structured?.error).toMatchObject({
        _tag: "RunbookUnreadable",
        path: marked("/rb/no_such.mdx"),
      })
      expect(unseen(readOf(unread))).toEqual([])
    })
  })

  it("marks a sign-in block's answer to a target an agent names", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, SIGNIN))
      const stateOf = async () =>
        (await call(mcp, "get_block", { session, block: "git" })).structured?.result.credential
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "SignedOut"; i++) await Bun.sleep(10)
      await person((client) =>
        client.ActOnCredential({
          session,
          block: blockId("git"),
          action: { _tag: "SignIn", method: "token", fields: { token: Redacted.make("tok") } },
        }),
      )
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "ChoosingTarget"; i++)
        await Bun.sleep(10)
      const chosen = await call(mcp, "act_on_block", {
        session,
        block: "git",
        action: { _tag: "ChooseTarget", level: "host", id: h("git.example.com") },
      })
      expect(chosen.structured?.result._tag).toBe("NotOffered")
      expect(unseen(readOf(chosen))).toEqual([])
    })
  })
})

const LEGIT_VALUES = {
  city: "Caf\u00ADe",
  persian: "می\u200Cخواهم",
} as const

const FAMILY = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)

describe("the MCP tools, given a value an agent copied from a result, marks and all", () => {
  const held = (person: Harness["person"], session: SessionId) =>
    person((client) => client.GetBlock({ session, block: blockId("config") })).then((view) =>
      Object.fromEntries(
        (
          ("fields" in view ? view.fields : []) as ReadonlyArray<{
            readonly name: string
            readonly value: { readonly _tag: string; readonly value?: unknown }
            readonly reviewed: boolean
          }>
        ).map((field) => [field.name, { value: field.value.value, reviewed: field.reviewed }]),
      ),
    )

  it.each(Object.entries(LEGIT_VALUES))(
    "refuses %s's default sent back as its mark, naming the character to send, and enters nothing",
    async (name, real) => {
      await withTools(AGENTS, async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, LEGIT))
        const view = (await call(mcp, "get_block", { session, block: "config" })).structured?.result
        const given = view.fields.find((field: { name: string }) => field.name === name).default
        expect(given).not.toBe(real)
        expect(unseen(given)).toEqual([])
        const sent = await call(mcp, "set_inputs", {
          session,
          block: "config",
          values: { [name]: given },
        })
        expect(sent.isError).toBe(true)
        const [mark] = given.match(/\[U\+[0-9A-F]+\]/u) ?? []
        const code = mark?.slice(1, -1)
        expect(sent.text).toContain(`send ${code} itself, not the text ${mark}`)
        expect(sent.text).toContain(`values.${name}`)
        expect((await held(person, session))[name]).toEqual({ value: real, reviewed: false })
      })
    },
  )

  it.each(Object.entries(LEGIT_VALUES))(
    "takes %s as the character itself, which the person's view holds as it was sent",
    async (name, real) => {
      await withTools(AGENTS, async ({ mcp, person }) => {
        const session = await person((client) => openTrusted(client, LEGIT))
        const typed = `${real}${real}`
        const sent = await call(mcp, "set_inputs", {
          session,
          block: "config",
          values: { [name]: typed },
        })
        expect(sent.isError).toBe(false)
        expect(sent.structured?.result.errors).toEqual({})
        expect((await held(person, session))[name]).toEqual({ value: typed, reviewed: true })
      })
    },
  )

  it("gives a field's emoji sequence as it is, joiners and all, and takes it back as the person's view holds it", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, LEGIT))
      const view = (await call(mcp, "get_block", { session, block: "config" })).structured?.result
      const given = view.fields.find((field: { name: string }) => field.name === "family").default
      expect(given).toBe(FAMILY)
      const sent = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: { family: `${given}${given}` },
      })
      expect(sent.isError).toBe(false)
      expect(sent.structured?.result.errors).toEqual({})
      expect((await held(person, session))["family"]).toEqual({
        value: `${FAMILY}${FAMILY}`,
        reviewed: true,
      })
    })
  })

  it("refuses a field's name and an enum's option written as their marks in the same words, and takes the characters themselves", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, LEGIT))
      const view = (await call(mcp, "get_block", { session, block: "config" })).structured?.result
      const names = view.fields.map((field: { name: string }) => field.name)
      const options = view.fields.find((field: { name: string }) => field.name === "pick").options
      expect(names).toContain("na[U+200D]me")
      expect(options).toContain("a[U+200D]b")
      for (const values of [{ "na[U+200D]me": "y" }, { pick: "a[U+200D]b" }]) {
        const sent = await call(mcp, "set_inputs", { session, block: "config", values })
        expect(sent.isError).toBe(true)
        expect(sent.text).toContain("send U+200D itself, not the text [U+200D]")
      }
      const real = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: { ["na\u200Dme"]: "y", pick: "a\u200Db" },
      })
      expect(real.isError).toBe(false)
      expect(real.structured?.result.errors).toEqual({})
      expect(real.structured?.result.rejected).toEqual({})
      const entered = await held(person, session)
      expect(entered["na\u200Dme"]).toEqual({ value: "y", reviewed: true })
      expect(entered["pick"]).toEqual({ value: "a\u200Db", reviewed: true })
    })
  })

  it("refuses a mark in each place a tool takes text, naming where and quoting no other value", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, LEGIT))
      const calls: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
        [
          "set_inputs",
          { session, block: "config", values: { city: SECRET_TYPED, family: "x[U+200B ×3]y" } },
          "values.family",
        ],
        [
          "set_inputs",
          {
            session,
            block: "config",
            values: {},
            parts: { city: [{ key: "a", value: "[U+202E]" }] },
          },
          "parts.city.0.value",
        ],
        [
          "set_inputs",
          {
            session,
            block: "config",
            values: {},
            parts: { city: [{ key: "a[U+202E]", value: "x" }] },
          },
          "parts.city.0.key",
        ],
        [
          "run_block",
          { session, block: "greet", answer: { choice: "use", subject: "a[U+202E]b" } },
          "answer.subject",
        ],
        [
          "act_on_block",
          {
            session,
            block: "config",
            action: { _tag: "ChooseTarget", level: "host", id: "[U+202E]x" },
          },
          "action.id",
        ],
        ["get_block", { session, block: "config[U+202E]" }, "block"],
      ]
      for (const [tool, args, where] of calls) {
        const sent = await call(mcp, tool, args)
        expect([tool, sent.isError, sent.text.includes(where)]).toEqual([tool, true, true])
        expect(sent.text).toMatch(/itself, (\d+ times, )?not the text/u)
        expect(sent.text).not.toContain(SECRET_TYPED)
      }
      const counted = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: { family: "x[U+200B ×3]y" },
      })
      expect(counted.text).toContain("send U+200B itself, 3 times, not the text [U+200B ×3]")
    })
  })

  it("tells an agent in set_inputs' description and the server's instructions to send the character itself", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const description = tools.find((tool) => tool.name === "set_inputs")?.description ?? ""
      expect(description).toContain("itself, not the text")
      expect(mcp.getInstructions()).toContain("itself, not the text")
    })
  })
})
