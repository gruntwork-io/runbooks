import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Arbitrary, Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  TaskFailed,
  type TaskReads,
  type ViewInput,
} from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { ConfigError } from "@runbooks/core/document/configError"
import { INVISIBLE_CHARACTER, markedInvisible } from "@runbooks/core/document/invisible"
import { FileWriteError, RenderError } from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type BlockView,
  type DocumentBlock,
  type EngineClient,
  LIMITS,
  type NextFiles,
  type SessionId,
  type SettingsChange,
  type ViewDataDecoded,
} from "@runbooks/core/protocol"
import {
  BoilerplateRenderer,
  type BoilerplateRendererShape,
} from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { runOnQuickClock } from "@runbooks/core/test-utils/quickClock"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { anyOf, between, holds, oneOf, textOf } from "@runbooks/core/test-utils/holds"
import type { RenderBounds } from "@runbooks/core/services/WasmRuntime"
import {
  shownPreview,
  DEFAULT_FILE,
  filePathProblem,
  renderFile,
  templateInline,
  templateInlineFile,
} from "./block.ts"
import { MAX_PREVIEW_CHARS, RenderedFile } from "./shape.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const publisher = defineTask({
  name: "Publish",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ secret: Schema.optionalKey(Schema.String) }),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({ account: { sensitive: false }, token: { sensitive: true } }),
  run: (p) =>
    Stream.make(
      { _tag: "Output", key: "account", value: "1234" },
      { _tag: "Output", key: "token", value: p.secret ?? "t0ken" },
    ),
  instruction: () => [],
})

interface Rendered {
  readonly template: string
  readonly variables: Record<string, unknown>
  readonly timeLimitMillis?: number
}

const lookup = (variables: Record<string, unknown>, at: string): string | undefined => {
  let value: unknown = variables
  for (const key of at.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return typeof value === "string" ? value : JSON.stringify(value)
}

const renderer = () => {
  const calls: Rendered[] = []
  const strict: BoilerplateRendererShape["renderFileStrict"] = (template, variables) =>
    Effect.suspend(() => {
      calls.push({ template, variables })
      if (template.includes("{{ fail }}")) {
        const quoted = Object.entries(variables)
          .flatMap(([, value]) => (typeof value === "string" ? [value] : []))
          .join(", ")
        return Effect.fail(new RenderError({ message: `error calling fail: ${quoted}` }))
      }
      return Effect.succeed(
        template.replaceAll(
          /\{\{\s*\.([\w.]+)\s*\}\}/g,
          (written, at: string) => lookup(variables, at) ?? written,
        ),
      )
    })
  const shape: BoilerplateRendererShape = {
    renderFileStrict: strict,
    renderPreview: (template, variables, bounds) =>
      template.includes("{{ huge }}")
        ? Effect.succeed({
            text: "y".repeat(Math.min(bounds.maxChars, 100)),
            length: LIMITS.maxRenderedBytes + 1,
          })
        : template.includes("{{ slow }}")
          ? Effect.suspend(() => {
              calls.push({
                template,
                variables: { ...variables },
                timeLimitMillis: bounds.timeLimitMillis,
              })
              return Effect.fail(
                new RenderError({
                  message: "took too long",
                  tookTooLong: true,
                  millis: bounds.timeLimitMillis,
                }),
              )
            })
          : Effect.map(strict(template, { ...variables }), (text) => ({
              text: text.slice(0, bounds.maxChars),
              length: text.length,
            })),
    renderTemplate: () => Effect.die("TemplateInline renders no folder"),
  }
  return { shape, calls }
}

const mint = defineTask({
  name: "Mint",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ marked: Schema.Boolean, value: Schema.optionalKey(Schema.String) }),
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({ key: { sensitive: false } }),
  run: (p, input) =>
    Stream.fromEffectDrain(
      Effect.gen(function* () {
        const at = input.env["RUNBOOK_OUTPUT"]
        if (at === undefined)
          return yield* new TaskFailed({ message: "The run has no outputs file." })
        const fs = yield* FileSystem
        yield* fs
          .appendFile(
            Redacted.value(at),
            `${p.marked ? "sensitive:" : ""}key=${p.value ?? "Mint-s3cr3t"}\n`,
          )
          .pipe(
            Effect.mapError(
              () => new TaskFailed({ message: "The outputs file could not be written." }),
            ),
          )
      }),
    ),
  instruction: () => [],
})

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly blocks: ReadonlyArray<DocumentBlock>
  readonly fs: FileSystemShape
  readonly renders: ReadonlyArray<Rendered>
  readonly trust: Effect.Effect<void, unknown>
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  readonly enter: (
    block: string,
    values: Record<string, FieldValue>,
  ) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly viewData: (index: number) => Effect.Effect<Shown | undefined, unknown>
  readonly settled: (index: number) => Effect.Effect<Shown | undefined, unknown>
}

type Shown = ViewDataDecoded<RenderedFile>

const decodeFile = Schema.decodeUnknownSync(RenderedFile)

const previewOf = (text: string, length = text.length) =>
  shownPreview(text, length, (shown) => shown)

interface Options {
  readonly trust?: boolean
  readonly fs?: FileSystemShape
  readonly settings?: SettingsChange
}

const foldersOf = (files: ReadonlyArray<string>) =>
  files.flatMap((file) => {
    const parts = path.posix.dirname(file).split("/")
    return parts.map((_, i) => parts.slice(0, i + 1).join("/")).filter((f) => f.startsWith("/rb"))
  })

const fileSystemOf = (runbook: string, links: Record<string, string> = {}) =>
  testFileSystem({ [RUNBOOK]: runbook }, ["/work", ...foldersOf([RUNBOOK])], links)

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  options: Options = {},
): Promise<A> => {
  const fs = options.fs ?? fileSystemOf(runbook)
  const { shape, calls } = renderer()
  return runOnQuickClock(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const opened = yield* client.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        const trusting = Effect.asVoid(client.TrustSession({ session, hash: trust.hash }))
        if (options.trust !== false) yield* trusting
        const document = yield* client.GetDocument({ session })
        const target = (block: string) => ({ session, block: blockId(block) })
        const viewData = (index: number) =>
          Effect.map(client.GetSession({ session }), (got): Shown | undefined => {
            const now = got.shown.find((shown) => shown.index === index)?.viewData
            return now?._tag === "Read" ? { _tag: "Read", data: decodeFile(now.data) } : now
          })
        const run = (block: string) =>
          Effect.andThen(
            client.RunBlock(target(block)),
            Effect.map(client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }), (ended) =>
              statusOf(ended.block),
            ),
          )
        const settled = (index: number) =>
          Effect.gen(function* () {
            for (let tries = 0; tries < 5000; tries++) {
              const got = yield* viewData(index)
              if (got !== undefined && got._tag !== "Reading") return got
              yield* Effect.sleep("1 millis")
            }
            return yield* viewData(index)
          })
        return yield* use({
          client,
          session,
          blocks: document.blocks,
          fs,
          renders: calls,
          trust: trusting,
          view: (block) => client.GetBlock(target(block)),
          enter: (block, values) =>
            Effect.andThen(client.SetValues({ ...target(block), values }), run(block)),
          run,
          viewData,
          settled,
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: {
              ...TOY_REGISTRY,
              TemplateInline: templateInline,
              Publish: publisher,
              Mint: mint,
            },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore(options.settings)),
        Effect.provide(testSessionStore({ database: memorySessionDatabase() })),
        Effect.provide(makeTestSpawner()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(Layer.succeed(BoilerplateRenderer, shape)),
        Effect.provide(Layer.succeed(FileSystem, fs)),
      ),
    ),
  )
}

const errorsOf = (blocks: ReadonlyArray<DocumentBlock>): ReadonlyArray<unknown> =>
  blocks.flatMap((block) =>
    block._tag === "Misconfigured"
      ? [[block.id, block.errors.map((e: ConfigError) => [e.code, e.message])]]
      : [],
  )

const inline = (props: string, template: string) =>
  `<TemplateInline ${props}>\n\`\`\`yaml\n${template}\n\`\`\`\n</TemplateInline>`

const APP = [
  '<Form id="app">',
  "```yaml",
  "- name: Name",
  "  type: string",
  "  default: edge",
  "- name: Port",
  "  type: int",
  "  default: 8080",
  "- name: Password",
  "  type: string",
  "  sensitive: true",
  "  default: s3cret",
  "```",
  "</Form>",
].join("\n")

const PER_NAME_FILE = inline(
  'id="gen" inputsId="app" outputPath="config/{{ .inputs.Name }}.yaml" generateFile',
  "name: {{ .inputs.Name }}",
)

const generatedOf = (s: Session) => `/work/${s.session}/generated`

