import { describe, expect, it, spyOn } from "bun:test"
import path from "node:path"
import { Effect, Fiber, Layer, Option, Redacted, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { RE2JS } from "re2js"
import {
  BlockId,
  defineTask,
  RunbookPath,
  type RunbookFolder,
  TaskFailed,
  PermissionBits,
} from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import { INVISIBLE_CHARACTER } from "@runbooks/core/document/invisible"
import { nameLookups } from "@runbooks/core/domain/boilerplate/nameLookups"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type BlockView,
  type DocumentBlock,
  type EngineClient,
  Forbidden,
  type NextFiles,
  LIMITS,
  type SessionId,
  type SettingsChange,
} from "@runbooks/core/protocol"
import {
  BoilerplateRenderer,
  type BoilerplateRendererShape,
} from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import {
  DYNAMIC_SECRET,
  DYNAMIC_TEMPLATE,
  dynamicTemplateFolders,
} from "@runbooks/core/test-utils/dynamicTemplateFolders"
import { recordFileSystem, type ServiceCall } from "@runbooks/core/test-utils/ServiceCalls"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import {
  memorySessionDatabase,
  type MemorySessionDatabase,
} from "@runbooks/core/test-utils/TestSessionDatabase"
import { settle } from "@runbooks/core/test-utils/settle"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { onQuickClock } from "@runbooks/core/test-utils/quickClock"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { FileWriteError, RenderError } from "@runbooks/core/errors"
import { template } from "./block.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const echo = defineTask({
  name: "Echo",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "markdown" },
  references: {},
  effects: [],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: (_p, reads) => [
    {
      kind: "text",
      markdown: Array.from(
        reads.values,
        ([name, value]) => `${name}=${templateText(Redacted.value(value))}`,
      ).join(" "),
    },
  ],
})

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

const cloner = defineTask({
  name: "Cloner",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({ clone_path: { sensitive: false }, repo_name: { sensitive: false } }),
  paths: () => ({ target: { root: "working", path: "catalog" } }),
  repository: { path: "target", output: "clone_path" },
  run: () => Stream.empty,
  instruction: () => [],
})

const mintRuns = new Map<string, number>()

const mint = defineTask({
  name: "Mint",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    label: Schema.String,
    marksFrom: Schema.Int,
  }),
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({ key: { sensitive: false }, open: { sensitive: false } }),
  run: (p, input) =>
    Stream.fromEffectDrain(
      Effect.gen(function* () {
        const runs = (mintRuns.get(p.label) ?? 0) + 1
        mintRuns.set(p.label, runs)
        const at = input.env["RUNBOOK_OUTPUT"]
        if (at === undefined)
          return yield* new TaskFailed({ message: "The run has no outputs file." })
        const fs = yield* FileSystem
        const marked = runs >= p.marksFrom ? "sensitive:" : ""
        yield* fs
          .appendFile(Redacted.value(at), `${marked}key=Mint-s3cr3t-${runs}\nopen=open-${runs}\n`)
          .pipe(
            Effect.mapError(
              () => new TaskFailed({ message: "The outputs file could not be written." }),
            ),
          )
      }),
    ),
  instruction: () => [],
})

interface Rendered {
  readonly templateDir: string
  readonly outputDir: string
  readonly variables: Record<string, unknown>
  readonly files: Record<string, string>
  readonly copied: Record<string, { readonly hex: string; readonly mode: number }>
  readonly readRoot: string | undefined
  readonly read: Record<string, string>
}

const lookup = (variables: Record<string, unknown>, at: string): string | undefined => {
  let value: unknown = variables
  for (const key of at.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return typeof value === "string" ? value : JSON.stringify(value)
}

interface Hang {
  readonly when: (variables: Record<string, unknown>) => boolean
  stopped: number
}

const renderer = (
  fs: FileSystemShape,
  fails?: string,
  links: Readonly<Record<string, string>> = {},
  linkTable: Record<string, string> = {},
  hangs?: Hang,
) => {
  const calls: Rendered[] = []
  const shape: BoilerplateRendererShape = {
    renderFileStrict: (text) => Effect.succeed(text),
    renderPreview: () => Effect.die("Template previews no file"),
    renderTemplate: (templateDir, outputDir, variables, readRoot) =>
      Effect.gen(function* () {
        const filesIn = (folder: string) =>
          Effect.gen(function* () {
            const entries = yield* Stream.runCollect(fs.walk(folder)).pipe(Effect.orDie)
            const found: Record<string, string> = {}
            for (const entry of entries)
              if (entry.isFile)
                found[entry.relativePath] = yield* Effect.orDie(fs.readFile(entry.path))
            return found
          })
        const files = yield* filesIn(templateDir)
        const read = readRoot === undefined ? files : yield* filesIn(readRoot)
        const copied: Rendered["copied"] = {}
        for (const entry of yield* Stream.runCollect(fs.walk(templateDir)).pipe(Effect.orDie))
          if (entry.isFile) {
            const bytes = yield* Effect.orDie(fs.readFileBuffer(entry.path))
            const { mode } = yield* Effect.orDie(fs.stat(entry.path))
            copied[entry.relativePath] = {
              hex: Buffer.from(bytes).toString("hex"),
              mode: Option.getOrElse(mode, () => 0),
            }
          }
        calls.push({ templateDir, outputDir, variables, files, copied, readRoot, read })
        if (fails !== undefined) return yield* new RenderError({ message: fails })
        if (hangs?.when(variables) === true)
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                hangs.stopped++
              }),
            ),
          )
        const fill = (text: string) =>
          text.replaceAll(
            /\{\{\s*\.([\w.]+)\s*\}\}/g,
            (written, at: string) => lookup(variables, at) ?? written,
          )
        for (const [file, text] of Object.entries(files)) {
          if (file === "boilerplate.yml" || file === "boilerplate.yaml") continue
          yield* Effect.orDie(fs.writeFile(`${outputDir}/${fill(file)}`, fill(text)))
        }
        for (const [file, to] of Object.entries(links)) linkTable[`${outputDir}/${file}`] = to
      }),
  }
  return { shape, calls }
}

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly blocks: ReadonlyArray<DocumentBlock>
  readonly warnings: ReadonlyArray<ConfigWarning>
  readonly fs: FileSystemShape
  readonly renders: ReadonlyArray<Rendered>
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  readonly set: (block: string, values: Record<string, FieldValue>) => Effect.Effect<void, unknown>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly shown: (block: string) => Effect.Effect<string | undefined, unknown>
  readonly agent: EngineClient
}

interface Options {
  readonly files?: Record<string, string>
  readonly trust?: boolean
  readonly renderFails?: string
  readonly renderHangs?: Hang
  readonly renderLinks?: Readonly<Record<string, string>>
  readonly database?: MemorySessionDatabase
  readonly fs?: FileSystemShape
  readonly settings?: SettingsChange
  readonly testClock?: boolean
}

const foldersOf = (files: ReadonlyArray<string>) =>
  files.flatMap((file) => {
    const parts = path.posix.dirname(file).split("/")
    return parts.map((_, i) => parts.slice(0, i + 1).join("/")).filter((f) => f.startsWith("/rb"))
  })

