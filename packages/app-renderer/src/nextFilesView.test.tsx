import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  BlockId,
  BlockView,
  DocumentBlock,
  DocumentView,
  NextFiles,
  NextFilesVersion,
  SessionId,
  Settings,
  type ShownView,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fails, fakeMain } from "./fakeMain.ts"
import { type Following, FollowingContext, followingOf } from "./following.ts"
import { makeNotKeptStore } from "./hidden.ts"
import { makeLiveStore } from "./live.ts"
import { NO_NEXT_FILES, type NextFilesShown, type NextFilesStore } from "./nextFiles.ts"
import { updateOffer } from "./nextFilesView.tsx"
import { makeReloadingStore } from "./reload.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installDom } from "./testDom.ts"

// What a task that renders its output shows of its next run, above its
// buttons, and the store that reads it, against a main that answers
// `GetNextFiles` as a test says.

const uninstall = installDom()
afterAll(uninstall)
const { Markdown } = await import("./markdown.tsx")
const { cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

const RUNBOOK = "/work/demo/runbook.mdx"
const SESSION = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
const V2 = Schema.decodeSync(NextFilesVersion)("2".repeat(32))
const VPC = Schema.decodeSync(BlockId)("vpc")
const FOLDER = "/work/s1/generated"

/** The next files the engine keeps, at `version`, of `files`, of `total` in all. */
const nextOf = (
  version: NextFilesVersion,
  files: ReadonlyArray<unknown>,
  total = files.length,
): NextFiles => Schema.decodeUnknownSync(NextFiles)({ version, folder: FOLDER, files, total })

const MAIN_TF = {
  path: "main.tf",
  change: "modified",
  additions: 1,
  deletions: 1,
  diff: {
    _tag: "Lines",
    lines: [
      { kind: "deletion", text: 'name = "main"' },
      { kind: "addition", text: 'name = "edge"' },
      { kind: "context", text: 'cidr = "10.0.0.0/16"' },
    ],
  },
}
const PROD = {
  path: "prod.tfvars",
  change: "created",
  additions: 1,
  deletions: 0,
  diff: { _tag: "Lines", lines: [{ kind: "addition", text: "env" }] },
}
const DEV = {
  path: "dev.tfvars",
  change: "deleted",
  additions: 0,
  deletions: 1,
  diff: { _tag: "Lines", lines: [{ kind: "deletion", text: "env" }] },
}
const BIG = {
  path: "big.bin",
  change: "modified",
  additions: 0,
  deletions: 0,
  diff: { _tag: "TooLarge" },
}

/** A store that shows `shown` for every open view, and records each view opened. */
const storeShowing = (
  shown: NextFilesShown | undefined,
  opened: string[] = [],
): NextFilesStore => ({
  get: () => shown,
  subscribe: () => () => {},
  open: (block, version) => {
    opened.push(`${block} ${version}`)
    return () => {}
  },
})

const VIEW = Schema.decodeUnknownSync(BlockView)({
  block: "vpc",
  tag: "Example",
  class: "task",
  status: { _tag: "Done", outcome: "success" },
  actions: ["run", "reset"],
  outputs: {},
  labels: { run: "Generate", running: "Generating", again: "Update" },
})

const BLOCK = Schema.decodeUnknownSync(DocumentBlock)({
  _tag: "Configured",
  index: 0,
  id: "vpc",
  tag: "Example",
  block: "Example",
  class: "task",
  span: SPAN,
  step: true,
  effects: ["files"],
})

/** The block as a reset leaves it: not run, though what it wrote is still there. */
const RESET_VIEW = Schema.decodeUnknownSync(BlockView)({
  block: "vpc",
  tag: "Example",
  class: "task",
  status: { _tag: "Idle" },
  actions: ["run"],
  outputs: {},
  labels: { run: "Generate", running: "Generating", again: "Update" },
})

/** The window following a session whose task vpc, which renders its output, shows `nextFiles`, its store `store`. */
const following = (
  nextFiles: ShownView["nextFiles"],
  store: NextFilesStore,
  asked: ViewRequest[] = [],
  view: BlockView = VIEW,
): Following => {
  const live = makeLiveStore()
  live.set({
    blocks: new Map([[view.block, view]]),
    shown: new Map([[0, { index: 0, ...(nextFiles === undefined ? {} : { nextFiles }) }]]),
  })
  return {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    nextFiles: store,
    act: (_block, request) =>
      Effect.sync(() => {
        asked.push(request)
        return undefined
      }),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
  }
}

const draw = (value: Following) =>
  render(
    <FollowingContext value={value}>
      <Markdown
        document={{
          tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
          blocks: [BLOCK],
        }}
        runbook={RUNBOOK}
        session={SESSION}
      />
    </FollowingContext>,
  )

const frame = () => {
  const found = document.getElementById("runbook-block-vpc")
  if (found === null) throw new Error("The page drew no frame for vpc.")
  return found
}

/** The rows of a file's card: each line's prefix and text. */
const rowsOf = (path: string) =>
  Array.from(
    frame().querySelectorAll(`[data-testid="next-file-${path}"] tbody tr`),
    (row) =>
      `${row.querySelector(".files-diff-prefix")?.textContent ?? ""}${row.querySelector(".files-diff-text")?.textContent ?? ""}`,
  )

const buttonNames = () =>
  Array.from(frame().querySelectorAll(".block-actions button"), (button) => [
    button.textContent,
    (button as HTMLButtonElement).disabled,
  ])

describe("what Update would write, above a task's buttons", () => {
  it("lists each file it would add, change and remove, with its lines, and Update names the version shown", async () => {
    const user = userEvent.setup()
    const asked: ViewRequest[] = []
    const opened: string[] = []
    const next = nextOf(V2, [DEV, MAIN_TF, PROD])
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next }, opened),
        asked,
      ),
    )
    expect(opened).toEqual([`vpc ${V1}`])
    expect(screen.getByRole("region", { name: "What Update would change" })).toBeDefined()
    expect(frame().querySelector(".next-files-summary")?.textContent).toBe(
      `Update would change 3 files in ${FOLDER}:`,
    )
    expect(
      Array.from(frame().querySelectorAll(".next-files .files-diff-toggle"), (toggle) => [
        toggle.getAttribute("aria-description"),
        toggle.textContent,
      ]),
    ).toEqual([
      ["Deleted", "dev.tfvars -1"],
      ["Modified", "main.tf +1 -1"],
      ["Added", "prod.tfvars +1"],
    ])
    expect(rowsOf("main.tf")).toEqual(['-name = "main"', '+name = "edge"', ' cidr = "10.0.0.0/16"'])
    expect(rowsOf("dev.tfvars")).toEqual(["-env"])
    expect(buttonNames()).toEqual([["Update", false]])
    await user.click(screen.getByRole("button", { name: "Update" }))
    // The version the person read, the engine's newer one, not the state's.
    expect(asked).toEqual([{ _tag: "RunBlock", nextFilesVersion: V2 }])
  })

  it("folds a file's lines behind its header", async () => {
    const user = userEvent.setup()
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, [MAIN_TF]) }),
      ),
    )
    await user.click(screen.getByRole("button", { name: /^main\.tf/ }))
    expect(rowsOf("main.tf")).toEqual([])
  })

  it("says there is nothing to update, and offers no Update, when it would change nothing", () => {
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, []) }),
      ),
    )
    expect(frame().querySelector(".next-files-note")?.textContent).toBe(
      `Nothing to update: the files in ${FOLDER} are as it would write them.`,
    )
    expect(buttonNames()).toEqual([])
  })

  it("holds Update while it renders, or while the window reads the files, or can't", () => {
    const checking = "Checking what Update would change…"
    for (const [state, shown] of [
      [{ _tag: "Rendering" }, undefined],
      [{ _tag: "Rendered", version: V1 }, { _tag: "Reading" }],
      [{ _tag: "Rendered", version: V1 }, undefined],
    ] as const) {
      draw(following(state, storeShowing(shown)))
      expect(frame().querySelector(".next-files-note")?.textContent).toBe(checking)
      expect(buttonNames()).toEqual([["Update", true]])
      cleanup()
    }
    const line = "This runbook's session closed, so what Update would write can't be shown."
    draw(following({ _tag: "Rendered", version: V1 }, storeShowing({ _tag: "Failed", line })))
    expect(frame().querySelector(".next-files-note")?.textContent).toBe(line)
    expect(buttonNames()).toEqual([["Update", true]])
  })

  it("says why a render failed, and offers Update, which renders again", async () => {
    const user = userEvent.setup()
    const asked: ViewRequest[] = []
    draw(
      following(
        { _tag: "Failed", message: "The template could not be rendered: no such key" },
        NO_NEXT_FILES,
        asked,
      ),
    )
    expect(frame().querySelector(".next-files-note")?.textContent).toBe(
      "Update can't show what it would change: The template could not be rendered: no such key",
    )
    await user.click(screen.getByRole("button", { name: "Update" }))
    expect(asked).toEqual([{ _tag: "RunBlock" }])
  })

  it("says how many more files it would change than it lists, and why a file has no lines", () => {
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, [BIG, MAIN_TF], 503) }),
      ),
    )
    expect(frame().querySelector(".next-files-summary")?.textContent).toBe(
      `Update would change 503 files in ${FOLDER}:`,
    )
    expect(
      frame().querySelector('[data-testid="next-file-big.bin"] .files-note')?.textContent,
    ).toBe("A version of this file is larger than 512.0 KB, too large to diff inline.")
    expect(frame().querySelector(".next-files > p:last-child")?.textContent).toBe(
      "501 more files it would change aren't shown: the view lists at most 500.",
    )
  })

  it("says how many lines of a file it lists no more of, and why a file whose lines don't fit has none", () => {
    const cut = {
      ...MAIN_TF,
      path: "long.log",
      diff: { ...MAIN_TF.diff, more: 4_999 },
    }
    const skipped = { ...PROD, path: "later.log", diff: { _tag: "Skipped" } }
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, [cut, skipped]) }),
      ),
    )
    expect(rowsOf("long.log")).toEqual([
      '-name = "main"',
      '+name = "edge"',
      ' cidr = "10.0.0.0/16"',
    ])
    expect(
      frame().querySelector('[data-testid="next-file-long.log"] .files-note')?.textContent,
    ).toBe(
      "4,999 more lines of this file aren't shown: the view lists at most 5,000 lines of a file.",
    )
    expect(
      frame().querySelector('[data-testid="next-file-later.log"] .files-note')?.textContent,
    ).toBe(
      "The view shows at most 20,000 lines and 1.0 MB of diffs at once, so this file's isn't shown.",
    )
  })

  it("reads Update once a reset has undone the run, since the block still knows what it wrote, and offers it when nothing would change: the block is not done", async () => {
    const user = userEvent.setup()
    const asked: ViewRequest[] = []
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V2, [MAIN_TF]) }),
        asked,
        RESET_VIEW,
      ),
    )
    expect(buttonNames()).toEqual([["Update", false]])
    await user.click(screen.getByRole("button", { name: "Update" }))
    expect(asked).toEqual([{ _tag: "RunBlock", nextFilesVersion: V2 }])
    cleanup()
    // Nothing to change, and the block is not done: its run, not none, which would leave it undone.
    const again: ViewRequest[] = []
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V2, []) }),
        again,
        RESET_VIEW,
      ),
    )
    expect(frame().querySelector(".next-files-note")?.textContent).toBe(
      `Nothing to update: the files in ${FOLDER} are as it would write them.`,
    )
    await user.click(screen.getByRole("button", { name: "Update" }))
    expect(again).toEqual([{ _tag: "RunBlock" }])
  })

  it("marks an invisible character, a tab and a line break in a file's name, as the name of a file the template made may hold them", () => {
    const named = (path: string) => ({ ...PROD, path })
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({
          _tag: "Read",
          next: nextOf(V1, [
            named("evil\u202Etxt.exe"),
            named("two\nlines.txt"),
            named("plain.txt"),
          ]),
        }),
      ),
    )
    expect(
      Array.from(
        frame().querySelectorAll(".next-files .files-card-path"),
        (path) => path.textContent,
      ),
    ).toEqual(["evil[U+202E]txt.exe", "two[U+000A]lines.txt", "plain.txt"])
    expect(frame().textContent).not.toContain("\u202E")
  })

  it("draws nothing, and Generate as it is, for a task that shows no next files", async () => {
    const user = userEvent.setup()
    const asked: ViewRequest[] = []
    const opened: string[] = []
    draw(following(undefined, storeShowing(undefined, opened), asked))
    expect(frame().querySelector(".next-files, .next-files-note")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Update" }))
    expect(asked).toEqual([{ _tag: "RunBlock" }])
    expect(opened).toEqual([])
  })
})

