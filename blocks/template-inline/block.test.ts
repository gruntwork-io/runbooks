import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { ConfigError } from "@runbooks/core/document/configError"
import { FileWriteError, RenderError } from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type BlockView,
  type DocumentBlock,
  type EngineClient,
  LIMITS,
  type NextFiles,
  type PreviewView,
  type SessionId,
} from "@runbooks/core/protocol"
import {
  BoilerplateRenderer,
  type BoilerplateRendererShape,
} from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { DEFAULT_FILE, filePathProblem, templateInline } from "./block.ts"

// TemplateInline through the engine, as a client drives it: the real
// parser, the real session and its previews, over an in-memory file
// system. The renderer is the one part stood in for (`renderer`): it fills
// each `{{ .a.b }}` as boilerplate does, and records what it was given.
// What boilerplate renders of the rest of a template is its own tests'.

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/** A task that publishes `account`, and `token`, which is sensitive: `secret`, or t0ken. */
const publisher = defineTask({
  name: "Publish",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ secret: Schema.optionalKey(Schema.String) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: [],
  outputs: () => ({ account: { sensitive: false }, token: { sensitive: true } }),
  run: (p) =>
    Stream.make(
      { _tag: "Output", key: "account", value: "1234" },
      { _tag: "Output", key: "token", value: p.secret ?? "t0ken" },
    ),
  instruction: () => [],
  plugins: [],
})

/** One render the renderer was asked for. */
interface Rendered {
  readonly template: string
  readonly variables: Record<string, unknown>
  /** A bounded render's time limit, which the renderer enforces. */
  readonly timeLimitMillis?: number
}

/** What the value at `.a.b` of `variables` is, as a template inserts it, or undefined. */
const lookup = (variables: Record<string, unknown>, at: string): string | undefined => {
  let value: unknown = variables
  for (const key of at.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return typeof value === "string" ? value : JSON.stringify(value)
}

/**
 * The renderer, stood in for: each `{{ .a.b }}` filled from the variables,
 * as boilerplate does. `{{ slow }}` is a render the renderer stopped at
 * its time limit. `{{ fail }}` fails, quoting each value at the top
 * level, as boilerplate's error may.
 */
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
    renderFile: () => Effect.die("TemplateInline renders strictly"),
    renderFileStrict: strict,
    // The bounded render, as strict as `strict`, its text cut at `bounds.maxChars`, as the runtime cuts it.
    renderPreview: (template, variables, bounds) =>
      template.includes("{{ slow }}")
        ? Effect.suspend(() => {
            calls.push({
              template,
              variables: { ...variables },
              timeLimitMillis: bounds.timeLimitMillis,
            })
            return Effect.fail(new RenderError({ message: "took too long", tookTooLong: true }))
          })
        : Effect.map(strict(template, { ...variables }), (text) => ({
            text: text.slice(0, bounds.maxChars),
            length: text.length,
          })),
    renderTemplate: () => Effect.die("TemplateInline renders no folder"),
  }
  return { shape, calls }
}

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly blocks: ReadonlyArray<DocumentBlock>
  readonly fs: FileSystemShape
  /** The renders of a preview or a run, the renderer's start left out. */
  readonly renders: ReadonlyArray<Rendered>
  readonly trust: Effect.Effect<void, unknown>
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  /** Sets `values` in the form `block` and submits it: a reader reads a form's values as of its latest submit. */
  readonly enter: (
    block: string,
    values: Record<string, FieldValue>,
  ) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  /** The preview of the block at `index` in the document, as the session sends it now. */
  readonly preview: (index: number) => Effect.Effect<PreviewView | undefined, unknown>
  /** The preview of the block at `index` once it is no longer on its way. */
  readonly settled: (index: number) => Effect.Effect<PreviewView | undefined, unknown>
}

interface Options {
  /** Whether the person trusts the session once it opens. */
  readonly trust?: boolean
  /** The file system: a test that makes links gives its own. */
  readonly fs?: FileSystemShape
}

/** The folders that hold `files`, each path's parents, down from `/rb`. */
const foldersOf = (files: ReadonlyArray<string>) =>
  files.flatMap((file) => {
    const parts = path.posix.dirname(file).split("/")
    return parts.map((_, i) => parts.slice(0, i + 1).join("/")).filter((f) => f.startsWith("/rb"))
  })

