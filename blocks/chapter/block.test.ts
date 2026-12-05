import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { BlockView, DocumentView, SessionView } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asDisplay, statusOf } from "@runbooks/core/test-utils/views"
import { chapter } from "./block.ts"

type TreeNode = DocumentView["tree"]

// Chapter through the engine, as a window sees it: the real parser and the
// real session, over an in-memory file system, with the toy blocks for the
// blocks written inside a chapter. A display block gives the runbook
// nothing and has no lifecycle, so what there is to see is what the
// document says of it and of its content, and the props it sends the view.

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

interface Opened {
  readonly document: DocumentView
  /** What the window is sent for the block with id `block`. */
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  /** The session as the window is sent it, trusted first when `trusted`. */
  readonly session: Effect.Effect<SessionView, unknown>
}

/** A session of `runbook`, trusted when `trusted`: a display block needs no trust to be drawn. */
const opened = <A>(
  runbook: string,
  use: (s: Opened) => Effect.Effect<A, unknown>,
  trusted = false,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const open = yield* client.OpenSession({ path: RUNBOOK })
        if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
        const { session } = open.session
        const document = yield* client.GetDocument({ session })
        if (trusted) yield* client.TrustSession({ session, hash: document.hash })
        return yield* use({
          document,
          view: (block) => client.GetBlock({ session, block: blockId(block) }),
          session: client.GetSession({ session }),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, Chapter: chapter },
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
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]))),
      ),
    ),
  )