const fileSystemOf = (
  runbook: string,
  files: Record<string, string> = {},
  links: Record<string, string> = {},
) => {
  const all = {
    [RUNBOOK]: runbook,
    ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`/rb/${file}`, text])),
  }
  return testFileSystem(all, ["/work", ...foldersOf(Object.keys(all))], links)
}

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  options: Options = {},
): Promise<A> => {
  const linkTable: Record<string, string> = {}
  const fs = options.fs ?? fileSystemOf(runbook, options.files, linkTable)
  const { shape, calls } = renderer(
    fs,
    options.renderFails,
    options.renderLinks,
    linkTable,
    options.renderHangs,
  )
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const opened = yield* client.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        if (options.trust !== false) yield* client.TrustSession({ session, hash: trust.hash })
        const document = yield* client.GetDocument({ session })
        const target = (block: string) => ({ session, block: blockId(block) })
        const view = (block: string) => client.GetBlock(target(block))
        return yield* use({
          client,
          agent,
          session,
          blocks: document.blocks,
          warnings: document.warnings,
          fs,
          renders: calls,
          view,
          set: (block, values) => Effect.asVoid(client.SetValues({ ...target(block), values })),
          run: (block) =>
            Effect.andThen(
              client.RunBlock(target(block)),
              Effect.map(
                client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }),
                (ended) => statusOf(ended.block),
              ),
            ),
          shown: (block) =>
            Effect.map(view(block), (shown) => {
              const [part] = asTask(shown).instruction ?? []
              return part?.kind === "text" ? part.markdown : undefined
            }),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: {
              ...TOY_REGISTRY,
              Template: template,
              Echo: echo,
              Publish: publisher,
              Mint: mint,
              Cloner: cloner,
            },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore(options.settings)),
        Effect.provide(testSessionStore({ database: options.database ?? memorySessionDatabase() })),
        Effect.provide(makeTestSpawner()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(Layer.succeed(BoilerplateRenderer, shape)),
        Effect.provide(Layer.succeed(FileSystem, fs)),
        options.testClock === true ? Effect.provide(TestClock.layer()) : onQuickClock,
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

const nextFilesOf = (s: Session, block: string, done: (got: NextFiles) => boolean = () => true) =>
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

const VPC_CONFIG = [
  "variables:",
  "  - name: VpcName",
  "    default: main",
  "  - name: CidrBlock",
  "    default: 10.0.0.0/16",
  "  - name: Environment",
  "    type: enum",
  "    options: [dev, prod]",
  "    default: dev",
].join("\n")

const VPC = {
  "templates/vpc/boilerplate.yml": VPC_CONFIG,
  "templates/vpc/main.tf": 'name = "{{ .VpcName }}"\ncidr = "{{ .CidrBlock }}"\n',
}

const dependingOn = (...urls: ReadonlyArray<string>) =>
  [
    "variables: []",
    "dependencies:",
    ...urls.flatMap((url, n) => [
      `  - name: d${n}`,
      `    template-url: ${JSON.stringify(url)}`,
      `    output-folder: "./d${n}"`,
    ]),
  ].join("\n")

const UNIT = {
  "templates/unit/boilerplate.yml": dependingOn("../src/python"),
  "templates/unit/main.tf": "unit\n",
  "templates/src/python/boilerplate.yml": dependingOn("{{ templateFolder }}/../../shared"),
  "templates/src/python/handler.py": "def handler(): pass\n",
  "templates/shared/boilerplate.yml": "variables: []\n",
  "other/notes.txt": "not a dependency\n",
}

describe("Template's contract", () => {
  it("shows its template's variables as its own form, in the config's order", async () => {
    const fields = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.map(s.view("vpc"), (view) =>
          (asTask(view).fields ?? []).map((field) => [field.name, field.value]),
        ),
      { files: VPC },
    )
    expect(fields).toEqual([
      ["VpcName", { _tag: "Shown", value: "main" }],
      ["CidrBlock", { _tag: "Shown", value: "10.0.0.0/16" }],
      ["Environment", { _tag: "Shown", value: "dev" }],
    ])
  })

  it("sorts its fields by an `order` as Boilerplate reads the number", async () => {
    const written = { ten: "1_0", nine: "9", eight: "010", three: "0b11" }
    const names = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.map(s.view("vpc"), (view) => (asTask(view).fields ?? []).map(({ name }) => name)),
      {
        files: {
          "templates/vpc/boilerplate.yml": [
            "variables:",
            ...Object.entries(written).flatMap(([name, order]) => [
              `  - name: ${name}`,
              `    order: ${order}`,
            ]),
          ].join("\n"),
        },
      },
    )
    expect(names).toEqual(["three", "eight", "nine", "ten"])
  })

  it("shows a variable whose default is 64 KB of `{{`, never closed, as written, in one pass over it", async () => {
    const text = "{{".repeat(32 * 1024)
    const began = performance.now()
    const fields = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.map(s.view("vpc"), (view) =>
          (asTask(view).fields ?? []).map((field) => [field.name, field.value]),
        ),
      {
        files: {
          "templates/vpc/boilerplate.yml": `variables:\n  - name: note\n    default: "${text}"\n`,
        },
      },
    )
    const millis = performance.now() - began
    expect(fields).toEqual([["note", { _tag: "Shown", value: text }]])
    // Far above one pass's time, and far below a rescan at each "{{".
    expect(millis).toBeLessThan(2_000)
  }, 300_000)

  it("takes its folder's boilerplate.yaml when it has no boilerplate.yml", async () => {
    const fields = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.map(s.view("vpc"), (view) => (asTask(view).fields ?? []).map(({ name }) => name)),
      { files: { "templates/vpc/boilerplate.yaml": VPC_CONFIG } },
    )
    expect(fields).toEqual(["VpcName", "CidrBlock", "Environment"])
  })

  it("is a task whose run is Generate, then Update once it has run, a step that provides values, with no outputs", async () => {
    const [block, view] = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) => Effect.all([Effect.succeed(s.blocks.find(({ id }) => id === "vpc")), s.view("vpc")]),
      { files: VPC },
    )
    expect(block).toMatchObject({
      _tag: "Configured",
      class: "task",
      step: true,
      effects: ["files"],
    })
    expect(asTask(view).labels).toEqual({
      run: "Generate",
      running: "Generating",
      again: "Update",
      done: "Up to date",
      size: "default",
    })
  })

  it("names no Reset, so the window draws none: Update is how it runs again", async () => {
    const view = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) => s.view("vpc"),
      {
        files: VPC,
      },
    )
    expect(asTask(view).labels).not.toHaveProperty("reset")
  })

  it("refuses a folder with no config and a file in place of a folder at `path`, and each problem in a malformed config at its place there", async () => {
    const runbook = [
      '<Template id="none" path="templates/empty" />',
      '<Template id="file" path="templates/vpc/boilerplate.yml" />',
      '<Template id="bad" path="templates/bad" />',
    ].join("\n\n")
    const blocks = await withSession(runbook, (s) => Effect.succeed(s.blocks), {
      files: {
        ...VPC,
        "templates/empty/main.tf": "x",
        "templates/bad/boilerplate.yml":
          "variables:\n  - name: A\n  - name: A\n  - name: B\n    order: x\n",
      },
    })
    expect(errorsOf(blocks)).toEqual([
      [
        "none",
        [["badProp", "There is no boilerplate.yml or boilerplate.yaml in templates/empty."]],
      ],
      [
        "file",
        [
          [
            "badProp",
            "templates/vpc/boilerplate.yml is a file. `path` names the template's folder, which holds its boilerplate.yml and the files it renders.",
          ],
        ],
      ],
      [
        "bad",
        [
          [
            "badProp",
            'The YAML in templates/bad/boilerplate.yml isn\'t valid: two fields are named "A": each field needs a name of its own.',
          ],
          [
            "badProp",
            'The YAML in templates/bad/boilerplate.yml isn\'t valid: the `order` of the field "B" must be a whole number, such as 2.',
          ],
        ],
      ],
    ])
    const placed = blocks.flatMap((block) =>
      block._tag === "Misconfigured" && block.id === "bad"
        ? block.errors.map(({ location: { file, span, prop } }) => [
            file,
            span.start.line,
            span.start.column,
            prop,
          ])
        : [],
    )
    expect(placed).toEqual([
      ["/rb/templates/bad/boilerplate.yml", 3, 5, "path"],
      ["/rb/templates/bad/boilerplate.yml", 5, 5, "path"],
    ])
  })

  it("refuses a `{{ }}` with no quotes in its config, and in a dependency's", async () => {
    const runbook = [
      '<Template id="own" path="templates/own" />',
      '<Template id="unit" path="templates/unit" />',
    ].join("\n\n")
    const unquoted = "variables:\n  - name: Region\n    default: {{ .N }}\n"
    const blocks = await withSession(runbook, (s) => Effect.succeed(s.blocks), {
      files: {
        ...UNIT,
        "templates/own/boilerplate.yml": unquoted,
        "templates/shared/boilerplate.yml": unquoted,
      },
    })
    const invalid = (file: string) => [
      "badProp",
      `The YAML in ${file} isn't valid: The \`default\` of the field "Region" is \`{{ .N }}\` with no quotes, which YAML reads as a map: write it in quotes, as \`default: "{{ .N }}"\`.`,
    ]
    expect(errorsOf(blocks)).toEqual([
      ["own", [invalid("templates/own/boilerplate.yml")]],
      ["unit", [invalid("templates/shared/boilerplate.yml")]],
    ])
  })

  it("refuses a dependency or skip_files setting Boilerplate refuses, in its config and in each dependency's the runbook holds, at its place there, once each", async () => {
    const runbook = [
      '<Template id="own" path="templates/own" />',
      '<Template id="unit" path="templates/unit" />',
      '<Template id="both" path="templates/both" />',
      '<Template id="remote" path="templates/remote" />',
    ].join("\n\n")
    const blocks = await withSession(runbook, (s) => Effect.succeed(s.blocks), {
      files: {
        ...UNIT,
        "templates/shared/boilerplate.yml":
          "variables:\n  - name: Pick\n    type: enum\n    options: [{ value: a, label: A }]\n    default: a\n",
        "templates/own/boilerplate.yml": [
          "variables: []",
          "dependencies:",
          "  - name: dep",
          '    template-url: "{{ templateFolder }}/dep"',
          "    output-folder: one",
          "    skip: true",
          "  - name: dep",
          '    template-url: "{{ templateFolder }}/dep"',
          "    output-folder: two",
          "skip_files:",
          "  - path: a.txt",
          "    not_path: b.txt",
        ].join("\n"),
        "templates/own/dep/boilerplate.yml": "variables:\n  - name: Region\n    type: String\n",
        "templates/both/boilerplate.yml": [
          "skip_files:",
          "  - path: a.txt",
          "    not_path: b.txt",
          "variables:",
          "  - name: Region",
          "    type: String",
          "  - name: Region",
        ].join("\n"),
        "templates/remote/boilerplate.yml": dependingOn(
          "git::https://example.invalid/org/repo.git//dep?ref=v1",
        ),
      },
    })
    const invalid = (file: string, problem: string) => [
      "badProp",
      `The YAML in ${file} isn't valid: ${problem}.`,
    ]
    const typeCase =
      'the `type` of the field "Region" is `String`, which Boilerplate reads only in lowercase: write it as `string`'
    const bothWays =
      "each entry in `skip_files` takes a `path` or a `not_path`, not both: use two entries"
    expect(errorsOf(blocks)).toEqual([
      [
        "own",
        [
          invalid(
            "templates/own/boilerplate.yml",
            'the `skip` of the dependency "dep" must be text, not `true`: write it in quotes, as "true"',
          ),
          invalid(
            "templates/own/boilerplate.yml",
            'two dependencies are named "dep": each dependency needs a name of its own',
          ),
          invalid("templates/own/boilerplate.yml", bothWays),
          invalid("templates/own/dep/boilerplate.yml", typeCase),
        ],
      ],
      [
        "unit",
        [
          invalid(
            "templates/shared/boilerplate.yml",
            "the `options` of the field \"Pick\" in a dependency's own config must be a list of values, with no `{ value, label }` entry: Runbooks rewrites those for Boilerplate only in the template's own config",
          ),
        ],
      ],
      [
        "both",
        [
          invalid("templates/both/boilerplate.yml", bothWays),
          invalid("templates/both/boilerplate.yml", typeCase),
          invalid(
            "templates/both/boilerplate.yml",
            'two fields are named "Region": each field needs a name of its own',
          ),
        ],
      ],
      ["remote", [["badFile", expect.stringContaining("may fetch from the web")]]],
    ])
    const placed = blocks.flatMap((block) =>
      block._tag === "Misconfigured"
        ? block.errors.map(({ location: { file, span, prop } }) => [
            block.id,
            file,
            span.start.line,
            span.start.column,
            prop,
          ])
        : [],
    )
    expect(placed).toEqual([
      ["own", "/rb/templates/own/boilerplate.yml", 6, 5, "path"],
      ["own", "/rb/templates/own/boilerplate.yml", 7, 5, "path"],
      ["own", "/rb/templates/own/boilerplate.yml", 11, 5, "path"],
      ["own", "/rb/templates/own/dep/boilerplate.yml", 3, 5, "path"],
      ["unit", "/rb/templates/shared/boilerplate.yml", 4, 5, "path"],
      ["both", "/rb/templates/both/boilerplate.yml", 2, 5, "path"],
      ["both", "/rb/templates/both/boilerplate.yml", 6, 5, "path"],
      ["both", "/rb/templates/both/boilerplate.yml", 7, 5, "path"],
      ["remote", "/rb/templates/remote/boilerplate.yml", 4, 5, undefined],
    ])
  })

  it("warns of a setting that does nothing in its config, at its place there, and shows its form without it", async () => {
    const { warnings, blocks } = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) => Effect.succeed({ warnings: s.warnings, blocks: s.blocks }),
      {
        files: {
          ...VPC,
          "templates/vpc/boilerplate.yml": `${VPC_CONFIG}\n    x-schema: { a: string }`,
        },
      },
    )
    expect(
      warnings.map(({ code, location: { file, span, prop }, message }) => [
        code,
        file,
        span.start.line,
        span.start.column,
        prop,
        message,
      ]),
    ).toEqual([
      [
        "ignoredSetting",
        "/rb/templates/vpc/boilerplate.yml",
        10,
        5,
        "path",
        'The YAML in templates/vpc/boilerplate.yml has a setting that does nothing: `x-schema` is only for a list or map field, and "Environment" has the type enum: remove it.',
      ],
    ])
    expect(blocks.map((block) => block._tag)).toEqual(["Configured"])
  })

  it("says a folder it names that doesn't exist is not found, in words a test's error_contains may hold", async () => {
    const blocks = await withSession(
      '<Template id="gone" path="templates/gone" />',
      (s) => Effect.succeed(s.blocks),
      { files: VPC },
    )
    expect(errorsOf(blocks)).toEqual([
      [
        "gone",
        [
          [
            "badFile",
            '`path` on <Template id="gone"> names templates/gone: template directory not found. The path is relative to the runbook\'s folder.',
          ],
        ],
      ],
    ])
  })

  it("refuses a dependency's folder as it does its own: outside the runbook's folder, in .git through a link, or not there", async () => {
    const runbook = '<Template id="unit" path="templates/unit" />'
    const refusal = async (url: string) =>
      errorsOf(
        await withSession(runbook, (s) => Effect.succeed(s.blocks), {
          fs: fileSystemOf(
            runbook,
            {
              "templates/unit/boilerplate.yml": dependingOn(url),
              ".git/hooks/pre-commit": "x",
            },
            { "/rb/templates/hooks": "/rb/.git/hooks" },
          ),
        }),
      )
    const says = (message: string) => [["unit", [["badFile", `<Template id="unit"> ${message}`]]]]
    expect(await refusal("../../../outside")).toEqual(
      says(
        "names ../outside, which is outside the runbook's folder. A block can only name files in its runbook's folder.",
      ),
    )
    expect(await refusal("../hooks")).toEqual(
      says(
        "names templates/hooks, which is in a folder git reads as a repository's own (.git). A block can't name a file or folder there.",
      ),
    )
    expect(await refusal("../gone")).toEqual(
      says(
        "names templates/gone: template directory not found. The path is relative to the runbook's folder.",
      ),
    )
  })

  it("is trusted with its dependencies' files: a change to one, opened again, is a new hash to trust", async () => {
    const fs = fileSystemOf('<Template id="unit" path="templates/unit" />', UNIT)
    const hashes = await withSession(
      '<Template id="unit" path="templates/unit" />',
      (s) =>
        Effect.gen(function* () {
          const before = (yield* s.client.GetDocument({ session: s.session })).hash
          yield* Effect.orDie(
            s.fs.writeFile("/rb/templates/shared/boilerplate.yml", "variables: [x]\n"),
          )
          const opened = yield* s.client.OpenSession({ path: RUNBOOK })
          if (opened._tag !== "Opened") throw new Error("not opened")
          const after = (yield* s.client.GetDocument({ session: opened.session.session })).hash
          return [before, after] as const
        }),
      { fs },
    )
    expect(hashes[0]).not.toBe(hashes[1])
  })

  it("refuses a runbook whose config names a field with more than 100 characters, and leaves a dependency's config unchecked", async () => {
    const config = (name: string) => `variables:\n  - name: ${name}\n    default: x\n`
    const opens = (file: string, name: string) =>
      withSession(
        '<Template id="unit" path="templates/unit" />',
        (s) =>
          Effect.gen(function* () {
            yield* Effect.orDie(s.fs.writeFile(`/rb/${file}`, config(name)))
            const opened = yield* s.client.OpenSession({ path: RUNBOOK })
            return opened._tag === "Invalid"
              ? opened.errors.map((e: ConfigError) => [
                  e.code,
                  e.location.file,
                  e.location.span.start.line,
                  e.message,
                ])
              : []
          }),
        {
          files: {
            "templates/unit/boilerplate.yml": dependingOn("../shared"),
            "templates/unit/main.tf": "unit\n",
            "templates/shared/boilerplate.yml": "variables: []\n",
          },
        },
      )
    const own = "templates/unit/boilerplate.yml"
    expect(await opens(own, "n".repeat(100))).toEqual([])
    expect(await opens(own, "n".repeat(101))).toEqual([
      [
        "nameTooLong",
        `/rb/${own}`,
        2,
        `The YAML in ${own} isn't valid: the name of the field "${"n".repeat(60)}…" is 101 characters long, and can have at most 100.`,
      ],
    ])
    expect(await opens("templates/shared/boilerplate.yml", "n".repeat(101))).toEqual([])
  })

  it('needs `repository` with `target="worktree"`, and `target="worktree"` with `repository`', async () => {
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      '<Template id="into-repo" path="templates/vpc" target="worktree" />',
      '<Template id="repo-only" path="templates/vpc" repository="infra" />',
      '<Template id="both" path="templates/vpc" target="worktree" repository="infra" />',
    ].join("\n\n")
    const errors = await withSession(runbook, (s) => Effect.succeed(errorsOf(s.blocks)), {
      files: VPC,
    })
    expect(errors).toEqual([
      [
        "into_repo",
        [
          [
            "badProp",
            expect.stringContaining("the `repository` prop of <Template>: name the block"),
          ],
        ],
      ],
      [
        "repo_only",
        [
          [
            "badProp",
            expect.stringContaining('the `repository` prop of <Template>: set `target="worktree"`'),
          ],
        ],
      ],
    ])
  })

  it("gives the blocks whose `inputsId` names it the values of its form", async () => {
    const runbook = [
      '<Template id="vpc" path="templates/vpc" />',
      '<Echo id="later" inputsId="vpc" />',
    ].join("\n\n")
    const shown = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const before = yield* s.shown("later")
          yield* s.set("vpc", { VpcName: "edge" })
          return [before, yield* s.shown("later")]
        }),
      { files: VPC },
    )
    expect(shown).toEqual([
      "VpcName=main CidrBlock=10.0.0.0/16 Environment=dev",
      "VpcName=edge CidrBlock=10.0.0.0/16 Environment=dev",
    ])
  })

  it("waits for each block an output its form's defaults read comes from, even once a value is entered over one", async () => {
    const runbook = ['<Publish id="account" />', '<Template id="vpc" path="templates/vpc" />'].join(
      "\n\n",
    )
    const status = await withSession(
      runbook,
      (s) => Effect.andThen(s.set("vpc", { Account: "9999" }), Effect.map(s.view("vpc"), statusOf)),
      {
        files: {
          "templates/vpc/boilerplate.yml": [
            "variables:",
            "  - name: Account",
            '    default: "{{ .outputs.account.account }}"',
          ].join("\n"),
          "templates/vpc/main.tf": 'account = "{{ .Account }}"\n',
        },
      },
    )
    expect(status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("account"), capability: "run" }],
    })
  })

  it("waits for nothing that only an `x-suggest`'s `parent` reads, and for what another of its files reads too", async () => {
    for (const [text, by] of [
      ["plain", undefined],
      [
        "{{ .outputs.account.account }}",
        { _tag: "WaitingFor", block: blockId("account"), capability: "run" },
      ],
      ["{{ .inputs.Role }}", { _tag: "EmptyInput", block: blockId("vpc"), input: "Role" }],
    ] as const) {
      const status = await withSession(
        '<Publish id="account" />\n\n<Template id="vpc" path="templates/vpc" />',
        (s) => Effect.map(s.view("vpc"), statusOf),
        {
          files: {
            "templates/vpc/boilerplate.yml": [
              "variables:",
              "  - name: Role",
              "    x-suggest: { from: aws/role, parent: '{{ .outputs.account.account }}' }",
              "  - name: Policy",
              "    x-suggest:",
              "      from: aws/policy",
              '      parent: "{{ .inputs.Role }}"',
            ].join("\n"),
            "templates/vpc/main.tf": text,
          },
        },
      )
      expect(status, text).toEqual(
        by === undefined ? { _tag: "Idle" } : { _tag: "Blocked", by: [by] },
      )
    }
  })

  it("waits for an output that an `x-suggest`'s `parent` anchors, which a `default` reads too", async () => {
    const status = await withSession(
      '<Publish id="account" />\n\n<Template id="vpc" path="templates/vpc" />',
      (s) => Effect.map(s.view("vpc"), statusOf),
      {
        files: {
          "templates/vpc/boilerplate.yml": [
            "variables:",
            "  - name: Role",
            "    x-suggest: { from: aws/role, parent: &a '{{ .outputs.account.account }}' }",
            "  - name: Account",
            "    default: *a",
          ].join("\n"),
          "templates/vpc/main.tf": 'account = "{{ .Account }}"\n',
        },
      },
    )
    expect(status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("account"), capability: "run" }],
    })
  })

  it("passes over an `x-suggest`'s `parent` only in the one file the form is read from", async () => {
    const config = [
      "variables:",
      "  - name: Role",
      "    x-suggest: { from: aws/role, parent: '{{ .outputs.account.account }}' }",
    ].join("\n")
    const plain = ["variables:", "  - name: Name"].join("\n")
    const WAITS = {
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("account"), capability: "run" }],
    } as const
    for (const [yml, yaml, expected] of [
      [config, undefined, { _tag: "Idle" }],
      [undefined, config, { _tag: "Idle" }],
      [config, plain, { _tag: "Idle" }],
      [plain, config, WAITS],
    ] as const) {
      const status = await withSession(
        '<Publish id="account" />\n\n<Template id="vpc" path="templates/vpc" />',
        (s) => Effect.map(s.view("vpc"), statusOf),
        {
          files: {
            ...(yml === undefined ? {} : { "templates/vpc/boilerplate.yml": yml }),
            ...(yaml === undefined ? {} : { "templates/vpc/boilerplate.yaml": yaml }),
          },
        },
      )
      expect(status, `yml=${yml}\nyaml=${yaml}`).toEqual(expected)
    }
  })

  it("waits for each block an output its files read comes from, and refuses one no block gives", async () => {
    const runbook = [
      '<Publish id="account" />',
      '<Template id="vpc" path="templates/vpc" />',
      '<Template id="typo" path="templates/typo" />',
    ].join("\n\n")
    const [status, errors] = await withSession(
      runbook,
      (s) => Effect.all([Effect.map(s.view("vpc"), statusOf), Effect.succeed(errorsOf(s.blocks))]),
      {
        files: {
          ...VPC,
          "templates/vpc/account.txt": "{{ .outputs.account.account }}",
          "templates/typo/boilerplate.yml": "variables: []",
          "templates/typo/main.tf": "{{ .outputs.acount.account }}",
        },
      },
    )
    expect(status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("account"), capability: "run" }],
    })
    expect(errors).toEqual([
      [
        "typo",
        [
          [
            "missingReference",
            'templates/typo/main.tf, a file <Template id="typo"> names, reads {{ .outputs.acount.account }}, and no block has the id "acount".',
          ],
        ],
      ],
    ])
  })

  it("waits for each block an output its files' names read comes from, and refuses one no block gives", async () => {
    const runbook = [
      '<Publish id="account" />',
      '<Template id="vpc" path="templates/vpc" />',
      '<Template id="typo" path="templates/typo" />',
    ].join("\n\n")
    const [status, errors] = await withSession(
      runbook,
      (s) => Effect.all([Effect.map(s.view("vpc"), statusOf), Effect.succeed(errorsOf(s.blocks))]),
      {
        files: {
          ...VPC,
          "templates/vpc/{{ .outputs.account.account }}.txt": "plain\n",
          "templates/typo/boilerplate.yml": "variables: []",
          "templates/typo/{{ .outputs.acount.account }}.tf": "plain\n",
        },
      },
    )
    expect(status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("account"), capability: "run" }],
    })
    expect(errors).toEqual([
      [
        "typo",
        [
          [
            "missingReference",
            'templates/typo/{{ .outputs.acount.account }}.tf, a file <Template id="typo"> names, reads {{ .outputs.acount.account }}, and no block has the id "acount".',
          ],
        ],
      ],
    ])
  })

  it("waits for each input its files read to have a value, from a form its inputsId names or its own, as an input a block's props read does", async () => {
    const runbook = [
      '<Form id="team">\n```yaml\n- name: Team\n  type: string\n```\n</Form>',
      '<Template id="vpc" path="templates/vpc" inputsId="team" />',
    ].join("\n\n")
    const [blocked, ready, variables] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const before = statusOf(yield* s.view("vpc"))
          yield* s.set("team", { Team: "infra" })
          yield* s.run("team")
          yield* s.set("vpc", { Owner: "ana" })
          const after = statusOf(yield* s.view("vpc"))
          yield* s.run("vpc")
          return [before, after, s.renders[0]?.variables] as const
        }),
      {
        files: {
          "templates/vpc/boilerplate.yml": "variables:\n  - name: Owner\n    type: string\n",
          "templates/vpc/main.tf": 'team = "{{ .inputs.Team }}"\nowner = "{{ .inputs.Owner }}"\n',
        },
      },
    )
    expect(blocked).toEqual({
      _tag: "Blocked",
      by: [
        { _tag: "EmptyInput", block: blockId("team"), input: "Team" },
        { _tag: "EmptyInput", block: blockId("vpc"), input: "Owner" },
      ],
    })
    expect(ready).toEqual({ _tag: "Idle" })
    expect(variables).toMatchObject({ inputs: { Team: "infra", Owner: "ana" } })
  })

  it("waits for each input its files' names read to have a value, and renders with it", async () => {
    const runbook = [
      '<Form id="team">\n```yaml\n- name: Team\n  type: string\n```\n</Form>',
      '<Template id="vpc" path="templates/vpc" inputsId="team" />',
    ].join("\n\n")
    const [blocked, ready, variables] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const before = statusOf(yield* s.view("vpc"))
          yield* s.set("team", { Team: "infra" })
          yield* s.run("team")
          const after = statusOf(yield* s.view("vpc"))
          yield* s.run("vpc")
          return [before, after, s.renders[0]?.variables] as const
        }),
      {
        files: {
          "templates/vpc/boilerplate.yml": "variables: []\n",
          "templates/vpc/{{ .inputs.Team }}.txt": "plain\n",
        },
      },
    )
    expect(blocked).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "EmptyInput", block: blockId("team"), input: "Team" }],
    })
    expect(ready).toEqual({ _tag: "Idle" })
    expect(variables).toMatchObject({ inputs: { Team: "infra" } })
  })

  it("refuses a file that reads a key of a field that isn't a map, which no value could give, at its line there", async () => {
    const errors = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) => Effect.succeed(s.blocks.flatMap((b) => (b._tag === "Misconfigured" ? b.errors : []))),
      {
        files: {
          "templates/vpc/boilerplate.yml": VPC_CONFIG,
          "templates/vpc/main.tf":
            'name = "{{ .VpcName }}"\nenv = "{{ .inputs.Environment.name }}"\n',
        },
      },
    )
    expect(
      errors.map((e) => [e.code, e.location.file, e.location.prop, e.location.span.start]),
    ).toEqual([["badProp", "/rb/templates/vpc/main.tf", "path", { line: 2, column: 11 }]])
    expect(errors[0]?.message).toMatch(
      /templates\/vpc\/main\.tf.*\{\{ \.inputs\.Environment\.name \}\}.*Environment is an enum field of <Template id="vpc">.*only a map field has keys.*\{\{ \.inputs\.Environment \}\}/,
    )
  })

  it("quotes the name of a file that reads a key of a field that isn't a map as a path is quoted: marked, and cut at 1,024 characters", async () => {
    const odd = "templates/vpc/a\u202Eb\nc.tf"
    const long = `templates/vpc/${"n".repeat(2_000)}.tf`
    for (const [file, quoted] of [
      [odd, "templates/vpc/a<U+202E>b<U+000A>c.tf"],
      [long, `templates/vpc/${"n".repeat(1_024 - "templates/vpc/".length)}…`],
    ] as const) {
      const errors = await withSession(
        '<Template id="vpc" path="templates/vpc" />',
        (s) =>
          Effect.succeed(s.blocks.flatMap((b) => (b._tag === "Misconfigured" ? b.errors : []))),
        {
          files: {
            "templates/vpc/boilerplate.yml": VPC_CONFIG,
            [file]: 'env = "{{ .inputs.Environment.name }}"\n',
          },
        },
      )
      expect(errors.map((e) => e.code)).toEqual(["badProp"])
      const start = `${quoted}, a file <Template id="vpc"> names, reads`
      expect(errors[0]?.message.slice(0, start.length)).toBe(start)
    }
  })

  it("reports a key of a field that isn't a map once, where it is first written: the first file by name, its first line", async () => {
    const errors = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) => Effect.succeed(s.blocks.flatMap((b) => (b._tag === "Misconfigured" ? b.errors : []))),
      {
        files: {
          "templates/vpc/boilerplate.yml": VPC_CONFIG,
          "templates/vpc/b.tf": 'env = "{{ .inputs.Environment.name }}"\n',
          "templates/vpc/a.tf":
            'name = "{{ .VpcName }}"\nenv = "{{ .inputs.Environment.name }}"\nagain = "{{ .inputs.Environment.name }}"\n',
        },
      },
    )
    expect(errors.map((e) => [e.location.file, e.location.span.start])).toEqual([
      ["/rb/templates/vpc/a.tf", { line: 2, column: 11 }],
    ])
  })

  describe("a variable both its own form and a form its inputsId names have", () => {
    const variable = (def: string) =>
      `  - name: Owner\n    type: string\n${def === "" ? "" : `    default: ${def}\n`}`
    const team = (def: string) =>
      `<Form id="team">\n\`\`\`yaml\n- name: Owner\n  type: string\n${def === "" ? "" : `  default: ${def}\n`}\`\`\`\n</Form>`
    const withTemplate = (own: string, other: string, entered?: string) =>
      withSession(
        [team(other), '<Template id="vpc" path="templates/vpc" inputsId="team" />'].join("\n\n"),
        (s) =>
          Effect.gen(function* () {
            const opened = statusOf(yield* s.view("vpc"))
            if (entered !== undefined) yield* s.set("team", { Owner: entered })
            yield* s.run("team")
            const then = statusOf(yield* s.view("vpc"))
            yield* s.run("vpc")
            return [opened, then, s.renders[0]?.variables.inputs] as const
          }),
        {
          files: {
            "templates/vpc/boilerplate.yml": `variables:\n${variable(own)}`,
            "templates/vpc/main.tf": "owner = {{ .inputs.Owner }}\n",
          },
        },
      )

    it("waits on the other form's empty field, though its own form has a default", async () => {
      const [opened, then, inputs] = await withTemplate("from-own", "", "ana")
      expect(opened).toEqual({
        _tag: "Blocked",
        by: [{ _tag: "EmptyInput", block: blockId("team"), input: "Owner" }],
      })
      expect(then).toEqual({ _tag: "Idle" })
      expect(inputs).toEqual({ Owner: "ana" })
    })

    it("does not wait on its own form's empty field, when the other form has a value", async () => {
      const [opened, , inputs] = await withTemplate("", "from-team")
      expect(opened).toEqual({ _tag: "Idle" })
      expect(inputs).toEqual({ Owner: "from-team" })
    })

    it("reads a key of the other form's map field, though its own form's field is a string", async () => {
      const errors = await withSession(
        [
          '<Form id="team">\n```yaml\n- name: Owner\n  type: map\n  default:\n    name: ana\n```\n</Form>',
          '<Template id="vpc" path="templates/vpc" inputsId="team" />',
        ].join("\n\n"),
        (s) =>
          Effect.succeed(s.blocks.flatMap((b) => (b._tag === "Misconfigured" ? b.errors : []))),
        {
          files: {
            "templates/vpc/boilerplate.yml": "variables:\n  - name: Owner\n    type: string\n",
            "templates/vpc/main.tf": 'o = "{{ .inputs.Owner.name }}"\n',
          },
        },
      )
      expect(errors.map((e) => e.message)).toEqual([])
    })

    it("refuses a key of a field that is no map in the other form, which is the form that gives the value", async () => {
      const errors = await withSession(
        [team("ana"), '<Template id="vpc" path="templates/vpc" inputsId="team" />'].join("\n\n"),
        (s) =>
          Effect.succeed(s.blocks.flatMap((b) => (b._tag === "Misconfigured" ? b.errors : []))),
        {
          files: {
            "templates/vpc/boilerplate.yml":
              "variables:\n  - name: Owner\n    type: map\n    default:\n      name: x\n",
            "templates/vpc/main.tf": 'o = "{{ .inputs.Owner.name }}"\n',
          },
        },
      )
      expect(errors.map((e) => e.message).join("\n")).toMatch(
        /Owner is a string field of <Form id="team">/,
      )
    })
  })

  it("shows instruction mode the boilerplate command that renders the same files, naming each value it reads and showing none", async () => {
    const runbook = [
      '<Echo id="config" />',
      '<Template id="vpc" path="templates/vpc" />',
      '<Clone id="infra" url="https://example.com/infra.git" />',
      '<Template id="repo" path="templates/vpc" target="worktree" repository="infra" />',
    ].join("\n\n")
    const [vpc, repo] = await withSession(
      runbook,
      (s) =>
        Effect.all([s.view("vpc"), s.view("repo")]).pipe(
          Effect.map((views) => views.map((v) => asTask(v).instruction)),
        ),
      { files: VPC },
    )
    expect(vpc).toMatchObject([
      {
        kind: "text",
        markdown:
          "Fill in the variables, then run this command in your terminal, with each `<name>` replaced by that variable's value:",
      },
      {
        kind: "code",
        language: "bash",
        code: [
          "boilerplate --template-url 'templates/vpc' --output-folder './generated' --non-interactive --no-hooks --no-shell",
          "--var 'VpcName=<VpcName>'",
          "--var 'CidrBlock=<CidrBlock>'",
          "--var 'Environment=<Environment>'",
        ].join(" \\\n  "),
      },
    ])
    expect(repo?.[1]).toMatchObject({
      code: expect.stringContaining("--output-folder '<repository folder>'"),
    })
    const hidden = template.instruction(
      Schema.decodeUnknownSync(template.props)({ path: "templates/vpc\u200b" }),
      {
        values: new Map([["Name\u202e", Redacted.make<FieldValue>("x")]]),
        outputs: new Map(),
        files: new Map(),
        sensitive: { values: new Set(), outputs: new Map() },
        fileBytes: new Map(),
      },
    )
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    expect(hidden.slice(1)).toEqual([
      {
        kind: "code",
        language: "bash",
        code: "boilerplate --template-url '<template path>' --output-folder './generated' --non-interactive --no-hooks --no-shell",
      },
      {
        kind: "text",
        markdown: `The command leaves out path, as it can't be pasted: it holds U+200B, ${why} The command leaves out a variable, as its name can't be pasted: it holds U+202E, ${why}`,
      },
    ])
    expect(JSON.stringify(vpc)).not.toContain("10.0.0.0/16")
  })
})