describe("TemplateInline's contract", () => {
  it('is a display block without generateFile, or with it false; a task, a step whose run is Generate, with it true, as a bare prop, {true} or "true"', async () => {
    const runbook = [
      inline('id="none"', "a"),
      inline('id="false" generateFile={false}', "a"),
      inline('id="false_text" generateFile="false"', "a"),
      inline('id="bare" generateFile', "a"),
      inline('id="true" generateFile={true}', "a"),
      inline('id="true_text" generateFile="true"', "a"),
    ].join("\n\n")
    const [blocks, bare] = await withSession(runbook, (s) =>
      Effect.all([Effect.succeed(s.blocks), s.view("bare")]),
    )
    expect(blocks.map((block) => [String(block.id), block.class])).toEqual([
      ["none", "display"],
      ["false", "display"],
      ["false_text", "display"],
      ["bare", "task"],
      ["true", "task"],
      ["true_text", "task"],
    ])
    expect(blocks[0]).toMatchObject({ _tag: "Configured", step: false, effects: [] })
    expect(blocks[3]).toMatchObject({ _tag: "Configured", step: true, effects: ["files"] })
    expect(asTask(bare).labels).toEqual({ run: "Generate", running: "Generating", again: "Update" })
  })

  it("names no Reset: its Update is how it runs again", async () => {
    const view = await withSession(inline('id="gen" generateFile', "a"), (s) => s.view("gen"))
    expect(asTask(view).labels).not.toHaveProperty("reset")
  })

  it("refuses a generateFile that is neither true nor false, a template among them, at its line", async () => {
    const runbook = [
      APP,
      inline('id="templated" inputsId="app" generateFile="{{ .inputs.Name }}"', "a"),
      inline('id="word" generateFile="yes"', "a"),
      inline('id="number" generateFile={1}', "a"),
    ].join("\n\n")
    const errors = await withSession(runbook, (s) => Effect.succeed(errorsOf(s.blocks)))
    const refused = [
      "badProp",
      expect.stringContaining(
        "true or false, as generateFile={true} or generateFile=\"true\": whether the block writes a file is the author's to say, not a value's",
      ),
    ]
    expect(errors).toEqual([
      ["templated", [refused]],
      ["word", [refused]],
      ["number", [refused]],
    ])
  })

  it("refuses `target` and `repository` without generateFile, and needs each with the other with it", async () => {
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      inline('id="target" target="worktree"', "a"),
      inline('id="repository" repository="infra"', "a"),
      inline('id="into_repo" generateFile target="worktree"', "a"),
      inline('id="repo_only" generateFile repository="infra"', "a"),
      inline('id="both" generateFile target="worktree" repository="infra"', "a"),
    ].join("\n\n")
    const errors = await withSession(runbook, (s) => Effect.succeed(errorsOf(s.blocks)))
    const noGenerate = (prop: string) => [
      "badProp",
      expect.stringContaining(
        `\`${prop}\` says where Generate writes the file, and only a block with generateFile={true} has Generate`,
      ),
    ]
    expect(errors).toEqual([
      ["target", [noGenerate("target")]],
      ["repository", [noGenerate("repository")]],
      ["into_repo", [["badProp", expect.stringContaining("name the block that clones")]]],
      ["repo_only", [["badProp", expect.stringContaining('set `target="worktree"`')]]],
    ])
  })

  it("refuses an outputPath that is not a file's path inside its folder, as written, before any value fills it", async () => {
    const paths = [
      ["absolute", "/etc/app.yaml", "not an absolute one"],
      ["drive", "C:/app.yaml", "not an absolute one"],
      ["up", "config/../../app.yaml", "with no `..` in it"],
      ["backslash", "config\\\\app.yaml", "with `/` between its folders"],
      ["git", "repo/.git/config", "a path into no folder named .git"],
      ["folder", "config/", "which ends in the file's name"],
      ["empty", "", "not an empty one"],
      ["read_up", "{{ .inputs.Name }}/../x", "with no `..` in it"],
      ["ranged", "{{ range .inputs.Names }}x{{ end }}", "and no other part of a template"],
      ["colon", "config/a:b.yaml", "its part `a:b.yaml` has a colon"],
      ["device", "nul.tar.gz", "its part `nul.tar.gz` is the name of a device on Windows"],
      ["dot", "config./app.yaml", "its part `config.` ends in a dot"],
      ["blank", "config/app.yaml ", "its part `app.yaml ` ends in a space"],
      ["read_dot", "{{ .inputs.Name }}./app.yaml", "ends in a dot"],
    ] as const
    const runbook = [
      APP,
      ...paths.map(([id, written]) =>
        inline(`id="${id}" inputsId="app" outputPath="${written}"`, "a"),
      ),
      inline('id="fine" inputsId="app" outputPath="config/{{ .inputs.Name }}.yaml"', "a"),
    ].join("\n\n")
    const errors = await withSession(runbook, (s) => Effect.succeed(errorsOf(s.blocks)))
    expect(errors).toEqual(
      paths.map(([id, , says]) => [id, [["badProp", expect.stringContaining(says)]]]),
    )
  })

  it("needs its template in a code fence inside it", async () => {
    const errors = await withSession('<TemplateInline id="bare" />', (s) =>
      Effect.succeed(errorsOf(s.blocks)),
    )
    expect(errors).toEqual([
      [
        "bare",
        [["badChildren", "<TemplateInline> needs its `template`, in a code fence inside it."]],
      ],
    ])
  })
})

describe("a file's path in its folder", () => {
  it("is relative, with `/` between its folders, inside the folder, into no .git, ending in a name", () => {
    expect(filePathProblem("config/app.yaml")).toBeUndefined()
    expect(filePathProblem("app")).toBeUndefined()
    expect(filePathProblem("a/./b.txt")).toBeUndefined()
    expect(filePathProblem(".")).toContain("ends in the file's name")
    expect(filePathProblem("a/.")).toContain("ends in the file's name")
    expect(filePathProblem("a/GIT~1/b")).toContain("no folder named GIT~1")
    expect(filePathProblem("\\\\server\\x")).toContain("not an absolute one")
  })
})

const read = (file: RenderedFile) => ({ _tag: "Read", data: file }) as const