/** Each misconfigured block's errors, by its id: each error's code, line and message. */
const errorsIn = (runbook: string) =>
  opened(runbook, ({ document }) =>
    Effect.succeed(
      document.blocks.flatMap(
        (block): ReadonlyArray<readonly [string | undefined, ReadonlyArray<unknown>]> =>
          block._tag === "Misconfigured"
            ? [
                [
                  block.id,
                  block.errors.map((e): ReadonlyArray<unknown> => [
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

/** The tree's top-level nodes, each as its type, and a block node's index. */
const topLevel = (tree: TreeNode) =>
  (tree.children ?? []).map((node) =>
    node.type === "block" ? `block ${String(node["index"])}` : node.type,
  )

const THREE_CHAPTERS = [
  "# Deploy",
  "",
  "Read this first.",
  "",
  '<Chapter id="set_up" title="Set up">',
  "",
  "## Prepare",
  "",
  '<Run id="prepare" command="echo ready" outputs={["workspace"]} />',
  "",
  "</Chapter>",
  "",
  '<Chapter id="ship" title="Deploy">',
  "",
  '<Run id="deploy" command="echo $W" env={{ W: "{{ .outputs.prepare.workspace }}" }} />',
  "",
  "</Chapter>",
  "",
  '<Chapter title="Verify">',
  "",
  "Check it.",
  "",
  "</Chapter>",
].join("\n")

describe("Chapter", () => {
  it("sends the window its title as written, and no status", async () => {
    const { block, shown } = await opened(THREE_CHAPTERS, ({ document, view }) =>
      Effect.map(view("set_up"), (got) => ({ block: document.blocks[0], shown: got })),
    )
    expect(block).toMatchObject({
      _tag: "Configured",
      tag: "Chapter",
      class: "display",
      id: "set_up",
      title: "Set up",
      step: false,
      effects: [],
      props: { title: "Set up" },
      page: { noun: "chapter" },
    })
    expect(block).not.toHaveProperty("markdown")
    expect(asDisplay(shown)).not.toHaveProperty("status")
    expect(shown.actions).toEqual([])
  })

  it("is drawn without an id, and is never a progress step", async () => {
    const blocks = await opened(THREE_CHAPTERS, ({ document }) => Effect.succeed(document.blocks))
    expect(
      blocks
        .filter((b) => b.tag === "Chapter")
        .map((b): ReadonlyArray<unknown> => [b._tag, b.id, b._tag === "Configured" && b.step]),
    ).toEqual([
      ["Configured", "set_up", false],
      ["Configured", "ship", false],
      ["Configured", undefined, false],
    ])
  })

  it("holds what is written inside it, and leaves what is outside every chapter at the top", async () => {
    const tree = await opened(THREE_CHAPTERS, ({ document }) => Effect.succeed(document.tree))
    expect(topLevel(tree)).toEqual(["heading", "paragraph", "block 0", "block 2", "block 4"])
    const [setUp, ship, verify] = (tree.children ?? []).slice(2)
    expect(setUp?.children?.map((node) => node.type)).toEqual(["heading", "block"])
    expect(setUp?.children?.[1]?.["index"]).toBe(1)
    expect(ship?.children?.map((node) => node["index"])).toEqual([3])
    expect(verify?.children).toEqual([
      { type: "paragraph", children: [{ type: "text", value: "Check it." }] },
    ])
  })

  it("leaves the blocks inside it the runbook's: each a step, reading a block in another chapter", async () => {
    const { blocks, prepare, deploy } = await opened(
      THREE_CHAPTERS,
      ({ document, view }) =>
        Effect.all({
          blocks: Effect.succeed(document.blocks),
          prepare: view("prepare"),
          deploy: view("deploy"),
        }),
      true,
    )
    expect(
      blocks.map((b): ReadonlyArray<unknown> => [b.id, b._tag === "Configured" && b.step]),
    ).toEqual([
      ["set_up", false],
      ["prepare", true],
      ["ship", false],
      ["deploy", true],
      [undefined, false],
    ])
    expect(statusOf(prepare)).toEqual({ _tag: "Idle" })
    expect(statusOf(deploy)).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("prepare"), capability: "run" }],
    })
  })

  it("shares one set of ids with every chapter", async () => {
    expect(
      await errorsIn(
        [
          '<Chapter title="One">',
          "",
          '<Run id="deploy" command="echo one" />',
          "",
          "</Chapter>",
          "",
          '<Chapter title="Two">',
          "",
          '<Run id="deploy" command="echo two" />',
          "",
          "</Chapter>",
        ].join("\n"),
      ),
    ).toEqual([
      [
        "deploy",
        [
          [
            "duplicateId",
            9,
            '<Run> on line 3 already has the id "deploy". Each block needs its own id.',
          ],
        ],
      ],
    ])
  })

  it("needs a title with text in it", async () => {
    expect(
      await errorsIn(
        [
          '<Chapter id="untitled">',
          "",
          "One.",
          "",
          "</Chapter>",
          "",
          '<Chapter id="blank" title="  ">',
          "",
          "Two.",
          "",
          "</Chapter>",
          "",
          '<Chapter id="number" title={42}>',
          "",
          "Three.",
          "",
          "</Chapter>",
        ].join("\n"),
      ),
    ).toEqual([
      ["untitled", [["badProp", 1, "<Chapter> needs the `title` prop."]]],
      [
        "blank",
        [
          [
            "badProp",
            7,
            'the `title` prop of <Chapter>: it holds no text: name the chapter, such as title="Deploy"',
          ],
        ],
      ],
      ["number", [["badProp", 13, "the `title` prop of <Chapter>: Expected string"]]],
    ])
  })

  it("is a page at the top of the runbook, an untitled one too, and an error inside a block or another chapter", async () => {
    const runbook = [
      '<Chapter id="outer" title="Outer">',
      "",
      '<Chapter id="inner" title="Inner">',
      "",
      "Inner text.",
      "",
      "</Chapter>",
      "",
      "</Chapter>",
      "",
      '<Run id="task" command="ls">',
      "",
      '<Chapter id="in_task" title="In a task" />',
      "",
      "</Run>",
      "",
      '<Chapter id="untitled">',
      "",
      "Untitled text.",
      "",
      "</Chapter>",
    ].join("\n")
    const blocks = await opened(runbook, ({ document }) => Effect.succeed(document.blocks))
    expect(
      blocks.map((b): ReadonlyArray<unknown> => [
        b.id,
        b._tag,
        b.class === "display" ? b.page : undefined,
      ]),
    ).toEqual([
      ["outer", "Configured", { noun: "chapter" }],
      ["inner", "Misconfigured", undefined],
      ["task", "Configured", undefined],
      ["in_task", "Misconfigured", undefined],
      ["untitled", "Misconfigured", { noun: "chapter" }],
    ])
    const nested =
      "A <Chapter> must be at the top level of the runbook, not inside another block or chapter."
    expect(await errorsIn(runbook)).toEqual([
      ["inner", [["nestedPage", 3, nested]]],
      ["in_task", [["nestedPage", 13, nested]]],
      ["untitled", [["badProp", 17, "<Chapter> needs the `title` prop."]]],
    ])
  })

  it("takes no description, with a warning: nothing would show it", async () => {
    const warnings = await opened(
      '<Chapter title="Set up" description="Shown nowhere">\n\nText.\n\n</Chapter>',
      ({ document }) => Effect.succeed(document.warnings),
    )
    expect(warnings.map((w) => [w.code, w.location.span.start.line, w.message])).toEqual([
      ["unknownProp", 1, "<Chapter> has no `description` prop, so it is ignored."],
    ])
  })

  it("takes inputsId, and the session fills its title from the form", async () => {
    const runbook = [
      '<Form id="app">',
      "```yaml",
      "- name: name",
      "  type: string",
      "  default: hello-world",
      "```",
      "</Form>",
      "",
      '<Chapter id="ship" title="Deploy {{ .inputs.name }}" inputsId="app">',
      "",
      "Ship it.",
      "",
      "</Chapter>",
    ].join("\n")
    const { warnings, written, shown } = await opened(runbook, ({ document, session }) =>
      Effect.map(session, (got) => ({
        warnings: document.warnings,
        written: document.blocks[1],
        shown: got.shown,
      })),
    )
    expect(warnings).toEqual([])
    expect(written).toMatchObject({ props: { title: "Deploy {{ .inputs.name }}" } })
    expect(shown).toEqual([
      { index: 1, title: "Deploy hello-world", props: { title: "Deploy hello-world" } },
    ])
  })
})
