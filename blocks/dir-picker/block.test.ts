import { describe, expect, it } from "bun:test"
import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { ConfigError } from "@runbooks/core/document/configError"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type {
  DocumentBlock,
  EngineClient,
  FieldView,
  FolderView,
  SessionId,
  ShownView,
} from "@runbooks/core/protocol"
import { RELATIVE_NO_UP_PATTERN } from "@runbooks/core/relative-path"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { dirPicker } from "./block.ts"

// DirPicker through the engine, as a client drives it: the real parser and
// the real session, over an in-memory file system. A toy task, `Show`,
// stands in for a block that reads `PATH`: its instruction shows the
// output's value. The toy registry's `Clone` makes a repository, as
// GitClone does.

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const show = defineTask({
  name: "Show",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ text: Schema.String }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: [],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: (_p, reads) => [
    {
      kind: "text",
      markdown: Array.from(reads.outputs, ([block, outputs]) =>
        Array.from(outputs, ([key, value]) => `${block}.${key}=${Redacted.value(value)}`).join(),
      ).join(),
    },
  ],
})

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly blocks: ReadonlyArray<DocumentBlock>
  readonly set: (block: string, path: string) => Effect.Effect<void, unknown>
  readonly submit: (block: string) => Effect.Effect<unknown, unknown>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly status: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly fields: (block: string) => Effect.Effect<ReadonlyArray<FieldView>, unknown>
  /** Each output `block` publishes, by name, with its value. */
  readonly outputs: (block: string) => Effect.Effect<Record<string, unknown>, unknown>
  /** What the reader `block` shows of the outputs it reads. */
  readonly shown: (block: string) => Effect.Effect<string | undefined, unknown>
  /** What the block at `index` shows filled, when it shows any (`SessionView.shown`). */
  readonly filled: (index: number) => Effect.Effect<ShownView | undefined, unknown>
  /** The form's folders once they are listed for `path`. */
  readonly listed: (block: string, path: string) => Effect.Effect<FolderView, unknown>
  /** Writes a file in the session's file system, as a run would. */
  readonly write: (file: string) => Effect.Effect<void, unknown>
}

/** A trusted session of `runbook`, in `/rb`, beside `files`. */
const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  files: Readonly<Record<string, string>> = {},
) => {
  const fs = testFileSystem({ [RUNBOOK]: runbook, ...files }, ["/rb"])
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const opened = yield* client.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        yield* client.TrustSession({ session, hash: trust.hash })
        const document = yield* client.GetDocument({ session })
        const target = (block: string) => ({ session, block: blockId(block) })
        const view = (block: string) => client.GetBlock(target(block))
        return yield* use({
          client,
          session,
          blocks: document.blocks,
          set: (block, path) =>
            Effect.asVoid(client.SetValues({ ...target(block), values: { path } })),
          submit: (block) => client.RunBlock(target(block)),
          run: (block) =>
            Effect.andThen(
              client.RunBlock(target(block)),
              Effect.map(
                client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }),
                (ended) => ended.block.status,
              ),
            ),
          status: (block) => Effect.map(view(block), ({ status }) => status),
          fields: (block) => Effect.map(view(block), ({ fields }) => fields ?? []),
          outputs: (block) => Effect.map(view(block), ({ outputs }) => outputs),
          shown: (block) =>
            Effect.map(view(block), ({ instruction }) => {
              const [part] = instruction ?? []
              return part?.kind === "text" ? part.markdown : undefined
            }),
          filled: (index) =>
            Effect.map(client.GetSession({ session }), ({ shown }) =>
              shown.find((one) => one.index === index),
            ),
          listed: (block, path) =>
            Effect.gen(function* () {
              for (let tries = 0; tries < 5000; tries++) {
                const { folders } = yield* view(block)
                if (folders?.path === path) return folders
                yield* Effect.sleep("1 millis")
              }
              return yield* Effect.die(new Error(`${block}'s folders for ${path} never came.`))
            }),
          write: (file) => Effect.orDie(fs.writeFile(file, "")),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, DirPicker: dirPicker, Show: show },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(Layer.succeed(FileSystem, fs)),
      ),
    ),
  )
}

/** The errors of each block that has some: its id, and each error's code, line and message. */
const errorsOf = (runbook: string): Promise<ReadonlyArray<unknown>> =>
  withSession(runbook, (s) =>
    Effect.succeed(
      s.blocks.flatMap((block) =>
        block._tag === "Misconfigured"
          ? [
              [
                block.id,
                block.errors.map((e: ConfigError) => [
                  e.code,
                  e.location.span.start.line,
                  e.message,
                ]),
              ],
            ]
          : [],
      ),
    ),
  )

