import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Latch, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import { RenderError } from "../errors/index.ts"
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
import { cutPreview, type RenderPreview, renderPreview } from "./preview.ts"
import {
  Caller,
  type EventEnvelope,
  LIMITS,
  type PreviewView,
  type SessionView,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/**
 * Each render the engine asked for: its template and variables, the bounds
 * it gave, and whether the render was interrupted.
 */
interface Call {
  readonly template: string
  readonly variables: Readonly<Record<string, unknown>>
  readonly bounds: RenderBounds
  interrupted: boolean
}

/**
 * Just enough of a template for these tests: `{{ .inputs.<name> }}` and
 * `{{ .outputs.<block>.<key> }}` give their variable, as boilerplate does.
 */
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

/**
 * Runs `program` against an engine over `runbook` whose previews render with
 * `render` (`fakeRender` by default), each call noted in `calls`. Within
 * the bounds the engine gives, as the WASM runtime does (NodeWasmRuntime),
 * a render past the time limit is stopped, and a text is cut to the most
 * characters given back, with its whole length. With `testClock`, time
 * moves only when the test moves it.
 */
const withPreviews = <A, E>(
  runbook: string,
  program: (calls: Call[]) => Effect.Effect<A, E, Engine | Caller | FileSystem>,
  render: (
    template: string,
    variables: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<string, RenderError> = (template, variables) =>
    Effect.sync(() => fakeRender(template, variables)),
  { testClock = false }: { readonly testClock?: boolean } = {},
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
              Effect.fail(new RenderError({ message: "took too long", tookTooLong: true })),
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
      Effect.provide(
        Layer.succeed(BoilerplateRenderer, {
          renderFile: () => Effect.die("a preview renders strictly"),
          renderFileStrict: () => Effect.die("a preview renders within its bounds"),
          renderPreview: noted,
          renderTemplate: () => Effect.die("a preview renders no folder"),
        }),
      ),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }))),
      Effect.provideService(Caller, { origin: "person" }),
      testClock ? Effect.provide(TestClock.layer()) : (effect) => effect,
    ),
  )
}

/** Renders as `fakeRender` does, once `gate` is open. */
const heldBy =
  (gate: Latch.Latch) => (template: string, variables: Readonly<Record<string, unknown>>) =>
    Effect.andThen(
      gate.await,
      Effect.sync(() => fakeRender(template, variables)),
    )

/** Lets every fiber the step before forked or woke run until it waits, as the test clock stands. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
})

/** What `get` gives once `done` holds of it, polling each millisecond. Dies after five seconds. */
const eventually = <A, E, R>(get: Effect.Effect<A, E, R>, done: (got: A) => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 5000; tries++) {
      const got = yield* get
      if (done(got)) return got
      yield* Effect.sleep("1 millis")
    }
    return yield* Effect.die(new Error("It never came."))
  })

const commandsFor = (view: SessionView) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const files = yield* FileSystem
    const { session } = view
    const target = (block: string) => ({ session, block: blockId(block) })
    /** The preview of the block at `index`, as the session sends it. */
    const preview = (index: number) =>
      Effect.map(
        engine.getSession({ session }),
        (got) => got.shown.find((shown) => shown.index === index)?.preview,
      )
    return {
      session,
      trust: engine.trustSession({ session, hash: view.trust.hash }),
      set: (block: string, values: Record<string, string>) =>
        engine.setValues({ ...target(block), values }),
      submit: (block: string) => engine.runBlock(target(block)),
      run: (block: string) => engine.runBlock(target(block)),
      status: (block: string) => Effect.map(engine.getBlock(target(block)), (got) => got.status),
      preview,
      /** The preview once it is one `done` holds of. */
      previewOnce: (index: number, done: (got: PreviewView | undefined) => boolean) =>
        eventually(preview(index), done),
      record: Effect.forkChild(Stream.runCollect(engine.events({ session }))),
      close: engine.closeSession({ session }),
      /** Saves `text` as the runbook, then reloads the session as its watcher would. */
      reload: (text: string) =>
        Effect.andThen(files.writeFile(RUNBOOK, text), engine.reloadRunbook(session, "read")),
    }
  })