describe("TemplateInline's rendered file", () => {
  const PREVIEW = [
    APP,
    inline(
      'inputsId="app" outputPath="{{ .inputs.Name }}/app.yaml"',
      "name: {{ .inputs.Name }}\nport: {{ .Port }}\npassword: {{ .inputs.Password }}",
    ),
  ].join("\n\n")

  it("renders nothing before trust, then its file once trusted, its name filled, each value as data and a sensitive one <redacted>", async () => {
    const [before, renders, after] = await withSession(
      PREVIEW,
      (s) =>
        Effect.gen(function* () {
          const untrusted = yield* s.viewData(1)
          const rendered = s.renders.length
          yield* s.trust
          return [untrusted, rendered, yield* s.settled(1)] as const
        }),
      { trust: false },
    )
    expect(before).toBeUndefined()
    expect(renders).toBe(0)
    expect(after).toEqual(
      read({
        _tag: "Rendered",
        file: "edge/app.yaml",
        text: "name: edge\nport: 8080\npassword: <redacted>\n",
      }),
    )
  })

  it("is read by the engine, cut, for a file whose data is too large as JSON", async () => {
    const template = `\u200B${'"'.repeat(200_000)}`
    const after = await withSession(inline("", template), (s) => s.settled(0))
    expect(after).toMatchObject({ _tag: "Read", data: { _tag: "Rendered", cut: 1 } })
  })

  it("gives its view the template as written, never filled, before trust and after, and its file's name filled", async () => {
    const runbook = [PREVIEW, inline('inputsId="app"', "name: {{ .inputs.Name }}")].join("\n\n")
    const [before, after] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const props = Effect.map(s.client.GetSession({ session: s.session }), (got) =>
            [1, 2].map((index) => got.shown.find((shown) => shown.index === index)?.props),
          )
          const untrusted = yield* props
          yield* s.trust
          yield* s.settled(1)
          yield* s.settled(2)
          return [untrusted, yield* props] as const
        }),
      { trust: false },
    )
    const sent = {
      template: "name: {{ .inputs.Name }}\nport: {{ .Port }}\npassword: {{ .inputs.Password }}",
      outputPath: "edge/app.yaml",
    }
    expect(before).toEqual([sent, undefined])
    expect(after).toEqual([sent, undefined])
  })

  const drawn = (s: Session, index: number, text: string) =>
    Effect.gen(function* () {
      for (let tries = 0; tries < 2000; tries++) {
        const got = yield* s.viewData(index)
        if (got?._tag === "Read" && JSON.stringify(got.data).includes(text)) return got
        yield* Effect.sleep("1 millis")
      }
      return yield* s.viewData(index)
    })

  it("in instruction mode, renders with each value typed in its form, though the mode refuses the form's Submit", async () => {
    const [shown, generated] = await withSession(
      [PREVIEW, PER_NAME_FILE].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.client.SetValues({
            session: s.session,
            block: blockId("app"),
            values: { Name: "core" },
          })
          const preview = yield* drawn(s, 1, "core/app.yaml")
          return [preview, yield* drawn(s, 2, "config/core.yaml")] as const
        }),
      { settings: { instructionMode: true } },
    )
    expect(shown).toEqual(
      read({
        _tag: "Rendered",
        file: "core/app.yaml",
        text: "name: core\nport: 8080\npassword: <redacted>\n",
      }),
    )
    expect(generated).toEqual(
      read({ _tag: "Rendered", file: "config/core.yaml", text: "name: core\n" }),
    )
  })

  it("renders again as a value it reads changes", async () => {
    const after = await withSession(PREVIEW, (s) =>
      Effect.gen(function* () {
        yield* s.settled(1)
        yield* s.enter("app", { Name: "core" })
        return yield* drawn(s, 1, "core/app.yaml")
      }),
    )
    expect(after).toEqual(
      read({
        _tag: "Rendered",
        file: "core/app.yaml",
        text: "name: core\nport: 8080\npassword: <redacted>\n",
      }),
    )
  })

  it("renders again as a value is entered in a form inside another block, with no Submit", async () => {
    const runbook = [
      '<Run id="deploy">',
      APP,
      "</Run>",
      inline('inputsId="app"', "name: {{ .inputs.Name }}"),
    ].join("\n\n")
    const after = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        yield* s.settled(2)
        yield* s.client.SetValues({
          session: s.session,
          block: blockId("app"),
          values: { Name: "core" },
        })
        return yield* drawn(s, 2, "name: core")
      }),
    )
    expect(after).toEqual(read({ _tag: "Rendered", file: DEFAULT_FILE, text: "name: core\n" }))
  })

  it("renders what a task it waits for gave, once that task has run, and says so with nothing else done", async () => {
    const runbook = [
      '<Publish id="account" />',
      inline("", "account: {{ .outputs.account.account }}\ntoken: {{ .outputs.account.token }}"),
    ].join("\n\n")
    const [before, told] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const waiting = yield* s.settled(1)
        yield* s.run("account")
        yield* drawn(s, 1, "account: 1234")
        const { events } = yield* s.client.ReadEvents({ session: s.session, after: 0, limit: 1000 })
        const heard = events.flatMap(({ event }) =>
          event._tag === "ShownChanged" && event.shown.index === 1 ? [event.shown.viewData] : [],
        )
        return [waiting, heard.at(-1)] as const
      }),
    )
    expect(before).toEqual({
      _tag: "Waiting",
      by: [{ _tag: "WaitingFor", block: blockId("account"), capability: "run" }],
    })
    expect(told).toMatchObject({
      _tag: "Read",
      data: { _tag: "Rendered", text: "account: 1234\ntoken: <redacted>\n" },
    })
  })

  it("waits while a field it reads is empty, and holds up nothing else: a display block's reads hold nothing", async () => {
    const runbook = [
      '<Form id="app">\n```yaml\n- name: Name\n  type: string\n```\n</Form>',
      inline('inputsId="app"', "name: {{ .inputs.Name }}"),
    ].join("\n\n")
    const [preview, renders] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        return [yield* s.settled(1), s.renders.length] as const
      }),
    )
    expect(preview).toEqual({
      _tag: "Waiting",
      by: [{ _tag: "EmptyInput", block: blockId("app"), input: "Name" }],
    })
    expect(renders).toBe(0)
  })

  it("refuses a template that reads a key of a field that isn't a map, which its file would wait for forever", async () => {
    const runbook = [
      '<Form id="app">\n```yaml\n- name: Name\n  type: string\n  default: edge\n```\n</Form>',
      inline('inputsId="app"', "name: {{ .inputs.Name.first }}"),
    ].join("\n\n")
    const errors = await withSession(runbook, (s) => Effect.succeed(errorsOf(s.blocks)))
    expect(errors).toEqual([
      [
        undefined,
        [
          [
            "badProp",
            expect.stringMatching(
              /\{\{ \.inputs\.Name\.first \}\}.*Name is a string field of <Form id="app">.*only a map field has keys.*\{\{ \.inputs\.Name \}\}/,
            ),
          ],
        ],
      ],
    ])
  })

  it("is a task's too, before a run, and the task waits for what its file waits for", async () => {
    const runbook = [
      '<Form id="app">\n```yaml\n- name: Name\n  type: string\n```\n</Form>',
      inline('id="gen" inputsId="app" generateFile', "name: {{ .inputs.Name }}"),
    ].join("\n\n")
    const [waiting, status, rendered] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const before = yield* s.settled(1)
        const blocked = statusOf(yield* s.view("gen"))
        yield* s.enter("app", { Name: "edge" })
        for (let tries = 0; tries < 5000; tries++) {
          const got = yield* s.viewData(1)
          if (got?._tag === "Read") return [before, blocked, got] as const
          yield* Effect.sleep("1 millis")
        }
        return [before, blocked, yield* s.viewData(1)] as const
      }),
    )
    expect(waiting).toMatchObject({ _tag: "Waiting" })
    expect(status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "EmptyInput", block: blockId("app"), input: "Name" }],
    })
    expect(rendered).toEqual(read({ _tag: "Rendered", file: DEFAULT_FILE, text: "name: edge\n" }))
  })

  it("names what its read does, for the trust prompt: it renders its file", async () => {
    const does = await withSession(PREVIEW, (s) =>
      Effect.succeed(
        s.blocks.map((block) =>
          block._tag === "Configured" && block.class !== "credential"
            ? block.viewDataDoes
            : undefined,
        ),
      ),
    )
    expect(does).toEqual([undefined, "fill in a template from the runbook and show the result"])
  })
})