/** The text of a markdown tree, its parts joined. */
const textOf = (node: unknown): string => {
  if (typeof node !== "object" || node === null) return ""
  const value = "value" in node && typeof node.value === "string" ? node.value : ""
  const children = "children" in node && Array.isArray(node.children) ? node.children : []
  return value + children.map(textOf).join("")
}

const PICKER = '<DirPicker title="Pick the environment folder" id="target" rootDir="." />'
const READER = '<Show id="reader" text="{{ .outputs.target.PATH }}" />'

describe("DirPicker", () => {
  it("is a form of one required field, `path`, that says what the path is relative to", async () => {
    const fields = (runbook: string) =>
      withSession(runbook, (s) =>
        Effect.map(s.fields("target"), (all) =>
          all.map((f) => [f.name, f.type, f.required, f.value ?? null, textOf(f.description)]),
        ),
      )
    expect(await fields(PICKER)).toEqual([
      [
        "path",
        "string",
        true,
        null,
        "The folder, relative to the runbook's folder, such as production/us-east-1.",
      ],
    ])
    expect(
      await fields('<DirPicker title="Pick the environment folder" id="target" rootDir="./" />'),
    ).toEqual(await fields(PICKER))
    expect(
      await fields(
        '<DirPicker title="Pick the environment folder" id="target" rootDir="envs/live" />',
      ),
    ).toEqual([
      [
        "path",
        "string",
        true,
        null,
        "The folder, relative to envs/live, in the runbook's folder, such as production/us-east-1.",
      ],
    ])
    // A root holding a backtick stays one code span.
    expect(
      await fields('<DirPicker title="Pick the environment folder" id="target" rootDir="env`s" />'),
    ).toEqual([
      [
        "path",
        "string",
        true,
        null,
        "The folder, relative to env`s, in the runbook's folder, such as production/us-east-1.",
      ],
    ])
    expect(
      await fields(
        [
          '<Clone id="repo" url="https://example.com/live.git" />',
          '<DirPicker title="Pick the environment folder" id="target" gitCloneId="repo" />',
        ].join("\n\n"),
      ),
    ).toEqual([
      [
        "path",
        "string",
        true,
        null,
        "The folder, relative to the repository repo makes, such as production/us-east-1.",
      ],
    ])
  })

  it("publishes the submitted path as `PATH`, and its readers wait for one", async () => {
    await withSession([PICKER, READER].join("\n\n"), (s) =>
      Effect.gen(function* () {
        expect(yield* s.status("target")).toEqual({ _tag: "NeedsInput", fields: ["path"] })
        expect(yield* s.outputs("target")).toEqual({})
        expect(yield* s.status("reader")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("target"), capability: "run" }],
        })
        yield* s.set("target", "production/us-east-1")
        // A form's outputs exist only while it is submitted, so the path
        // set here reaches no reader yet.
        expect(yield* s.outputs("target")).toEqual({})
        expect(yield* s.submit("target")).toEqual({ _tag: "Submitted" })
        expect(yield* s.status("target")).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* s.outputs("target")).toEqual({
          PATH: { _tag: "Shown", value: "production/us-east-1" },
        })
        expect(yield* s.status("reader")).toEqual({ _tag: "Idle" })
        expect(yield* s.shown("reader")).toBe("target.PATH=production/us-east-1")
      }),
    )
  })

  it("withdraws `PATH` once its path is cleared, and its readers wait again", async () => {
    await withSession([PICKER, READER].join("\n\n"), (s) =>
      Effect.gen(function* () {
        yield* s.set("target", "dev")
        yield* s.submit("target")
        yield* s.set("target", "dev/eu-west-1")
        expect(yield* s.outputs("target")).toEqual({
          PATH: { _tag: "Shown", value: "dev/eu-west-1" },
        })
        yield* s.set("target", "")
        expect(yield* s.status("target")).toEqual({ _tag: "NeedsInput", fields: ["path"] })
        expect(yield* s.outputs("target")).toEqual({})
        expect(yield* s.status("reader")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("target"), capability: "run" }],
        })
      }),
    )
  })

  it("refuses a path that is absolute or has a `..` part, by either separator, so a reader never gets one", async () => {
    const refused = ["/x", "\\x", "C:\\x", "C:x", "../x", "..\\x", "a/../../x", "a\\..\\..\\x"]
    // Parts Windows reads as `..`: it drops a part's trailing dots and spaces.
    const upOnWindows = [".. /x", "a\\.. \\b", "a/.. ", "...", "a/.../b"]
    // A name with two dots in it is no `..` part.
    const taken = ["a/b", "a\\b", ".", "v1..2/x", "a../b"]
    const message =
      "Must be a path inside the folder: not absolute (no leading / or \\, and no drive letter such as C:), and with no .. part"
    await withSession([PICKER, READER].join("\n\n"), (s) =>
      Effect.gen(function* () {
        const results: Array<readonly [string, string | null, string | undefined]> = []
        for (const path of [...refused, ...upOnWindows, ...taken]) {
          const { errors } = yield* s.client.SetValues({
            session: s.session,
            block: blockId("target"),
            values: { path },
          })
          results.push([path, errors["path"] ?? null, (yield* s.status("target"))?._tag])
        }
        expect(results).toEqual([
          ...[...refused, ...upOnWindows].map((path) => [path, message, "NeedsInput"] as const),
          ...taken.map((path) => [path, null, "Idle"] as const),
        ])
        // The window is shown the pattern as written, `/` and all.
        expect((yield* s.fields("target")).map((field) => field.validations)).toEqual([
          [{ kind: "regex", pattern: RELATIVE_NO_UP_PATTERN, message }],
        ])
        // A refused path is never PATH, even on a Submit; one taken is, as written.
        yield* s.set("target", "../x")
        expect(yield* s.submit("target")).toEqual({
          _tag: "Refused",
          reason: { _tag: "NeedsInput", fields: ["path"] },
        })
        expect(yield* s.outputs("target")).toEqual({})
        yield* s.set("target", "a\\b")
        expect(yield* s.submit("target")).toEqual({ _tag: "Submitted" })
        expect(yield* s.outputs("target")).toEqual({ PATH: { _tag: "Shown", value: "a\\b" } })
      }),
    )
  })

  it("with `gitCloneId`, waits for that block to make its repository", async () => {
    const runbook = [
      '<Clone id="repo" url="https://example.com/live.git" />',
      '<DirPicker title="Pick the environment folder" id="target" gitCloneId="repo" />',
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        expect(yield* s.status("target")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("repo"), capability: "repository" }],
        })
        expect(yield* s.run("repo")).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* s.status("target")).toEqual({ _tag: "NeedsInput", fields: ["path"] })
        yield* s.set("target", "dev")
        expect(yield* s.submit("target")).toEqual({ _tag: "Submitted" })
        expect(yield* s.outputs("target")).toEqual({ PATH: { _tag: "Shown", value: "dev" } })
      }),
    )
  })

  it("takes one root: `rootDir` or `gitCloneId`, not neither and not both", async () => {
    expect(await errorsOf('<DirPicker title="Pick the environment folder" id="target" />')).toEqual(
      [
        [
          "target",
          [
            [
              "badProp",
              1,
              expect.stringContaining(
                "set the root to pick a folder in: `rootDir`, a folder in the runbook's folder, or `gitCloneId`",
              ),
            ],
          ],
        ],
      ],
    )
    expect(
      await errorsOf(
        [
          '<Clone id="repo" url="https://example.com/live.git" />',
          '<DirPicker title="Pick the environment folder" id="target" rootDir="." gitCloneId="repo" />',
        ].join("\n\n"),
      ),
    ).toEqual([
      [
        "target",
        [["badProp", 3, expect.stringContaining("set `rootDir` or `gitCloneId`, not both")]],
      ],
    ])
  })

  it('needs a title with text in it, as today\'s default, "Select Directory", is gone', async () => {
    expect(
      await errorsOf(
        [
          '<DirPicker id="untitled" rootDir="." />',
          '<DirPicker id="blank" title="  " rootDir="." />',
        ].join("\n\n"),
      ),
    ).toEqual([
      ["untitled", [["badProp", 1, "<DirPicker> needs the `title` prop."]]],
      [
        "blank",
        [
          [
            "badProp",
            3,
            'the `title` prop of <DirPicker>: it holds no text: name it, such as title="Pick the environment folder"',
          ],
        ],
      ],
    ])
  })

  it("refuses a `rootDir` that is absolute or leaves the runbook's folder, as written", async () => {
    for (const written of [
      "/etc",
      "C:\\Users",
      "..",
      "../live",
      "envs/../..",
      "..\\live",
      ".. /live",
      "envs/.. /. ..",
    ])
      expect(
        await errorsOf(
          `<DirPicker title="Pick the environment folder" id="target" rootDir="${written}" />`,
        ),
      ).toEqual([
        [
          "target",
          [
            [
              "badProp",
              1,
              expect.stringContaining(
                "a folder in the runbook's folder, relative to it, such as `.` or `envs`",
              ),
            ],
          ],
        ],
      ])
    for (const written of [".", "envs", "envs/../envs", "./live/"])
      expect(
        await errorsOf(
          `<DirPicker title="Pick the environment folder" id="target" rootDir="${written}" />`,
        ),
      ).toEqual([])
  })

  it("gives its view the folders in its root, a level per label, deeper with `dirLabelsExtra` or no labels", async () => {
    const ENVS = {
      "/rb/envs/prod/us-east-1/vpc/main.tf": "",
      "/rb/envs/dev/main.tf": "",
      "/rb/envs/.terraform/main.tf": "",
      "/rb/notes/readme.md": "",
    }
    // Each level the view gets for `prod/us-east-1`, sorted, with no dot-folder.
    const envs = { _tag: "Listed", folders: ["dev", "prod"] } as const
    const regions = { _tag: "Listed", folders: ["us-east-1"] } as const
    const vpcs = { _tag: "Listed", folders: ["vpc"] } as const
    const levelsOf = (props: string) =>
      withSession(
        `<DirPicker title="Pick the environment folder" id="target" rootDir="envs" ${props} />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.set("target", "prod/us-east-1")
            return (yield* s.listed("target", "prod/us-east-1")).levels
          }),
        ENVS,
      )
    expect(await levelsOf('dirLabels={["Environment"]}')).toEqual([envs])
    expect(await levelsOf('dirLabels={["Environment", "Region"]}')).toEqual([envs, regions])
    expect(await levelsOf('dirLabels={["Environment"]} dirLabelsExtra')).toEqual([
      envs,
      regions,
      vpcs,
    ])
    expect(await levelsOf("")).toEqual([envs, regions, vpcs])
    expect(await levelsOf("dirLabels={[]}")).toEqual([envs, regions, vpcs])
    // The runbook's folder, as `rootDir="."` names it.
    expect(
      await withSession(
        PICKER,
        (s) => Effect.map(s.listed("target", ""), (got) => got.levels),
        ENVS,
      ),
    ).toEqual([{ _tag: "Listed", folders: ["envs", "notes"] }])
  })

  it("gives its view the repository's folders, once the block that makes it is done", async () => {
    const runbook = [
      '<Clone id="repo" url="https://example.com/live.git" />',
      '<DirPicker title="Pick the environment folder" id="target" gitCloneId="repo" />',
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        yield* s.write(`/work/${s.session}/live/modules/vpc/main.tf`)
        yield* s.run("repo")
        expect(yield* s.listed("target", "")).toEqual({
          path: "",
          levels: [{ _tag: "Listed", folders: ["modules"] }],
        })
      }),
    )
  })

  it("shows its labels and caption, filled, and waits for nothing they read: its path is its only input", async () => {
    const runbook = [
      '<DirPicker title="Pick the environment folder" id="account" rootDir="." />',
      [
        '<DirPicker title="Pick the environment folder" id="target" rootDir="."',
        '  dirLabels={["Env {{ .outputs.account.PATH }}"]} dirLabelsExtra',
        '  pathLabel="In {{ .outputs.account.PATH }}"',
        '  pathLabelDescription="Deploys **{{ .outputs.account.PATH }}**" />',
      ].join("\n"),
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const target = s.blocks[1]
        expect(target?._tag === "Configured" ? target.props : undefined).toEqual({
          dirLabels: ["Env {{ .outputs.account.PATH }}"],
          dirLabelsExtra: true,
          pathLabel: "In {{ .outputs.account.PATH }}",
          pathLabelDescription: "Deploys **{{ .outputs.account.PATH }}**",
        })
        expect(yield* s.status("target")).toEqual({ _tag: "NeedsInput", fields: ["path"] })
        yield* s.set("account", "prod")
        yield* s.submit("account")
        const filled = yield* s.filled(1)
        expect(filled?.props).toEqual({
          dirLabels: ["Env prod"],
          dirLabelsExtra: true,
          pathLabel: "In prod",
          pathLabelDescription: "Deploys **prod**",
        })
        expect(textOf(filled?.markdown?.pathLabelDescription)).toBe("Deploys prod")
      }),
    )
  })

  it("refuses a `gitCloneId` that names no block, or one that makes no repository", async () => {
    const codes = (runbook: string): Promise<ReadonlyArray<unknown>> =>
      withSession(runbook, (s) =>
        Effect.succeed(
          s.blocks.flatMap((block) =>
            block._tag === "Misconfigured" ? [[block.id, block.errors.map((e) => e.code)]] : [],
          ),
        ),
      )
    expect(
      await codes(
        '<DirPicker title="Pick the environment folder" id="target" gitCloneId="repo" />',
      ),
    ).toEqual([["target", ["missingReference"]]])
    expect(
      await codes(
        [
          '<Run id="repo" command="true" />',
          '<DirPicker title="Pick the environment folder" id="target" gitCloneId="repo" />',
        ].join("\n\n"),
      ),
    ).toEqual([["target", ["missingCapability"]]])
  })
})