const generatedOf = (s: Session) => `/work/${s.session}/generated`

describe("Template's Generate", () => {
  it("renders its folder's files with the values it reads, into the generated folder, each a File event", async () => {
    const [status, view, mainTf, render, left] = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("vpc", { VpcName: "edge" })
          const ended = yield* s.run("vpc")
          const [only] = s.renders
          return [
            ended,
            yield* s.view("vpc"),
            yield* s.fs.readFile(`${generatedOf(s)}/main.tf`),
            only,
            only === undefined
              ? []
              : yield* Effect.all([
                  s.fs.exists(only.readRoot ?? only.templateDir),
                  s.fs.exists(only.outputDir),
                ]),
          ] as const
        }),
      { files: VPC },
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    expect(asTask(view).files).toEqual([
      { path: expect.stringMatching(/\/generated\/main\.tf$/), change: "created" },
    ])
    expect(mainTf).toBe('name = "edge"\ncidr = "10.0.0.0/16"\n')
    expect(render?.files).toEqual({
      "boilerplate.yml": VPC["templates/vpc/boilerplate.yml"],
      "main.tf": VPC["templates/vpc/main.tf"],
    })
    expect(render?.variables).toEqual({
      VpcName: "edge",
      CidrBlock: "10.0.0.0/16",
      Environment: "dev",
      inputs: { VpcName: "edge", CidrBlock: "10.0.0.0/16", Environment: "dev" },
      outputs: {},
    })
    expect(left).toEqual([false, false])
  })

  it("says a file it wrote again is modified", async () => {
    const changes = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.run("vpc")
          yield* s.run("vpc")
          return asTask(yield* s.view("vpc")).files?.map(({ change }) => change)
        }),
      { files: VPC },
    )
    expect(changes).toEqual(["modified"])
  })

  it("gives a folder whose config is a boilerplate.yaml to the CLI as boilerplate.yml, which is all it reads", async () => {
    const files = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) => Effect.map(s.run("vpc"), () => s.renders[0]?.files),
      {
        files: {
          "templates/vpc/boilerplate.yaml": VPC_CONFIG,
          "templates/vpc/main.tf": VPC["templates/vpc/main.tf"],
        },
      },
    )
    expect(files).toEqual({
      "boilerplate.yml": VPC_CONFIG,
      "main.tf": VPC["templates/vpc/main.tf"],
    })
  })

  it("gives a boilerplate.yaml whose options have labels to the CLI as a boilerplate.yml with their values", async () => {
    const labelled = [
      "variables:",
      "  - name: Size",
      "    type: enum",
      "    options:",
      "      - value: s",
      "        label: Small",
      "      - value: l",
      "        label: Large",
      "    default: s",
    ].join("\n")
    const files = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) => Effect.map(s.run("vpc"), () => s.renders[0]?.files),
      {
        files: {
          "templates/vpc/boilerplate.yaml": labelled,
          "templates/vpc/size.txt": "{{ .Size }}",
        },
      },
    )
    expect(Object.keys(files ?? {}).sort()).toEqual(["boilerplate.yml", "size.txt"])
    expect(files?.["boilerplate.yml"]).toContain("- s\n")
    expect(files?.["boilerplate.yml"]).not.toContain("label")
  })

  it("gives the renderer the folders its dependencies render from, beside its own too, each at its path in the runbook's folder", async () => {
    const render = await withSession(
      '<Template id="unit" path="templates/unit" />',
      (s) => Effect.map(s.run("unit"), () => s.renders[0]),
      { files: UNIT },
    )
    expect(render?.templateDir).toBe(`${render?.readRoot}/templates/unit`)
    expect(render?.read).toEqual({
      "templates/unit/boilerplate.yml": UNIT["templates/unit/boilerplate.yml"],
      "templates/unit/main.tf": UNIT["templates/unit/main.tf"],
      "templates/src/python/boilerplate.yml": UNIT["templates/src/python/boilerplate.yml"],
      "templates/src/python/handler.py": UNIT["templates/src/python/handler.py"],
      "templates/shared/boilerplate.yml": UNIT["templates/shared/boilerplate.yml"],
    })
  })

  const ONE_PATH = new Set(["writeFile", "appendFile", "mkdir", "rm"])
  const TWO_PATHS = new Set(["rename", "copyFile"])

  const writtenOutside = (calls: ReadonlyArray<ServiceCall>, ...targets: ReadonlyArray<string>) =>
    calls
      .flatMap(({ method, args }) =>
        args.slice(0, TWO_PATHS.has(method) ? 2 : ONE_PATH.has(method) ? 1 : 0),
      )
      .map((at) => path.posix.normalize(String(at)))
      .filter((at) => !["runbooks-template-", ...targets].some((own) => at.startsWith(own)))

  const renderedFrom = async (at: string, files: Record<string, string>) => {
    const runbook = `<Template id="t" path="${at}" />`
    const calls: ServiceCall[] = []
    const render = await withSession(
      runbook,
      (s) =>
        Effect.map(s.run("t"), (ended) => {
          expect(ended).toEqual({ _tag: "Done", outcome: "success" })
          return s.renders[0]!
        }),
      { files, fs: recordFileSystem(fileSystemOf(runbook, files), calls) },
    )
    expect(calls.some(({ method }) => method === "mkdtemp")).toBe(true)
    expect(writtenOutside(calls, "/work/", "/state/")).toEqual([])
    return {
      template: path.posix.relative(render.readRoot!, render.templateDir),
      read: render.read,
    }
  }

  it.each([
    `${"../".repeat(30)}rb/templates/unit`,
    "../rb/templates/unit",
    "/rb/templates/unit",
    "./templates/../templates/unit/",
  ])(
    "gives the renderer the files of `path` %s, and its dependencies', as it does for the plain path, and writes nothing outside the render's folders",
    async (at) => {
      const plain = await renderedFrom("templates/unit", UNIT)
      expect(plain.template).toBe("templates/unit")
      expect(await renderedFrom(at, UNIT)).toEqual(plain)
    },
  )

  it.each([`${"../".repeat(30)}rb/templates/unit`, "../rb/templates/unit"])(
    "writes nothing outside the render's folders to preview the next files of `path` %s",
    async (at) => {
      const runbook = `<Template id="t" path="${at}" />`
      const files = {
        "templates/unit/boilerplate.yml": "variables:\n  - name: Name\n    default: web\n",
        "templates/unit/name.txt": "{{ .Name }}\n",
      }
      const calls: ServiceCall[] = []
      await withSession(
        runbook,
        (s) =>
          Effect.gen(function* () {
            expect(yield* s.run("t")).toEqual({ _tag: "Done", outcome: "success" })
            const before = yield* nextFilesOf(s, "t")
            calls.length = 0
            yield* s.set("t", { Name: "api" })
            const next = yield* nextFilesOf(s, "t", ({ version }) => version !== before.version)
            expect(next.files.map((file) => file.path)).toEqual(["name.txt"])
            const written = calls.filter(
              ({ method, args }) => method !== "mkdir" || args[0] !== `/work/${s.session}`,
            )
            expect(written.some(({ method }) => method === "writeFile")).toBe(true)
            expect(writtenOutside(written, `/state/${s.session}/renders`)).toEqual([])
          }),
        {
          files,
          fs: recordFileSystem(fileSystemOf(runbook, files), calls),
          settings: { autoAccept: false },
        },
      )
    },
  )

  it.each([".", "../rb", "/rb"])("renders the runbook's own folder for `path` %s", async (at) => {
    const files = { "boilerplate.yml": "variables: []\n", "a.txt": "a\n" }
    const { template: from, read } = await renderedFrom(at, files)
    expect(from).toBe("")
    expect(Object.keys(read).sort()).toEqual(["a.txt", "boilerplate.yml", "runbook.mdx"])
  })

  it.each<[string, RunbookFolder | undefined]>([
    [
      "has no place in the runbook's folder",
      { path: "/rb", files: Option.none(), placeOf: () => undefined },
    ],
    ["has none to be told, with no folder given", undefined],
  ])("copies and renders nothing when a file %s", async (_what, runbookFolder) => {
    const calls: ServiceCall[] = []
    const fs = recordFileSystem(testFileSystem({ "/away/t/a.txt": "kept" }), calls)
    const { shape, calls: renders } = renderer(fs)
    const read = { bytes: new TextEncoder().encode("x"), mode: PermissionBits.make(0o644) }
    const failure = await Effect.runPromise(
      Effect.scoped(
        Effect.flip(
          template.renderOutput!(
            { path: Schema.decodeSync(RunbookPath)("../away/t") },
            {
              values: new Map(),
              outputs: new Map(),
              sensitive: { values: new Set(), outputs: new Map() },
              files: new Map(),
              fileBytes: new Map([
                ["../away/t/a.txt", read],
                ["../away/t/boilerplate.yml", read],
              ]),
              ...(runbookFolder === undefined ? {} : { runbookFolder }),
            },
            "/out",
          ),
        ),
      ).pipe(
        Effect.provide(Layer.succeed(BoilerplateRenderer, shape)),
        Effect.provide(Layer.succeed(FileSystem, fs)),
      ),
    )
    expect(failure).toBeInstanceOf(TaskFailed)
    expect(failure.message).toContain("../away/t/a.txt")
    expect(failure.message).toContain("isn't in the runbook's folder")
    expect(renders).toEqual([])
    expect(writtenOutside(calls)).toEqual([])
    expect(await Effect.runPromise(fs.readFile("/away/t/a.txt"))).toBe("kept")
  })

  it('writes into the repository `repository` names, with `target="worktree"`', async () => {
    const [waiting, changes, text] = await withSession(
      [
        '<Clone id="infra" url="https://example.com/infra.git" />',
        '<Template id="vpc" path="templates/vpc" target="worktree" repository="infra" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const before = statusOf(yield* s.view("vpc"))
          yield* s.run("infra")
          yield* s.run("vpc")
          return [
            before,
            asTask(yield* s.view("vpc")).files,
            yield* s.fs.readFile(`/work/${s.session}/infra/main.tf`),
          ] as const
        }),
      { files: VPC },
    )
    expect(waiting).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("infra"), capability: "repository" }],
    })
    expect(changes).toEqual([
      { path: expect.stringMatching(/\/infra\/main\.tf$/), change: "created" },
    ])
    expect(text).toBe('name = "main"\ncidr = "10.0.0.0/16"\n')
  })

  it("gives the render the outputs only a file's name reads", async () => {
    const variables = await withSession(
      [
        '<Publish id="account" secret="s3cret" />',
        '<Template id="vpc" path="templates/vpc" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("account")
          yield* s.run("vpc")
          return s.renders[0]?.variables
        }),
      {
        files: {
          "templates/vpc/boilerplate.yml": "variables: []\n",
          "templates/vpc/{{ .outputs.account.account }}.txt": "plain\n",
        },
      },
    )
    expect(variables).toMatchObject({ outputs: { account: { account: "1234" } } })
  })

  it("reads the forms its inputsId names, then its own, a name both have the read form's, and the outputs its files read, a sensitive one too", async () => {
    const variables = await withSession(
      [
        '<Publish id="account" secret="s3cret" />',
        '<Template id="vpc" path="templates/vpc" />',
        '<Template id="net" path="templates/net" inputsId="vpc" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.set("vpc", { VpcName: "edge", Environment: "prod" })
          yield* s.run("account")
          yield* s.run("net")
          return s.renders[0]?.variables
        }),
      {
        files: {
          ...VPC,
          "templates/net/boilerplate.yml": "variables:\n  - name: Environment\n    default: dev\n",
          "templates/net/net.tf": "{{ .outputs.account.token }}",
        },
      },
    )
    expect(variables).toEqual({
      VpcName: "edge",
      CidrBlock: "10.0.0.0/16",
      Environment: "prod",
      inputs: { VpcName: "edge", CidrBlock: "10.0.0.0/16", Environment: "prod" },
      outputs: { account: { token: "s3cret" } },
    })
  })

  it("shows a variable its form shares with a form its inputsId names as that form's value, read-only, and takes no value typed in it", async () => {
    const [before, refused, after] = await withSession(
      [
        '<Template id="vpc" path="templates/vpc" />',
        '<Template id="net" path="templates/net" inputsId="vpc" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const environment = (block: string) =>
            Effect.map(s.view(block), (view) =>
              asTask(view).fields?.find((field) => field.name === "Environment"),
            )
          yield* s.set("vpc", { Environment: "prod" })
          const shown = yield* environment("net")
          const typed = yield* s.client.SetValues({
            session: s.session,
            block: blockId("net"),
            values: { Environment: "dev" },
          })
          yield* s.set("vpc", { Environment: "dev" })
          return [shown, typed.rejected, yield* environment("net")] as const
        }),
      {
        files: {
          ...VPC,
          "templates/net/boilerplate.yml":
            "variables:\n  - name: Environment\n    default: staging\n",
          "templates/net/net.tf": "{{ .Environment }}",
        },
      },
    )
    expect(before).toMatchObject({
      value: { _tag: "Shown", value: "prod" },
      readOnly: "inherited",
      reviewed: true,
    })
    expect(before?.default).toBeUndefined()
    expect(refused).toEqual({
      Environment:
        '"Environment" is read-only: its value comes from a form the block reads (`inputsId`).',
    })
    expect(after?.value).toEqual({ _tag: "Shown", value: "dev" })
  })

  it("tells the window, in its events, the value of a variable it shares with a form its inputsId names each time that form's value changes", async () => {
    const shown = await withSession(
      [
        '<Template id="vpc" path="templates/vpc" />',
        '<Template id="net" path="templates/net" inputsId="vpc" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.set("vpc", { Environment: "prod" })
          const page = yield* s.client.ReadEvents({ session: s.session, timeoutMillis: 0 })
          const fields = page.events.flatMap(({ event }) =>
            event._tag === "FieldsChanged" && event.block === blockId("net") ? [event.fields] : [],
          )
          return fields.at(-1)?.find((field) => field.name === "Environment")?.value
        }),
      {
        files: {
          ...VPC,
          "templates/net/boilerplate.yml":
            "variables:\n  - name: Environment\n    default: staging\n",
          "templates/net/net.tf": "{{ .Environment }}",
        },
      },
    )
    expect(shown).toEqual({ _tag: "Shown", value: "prod" })
  })

  it("gives the renderer each file of its template byte for byte, with its permission bits as the file has them", async () => {
    const fs = fileSystemOf('<Template id="t" path="templates/t" />', {
      "templates/t/boilerplate.yml": "variables: []\n",
      "templates/t/logo.png": "",
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* fs.rm("/rb/templates/t/logo.png")
        yield* fs.writeFile("/rb/templates/t/logo.png", Buffer.from([0x89, 0x00, 0xff, 0x0a]))
        yield* fs.writeFile("/rb/templates/t/run.sh", "echo hi\n", { mode: 0o755 })
        yield* fs.writeFile("/rb/templates/t/id.key", "key\n", { mode: 0o600 })
        yield* fs.writeFile("/rb/templates/t/ro.txt", "ro\n", { mode: 0o444 })
        yield* fs.writeFile("/rb/templates/t/shared.txt", "shared\n", { mode: 0o664 })
      }),
    )
    const copied = await withSession(
      '<Template id="t" path="templates/t" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.run("t")
          return s.renders[0]?.copied
        }),
      { fs },
    )
    const hex = (text: string) => Buffer.from(text).toString("hex")
    expect(copied).toEqual({
      "boilerplate.yml": { hex: hex("variables: []\n"), mode: 0o644 },
      "logo.png": { hex: "8900ff0a", mode: 0o644 },
      "run.sh": { hex: hex("echo hi\n"), mode: 0o755 },
      "id.key": { hex: hex("key\n"), mode: 0o600 },
      "ro.txt": { hex: hex("ro\n"), mode: 0o444 },
      "shared.txt": { hex: hex("shared\n"), mode: 0o664 },
    })
  })

  const TOOK_TOO_LONG = "The template took over 60 seconds to render, so Runbooks stopped it."
  const slow = (times: number): Hang => {
    let left = times
    return { when: (variables) => variables["VpcName"] === "slow" && left-- > 0, stopped: 0 }
  }
  const rendering = (s: Session, count: number) =>
    Effect.gen(function* () {
      for (let tries = 0; tries < 10_000 && s.renders.length < count; tries++) yield* settle
      expect(s.renders).toHaveLength(count)
      yield* settle
    })
  const statusNow = (s: Session, block: string) => Effect.map(s.view(block), statusOf)
  const nextNow = (s: Session) =>
    Effect.map(
      s.client.GetSession({ session: s.session }),
      (view) => view.shown.find(({ index }) => index === 0)?.nextFiles,
    )

  it("runs a Generate for up to a minute, then stops its render and fails the run, writing nothing", async () => {
    const hang = slow(1)
    await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("vpc", { VpcName: "slow" })
          const run = yield* Effect.forkChild(s.run("vpc"))
          yield* rendering(s, 1)
          yield* TestClock.adjust(LIMITS.previewTimeLimitMillis)
          yield* settle
          expect(yield* statusNow(s, "vpc")).toMatchObject({ _tag: "Running" })
          yield* TestClock.adjust(59_999 - LIMITS.previewTimeLimitMillis)
          yield* settle
          expect(yield* statusNow(s, "vpc")).toMatchObject({ _tag: "Running" })
          expect(hang.stopped).toBe(0)
          yield* TestClock.adjust(1)
          yield* settle
          expect(yield* statusNow(s, "vpc")).toMatchObject({
            _tag: "Failed",
            error: { _tag: "TaskFailed", message: TOOK_TOO_LONG },
          })
          expect(yield* s.fs.exists(generatedOf(s))).toBe(false)
          expect(hang.stopped).toBe(1)
          yield* Fiber.interrupt(run)
        }),
      { files: VPC, renderHangs: hang, testClock: true },
    )
  })

  it("checks what Update would change for up to a minute, then stops the render and shows why", async () => {
    const hang = slow(1)
    await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* Effect.forkChild(s.run("vpc"))
          for (let tries = 0; tries < 10_000; tries++) {
            if ((yield* nextNow(s))?._tag === "Rendered") break
            yield* settle
          }
          const at = s.renders.length + 1
          yield* s.set("vpc", { VpcName: "slow" })
          yield* TestClock.adjust(LIMITS.viewDataEveryMillis)
          yield* rendering(s, at)
          expect(yield* nextNow(s)).toEqual({ _tag: "Rendering" })
          yield* TestClock.adjust(59_999)
          yield* settle
          expect(yield* nextNow(s)).toEqual({ _tag: "Rendering" })
          yield* TestClock.adjust(1)
          yield* settle
          expect(yield* nextNow(s)).toEqual({ _tag: "Failed", message: TOOK_TOO_LONG })
          expect(hang.stopped).toBe(1)
          expect(s.renders).toHaveLength(at)
        }),
      { files: VPC, renderHangs: hang, testClock: true },
    )
  })

  it("ends a Generate's render when the person stops the run, writing nothing", async () => {
    const hang = slow(1)
    await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("vpc", { VpcName: "slow" })
          yield* s.client.RunBlock({ session: s.session, block: blockId("vpc") })
          yield* rendering(s, 1)
          yield* s.client.CancelBlock({ session: s.session, block: blockId("vpc") })
          yield* settle
          expect(yield* statusNow(s, "vpc")).toMatchObject({
            _tag: "Failed",
            error: { _tag: "TaskCancelled" },
          })
          expect(hang.stopped).toBe(1)
          expect(yield* s.fs.exists(generatedOf(s))).toBe(false)
        }),
      { files: VPC, renderHangs: hang, testClock: true },
    )
  })

  it("fails with the renderer's reason, writing nothing, when the template cannot be rendered", async () => {
    const [status, view, generated] = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          return [
            yield* s.run("vpc"),
            yield* s.view("vpc"),
            yield* s.fs.exists(generatedOf(s)),
          ] as const
        }),
      { files: VPC, renderFails: "boilerplate exited with code 1: unknown variable Nme" },
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message:
          "The template could not be rendered: boilerplate exited with code 1: unknown variable Nme",
      },
    })
    expect(asTask(view).files ?? []).toEqual([])
    expect(generated).toBe(false)
  })

  const NOTE = "n\u00a0o\u200bt\u{e0001}e\u001b\u0007\b\f\v\r\t\u{1f600}\u00e9 w"

  // Probed: the CLI's error quotes a value in 9 of 15 shapes, as given or as Go quotes it.
  it("fails with the renderer's reason, each sensitive value it reads redacted however the CLI quotes it", async () => {
    const config = [
      "variables:",
      ...[
        ["VpcName"],
        ["Password"],
        ["Note"],
        ["Suffix", "    default: vpc-main"],
        ["Prefix", "    default: s3cret"],
        ["Count", "    type: int", "    default: 1234567"],
        ["Enabled", "    type: bool", "    default: false"],
        ["Zones", "    type: list", "    default: [zone-1a-x]"],
        ["Tags", "    type: map", "    default: { owner-k3y: alice-v4l }"],
        ["Pair", "    default: ab-ab"],
        ["Empty", '    default: ""'],
      ].flatMap(([name, ...rest]) => [`  - name: ${name}`, "    sensitive: true", ...rest]),
    ].join("\n")
    const reason = [
      'ERROR: template: main.tf:1:3: executing "main.tf" at <fail .outputs.account.token>: error calling fail: ',
      [
        "s3cret-t0ken",
        'strconv.ParseFloat: parsing "pa\\"ss\\\\w0rd": invalid syntax',
        'strconv.Atoi: parsing "n\\u00a0o\\u200bt\\U000e0001e\\x1b\\a\\b\\f\\v\\r\\t\u{1f600}\u00e9 w": invalid syntax',
        "edge-vpc-main",
        "1234567 false [zone-1a-x] map[owner-k3y:alice-v4l]",
        "1234567 ab-ab-ab",
      ].join("\n"),
    ].join("")
    const [status, variables] = await withSession(
      [
        '<Publish id="account" secret="s3cret-t0ken" />',
        '<Template id="vpc" path="templates/vpc" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.set("vpc", { VpcName: "edge-vpc", Password: 'pa"ss\\w0rd', Note: NOTE })
          yield* s.run("account")
          return [yield* s.run("vpc"), s.renders[0]?.variables] as const
        }),
      {
        files: {
          "templates/vpc/boilerplate.yml": config,
          "templates/vpc/main.tf": "{{ .outputs.account.token }}",
        },
        renderFails: `boilerplate exited with code 1: ${reason}`,
      },
    )
    expect(variables).toMatchObject({ Count: 1234567, Enabled: false, Zones: ["zone-1a-x"] })
    expect(variables).toMatchObject({ Tags: { "owner-k3y": "alice-v4l" }, Empty: "" })
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message: [
          'The template could not be rendered: boilerplate exited with code 1: ERROR: template: main.tf:1:3: executing "main.tf" at <fail .outputs.account.token>: error calling fail: <redacted>',
          'strconv.ParseFloat: parsing "<redacted>": invalid syntax',
          'strconv.Atoi: parsing "<redacted>": invalid syntax',
          "<redacted>",
          "<redacted> <redacted> [<redacted>] map[<redacted>:<redacted>]",
          "<redacted> <redacted>",
        ].join("\n"),
      },
    })
  })

  it("keeps each plain value it reads in the renderer's reason, one of one letter and one inside a path too, and redacts each sensitive one: one of one letter, a field derived from one and an output a script marks sensitive", async () => {
    const [status] = await withSession(
      [
        '<Mint id="mint" label="plain-kept" marksFrom={1} />',
        '<Template id="app" path="templates/app" />',
      ].join("\n\n"),
      (s) => Effect.andThen(s.run("mint"), Effect.all([s.run("app")])),
      {
        files: {
          "templates/app/boilerplate.yml": [
            "variables:",
            "  - name: Token",
            "    sensitive: true",
            "    default: tok-s3cret",
            "  - name: Derived",
            '    default: "{{ .Token }}-x"',
            "  - name: Pin",
            "    sensitive: true",
            "    default: q",
            "  - name: Kind",
            "    default: nocfg",
            "  - name: Letter",
            "    default: e",
          ].join("\n"),
          "templates/app/a.txt": "{{ .outputs.mint.key }} {{ .outputs.mint.open }}\n",
        },
        renderFails:
          "boilerplate exited with code 1: open subs/nocfg/boilerplate.yml: no such file; tok-s3cret-x Mint-s3cr3t-1 open-1; the pin q is not unique",
      },
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message:
          "The template could not be rendered: boilerplate exited with code 1: open subs/nocfg/boilerplate.yml: no such file; <redacted> <redacted> open-1; the pin <redacted> is not uni<redacted>ue",
      },
    })
  })

  it("writes no symbolic link the template rendered, nor the file it leads to, and says so in its log", async () => {
    const [status, view, generated] = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          const ended = yield* s.run("vpc")
          const written = yield* Stream.runCollect(s.fs.walk(generatedOf(s)))
          return [
            ended,
            yield* s.view("vpc"),
            yield* Effect.forEach(written, (entry) =>
              Effect.map(s.fs.readFile(entry.path), (text) => [entry.relativePath, text] as const),
            ),
          ] as const
        }),
      {
        files: { ...VPC, "elsewhere/key": "FAKESECRET1234\n" },
        renderLinks: { "link.tf": "/rb/elsewhere/key" },
      },
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    expect(Object.fromEntries(generated)).toEqual({
      "main.tf": 'name = "main"\ncidr = "10.0.0.0/16"\n',
    })
    expect(asTask(view).files).toEqual([
      { path: expect.stringMatching(/\/generated\/main\.tf$/), change: "created" },
    ])
    expect(asTask(view).log?.lines).toContainEqual({
      stream: "stderr",
      text: expect.stringMatching(/link\.tf.*symbolic link/),
      at: expect.anything(),
    })
  })

  it("refuses a rendered file a link in the repository leads into its .git, and writes nothing there", async () => {
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      '<Template id="vpc" path="templates/hook" target="worktree" repository="infra" />',
    ].join("\n\n")
    const links: Record<string, string> = {}
    const fs = fileSystemOf(
      runbook,
      {
        "templates/hook/boilerplate.yml": "variables: []\n",
        "templates/hook/x/config": "[core]\n",
      },
      links,
    )
    const [status, written] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("infra")
          const repo = `/work/${s.session}/infra`
          yield* Effect.orDie(s.fs.mkdir(`${repo}/.git`, { recursive: true }))
          links[`${repo}/x`] = `${repo}/.git`
          return [yield* s.run("vpc"), yield* s.fs.exists(`${repo}/x/config`)] as const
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

  it("refuses a rendered file whose filled name puts it in a folder named .git, and writes nothing there", async () => {
    const runbook = '<Template id="vpc" path="templates/hook" />'
    const [status, written] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          return [
            yield* s.run("vpc"),
            yield* s.fs.exists(`${generatedOf(s)}/.git/hooks/post-commit`),
          ] as const
        }),
      {
        files: {
          "templates/hook/boilerplate.yml": "variables:\n  - name: Dir\n    default: .git\n",
          "templates/hook/{{ .Dir }}/hooks/post-commit": "#!/bin/sh\n",
        },
      },
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: { _tag: "PathOutsideRoot", root: "generated", path: ".git/hooks/post-commit" },
    })
    expect(written).toBe(false)
  })

  it("refuses a rendered file that would leave its folder through a symbolic link, and writes nothing there", async () => {
    const runbook = '<Template id="vpc" path="templates/vpc" />'
    const base = fileSystemOf(runbook, { ...VPC, "templates/vpc/link.tf": "x" })
    const fs: FileSystemShape = {
      ...base,
      isContainedInReal: (file, container) =>
        file.endsWith("/link.tf") ? Effect.succeed(false) : base.isContainedInReal(file, container),
    }
    const [status, written] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          return [yield* s.run("vpc"), yield* s.fs.exists(`${generatedOf(s)}/link.tf`)] as const
        }),
      { fs },
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: { _tag: "PathOutsideRoot", root: "generated", path: "link.tf" },
    })
    expect(written).toBe(false)
  })

  it("shows a refused file's path with each sensitive value in it redacted and each plain one as it is, whichever check refuses it or the write fails", async () => {
    const SECRET = "FAKESECRET1234"
    const runbook = [
      '<Clone id="infra" url="https://example.com/infra.git" />',
      '<Template id="vpc" path="templates/dir" target="worktree" repository="infra" />',
    ].join("\n\n")
    const links: Record<string, string> = {}
    const base = fileSystemOf(
      runbook,
      {
        "templates/dir/boilerplate.yml": [
          "variables:",
          "  - name: Dir",
          "    default: x",
          "  - name: Token",
          "    sensitive: true",
          `    default: ${SECRET}`,
        ].join("\n"),
        "templates/dir/{{ .Dir }}/config": "a\n",
      },
      links,
    )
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
          const runWith = (Dir: string) => Effect.andThen(s.set("vpc", { Dir }), s.run("vpc"))
          return [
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
        path: `${dir}-<redacted>/config`,
        message: expect.stringContaining(rule),
      }),
    })
    expect(ran).toEqual([
      outside(
        "out",
        "The template's file out-<redacted>/config would be written outside the repository folder",
      ),
      outside("git", "The template's file git-<redacted>/config would be written into"),
      outside("loop", "in the place of the template's file loop-<redacted>/config."),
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

  it("shows a refused file's path a plain output fills as it is, with a sensitive output's text in it redacted", async () => {
    const SECRET = "s3cr3t-1"
    const runbook = [
      `<Publish id="account" secret="${SECRET}" />`,
      '<Mint id="mint" label="refused" marksFrom={99} />',
      '<Template id="vpc" path="templates/dir" />',
    ].join("\n\n")
    const base = fileSystemOf(runbook, {
      "templates/dir/boilerplate.yml": "variables: []\n",
      "templates/dir/{{ .outputs.mint.key }}/config": "plain\n",
      "templates/dir/token.txt": "{{ .outputs.account.token }}\n",
    })
    const fs: FileSystemShape = {
      ...base,
      isContainedInReal: (file, container) =>
        file.includes(SECRET) ? Effect.succeed(false) : base.isContainedInReal(file, container),
    }
    const ran = await withSession(
      runbook,
      (s) => Effect.andThen(Effect.all([s.run("account"), s.run("mint")]), s.run("vpc")),
      { fs },
    )
    expect(ran).toEqual({
      _tag: "Failed",
      error: expect.objectContaining({
        _tag: "PathOutsideRoot",
        root: "generated",
        path: "Mint-<redacted>/config",
        message: expect.stringContaining(
          "The template's file Mint-<redacted>/config would be written outside the generated folder",
        ),
      }),
    })
    const said = `${JSON.stringify(ran)} ${ran?._tag === "Failed" ? ran.error.message : ""}`
    expect(said).not.toContain(SECRET)
  })
})