describe("TemplateInline's render of its file", () => {
  const NO_INPUT: ViewInput = {
    values: new Map(),
    outputs: new Map(),
    roots: { runbook: "/rb", working: "/work", generated: "/work/generated" },
    repository: Option.none(),
  }
  const rendered = async (
    template: string,
    render: BoilerplateRendererShape["renderPreview"],
    outputPath = "f.txt",
  ): Promise<readonly [RenderedFile, ReadonlyArray<RenderBounds>]> => {
    const asked: RenderBounds[] = []
    const file = await Effect.runPromise(
      renderFile({ template, outputPath }, NO_INPUT).pipe(
        Effect.provide(
          Layer.succeed(BoilerplateRenderer, {
            renderFileStrict: () => Effect.die("no file"),
            renderTemplate: () => Effect.die("no folder"),
            renderPreview: (t, variables, bounds) =>
              Effect.suspend(() => {
                asked.push(bounds)
                return render(t, variables, bounds)
              }),
          }),
        ),
      ),
    )
    return [file, asked]
  }

  it("shows the text the renderer cut to `MAX_PREVIEW_CHARS`, saying how many characters of its whole length it left out", async () => {
    const cut = "y".repeat(MAX_PREVIEW_CHARS)
    const [file] = await rendered("t", () =>
      Effect.succeed({ text: cut, length: MAX_PREVIEW_CHARS + 10, millis: 1 }),
    )
    expect(file).toEqual({ _tag: "Rendered", file: "f.txt", text: cut, cut: 10 })
  })

  it("cuts a text, and a long file name, so that the engine keeps the data, however the text is written as JSON", async () => {
    for (const [character, cut] of [
      ['"', true],
      ["\n", true],
      ["\u0007", true],
      ["\u200B", false],
    ] as const) {
      const text = character.repeat(MAX_PREVIEW_CHARS)
      const [file] = await rendered(
        "t",
        () => Effect.succeed({ text, length: text.length, millis: 1 }),
        "f".repeat(600_000),
      )
      expect([character, file._tag, "cut" in file]).toEqual([character, "Rendered", cut])
      expect(JSON.stringify(file).length).toBeLessThanOrEqual(LIMITS.maxViewDataChars)
      expect(file.file.length).toBeLessThanOrEqual(4_096)
    }
  })

  it("shows a text whose data is exactly `maxViewDataChars` as JSON whole, and cuts one a character longer, counting what it left out", async () => {
    const quotes = async (count: number) => {
      const text = '"'.repeat(count)
      const [file] = await rendered("t", () =>
        Effect.succeed({ text, length: text.length, millis: 1 }),
      )
      return file
    }
    const around = JSON.stringify({ _tag: "Rendered", file: "f.txt", text: "" }).length
    const most = (LIMITS.maxViewDataChars - around) / 2
    const whole = await quotes(most)
    expect(JSON.stringify(whole).length).toBe(LIMITS.maxViewDataChars)
    expect(whole).toEqual({ _tag: "Rendered", file: "f.txt", text: '"'.repeat(most) })
    const cut = await quotes(most + 1)
    expect(cut).toEqual({ _tag: "Rendered", file: "f.txt", text: '"'.repeat(most - 4), cut: 5 })
  })

  it("cuts a file's name of quotes and invisible characters at 4,096 characters, never inside a mark, and says so with an ellipsis", async () => {
    const [file] = await rendered(
      "t",
      () => Effect.succeed({ text: "a", length: 1, millis: 1 }),
      '"\u202E'.repeat(300_000),
    )
    expect(file.file).toBe(`${'"[U+202E]'.repeat(455)}…`)
    const [fits] = await rendered(
      "t",
      () => Effect.succeed({ text: "a", length: 1, millis: 1 }),
      "f".repeat(4_096),
    )
    expect(fits.file).toBe("f".repeat(4_096))
  })

  it("shows the longest start whose whole data fits as JSON, with the file's own text only when nothing is cut", () => {
    const pieces = ["a", '"', "\\", "\n", "\u0007", "\u200B", "\uD83D", "\u{1F600}", "9"]
    const inputs = Arbitrary.all({
      text: textOf(pieces, 11),
      leftOut: anyOf(oneOf([0]), oneOf([0]), between(0, 19)),
      room: between(45, 124),
    })
    return holds(
      inputs,
      { runs: 400, size: 30, least: { whole: 20, raw: 20, cut: 20 } },
      ({ text, leftOut, room }) => {
        const length = text.length + leftOut
        const pad = "x".repeat(LIMITS.maxViewDataChars - room)
        const shownAt = (end: number) => {
          const kept = text.slice(0, end)
          const shown = markedInvisible(kept)
          if (end < length) return { text: shown, cut: length - end }
          return shown === kept ? { text: shown } : { text: shown, raw: kept }
        }
        const ends = Array.from({ length: text.length + 1 }, (_, end) => end).filter(
          (end) =>
            !/^[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(Math.max(0, end - 1), end + 1)) &&
            JSON.stringify({ pad: "", ...shownAt(end) }).length <= room,
        )
        const expected = shownAt(ends.at(-1)!)
        expect(shownPreview(text, length, (shown) => ({ pad, ...shown }))).toEqual({
          pad,
          ...expected,
        })
        return "cut" in expected ? "cut" : "raw" in expected ? "raw" : "whole"
      },
    )
  })

  it("shows a text of exactly `MAX_PREVIEW_CHARS` whole, with no cut", async () => {
    const full = "y".repeat(MAX_PREVIEW_CHARS)
    const [file] = await rendered("t", () =>
      Effect.succeed({ text: full, length: full.length, millis: 1 }),
    )
    expect(file).toEqual({ _tag: "Rendered", file: "f.txt", text: full })
  })

  it("never cuts inside a character: an emoji, two UTF-16 units, that straddles the bound goes whole", () => {
    const straddles = "y".repeat(MAX_PREVIEW_CHARS - 1) + "\u{1F600}" + "z"
    const left = { text: "y".repeat(MAX_PREVIEW_CHARS - 1), cut: 3 }
    expect(previewOf(straddles)).toEqual(left)
    expect(previewOf(straddles.slice(0, MAX_PREVIEW_CHARS), straddles.length)).toEqual(left)
    expect(previewOf("short")).toEqual({ text: "short" })
  })

  it("asks the renderer to stop at `previewTimeLimitMillis` and cut at `MAX_PREVIEW_CHARS`, and shows one it stopped as one that took too long", async () => {
    const [file, asked] = await rendered("t", () =>
      Effect.fail(new RenderError({ message: "stopped", tookTooLong: true, millis: 1_000 })),
    )
    expect(file).toEqual({ _tag: "TookTooLong", file: "f.txt" })
    expect(asked).toEqual([
      { timeLimitMillis: LIMITS.previewTimeLimitMillis, maxChars: MAX_PREVIEW_CHARS },
    ])
  })

  it("shows any other failure as the renderer's message, cut as a text is, rendering once", async () => {
    const [file, asked] = await rendered("t", () =>
      Effect.fail(new RenderError({ message: "could not load the WASM: reinstall" })),
    )
    expect(file).toEqual({
      _tag: "Failed",
      file: "f.txt",
      message: "could not load the WASM: reinstall",
    })
    expect(asked.length).toBe(1)
    const [long] = await rendered("t", () =>
      Effect.fail(new RenderError({ message: "e".repeat(MAX_PREVIEW_CHARS + 5) })),
    )
    expect(long).toEqual({ _tag: "Failed", file: "f.txt", message: "e".repeat(MAX_PREVIEW_CHARS) })
    const [quoted] = await rendered("t", () =>
      Effect.fail(new RenderError({ message: '"'.repeat(MAX_PREVIEW_CHARS) })),
    )
    const around = JSON.stringify({ _tag: "Failed", file: "f.txt", message: "" }).length
    const most = Math.floor((LIMITS.maxViewDataChars - around) / 2)
    expect(quoted).toEqual({ _tag: "Failed", file: "f.txt", message: '"'.repeat(most) })
  })

  it("marks each invisible character in the text, the file's name and a failure's message, and fits the marks in `MAX_PREVIEW_CHARS`", async () => {
    const [file] = await rendered(
      "t",
      () => Effect.succeed({ text: "a\u202Eb\n\u200B\u200B", length: 6, millis: 1 }),
      "re\u202Eadme\t.md",
    )
    expect(file).toEqual({
      _tag: "Rendered",
      file: "re[U+202E]adme[U+0009].md",
      text: "a[U+202E]b\n[U+200B ×2]",
      raw: "a\u202Eb\n\u200B\u200B",
    })
    const [failed] = await rendered("t", () =>
      Effect.fail(new RenderError({ message: "bad\u0007bell" })),
    )
    expect(failed).toEqual({ _tag: "Failed", file: "f.txt", message: "bad[U+0007]bell" })
    expect(previewOf(`${"x".repeat(MAX_PREVIEW_CHARS - 4)}\u200B`)).toEqual({
      text: "x".repeat(MAX_PREVIEW_CHARS - 4),
      cut: 1,
    })
  })

  it("gives the file's own text beside the text it shows when the file holds an invisible character, and none when it holds none", async () => {
    const [marked] = await rendered("t", () =>
      Effect.succeed({ text: "a\u200Bb\n", length: 4, millis: 1 }),
    )
    expect(marked).toEqual({
      _tag: "Rendered",
      file: "f.txt",
      text: "a[U+200B]b\n",
      raw: "a\u200Bb\n",
    })
    const [plain] = await rendered("t", () =>
      Effect.succeed({ text: "a\tb\n", length: 4, millis: 1 }),
    )
    expect(plain).toEqual({ _tag: "Rendered", file: "f.txt", text: "a\tb\n" })
    const [cut] = await rendered("t", () =>
      Effect.succeed({ text: "a\u200B".repeat(5), length: 12, millis: 1 }),
    )
    expect(cut).toMatchObject({ _tag: "Rendered", cut: 2 })
    expect(cut).not.toHaveProperty("raw")
  })

  it("renders a template of `MAX_PREVIEW_CHARS`, its line break counted, and none longer", async () => {
    const at = await rendered("z".repeat(MAX_PREVIEW_CHARS - 1), (template) =>
      Effect.succeed({ text: template.slice(0, 3), length: 3, millis: 1 }),
    )
    expect(at).toEqual([{ _tag: "Rendered", file: "f.txt", text: "zzz" }, [expect.anything()]])
    const over = await rendered("z".repeat(MAX_PREVIEW_CHARS), () =>
      Effect.die("a template over the bound is not rendered"),
    )
    expect(over).toEqual([{ _tag: "TooLarge", file: "f.txt" }, []])
  })
})

