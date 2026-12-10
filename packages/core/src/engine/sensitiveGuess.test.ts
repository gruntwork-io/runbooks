import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { Caller } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const SECRET = "s3cret"
const blockId = Schema.decodeSync(BlockId)

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const form = (open: string, fields: ReadonlyArray<string>) =>
  [open, "```yaml", ...fields, "```", "</Form>"].join("\n")

const TOKEN = ["- name: Token", "  type: string", '  default: ""', "  sensitive: true"]

const seenAfter = (runbook: string, forms: ReadonlyArray<string>, guess: string) => {
  let renders = 0
  const renderer = Layer.succeed(BoilerplateRenderer, {
    renderFile: () => Effect.die("renderFile"),
    renderFileStrict: () => Effect.die("renderFileStrict"),
    renderPreview: (_template: string, variables: Record<string, unknown>) =>
      Effect.sync(() => {
        renders += 1
        const text = String(variables["Token"]).toUpperCase()
        return { text, length: text.length }
      }),
    renderTemplate: () => Effect.die("renderTemplate"),
  })
  return Effect.runPromise(
    Effect.gen(function* () {
      const engine = yield* Engine
      const result = yield* engine.openSession({ path: RUNBOOK })
      if (result._tag !== "Opened") return yield* Effect.die(result.errors)
      const { session, trust } = result.session
      yield* engine.trustSession({ session, hash: trust.hash })
      yield* engine.setValues({ session, block: blockId("cfg"), values: { Token: SECRET } })
      for (const name of forms) yield* engine.runBlock({ session, block: blockId(name) })
      yield* Effect.sleep("200 millis")
      const after = (yield* asAgent(engine.getSession({ session }))).sequence
      const rendersBefore = renders
      const answer = yield* asAgent(
        engine.setValues({ session, block: blockId("cfg"), values: { Token: guess } }),
      )
      yield* Effect.sleep("200 millis")
      const { events } = yield* asAgent(
        engine.readEvents({ session, timeoutMillis: 0, ...(after === undefined ? {} : { after }) }),
      )
      return {
        renders: renders - rendersBefore,
        answer: { ...answer, sequence: undefined },
        events: events.map(({ event }) => event),
      }
    }).pipe(
      Effect.provide(
        Engine.layer({
          registry: TOY_REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns: false })),
      Effect.provide(testSessionStore({})),
      Effect.provide(makeTestGitClient()),
      Effect.provide(renderer),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }))),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )
}

describe("an agent that sets a guess in a sensitive field learns nothing of whether it was the value", () => {
  it("from a form that reads the field", async () => {
    const runbook = [
      form('<Form id="cfg">', TOKEN),
      form('<Form id="next" inputsId="cfg">', [
        "- name: Copy",
        "  type: string",
        '  default: "{{ .Token }}"',
      ]),
    ].join("\n\n")
    expect(await seenAfter(runbook, ["cfg", "next"], SECRET)).toEqual(
      await seenAfter(runbook, ["cfg", "next"], "guess"),
    )
  })

  it("from a field the renderer fills from it, whose earlier renders it may not reuse", async () => {
    const runbook = form('<Form id="cfg">', [
      ...TOKEN,
      "- name: Label",
      "  type: string",
      '  default: "{{ .Token | upper }}"',
    ])
    expect(await seenAfter(runbook, ["cfg"], SECRET)).toEqual(
      await seenAfter(runbook, ["cfg"], "guess"),
    )
  })
})