describe("Template's Update", () => {
  const NAMED = {
    "templates/vpc/boilerplate.yml": VPC_CONFIG,
    "templates/vpc/main.tf": 'name = "{{ .VpcName }}"\n',
    "templates/vpc/{{ .Environment }}.tfvars": "env\n",
  }

  const update = (s: Session, block: string, version: NextFiles["version"]) =>
    Effect.gen(function* () {
      const target = { session: s.session, block: blockId(block) }
      const answer = yield* s.client.RunBlock({
        ...target,
        nextFilesVersion: version,
      })
      const ended = yield* s.client.WaitForBlock({ ...target, timeoutMillis: 10_000 })
      return [answer, statusOf(ended.block)] as const
    })

  it("shows, once Generate ran, the files a changed value adds, changes and removes, writes none of them, and Update writes exactly those", async () => {
    await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.run("vpc")
          const out = (file: string) => `/work/${s.session}/generated/${file}`
          expect((yield* nextFilesOf(s, "vpc")).files).toEqual([])
          yield* s.set("vpc", { VpcName: "edge", Environment: "prod" })
          const next = yield* nextFilesOf(s, "vpc", (got) => got.files.length > 0)
          expect(
            next.files.map(({ path: file, change, diff }) => [
              file,
              change,
              diff._tag === "Lines" ? diff.lines.map(({ kind, text }) => `${kind} ${text}`) : diff,
            ]),
          ).toEqual([
            ["dev.tfvars", "deleted", ["deletion env"]],
            ["main.tf", "modified", ['deletion name = "main"', 'addition name = "edge"']],
            ["prod.tfvars", "created", ["addition env"]],
          ])
          expect([
            yield* s.fs.readFile(out("main.tf")),
            yield* s.fs.exists(out("dev.tfvars")),
            yield* s.fs.exists(out("prod.tfvars")),
          ]).toEqual(['name = "main"\n', true, false])
          const [answer, status] = yield* update(s, "vpc", next.version)
          expect([answer._tag, status]).toEqual(["Started", { _tag: "Done", outcome: "success" }])
          expect([
            yield* s.fs.readFile(out("main.tf")),
            yield* s.fs.exists(out("dev.tfvars")),
            yield* s.fs.readFile(out("prod.tfvars")),
          ]).toEqual(['name = "edge"\n', false, "env\n"])
          expect(asTask(yield* s.view("vpc")).files).toEqual([
            { path: out("main.tf"), change: "modified" },
            { path: out("prod.tfvars"), change: "created" },
            { path: out("dev.tfvars"), change: "deleted" },
          ])
          expect(
            (yield* nextFilesOf(s, "vpc", (got) => got.version !== next.version)).files,
          ).toEqual([])
        }),
      { files: NAMED, settings: { autoAccept: false } },
    )
  })

  it("shows no next files while a field it needs is empty, and shows them again once it is filled", async () => {
    await withSession(
      '<Template id="t" path="templates/unit" />',
      (s) =>
        Effect.gen(function* () {
          const shown = Effect.map(
            s.client.GetSession({ session: s.session }),
            (view) => view.shown.find(({ index }) => index === 0)?.nextFiles?._tag,
          )
          const drafted = nextFilesOf(s, "t", (got) => got.files.length > 0)
          expect(yield* s.run("t")).toEqual({ _tag: "Done", outcome: "success" })
          yield* s.set("t", { Name: "api" })
          expect((yield* drafted).files).toHaveLength(1)
          yield* s.set("t", { Name: "" })
          expect(statusOf(yield* s.view("t"))._tag).toBe("Done")
          expect(yield* shown).toBeUndefined()
          expect((yield* s.view("t")).actions).not.toContain("run")
          yield* s.set("t", { Name: "api" })
          expect((yield* drafted).files).toHaveLength(1)
        }),
      {
        files: {
          "templates/unit/boilerplate.yml":
            "variables:\n  - name: Name\n    default: web\n    validations:\n      - required\n",
          "templates/unit/name.txt": "{{ .Name }}\n",
        },
        settings: { autoAccept: false },
      },
    )
  })

  it("writes the files a changed value gives at once by default, once Generate ran, and shows nothing left to accept", async () => {
    await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.run("vpc")
          const out = (file: string) => `/work/${s.session}/generated/${file}`
          const first = yield* nextFilesOf(s, "vpc")
          yield* s.set("vpc", { VpcName: "edge", Environment: "prod" })
          const after = yield* nextFilesOf(
            s,
            "vpc",
            (got) => got.version !== first.version && got.total === 0,
          )
          expect([
            after.files,
            yield* s.fs.readFile(out("main.tf")),
            yield* s.fs.exists(out("dev.tfvars")),
            yield* s.fs.readFile(out("prod.tfvars")),
          ]).toEqual([[], 'name = "edge"\n', false, "env\n"])
        }),
      { files: NAMED },
    )
  })

  it("never writes over a file a person edited after the diff was shown: Update is refused, and the diff shows the edit as what it writes over", async () => {
    await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.run("vpc")
          yield* nextFilesOf(s, "vpc")
          yield* s.set("vpc", { VpcName: "edge" })
          const shown = yield* nextFilesOf(s, "vpc", (got) => got.files.length > 0)
          const main = `/work/${s.session}/generated/main.tf`
          yield* s.fs.writeFile(main, 'name = "main"\n# mine\n')
          const [refused] = yield* update(s, "vpc", shown.version)
          expect(refused).toEqual({ _tag: "Refused", reason: { _tag: "NextFilesChanged" } })
          expect(yield* s.fs.readFile(main)).toBe('name = "main"\n# mine\n')
          const again = yield* nextFilesOf(s, "vpc", (got) => got.version !== shown.version)
          expect(again.files[0]?.diff).toEqual({
            _tag: "Lines",
            lines: [
              { kind: "deletion", text: 'name = "main"' },
              { kind: "deletion", text: "# mine" },
              { kind: "addition", text: 'name = "edge"' },
            ],
          })
          expect((yield* update(s, "vpc", again.version))[0]._tag).toBe("Started")
          expect(yield* s.fs.readFile(main)).toBe('name = "edge"\n')
        }),
      {
        files: { ...NAMED, "templates/vpc/{{ .Environment }}.tfvars": "" },
        settings: { autoAccept: false },
      },
    )
  })

  it("lists a file past `maxNextFileBytes` with no lines, as one that changes", async () => {
    const large = "x".repeat(LIMITS.maxNextFileBytes)
    await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.run("vpc")
          yield* nextFilesOf(s, "vpc")
          yield* s.set("vpc", { VpcName: "edge" })
          const next = yield* nextFilesOf(s, "vpc", (got) => got.files.length > 0)
          expect(next.files.map(({ path: file, diff }) => [file, diff._tag])).toEqual([
            ["big.txt", "TooLarge"],
            ["main.tf", "Lines"],
          ])
        }),
      {
        files: {
          "templates/vpc/boilerplate.yml": VPC_CONFIG,
          "templates/vpc/main.tf": 'name = "{{ .VpcName }}"\n',
          "templates/vpc/big.txt": `{{ .VpcName }}${large}`,
        },
        settings: { autoAccept: false },
      },
    )
  })

  it("shows an agent where the engine is and no file, refuses it GetNextFiles, and lets it Update over the files as Template wrote them", async () => {
    await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) =>
        Effect.gen(function* () {
          const target = { session: s.session, block: blockId("vpc") }
          yield* s.agent.ConfirmValues(target)
          expect((yield* s.agent.RunBlock(target))._tag).toBe("Started")
          yield* s.agent.WaitForBlock({ ...target, timeoutMillis: 10_000 })
          yield* s.agent.SetValues({ ...target, values: { VpcName: "s3cret-name" } })
          const next = yield* nextFilesOf(s, "vpc", (got) => got.files.length > 0)
          const seen = yield* s.agent.GetSession({ session: s.session })
          expect(seen.shown.find(({ index }) => index === 0)?.nextFiles).toEqual({
            _tag: "Rendered",
            version: next.version,
          })
          expect(JSON.stringify(seen)).not.toContain("s3cret-name")
          expect(yield* Effect.flip(s.agent.GetNextFiles(target))).toEqual(
            new Forbidden({ command: "GetNextFiles", origin: "agent", reason: "personOnly" }),
          )
          expect((yield* s.agent.RunBlock(target))._tag).toBe("Started")
          yield* s.agent.WaitForBlock({ ...target, timeoutMillis: 10_000 })
          expect(yield* s.fs.readFile(`/work/${s.session}/generated/main.tf`)).toBe(
            'name = "s3cret-name"\n',
          )
        }),
      { files: NAMED, settings: { agentAccess: true, confirmAgentRuns: false } },
    )
  })
})