describe("TemplateInline's Generate", () => {
  const GENERATE = [
    APP,
    '<Publish id="account" />',
    inline(
      'id="gen" inputsId="app" outputPath="config/{{ .inputs.Name }}.yaml" generateFile',
      "name: {{ .inputs.Name }}\npassword: {{ .inputs.Password }}\ntoken: {{ .outputs.account.token }}",
    ),
  ].join("\n\n")

  it("writes its file at its path filled, in the generated folder, each value in clear, as a File event", async () => {
    const [status, view, text, render] = await withSession(GENERATE, (s) =>
      Effect.gen(function* () {
        yield* s.run("account")
        const ended = yield* s.run("gen")
        const runs = s.renders.filter(({ template }) => template.includes("token"))
        return [
          ended,
          yield* s.view("gen"),
          yield* s.fs.readFile(`${generatedOf(s)}/config/edge.yaml`),
          runs.at(-1),
        ] as const
      }),
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    expect(asTask(view).files).toEqual([
      { path: expect.stringMatching(/\/generated\/config\/edge\.yaml$/), change: "created" },
    ])
    expect(text).toBe("name: edge\npassword: s3cret\ntoken: t0ken\n")
    expect(render?.variables).toEqual({
      Name: "edge",
      Port: 8080,
      Password: "s3cret",
      inputs: { Name: "edge", Port: 8080, Password: "s3cret" },
      outputs: { account: { token: "t0ken" } },
    })
  })

  it("writes the whole file, longer than its preview shows", async () => {
    const word = "y".repeat(1000)
    const form = `<Form id="long">\n\`\`\`yaml\n- name: Word\n  type: string\n  default: ${word}\n\`\`\`\n</Form>`
    const uses = Math.ceil(MAX_PREVIEW_CHARS / word.length) + 1
    const text = await withSession(
      [
        form,
        inline('id="gen" inputsId="long" generateFile', "{{ .inputs.Word }}".repeat(uses)),
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("gen")
          return yield* s.fs.readFile(`${generatedOf(s)}/template.txt`)
        }),
    )
    expect(text).toBe(`${word.repeat(uses)}\n`)
  })

  it("fails a file of more than `maxRenderedBytes` characters, naming the limit and its size, and writes nothing", async () => {
    const [status, written] = await withSession(
      inline('id="gen" generateFile', "{{ huge }}"),
      (s) =>
        Effect.gen(function* () {
          return [yield* s.run("gen"), yield* s.fs.exists(generatedOf(s))] as const
        }),
    )
    const size = LIMITS.maxRenderedBytes + 1
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message: expect.stringContaining(
          `at least ${size.toLocaleString("en-US")} bytes, more than the ${LIMITS.maxRenderedBytes.toLocaleString("en-US")} bytes`,
        ),
      },
    })
    expect(written).toBe(false)
  })

  it("decides a bare `if` in its path as its template does: an unticked box is false", async () => {
    const OPTS = [
      '<Form id="opts">',
      "```yaml",
      "- name: Debug",
      "  type: bool",
      "```",
      "</Form>",
    ].join("\n")
    const written = await withSession(
      [
        OPTS,
        inline(
          'id="gen" inputsId="opts" outputPath="{{ if .inputs.Debug }}debug{{ else }}release{{ end }}.yaml" generateFile',
          "debug: {{ .inputs.Debug }}",
        ),
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("gen")
          return asTask(yield* s.view("gen")).files
        }),
    )
    expect(written).toEqual([
      { path: expect.stringMatching(/\/generated\/release\.yaml$/), change: "created" },
    ])
  })

  it("says a file it wrote again is modified, and names one with no outputPath template.txt", async () => {
    const changes = await withSession(inline('id="gen" generateFile', "a"), (s) =>
      Effect.gen(function* () {
        yield* s.run("gen")
        yield* s.run("gen")
        return [
          asTask(yield* s.view("gen")).files,
          yield* s.fs.readFile(`${generatedOf(s)}/${DEFAULT_FILE}`),
        ] as const
      }),
    )
    expect(changes).toEqual([
      [{ path: expect.stringMatching(/\/generated\/template\.txt$/), change: "modified" }],
      "a\n",
    ])
  })

  it('writes into the repository `repository` names, with `target="worktree"`', async () => {
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      inline(
        'id="gen" outputPath="deploy/app.yaml" generateFile target="worktree" repository="infra"',
        "a",
      ),
    ].join("\n\n")
    const [files, text] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        yield* s.run("infra")
        yield* s.run("gen")
        return [
          asTask(yield* s.view("gen")).files,
          yield* s.fs.readFile(`/work/${s.session}/infra/deploy/app.yaml`),
        ] as const
      }),
    )
    expect(files).toEqual([
      { path: expect.stringMatching(/\/infra\/deploy\/app\.yaml$/), change: "created" },
    ])
    expect(text).toBe("a\n")
  })

  it("fails with the renderer's reason, each sensitive value it reads redacted and each plain one as it is, and writes nothing", async () => {
    const [status, written] = await withSession(
      [APP, inline('id="gen" inputsId="app" generateFile', "{{ fail }}")].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          return [yield* s.run("gen"), yield* s.fs.exists(generatedOf(s))] as const
        }),
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message: "The template could not be rendered: error calling fail: edge, <redacted>",
      },
    })
    expect(written).toBe(false)
  })

  it("renders within the command preview's time limit, and fails a render stopped at it, writing nothing", async () => {
    const [status, written, renders] = await withSession(
      inline('id="gen" generateFile', "{{ slow }}"),
      (s) =>
        Effect.gen(function* () {
          return [yield* s.run("gen"), yield* s.fs.exists(generatedOf(s)), s.renders] as const
        }),
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message: `The template took over ${LIMITS.previewTimeLimitMillis / 1000} seconds to render, so Runbooks stopped it.`,
      },
    })
    expect(written).toBe(false)
    const limits = renders.map(({ timeLimitMillis }) => timeLimitMillis)
    expect(limits.length).toBeGreaterThan(1)
    expect(limits).toEqual(limits.map(() => LIMITS.previewTimeLimitMillis))
  })

  it("refuses a path a value fills to leave its folder or go into .git, and one a value leaves empty, writing nothing", async () => {
    const runbook = [
      '<Form id="where">\n```yaml\n- name: Dir\n  type: string\n  default: x\n```\n</Form>',
      inline(
        'id="gen" inputsId="where" outputPath="{{ .inputs.Dir }}/hooks/post-commit" generateFile',
        "#!/bin/sh",
      ),
      inline('id="named" inputsId="where" outputPath="{{ .inputs.Dir }}" generateFile', "a"),
    ].join("\n\n")
    const ran = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const runWith = (block: string, Dir: string) =>
          Effect.andThen(s.enter("where", { Dir }), s.run(block))
        return [
          yield* runWith("gen", ".git"),
          yield* runWith("gen", "../.."),
          yield* runWith("gen", "/tmp"),
          yield* runWith("named", "a/"),
          yield* s.fs.exists(generatedOf(s)),
        ] as const
      }),
    )
    expect(ran).toEqual([
      {
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "PathOutsideRoot",
          root: "generated",
          path: ".git/hooks/post-commit",
          message: expect.stringContaining("a path into no folder named .git"),
        }),
      },
      {
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "PathOutsideRoot",
          root: "generated",
          path: "../../hooks/post-commit",
          message: expect.stringContaining("with no `..` in it"),
        }),
      },
      {
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "PathOutsideRoot",
          root: "generated",
          path: "/tmp/hooks/post-commit",
          message: expect.stringContaining("not an absolute one"),
        }),
      },
      {
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "TaskFailed",
          message: expect.stringContaining("which ends in the file's name"),
        }),
      },
      false,
    ])
  })

  it("refuses a file a link in the repository leads into its .git, and writes nothing there", async () => {
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      inline(
        'id="gen" outputPath="x/config" generateFile target="worktree" repository="infra"',
        "[core]",
      ),
    ].join("\n\n")
    const links: Record<string, string> = {}
    const fs = fileSystemOf(runbook, links)
    const [status, written] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("infra")
          const repo = `/work/${s.session}/infra`
          yield* Effect.orDie(s.fs.mkdir(`${repo}/.git`, { recursive: true }))
          links[`${repo}/x`] = `${repo}/.git`
          return [yield* s.run("gen"), yield* s.fs.exists(`${repo}/.git/config`)] as const
        }),
      { fs },
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "PathOutsideRoot",
        root: "repository",
        path: "x/config",
        message: expect.stringContaining(".git"),
      },
    })
    expect(written).toBe(false)
  })

  it("refuses a file whose place goes through links that lead in a cycle, and writes nothing there", async () => {
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      inline(
        'id="gen" outputPath="x/config" generateFile target="worktree" repository="infra"',
        "a",
      ),
    ].join("\n\n")
    const links: Record<string, string> = {}
    const fs = fileSystemOf(runbook, links)
    const [status, written] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("infra")
          const repo = `/work/${s.session}/infra`
          links[`${repo}/x`] = `${repo}/y`
          links[`${repo}/y`] = `${repo}/x`
          return [yield* s.run("gen"), yield* s.fs.exists(`${repo}/x/config`)] as const
        }),
      { fs },
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "PathOutsideRoot",
        root: "repository",
        path: "x/config",
        message: "Runbooks could not follow the symbolic links in the place of the file x/config.",
      },
    })
    expect(written).toBe(false)
  })

  it("shows a refused path with each sensitive value in it redacted and each plain one as it is, whichever check refuses it or the write fails", async () => {
    const SECRET = "FAKESECRET1234"
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      [
        '<Form id="where">',
        "```yaml",
        "- name: Dir",
        "  type: string",
        "  default: x",
        "- name: Token",
        "  type: string",
        "  sensitive: true",
        `  default: ${SECRET}`,
        "```",
        "</Form>",
      ].join("\n"),
      inline(
        'id="gen" inputsId="where" outputPath="{{ .inputs.Dir }}/config" generateFile target="worktree" repository="infra"',
        "a",
      ),
    ].join("\n\n")
    const links: Record<string, string> = {}
    const base = fileSystemOf(runbook, links)
    const fs: FileSystemShape = {
      ...base,
      isContainedInReal: (file, container) =>
        file.includes(`out-${SECRET}`)
          ? Effect.succeed(false)
          : base.isContainedInReal(file, container),
      copyFile: (from, to) =>
        to.includes(`ro-${SECRET}`)
          ? Effect.fail(new FileWriteError({ path: to, cause: "read-only" }))
          : base.copyFile(from, to),
    }
    const ran = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("infra")
          const repo = `/work/${s.session}/infra`
          yield* Effect.orDie(s.fs.mkdir(`${repo}/.git`, { recursive: true }))
          links[`${repo}/git-${SECRET}`] = `${repo}/.git`
          links[`${repo}/loop-${SECRET}`] = `${repo}/y`
          links[`${repo}/y`] = `${repo}/loop-${SECRET}`
          const runWith = (Dir: string) => Effect.andThen(s.enter("where", { Dir }), s.run("gen"))
          return [
            yield* runWith(`../${SECRET}`),
            yield* runWith(`.git:${SECRET}`),
            yield* runWith(`out-${SECRET}`),
            yield* runWith(`git-${SECRET}`),
            yield* runWith(`loop-${SECRET}`),
            yield* runWith(`ro-${SECRET}`),
          ]
        }),
      { fs },
    )
    const outside = (dir: string, rule: string) => ({
      _tag: "Failed" as const,
      error: expect.objectContaining({
        _tag: "PathOutsideRoot",
        root: "repository",
        path: `${dir}<redacted>/config`,
        message: expect.stringContaining(rule),
      }),
    })
    expect(ran).toEqual([
      outside("../", "The file's path `../<redacted>/config` is not one Runbooks writes"),
      outside(".git:", "must be a path into no folder named .git:<redacted>, which git reads"),
      outside(
        "out-",
        "The file out-<redacted>/config would be written outside the repository folder",
      ),
      outside("git-", "The file git-<redacted>/config would be written into .git"),
      outside("loop-", "in the place of the file loop-<redacted>/config."),
      {
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "TaskFailed",
          message: "Runbooks could not write ro-<redacted>/config.",
        }),
      },
    ])
    const said = ran.map(
      (r) => `${JSON.stringify(r)} ${r?._tag === "Failed" ? r.error.message : ""}`,
    )
    expect(said.join("\n")).not.toContain(SECRET)
  })

  it("writes nothing where a value fills in a name Windows reads as something else, and redacts a sensitive one", async () => {
    const SECRET = "FAKE/SECRET:1234"
    const runbook = [
      [
        '<Form id="where">',
        "```yaml",
        "- name: Dir",
        "  type: string",
        "  default: x",
        "- name: Token",
        "  type: string",
        "  sensitive: true",
        `  default: ${SECRET}`,
        "```",
        "</Form>",
      ].join("\n"),
      inline('id="gen" inputsId="where" outputPath="{{ .inputs.Dir }}/config" generateFile', "a"),
    ].join("\n\n")
    const ran = await withSession(runbook, (s) =>
      Effect.forEach(["nul", SECRET], (Dir) =>
        Effect.gen(function* () {
          yield* s.enter("where", { Dir })
          const status = yield* s.run("gen")
          return [status, yield* s.fs.exists(`/work/${s.session}/generated/${Dir}/config`)] as const
        }),
      ),
    )
    const refused = (shownPath: string, why: string) =>
      [
        {
          _tag: "Failed" as const,
          error: expect.objectContaining({
            _tag: "TaskFailed",
            message: `The file's path \`${shownPath}\` is not one Runbooks writes: it must be a path that Windows can write too: its part ${why}.`,
          }),
        },
        false,
      ] as const
    expect(ran).toEqual([
      refused("nul/config", "`nul` is the name of a device on Windows"),
      refused("<redacted>/config", "`<redacted>` has a colon"),
    ])
  })

  it("shows a refused path a plain output fills as it is, with a sensitive output's text in it redacted", async () => {
    const SECRET = "FAKESECRET1234"
    const runbook = [
      `<Mint id="account" marked={false} value="../${SECRET}" />`,
      `<Mint id="vault" marked={true} value="${SECRET}" />`,
      inline(
        'id="gen" outputPath="{{ .outputs.account.key }}/config" generateFile',
        "{{ .outputs.vault.key }}",
      ),
    ].join("\n\n")
    const ran = await withSession(runbook, (s) =>
      Effect.andThen(Effect.all([s.run("account"), s.run("vault")]), s.run("gen")),
    )
    expect(ran).toEqual({
      _tag: "Failed",
      error: expect.objectContaining({
        _tag: "PathOutsideRoot",
        root: "generated",
        path: "../<redacted>/config",
        message: expect.stringContaining(
          "The file's path `../<redacted>/config` is not one Runbooks writes",
        ),
      }),
    })
    const said = `${JSON.stringify(ran)} ${ran?._tag === "Failed" ? ran.error.message : ""}`
    expect(said).not.toContain(SECRET)
  })

  it("refuses a file that would leave its folder through a symbolic link, and writes nothing there", async () => {
    const runbook = inline('id="gen" outputPath="link.txt" generateFile', "a")
    const base = fileSystemOf(runbook)
    const fs: FileSystemShape = {
      ...base,
      isContainedInReal: (file, container) =>
        file.endsWith("/link.txt")
          ? Effect.succeed(false)
          : base.isContainedInReal(file, container),
    }
    const [status, written] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          return [yield* s.run("gen"), yield* s.fs.exists(`${generatedOf(s)}/link.txt`)] as const
        }),
      { fs },
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: { _tag: "PathOutsideRoot", root: "generated", path: "link.txt" },
    })
    expect(written).toBe(false)
  })

  it('writes only when run: not when the runbook opens, nor once trusted, nor as a value changes, nor with generateFile="false"', async () => {
    const runbook = [
      APP,
      inline('id="gen" inputsId="app" generateFile', "{{ .inputs.Name }}"),
      inline('id="shown" inputsId="app" generateFile="false"', "{{ .inputs.Name }}"),
    ].join("\n\n")
    const [written, status] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.trust
          yield* s.settled(1)
          yield* s.settled(2)
          yield* s.enter("app", { Name: "core" })
          yield* s.settled(1)
          return [yield* s.fs.exists(generatedOf(s)), statusOf(yield* s.view("gen"))] as const
        }),
      { trust: false },
    )
    expect(written).toBe(false)
    expect(status).toEqual({ _tag: "Idle" })
  })
})