const open = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return yield* commandsFor(result.session)
})

const rendered = (file: string, text: string): PreviewView => ({ _tag: "Rendered", file, text })
const isRendered = (text: string) => (got: PreviewView | undefined) =>
  got?._tag === "Rendered" && got.text === text

/** A toy form of `fields` (YAML lines), with the id `id`. */
const form = (id: string, fields: ReadonlyArray<string>) =>
  [`<Form id="${id}">`, "```yaml", ...fields, "```", "</Form>"].join("\n")

/** Region with a default, a sensitive token with one, and a name with none. */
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

/** `<Snippet>` with `attributes`, whose fence is `template`. */
const snippet = (attributes: string, template: string) =>
  [`<Snippet ${attributes}>`, "```hcl", template, "```", "</Snippet>"].join("\n")

describe("a block's preview", () => {
  // A template the block renders itself, filled, would be neither the
  // template nor its render: the fill reads references and leaves pipes.
  it("sends its view the props it keeps as written unfilled, and its others filled, before trust and after", async () => {
    const props = await withPreviews(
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
          yield* rb.previewOnce(1, (got) => got?._tag === "Rendered")
          return [untrusted, yield* shownProps]
        }),
    )
    const sent = { file: "us-east-1.tf", text: "region = {{ .inputs.region }}" }
    expect(props).toEqual([sent, sent])
  })

  it("renders only once the session is trusted, with the values its block reads as data and a sensitive one `<redacted>`, under its name filled", async () => {
    await withPreviews(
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
          expect(yield* rb.preview(1)).toBeUndefined()
          expect(calls).toEqual([])

          yield* rb.trust
          expect(
            yield* rb.previewOnce(1, isRendered("region = us-east-1 token = <redacted>")),
          ).toEqual(rendered("us-east-1.tf", "region = us-east-1 token = <redacted>"))
          // Template's shape: each value at the top level and under inputs; no secret anywhere.
          const values = { region: "us-east-1", token: "<redacted>", name: "" }
          expect(calls.at(-1)?.variables).toEqual({ ...values, inputs: values, outputs: {} })
          expect(JSON.stringify(calls)).not.toContain("s3cret")
        }),
    )
  })

  it("waits while a field it reads is empty or a block whose outputs it reads is not done, and holds no other block up", async () => {
    await withPreviews(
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
          expect(yield* rb.previewOnce(2, (got) => got !== undefined)).toEqual({
            _tag: "Waiting",
            file: "snippet.txt",
            by: [
              { _tag: "EmptyInput", block: blockId("config"), input: "name" },
              { _tag: "WaitingFor", block: blockId("other"), capability: "run" },
            ],
          })
          // A block after it, which reads nothing, is not held up by it.
          expect((yield* rb.status("after"))?._tag).toBe("Idle")

          // A reader gets a form's changes once it is submitted, as any block does.
          yield* rb.set("config", { name: "vpc" })
          yield* rb.submit("config")
          expect(
            (yield* rb.previewOnce(2, (got) => got?._tag === "Waiting")) as unknown,
          ).toMatchObject({
            by: [{ _tag: "WaitingFor", block: blockId("other") }],
          })
          expect(calls).toEqual([])
          yield* rb.submit("other")
          expect(yield* rb.previewOnce(2, isRendered("vpc y"))).toEqual(
            rendered("snippet.txt", "vpc y"),
          )
        }),
    )
  })

  it("gives an output it reads as data, a sensitive one `<redacted>`, and only the outputs it reads", async () => {
    await withPreviews(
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
          yield* rb.previewOnce(1, isRendered("AKIA/<redacted>"))
          expect(calls.at(-1)?.variables).toEqual({
            inputs: {},
            outputs: { keys: { id: "AKIA", secret: "<redacted>" } },
          })
          expect(JSON.stringify(calls)).not.toContain("hunter2")
        }),
    )
  })

  it("renders again when what it reads changes, the newest render stopping the one before, at most once each `previewEveryMillis`", async () => {
    const started: number[] = []
    await withPreviews(
      [CONFIG, snippet('inputsId="config"', "{{ .inputs.region }}")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.previewOnce(1, isRendered("us-east-1"))
          yield* rb.submit("config")
          for (const region of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
            yield* rb.set("config", { region })
            yield* Effect.sleep("20 millis")
          }
          expect(yield* rb.previewOnce(1, isRendered("h"))).toEqual(rendered("snippet.txt", "h"))
          // Each render waited its turn, and the ones a newer value replaced in
          // that wait never rendered: far fewer than the eight values.
          for (let i = 1; i < started.length; i++)
            expect(started[i]! - started[i - 1]!).toBeGreaterThanOrEqual(
              LIMITS.previewEveryMillis - 1,
            )
          expect(calls.length).toBeLessThanOrEqual(4)
          expect(calls.at(-1)?.variables["region"]).toBe("h")
        }),
      (template, variables) =>
        Effect.sync(() => {
          if (template !== "") started.push(Date.now())
          return fakeRender(template, variables)
        }),
    )
  })

  it("stops a render still going when a newer one starts, and never shows what it would have", async () => {
    await withPreviews(
      [CONFIG, snippet('inputsId="config"', "{{ .inputs.region }}")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.submit("config")
          yield* rb.previewOnce(1, (got) => got?._tag === "Rendering")
          yield* rb.set("config", { region: "next" })
          expect(yield* rb.previewOnce(1, isRendered("next"))).toEqual(
            rendered("snippet.txt", "next"),
          )
          expect(calls.map((call) => call.interrupted)).toEqual([true, false])
        }),
      // The first render never ends; the next renders.
      (template, variables) =>
        variables["region"] === "us-east-1"
          ? Effect.never
          : Effect.sync(() => fakeRender(template, variables)),
    )
  })

  it("stops a render that takes over `previewTimeLimitMillis`, as one that took too long", async () => {
    await withPreviews(
      [CONFIG, snippet('inputsId="config" file="slow.txt"', "{{ .inputs.region }}")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          const started = Date.now()
          expect(yield* rb.previewOnce(1, (got) => got?._tag === "TookTooLong")).toEqual({
            _tag: "TookTooLong",
            file: "slow.txt",
          })
          expect(Date.now() - started).toBeGreaterThanOrEqual(LIMITS.previewTimeLimitMillis - 50)
          expect(calls.map((call) => [call.bounds, call.interrupted])).toEqual([
            [
              { timeLimitMillis: LIMITS.previewTimeLimitMillis, maxChars: LIMITS.maxPreviewChars },
              true,
            ],
          ])
        }),
      () => Effect.never,
    )
  })

  // A block with a configuration error has no props to preview: its file is never rendered.
  it("renders no file for a block whose configuration is wrong, beside one that renders", async () => {
    await withPreviews(
      ['<Snippet file="bad.txt" />', snippet('file="good.txt"', "good")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          expect(yield* rb.previewOnce(1, isRendered("good"))).toEqual(rendered("good.txt", "good"))
          expect(yield* rb.preview(0)).toBeUndefined()
          expect(calls.map((call) => call.template)).toEqual(["good"])
        }),
    )
  })

  it("is a task's too, with the values it reads, and its run waits for nothing the preview does not", async () => {
    await withPreviews(
      [
        CONFIG,
        '<Render id="gen" file="main.tf" inputsId="config">\n```\n{{ .inputs.region }}\n```\n</Render>',
      ].join("\n\n"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          expect(yield* rb.previewOnce(1, isRendered("us-east-1"))).toEqual(
            rendered("main.tf", "us-east-1"),
          )
          expect((yield* rb.status("gen"))?._tag).toBe("Idle")
        }),
    )
  })

  // The window reads the block again on its BlockStatusChanged, which
  // trust sends, and so gets the instruction for a preview it now draws.
  it("tells a task's instruction its preview is drawn once the session is trusted, the block read again on the BlockStatusChanged trust sends", async () => {
    await withPreviews('<Render id="gen" file="b.txt">\n```\nb\n```\n</Render>', () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* open
        const said = Effect.map(
          engine.getBlock({ session: rb.session, block: blockId("gen") }),
          (got) => got.instruction?.[0],
        )
        expect(yield* said).toMatchObject({ kind: "text", markdown: "Save this:" })
        const record = yield* rb.record
        yield* rb.trust
        yield* rb.previewOnce(0, isRendered("b"))
        const reread = yield* said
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

  // A template over the bound can't come from a runbook: a runbook file
  // holds 256 KiB at most. renderPreview's own tests show the bound.
  it("says a render's failure, as its preview, in a ShownChanged as each preview change", async () => {
    await withPreviews(
      snippet('file="bad.txt"', "{{ bad }}"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          const record = yield* rb.record
          yield* rb.trust
          expect(yield* rb.previewOnce(0, (got) => got?._tag === "Failed")).toEqual({
            _tag: "Failed",
            file: "bad.txt",
            message: 'function "bad" not defined',
          })
          expect(calls.map((call) => call.template)).toEqual(["{{ bad }}"])
          yield* rb.close
          const log: Iterable<EventEnvelope> = yield* Fiber.join(record)
          const shown = Array.from(log).flatMap(({ event }) =>
            event._tag === "ShownChanged" && event.shown.preview !== undefined
              ? [event.shown.preview._tag]
              : [],
          )
          expect(shown).toEqual(["Rendering", "Failed"])
        }),
      () => Effect.fail(new RenderError({ message: 'function "bad" not defined' })),
    )
  })

  it("shows each block its own preview once a reload moves blocks, never the one another block at its place had", async () => {
    await withPreviews(
      snippet('id="one" file="one.txt"', "ONE"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.previewOnce(0, isRendered("ONE"))
          // A new block first, whose render never ends, so `one` moves to place 1.
          yield* (yield* FileSystem).writeFile(
            RUNBOOK,
            [
              snippet('id="two" file="two.txt"', "TWO"),
              snippet('id="one" file="one.txt"', "ONE"),
            ].join("\n\n"),
          )
          expect(yield* (yield* Engine).reloadRunbook(rb.session, "read")).toEqual({
            _tag: "Reloaded",
          })
          expect(yield* rb.preview(0)).toEqual({ _tag: "Rendering", file: "two.txt" })
          // `one` keeps what it showed, at its new place.
          expect(yield* rb.preview(1)).toEqual(rendered("one.txt", "ONE"))
        }),
      (template, variables) =>
        template === "TWO" ? Effect.never : Effect.sync(() => fakeRender(template, variables)),
    )
  })

  it("renders again for a block a reload puts at a place whose last block asked for the same render", async () => {
    await withPreviews(
      [snippet('id="a" file="x.txt"', "SAME"), snippet('id="b" file="x.txt"', "B")].join("\n\n"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.previewOnce(0, isRendered("SAME"))
          yield* rb.previewOnce(1, isRendered("B"))
          // `a` goes, and `b`, now first, asks for what `a` asked for there.
          yield* (yield* FileSystem).writeFile(RUNBOOK, snippet('id="b" file="x.txt"', "SAME"))
          expect(yield* (yield* Engine).reloadRunbook(rb.session, "read")).toEqual({
            _tag: "Reloaded",
          })
          expect(yield* rb.previewOnce(0, isRendered("SAME"))).toEqual(rendered("x.txt", "SAME"))
        }),
    )
  })

  it("renders at its new place a block a reload moves while its render runs: that render is for its old place", async () => {
    const gate = Latch.makeUnsafe(false)
    await withPreviews(
      [snippet('id="a" file="a.txt"', "AAA"), snippet('id="b" file="b.txt"', "BBB")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 2,
          )
          // `n` takes `a`'s place and `b` goes, while both renders wait.
          expect(
            yield* rb.reload(
              [snippet('id="n" file="n.txt"', "NNN"), snippet('id="a" file="a.txt"', "AAA")].join(
                "\n\n",
              ),
            ),
          ).toEqual({ _tag: "Reloaded" })
          yield* gate.open
          expect(yield* rb.previewOnce(1, isRendered("AAA"))).toEqual(rendered("a.txt", "AAA"))
          expect(yield* rb.previewOnce(0, isRendered("NNN"))).toEqual(rendered("n.txt", "NNN"))
        }),
      heldBy(gate),
    )
  })

  it("renders a block a reload moves while its render runs, though a second block of its id takes its old place", async () => {
    const gate = Latch.makeUnsafe(false)
    await withPreviews(
      [snippet('id="x" file="x.txt"', "XXX"), snippet('id="a" file="a.txt"', "AAA")].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* eventually(
            Effect.sync(() => calls.length),
            (asked) => asked === 2,
          )
          // `a` moves to the first place, and a second block of its id takes the place it had.
          expect(
            yield* rb.reload(
              [snippet('id="a" file="a.txt"', "AAA"), snippet('id="a" file="d.txt"', "DUP")].join(
                "\n\n",
              ),
            ),
          ).toEqual({ _tag: "Reloaded" })
          yield* gate.open
          expect(yield* rb.previewOnce(0, isRendered("AAA"))).toEqual(rendered("a.txt", "AAA"))
        }),
      heldBy(gate),
    )
  })

  it("never shows at a block's place what a render another block left running there gives", async () => {
    const gate = Latch.makeUnsafe(false)
    const a = snippet('id="a" file="a.txt"', "AAA")
    const c = snippet('id="c" file="c.txt"', "CCC")
    await withPreviews(
      [a, c].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.previewOnce(1, isRendered("CCC"))
          // `c`, its render ended, takes the place of `a`, whose render runs on there.
          expect(yield* rb.reload([c, a].join("\n\n"))).toEqual({ _tag: "Reloaded" })
          yield* gate.open
          const seen: Array<PreviewView | undefined> = []
          const both = Effect.gen(function* () {
            const first = yield* rb.preview(0)
            seen.push(first)
            return [first, yield* rb.preview(1)] as const
          })
          yield* eventually(
            both,
            ([first, second]) => isRendered("CCC")(first) && isRendered("AAA")(second),
          )
          expect(seen.filter((shown) => shown?.file === "a.txt")).toEqual([])
          expect(calls.map(({ template }) => template)).toEqual(["AAA", "CCC", "AAA"])
        }),
      (template, variables) =>
        Effect.andThen(
          template === "AAA" ? gate.await : Effect.void,
          Effect.sync(() => fakeRender(template, variables)),
        ),
    )
  })

  it("shows a block a reload changed its last preview until its new render ends", async () => {
    const gate = Latch.makeUnsafe(true)
    await withPreviews(
      snippet('id="a" file="a.txt"', "AAA"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.previewOnce(0, isRendered("AAA"))
          yield* gate.close
          expect(yield* rb.reload(snippet('id="a" file="a.txt"', "EDITED"))).toEqual({
            _tag: "Reloaded",
          })
          expect(yield* rb.preview(0)).toEqual(rendered("a.txt", "AAA"))
          yield* gate.open
          expect(yield* rb.previewOnce(0, isRendered("EDITED"))).toEqual(
            rendered("a.txt", "EDITED"),
          )
        }),
      heldBy(gate),
    )
  })

  it("starts the next render of a block a reload moves `previewEveryMillis` after its last, as without the reload", async () => {
    await withPreviews(
      snippet('id="a" file="a.txt"', "AAA"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* settle
          expect(yield* rb.preview(0)).toEqual(rendered("a.txt", "AAA"))
          yield* TestClock.adjust(100)
          // A new block first, so `a` moves; its template changed, so it renders again.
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
          yield* TestClock.adjust(LIMITS.previewEveryMillis - 101)
          yield* settle
          const justBefore = edited()
          yield* TestClock.adjust(1)
          yield* settle
          expect([atReload, justBefore, edited()]).toEqual([0, 0, 1])
          expect(yield* rb.preview(1)).toEqual(rendered("a.txt", "EDITED"))
        }),
      undefined,
      { testClock: true },
    )
  })

  it("lets the render running of a block a reload leaves at its place end, and shows it", async () => {
    const gate = Latch.makeUnsafe(false)
    const a = snippet('id="a" file="a.txt"', "AAA")
    await withPreviews(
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
          expect(yield* rb.previewOnce(0, isRendered("AAA"))).toEqual(rendered("a.txt", "AAA"))
          expect(calls.map(({ interrupted }) => interrupted)).toEqual([false])
        }),
      heldBy(gate),
    )
  })

  it("keeps the preview of a block with no id at its place, when the block there before had none and asked for the same render", async () => {
    const gate = Latch.makeUnsafe(true)
    const x = snippet('file="x.txt"', "XXX")
    const y = snippet('file="y.txt"', "YYY")
    await withPreviews(
      [x, y].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.previewOnce(1, isRendered("YYY"))
          yield* gate.close
          expect(yield* rb.reload(`${x}\n\n${y}\n\nSome text after.`)).toEqual({
            _tag: "Reloaded",
          })
          expect([yield* rb.preview(0), yield* rb.preview(1)]).toEqual([
            rendered("x.txt", "XXX"),
            rendered("y.txt", "YYY"),
          ])
          expect(calls.length).toBe(2)
          yield* gate.open
        }),
      heldBy(gate),
    )
  })

  it("renders from nothing a block with no id that asks for another render than the block with no id at its place before", async () => {
    const gate = Latch.makeUnsafe(true)
    await withPreviews(
      snippet('file="x.txt"', "XXX"),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.previewOnce(0, isRendered("XXX"))
          yield* gate.close
          // It may be another block: what it shows is never the one before's.
          expect(yield* rb.reload(snippet('file="x.txt"', "ZZZ"))).toEqual({ _tag: "Reloaded" })
          expect(yield* rb.preview(0)).toEqual({ _tag: "Rendering", file: "x.txt" })
          yield* gate.open
          expect(yield* rb.previewOnce(0, isRendered("ZZZ"))).toEqual(rendered("x.txt", "ZZZ"))
        }),
      heldBy(gate),
    )
  })

  it("renders nothing again for a block a reload keeps in place or moves, when it asks for what it asked", async () => {
    const a = snippet('id="a" file="a.txt"', "AAA")
    const b = snippet('id="b" file="b.txt"', "BBB")
    await withPreviews(
      [a, b].join("\n\n"),
      (calls) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* settle
          const asked = calls.length
          // Text after the blocks, then the blocks swapped.
          for (const text of [`${a}\n\n${b}\n\nSome text after.`, `${b}\n\n${a}`]) {
            expect(yield* rb.reload(text)).toEqual({ _tag: "Reloaded" })
            yield* TestClock.adjust(4 * LIMITS.previewEveryMillis)
            yield* settle
          }
          expect([asked, calls.length]).toEqual([2, 2])
          expect([yield* rb.preview(0), yield* rb.preview(1)]).toEqual([
            rendered("b.txt", "BBB"),
            rendered("a.txt", "AAA"),
          ])
        }),
      undefined,
      { testClock: true },
    )
  })
})

