import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { template } from "./block.ts"

const RUNBOOK = "/rb/runbook.mdx"
const UPPER = "{{ .Name | upper }}"
const blockId = Schema.decodeSync(BlockId)

const FILES = {
  [RUNBOOK]: [
    '<Form id="mid">',
    "```yaml",
    "- name: Name",
    "  type: string",
    "  default: web",
    "- name: Target",
    "  type: string",
    `  default: "${UPPER}"`,
    "```",
    "</Form>",
    "",
    '<Template id="gen" path="tpl" />',
  ].join("\n"),
  "/rb/tpl/boilerplate.yml": "variables: []\n",
  "/rb/tpl/out.txt": "{{ .outputs.mid.Target }}\n",
}

const settle = Effect.gen(function* () {
  for (let step = 0; step < 40; step++) {
    for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
    yield* TestClock.adjust(10)
  }
})

describe("a template that reads a default which is a template", () => {
  it("is written by itself with the full value once it has rendered, and never with a blank", async () => {
    const files = testFileSystem(FILES, ["/rb", "/rb/tpl"])
    const written: string[] = []
    const noted = <A, E, R>(to: string, write: Effect.Effect<A, E, R>) =>
      Effect.tap(write, () =>
        to.startsWith("/work/") && to.endsWith("/out.txt")
          ? Effect.orDie(files.readFile(to)).pipe(
              Effect.map((text) => void written.push(text.trim())),
            )
          : Effect.void,
      )
    const fs: FileSystemShape = {
      ...files,
      writeFile: (...args) => noted(args[0], files.writeFile(...args)),
      copyFile: (...args) => noted(args[1], files.copyFile(...args)),
      rename: (...args) => noted(args[1], files.rename(...args)),
    }
    let gate: Deferred.Deferred<void> | undefined
    const renderer = Layer.succeed(BoilerplateRenderer, {
      renderFile: () => Effect.die("a value renders within its bounds"),
      renderFileStrict: () => Effect.die("a value renders within its bounds"),
      renderPreview: (text, variables) =>
        Effect.gen(function* () {
          if (text !== UPPER) return { text, length: text.length }
          if (gate !== undefined) yield* Deferred.await(gate)
          const upper = String(variables["Name"]).toUpperCase()
          return { text: upper, length: upper.length }
        }),
      renderTemplate: (_dir, into, variables) =>
        Effect.gen(function* () {
          const outputs = variables["outputs"] as { readonly mid?: { readonly Target?: string } }
          yield* Effect.orDie(files.mkdir(into, { recursive: true }))
          yield* Effect.orDie(files.writeFile(`${into}/out.txt`, `[${outputs.mid?.Target}]\n`))
        }),
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeInProcessClient("person")
          const opened = yield* client.OpenSession({ path: RUNBOOK })
          if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
          const { session, trust } = opened.session
          yield* client.TrustSession({ session, hash: trust.hash })
          const target = (block: string) => ({ session, block: blockId(block) })
          yield* settle
          yield* client.RunBlock(target("mid"))
          yield* settle
          expect((yield* client.RunBlock(target("gen")))._tag).toBe("Started")
          yield* settle
          expect(written).toEqual(["[WEB]"])

          written.length = 0
          const release = yield* Deferred.make<void>()
          gate = release
          yield* Effect.forkChild(client.SetValues({ ...target("mid"), values: { Name: "api" } }))
          yield* settle
          expect(written).toEqual([])
          gate = undefined
          yield* Deferred.succeed(release, undefined)
          yield* settle
          expect(written).toEqual(["[API]"])
        }),
      ).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, Template: template },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {},
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore({ autoAccept: true, editedFiles: "ask" })),
        Effect.provide(testSessionStore({})),
        Effect.provide(makeTestSpawner()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(renderer),
        Effect.provide(Layer.succeed(FileSystem, fs)),
        Effect.provide(TestClock.layer()),
      ),
    )
  })
})