describe("TemplateInline's Update", () => {
  const nextFilesOf = (s: Session, block: string, done: (got: NextFiles) => boolean) =>
    Effect.gen(function* () {
      const at = s.blocks.findIndex(({ id }) => id === block)
      for (let tries = 0; tries < 5000; tries++) {
        const view = yield* s.client.GetSession({ session: s.session })
        if (view.shown.find((shown) => shown.index === at)?.nextFiles?._tag === "Rendered") {
          const got = yield* s.client.GetNextFiles({ session: s.session, block: blockId(block) })
          if (done(got)) return got
        }
        yield* Effect.sleep("1 millis")
      }
      return yield* Effect.die(new Error(`${block} never showed the next files asked for.`))
    })

  it("reads Generate, then Update; shows the file a value changes and the one it moves away from, and Update writes them", async () => {
    const runbook = [
      APP,
      inline(
        'id="gen" inputsId="app" outputPath="config/{{ .inputs.Name }}.yaml" generateFile',
        "name: {{ .inputs.Name }}\nport: {{ .inputs.Port }}",
      ),
    ].join("\n\n")
    await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const target = { session: s.session, block: blockId("gen") }
          expect(asTask(yield* s.view("gen")).labels?.again).toBe("Update")
          yield* s.run("gen")
          expect((yield* nextFilesOf(s, "gen", () => true)).files).toEqual([])
          yield* s.enter("app", { Name: "core", Port: 9090 })
          const next = yield* nextFilesOf(s, "gen", (got) => got.files.length > 0)
          expect(next.files.map(({ path: file, change }) => [file, change])).toEqual([
            ["config/core.yaml", "created"],
            ["config/edge.yaml", "deleted"],
          ])
          expect(yield* s.fs.exists(`${generatedOf(s)}/config/core.yaml`)).toBe(false)
          const answer = yield* s.client.RunBlock({ ...target, nextFilesVersion: next.version })
          expect(answer._tag).toBe("Started")
          yield* s.client.WaitForBlock({ ...target, timeoutMillis: 10_000 })
          expect([
            yield* s.fs.readFile(`${generatedOf(s)}/config/core.yaml`),
            yield* s.fs.exists(`${generatedOf(s)}/config/edge.yaml`),
          ]).toEqual(["name: core\nport: 9090\n", false])
        }),
      { settings: { autoAccept: false } },
    )
  })
})