/** A file system holding the runbook, in `/rb`, and the symbolic links `links` names. */
const fileSystemOf = (runbook: string, links: Record<string, string> = {}) =>
  testFileSystem({ [RUNBOOK]: runbook }, ["/work", ...foldersOf([RUNBOOK])], links)

/** A session of `runbook`, trusted unless `options.trust` is false. */
const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  options: Options = {},
): Promise<A> => {
  const fs = options.fs ?? fileSystemOf(runbook)
  const { shape, calls } = renderer()
  return Effect.runPromise(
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
        const preview = (index: number) =>
          Effect.map(
            client.GetSession({ session }),
            (got) => got.shown.find((shown) => shown.index === index)?.preview,
          )
        const run = (block: string) =>
          Effect.andThen(
            client.RunBlock(target(block)),
            Effect.map(
              client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }),
              (ended) => ended.block.status,
            ),
          )
        const settled = (index: number) =>
          Effect.gen(function* () {
            for (let tries = 0; tries < 5000; tries++) {
              const got = yield* preview(index)
              if (got !== undefined && got._tag !== "Rendering") return got
              yield* Effect.sleep("1 millis")
            }
            return yield* preview(index)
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
          preview,
          settled,
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, TemplateInline: templateInline, Publish: publisher },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(testSessionStore({ database: memorySessionDatabase() })),
        Effect.provide(makeTestSpawner()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(Layer.succeed(BoilerplateRenderer, shape)),
        Effect.provide(Layer.succeed(FileSystem, fs)),
      ),
    ),
  )
}

/** The errors of each block that has some: its id, and each error's code and message. */
const errorsOf = (blocks: ReadonlyArray<DocumentBlock>): ReadonlyArray<unknown> =>
  blocks.flatMap((block) =>
    block._tag === "Misconfigured"
      ? [[block.id, block.errors.map((e: ConfigError) => [e.code, e.message])]]
      : [],
  )

/** A TemplateInline with `props`, and `template` in its code fence. */
const inline = (props: string, template: string) =>
  `<TemplateInline ${props}>\n\`\`\`yaml\n${template}\n\`\`\`\n</TemplateInline>`

/** The form `app`: a Name, a Port, and a sensitive Password, each with a default. */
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
    expect(bare.labels).toEqual({ run: "Generate", running: "Generating", again: "Update" })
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