describe("what Update offers", () => {
  it("is a run as it is, waiting, nothing, or Update at the version read", () => {
    const read = (files: ReadonlyArray<unknown>): NextFilesShown => ({
      _tag: "Read",
      next: nextOf(V2, files),
    })
    expect(updateOffer(undefined, undefined)).toEqual({ _tag: "Run" })
    expect(updateOffer({ _tag: "Failed", message: "x" }, undefined)).toEqual({ _tag: "Run" })
    expect(updateOffer({ _tag: "Rendering" }, read([MAIN_TF]))).toEqual({ _tag: "Waiting" })
    expect(updateOffer({ _tag: "Rendered", version: V1 }, { _tag: "Reading" })).toEqual({
      _tag: "Waiting",
    })
    expect(updateOffer({ _tag: "Rendered", version: V1 }, read([]))).toEqual({ _tag: "Nothing" })
    // A block that is not done has a run to make, though nothing would change.
    expect(updateOffer({ _tag: "Rendered", version: V1 }, read([]), false)).toEqual({ _tag: "Run" })
    expect(updateOffer({ _tag: "Rendered", version: V1 }, read([MAIN_TF]))).toEqual({
      _tag: "Update",
      version: V2,
    })
  })
})

const SETTINGS = Schema.decodeUnknownSync(Settings)({
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
})

