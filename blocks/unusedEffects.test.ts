import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import type { ConfiguredNode } from "@runbooks/core/document/document"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { openTrusted } from "@runbooks/core/test-utils/credentialSession"
import { testBash } from "@runbooks/core/test-utils/TestBash"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import * as fakes from "./fakes.ts"
import * as inProcess from "./inProcess.ts"
import * as registry from "./index.ts"

const RUNBOOK = "/rb/runbook.mdx"

const RUNS: Readonly<Record<string, ReadonlyArray<string>>> = {
  [registry.Finish.name]: ["", 'command="true"', 'path="check.sh"'],
}

const FIELDS: Readonly<Record<string, Readonly<Record<string, Record<string, string>>>>> = {
  aws: {
    credentials: { accessKeyId: "AKIAFAKE0001", secretAccessKey: "fake-aws-secret-0001" },
    sso: { ssoStartUrl: "https://fake.awsapps.com/start" },
    profile: { profile: "fake-dev" },
  },
  google: {
    service_account: { key: "fake-google-key-0001" },
    oauth: { clientId: "fake-client", clientSecret: "fake-client-secret" },
    gcloud: {},
  },
  git: { oauth: {}, pat: { token: "ghp_fake0001" } },
}

const LOCKS: Readonly<Record<string, ReadonlyArray<string>>> = {
  [registry.GitAuth.name]: [
    "",
    "hideProviderSelect",
    'provider="gitlab"',
    'provider="gitlab" hideProviderSelect',
    'host="github.example.com"',
    'host="github.example.com" oauthClientId="fake-client"',
    'instanceUrl="https://gitlab.example.com"',
    'host="{{ .inputs.host }}"',
    'instanceUrl="{{ .inputs.url }}"',
    'provider="github" hideProviderSelect host="{{ .inputs.host }}"',
    'provider="gitlab" hideProviderSelect host="{{ .inputs.host }}"',
    'provider="gitlab" hideProviderSelect instanceUrl="{{ .inputs.url }}"',
  ],
}

const GIVEN: Readonly<Record<string, string>> = {
  host: "github.com",
  instanceUrl: "https://gitlab.example.com",
}

const TEMPLATED = /(\w+)="\{\{[^}]*\}\}"/g

const filledIn = (row: string): ReadonlyArray<string> =>
  row.includes("{{")
    ? [
        row.replace(TEMPLATED, (_, prop: string) => `${prop}="${GIVEN[prop] ?? ""}"`),
        row.replace(TEMPLATED, '$1=""'),
      ]
    : [row]

const narrowing = Object.keys(registry).flatMap((tag) =>
  blocksOf(registry, tag).flatMap((block) =>
    "unusedEffects" in block && block.unusedEffects !== undefined ? [{ tag, block }] : [],
  ),
)

const parsedFrom = (text: string) => {
  const parsed = parseRunbook(text, registry, { file: RUNBOOK, appVersion: "0.31.0" })
  return parsed._tag === "Parsed" ? parsed.document.blocks : []
}

const subsets = (ids: ReadonlyArray<string>) =>
  ids.reduce<ReadonlyArray<ReadonlyArray<string>>>(
    (all, id) => [...all, ...all.map((some) => [...some, id])],
    [[]],
  )

const opened = <A, E>(
  text: string,
  use: (runbook: Effect.Success<ReturnType<typeof openTrusted>>) => Effect.Effect<A, E>,
) => {
  const files = testFileSystem({ [RUNBOOK]: text, "/rb/check.sh": "true\n" }, [
    "/rb",
    "/state",
    "/work",
  ])
  const bash = testBash(files, () => ({}))
  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(openTrusted(RUNBOOK), use)).pipe(
      Effect.provide(
        serveEngine({
          registry,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
        }),
      ),
      Effect.provide(fakeCredentialProviders(fakes)),
      Effect.provide(testSettingsStore()),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(Layer.merge(makeTestGitHubClient(), makeTestGitLabClient())),
      Effect.provide(testSessionStore()),
      Effect.provide(Layer.succeed(ProcessSpawner, bash.spawner)),
      Effect.provide(Layer.succeed(FileSystem, files)),
    ),
  ).then((result) => ({ result, spawned: bash.spawns.length > 0 }))
}

const ran = async (text: string) => {
  const { result, spawned } = await opened(text, ({ client, session, document }) =>
    Effect.gen(function* () {
      const target = { session, block: Schema.decodeSync(BlockId)("it") }
      yield* client.RunBlock(target)
      yield* client.WaitForBlock({ ...target, timeoutMillis: 10_000 })
      return (yield* document()).blocks.flatMap((node) =>
        node._tag === "Configured" ? [node.effects.some((effect) => effect === "process")] : [],
      )
    }),
  )
  return { said: result, spawned }
}

const providers = withInProcess({ git: inProcess.git.live }, fakeCredentialProviders(fakes)).pipe(
  Layer.provide(
    Layer.mergeAll(
      makeTestGitHubClient({
        validateToken: () => Effect.succeed({ user: { login: "ada" } }),
        startOAuthDeviceFlow: () =>
          Effect.succeed({
            deviceCode: "fake-device-code",
            userCode: "ABCD-1234",
            verificationUri: "https://example.com/device",
            interval: 1,
            expiresIn: 900,
          }),
      }),
      makeTestGitLabClient({ validateToken: () => Effect.succeed({ user: { login: "ada" } }) }),
      makeTestEnvironment({}),
      makeTestSpawner(),
      Layer.succeed(FileSystem, testFileSystem({}, ["/state/login"])),
    ),
  ),
)