describe("TemplateInline's preview", () => {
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
          const untrusted = yield* s.preview(1)
          const rendered = s.renders.length
          yield* s.trust
          return [untrusted, rendered, yield* s.settled(1)] as const
        }),
      { trust: false },
    )
    expect(before).toBeUndefined()
    expect(renders).toBe(0)
    expect(after).toEqual({
      _tag: "Rendered",
      file: "edge/app.yaml",
      text: "name: edge\nport: 8080\npassword: <redacted>\n",
    })
  })

  // Instruction mode asks for no trust: in a session never trusted, the
  // display's view draws the template it gets, which must be as written.
  it("gives its view the template as written, never filled, before trust and after, and its file's name filled", async () => {
    const runbook = [PREVIEW, inline('inputsId="app"', "name: {{ .inputs.Name }}")].join("\n\n")
    const [before, after] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          // The props the session sends each block's view filled, in place
          // of its document's (`ShownView.props`).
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
    // The second reads a value only in its template, so the session sends
    // none: its view gets its document's props.
    expect(before).toEqual([sent, undefined])
    expect(after).toEqual([sent, undefined])
  })

  it("renders again as a value it reads changes", async () => {
    const after = await withSession(PREVIEW, (s) =>
      Effect.gen(function* () {
        yield* s.settled(1)
        yield* s.enter("app", { Name: "core" })
        for (let tries = 0; tries < 5000; tries++) {
          const got = yield* s.preview(1)
          if (got?._tag === "Rendered" && got.file === "core/app.yaml") return got
          yield* Effect.sleep("1 millis")
        }
        return yield* s.preview(1)
      }),
    )
    expect(after).toEqual({
      _tag: "Rendered",
      file: "core/app.yaml",
      text: "name: core\nport: 8080\npassword: <redacted>\n",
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
      file: DEFAULT_FILE,
      by: [{ _tag: "EmptyInput", block: blockId("app"), input: "Name" }],
    })
    expect(renders).toBe(0)
  })

  it("is a task's too, before a run, and the task waits for what its preview waits for", async () => {
    const runbook = [
      '<Form id="app">\n```yaml\n- name: Name\n  type: string\n```\n</Form>',
      inline('id="gen" inputsId="app" generateFile', "name: {{ .inputs.Name }}"),
    ].join("\n\n")
    const [waiting, status, rendered] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const before = yield* s.settled(1)
        const blocked = (yield* s.view("gen")).status
        yield* s.enter("app", { Name: "edge" })
        for (let tries = 0; tries < 5000; tries++) {
          const got = yield* s.preview(1)
          if (got?._tag === "Rendered") return [before, blocked, got] as const
          yield* Effect.sleep("1 millis")
        }
        return [before, blocked, yield* s.preview(1)] as const
      }),
    )
    expect(waiting).toMatchObject({ _tag: "Waiting", file: DEFAULT_FILE })
    expect(status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "EmptyInput", block: blockId("app"), input: "Name" }],
    })
    expect(rendered).toEqual({ _tag: "Rendered", file: DEFAULT_FILE, text: "name: edge\n" })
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
    expect(view.files).toEqual([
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
    // A runbook can't hold a template that long, so a value fills it out.
    const word = "y".repeat(1000)
    const form = `<Form id="long">\n\`\`\`yaml\n- name: Word\n  type: string\n  default: ${word}\n\`\`\`\n</Form>`
    const uses = Math.ceil(LIMITS.maxPreviewChars / word.length) + 1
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

  it("says a file it wrote again is modified, and names one with no outputPath template.txt", async () => {
    const changes = await withSession(inline('id="gen" generateFile', "a"), (s) =>
      Effect.gen(function* () {
        yield* s.run("gen")
        yield* s.run("gen")
        return [
          (yield* s.view("gen")).files,
          yield* s.fs.readFile(`${generatedOf(s)}/${DEFAULT_FILE}`),
        ] as const
      }),
    )
    expect(changes).toEqual([
      [{ path: expect.stringMatching(/\/generated\/template\.txt$/), change: "modified" }],
      // Its code fence's text and a line break, as a text file ends.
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
          (yield* s.view("gen")).files,
          yield* s.fs.readFile(`/work/${s.session}/infra/deploy/app.yaml`),
        ] as const
      }),
    )
    expect(files).toEqual([
      { path: expect.stringMatching(/\/infra\/deploy\/app\.yaml$/), change: "created" },
    ])
    expect(text).toBe("a\n")
  })

  it("fails with the renderer's reason, each value it reads redacted, a sensitive one or not, and writes nothing", async () => {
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
        message: "The template could not be rendered: error calling fail: <redacted>, <redacted>",
      },
    })
    expect(written).toBe(false)
  })

  // The human's ruling of 2026-12-02 (3): "Add a time limit, matching the
  // command preview's."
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
    // Each render of it, the preview's and the run's, within the same limit.
    const limits = renders.map(({ timeLimitMillis }) => timeLimitMillis)
    expect(limits.length).toBeGreaterThan(1)
    expect(limits).toEqual(limits.map(() => LIMITS.previewTimeLimitMillis))
  })

  // Each path a value fills shows it redacted (the next test's).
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
          path: "<redacted>/hooks/post-commit",
          // The `.git` is the value Dir, so it shows redacted.
          message: expect.stringContaining("a path into no folder named <redacted>"),
        }),
      },
      {
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "PathOutsideRoot",
          root: "generated",
          path: "<redacted>/hooks/post-commit",
          message: expect.stringContaining("with no `..` in it"),
        }),
      },
      {
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "PathOutsideRoot",
          root: "generated",
          path: "<redacted>/hooks/post-commit",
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

  // Row 4u: a cloned repository is no one's review, and a link it holds can
  // lead the file into its `.git`, where git reads it as config or runs it
  // as a hook at the next commit.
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

  // The path a value fills holds the value: a refusal shows it `<redacted>`,
  // as the run's values don't say which one is sensitive.
  it("shows a refused path with each value in it redacted, a sensitive one among them, whichever check refuses it or the write fails", async () => {
    const SECRET = "FAKESECRET1234"
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      '<Form id="where">\n```yaml\n- name: Dir\n  type: string\n  sensitive: true\n  default: x\n```\n</Form>',
      inline(
        'id="gen" inputsId="where" outputPath="{{ .inputs.Dir }}/config" generateFile target="worktree" repository="infra"',
        "a",
      ),
    ].join("\n\n")
    const links: Record<string, string> = {}
    const base = fileSystemOf(runbook, links)
    const fs: FileSystemShape = {
      ...base,
      // As if out-<secret> were a link out of the repository.
      isContainedInReal: (file, container) =>
        file.includes(`out-${SECRET}`)
          ? Effect.succeed(false)
          : base.isContainedInReal(file, container),
      // As if ro-<secret> were a folder of the repository no one may write in.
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
    const outside = (rule: string) => ({
      _tag: "Failed" as const,
      error: expect.objectContaining({
        _tag: "PathOutsideRoot",
        root: "repository",
        path: "<redacted>/config",
        message: expect.stringContaining(rule),
      }),
    })
    expect(ran).toEqual([
      outside("The file's path `<redacted>/config` is not one Runbooks writes"),
      outside("must be a path into no folder named <redacted>, which git reads"),
      outside("The file <redacted>/config would be written outside the repository folder"),
      outside("The file <redacted>/config would be written into .git"),
      outside("in the place of the file <redacted>/config."),
      {
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "TaskFailed",
          message: "Runbooks could not write <redacted>/config.",
        }),
      },
    ])
    const said = ran.map(
      (r) => `${JSON.stringify(r)} ${r?._tag === "Failed" ? r.error.message : ""}`,
    )
    expect(said.join("\n")).not.toContain(SECRET)
  })

  // A block's output fills the path as a form's value does, and the refusal
  // shows it `<redacted>` the same way.
  it("shows a refused path a sensitive output fills redacted", async () => {
    const SECRET = "FAKESECRET1234"
    const runbook = [
      `<Publish id="account" secret="../${SECRET}" />`,
      inline('id="gen" outputPath="{{ .outputs.account.token }}/config" generateFile', "a"),
    ].join("\n\n")
    const ran = await withSession(runbook, (s) => Effect.andThen(s.run("account"), s.run("gen")))
    expect(ran).toEqual({
      _tag: "Failed",
      error: expect.objectContaining({
        _tag: "PathOutsideRoot",
        root: "generated",
        path: "<redacted>/config",
        message: expect.stringContaining(
          "The file's path `<redacted>/config` is not one Runbooks writes",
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
      // As if generated/link.txt were a link out of the folder.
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

  // Today's TemplateInline with generateFile wrote on mount and as values
  // changed (behaviour change `generateButton`), and generateFile="false"
  // wrote too (`generateFileFalse`).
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
          return [yield* s.fs.exists(generatedOf(s)), (yield* s.view("gen")).status] as const
        }),
      { trust: false },
    )
    expect(written).toBe(false)
    expect(status).toEqual({ _tag: "Idle" })
  })
})