const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [],
  warnings: [],
})

describe("the window reading a task's next files", () => {
  /** A follower of a main that answers `GetNextFiles` with `answer`, and runs `test`. */
  const reading = (
    answer: unknown,
    test: (
      following: Following,
      changes: Queue.Queue<void>,
      asked: () => ReadonlyArray<unknown>,
    ) => Effect.Effect<void>,
  ) => {
    const main = fakeMain((tag) =>
      tag === "GetNextFiles" || tag === "RunBlock" ? answer : undefined,
    )
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const follower = followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
            document: OPENED,
            settings: SETTINGS,
          })
          const changes = yield* Queue.unbounded<void>()
          follower.nextFiles.subscribe(() => Queue.offerUnsafe(changes, undefined))
          yield* test(follower, changes, () =>
            main.asked.flatMap(({ tag, payload }) =>
              tag === "GetNextFiles" || tag === "RunBlock" ? [{ tag, payload }] : [],
            ),
          )
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  }

  it("reads them once a view opens at a version, keeps the same answer for React, and drops it once the view closes", async () => {
    const next = nextOf(V1, [MAIN_TF])
    await reading(Schema.encodeSync(NextFiles)(next), (follower, changes, asked) =>
      Effect.gen(function* () {
        expect(follower.nextFiles.get(VPC, V1)).toBeUndefined()
        const close = follower.nextFiles.open(VPC, V1)
        expect(follower.nextFiles.get(VPC, V1)).toEqual({ _tag: "Reading" })
        while (follower.nextFiles.get(VPC, V1)?._tag !== "Read") yield* Queue.take(changes)
        expect(follower.nextFiles.get(VPC, V1)).toEqual({ _tag: "Read", next })
        expect(follower.nextFiles.get(VPC, V1)).toBe(follower.nextFiles.get(VPC, V1))
        expect(follower.nextFiles.get(VPC, V2)).toBeUndefined()
        expect(asked()).toEqual([
          { tag: "GetNextFiles", payload: { session: SESSION, block: "vpc" } },
        ])
        close()
        expect(follower.nextFiles.get(VPC, V1)).toBeUndefined()
      }),
    )
  })

  it("shows a render the engine no longer keeps as on its way, and a failure as a line", async () => {
    await reading(fails({ _tag: "NoNextFiles", block: "vpc" }), (follower, changes, asked) =>
      Effect.gen(function* () {
        follower.nextFiles.open(VPC, V1)
        while (asked().length === 0) yield* Effect.sleep("5 millis")
        yield* Effect.sleep("30 millis")
        expect(follower.nextFiles.get(VPC, V1)).toEqual({ _tag: "Reading" })
        expect(Queue.sizeUnsafe(changes)).toBeGreaterThan(0)
      }),
    )
    await reading(fails({ _tag: "UnknownSession", session: SESSION }), (follower, changes) =>
      Effect.gen(function* () {
        follower.nextFiles.open(VPC, V1)
        while (follower.nextFiles.get(VPC, V1)?._tag !== "Failed") yield* Queue.take(changes)
        expect(follower.nextFiles.get(VPC, V1)).toEqual({
          _tag: "Failed",
          line: "This runbook's session closed, so what Update would write can't be shown.",
        })
      }),
    )
  })

  it("sends Update's version with its run", async () => {
    await reading({ _tag: "Started", run: "r-1" }, (follower, _changes, asked) =>
      Effect.gen(function* () {
        yield* follower.act(VPC, { _tag: "RunBlock", nextFilesVersion: V1 })
        expect(asked()).toEqual([
          {
            tag: "RunBlock",
            payload: { session: SESSION, block: "vpc", nextFilesVersion: V1 },
          },
        ])
      }),
    )
  })
})