describe("Template writes only when a person or an agent runs it", () => {
  it("renders nothing when the runbook opens, nor before it is trusted", async () => {
    const [renders, status] = await withSession(
      '<Template id="vpc" path="templates/vpc" />',
      (s) => Effect.map(s.run("vpc"), (ended) => [s.renders.length, ended] as const),
      { files: VPC, trust: false },
    )
    expect(renders).toBe(0)
    expect(status).toEqual({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] })
  })

  it("writes nothing when a session it generated in comes back, and shows a hand edit since as what Update writes over, until it runs in this one", async () => {
    const runbook = '<Template id="vpc" path="templates/vpc" />'
    const fs = fileSystemOf(runbook, VPC)
    const database = memorySessionDatabase()
    const first = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.set("vpc", { VpcName: "edge" })
          yield* s.run("vpc")
          const next = yield* nextFilesOf(s, "vpc")
          return { renders: s.renders.length, session: s.session, next: next.files }
        }),
      { fs, database },
    )
    const main = `/work/${first.session}/generated/main.tf`
    await Effect.runPromise(fs.writeFile(main, "edited by hand\n"))
    const [renders, again, ran, text] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const next = yield* nextFilesOf(s, "vpc")
          const kept = yield* s.fs.readFile(main)
          const before = s.renders.length
          yield* s.run("vpc")
          return [next, kept, s.renders.length - before, yield* s.fs.readFile(main)] as const
        }),
      { fs, database },
    )
    expect([first.renders, first.next]).toEqual([2, []])
    expect(renders.files).toEqual([
      {
        path: "main.tf",
        change: "modified",
        additions: 2,
        deletions: 1,
        diff: {
          _tag: "Lines",
          lines: [
            { kind: "deletion", text: "edited by hand" },
            { kind: "addition", text: 'name = "edge"' },
            { kind: "addition", text: 'cidr = "10.0.0.0/16"' },
          ],
        },
        edited: "changed",
      },
    ])
    expect(again).toBe("edited by hand\n")
    expect(ran).toBeGreaterThanOrEqual(1)
    expect(text).toBe('name = "edge"\ncidr = "10.0.0.0/16"\n')
  })

  it("lets an agent Update, in a session that comes back, over the files it generated as they were, and refuses it OutputChanged over a hand edit since", async () => {
    const runbook = '<Template id="vpc" path="templates/vpc" />'
    const fs = fileSystemOf(runbook, VPC)
    const database = memorySessionDatabase()
    const settings: SettingsChange = { agentAccess: true, confirmAgentRuns: false }
    const first = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.set("vpc", { VpcName: "edge" })
          yield* s.run("vpc")
          return s.session
        }),
      { fs, database, settings },
    )
    const main = `/work/${first}/generated/main.tf`
    const [untouched, edited, text] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const target = { session: s.session, block: blockId("vpc") }
          const wait = s.agent.WaitForBlock({ ...target, timeoutMillis: 10_000 })
          const update = (VpcName: string) =>
            Effect.gen(function* () {
              yield* s.agent.SetValues({ ...target, values: { VpcName } })
              yield* wait
              return yield* s.agent.RunBlock(target)
            })
          yield* s.agent.ConfirmValues(target)
          const started = yield* update("core")
          yield* wait
          yield* s.fs.writeFile(main, "edited by hand\n")
          const refused = yield* update("spoke")
          return [started, refused, yield* s.fs.readFile(main)] as const
        }),
      { fs, database, settings },
    )
    expect(untouched._tag).toBe("Started")
    expect(edited).toEqual({ _tag: "Refused", reason: { _tag: "OutputChanged" } })
    expect(text).toBe("edited by hand\n")
  })
})