describe("TemplateInline's instruction", () => {
  it("says where to save the file the frame draws above it, once the session renders it, and holds no value", async () => {
    const instruction = await withSession(
      [APP, inline('id="gen" inputsId="app" generateFile', "{{ .inputs.Password }}")].join("\n\n"),
      (s) => Effect.map(s.view("gen"), (view) => asTask(view).instruction),
    )
    expect(instruction).toEqual([
      expect.objectContaining({
        kind: "text",
        markdown: "Save the file above in your generated files folder, at the path its bar shows.",
      }),
    ])
  })

  it("gives the template to fill in, and its path as written, when the session reads no view data", async () => {
    const instruction = await withSession(
      [
        APP,
        inline(
          'id="gen" inputsId="app" outputPath="{{ .inputs.Name }}/app.yaml" generateFile target="worktree" repository="infra"',
          "name: {{ .inputs.Name }}\npassword: {{ .inputs.Password }}",
        ),
        '<Clone id="infra" url="https://example.com/infra.git" />',
      ].join("\n\n"),
      (s) => Effect.map(s.view("gen"), (view) => asTask(view).instruction),
      { trust: false, settings: { instructionMode: true } },
    )
    expect(instruction).toEqual([
      expect.objectContaining({
        kind: "text",
        markdown:
          "Save the template's file, filled in, in the repository at `{{ .inputs.Name }}/app.yaml`:",
      }),
      {
        kind: "code",
        language: "text",
        code: "name: {{ .inputs.Name }}\npassword: {{ .inputs.Password }}",
      },
    ])
  })

  it("reads no file and waits for trust in a session nobody trusted, in instruction mode too", async () => {
    const [data, view] = await withSession(
      [APP, inline('inputsId="app"', "name: {{ .inputs.Name }}"), PER_NAME_FILE].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const drawnFiles = [yield* s.viewData(1), yield* s.viewData(2)]
          return [drawnFiles, yield* s.view("gen")] as const
        }),
      { trust: false, settings: { instructionMode: true } },
    )
    expect(data).toEqual([undefined, undefined])
    expect(statusOf(view)).toMatchObject({
      _tag: "Blocked",
      by: expect.arrayContaining([{ _tag: "Untrusted" }]),
    })
  })
})

describe("TemplateInline's outputPath that reads a sensitive value", () => {
  const KEYS = [
    '<Form id="keys">',
    "```yaml",
    "- name: Token",
    "  type: string",
    "  sensitive: true",
    "  default: Tok-s3cr3t",
    "- name: Shout",
    "  type: string",
    "  default: '{{ .Token | upper }}'",
    "- name: Plain",
    "  type: string",
    "  default: plain",
    "```",
    "</Form>",
  ].join("\n")

  const AT_LOAD: Readonly<
    Record<string, { readonly path: string; readonly reads?: string; readonly generate?: false }>
  > = {
    gen_field: { path: "{{ .inputs.Token }}.yaml", reads: ".inputs.Token" },
    gen_part: { path: "app-{{ .inputs.Token }}.yaml", reads: ".inputs.Token" },
    gen_derived_folder: { path: "{{ .inputs.Shout }}/app.yaml", reads: ".inputs.Shout" },
    gen_output: { path: "{{ .outputs.account.token }}.yaml", reads: ".outputs.account.token" },
    gen_plain: { path: "{{ .inputs.Plain }}.yaml" },
    gen_content: { path: "app.yaml" },
    shown_only: { path: "{{ .inputs.Token }}.yaml", generate: false },
  }

  const LOAD_RUNBOOK = [
    KEYS,
    '<Publish id="account" />',
    ...Object.entries(AT_LOAD).map(([id, { path: written, generate }]) =>
      inline(
        `id="${id}" inputsId="keys" outputPath="${written}"${generate === false ? "" : " generateFile"}`,
        "token: {{ .inputs.Token }}",
      ),
    ),
  ].join("\n\n")

  it("is a configuration error at load for a generated file's path that reads a sensitive field, a field one derives, or a declared sensitive output, naming the path as written and the value it reads", async () => {
    const errors = await withSession(LOAD_RUNBOOK, (s) => Effect.succeed(errorsOf(s.blocks)))
    const found = new Map(errors as ReadonlyArray<[string, ReadonlyArray<[string, string]>]>)
    expect(
      Object.entries(AT_LOAD).map(([id, { path: written, reads }]) => {
        const listed = found.get(id) ?? []
        return {
          id,
          codes: listed.map(([code]) => code),
          missing:
            reads === undefined
              ? []
              : [written, reads, "sensitive"].filter(
                  (part) => !listed.some(([, message]) => message.includes(part)),
                ),
        }
      }),
    ).toEqual(
      Object.entries(AT_LOAD).map(([id, { reads }]) => ({
        id,
        codes: reads === undefined ? [] : ["badProp"],
        missing: [],
      })),
    )
  })

  const IN_CONDITIONS: Readonly<
    Record<string, { readonly path: string; readonly reads?: string }>
  > = {
    cond_condition: {
      path: "{{ if .inputs.Token }}a{{ else }}b{{ end }}.yaml",
      reads: ".inputs.Token",
    },
    cond_compare: {
      path: "{{ if eq .inputs.Token .inputs.Plain }}a{{ else }}b{{ end }}.yaml",
      reads: ".inputs.Token",
    },
    cond_taken_arm: {
      path: "{{ if .inputs.Plain }}{{ .inputs.Token }}{{ else }}b{{ end }}.yaml",
      reads: ".inputs.Token",
    },
    cond_other_arm: {
      path: "{{ if .inputs.Plain }}a{{ else }}{{ .inputs.Token }}{{ end }}.yaml",
      reads: ".inputs.Token",
    },
    cond_else_if_arm: {
      path: "{{ if .inputs.Plain }}a{{ else if .inputs.Plain }}{{ .outputs.account.token }}{{ else }}b{{ end }}.yaml",
      reads: ".outputs.account.token",
    },
    cond_plain: {
      path: "{{ if .inputs.Plain }}{{ .inputs.Plain }}{{ else }}b{{ end }}.yaml",
    },
    cond_plain_compare: {
      path: "{{ if eq .inputs.Plain .inputs.Plain }}a{{ else }}b{{ end }}.yaml",
    },
  }

  it("is a configuration error at load when a condition or any arm of an if in a generated file's path reads a sensitive value, though the arm isn't the one taken, and none for an if that reads plain values only", async () => {
    const runbook = [
      KEYS,
      '<Publish id="account" />',
      ...Object.entries(IN_CONDITIONS).map(([id, { path: written }]) =>
        inline(`id="${id}" inputsId="keys" outputPath="${written}" generateFile`, "a"),
      ),
    ].join("\n\n")
    const errors = await withSession(runbook, (s) => Effect.succeed(errorsOf(s.blocks)))
    const found = new Map(errors as ReadonlyArray<[string, ReadonlyArray<[string, string]>]>)
    expect(
      Object.entries(IN_CONDITIONS).map(([id, { reads }]) => {
        const listed = found.get(id) ?? []
        return {
          id,
          codes: listed.map(([code]) => code),
          readsIt:
            reads === undefined ? true : listed.some(([, message]) => message.includes(reads)),
          sensitive: listed.every(([, message]) => message.includes("sensitive")),
        }
      }),
    ).toEqual(
      Object.entries(IN_CONDITIONS).map(([id, { reads }]) => ({
        id,
        codes: reads === undefined ? [] : ["badProp"],
        readsIt: true,
        sensitive: true,
      })),
    )
  })

  it("quotes a path that reads a sensitive value marked and cut, however it is written", async () => {
    const hidden = `${String.fromCodePoint(0x202e)}a${String.fromCodePoint(0x200b)}b`
    const messages = await withSession(
      [
        KEYS,
        inline(
          `id="gen" inputsId="keys" outputPath="${hidden}${"x".repeat(3_000)}/{{ .inputs.Token }}.yaml" generateFile`,
          "plain",
        ),
      ].join("\n\n"),
      (s) =>
        Effect.succeed(
          s.blocks.flatMap((block) =>
            block._tag === "Misconfigured" ? block.errors.map((error) => error.message) : [],
          ),
        ),
    )
    expect(messages.some((message) => message.includes(".inputs.Token"))).toBe(true)
    expect(
      messages.map((message) => ({
        long: message.length > 2_000,
        invisible: INVISIBLE_CHARACTER.test(message),
        breaks: /[\n\r\t]/.test(message),
      })),
    ).toEqual(messages.map(() => ({ long: false, invisible: false, breaks: false })))
  })

  it("shows a file's path that reads a sensitive value, in a block that writes none, without the value", async () => {
    const at = LOAD_RUNBOOK.split("\n\n").findIndex((part) => part.includes('id="shown_only"'))
    const shown = await withSession(LOAD_RUNBOOK, (s) => s.settled(at))
    expect(shown).toMatchObject({
      _tag: "Read",
      data: { _tag: "Rendered", file: "<redacted>.yaml" },
    })
    expect(JSON.stringify(shown)).not.toContain("Tok-s3cr3t")
  })

  it("fails Generate before writing when a script marks the output its path reads sensitive, naming the path and the value it reads, never the value", async () => {
    const seen = await withSession(
      [
        '<Mint id="mint" marked={true} />',
        inline(
          'id="gen" outputPath="out/{{ .outputs.mint.key }}.yaml" generateFile',
          "plain: text",
        ),
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("mint")
          const ended = yield* s.run("gen")
          return {
            ended,
            wrote: yield* s.fs.exists(`${generatedOf(s)}/out`),
            view: JSON.stringify(yield* s.view("gen")),
          }
        }),
    )
    const message = seen.ended?._tag === "Failed" ? seen.ended.error.message : ""
    expect({
      status: seen.ended?._tag,
      wrote: seen.wrote,
      missing: ["out/{{ .outputs.mint.key }}.yaml", ".outputs.mint.key", "sensitive"].filter(
        (part) => !message.includes(part),
      ),
      leaks: [message, seen.view].some((text) => text.includes("Mint-s3cr3t")),
    }).toEqual({ status: "Failed", wrote: false, missing: [], leaks: false })
  })
})

