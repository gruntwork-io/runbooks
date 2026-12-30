import { describe, expect, it } from "bun:test"
import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { dirPicker } from "./block.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const paths: Array<string | undefined> = []

const make = defineTask({
  name: "Make",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({ dir: { sensitive: false } }),
  run: () => Stream.make({ _tag: "Output" as const, key: "dir", value: "prod" }),
  instruction: () => [],
})

const reader = defineTask({
  name: "Reader",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({}),
  run: (_p, { env }) =>
    Stream.suspend(() => {
      const dir = env["DIR"]
      paths.push(dir === undefined ? undefined : Redacted.value(dir))
      return Stream.empty
    }),
  instruction: () => [],
})

const PAGE = [
  '<Make id="make" />',
  '<DirPicker id="pick" title="Pick" rootDir="." />',
  '<Reader id="gen" env={{ DIR: "{{ .outputs.pick.PATH }}" }} />',
].join("\n\n")

const open = Effect.gen(function* () {
  const client = yield* makeInProcessClient("person")
  const opened = yield* client.OpenSession({ path: RUNBOOK })
  if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
  const { session, trust } = opened.session
  yield* client.TrustSession({ session, hash: trust.hash })
  const target = (block: string) => ({ session, block: blockId(block) })
  const run = (block: string) =>
    Effect.andThen(
      client.RunBlock(target(block)),
      client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }),
    )
  return {
    client,
    target,
    run,
    pick: (path: string) =>
      Effect.andThen(
        client.SetValues({ ...target("pick"), values: { path } }),
        client.RunBlock(target("pick")),
      ),
    status: Effect.map(client.GetBlock(target("gen")), (view) =>
      "status" in view ? view.status : undefined,
    ),
  }
})

const onPage = <A, E>(use: (rb: Effect.Success<typeof open>) => Effect.Effect<A, E>) => {
  paths.length = 0
  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(open, use)).pipe(
      Effect.provide(
        serveEngine({
          registry: { ...TOY_REGISTRY, DirPicker: dirPicker, Make: make, Reader: reader },
          appVersion: "0.36.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore()),
      Effect.provide(testSessionStore()),
      Effect.provide(makeTestSpawner()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: PAGE }, ["/rb"]))),
    ),
  )
}

const WAITING = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("make"), capability: "run" }],
} as const

describe("a step that reads a picker's PATH, where the path typed uses another block's output", () => {
  it("waits for the block that gives that output, and runs with the path once it has run", async () => {
    await onPage((rb) =>
      Effect.gen(function* () {
        yield* rb.pick("{{ .outputs.make.dir }}")
        expect(yield* rb.status).toEqual(WAITING)
        expect(yield* rb.client.RunBlock(rb.target("gen"))).toMatchObject({
          _tag: "Refused",
          reason: WAITING,
        })
        yield* rb.run("make")
        yield* rb.run("gen")
        expect(paths).toEqual(["prod"])
      }),
    )
  })

  it("waits no longer once another path is typed in the picker", async () => {
    await onPage((rb) =>
      Effect.gen(function* () {
        yield* rb.pick("{{ .outputs.make.dir }}")
        expect(yield* rb.status).toEqual(WAITING)
        yield* rb.pick("stage")
        yield* rb.run("gen")
        expect(paths).toEqual(["stage"])
      }),
    )
  })
})