describe("a value typed into a Template's own form that uses an output", () => {
  const runbook = '<Publish id="make" />\n\n<Template id="files" path="templates/files" />'
  const files = {
    "templates/files/boilerplate.yml": "variables:\n  - name: Bucket\n    default: plain\n",
    "templates/files/out.txt": "{{ .Bucket }}",
  }
  const values = { Bucket: "x-{{ .outputs.make.account }}" }
  const waiting: BlockStatus = {
    _tag: "Blocked",
    by: [{ _tag: "WaitingFor", block: blockId("make"), capability: "run" }],
  }

  it("holds the Template until the output's block has run, and then fills it in", async () => {
    const seen = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.set("files", values)
          const before = statusOf(yield* s.view("files"))
          const refused = yield* s.client.RunBlock({ session: s.session, block: blockId("files") })
          const rendered = s.renders.length
          yield* s.run("make")
          yield* s.run("files")
          const out = yield* s.fs.readFile(`/work/${s.session}/generated/out.txt`)
          return { before, refused: refused._tag, rendered, out }
        }),
      { files },
    )
    expect(seen).toEqual({ before: waiting, refused: "Refused", rendered: 0, out: "x-1234" })
  })

  it("holds an agent's run of what the agent typed", async () => {
    const seen = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const target = { session: s.session, block: blockId("files") }
          yield* s.agent.SetValues({ ...target, values })
          const ran = yield* s.agent.RunBlock(target)
          return { ran, renders: s.renders.length }
        }),
      { files, settings: { agentAccess: true, confirmAgentRuns: false } },
    )
    expect(seen).toEqual({
      ran: { _tag: "Refused", reason: waiting },
      renders: 0,
    } as typeof seen)
  })
})

describe("Template's patterns compile once for the document", () => {
  it("compiles a pattern of its config once, though the parser reads the form for its ignored settings and the session for its fields", async () => {
    const compile = spyOn(RE2JS, "compile")
    try {
      await withSession(
        '<Template id="vpc" path="templates/vpc" />',
        (s) => Effect.asVoid(s.view("vpc")),
        {
          files: {
            "templates/vpc/boilerplate.yml":
              "variables:\n  - name: VpcName\n    validations:\n      - regex(`^[a-z-]+$`)\n",
          },
        },
      )
      expect(compile.mock.calls.length).toBe(1)
    } finally {
      compile.mockRestore()
    }
  })
})