describe("TemplateInline's file path, filled at a run", () => {
  const MAPPED = [
    '<Form id="m">',
    "```yaml",
    "- name: M",
    "  type: map",
    "  default:",
    "    name: ana",
    "- name: N",
    "  type: int",
    "  default: 3",
    "- name: On",
    "  type: bool",
    "  default: true",
    "```",
    "</Form>",
  ].join("\n")

  const generated = (written: string) =>
    withSession(
      [MAPPED, inline(`id="gen" inputsId="m" outputPath="${written}" generateFile`, "t")].join(
        "\n\n",
      ),
      (s) =>
        Effect.gen(function* () {
          const ended = yield* s.run("gen")
          return {
            ended,
            wrote: yield* s.fs.exists(generatedOf(s)),
            files: asTask(yield* s.view("gen")).files,
          }
        }),
    )

  it.each([
    ["node-{{ .inputs.N }}.txt", /\/generated\/node-3\.txt$/],
    ["{{ .inputs.On }}.txt", /\/generated\/true\.txt$/],
  ])("writes the path %s that an int or a bool fills", async (written, file) => {
    const { ended, files } = await generated(written)
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(files).toEqual([{ path: expect.stringMatching(file), change: "created" }])
  })

  it("refuses a run whose path reads a key a map field lacks, naming the field, and writes nothing", async () => {
    const { ended, wrote } = await generated("{{ .inputs.M.k }}/f.txt")
    expect({ ended, wrote }).toEqual({
      ended: { _tag: "Blocked", by: [{ _tag: "EmptyInput", block: blockId("m"), input: "M.k" }] },
      wrote: false,
    })
  })

  it("writes the path an if takes for a key a map field lacks", async () => {
    const { ended, files } = await generated("{{ if .inputs.M.k }}yes{{ else }}no{{ end }}/f.txt")
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(files).toEqual([
      { path: expect.stringMatching(/\/generated\/no\/f\.txt$/), change: "created" },
    ])
  })

  describe("rendered from the reads it is given", () => {
    const attempt = (outputPath: string, reads: Partial<TaskReads>) => {
      const fs = fileSystemOf("")
      return Effect.runPromise(
        Effect.gen(function* () {
          const props = { template: "t", outputPath, generateFile: true as const }
          const given: TaskReads = {
            values: new Map(),
            outputs: new Map(),
            sensitive: { values: new Set(), outputs: new Map() },
            files: new Map(),
            fileBytes: new Map(),
            ...reads,
          }
          const failure = yield* Effect.flip(
            templateInlineFile.renderOutput!(props, given, "/work/generated"),
          )
          return {
            message: "message" in failure ? failure.message : "",
            wrote: yield* fs.exists("/work/generated"),
          }
        }).pipe(
          Effect.provide(Layer.succeed(FileSystem, fs)),
          Effect.provide(Layer.succeed(BoilerplateRenderer, renderer().shape)),
        ),
      )
    }
    const pendingName = {
      values: new Map([["Name", Redacted.make("edge")]]),
      notDone: new Set(["Name"]),
    }
    const pendingNoValue = { notDone: new Set(["Name"]) }
    const produced = (outputPath: string, reads: Partial<TaskReads>, at: string) => {
      const fs = fileSystemOf("")
      return Effect.runPromise(
        Effect.gen(function* () {
          const props = { template: "t", outputPath, generateFile: true as const }
          yield* templateInlineFile.renderOutput!(
            props,
            {
              values: new Map(),
              outputs: new Map(),
              sensitive: { values: new Set(), outputs: new Map() },
              files: new Map(),
              fileBytes: new Map(),
              ...reads,
            },
            "/work/generated",
          )
          return yield* fs.readFile(`/work/generated/${at}`)
        }).pipe(
          Effect.provide(Layer.succeed(FileSystem, fs)),
          Effect.provide(Layer.succeed(BoilerplateRenderer, renderer().shape)),
        ),
      )
    }
    const owner = {
      values: new Map([["M", Redacted.make({ name: "ana" })]]),
    }

    it("fails a path that reads a key a map field lacks, naming the read, with no braces, and writes nothing", async () => {
      const seen = await attempt("{{ .inputs.M.k }}/f.txt", owner)
      expect(seen).toEqual({
        message: "The file's path reads `.inputs.M.k`, which has no value.",
        wrote: false,
      })
    })

    it("fails a path whose if reads a field not done, saying so, not that it has no value, and writes nothing", async () => {
      const seen = await attempt("{{ if .inputs.Name }}a{{ else }}b{{ end }}/f.txt", pendingName)
      expect(seen).toEqual({
        message: "The file's path reads `.inputs.Name`, which is not done.",
        wrote: false,
      })
    })

    it("fails a path that reads a pending field plainly with no value yet, as not done, and writes nothing", async () => {
      const seen = await attempt("{{ .inputs.Name }}/f.txt", pendingNoValue)
      expect(seen).toEqual({
        message: "The file's path reads `.inputs.Name`, which is not done.",
        wrote: false,
      })
    })

    it("fails a path whose if reads a pending field with no value yet, as not done, and writes nothing", async () => {
      const seen = await attempt("{{ if .inputs.Name }}a{{ else }}b{{ end }}/f.txt", pendingNoValue)
      expect(seen).toEqual({
        message: "The file's path reads `.inputs.Name`, which is not done.",
        wrote: false,
      })
    })

    it("writes to the path a plain read of a pending field fills when it holds a value", async () => {
      const text = await produced("{{ .inputs.Name }}/f.txt", pendingName, "edge/f.txt")
      expect(text).toBe("t\n")
    })

    it("fails a path that reads a field neither pending nor held, plainly or in an if, as having no value, and writes nothing", async () => {
      const plain = await attempt("{{ .inputs.Name }}/f.txt", {})
      const decided = await attempt("{{ if .inputs.Name }}a{{ else }}b{{ end }}/f.txt", {})
      const message = "The file's path reads `.inputs.Name`, which has no value."
      expect([plain, decided]).toEqual([
        { message, wrote: false },
        { message, wrote: false },
      ])
    })

    it("fails a path whose if reads an output its block hasn't given, as not done", async () => {
      const seen = await attempt("{{ if .outputs.account.token }}a{{ else }}b{{ end }}/f.txt", {})
      expect(seen).toEqual({
        message: "The file's path reads `.outputs.account.token`, which is not done.",
        wrote: false,
      })
    })

    it("says both in one message for a path that reads an absent value and a field not done", async () => {
      const seen = await attempt(
        "{{ .inputs.Gone }}/{{ if .inputs.Name }}a{{ else }}b{{ end }}.txt",
        pendingName,
      )
      expect(seen.message).toBe(
        "The file's path reads `.inputs.Gone`, which has no value and `.inputs.Name`, which is not done.",
      )
    })
  })
})
