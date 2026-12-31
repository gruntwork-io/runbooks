import { describe, expect, it } from "bun:test"
import { Clock, Effect, Fiber, Latch, Layer, Logger, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineDisplay } from "@runbooks/blocks-core/contract"
import type { Registry } from "@runbooks/blocks-core/registry"
import { RenderError } from "../errors/index.ts"
import {
  BoilerplateRenderer,
  type BoilerplateRendererShape,
} from "../services/BoilerplateRenderer.ts"
import type { RenderBounds } from "../services/WasmRuntime.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { eventually } from "../test-utils/eventually.ts"
import { jsonAround } from "../test-utils/jsonAround.ts"
import { onQuickClock } from "../test-utils/quickClock.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asDisplay, asForm, asTask, statusOf } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import {
  Caller,
  type EventEnvelope,
  LIMITS,
  type SessionView,
  type ViewDataView,
} from "./protocol.ts"

type RenderPreview = BoilerplateRendererShape["renderPreview"]

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const GAUGE_AROUND = jsonAround((text) => ({ value: 1, text }))

interface Call {
  readonly template: string
  readonly variables: Readonly<Record<string, unknown>>
  readonly bounds: RenderBounds
  interrupted: boolean
}

const fakeRender = (template: string, variables: Readonly<Record<string, unknown>>): string =>
  template.replaceAll(
    /\{\{ *\.(inputs|outputs)\.([\w.-]+) *\}\}/g,
    (_, root: string, path: string) =>
      String(
        path
          .split(".")
          .reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], variables[root]),
      ),
  )

const withViewData = <A, E>(
  runbook: string,
  program: (calls: Call[]) => Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem>,
  render: (
    template: string,
    variables: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<string, RenderError> = (template, variables) =>
    Effect.sync(() => fakeRender(template, variables)),
  {
    testClock = false,
    registry = TOY_REGISTRY,
  }: { readonly testClock?: boolean; readonly registry?: Registry } = {},
): Promise<A> => {
  const calls: Call[] = []
  const noted: RenderPreview = (template, variables, bounds) =>
    Effect.suspend(() => {
      const call: Call = { template, variables, bounds, interrupted: false }
      calls.push(call)
      return render(template, variables).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            call.interrupted = true
          }),
        ),
        Effect.timeoutOption(bounds.timeLimitMillis),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new RenderError({
                  message: "took too long",
                  tookTooLong: true,
                  millis: bounds.timeLimitMillis,
                }),
              ),
            onSome: (text) =>
              Effect.succeed({ text: text.slice(0, bounds.maxChars), length: text.length }),
          }),
        ),
      )
    })
  return Effect.runPromise(
    program(calls).pipe(
      Effect.provide(
        Engine.layer({
          registry,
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
      Effect.provide(
        Layer.succeed(BoilerplateRenderer, {
          renderFileStrict: () => Effect.die("a read renders within its bounds"),
          renderPreview: noted,
          renderTemplate: () => Effect.die("a read renders no folder"),
        }),
      ),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }))),
      Effect.provideService(Caller, { origin: "person" }),
      testClock ? Effect.provide(TestClock.layer()) : onQuickClock,
    ),
  )
}

const heldBy =
  (gate: Latch.Latch) => (template: string, variables: Readonly<Record<string, unknown>>) =>
    Effect.andThen(
      gate.await,
      Effect.sync(() => fakeRender(template, variables)),
    )

const commandsFor = (view: SessionView) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const files = yield* FileSystem
    const { session } = view
    const target = (block: string) => ({ session, block: blockId(block) })
    const viewData = (index: number) =>
      Effect.map(
        engine.getSession({ session }),
        (got) => got.shown.find((shown) => shown.index === index)?.viewData,
      )
    return {
      session,
      trust: engine.trustSession({ session, hash: view.trust.hash }),
      set: (block: string, values: Record<string, string>) =>
        engine.setValues({ ...target(block), values }),
      submit: (block: string) => engine.runBlock(target(block)),
      run: (block: string) => engine.runBlock(target(block)),
      status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
      wait: (block: string) => engine.waitForBlock({ ...target(block), timeoutMillis: 1_000 }),
      valueOf: (block: string, field: string) =>
        Effect.map(engine.getBlock(target(block)), (got) => {
          const value = asForm(got).fields?.find(({ name }) => name === field)?.value
          return value?._tag === "Shown" ? value.value : undefined
        }),
      viewData,
      viewDataOnce: (index: number, done: (got: ViewDataView | undefined) => boolean) =>
        eventually(viewData(index), done),
      reset: (block: string) => engine.resetBlock(target(block)),
      record: Effect.forkChild(Stream.runCollect(engine.events({ session }))),
      close: engine.closeSession({ session }),
      reload: (text: string) =>
        Effect.andThen(
          files.writeFile(RUNBOOK, text),
          Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "read", "watcher")),
        ),
    }
  })

const open = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return yield* commandsFor(result.session)
})

const rendered = (file: string, text: string): ViewDataView => ({
  _tag: "Read",
  data: { _tag: "Rendered", file, text },
})
const fileOf = (got: ViewDataView | undefined): unknown =>
  got?._tag === "Read" && typeof got.data === "object" && got.data !== null && "file" in got.data
    ? got.data["file"]
    : undefined