const sendsAway = ({ block, props }: ConfiguredNode<"credential">) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { settings, pins, requirements, methods } = block.request(props)
      const provider = yield* (yield* CredentialProviders).open(block.provider, {
        stateDir: "/state/login",
        environment: new Map(),
        caBundleFile: Option.none(),
        proxy: Option.none(),
        settings,
      })
      const info = yield* provider.describe
      const level = info.levels.find(({ chosen }) => chosen === "beforeSignIn")?.name
      const places =
        level === undefined || pins[level] !== undefined
          ? [pins]
          : (yield* provider.targets(level, Option.none(), Option.none())).map(({ id }) => ({
              ...pins,
              [level]: id,
            }))
      const away: string[] = []
      for (const { name, fields, unavailable } of info.methods) {
        if (Option.exists(methods, (listed) => !listed.includes(name))) continue
        if (unavailable !== undefined && (unavailable.kind !== "notConfigured" || !fields.length))
          continue
        const given = Object.fromEntries(
          Object.entries(FIELDS[block.provider]?.[name] ?? {}).map(([field, value]) => [
            field,
            Redacted.make(value),
          ]),
        )
        const answers = yield* Effect.forEach(places, (at) =>
          Effect.option(Stream.runHead(provider.signIn(name, given, { pins: at, requirements }))),
        )
        const events = answers.flatMap((answer) => Option.toArray(Option.flatten(answer)))
        expect([block.name, name, events.length > 0]).toEqual([block.name, name, true])
        if (events.some(({ _tag }) => _tag !== "SignedIn")) away.push(name)
      }
      return away
    }),
  )

describe("what a block says it can't do with its props (unusedEffects)", () => {
  it("is what its run doesn't do, for each task that says any", async () => {
    const tasks = narrowing.filter(({ block }) => block.class === "task")
    expect(Object.keys(RUNS)).toEqual(tasks.map(({ block }) => block.name))
    for (const { tag, block } of tasks)
      for (const row of RUNS[block.name] ?? []) {
        const { said, spawned } = await ran(`<${tag} id="it" title="It" ${row} />`)
        expect([row, said]).toEqual([row, [spawned]])
      }
  })

  it("is left out of what GetDocument says a sign-in block does", async () => {
    const { result } = await opened(
      ["gitlab", "github"]
        .map(
          (id) =>
            `<${registry.GitAuth.name} id="${id}" title="Sign in" provider="${id}" hideProviderSelect />`,
        )
        .join("\n\n"),
      ({ document }) => document(),
    )
    expect(
      result.blocks.map((node) =>
        node._tag === "Configured" ? node.effects.some((effect) => effect === "browser") : node,
      ),
    ).toEqual([false, true])
  })

  it("is never the browser where a sign-in's host is yet to be filled in", () => {
    const unused = parsedFrom(
      `<${registry.GitAuth.name} id="a" title="Sign in" host="{{ .inputs.host }}" />`,
    ).map((node) =>
      node._tag === "Configured" && node.class === "credential"
        ? node.block.unusedEffects?.(node.props)
        : undefined,
    )
    expect(unused).toEqual([[]])
  })

  it("is what no sign-in of its offered methods does, for each sign-in block that says any", async () => {
    const rows = narrowing.flatMap(({ tag, block }) =>
      block.class !== "credential"
        ? []
        : (LOCKS[tag] ?? [""]).flatMap((lock) =>
            subsets(Object.keys(FIELDS[block.provider] ?? {})).map((some) => {
              const listed = some.length === 0 ? "" : `methods={${JSON.stringify(some)}}`
              return `<${tag} title="Sign in" ${lock} ${listed}`
            }),
          ),
    )
    const configured = new Map(
      parsedFrom(
        rows
          .flatMap((row, at) => [
            `${row} id="r${at}" />`,
            ...filledIn(row).map((filled, fill) => `${filled} id="r${at}f${fill}" />`),
          ])
          .join("\n\n"),
      ).flatMap((node) =>
        node._tag === "Configured" && node.class === "credential"
          ? [[String(node.id), node] as const]
          : [],
      ),
    )
    expect(rows.filter((row, i) => !row.includes("methods") && !configured.has(`r${i}`))).toEqual(
      [],
    )
    for (const [at, row] of rows.entries()) {
      const node = configured.get(`r${at}`)
      if (node === undefined) continue
      const signedIn = filledIn(row).flatMap((_, fill) =>
        Option.toArray(Option.fromUndefinedOr(configured.get(`r${at}f${fill}`))),
      )
      if (!row.includes("methods"))
        expect([row, signedIn.length]).toEqual([row, filledIn(row).length])
      const away = await Effect.runPromise(
        Effect.forEach(signedIn, sendsAway).pipe(Effect.provide(providers)),
      )
      expect([row, node.block.unusedEffects?.(node.props)]).toEqual([
        row,
        away.flat().length > 0 ? [] : ["browser"],
      ])
    }
  })
})