describe("a name Template writes that reads a sensitive value", () => {
  const TOKEN = ["  - name: Token", "    type: string", "    sensitive: true"]
  const KEYS = ["  - name: Keys", "    type: list", "    sensitive: true"]
  const NONE = [
    "  - name: Empty",
    "    type: list",
    "    default: []",
    "  - name: Open",
    "    type: list",
    "    default: [a]",
  ]

  const configOf = (
    variables: ReadonlyArray<string>,
    depends?: {
      readonly folder: string
      readonly url?: string
      readonly each?: string
      readonly items?: string
      readonly inherit?: false
    },
  ) =>
    [
      ...(variables.length === 0 ? ["variables: []"] : ["variables:", ...variables]),
      ...(depends === undefined
        ? []
        : [
            "dependencies:",
            "  - name: dep",
            `    template-url: "{{ templateFolder }}/../${depends.url ?? "dep"}"`,
            `    output-folder: "${depends.folder}"`,
            ...(depends.each === undefined ? [] : [`    for_each_reference: ${depends.each}`]),
            ...(depends.items === undefined ? [] : [`    for_each: ${depends.items}`]),
            ...(depends.inherit === false ? ["    dont-inherit-variables: true"] : []),
          ]),
      "",
    ].join("\n")

  const DYNAMIC_URL = "{{ templateFolder }}/../{{ .Kind }}"
  const dynamicConfig = (
    literal: string,
    kind: string,
    {
      url = DYNAMIC_URL,
      inherit = true,
    }: { readonly url?: string; readonly inherit?: boolean } = {},
  ) =>
    [
      "variables:",
      ...TOKEN,
      "  - name: Kind",
      "    type: string",
      `    default: ${kind}`,
      "dependencies:",
      "  - name: lit",
      `    template-url: "{{ templateFolder }}/../${literal}"`,
      "    output-folder: lit",
      "    dont-inherit-variables: true",
      "  - name: dyn",
      `    template-url: "${url}"`,
      "    output-folder: dyn",
      ...(inherit ? [] : ["    dont-inherit-variables: true"]),
      "",
    ].join("\n")

  interface Case {
    readonly reads?: string
    readonly variables?: ReadonlyArray<string>
    readonly named?: string
    readonly depends?: Parameters<typeof configOf>[1]
    readonly config?: string
    readonly says?: {
      readonly written: string
      readonly lookup: string
      readonly folder?: string
      readonly url?: string
    }
  }

  const DEP_OWN_SAYS = {
    written: "{{ .Token }}.txt",
    lookup: ".Token",
    folder: "templates/dep_own",
    url: DYNAMIC_URL,
  }

  const CASES: Readonly<Record<string, Case>> = {
    own_file: {
      variables: TOKEN,
      named: "{{ .Token }}.txt",
      says: { written: "{{ .Token }}.txt", lookup: ".Token" },
    },
    own_derived: {
      variables: [...TOKEN, "  - name: Shout", "    default: '{{ .Token | upper }}'"],
      named: "{{ .Shout }}.txt",
      says: { written: "{{ .Shout }}.txt", lookup: ".Shout" },
    },
    field_part: {
      reads: "cfg",
      named: "app-{{ .Token }}.txt",
      says: { written: "app-{{ .Token }}.txt", lookup: ".Token" },
    },
    derived_folder: {
      reads: "cfg",
      named: "{{ .Shout }}/inner.txt",
      says: { written: "{{ .Shout }}/inner.txt", lookup: ".Shout" },
    },
    inputs_nested: {
      reads: "cfg",
      named: "keys/deep/{{ .inputs.Token }}/a.txt",
      says: { written: "keys/deep/{{ .inputs.Token }}/a.txt", lookup: ".inputs.Token" },
    },
    output_file: {
      named: "{{ .outputs.account.token }}.txt",
      says: { written: "{{ .outputs.account.token }}.txt", lookup: ".outputs.account.token" },
    },
    own_output_folder: {
      variables: TOKEN,
      depends: { folder: "{{ .Token }}" },
      says: { written: "{{ .Token }}", lookup: ".Token" },
    },
    own_each: {
      variables: KEYS,
      depends: { folder: "{{ .__each__ }}", each: "Keys" },
      says: { written: "{{ .__each__ }}", lookup: "Keys" },
    },
    own_each_null: {
      variables: KEYS,
      depends: { folder: "{{ .__each__ }}", each: "Keys", items: "null" },
      says: { written: "{{ .__each__ }}", lookup: "Keys" },
    },
    own_each_and_items: {
      variables: KEYS,
      depends: { folder: "{{ .__each__ }}", each: "Keys", items: "[a]" },
      says: { written: "{{ .__each__ }}", lookup: "Keys" },
    },
    outer_each_no_items: {
      variables: KEYS,
      depends: { folder: "outer", url: "dep_no_items", each: "Keys" },
      says: { written: "{{ .__each__ }}", lookup: "Keys", folder: "templates/dep_no_items" },
    },
    outer_each_no_reference: {
      variables: KEYS,
      depends: { folder: "outer", url: "dep_no_reference", each: "Keys" },
      says: { written: "{{ .__each__ }}", lookup: "Keys", folder: "templates/dep_no_reference" },
    },
    outer_each_own_items: {
      variables: KEYS,
      depends: { folder: "outer", url: "dep_own_items", each: "Keys" },
    },
    outer_each_empty_list: {
      variables: [...KEYS, ...NONE],
      depends: { folder: "outer", url: "dep_empty_list", each: "Keys" },
      says: { written: "{{ .__each__ }}", lookup: "Keys", folder: "templates/dep_empty_list" },
    },
    outer_each_empty_list_and_items: {
      variables: [...KEYS, ...NONE],
      depends: { folder: "outer", url: "dep_empty_list_items", each: "Keys" },
      says: {
        written: "{{ .__each__ }}",
        lookup: "Keys",
        folder: "templates/dep_empty_list_items",
      },
    },
    outer_each_two_empty_lists: {
      variables: [...KEYS, ...NONE],
      depends: { folder: "outer", url: "dep_two_deep", each: "Keys" },
      says: { written: "{{ .__each__ }}", lookup: "Keys", folder: "templates/dep_empty_list" },
    },
    outer_each_file_under_empty_list: {
      variables: [...KEYS, ...NONE],
      depends: { folder: "outer", url: "dep_to_named_each", each: "Keys" },
      says: {
        written: "{{ .__each__ }}.txt",
        lookup: "Keys",
        folder: "templates/dep_named_each",
      },
    },
    both_lists_sensitive: {
      variables: [...KEYS, "  - name: More", "    type: list", "    sensitive: true"],
      depends: { folder: "outer", url: "dep_more", each: "Keys" },
      says: { written: "{{ .__each__ }}", lookup: "`More`", folder: "templates/dep_more" },
    },
    open_outer_empty_list: {
      variables: NONE,
      depends: { folder: "outer", url: "dep_empty_list", each: "Open" },
    },
    open_outer_sensitive_list: {
      variables: [...KEYS, ...NONE],
      depends: { folder: "outer", url: "dep_keys", each: "Open" },
      says: { written: "{{ .__each__ }}", lookup: "Keys", folder: "templates/dep_keys" },
    },
    inherited: {
      variables: TOKEN,
      depends: { folder: "inherited", url: "dep_named" },
      says: { written: "{{ .Token }}.txt", lookup: ".Token", folder: "templates/dep_named" },
    },
    content_only: { variables: TOKEN },
    plain_name: { reads: "cfg", named: "{{ .Plain }}.txt" },
    open_output: { named: "{{ .outputs.account.account }}.txt" },
    dont_inherit: {
      variables: TOKEN,
      depends: { folder: "own", url: "dep_own", inherit: false },
    },
    dynamic_url: { config: dynamicConfig("dep_own", "dep_own"), says: DEP_OWN_SAYS },
    dynamic_elsewhere: { config: dynamicConfig("dep_own", "dep"), says: DEP_OWN_SAYS },
    dynamic_open: { config: dynamicConfig("dep_plain", "dep_plain") },
    dynamic_deep: {
      config: dynamicConfig("dep_deep", "dep_deep"),
      says: {
        ...DEP_OWN_SAYS,
        written: "inner/most/{{ .Token }}.txt",
        folder: "templates/dep_deep",
      },
    },
    dynamic_dont_inherit: { config: dynamicConfig("dep_own", "dep_own", { inherit: false }) },
  }

  const loadFiles = (): Record<string, string> => {
    const files: Record<string, string> = {
      "templates/dep/boilerplate.yml": "variables: []\n",
      "templates/dep/d.txt": "d\n",
      "templates/dep_named/boilerplate.yml": "variables: []\n",
      "templates/dep_named/{{ .Token }}.txt": "named\n",
      "templates/dep_own/boilerplate.yml":
        "variables:\n  - name: Token\n    type: string\n    default: own\n",
      "templates/dep_own/{{ .Token }}.txt": "named\n",
      "templates/dep_plain/boilerplate.yml":
        "variables:\n  - name: Name\n    type: string\n    default: plain\n",
      "templates/dep_plain/{{ .Name }}.txt": "named\n",
      "templates/dep_no_items/boilerplate.yml": configOf([], {
        folder: "{{ .__each__ }}",
        items: "[]",
      }),
      "templates/dep_no_reference/boilerplate.yml": configOf([], {
        folder: "{{ .__each__ }}",
        each: '""',
      }),
      "templates/dep_own_items/boilerplate.yml": configOf([], {
        folder: "{{ .__each__ }}",
        each: '""',
        items: "[a]",
      }),
      "templates/dep_empty_list/boilerplate.yml": configOf([], {
        folder: "{{ .__each__ }}",
        each: "Empty",
      }),
      "templates/dep_empty_list_items/boilerplate.yml": configOf([], {
        folder: "{{ .__each__ }}",
        each: "Empty",
        items: "[a]",
      }),
      "templates/dep_two_deep/boilerplate.yml": configOf([], {
        folder: "inner",
        url: "dep_empty_list",
        each: "Empty",
      }),
      "templates/dep_to_named_each/boilerplate.yml": configOf([], {
        folder: "inner",
        url: "dep_named_each",
        each: "Empty",
      }),
      "templates/dep_named_each/boilerplate.yml": "variables: []\n",
      "templates/dep_named_each/{{ .__each__ }}.txt": "named\n",
      "templates/dep_more/boilerplate.yml": configOf([], {
        folder: "{{ .__each__ }}",
        each: "More",
      }),
      "templates/dep_keys/boilerplate.yml": configOf([], {
        folder: "{{ .__each__ }}",
        each: "Keys",
      }),
      "templates/dep_deep/boilerplate.yml": "variables: []\n",
      "templates/dep_deep/d.txt": "d\n",
      "templates/dep_deep/inner/most/boilerplate.yml": "variables: []\n",
      "templates/dep_deep/inner/most/{{ .Token }}.txt": "named\n",
    }
    for (const [id, { variables, named, depends, config }] of Object.entries(CASES)) {
      files[`templates/${id}/boilerplate.yml`] = config ?? configOf(variables ?? [], depends)
      files[`templates/${id}/a.txt`] = "token={{ .Token }}\n"
      if (named !== undefined) files[`templates/${id}/${named}`] = "named\n"
    }
    return files
  }

  const LOAD_RUNBOOK = [
    [
      '<Form id="cfg">',
      "```yaml",
      "- name: Token",
      "  type: string",
      "  sensitive: true",
      "- name: Shout",
      "  type: string",
      "  default: '{{ .Token | upper }}'",
      "- name: Plain",
      "  type: string",
      "```",
      "</Form>",
    ].join("\n"),
    '<Publish id="account" />',
    ...Object.entries(CASES).map(
      ([id, { reads }]) =>
        `<Template id="${id}" path="templates/${id}"${reads === undefined ? "" : ` inputsId="${reads}"`} />`,
    ),
  ].join("\n\n")

  it("is a configuration error at load that names the name as written, its template, the value it reads and that it is sensitive, for each source and place, and no error where no name reads one", async () => {
    const errors = await withSession(LOAD_RUNBOOK, (s) => Effect.succeed(errorsOf(s.blocks)), {
      files: loadFiles(),
    })
    const found = new Map(errors as ReadonlyArray<[string, ReadonlyArray<[string, string]>]>)
    expect(
      Object.entries(CASES).map(([id, { says }]) => {
        const listed = found.get(id) ?? []
        return {
          id,
          codes: listed.map(([code]) => code),
          missing:
            says === undefined
              ? []
              : [
                  says.written,
                  says.folder ?? `templates/${id}`,
                  says.lookup,
                  "sensitive",
                  ...(says.url === undefined ? [] : [says.url]),
                ].filter((part) => !listed.some(([, message]) => message.includes(part))),
        }
      }),
    ).toEqual(
      Object.entries(CASES).map(([id, { says }]) => ({
        id,
        codes: says === undefined ? [] : ["badProp"],
        missing: [],
      })),
    )
    expect(found.size).toBe(Object.values(CASES).filter(({ says }) => says !== undefined).length)
  })

  it("says once, of a name under an empty for_each_reference list, that it reads the item of the sensitive list around it, without its value, and nothing of the same template over a list that isn't sensitive", async () => {
    const files = (sensitive: boolean) => ({
      "templates/t/boilerplate.yml": configOf(
        [...KEYS.slice(0, sensitive ? 3 : 2), "    default: [s3cr3t]", ...NONE],
        { folder: "sub", url: "dep_empty_list", each: "Keys" },
      ),
      "templates/dep_empty_list/boilerplate.yml": configOf([], {
        folder: "{{ .__each__ }}",
        each: "Empty",
      }),
      "templates/dep/boilerplate.yml": "variables: []\n",
    })
    const shown = (sensitive: boolean) =>
      withSession(
        '<Template id="t" path="templates/t" />',
        (s) =>
          Effect.succeed({
            errors: s.blocks.flatMap((block) =>
              block._tag === "Misconfigured" ? block.errors.map(({ message }) => message) : [],
            ),
            warnings: s.warnings,
          }),
        { files: files(sensitive) },
      )
    const [hidden, open] = [await shown(true), await shown(false)]
    expect(hidden.errors).toEqual([
      "When `Empty` is empty, the name `{{ .__each__ }}` in `templates/dep_empty_list/boilerplate.yml` reads `.__each__`, each item of `Keys`, which is sensitive. A file's or folder's name is shown wherever its files are listed, so it can't hold a secret. Name it from a value that isn't sensitive.",
    ])
    expect(JSON.stringify([hidden, open])).not.toContain("s3cr3t")
    expect([open.errors, open.warnings]).toEqual([[], []])
  })

  const under = (...dependencies: ReadonlyArray<ReadonlyArray<string>>) =>
    [
      "variables:",
      "  - name: Empty",
      "    type: list",
      "    default: []",
      "  - name: Open",
      "    type: list",
      "    default: []",
      "dependencies:",
      ...dependencies.flatMap(([url, folder, ...repeats], i) => [
        `  - name: d${i}`,
        `    template-url: "{{ templateFolder }}/../${url}"`,
        `    output-folder: "${folder}"`,
        ...repeats.map((line) => `    ${line}`),
      ]),
      "",
    ].join("\n")

  const ITEM = "{{ .__each__ }}"
  const EMPTY = "for_each_reference: Empty"
  const NAMED = "`{{ .__each__ }}` in `templates/child/boilerplate.yml`"
  const sensitiveItem = (name: string, when?: string) =>
    `${when === undefined ? "The name" : `When ${when} empty, the name`} ${name} reads \`.__each__\`, each item of \`Keys\`, which is sensitive. A file's or folder's name is shown wherever its files are listed, so it can't hold a secret. Name it from a value that isn't sensitive.`

  it.each([
    ["an empty list", [under(["leaf", ITEM, EMPTY])], sensitiveItem(NAMED, "`Empty` is")],
    [
      "an empty list beside a for_each with items",
      [under(["leaf", ITEM, EMPTY, "for_each: [a]"])],
      sensitiveItem(NAMED, "`Empty` is"),
    ],
    [
      "two empty lists, one inside the other",
      [under(["next", "n", EMPTY]), under(["leaf", ITEM, "for_each_reference: Open"])],
      sensitiveItem(
        "`{{ .__each__ }}` in `templates/next/boilerplate.yml`",
        "`Empty` and `Open` are",
      ),
    ],
    [
      "one list, empty at two depths",
      [under(["next", "n", EMPTY]), under(["leaf", ITEM, EMPTY])],
      sensitiveItem("`{{ .__each__ }}` in `templates/next/boilerplate.yml`", "`Empty` is"),
    ],
    [
      "a file's name under an empty list",
      [under(["leaf_named", "n", EMPTY])],
      sensitiveItem("`{{ .__each__ }}.txt` in `templates/leaf_named`", "`Empty` is"),
    ],
    ["no list", [under(["leaf", ITEM])], sensitiveItem(NAMED)],
    ["an empty for_each", [under(["leaf", ITEM, "for_each: []"])], sensitiveItem(NAMED)],
    [
      "an empty for_each_reference",
      [under(["leaf", ITEM, 'for_each_reference: ""'])],
      sensitiveItem(NAMED),
    ],
    [
      "the same folder written by a dependency with no list, after one with a list",
      [under(["leaf", ITEM, EMPTY], ["leaf", ITEM])],
      sensitiveItem(NAMED),
    ],
    [
      "the same file rendered by a dependency with no list, after one with a list",
      [under(["leaf_named", "a", EMPTY], ["leaf_named", "b"])],
      sensitiveItem("`{{ .__each__ }}.txt` in `templates/leaf_named`"),
    ],
  ])(
    "says which lists must be empty for a name to read the item of the list around it: %s",
    async (_shape, [child, next], message) => {
      const files = {
        "templates/t/boilerplate.yml": configOf(KEYS, {
          folder: "sub",
          url: "child",
          each: "Keys",
        }),
        "templates/child/boilerplate.yml": child!,
        "templates/next/boilerplate.yml": next ?? "variables: []\n",
        "templates/leaf/boilerplate.yml": "variables: []\n",
        "templates/leaf_named/boilerplate.yml": "variables: []\n",
        "templates/leaf_named/{{ .__each__ }}.txt": "named\n",
      }
      const errors = await withSession(
        '<Template id="t" path="templates/t" />',
        (s) => Effect.succeed(errorsOf(s.blocks)),
        { files },
      )
      expect(
        (errors as ReadonlyArray<[string, ReadonlyArray<[string, string]>]>).flatMap(([, listed]) =>
          listed.map(([, said]) => said),
        ),
      ).toEqual([message])
    },
  )

  const manyFolders = (folders: number, around: number) => {
    const lists = Array.from({ length: around }, (_, i) => `Around${i}`)
    const dependency = (name: string, url: string, list: string) => [
      `  - name: ${name}`,
      `    template-url: "{{ templateFolder }}/../${url}"`,
      `    output-folder: ${name}`,
      `    for_each_reference: ${list}`,
    ]
    return new Map([
      [
        "t/boilerplate.yml",
        ["dependencies:", ...lists.flatMap((list) => dependency(list, "mid", list))].join("\n"),
      ],
      [
        "mid/boilerplate.yml",
        [
          "dependencies:",
          ...Array.from({ length: folders }, (_, i) => dependency(`f${i}`, `f${i}`, "Own")).flat(),
        ].join("\n"),
      ],
      ...Array.from({ length: folders }, (_, i): [string, string] => [
        `f${i}/boilerplate.yml`,
        "variables: []\n",
      ]),
    ])
  }

  it("doesn't count what an empty list adds against the number of template folders it checks", () => {
    expect(Result.isSuccess(nameLookups("t", manyFolders(400, 2)))).toBe(true)
  })

  it("doesn't count what is under a folder an empty list adds either", () => {
    const texts = new Map(manyFolders(400, 2))
    for (const [file, text] of manyFolders(400, 0))
      if (file.startsWith("f")) {
        texts.set(
          file,
          `dependencies:\n  - name: under\n    template-url: "{{ templateFolder }}/../under-${path.dirname(file)}"\n    output-folder: under\n`,
        )
        texts.set(`under-${file}`, text)
      }
    expect(Result.isSuccess(nameLookups("t", texts))).toBe(true)
  })

  it("stops, however many items of the lists around it could reach a folder through empty lists", () => {
    expect(Result.isFailure(nameLookups("t", manyFolders(450, 25)))).toBe(true)
  }, 30_000)

  it("quotes a name that reads a sensitive value, and the folder it is in, marked and cut, however they are written", async () => {
    const hidden = `${String.fromCodePoint(0x202e)}a${String.fromCodePoint(0x200b)}b\nc\td`
    const folder = `templates/t${hidden}${"y".repeat(1_500)}`
    const names = [
      `{{ .Token }}${hidden}${"x".repeat(3_000)}.txt`,
      `${hidden}${"z".repeat(3_000)}/{{ .Token }}`,
    ]
    const messages = await withSession(
      `<Template id="t" path="${folder}" />`,
      (s) =>
        Effect.succeed(
          s.blocks.flatMap((block) =>
            block._tag === "Misconfigured" ? block.errors.map((error) => error.message) : [],
          ),
        ),
      {
        files: {
          [`${folder}/boilerplate.yml`]: configOf(TOKEN),
          ...Object.fromEntries(names.map((name) => [`${folder}/${name}`, "named\n"])),
        },
      },
    )
    expect(messages.length).toBeGreaterThan(0)
    expect(
      messages.map((message) => ({
        long: message.length > 2_000,
        invisible: INVISIBLE_CHARACTER.test(message),
        breaks: /[\n\r\t]/.test(message),
        reads: message.includes(".Token") && message.includes("sensitive"),
      })),
    ).toEqual(messages.map(() => ({ long: false, invisible: false, breaks: false, reads: true })))
  })

  it("quotes a dynamic template-url that could reach a name reading a sensitive value marked and cut, however it is written", async () => {
    const url = `${DYNAMIC_URL}\\u202ea\\u200bb\\nc\\td${"u".repeat(3_000)}`
    const messages = await withSession(
      '<Template id="t" path="templates/t" />',
      (s) =>
        Effect.succeed(
          s.blocks.flatMap((block) =>
            block._tag === "Misconfigured" ? block.errors.map((error) => error.message) : [],
          ),
        ),
      {
        files: {
          ...loadFiles(),
          "templates/t/boilerplate.yml": dynamicConfig("dep_own", "dep_own", { url }),
        },
      },
    )
    expect(messages.length).toBeGreaterThan(0)
    expect(
      messages.map((message) => ({
        long: message.length > 2_000,
        invisible: INVISIBLE_CHARACTER.test(message),
        breaks: /[\n\r\t]/.test(message),
        reads: [DYNAMIC_URL, ".Token", "sensitive"].every((part) => message.includes(part)),
      })),
    ).toEqual(messages.map(() => ({ long: false, invisible: false, breaks: false, reads: true })))
  })

  it("refuses to run a Template whose dynamic template-url could write a name that reads a sensitive value, and renders one whose reachable names read none", async () => {
    const seen = await withSession(
      ["dynamic_url", "dynamic_open"]
        .map((id) => `<Template id="${id}" path="templates/${id}" />`)
        .join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const refused = yield* s.client.RunBlock({
            session: s.session,
            block: blockId("dynamic_url"),
          })
          yield* s.set("dynamic_open", { Token: "open-token" })
          const ended = yield* s.run("dynamic_open")
          const rendered = s.renders.map(({ templateDir }) => path.posix.basename(templateDir))
          return { refused, ended, rendered: [...new Set(rendered)] }
        }),
      { files: loadFiles() },
    )
    expect(seen).toEqual({
      refused: { _tag: "Refused", reason: { _tag: "Misconfigured" } },
      ended: { _tag: "Done", outcome: "success" },
      rendered: ["dynamic_open"],
    })
  })

  const RUN_FILES = (named: string | undefined, depends?: Parameters<typeof configOf>[1]) => ({
    "templates/dep/boilerplate.yml": "variables: []\n",
    "templates/dep/d.txt": "d\n",
    "templates/t/boilerplate.yml": configOf([], depends),
    "templates/t/a.txt": "plain\n",
    ...(named === undefined ? {} : { [`templates/t/${named}`]: "named\n" }),
  })

  const runMarked = (label: string, marksFrom: number) =>
    [
      `<Mint id="mint" label="${label}" marksFrom={${marksFrom}} />`,
      '<Template id="t" path="templates/t" />',
    ].join("\n\n")

  it("fails its run before anything renders when an output a script marks sensitive fills a file's name or a dependency's folder, naming the lookup and never the value", async () => {
    const shapes = {
      file: { named: "{{ .outputs.mint.key }}.txt", written: "{{ .outputs.mint.key }}.txt" },
      outputFolder: {
        depends: { folder: "{{ .outputs.mint.key }}" },
        written: "{{ .outputs.mint.key }}",
      },
    } as const
    for (const [shape, { written, ...made }] of Object.entries(shapes)) {
      const seen = await withSession(
        runMarked(`run-${shape}`, 1),
        (s) =>
          Effect.gen(function* () {
            expect(yield* s.run("mint")).toEqual({ _tag: "Done", outcome: "success" })
            const ended = yield* s.run("t")
            const out = `/work/${s.session}/generated`
            return {
              ended,
              renders: s.renders.length,
              wrote: yield* s.fs.exists(`${out}/a.txt`),
              agent: JSON.stringify(
                yield* s.agent.GetBlock({ session: s.session, block: blockId("t") }),
              ),
            }
          }),
        {
          files: RUN_FILES(
            "named" in made ? made.named : undefined,
            "depends" in made ? made.depends : undefined,
          ),
          settings: { agentAccess: true, confirmAgentRuns: false },
        },
      )
      const message = seen.ended?._tag === "Failed" ? seen.ended.error.message : ""
      expect({
        shape,
        status: seen.ended?._tag,
        renders: seen.renders,
        wrote: seen.wrote,
        missing: [written, "templates/t", ".outputs.mint.key", "sensitive"].filter(
          (part) => !message.includes(part),
        ),
        leaks: [message, seen.agent].some((text) => text.includes("Mint-s3cr3t")),
      }).toEqual({ shape, status: "Failed", renders: 0, wrote: false, missing: [], leaks: false })
    }
  })

  it("fails the next files' preview, never showing the value, once an output it read before is marked sensitive", async () => {
    const seen = await withSession(
      runMarked("preview", 2),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("mint")
          const generated = yield* s.run("t")
          const before = s.renders.length
          yield* s.run("mint")
          const at = s.blocks.findIndex(({ id }) => id === "t")
          let shown: unknown
          for (let tries = 0; tries < 2000; tries++) {
            const view = yield* s.client.GetSession({ session: s.session })
            shown = view.shown.find((one) => one.index === at)?.nextFiles
            if (shown !== undefined && (shown as { _tag: string })._tag === "Failed") break
            yield* Effect.sleep("1 millis")
          }
          return { generated, shown, renders: s.renders.length - before }
        }),
      { files: RUN_FILES("{{ .outputs.mint.key }}.txt") },
    )
    const message =
      typeof seen.shown === "object" && seen.shown !== null && "message" in seen.shown
        ? String(seen.shown.message)
        : ""
    expect({
      generated: seen.generated,
      tag: (seen.shown as { _tag?: string } | undefined)?._tag,
      renders: seen.renders,
      missing: [".outputs.mint.key", "sensitive"].filter((part) => !message.includes(part)),
      leaks: message.includes("Mint-s3cr3t"),
    }).toEqual({
      generated: { _tag: "Done", outcome: "success" },
      tag: "Failed",
      renders: 0,
      missing: [],
      leaks: false,
    })
  }, 30_000)

  it("renders a name an output fills that no script marks sensitive", async () => {
    const seen = await withSession(
      runMarked("open", 99),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("mint")
          const ended = yield* s.run("t")
          return { ended, wrote: yield* s.fs.exists(`/work/${s.session}/generated/open-1.txt`) }
        }),
      { files: RUN_FILES("{{ .outputs.mint.open }}.txt") },
    )
    expect(seen).toEqual({ ended: { _tag: "Done", outcome: "success" }, wrote: true })
  })
})

