/**
 * A form's templates the fill does not render, through the engine: the
 * session asks the boilerplate renderer (`renderValue`), keeps what it
 * made, and answers a SetValues once its renders have ended. The renderer
 * here is a stand-in that gives each template's length, opened and shut
 * by the test; the app's engine tests render with the real one.
 */
import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import type { RenderBounds } from "../services/WasmRuntime.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { Caller, LIMITS } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const CONFIG = Schema.decodeSync(BlockId)("config")

/**
 * A form of a Name, "web" by default, a Count, a whole number, and a
 * Label whose default calls a function; `say` reads the Label.
 */
const FORM = [
  '<Form id="config">',
  "```yaml",
  "- name: Name",
  "  type: string",
  "  default: web",
  "- name: Count",
  "  type: int",
  "- name: Label",
  "  type: string",
  '  default: "{{ .Name | upper }}"',
  "```",
  "</Form>",
  "",
  '<Run id="say" inputsId="config" env={{ LABEL: "{{ .inputs.Label }}" }} />',
].join("\n")
const SAY = Schema.decodeSync(BlockId)("say")

/** Each render the session asked for: its template, variables and bounds. */
interface Call {
  readonly template: string
  readonly variables: Readonly<Record<string, unknown>>
  readonly bounds: RenderBounds
}

/**
 * Runs `program` against an engine over `FORM` whose renderer waits for
 * `open` before it answers, each call noted in `calls`. It gives the
 * Name it reads, upper case, as `{{ .Name | upper }}` does.
 */
const withRenderer = <A, E>(
  program: (tools: {
    readonly calls: ReadonlyArray<Call>
    readonly open: Effect.Effect<void>
  }) => Effect.Effect<A, E, Engine | Caller>,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const calls: Call[] = []
      const gate = yield* Deferred.make<void>()
      const renderer = Layer.succeed(BoilerplateRenderer, {
        renderFile: () => Effect.die("a value renders within its bounds"),
        renderFileStrict: () => Effect.die("a value renders within its bounds"),
        renderPreview: (template, variables, bounds) =>
          Effect.gen(function* () {
            calls.push({ template, variables, bounds })
            yield* Deferred.await(gate)
            const text = String(variables["Name"]).toUpperCase()
            return { text, length: text.length }
          }),
        renderTemplate: () => Effect.die("a value renders no folder"),
      })
      return yield* program({ calls, open: Effect.asVoid(Deferred.succeed(gate, undefined)) }).pipe(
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
        Effect.provide(testSettingsStore({})),
        Effect.provide(testSessionStore({})),
        Effect.provide(makeTestGitClient()),
        Effect.provide(renderer),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: FORM }))),
        Effect.provideService(Caller, { origin: "person" }),
      )
    }),
  )

/** Opens `FORM`, untrusted. */
const open = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return result.session.session
})

describe("a value typed with a template only the renderer renders", () => {
  it("is rendered before the session is trusted, within a preview's time and a value's most characters", async () => {
    const asked = await withRenderer(({ calls, open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        yield* let_
        yield* engine.setValues({
          session,
          block: CONFIG,
          values: { Count: "{{ .Name | upper }}" },
        })
        return calls
      }),
    )
    expect(asked).toEqual([
      // One render serves the Label's default and the Count typed with the same template.
      {
        template: "{{ .Name | upper }}",
        variables: { Name: "web", inputs: { Name: "web" }, outputs: {} },
        bounds: {
          timeLimitMillis: LIMITS.previewTimeLimitMillis,
          maxChars: LIMITS.maxValuesChars + 1,
        },
      },
    ])
  })

  it("holds SetValues until its render ends, which answers with the error of what it came to", async () => {
    const seen = await withRenderer(({ open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const setting = yield* Effect.forkChild(
          engine.setValues({ session, block: CONFIG, values: { Count: "{{ .Name | upper }}" } }),
        )
        yield* Effect.sleep("50 millis")
        const answeredEarly = setting.pollUnsafe() !== undefined
        yield* let_
        const result = yield* Fiber.join(setting)
        const { fields } = yield* engine.getBlock({ session, block: CONFIG })
        return {
          answeredEarly,
          errors: result.errors,
          resolved: fields?.find((field) => field.name === "Count")?.resolvedValue,
        }
      }),
    )
    expect(seen).toEqual({
      answeredEarly: false,
      errors: { Count: "Expected a whole number." },
      resolved: { _tag: "Shown", value: "WEB" },
    })
  })

  it("is rendered once for what it reads, and read again from what the session kept", async () => {
    const names = await withRenderer(({ calls, open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        yield* let_
        const set = (values: Record<string, string>) =>
          engine.setValues({ session, block: CONFIG, values })
        yield* set({ Count: "{{ .Name | upper }}" })
        yield* set({ Name: "api" })
        yield* set({ Name: "web" })
        return calls.map(({ variables }) => variables["Name"])
      }),
    )
    expect(names).toEqual(["web", "api"])
  })
})

describe("a function in a default", () => {
  it("renders at open, and a run asked for meanwhile waits for it, not refused", async () => {
    const seen = await withRenderer(({ open: let_ }) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const opened = yield* engine.getSession({ session })
        yield* engine.trustSession({ session, hash: opened.trust.hash })
        const running = yield* Effect.forkChild(
          Effect.andThen(
            engine.runBlock({ session, block: CONFIG }),
            engine.runBlock({ session, block: SAY }),
          ),
        )
        yield* Effect.sleep("50 millis")
        const answeredEarly = running.pollUnsafe() !== undefined
        yield* let_
        const ran = yield* Fiber.join(running)
        const { fields } = yield* engine.getBlock({ session, block: CONFIG })
        return {
          answeredEarly,
          ran: ran._tag,
          label: fields?.find((field) => field.name === "Label")?.resolvedValue,
        }
      }),
    )
    expect(seen).toEqual({
      answeredEarly: false,
      ran: "Started",
      label: { _tag: "Shown", value: "WEB" },
    })
  })
})