describe("renderPreview", () => {
  const request = { file: "f.txt", template: "t", variables: {} }

  it("shows the text the renderer cut to `maxPreviewChars`, saying how many characters of its whole length it left out", async () => {
    const cut = "y".repeat(LIMITS.maxPreviewChars)
    const renderer: RenderPreview = () =>
      Effect.succeed({ text: cut, length: LIMITS.maxPreviewChars + 10 })
    expect(await Effect.runPromise(renderPreview(renderer, request))).toEqual({
      _tag: "Rendered",
      file: "f.txt",
      text: cut,
      cut: 10,
    })
  })

  it("shows a text of exactly `maxPreviewChars` whole, with no cut", async () => {
    const full = "y".repeat(LIMITS.maxPreviewChars)
    const renderer: RenderPreview = () => Effect.succeed({ text: full, length: full.length })
    expect(await Effect.runPromise(renderPreview(renderer, request))).toEqual({
      _tag: "Rendered",
      file: "f.txt",
      text: full,
    })
  })

  it("never cuts inside a character: an emoji, two UTF-16 units, that straddles the bound goes whole", () => {
    const straddles = "y".repeat(LIMITS.maxPreviewChars - 1) + "😀" + "z"
    const left = { text: "y".repeat(LIMITS.maxPreviewChars - 1), cut: 3 }
    expect(cutPreview(straddles)).toEqual(left)
    // As the renderer gives it: cut at the bound, inside the emoji, with the whole length.
    expect(cutPreview(straddles.slice(0, LIMITS.maxPreviewChars), straddles.length)).toEqual(left)
    expect(cutPreview("short")).toEqual({ text: "short" })
  })

  it("asks the renderer to stop the render at `previewTimeLimitMillis` and cut its text at `maxPreviewChars`, and shows one it stopped as one that took too long", async () => {
    const asked: RenderBounds[] = []
    const stopped: RenderPreview = (_template, _variables, bounds) =>
      Effect.suspend(() => {
        asked.push(bounds)
        return Effect.fail(new RenderError({ message: "stopped", tookTooLong: true }))
      })
    expect(await Effect.runPromise(renderPreview(stopped, request))).toEqual({
      _tag: "TookTooLong",
      file: "f.txt",
    })
    expect(asked).toEqual([
      { timeLimitMillis: LIMITS.previewTimeLimitMillis, maxChars: LIMITS.maxPreviewChars },
    ])
  })

  it("shows any other failure as the renderer's message, the renderer's own among them, rendering once", async () => {
    const templates: string[] = []
    const cannotStart: RenderPreview = (template) =>
      Effect.suspend(() => {
        templates.push(template)
        return Effect.fail(new RenderError({ message: "could not load the WASM: reinstall" }))
      })
    expect(await Effect.runPromise(renderPreview(cannotStart, request))).toEqual({
      _tag: "Failed",
      file: "f.txt",
      message: "could not load the WASM: reinstall",
    })
    expect(templates).toEqual(["t"])
  })

  it("renders a template of `maxPreviewChars`, and none longer", async () => {
    let renders = 0
    const counting: RenderPreview = (template) =>
      Effect.sync(() => {
        renders++
        return { text: template.slice(0, 3), length: 3 }
      })
    const at = { ...request, template: "z".repeat(LIMITS.maxPreviewChars) }
    expect(await Effect.runPromise(renderPreview(counting, at))).toEqual({
      _tag: "Rendered",
      file: "f.txt",
      text: "zzz",
    })
    const over = { ...request, template: "z".repeat(LIMITS.maxPreviewChars + 1) }
    expect(await Effect.runPromise(renderPreview(counting, over))).toEqual({
      _tag: "TooLarge",
      file: "f.txt",
    })
    expect(renders).toBe(1)
  })
})