const isRendered = (text: string) => (got: ViewDataView | undefined) =>
  got?._tag === "Read" &&
  typeof got.data === "object" &&
  got.data !== null &&
  "text" in got.data &&
  got.data["text"] === text

const form = (id: string, fields: ReadonlyArray<string>) =>
  [`<Form id="${id}">`, "```yaml", ...fields, "```", "</Form>"].join("\n")

const CONFIG = form("config", [
  "- name: region",
  "  type: string",
  "  default: us-east-1",
  "- name: token",
  "  type: string",
  "  default: s3cret",
  "  sensitive: true",
  "- name: name",
  "  type: string",
])

const snippet = (attributes: string, template: string) =>
  [`<Snippet ${attributes}>`, "```hcl", template, "```", "</Snippet>"].join("\n")

const waitedOver = (rb: Effect.Success<typeof open>, gate: Latch.Latch) =>
  Effect.gen(function* () {
    const waiting = yield* Effect.forkChild(rb.wait("shown"))
    yield* settle
    const endedEarly = waiting.pollUnsafe() !== undefined
    yield* gate.open
    const { block, timedOut } = yield* Fiber.join(waiting)
    return { endedEarly, timedOut, viewData: asDisplay(block).viewData }
  })

describe("a block's view data", () => {
  it("sends its view the props it keeps as written unfilled, and its others filled, before trust and after", async () => {
    const props = await withViewData(
      [
        CONFIG,
        snippet(
          'inputsId="config" file="{{ .inputs.region }}.tf"',
          "region = {{ .inputs.region }}",
        ),
      ].join("\n\n"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          const engine = yield* Engine
          const shownProps = Effect.map(
            engine.getSession({ session: rb.session }),
            (got) => got.shown.find((shown) => shown.index === 1)?.props,
          )
          const untrusted = yield* shownProps
          yield* rb.trust
          yield* rb.viewDataOnce(1, (got) => got?._tag === "Read")
          return [untrusted, yield* shownProps]
        }),
    )
    const sent = { file: "us-east-1.tf", text: "region = {{ .inputs.region }}" }
    expect(props).toEqual([sent, sent])
  })

  it("is read only once the session is trusted, with the values its block reads as data and a sensitive one `<redacted>`, which the document says it may do", async () => {
    await withViewData(
      [
        CONFIG,
        snippet(
          'inputsId="config" file="{{ .inputs.region }}.tf"',
          "region = {{ .inputs.region }} token = {{ .inputs.token }}",
        ),
      ].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          expect(yield* rb.viewData(1)).toBeUndefined()
          expect(calls).toEqual([])
          const { blocks } = yield* (yield* Engine).getDocument({ session: rb.session })
          expect(blocks.map((block) => "viewDataDoes" in block && block.viewDataDoes)).toEqual([
            false,
            "fill in a template from the runbook and show the result",
          ])

          yield* rb.trust
          expect(
            yield* rb.viewDataOnce(1, isRendered("region = us-east-1 token = <redacted>")),
          ).toEqual(rendered("us-east-1.tf", "region = us-east-1 token = <redacted>"))
          const values = { region: "us-east-1", token: "<redacted>", name: "" }
          expect(calls.at(-1)?.variables).toEqual({ ...values, inputs: values, outputs: {} })
          expect(JSON.stringify(calls)).not.toContain("s3cret")
        }),
    )
  })

  it.each([
    ["leaves to Boilerplate", { text: "boilerplate" }, undefined, "Waiting"],
    ["fills itself", { text: "runbooks" }, { text: "name: " }, "Waiting"],
    ["is not told of", {}, { text: "name: " }, "Read"],
  ] as const)(
    "sends and waits for a template Runbooks %s, as the block's one map of templates says",
    async (_, templates, sent, state) => {
      const Probe = defineDisplay({
        name: "Probe",
        since: "0.1.0",
        class: "display",
        props: Schema.Struct({ text: Schema.String }),
        children: { kind: "none" },
        references: {},
        templates,
        viewData: { schema: Schema.Struct({}), does: "look", read: () => Effect.succeed({}) },
      })
      await withViewData(
        [CONFIG, '<Probe inputsId="config" text="name: {{ .inputs.name }}" />'].join("\n\n"),
        () =>
          Effect.gen(function* () {
            const rb = yield* open
            yield* rb.trust
            const got = yield* rb.viewDataOnce(1, (data) => data?._tag === state)
            expect(got?._tag).toBe(state)
            const { shown } = yield* (yield* Engine).getSession({ session: rb.session })
            expect(shown.find((block) => block.index === 1)?.props).toEqual(sent)
          }),
        undefined,
        { registry: { ...TOY_REGISTRY, Probe } },
      )
    },
  )

  it("waits while a field it reads is empty or a block whose outputs it reads is not done, and holds no other block up", async () => {
    await withViewData(
      [
        CONFIG,
        form("other", ["- name: x", "  type: string", "  default: y"]),
        snippet('inputsId="config"', "{{ .inputs.name }} {{ .outputs.other.x }}"),
        '<Run id="after" command="go" />',
      ].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          expect(yield* rb.viewDataOnce(2, (got) => got !== undefined)).toEqual({
            _tag: "Waiting",
            by: [
              { _tag: "EmptyInput", block: blockId("config"), input: "name" },
              { _tag: "WaitingFor", block: blockId("other"), capability: "run" },
            ],
          })
          expect((yield* rb.status("after"))._tag).toBe("Idle")

          yield* rb.set("config", { name: "vpc" })
          yield* rb.submit("config")
          expect(
            (yield* rb.viewDataOnce(2, (got) => got?._tag === "Waiting")) as unknown,
          ).toMatchObject({
            by: [{ _tag: "WaitingFor", block: blockId("other") }],
          })
          expect(calls).toEqual([])
          yield* rb.submit("other")
          expect(yield* rb.viewDataOnce(2, isRendered("vpc y"))).toEqual(
            rendered("snippet.txt", "vpc y"),
          )
        }),
    )
  })

  it("says it waits for the block that gives the output, when a form's field it reads through waits for one", async () => {
    await withViewData(
      [
        '<Run id="make" command="go" outputs={["dir"]} />',
        form("src", ["- name: path", "  type: string", '  default: "{{ .outputs.make.dir }}"']),
        snippet("", "{{ .outputs.src.path }}"),
      ].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.submit("src")
          yield* settle
          expect(yield* rb.viewData(2)).toEqual({
            _tag: "Waiting",
            by: [{ _tag: "WaitingFor", block: blockId("make"), capability: "run" }],
          })
          expect(calls).toEqual([])
        }),
    )
  })

  it("gives an output it reads as data, a sensitive one `<redacted>`, and only the outputs it reads", async () => {
    await withViewData(
      [
        form("keys", [
          "- name: id",
          "  type: string",
          "  default: AKIA",
          "- name: secret",
          "  type: string",
          "  default: hunter2",
          "  sensitive: true",
          "- name: unread",
          "  type: string",
          "  default: z",
        ]),
        snippet("", "{{ .outputs.keys.id }}/{{ .outputs.keys.secret }}"),
      ].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.submit("keys")
          yield* rb.viewDataOnce(1, isRendered("AKIA/<redacted>"))
          expect(calls.at(-1)?.variables).toEqual({
            inputs: {},
            outputs: { keys: { id: "AKIA", secret: "<redacted>" } },
          })
          expect(JSON.stringify(calls)).not.toContain("hunter2")
        }),
    )
  })

  it("is read again when what it reads changes, the newest read stopping the one before, at most once each `viewDataEveryMillis`", async () => {
    const started: number[] = []
    await withViewData(
      [CONFIG, snippet('inputsId="config"', "{{ .inputs.region }}")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.viewDataOnce(1, isRendered("us-east-1"))
          yield* rb.submit("config")
          for (const region of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
            yield* rb.set("config", { region })
            yield* Effect.sleep("20 millis")
          }
          expect(yield* rb.viewDataOnce(1, isRendered("h"))).toEqual(rendered("snippet.txt", "h"))
          for (let i = 1; i < started.length; i++)
            expect(started[i]! - started[i - 1]!).toBeGreaterThanOrEqual(LIMITS.viewDataEveryMillis)
          expect(calls.length).toBeLessThanOrEqual(4)
          expect(calls.at(-1)?.variables["region"]).toBe("h")
        }),
      (template, variables) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (template !== "") started.push(now)
          return fakeRender(template, variables)
        }),
    )
  })

  it.each([
    ["other data", "in {{ .inputs.region }}", "in us-east-1", "in eu-west-1"],
    ["the data it shows already", "in a region", "in a region", "in a region"],
  ])(
    "is waited for on its display block until the read of its new values ends, when that gives %s",
    async (_, template, before, after) => {
      const gate = Latch.makeUnsafe(true)
      await withViewData(
        [CONFIG, snippet('id="shown" inputsId="config"', template)].join("\n\n"),
        () =>
          Effect.gen(function* () {
            const rb = yield* open
            yield* rb.trust
            yield* rb.submit("config")
            yield* rb.viewDataOnce(1, isRendered(before))
            yield* gate.close
            yield* rb.set("config", { region: "eu-west-1" })
            expect(yield* waitedOver(rb, gate)).toEqual({
              endedEarly: false,
              timedOut: false,
              viewData: rendered("snippet.txt", after),
            })
          }),
        heldBy(gate),
      )
    },
  )

  it("is waited for on its display block while a value it reads renders", async () => {
    const UPPER = "{{ .name | upper }}"
    const gate = Latch.makeUnsafe(true)
    await withViewData(
      [
        form("src", [
          "- name: name",
          "  type: string",
          "  default: web",
          "- name: label",
          "  type: string",
          `  default: "${UPPER}"`,
        ]),
        snippet('id="shown" inputsId="src"', "{{ .inputs.label }}"),
      ].join("\n\n"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.submit("src")
          yield* rb.viewDataOnce(1, isRendered("WEB"))
          yield* gate.close
          yield* Effect.forkChild(rb.set("src", { name: "api" }))
          yield* eventually(rb.valueOf("src", "name"), (value) => value === "api")
          expect(yield* waitedOver(rb, gate)).toEqual({
            endedEarly: false,
            timedOut: false,
            viewData: rendered("snippet.txt", "API"),
          })
        }),
      (template, variables) =>
        template === UPPER
          ? Effect.as(gate.await, String(variables["name"]).toUpperCase())
          : Effect.succeed(fakeRender(template, variables)),
    )
  })

  it("stops a read still going when a newer one starts, and never shows what it would have", async () => {
    await withViewData(
      [CONFIG, snippet('inputsId="config"', "{{ .inputs.region }}")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.submit("config")
          yield* rb.viewDataOnce(1, (got) => got?._tag === "Reading")
          yield* rb.set("config", { region: "next" })
          expect(yield* rb.viewDataOnce(1, isRendered("next"))).toEqual(
            rendered("snippet.txt", "next"),
          )
          expect(calls.map((call) => call.interrupted)).toEqual([true, false])
        }),
      (template, variables) =>
        variables["region"] === "us-east-1"
          ? Effect.never
          : Effect.sync(() => fakeRender(template, variables)),
    )
  })

  it("stops a read that takes over `viewDataTimeLimitMillis`, as one that took too long, and keeps nothing it gave", async () => {
    await withViewData(
      '<Gauge value="never" />',
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* settle
          expect(yield* rb.viewData(0)).toEqual({ _tag: "Reading" })
          yield* TestClock.adjust(LIMITS.viewDataTimeLimitMillis - 1)
          yield* settle
          expect(yield* rb.viewData(0)).toEqual({ _tag: "Reading" })
          yield* TestClock.adjust(1)
          yield* settle
          expect(yield* rb.viewData(0)).toEqual({ _tag: "TookTooLong" })
        }),
      undefined,
      { testClock: true },
    )
  })

  it("keeps data of `maxViewDataChars` characters as JSON, none longer, none its schema can't encode, and none of a read that dies or throws", async () => {
    const at = LIMITS.maxViewDataChars - GAUGE_AROUND
    await withViewData(
      [
        `<Gauge value="1" size={${at}} />`,
        `<Gauge value="1" size={${at + 1}} />`,
        '<Gauge value="not a number" />',
        '<Gauge value="die" />',
        '<Gauge value="throw" />',
      ].join("\n\n"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          const kept = yield* rb.viewDataOnce(0, (got) => got?._tag === "Read")
          expect(JSON.stringify(kept?._tag === "Read" ? kept.data : undefined).length).toBe(
            LIMITS.maxViewDataChars,
          )
          expect(yield* rb.viewDataOnce(1, (got) => got?._tag !== "Reading")).toEqual({
            _tag: "TooLarge",
          })
          expect(yield* rb.viewDataOnce(2, (got) => got?._tag !== "Reading")).toEqual({
            _tag: "Unencodable",
          })
          for (const index of [3, 4])
            expect(yield* rb.viewDataOnce(index, (got) => got?._tag !== "Reading")).toEqual({
              _tag: "ReadFailed",
            })
        }),
    )
  })

  it("logs at most four of a block's distinct read failures, a repeat of any of them never, and then once that the rest aren't", async () => {
    const warnings: string[] = []
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn")
        warnings.push(Array.isArray(message) ? message.join(" ") : String(message))
    })
    const says = ["one", "two", "one", "three", "four", "five", "six"]
    let reads = 0
    const runbook = (text: string) =>
      `<Render id="gen" file="a.txt">\n\`\`\`\n${text}\n\`\`\`\n</Render>`
    await withViewData(
      runbook("read 0"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          for (let read = 1; read < says.length; read++) {
            yield* eventually(
              Effect.sync(() => calls.length),
              (asked) => asked === read,
            )
            yield* rb.reload(runbook(`read ${read}`))
          }
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === says.length,
          )
          yield* Effect.sleep("20 millis")
          const failed = 'Render "gen" failed to read its view data'
          expect(warnings).toEqual([
            `${failed}: one`,
            `${failed}: two`,
            `${failed}: three`,
            `${failed}: four`,
            `${failed} in a fifth way: its other failures aren't logged.`,
          ])
        }).pipe(Effect.provide(Logger.layer([logger]))),
      () => Effect.suspend(() => Effect.die(new Error(says[reads++] ?? "more"))),
    )
  })

  it("logs why a read failed, redacted and on one line, once for each message, and gives it to no client", async () => {
    const warnings: string[] = []
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn")
        warnings.push(Array.isArray(message) ? message.join(" ") : String(message))
    })
    let says = "The render broke at https://oauth2:hunter2-token@example.com\nsee above"
    const runbook = (text: string) =>
      `<Render id="gen" file="a.txt">\n\`\`\`\n${text}\n\`\`\`\n</Render>`
    await withViewData(
      runbook("AAA"),
      (calls) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* open
          const record = yield* rb.record
          yield* rb.trust
          expect(yield* rb.viewDataOnce(0, (got) => got?._tag === "ReadFailed")).toEqual({
            _tag: "ReadFailed",
          })
          yield* eventually(
            Effect.sync(() => warnings.length),
            (logged) => logged === 1,
          )
          yield* rb.reload(runbook("BBB"))
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 2,
          )
          yield* Effect.sleep("20 millis")
          says = "The render broke again."
          yield* rb.reload(runbook("CCC"))
          yield* eventually(
            Effect.sync(() => warnings.length),
            (logged) => logged === 2,
          )
          expect(calls.length).toBe(3)
          expect(warnings).toEqual([
            'Render "gen" failed to read its view data: The render broke at https://[REDACTED]@example.com[U+000A]see above',
            'Render "gen" failed to read its view data: The render broke again.',
          ])
          const block = yield* engine.getBlock({ session: rb.session, block: blockId("gen") })
          const session = yield* engine.getSession({ session: rb.session })
          yield* rb.close
          const events = Array.from(yield* Fiber.join(record))
          for (const sent of [block, session, events])
            expect(JSON.stringify(sent)).not.toContain("The render broke")
        }).pipe(Effect.provide(Logger.layer([logger]))),
      () => Effect.suspend(() => Effect.die(new Error(says))),
    )
  })

  it("is dropped by a reset of its block, and read again from nothing: a read under way when it came is never shown", async () => {
    const gate = Latch.makeUnsafe(true)
    await withViewData(
      '<Render id="gen" file="a.txt">\n```\nAAA\n```\n</Render>',
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.viewDataOnce(0, isRendered("AAA"))
          yield* gate.close
          yield* rb.reset("gen")
          expect(yield* rb.viewData(0)).toEqual({ _tag: "Reading" })
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 2,
          )
          yield* rb.reset("gen")
          expect(yield* rb.viewData(0)).toEqual({ _tag: "Reading" })
          yield* gate.open
          expect(yield* rb.viewDataOnce(0, isRendered("AAA"))).toEqual(rendered("a.txt", "AAA"))
          expect(calls.map(({ interrupted }) => interrupted)).toEqual([false, true, false])
        }),
      heldBy(gate),
    )
  })

  // The replaced read can't be interrupted and ends before the session would take it, so the token check never decides here (viewDataToken.test.ts does).
  it("never shows what a read it asked for before a reset gives, though the read could not be stopped and its block asks for the same read again", async () => {
    const first = Latch.makeUnsafe(false)
    const second = Latch.makeUnsafe(false)
    let renders = 0
    await withViewData(
      '<Render id="gen" file="a.txt">\n```\nAAA\n```\n</Render>',
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 1,
          )
          yield* rb.reset("gen")
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 2,
          )
          expect(calls.map(({ interrupted }) => interrupted)).toEqual([false, false])
          yield* first.open
          yield* eventually(
            Effect.sync(() => calls[0]?.interrupted),
            (interrupted) => interrupted === true,
          )
          yield* Effect.sleep("20 millis")
          expect(yield* rb.viewData(0)).toEqual({ _tag: "Reading" })
          yield* second.open
          expect(yield* rb.viewDataOnce(0, isRendered("second"))).toEqual(
            rendered("a.txt", "second"),
          )
        }),
      () =>
        Effect.suspend(() => {
          renders += 1
          return renders === 1
            ? Effect.uninterruptible(first.await.pipe(Effect.as("first")))
            : second.await.pipe(Effect.as("second"))
        }),
    )
  })

  it("keeps the session's view data to `maxSessionViewDataChars` characters as JSON: a read past it isn't kept, and no other block's is dropped", async () => {
    const size = LIMITS.maxViewDataChars - GAUGE_AROUND
    expect(LIMITS.maxSessionViewDataChars / LIMITS.maxViewDataChars).toBe(16)
    await withViewData(
      Array.from(
        { length: 17 },
        (_, index) => `<Gauge value="${index % 10}" size={${size}} />`,
      ).join("\n\n"),
      () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* open
          const record = yield* rb.record
          yield* rb.trust
          const shown = engine.getSession({ session: rb.session })
          const states = yield* eventually(
            Effect.map(shown, (got) => got.shown.map(({ viewData }) => viewData?._tag)),
            (tags) => tags.every((tag) => tag !== undefined && tag !== "Reading"),
          )
          expect(states.filter((tag) => tag === "Read").length).toBe(16)
          expect(states.filter((tag) => tag === "SessionFull").length).toBe(1)
          expect(JSON.stringify((yield* shown).shown).length).toBeLessThan(
            LIMITS.maxSessionViewDataChars + 10_000,
          )
          yield* rb.close
          const log: Iterable<EventEnvelope> = yield* Fiber.join(record)
          const changes = Array.from(log).flatMap(({ event }) =>
            event._tag === "ShownChanged" && event.shown.viewData !== undefined
              ? [[event.shown.index, event.shown.viewData._tag] as const]
              : [],
          )
          const ended = changes.filter(([, tag]) => tag !== "Reading")
          expect(ended.at(-1)?.[1]).toBe("SessionFull")
          for (const [index, tag] of ended.slice(0, -1)) {
            expect(tag).toBe("Read")
            expect(states[index]).toBe("Read")
          }
        }),
    )
  })

  const gaugeOf = (id: string, value: number, chars: number) =>
    `<Gauge id="${id}" value="${value}" size={${chars - GAUGE_AROUND}} />`
  const statesOf = (session: SessionView["session"]) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const got = yield* engine.getSession({ session })
      return got.shown.map(({ viewData }) => viewData?._tag)
    })
  const gaugeRead = (got: ViewDataView | undefined): unknown =>
    got?._tag === "Read" &&
    typeof got.data === "object" &&
    got.data !== null &&
    "text" in got.data &&
    typeof got.data["text"] === "string"
      ? { value: got.data["value"], length: got.data["text"].length }
      : got?._tag
  const isNot = (before: unknown) => (got: ViewDataView | undefined) =>
    JSON.stringify(gaugeRead(got)) !== JSON.stringify(before)

  it("holds view data of exactly `maxSessionViewDataChars` characters as JSON, and gives SessionFull to a read one character past it, in place of that block's own earlier data", async () => {
    const full = LIMITS.maxViewDataChars
    expect(15 * full + (full - GAUGE_AROUND) + GAUGE_AROUND).toBe(LIMITS.maxSessionViewDataChars)
    const runbook = (last: number) =>
      [
        ...Array.from({ length: 15 }, (_, index) => gaugeOf(`g${index}`, index % 10, full)),
        gaugeOf("small", 0, GAUGE_AROUND),
        gaugeOf("last", 0, last),
      ].join("\n\n")
    await withViewData(runbook(full - GAUGE_AROUND), () =>
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        const states = yield* eventually(statesOf(rb.session), (tags) =>
          tags.every((tag) => tag !== undefined && tag !== "Reading"),
        )
        expect(states).toEqual(Array.from({ length: 17 }, () => "Read"))
        yield* rb.reload(runbook(full - GAUGE_AROUND + 1))
        const last = yield* rb.viewDataOnce(
          16,
          isNot({ value: 0, length: full - 2 * GAUGE_AROUND }),
        )
        expect(gaugeRead(last)).toBe("SessionFull")
        expect(yield* statesOf(rb.session)).toEqual([
          ...Array.from({ length: 16 }, () => "Read" as const),
          "SessionFull" as const,
        ])
      }),
    )
  })

  it("counts no block's own earlier data against its new read: a session at `maxSessionViewDataChars` keeps a block's read of the same size", async () => {
    const full = LIMITS.maxViewDataChars
    const runbook = (lastValue: number) =>
      Array.from({ length: 16 }, (_, index) =>
        gaugeOf(`g${index}`, index === 15 ? lastValue : index % 10, full),
      ).join("\n\n")
    await withViewData(runbook(5), () =>
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        const states = yield* eventually(statesOf(rb.session), (tags) =>
          tags.every((tag) => tag !== undefined && tag !== "Reading"),
        )
        expect(states).toEqual(Array.from({ length: 16 }, () => "Read"))
        yield* rb.reload(runbook(6))
        const last = yield* rb.viewDataOnce(15, isNot({ value: 5, length: full - GAUGE_AROUND }))
        expect(gaugeRead(last)).toEqual({ value: 6, length: full - GAUGE_AROUND })
        expect(yield* statesOf(rb.session)).toEqual(Array.from({ length: 16 }, () => "Read"))
      }),
    )
  })

  it("is never read for a block whose configuration is wrong, beside one that reads", async () => {
    await withViewData(
      ['<Snippet file="bad.txt" />', snippet('file="good.txt"', "good")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          expect(yield* rb.viewDataOnce(1, isRendered("good"))).toEqual(
            rendered("good.txt", "good"),
          )
          expect(yield* rb.viewData(0)).toBeUndefined()
          expect(calls.map((call) => call.template)).toEqual(["good"])
        }),
    )
  })

  it("is a task's too, with the values it reads, and its run waits for nothing its view data does not", async () => {
    await withViewData(
      [
        CONFIG,
        '<Render id="gen" file="main.tf" inputsId="config">\n```\n{{ .inputs.region }}\n```\n</Render>',
      ].join("\n\n"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          expect(yield* rb.viewDataOnce(1, isRendered("us-east-1"))).toEqual(
            rendered("main.tf", "us-east-1"),
          )
          expect((yield* rb.status("gen"))._tag).toBe("Idle")
        }),
    )
  })

  it("tells a task's instruction its view is drawn once the session is trusted, the block read again on the BlockStatusChanged trust sends, and get_block holds it", async () => {
    await withViewData('<Render id="gen" file="b.txt">\n```\nb\n```\n</Render>', () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const said = Effect.map(
          engine.getBlock({ session: rb.session, block: blockId("gen") }),
          (got) => asTask(got).instruction?.[0],
        )
        expect(yield* said).toMatchObject({ kind: "text", markdown: "Save this:" })
        const record = yield* rb.record
        yield* rb.trust
        yield* rb.viewDataOnce(0, isRendered("b"))
        const reread = yield* said
        expect(
          asTask(yield* engine.getBlock({ session: rb.session, block: blockId("gen") })).viewData,
        ).toEqual(rendered("b.txt", "b"))
        yield* rb.close
        const log: Iterable<EventEnvelope> = yield* Fiber.join(record)
        expect(
          Array.from(log).some(
            ({ event }) => event._tag === "BlockStatusChanged" && event.block === "gen",
          ),
        ).toBe(true)
        expect(reread).toMatchObject({ kind: "text", markdown: "Save the file above." })
      }),
    )
  })

  it("says what a read gave, a render's failure as the toy says it, in a ShownChanged as each change", async () => {
    await withViewData(
      snippet('file="bad.txt"', "{{ bad }}"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          const record = yield* rb.record
          yield* rb.trust
          expect(yield* rb.viewDataOnce(0, (got) => got?._tag === "Read")).toEqual({
            _tag: "Read",
            data: { _tag: "Failed", file: "bad.txt", message: 'function "bad" not defined' },
          })
          expect(calls.map((call) => call.template)).toEqual(["{{ bad }}"])
          yield* rb.close
          const log: Iterable<EventEnvelope> = yield* Fiber.join(record)
          const shown = Array.from(log).flatMap(({ event }) =>
            event._tag === "ShownChanged" && event.shown.viewData !== undefined
              ? [event.shown.viewData._tag]
              : [],
          )
          expect(shown).toEqual(["Reading", "Read"])
        }),
      () => Effect.fail(new RenderError({ message: 'function "bad" not defined' })),
    )
  })

  it("shows each block its own view data once a reload moves blocks, never the one another block at its place had", async () => {
    await withViewData(
      snippet('id="one" file="one.txt"', "ONE"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.viewDataOnce(0, isRendered("ONE"))
          yield* (yield* FileSystem).writeFile(
            RUNBOOK,
            [
              snippet('id="two" file="two.txt"', "TWO"),
              snippet('id="one" file="one.txt"', "ONE"),
            ].join("\n\n"),
          )
          expect(yield* (yield* RunbookReloads).reload(rb.session, "read", "watcher")).toEqual({
            _tag: "Reloaded",
          })
          expect(yield* rb.viewData(0)).toEqual({ _tag: "Reading" })
          expect(yield* rb.viewData(1)).toEqual(rendered("one.txt", "ONE"))
        }),
      (template, variables) =>
        template === "TWO" ? Effect.never : Effect.sync(() => fakeRender(template, variables)),
    )
  })

  it("is read again for a block a reload puts at a place whose last block asked for the same read", async () => {
    await withViewData(
      [snippet('id="a" file="x.txt"', "SAME"), snippet('id="b" file="x.txt"', "B")].join("\n\n"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.viewDataOnce(0, isRendered("SAME"))
          yield* rb.viewDataOnce(1, isRendered("B"))
          yield* (yield* FileSystem).writeFile(RUNBOOK, snippet('id="b" file="x.txt"', "SAME"))
          expect(yield* (yield* RunbookReloads).reload(rb.session, "read", "watcher")).toEqual({
            _tag: "Reloaded",
          })
          expect(yield* rb.viewDataOnce(0, isRendered("SAME"))).toEqual(rendered("x.txt", "SAME"))
        }),
    )
  })

  it("is read at its new place for a block a reload moves while its read runs: that read is for its old place", async () => {
    const gate = Latch.makeUnsafe(false)
    await withViewData(
      [snippet('id="a" file="a.txt"', "AAA"), snippet('id="b" file="b.txt"', "BBB")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 2,
          )
          expect(
            yield* rb.reload(
              [snippet('id="n" file="n.txt"', "NNN"), snippet('id="a" file="a.txt"', "AAA")].join(
                "\n\n",
              ),
            ),
          ).toEqual({ _tag: "Reloaded" })
          yield* gate.open
          expect(yield* rb.viewDataOnce(1, isRendered("AAA"))).toEqual(rendered("a.txt", "AAA"))
          expect(yield* rb.viewDataOnce(0, isRendered("NNN"))).toEqual(rendered("n.txt", "NNN"))
        }),
      heldBy(gate),
    )
  })

  it("is read for a block a reload moves while its read runs, though a second block of its id takes its old place", async () => {
    const gate = Latch.makeUnsafe(false)
    await withViewData(
      [snippet('id="x" file="x.txt"', "XXX"), snippet('id="a" file="a.txt"', "AAA")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 2,
          )
          expect(
            yield* rb.reload(
              [snippet('id="a" file="a.txt"', "AAA"), snippet('id="a" file="d.txt"', "DUP")].join(
                "\n\n",
              ),
            ),
          ).toEqual({ _tag: "Reloaded" })
          yield* gate.open
          expect(yield* rb.viewDataOnce(0, isRendered("AAA"))).toEqual(rendered("a.txt", "AAA"))
        }),
      heldBy(gate),
    )
  })

  it("never shows at a block's place what a read another block left running there gives", async () => {
    const gate = Latch.makeUnsafe(false)
    const a = snippet('id="a" file="a.txt"', "AAA")
    const c = snippet('id="c" file="c.txt"', "CCC")
    await withViewData(
      [a, c].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.viewDataOnce(1, isRendered("CCC"))
          expect(yield* rb.reload([c, a].join("\n\n"))).toEqual({ _tag: "Reloaded" })
          yield* gate.open
          const seen: Array<ViewDataView | undefined> = []
          const both = Effect.gen(function* () {
            const first = yield* rb.viewData(0)
            seen.push(first)
            return [first, yield* rb.viewData(1)] as const
          })
          yield* eventually(
            both,
            ([first, second]) => isRendered("CCC")(first) && isRendered("AAA")(second),
          )
          expect(seen.filter((shown) => fileOf(shown) === "a.txt")).toEqual([])
          expect(calls.map(({ template }) => template)).toEqual(["AAA", "CCC", "AAA"])
        }),
      (template, variables) =>
        Effect.andThen(
          template === "AAA" ? gate.await : Effect.void,
          Effect.sync(() => fakeRender(template, variables)),
        ),
    )
  })

  it("shows a block a reload changed its last view data until its new read ends", async () => {
    const gate = Latch.makeUnsafe(true)
    await withViewData(
      snippet('id="a" file="a.txt"', "AAA"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.viewDataOnce(0, isRendered("AAA"))
          yield* gate.close
          expect(yield* rb.reload(snippet('id="a" file="a.txt"', "EDITED"))).toEqual({
            _tag: "Reloaded",
          })
          expect(yield* rb.viewData(0)).toEqual(rendered("a.txt", "AAA"))
          yield* gate.open
          expect(yield* rb.viewDataOnce(0, isRendered("EDITED"))).toEqual(
            rendered("a.txt", "EDITED"),
          )
        }),
      heldBy(gate),
    )
  })

  it("starts the next read of a block a reload moves `viewDataEveryMillis` after its last, as without the reload", async () => {
    await withViewData(
      snippet('id="a" file="a.txt"', "AAA"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* settle
          expect(yield* rb.viewData(0)).toEqual(rendered("a.txt", "AAA"))
          yield* TestClock.adjust(100)
          expect(
            yield* rb.reload(
              [
                snippet('id="n" file="n.txt"', "NNN"),
                snippet('id="a" file="a.txt"', "EDITED"),
              ].join("\n\n"),
            ),
          ).toEqual({ _tag: "Reloaded" })
          const edited = () => calls.filter(({ template }) => template === "EDITED").length
          yield* settle
          const atReload = edited()
          yield* TestClock.adjust(LIMITS.viewDataEveryMillis - 101)
          yield* settle
          const justBefore = edited()
          yield* TestClock.adjust(1)
          yield* settle
          expect([atReload, justBefore, edited()]).toEqual([0, 0, 1])
          expect(yield* rb.viewData(1)).toEqual(rendered("a.txt", "EDITED"))
        }),
      undefined,
      { testClock: true },
    )
  })

  it("lets the read running of a block a reload leaves at its place end, and shows it", async () => {
    const gate = Latch.makeUnsafe(false)
    const a = snippet('id="a" file="a.txt"', "AAA")
    await withViewData(
      a,
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 1,
          )
          expect(yield* rb.reload(`${a}\n\nSome text after.`)).toEqual({ _tag: "Reloaded" })
          yield* gate.open
          expect(yield* rb.viewDataOnce(0, isRendered("AAA"))).toEqual(rendered("a.txt", "AAA"))
          expect(calls.map(({ interrupted }) => interrupted)).toEqual([false])
        }),
      heldBy(gate),
    )
  })

  it("keeps the view data of a block with no id at its place, when the block there before had none and asked for the same read", async () => {
    const gate = Latch.makeUnsafe(true)
    const x = snippet('file="x.txt"', "XXX")
    const y = snippet('file="y.txt"', "YYY")
    await withViewData(
      [x, y].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.viewDataOnce(1, isRendered("YYY"))
          yield* gate.close
          expect(yield* rb.reload(`${x}\n\n${y}\n\nSome text after.`)).toEqual({
            _tag: "Reloaded",
          })
          expect([yield* rb.viewData(0), yield* rb.viewData(1)]).toEqual([
            rendered("x.txt", "XXX"),
            rendered("y.txt", "YYY"),
          ])
          expect(calls.length).toBe(2)
          yield* gate.open
        }),
      heldBy(gate),
    )
  })

  it("reads from nothing for a block with no id that asks for another read than the block with no id at its place before", async () => {
    const gate = Latch.makeUnsafe(true)
    await withViewData(
      snippet('file="x.txt"', "XXX"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.viewDataOnce(0, isRendered("XXX"))
          yield* gate.close
          expect(yield* rb.reload(snippet('file="x.txt"', "ZZZ"))).toEqual({ _tag: "Reloaded" })
          expect(yield* rb.viewData(0)).toEqual({ _tag: "Reading" })
          yield* gate.open
          expect(yield* rb.viewDataOnce(0, isRendered("ZZZ"))).toEqual(rendered("x.txt", "ZZZ"))
        }),
      heldBy(gate),
    )
  })

  it("reads nothing again for a block a reload keeps in place or moves, when it asks for what it asked", async () => {
    const a = snippet('id="a" file="a.txt"', "AAA")
    const b = snippet('id="b" file="b.txt"', "BBB")
    await withViewData(
      [a, b].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* settle
          const asked = calls.length
          for (const text of [`${a}\n\n${b}\n\nSome text after.`, `${b}\n\n${a}`]) {
            expect(yield* rb.reload(text)).toEqual({ _tag: "Reloaded" })
            yield* TestClock.adjust(4 * LIMITS.viewDataEveryMillis)
            yield* settle
          }
          expect([asked, calls.length]).toEqual([2, 2])
          expect([yield* rb.viewData(0), yield* rb.viewData(1)]).toEqual([
            rendered("b.txt", "BBB"),
            rendered("a.txt", "AAA"),
          ])
        }),
      undefined,
      { testClock: true },
    )
  })
})
