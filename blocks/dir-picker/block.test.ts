import { describe, expect, it } from "bun:test"
import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { ConfigError } from "@runbooks/core/document/configError"
import { MARK_PATTERN, markedOneLine } from "@runbooks/core/document/invisible"
import { parseRunbook } from "@runbooks/core/document/parse"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { FileReadError } from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type {
  DocumentBlock,
  EngineClient,
  FieldView,
  SessionId,
  SettingsChange,
  ShownView,
} from "@runbooks/core/protocol"
import { RELATIVE_NO_UP_PATTERN } from "@runbooks/core/relative-path"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { eventually } from "@runbooks/core/test-utils/eventually"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { runOnQuickClock } from "@runbooks/core/test-utils/quickClock"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import {
  asForm,
  asTask,
  configured,
  statusOf,
  withLifecycle,
} from "@runbooks/core/test-utils/views"
import { dirPicker, MAX_LISTED_CHARS } from "./block.ts"
import { DirPickerFolders, MAX_FOLDERS_PER_LEVEL, MAX_LEVELS } from "./shape.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const decodeFolders = Schema.decodeUnknownSync(DirPickerFolders)

const show = defineTask({
  name: "Show",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ text: Schema.String }),
  children: { kind: "none" },
  references: {},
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
  readonly outputs: (block: string) => Effect.Effect<Record<string, unknown>, unknown>
  readonly shown: (block: string) => Effect.Effect<string | undefined, unknown>
  readonly filled: (index: number) => Effect.Effect<ShownView | undefined, unknown>
  readonly listed: (
    block: string,
    path: string,
  ) => Effect.Effect<Extract<DirPickerFolders, { readonly _tag: "Folders" }>, unknown>
  readonly viewData: (block: string) => Effect.Effect<unknown, unknown>
  readonly write: (file: string) => Effect.Effect<void, unknown>
}

interface Disk {
  readonly links?: Readonly<Record<string, string>>
  readonly through?: (fs: FileSystemShape) => FileSystemShape
}

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  files: Readonly<Record<string, string>> = {},
  disk: Disk = {},
  settings: SettingsChange = {},
) => {
  const memory = testFileSystem({ [RUNBOOK]: runbook, ...files }, ["/rb"], disk.links)
  const fs = disk.through?.(memory) ?? memory
  return runOnQuickClock(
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
                (ended) => statusOf(ended.block),
              ),
            ),
          status: (block) => Effect.map(view(block), statusOf),
          fields: (block) => Effect.map(view(block), (shown) => asForm(shown).fields ?? []),
          outputs: (block) => Effect.map(view(block), (shown) => withLifecycle(shown).outputs),
          shown: (block) =>
            Effect.map(view(block), (shown) => {
              const [part] = asTask(shown).instruction ?? []
              return part?.kind === "text" ? part.markdown : undefined
            }),
          filled: (index) =>
            Effect.map(client.GetSession({ session }), ({ shown }) =>
              shown.find((one) => one.index === index),
            ),
          listed: (block, path) =>
            Effect.gen(function* () {
              for (let tries = 0; tries < 5000; tries++) {
                const { viewData } = asForm(yield* view(block))
                if (viewData?._tag === "Read") {
                  const data = decodeFolders(viewData.data)
                  if (data._tag === "Folders" && data.path === path) return data
                }
                yield* Effect.sleep("1 millis")
              }
              return yield* Effect.die(new Error(`${block}'s folders for ${path} never came.`))
            }),
          viewData: (block) =>
            Effect.map(Effect.map(view(block), asForm), ({ viewData }) =>
              viewData?._tag === "Read"
                ? { ...viewData, data: decodeFolders(viewData.data) }
                : viewData,
            ),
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
        Effect.provide(testSettingsStore(settings)),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(Layer.succeed(FileSystem, fs)),
      ),
    ),
  )
}