describe("TemplateInline's Update", () => {
  /** The block's next files once the engine has rendered them, and `done` holds of them. */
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
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const target = { session: s.session, block: blockId("gen") }
        expect((yield* s.view("gen")).labels?.again).toBe("Update")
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
    )
  })
})

describe("TemplateInline's instruction", () => {
  it("says where to save the file the frame draws above it, once the session renders it, and holds no value", async () => {
    const instruction = await withSession(
      [APP, inline('id="gen" inputsId="app" generateFile', "{{ .inputs.Password }}")].join("\n\n"),
      (s) => Effect.map(s.view("gen"), (view) => view.instruction),
    )
    expect(instruction).toEqual([
      expect.objectContaining({
        kind: "text",
        markdown: "Save the file above in your generated files folder, at the path its bar shows.",
      }),
    ])
  })

  // Instruction mode asks for no trust: in a session never trusted, no file is drawn above.
  it("gives the template to fill in, and its path as written, when the session renders no preview", async () => {
    const instruction = await withSession(
      [
        APP,
        inline(
          'id="gen" inputsId="app" outputPath="{{ .inputs.Name }}/app.yaml" generateFile target="worktree" repository="infra"',
          "name: {{ .inputs.Name }}\npassword: {{ .inputs.Password }}",
        ),
        '<Clone id="infra" url="https://example.com/infra.git" />',
      ].join("\n\n"),
      (s) => Effect.map(s.view("gen"), (view) => view.instruction),
      { trust: false },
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
})