describe("a Template whose dynamic template-urls could render more folders than Runbooks checks", () => {
  const CHECKS_EVERY = "can't check every name"
  const opened = (files: Record<string, string>, before = "") =>
    withSession(
      `${before}<Template id="app" path="${DYNAMIC_TEMPLATE}" />`,
      (s) =>
        Effect.gen(function* () {
          const errors = s.blocks.flatMap((block) =>
            block._tag === "Misconfigured"
              ? block.errors.map(({ code, message }) => ({ code, message }))
              : [],
          )
          const started = yield* s.client.RunBlock({ session: s.session, block: blockId("app") })
          const ended =
            started._tag === "Started"
              ? statusOf(
                  (yield* s.client.WaitForBlock({
                    session: s.session,
                    block: blockId("app"),
                    timeoutMillis: 10_000,
                  })).block,
                )
              : undefined
          return { errors, started: started._tag, ended, renders: s.renders.length }
        }),
      { files },
    )

  it("is a configuration error at load saying Runbooks can't check every name, and its run is refused with nothing rendered, when a value it reads is sensitive, and loads and renders when none is", async () => {
    const sensitive = await opened(dynamicTemplateFolders(400))
    const plain = await opened(dynamicTemplateFolders(400, { sensitive: false }))
    expect({
      codes: sensitive.errors.map(({ code }) => code),
      says: sensitive.errors.map(({ message }) => message.includes(CHECKS_EVERY)),
      leaks: JSON.stringify(sensitive.errors).includes(DYNAMIC_SECRET),
      started: sensitive.started,
      renders: sensitive.renders,
      plain: { ...plain, renders: plain.renders > 0 },
    }).toEqual({
      codes: ["badProp"],
      says: [true],
      leaks: false,
      started: "Refused",
      renders: 0,
      plain: {
        errors: [],
        started: "Started",
        ended: { _tag: "Done", outcome: "success" },
        renders: true,
      },
    })
  }, 30_000)

  it("names the sensitive name a dynamic template-url could write when its folders are few enough to check, and renders the same template when no value it reads is sensitive", async () => {
    const named = await opened(dynamicTemplateFolders(10))
    const plain = await opened(dynamicTemplateFolders(10, { sensitive: false }))
    expect({
      codes: named.errors.map(({ code }) => code),
      missing: [
        "{{ .__each__ }}.txt",
        `${DYNAMIC_TEMPLATE}/subs/zzzz`,
        "Secrets",
        "sensitive",
        "{{ templateFolder }}/subs/{{ .Kind }}",
      ].filter((part) => !named.errors.some(({ message }) => message.includes(part))),
      checksEvery: named.errors.some(({ message }) => message.includes(CHECKS_EVERY)),
      started: named.started,
      renders: named.renders,
      plain: { ...plain, renders: plain.renders > 0 },
    }).toEqual({
      codes: ["badProp"],
      missing: [],
      checksEvery: false,
      started: "Refused",
      renders: 0,
      plain: {
        errors: [],
        started: "Started",
        ended: { _tag: "Done", outcome: "success" },
        renders: true,
      },
    })
  })

  it("is a configuration error at load when another block declares a sensitive output, though no value the template's own form holds is", async () => {
    const seen = await opened(
      dynamicTemplateFolders(400, { sensitive: false }),
      '<Publish id="account" />\n\n',
    )
    expect({
      codes: seen.errors.map(({ code }) => code),
      says: seen.errors.map(({ message }) => message.includes(CHECKS_EVERY)),
      started: seen.started,
      renders: seen.renders,
    }).toEqual({ codes: ["badProp"], says: [true], started: "Refused", renders: 0 })
  }, 30_000)

  it("loads when nothing is declared sensitive, and fails its run before anything renders once a script marks an output sensitive, never showing the value, and renders when no script marks one", async () => {
    const run = (label: string, marksFrom: number) =>
      withSession(
        [
          `<Mint id="mint" label="${label}" marksFrom={${marksFrom}} />`,
          `<Template id="app" path="${DYNAMIC_TEMPLATE}" />`,
        ].join("\n\n"),
        (s) =>
          Effect.gen(function* () {
            const errors = errorsOf(s.blocks)
            const minted = yield* s.run("mint")
            const ended = yield* s.run("app")
            return {
              errors,
              minted,
              ended: ended?._tag,
              message: ended?._tag === "Failed" ? ended.error.message : "",
              renders: s.renders.length,
            }
          }),
        {
          files: dynamicTemplateFolders(400, {
            sensitive: false,
            text: "{{ .outputs.mint.key }}\n",
          }),
        },
      )
    const marked = await run("limit-marked", 1)
    const open = await run("limit-open", 99)
    expect({
      errors: marked.errors,
      minted: marked.minted,
      ended: marked.ended,
      says: marked.message.includes(CHECKS_EVERY),
      leaks: marked.message.includes("Mint-s3cr3t"),
      renders: marked.renders,
      open: { errors: open.errors, ended: open.ended, renders: open.renders > 0 },
    }).toEqual({
      errors: [],
      minted: { _tag: "Done", outcome: "success" },
      ended: "Failed",
      says: true,
      leaks: false,
      renders: 0,
      open: { errors: [], ended: "Done", renders: true },
    })
  }, 30_000)
})

describe("a Template that takes files from outside the runbook's folder", () => {
  const CLONE = '<Cloner id="clone-catalog" />'
  const AT = "{{ .outputs.clone_catalog.clone_path }}"
  const WHY =
    "which is in the repository <Cloner id=\"clone-catalog\"> makes. A block may use only the files that are in the runbook's folder when it opens, the ones a person trusts. Copy it into the runbook's folder, and"

  const errorsOn = (blocks: string, files: Record<string, string> = {}) =>
    withSession(
      `${CLONE}\n\n${blocks}`,
      (s) =>
        Effect.succeed(
          s.blocks.flatMap((block) => (block._tag === "Misconfigured" ? block.errors : [])),
        ),
      { files },
    )

  const dependency = (url: string, more = "") =>
    `${dependingOn(url)}\n${more}`.replace("name: d0", "name: s")

  const refused = (url: string) =>
    `The dependency "s" comes from ${url}, ${WHY} set \`template-url\` to its path from this file's folder, such as ../shared.`

  it.each([
    ["the template's own dependency", "templates/t", `${AT}/shared`, ""],
    ["one its skip skips", "templates/t", `${AT}/shared`, '    skip: "true"\n'],
    ["one from {{ templateFolder }}", "templates/t", `{{ templateFolder }}/${AT}`, ""],
    [
      "one that reads another output first",
      "templates/t",
      `./{{ .outputs.clone_catalog.repo_name }}/${AT}`,
      "",
    ],
    ["a dependency of a dependency", "templates/shared", `${AT}/shared`, ""],
  ])("refuses, at its template-url, %s", async (_name, folder, url, more) => {
    const errors = await errorsOn('<Template id="live" path="templates/t" />', {
      "templates/t/boilerplate.yml": dependency("../shared"),
      "templates/shared/boilerplate.yml": "variables: []\n",
      [`${folder}/boilerplate.yml`]: dependency(url, more),
    })
    expect(
      errors.map((e) => [e.code, e.location.file, e.location.span.start, e.message, e.suggestion]),
    ).toEqual([
      ["badFile", `/rb/${folder}/boilerplate.yml`, { line: 4, column: 5 }, refused(url), undefined],
    ])
  })

  it.each(["1_000.5", "2001-12-14T10:00:00Z"])(
    "refuses an unquoted template-url that Boilerplate reads as no text, %s",
    async (url) => {
      const errors = await errorsOn('<Template id="live" path="templates/t" />', {
        "templates/t/boilerplate.yml": `dependencies:\n  - name: s\n    template-url: ${url}\n    output-folder: d\n`,
      })
      expect(errors.map((e) => [e.code, e.location.span.start.line, e.message])).toEqual([
        [
          "badProp",
          3,
          `The YAML in templates/t/boilerplate.yml isn't valid: the \`template-url\` of the dependency "s" must be text, not \`${url}\`: write it in quotes, as "${url}".`,
        ],
      ])
    },
  )

  it("refuses a dependency a merge key gives, where it is written", async () => {
    const errors = await errorsOn('<Template id="live" path="templates/t" />', {
      "templates/t/boilerplate.yml": `x: &b\n  dependencies:\n    - name: s\n      template-url: "${AT}/shared"\n      output-folder: d\n<<: *b\n`,
    })
    expect(errors.map((e) => [e.code, e.location.span.start.line, e.message])).toEqual([
      ["badFile", 4, refused(`${AT}/shared`)],
    ])
  })

  it("refuses a boilerplate.yml with a line only Boilerplate ends, at that line", async () => {
    const errors = await errorsOn('<Template id="live" path="templates/t" />', {
      "templates/t/boilerplate.yml": `variables: []\n# note\u2028dependencies: [{name: s, template-url: "${AT}/shared", output-folder: d}]\n`,
    })
    expect(errors.map((e) => [e.code, e.location.span.start.line, e.message])).toEqual([
      [
        "badProp",
        2,
        "The YAML in templates/t/boilerplate.yml isn't valid: It holds the character U+2028, which ends a line for Boilerplate and not for Runbooks: take it out, or write it as `\\u2028` in double quotes.",
      ],
    ])
  })

  it("says which clone a dependency with no name reads", async () => {
    const errors = await errorsOn('<Template id="live" path="templates/t" />', {
      "templates/t/boilerplate.yml": `dependencies:\n  - template-url: "${AT}/shared"\n    output-folder: d\n`,
    })
    const clone = errors.filter(({ code }) => code === "badFile")
    expect(clone.map(({ message }) => message)).toEqual([
      `A dependency comes from ${AT}/shared, ${WHY} set \`template-url\` to its path from this file's folder, such as ../shared.`,
    ])
  })

  it.each([
    ["Template", `<Template id="vpc" path="${AT}/templates/vpc" />`],
    ["Run", `<Run id="vpc" path="${AT}/templates/vpc" />`],
  ])("says to copy what the path of a %s names", async (tag, block) => {
    const errors = await errorsOn(block)
    expect(errors.map((e) => [e.code, e.message])).toEqual([
      [
        "badFile",
        `\`path\` on <${tag} id="vpc"> names ${AT}/templates/vpc, ${WHY} set \`path\` to its path there.`,
      ],
    ])
  })

  it.each([
    [
      "{{ .outputs.clone_catalog.repo_name }}/x.sh",
      "which holds a `{{ }}`. Runbooks reads the files a block names when the runbook opens, before any value is known: name the file as it is.",
    ],
    ["scripts/gone.sh", "which doesn't exist. The path is relative to the runbook's folder."],
  ])("says of the path %s only what it can know", async (named, why) => {
    const errors = await errorsOn(`<Run id="named" path="${named}" />`)
    expect(errors.map((e) => e.message)).toEqual([
      `\`path\` on <Run id="named"> names ${named}, ${why}`,
    ])
  })

  const OUTSIDE =
    "A block may use only the files that are in the runbook's folder when it opens, the ones a person trusts. Copy it into the runbook's folder, and set `template-url` to its path from this file's folder, such as ../shared"
  const WEB = 'which Boilerplate may fetch from the web, since a name in it holds a "." or a ":"'
  const NO_DOTS = `, where no folder's name holds a "." or a ":"`

  it.each(
    [
      ["on the web", "git::https://github.com/org/repo//shared", WEB, NO_DOTS],
      ["on a host with no scheme", "github.com/org/repo", WEB, NO_DOTS],
      ["on a host, with a value", "github.com/{{ .Org }}/repo", WEB, NO_DOTS],
      ["a folder's name with a dot", "../shared.v2", WEB, NO_DOTS],
      ["an absolute path", "/opt/templates/shared", "an absolute path", ""],
      ["in the output folder", "{{ outputFolder }}/shared", "which is in the output folder", ""],
    ].flatMap(([name, url, why, where]) =>
      ["templates/t", "templates/shared"].map(
        (folder) => [name!, folder, url!, `${why}. ${OUTSIDE}${where}.`] as const,
      ),
    ),
  )("refuses a template-url %s, in %s", async (_name, folder, url, why) => {
    const errors = await errorsOn('<Template id="live" path="templates/t" />', {
      "templates/t/boilerplate.yml": dependency("../shared"),
      "templates/shared/boilerplate.yml": "variables: []\n",
      [`${folder}/boilerplate.yml`]: dependency(url),
    })
    expect(
      errors.map((e) => [e.code, e.location.file, e.location.span.start, e.message, e.suggestion]),
    ).toEqual([
      [
        "badFile",
        `/rb/${folder}/boilerplate.yml`,
        { line: 4, column: 5 },
        `The dependency "s" comes from ${url}, ${why}`,
        undefined,
      ],
    ])
  })

  it("lists a repository no block gives beside a wrong prop", async () => {
    const errors = await errorsOn(
      '<Template id="live" path="templates/t" target="elsewhere" repository="gone" />',
      { "templates/t/boilerplate.yml": "variables: []\n" },
    )
    expect(errors.map((e) => [e.code, e.location.prop])).toEqual([
      ["badProp", "target"],
      ["missingReference", "repository"],
    ])
  })

  it.each([
    ["into a clone", `${AT}/shared`],
    ["on the web", "github.com/org/repo"],
  ])("lists a template-url %s beside a wrong prop", async (_name, url) => {
    const errors = await errorsOn('<Template id="live" path="templates/t" target="elsewhere" />', {
      "templates/t/boilerplate.yml": dependency(url),
    })
    expect(errors.map((e) => [e.code, e.location.file])).toEqual([
      ["badProp", RUNBOOK],
      ["badFile", "/rb/templates/t/boilerplate.yml"],
    ])
  })

  it.each([
    [
      "on the web",
      "git::https://bot:Kx7aq2ZpkW9mR3tY@github.com/org/repo//t?sshkey=c2VjcmV0S2V5",
      "git::https://<redacted>@github.com/org/repo//t?sshkey=<redacted>",
    ],
    [
      "that reads a clone too",
      `git::https://bot:Kx7aq2ZpkW9mR3tY@github.com/${AT}?sshkey=c2VjcmV0S2V5`,
      `git::https://<redacted>@github.com/${AT}?sshkey=<redacted>`,
    ],
  ])("shows no credential of an address %s", async (_name, url, shown) => {
    const errors = await errorsOn('<Template id="live" path="templates/t" />', {
      "templates/t/boilerplate.yml": dependency(url),
    })
    const said = JSON.stringify(errors)
    expect(errors.map((e) => e.message.split(", which")[0])).toEqual([
      `The dependency "s" comes from ${shown}`,
    ])
    expect(said).not.toContain("Kx7aq2Zp")
    expect(said).not.toContain("c2VjcmV0")
  })

  it.each([
    ["a folder beside the template's", "../shared"],
    ["one from {{ templateFolder }}", "{{ templateFolder }}/../shared"],
    ["a value, then a folder", "{{ .Name }}/shared"],
    ["a folder, then a value", "../{{ .Name }}"],
    ["a value that may make its name `..`", ".{{ .Name }}/shared"],
    ["a form's value", "./{{ .Name }}"],
    ["the repository's name", "../{{ .outputs.clone_catalog.repo_name }}"],
    ["a Command's output", "{{ .outputs.where.dir }}"],
    ["a Command's output of the same name", "{{ .outputs.where.clone_path }}"],
  ])("loads a template-url with %s, which may name a folder of the runbook", async (_name, url) => {
    const errors = await errorsOn(
      '<Run id="where" command="pwd" outputs={["dir", "clone_path"]} />\n\n<Template id="live" path="templates/t" />',
      {
        "templates/t/boilerplate.yml": dependency(url),
        "templates/shared/boilerplate.yml": "variables: []\n",
      },
    )
    expect(errors).toEqual([])
  })

  it.each([
    [
      "a flow map",
      `dependencies: [{ name: s, template-url: "${AT}/x", output-folder: d }]\n`,
      { line: 1, column: 27 },
    ],
    [
      "an alias, at the key that names it",
      `at: &at "${AT}/x"\ndependencies:\n  - name: s\n    template-url: *at\n    output-folder: d\n`,
      { line: 4, column: 5 },
    ],
    [
      "a second entry, with CRLF line ends after a byte order mark",
      `${String.fromCodePoint(0xfeff)}dependencies:\r\n  - name: r\r\n    template-url: ../shared\r\n    output-folder: r\r\n  - name: s\r\n    output-folder: d\r\n    template-url: "${AT}/x"\r\n`,
      { line: 7, column: 5 },
    ],
  ])("says where the template-url is, in %s", async (_name, config, start) => {
    const errors = await errorsOn('<Template id="live" path="templates/t" />', {
      "templates/t/boilerplate.yml": config,
      "templates/shared/boilerplate.yml": "variables: []\n",
    })
    expect(errors.map((e) => [e.message, e.location.span.start])).toEqual([
      [refused(`${AT}/x`), start],
    ])
  })

  it("names the clone each template-url reads, when the page has two", async () => {
    const errors = await errorsOn(
      '<Cloner id="other_repo" />\n\n<Template id="live" path="templates/t" />',
      {
        "templates/t/boilerplate.yml": dependingOn(
          `${AT}/x`,
          "{{ .outputs.other_repo.clone_path }}/y",
        ),
      },
    )
    expect(
      errors.map((e) => [e.location.span.start.line, /<Cloner id="[^"]*">/.exec(e.message)?.[0]]),
    ).toEqual([
      [4, '<Cloner id="clone-catalog">'],
      [7, '<Cloner id="other_repo">'],
    ])
  })
})