const problemsOf = (runbook: string) => {
  const parsed = parseRunbook(
    runbook,
    { ...TOY_REGISTRY, DirPicker: dirPicker },
    { file: RUNBOOK, appVersion: "0.31.0" },
  )
  return [
    ...configErrors(parsed),
    ...(parsed._tag === "Invalid" ? parsed.warnings : parsed.document.warnings),
  ]
}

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

const textOf = (node: unknown): string => {
  if (typeof node !== "object" || node === null) return ""
  const value = "value" in node && typeof node.value === "string" ? node.value : ""
  const children = "children" in node && Array.isArray(node.children) ? node.children : []
  return value + children.map(textOf).join("")
}

const PICKER = '<DirPicker title="Pick the environment folder" id="target" rootDir="." />'
const MARKED =
  "Must not hold a mark such as [U+202E]. An agent is given one in place of a character no one sees in a folder's name, and can't type that name: pick that folder in the window. A folder whose own name holds such text can't be used: rename it."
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
          '<DirPicker title="Pick the environment folder" id="target" repository="repo" />',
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

  it("in instruction mode, gives its readers the path typed, each change as it is typed, though the mode refuses its Submit", async () => {
    await withSession(
      [PICKER, READER].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.set("target", "production/us-east-1")
          expect(yield* s.shown("reader")).toBe("target.PATH=production/us-east-1")
          yield* s.set("target", "dev")
          expect(yield* s.shown("reader")).toBe("target.PATH=dev")
          expect(yield* s.status("target")).not.toMatchObject({ _tag: "Done" })
        }),
      {},
      {},
      { instructionMode: true },
    )
  })

  it("in instruction mode, shows the path typed as its `PATH`, none for a path it refuses, and withdraws it once the mode turns off, its readers waiting on its run throughout", async () => {
    await withSession(
      [PICKER, READER].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const waiting = {
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: blockId("target"), capability: "run" }],
          } as const
          yield* s.set("target", "dev")
          expect(yield* s.outputs("target")).toEqual({ PATH: { _tag: "Shown", value: "dev" } })
          expect(yield* s.status("reader")).toEqual(waiting)
          yield* s.set("target", "../outside")
          expect(yield* s.outputs("target")).toEqual({})
          expect(yield* s.shown("reader")).toBe("")
          yield* s.set("target", "dev")
          yield* s.client.ChangeSettings({ changes: { instructionMode: false } })
          yield* eventually(s.outputs("target"), (outputs) => Object.keys(outputs).length === 0)
          expect(yield* s.outputs("target")).toEqual({})
          expect(yield* s.shown("reader")).toBe("")
          expect(yield* s.status("reader")).toEqual(waiting)
        }),
      {},
      {},
      { instructionMode: true },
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
        expect((yield* s.fields("target")).map((field) => field.validations)).toEqual([
          [
            { kind: "regex", pattern: RELATIVE_NO_UP_PATTERN, message },
            { kind: "regex", pattern: `^(?![\\s\\S]*${MARK_PATTERN})`, message: MARKED },
          ],
        ])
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

  it("refuses a path that holds a mark an agent is given for a character no one sees, which no folder's name holds, and takes the name itself", async () => {
    const names = ["prod\u202efdp.txt", "a\u200b\u200b\u200bb", "tab\there", "e\u{e0041}f"]
    const marked = names.map(markedOneLine)
    expect(marked).toEqual([
      "prod[U+202E]fdp.txt",
      "a[U+200B ×3]b",
      "tab[U+0009]here",
      "e[U+E0041]f",
    ])
    const taken = ["[U+202e]", "[U+20]", "U+202E", "a[b]/c", ...names.map((name) => `envs/${name}`)]
    await withSession([PICKER, READER].join("\n\n"), (s) =>
      Effect.gen(function* () {
        const results: Array<readonly [string, string | null, string | undefined]> = []
        for (const path of [...marked, "envs/prod[U+202E]fdp.txt/x", ...taken]) {
          const { errors } = yield* s.client.SetValues({
            session: s.session,
            block: blockId("target"),
            values: { path },
          })
          results.push([path, errors["path"] ?? null, (yield* s.status("target"))?._tag])
        }
        expect(results).toEqual([
          ...[...marked, "envs/prod[U+202E]fdp.txt/x"].map(
            (path) => [path, MARKED, "NeedsInput"] as const,
          ),
          ...taken.map((path) => [path, null, "Idle"] as const),
        ])
        yield* s.set("target", "prod[U+202E]fdp.txt")
        expect(yield* s.submit("target")).toEqual({
          _tag: "Refused",
          reason: { _tag: "NeedsInput", fields: ["path"] },
        })
        expect(yield* s.outputs("target")).toEqual({})
      }),
    )
  })

  it("with `repository`, waits for that block to make its repository", async () => {
    const runbook = [
      '<Clone id="repo" url="https://example.com/live.git" />',
      '<DirPicker title="Pick the environment folder" id="target" repository="repo" />',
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

  it("takes one root: `rootDir` or `repository`, not neither and not both", async () => {
    expect(await errorsOf('<DirPicker title="Pick the environment folder" id="target" />')).toEqual(
      [
        [
          "target",
          [
            [
              "badProp",
              1,
              expect.stringContaining(
                "set the root to pick a folder in: `rootDir`, a folder in the runbook's folder, or `repository`",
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
          '<DirPicker title="Pick the environment folder" id="target" rootDir="." repository="repo" />',
        ].join("\n\n"),
      ),
    ).toEqual([
      [
        "target",
        [["badProp", 3, expect.stringContaining("set `rootDir` or `repository`, not both")]],
      ],
    ])
  })

  it("needs a title with text in it, and gives none by default", async () => {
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
      '<DirPicker title="Pick the environment folder" id="target" repository="repo" />',
    ].join("\n\n")
    await withSession(runbook, (s) =>
      Effect.gen(function* () {
        yield* s.write(`/work/${s.session}/live/modules/vpc/main.tf`)
        for (let tries = 0; tries < 5000; tries++) {
          if ((yield* s.viewData("target")) !== undefined) break
          yield* Effect.sleep("1 millis")
        }
        expect(yield* s.viewData("target")).toEqual({
          _tag: "Read",
          data: { _tag: "NoRepository" },
        })
        yield* s.run("repo")
        expect(yield* s.listed("target", "")).toEqual({
          _tag: "Folders",
          path: "",
          levels: [{ _tag: "Listed", folders: ["modules"] }],
        })
      }),
    )
  })

  it("names what its read does, for the trust prompt: it lists the folders under its root", async () => {
    await withSession(PICKER, (s) =>
      Effect.sync(() => {
        const [picker] = s.blocks
        expect(configured("form", picker).viewDataDoes).toBe(
          "list folders in the runbook's folder, or in a repository it uses",
        )
      }),
    )
  })

  it("lists no symbolic link, walks no path through one, and refuses a root whose real path leaves the runbook's folder", async () => {
    const files = {
      "/rb/envs/prod/main.tf": "",
      "/outside/Documents/notes.txt": "",
    }
    const links = {
      "/rb/envs/inside": "/rb/envs/prod",
      "/rb/envs/prod/away": "/outside/Documents",
      "/rb/linked": "/outside",
    }
    // The in-memory file system's containment check follows no link; this one follows each, as the real one does.
    const following = (fs: FileSystemShape): FileSystemShape => ({
      ...fs,
      isContainedInReal: (at, container) =>
        Effect.all([fs.canonicalPath(at), fs.canonicalPath(container)]).pipe(
          Effect.map(([real, base]) => real === base || real.startsWith(`${base}/`)),
          Effect.orElseSucceed(() => false),
        ),
    })
    const levels = (props: string, path = "") =>
      withSession(
        `<DirPicker title="Pick the environment folder" id="target" ${props} />`,
        (s) =>
          Effect.gen(function* () {
            if (path !== "") yield* s.set("target", path)
            return (yield* s.listed("target", path)).levels
          }),
        files,
        { links, through: following },
      )
    expect(await levels('rootDir="envs"')).toEqual([{ _tag: "Listed", folders: ["prod"] }])
    expect(await levels('rootDir="envs"', "prod/away")).toEqual([
      { _tag: "Listed", folders: ["prod"] },
    ])
    expect(await levels('rootDir="linked"')).toEqual([
      { _tag: "Outside", message: "linked leads outside /rb." },
    ])
    expect(await levels('rootDir="linked/Documents"')).toEqual([
      { _tag: "Outside", message: "linked/Documents leads outside /rb." },
    ])
  })

  it("says a folder it could not read could not be read, and lists nothing below it", async () => {
    const files = { "/rb/envs/prod/main.tf": "", "/rb/envs/lo\u202Ecked/main.tf": "" }
    const locked = (fs: FileSystemShape): FileSystemShape => ({
      ...fs,
      readdirWithTypes: (at) =>
        at === "/rb/envs/lo\u202Ecked"
          ? Effect.fail(new FileReadError({ path: at, cause: "permission denied" }))
          : fs.readdirWithTypes(at),
    })
    const levels = await withSession(
      '<DirPicker title="Pick the environment folder" id="target" rootDir="envs" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("target", "lo\u202Ecked")
          return (yield* s.listed("target", "lo\u202Ecked")).levels
        }),
      files,
      { through: locked },
    )
    expect(levels).toEqual([
      { _tag: "Listed", folders: ["lo\u202Ecked", "prod"] },
      { _tag: "Unreadable", message: "envs/lo[U+202E]cked could not be read." },
    ])
  })

  it("marks each invisible character in the message for a folder that leads outside, as only a reader reads it", async () => {
    const files = { "/rb/envs/prod/main.tf": "", "/rb/envs/aw\u202Eay/main.tf": "" }
    const away = (fs: FileSystemShape): FileSystemShape => ({
      ...fs,
      isContainedInReal: (at, container) =>
        at === "/rb/envs/aw\u202Eay" ? Effect.succeed(false) : fs.isContainedInReal(at, container),
    })
    const levels = await withSession(
      '<DirPicker title="Pick the environment folder" id="target" rootDir="envs" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("target", "aw\u202Eay")
          return (yield* s.listed("target", "aw\u202Eay")).levels
        }),
      files,
      { through: away },
    )
    expect(levels).toEqual([
      { _tag: "Listed", folders: ["aw\u202Eay", "prod"] },
      { _tag: "Outside", message: "envs/aw[U+202E]ay leads outside /rb." },
    ])
  })

  it("bounds what it lists: the first folders of a level, the names' length, and how many levels", async () => {
    const levelsOf = (files: Readonly<Record<string, string>>, path = "") =>
      withSession(
        '<DirPicker title="Pick the environment folder" id="target" rootDir="envs" />',
        (s) =>
          Effect.gen(function* () {
            if (path !== "") yield* s.set("target", path)
            return (yield* s.listed("target", path)).levels
          }),
        files,
      )
    const named = (count: number, name: (index: number) => string) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`/rb/envs/${name(index)}/main.tf`, ""]),
      )
    const many = named(
      MAX_FOLDERS_PER_LEVEL + 1,
      (index) => `env-${String(index).padStart(4, "0")}`,
    )
    const [first] = await levelsOf(many)
    expect(first).toEqual({
      _tag: "Listed",
      folders: Array.from(
        { length: MAX_FOLDERS_PER_LEVEL },
        (_, index) => `env-${String(index).padStart(4, "0")}`,
      ),
      truncated: true,
    })
    const past = `env-${MAX_FOLDERS_PER_LEVEL}`
    const [, inPast] = await levelsOf({ ...many, [`/rb/envs/${past}/inner/main.tf`]: "" }, past)
    expect(inPast).toEqual({ _tag: "Listed", folders: ["inner"] })
    const long = (index: number) => `${String(index).padStart(3, "0")}${"x".repeat(1_997)}`
    const [longFirst] = await levelsOf(named(200, long))
    const kept = Math.floor(MAX_LISTED_CHARS / JSON.stringify(long(0)).length)
    expect(longFirst).toEqual({
      _tag: "Listed",
      folders: Array.from({ length: kept }, (_, index) => long(index)),
      truncated: true,
    })
    expect(MAX_LEVELS).toBe(32)
    const deep = Array.from({ length: 34 }, (_, index) => `d${index}`)
    const deepLevels = await levelsOf(
      { [`/rb/envs/${deep.join("/")}/main.tf`]: "" },
      deep.join("/"),
    )
    expect(deepLevels.length).toBe(32)
  })

  it("spends one budget of names on every level: a level below the root lists what the levels above left", async () => {
    const long = (index: number) => `${String(index).padStart(3, "0")}${"x".repeat(1_997)}`
    const files = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        [`/rb/envs/a/${long(index)}/main.tf`, ""],
        [`/rb/envs/a/${long(0)}/${long(index)}/main.tf`, ""],
      ]).flat(),
    )
    const path = `a/${long(0)}`
    const levels = await withSession(
      '<DirPicker title="Pick the environment folder" id="target" rootDir="envs" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("target", path)
          return (yield* s.listed("target", path)).levels
        }),
      files,
    )
    const left = MAX_LISTED_CHARS - 3 - 100 * JSON.stringify(long(0)).length
    expect(left).toBe(61_941)
    expect(levels).toEqual([
      { _tag: "Listed", folders: ["a"] },
      { _tag: "Listed", folders: Array.from({ length: 100 }, (_, index) => long(index)) },
      {
        _tag: "Listed",
        folders: Array.from({ length: 30 }, (_, index) => long(index)),
        truncated: true,
      },
    ])
  })

  it("lists below a root near the budget only what the root left, so the names of every level together stay within it", async () => {
    const long = (index: number) => `${String(index).padStart(3, "0")}${"x".repeat(1_997)}`
    const files = Object.fromEntries([
      ...Array.from({ length: 128 }, (_, index) => [`/rb/envs/${long(index)}/main.tf`, ""]),
      ...Array.from({ length: 100 }, (_, index) => [
        `/rb/envs/${long(0)}/${long(index)}/main.tf`,
        "",
      ]),
    ])
    const levels = await withSession(
      '<DirPicker title="Pick the environment folder" id="target" rootDir="envs" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("target", long(0))
          return (yield* s.listed("target", long(0))).levels
        }),
      files,
    )
    expect(MAX_LISTED_CHARS - 128 * JSON.stringify(long(0)).length).toBe(5_888)
    expect(levels).toEqual([
      { _tag: "Listed", folders: Array.from({ length: 128 }, (_, index) => long(index)) },
      { _tag: "Listed", folders: [long(0), long(1)], truncated: true },
    ])
    const listed = levels.flatMap((level) => (level._tag === "Listed" ? level.folders : []))
    const chars = listed.reduce((sum, name) => sum + JSON.stringify(name).length, 0)
    expect(chars).toBeLessThanOrEqual(MAX_LISTED_CHARS)
  })

  it("counts a name as JSON writes it, so a level of names full of control characters lists its first, not a listing past the engine's bound", async () => {
    const name = (index: number) => `${String(index).padStart(4, "0")}${"\u0001".repeat(208)}`
    expect(JSON.stringify(name(0)).length).toBe(1_254)
    const files = Object.fromEntries(
      Array.from({ length: 1_200 }, (_, index) => [`/rb/envs/${name(index)}/main.tf`, ""]),
    )
    const viewData: unknown = await withSession(
      '<DirPicker title="Pick the environment folder" id="target" rootDir="envs" />',
      (s) =>
        Effect.gen(function* () {
          for (;;) {
            const read = yield* s.viewData("target")
            if (
              typeof read === "object" &&
              read !== null &&
              "_tag" in read &&
              read._tag !== "Waiting" &&
              read._tag !== "Reading"
            )
              return read
            yield* Effect.sleep("1 millis")
          }
        }),
      files,
    )
    expect(viewData).toEqual({
      _tag: "Read",
      data: {
        _tag: "Folders",
        path: "",
        levels: [
          {
            _tag: "Listed",
            folders: Array.from({ length: Math.floor(MAX_LISTED_CHARS / 1_254) }, (_, index) =>
              name(index),
            ),
            truncated: true,
          },
        ],
      },
    })
  })

  it("counts a name as an agent's tools mark it, when marks make it longer than its JSON", async () => {
    const name = (index: number) => `${String(index).padStart(4, "0")}${"a\u202E".repeat(100)}`
    expect(JSON.stringify(name(0)).length).toBe(206)
    expect(JSON.stringify(markedOneLine(name(0))).length).toBe(906)
    const files = Object.fromEntries(
      Array.from({ length: 400 }, (_, index) => [`/rb/envs/${name(index)}/main.tf`, ""]),
    )
    const [level] = await withSession(
      '<DirPicker title="Pick the environment folder" id="target" rootDir="envs" />',
      (s) => Effect.map(s.listed("target", ""), ({ levels }) => levels),
      files,
    )
    expect(level).toEqual({
      _tag: "Listed",
      folders: Array.from(
        { length: Math.floor(MAX_LISTED_CHARS / JSON.stringify(markedOneLine(name(0))).length) },
        (_, index) => name(index),
      ),
      truncated: true,
    })
  })

  it("walks a typed path only through a folder its level lists: not into a folder whose name starts with `.`", async () => {
    const levels = await withSession(
      '<DirPicker title="Pick the environment folder" id="target" rootDir="envs" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("target", ".git/objects")
          return (yield* s.listed("target", ".git/objects")).levels
        }),
      { "/rb/envs/prod/main.tf": "", "/rb/envs/.git/objects/pack/main.tf": "" },
    )
    expect(levels).toEqual([{ _tag: "Listed", folders: ["prod"] }])
  })

  it("says a folder the OS refuses to open could not be read, not that it leads outside, and reads nothing in it", async () => {
    const files = { "/rb/envs/prod/main.tf": "", "/outside/locked/main.tf": "" }
    const read: string[] = []
    // Bun's realpath on macOS refuses a mode 000 folder (EACCES) while `lstat` answers, so containment fails closed.
    const refusing = (fs: FileSystemShape): FileSystemShape => ({
      ...fs,
      isSymbolicLink: (at) =>
        at === "/rb/envs/locked" || at === "/rb/away/locked"
          ? Effect.succeed(false)
          : fs.isSymbolicLink(at),
      isContainedInReal: (at, container) =>
        at.endsWith("locked") ? Effect.succeed(false) : fs.isContainedInReal(at, container),
      realpath: (at) =>
        at.endsWith("locked")
          ? Effect.fail(new FileReadError({ path: at, cause: { code: "EACCES" } }))
          : fs.realpath(at),
      readdirWithTypes: (at) => {
        read.push(at)
        return fs.readdirWithTypes(at)
      },
    })
    const levelsIn = (rootDir: string) =>
      withSession(
        `<DirPicker title="Pick the environment folder" id="target" rootDir="${rootDir}" />`,
        (s) => Effect.map(s.listed("target", ""), (folders) => folders.levels),
        { ...files, "/rb/envs/locked/main.tf": "" },
        {
          links: { "/rb/away-locked": "/outside/locked", "/rb/away": "/outside" },
          through: refusing,
        },
      )
    expect(await levelsIn("envs/locked")).toEqual([
      { _tag: "Unreadable", message: "envs/locked could not be read." },
    ])
    expect(await levelsIn("away-locked")).toEqual([
      { _tag: "Outside", message: "away-locked leads outside /rb." },
    ])
    expect(await levelsIn("away/locked")).toEqual([
      { _tag: "Outside", message: "away/locked leads outside /rb." },
    ])
    expect(read.filter((at) => at.endsWith("locked"))).toEqual([])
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

  describe("suggests the repository's id, written as the prop that takes it", () => {
    const suggestionsOf = (runbook: string): ReadonlyArray<string | undefined> =>
      problemsOf(runbook).map((problem) => problem.suggestion)
    const CLONE = '<Clone id="repo" url="https://example.com/live.git" />'

    it("for a prop of another name that names it, such as `gitCloneId`", () => {
      expect(
        suggestionsOf(
          `${CLONE}\n\n<DirPicker title="Pick a folder" id="target" gitCloneId="repo" />`,
        ),
      ).toEqual([undefined, 'repository="repo"'])
    })

    it("for a prop that names a block that gives no repository, none", () => {
      const [suggestion] = suggestionsOf(
        '<Run id="repo" command="true" />\n\n<DirPicker title="Pick a folder" id="target" rootDir="." gitCloneId="repo" />',
      )
      expect(suggestion).not.toBe('repository="repo"')
    })
  })

  describe("a page that still writes `gitCloneId`", () => {
    const CLONE = '<Clone id="repo" url="https://example.com/live.git" />'
    const pickerWith = (props: string): string =>
      `${CLONE}\n\n<DirPicker title="Pick a folder" id="target" ${props} />`
    const found = (runbook: string): ReadonlyArray<unknown> =>
      problemsOf(runbook).map(({ code, message, suggestion }) => [code, message, suggestion])
    const UNKNOWN = [
      "unknownProp",
      "<DirPicker> has no `gitCloneId` prop, so it is ignored.",
      'repository="repo"',
    ]

    it("has no root without `rootDir`, and is told to write `repository`", () => {
      expect(found(pickerWith('gitCloneId="repo"'))).toEqual([
        [
          "badProp",
          "the `rootDir` prop of <DirPicker>: set the root to pick a folder in: `rootDir`, a folder in the runbook's folder, or `repository`, the block that makes the repository",
          undefined,
        ],
        UNKNOWN,
      ])
      expect(found(pickerWith('repository="repo"'))).toEqual([])
    })

    it("lists its `rootDir` when it has one, with a warning and no error", async () => {
      const runbook = pickerWith('rootDir="." gitCloneId="repo"')
      expect(found(runbook)).toEqual([
        [
          "unknownProp",
          '<DirPicker> has no `gitCloneId` prop, so it is ignored. With `repository="repo"` in its place, <DirPicker> has this error: set `rootDir` or `repository`, not both: `repository` makes the block wait for that block\'s repository.',
          undefined,
        ],
      ])
      await withSession(
        runbook,
        (s) =>
          Effect.gen(function* () {
            expect((yield* s.listed("target", "")).levels).toEqual([
              { _tag: "Listed", folders: ["envs"] },
            ])
          }),
        { "/rb/envs/main.tf": "" },
      )
    })
  })

  it("refuses a `repository` that names no block, or one that makes no repository", async () => {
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
        '<DirPicker title="Pick the environment folder" id="target" repository="repo" />',
      ),
    ).toEqual([["target", ["missingReference"]]])
    expect(
      await codes(
        [
          '<Run id="repo" command="true" />',
          '<DirPicker title="Pick the environment folder" id="target" repository="repo" />',
        ].join("\n\n"),
      ),
    ).toEqual([["target", ["missingCapability"]]])
  })
})
