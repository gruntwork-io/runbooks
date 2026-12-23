import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { dirPicker } from "./block.ts"

const RUNBOOK = "/rb/runbook.mdx"
const ENTERED = '{{ "stage" | upper }}'
const blockId = Schema.decodeSync(BlockId)

const turns = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
})

const settle = Effect.gen(function* () {
  for (let step = 0; step < 40; step++) {
    yield* turns
    yield* TestClock.adjust(10)
  }
})

const labels: Array<string | undefined> = []

const reader = defineTask({
  name: "Reader",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({}),
  run: (_p, { env }) =>
    Stream.suspend(() => {
      const label = env["LABEL"]
      labels.push(label === undefined ? undefined : Redacted.value(label))
      return Stream.empty
    }),
  instruction: () => [],
})

const READER = `<Reader id="gen" env={{ LABEL: "{{ .outputs.src.PATH }}" }} />`

describe("a run of a block that reads the folder of a picker whose entered value renders", () => {
  for (const [name, mdx] of [
    ["on the page", READER],
    ["shown by the folder", `<When of="src" key="PATH" is={["STAGE"]}>\n\n${READER}\n\n</When>`],
  ] as const)
    it(`waits, then runs once with the full value: a block ${name}`, async () => {
      labels.length = 0
      const release = Deferred.makeUnsafe<void>()
      const renderer = Layer.succeed(BoilerplateRenderer, {
        renderFile: () => Effect.die("a value renders within its bounds"),
        renderFileStrict: () => Effect.die("a value renders within its bounds"),
        renderTemplate: () => Effect.die("no block here renders a folder"),
        renderPreview: (text) =>
          Effect.gen(function* () {
            if (text !== ENTERED) return { text, length: text.length }
            yield* Deferred.await(release)
            return { text: "STAGE", length: 5 }
          }),
      })
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeInProcessClient("person")
            const opened = yield* client.OpenSession({ path: RUNBOOK })
            if (opened._tag !== "Opened")
              throw new Error(opened.errors.map((e) => e.message).join())
            const { session, trust } = opened.session
            yield* client.TrustSession({ session, hash: trust.hash })
            const src = { session, block: blockId("src") }
            const gen = { session, block: blockId("gen") }
            yield* client.SetValues({ ...src, values: { path: "STAGE" } })
            yield* settle
            expect((yield* client.RunBlock(src))._tag).toBe("Submitted")
            yield* settle
            yield* Effect.forkChild(client.SetValues({ ...src, values: { path: ENTERED } }))
            yield* settle
            const running = yield* Effect.forkChild(client.RunBlock(gen))
            yield* settle
            expect([running.pollUnsafe(), labels]).toEqual([undefined, []])
            yield* Deferred.succeed(release, undefined)
            expect((yield* Fiber.join(running))._tag).toBe("Started")
            yield* settle
            expect(labels).toEqual(["STAGE"])
          }),
        ).pipe(
          Effect.provide(
            serveEngine({
              registry: { ...TOY_REGISTRY, DirPicker: dirPicker, Reader: reader },
              appVersion: "0.36.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: {},
            }),
          ),
          Effect.provide(testCredentialProviders({}, [])),
          Effect.provide(testSettingsStore({ autoAccept: false })),
          Effect.provide(testSessionStore({})),
          Effect.provide(makeTestSpawner()),
          Effect.provide(makeTestGitClient()),
          Effect.provide(renderer),
          Effect.provide(
            Layer.succeed(
              FileSystem,
              testFileSystem(
                { [RUNBOOK]: `<DirPicker id="src" title="Pick" rootDir="." />\n\n${mdx}\n` },
                ["/rb", "/rb/STAGE"],
              ),
            ),
          ),
          Effect.provide(TestClock.layer()),
        ),
      )
    })
})
