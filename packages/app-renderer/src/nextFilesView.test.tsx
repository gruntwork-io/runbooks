import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  BlockId,
  BlockView,
  DocumentBlock,
  DocumentView,
  NextFiles,
  type NextFilesState,
  NextFilesVersion,
  SessionId,
  Settings,
  type ShownView,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fails, fakeMain } from "./fakeMain.ts"
import { WaitingContext } from "./files/pendingStore.ts"
import { FilesRevealContext, type Reveal, type RevealStore } from "./files/reveal.ts"
import { type Following, FollowingContext, followingOf } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { NO_NEXT_FILES, type NextFilesShown, type NextFilesStore } from "./nextFiles.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeStore } from "./store.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { partIn, partsIn, stateOf } from "./test-utils/parts.ts"
import { installDom } from "./testDom.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")
const { updateOffer } = await import("./nextFilesView.tsx")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

const RUNBOOK = "/work/demo/runbook.mdx"
const SESSION = "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
const V2 = Schema.decodeSync(NextFilesVersion)("2".repeat(32))
const VPC = Schema.decodeSync(BlockId)("vpc")
const FOLDER = "/work/s1/generated"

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

/** As a browser does: each keydown nobody prevents clicks what has the focus. */
const enter = (repeat: boolean) => {
  const on = document.activeElement ?? document.body
  if (fireEvent.keyDown(on, { key: "Enter", repeat })) fireEvent.click(on)
}
const holdEnter = () => {
  for (let turn = 0; turn < 8; turn++) enter(turn > 0)
}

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

const VIEW = Schema.decodeUnknownSync(BlockView)(
  withCanRun({
    block: "vpc",
    tag: "Example",
    class: "task",
    status: { _tag: "Done", outcome: "success" },
    actions: ["run", "reset"],
    outputs: {},
    labels: { run: "Generate", running: "Generating", again: "Update" },
  }),
)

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

const RESET_VIEW = Schema.decodeUnknownSync(BlockView)(
  withCanRun({
    block: "vpc",
    tag: "Example",
    class: "task",
    status: { _tag: "Idle" },
    actions: ["run"],
    outputs: {},
    labels: { run: "Generate", running: "Generating", again: "Update" },
  }),
)

const following = (
  nextFiles: ShownView["nextFiles"],
  store: NextFilesStore,
  asked: ViewRequest[] = [],
  view: BlockView = VIEW,
  settings?: Settings,
): Following => {
  const live = makeLiveStore()
  live.set({
    blocks: new Map([[view.block, view]]),
    shown: new Map([[0, { index: 0, ...(nextFiles === undefined ? {} : { nextFiles }) }]]),
  })
  return fakeFollowing({
    live,
    settings: makeSettingsStore(settings),
    nextFiles: store,
    act: (_block, request) =>
      Effect.sync(() => {
        asked.push(request)
        return undefined
      }),
  })
}

const revealsInto = (asked: Reveal[]): RevealStore => ({
  get: () => asked.at(-1),
  subscribe: () => () => {},
  request: (block, tab, file) => {
    asked.push({ block, tab, file })
  },
  drop: () => {},
})

const waitingStoreOf = (next?: NextFiles) =>
  makeStore<ReadonlyMap<string, NextFiles>>(new Map(next === undefined ? [] : [["vpc", next]]))

const draw = (value: Following, reveals: Reveal[] = [], waiting = waitingStoreOf()) =>
  render(
    <WaitingContext value={waiting}>
      <FollowingContext value={value}>
        <FilesRevealContext value={revealsInto(reveals)}>
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [BLOCK],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FilesRevealContext>
      </FollowingContext>
    </WaitingContext>,
  )

const frame = () => {
  const found = document.getElementById("runbook-block-vpc")
  if (found === null) throw new Error("The page drew no frame for vpc.")
  return found
}

const said = () =>
  partsIn(frame(), "block-written-row").map((row) => [
    row.getAttribute("data-tone"),
    row.textContent,
  ])

const buttonNames = () =>
  partsIn(frame(), "block-actions")
    .flatMap((actions) => [...actions.querySelectorAll("button")])
    .map((button) => [button.textContent, stateOf(button) === "off"])

describe("what a task's block says of its files, above its buttons", () => {
  const WROTE = Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      ...Schema.encodeSync(BlockView)(VIEW),
      files: [
        { path: `${FOLDER}/main.tf`, change: "modified" },
        { path: `${FOLDER}/prod.tfvars`, change: "created" },
        { path: `${FOLDER}/dev.tfvars`, change: "deleted" },
      ],
    }),
  )
  const withSettings = (changes: Partial<Settings>) => ({ ...SETTINGS, ...changes })
  const waiting = (waits: string, files: ReadonlyArray<unknown> = [MAIN_TF, PROD]) =>
    Schema.decodeUnknownSync(NextFiles)({
      version: V2,
      folder: FOLDER,
      files,
      total: files.length,
      waits,
    })

  it("says what the run wrote, and opens Changed files at the block, with no Update while nothing would change", async () => {
    const user = userEvent.setup()
    const reveals: Reveal[] = []
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, []) }),
        [],
        WROTE,
      ),
      reveals,
    )
    expect(screen.getByRole("region", { name: "What the block wrote" })).toBeDefined()
    expect(said()).toEqual([[null, "Wrote 2 files · removed 1Changed files"]])
    expect(partIn(frame(), "next-files-note")).toBeNull()
    expect(buttonNames()).toEqual([])
    await user.click(screen.getByRole("button", { name: "Changed files" }))
    expect(reveals).toEqual([{ block: VPC, tab: "changed", file: `${FOLDER}/main.tf` }])
  })

  it.each([
    [
      "writes in two places",
      [
        { path: "/work/s1/infra/main.tf", change: "created" },
        { path: `${FOLDER}/main.tf`, change: "created" },
      ],
      {},
    ],
    ["only deleted files", [{ path: `${FOLDER}/dev.tfvars`, change: "deleted" }], {}],
    [
      "has a cut list",
      [{ path: `${FOLDER}/main.tf`, change: "created" }],
      { filesTruncated: true },
    ],
  ])("sends the first file listed with Changed files when the run %s", async (_, files, more) => {
    const reveals: Reveal[] = []
    const ran = Schema.decodeUnknownSync(BlockView)(
      withCanRun({
        ...Schema.encodeSync(BlockView)(VIEW),
        files,
        ...more,
      }),
    )
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, []) }),
        [],
        ran,
      ),
      reveals,
    )
    await userEvent.setup().click(screen.getByRole("button", { name: "Changed files" }))
    expect(reveals).toEqual([{ block: VPC, tab: "changed", file: files[0]?.path }])
  })

  it("says why changes wait, lists none of them in the block, and Accept all runs it at the version read", async () => {
    const user = userEvent.setup()
    const asked: ViewRequest[] = []
    const opened: string[] = []
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: waiting("autoAcceptOff") }, opened),
        asked,
        WROTE,
        withSettings({ autoAccept: false }),
      ),
      [],
      waitingStoreOf(waiting("autoAcceptOff")),
    )
    expect([...new Set(opened)]).toEqual([`vpc ${V1}`])
    expect(said()).toEqual([
      [null, "Last run wrote 2 files · removed 1Changed files"],
      ["waits", "2 changes wait: Auto-accept is off.Accept all"],
    ])
    expect(
      frame().querySelector("[data-testid^='diff-file-'], [data-testid^='next-file-']"),
    ).toBeNull()
    expect(buttonNames()).toEqual([])
    const accept = screen.getByRole("button", seenAs("Accept all"))
    expect(accept.getAttribute("aria-label")).toBe("Accept all: vpc")
    await user.click(accept)
    expect(asked).toEqual([{ _tag: "RunBlock", nextFilesVersion: V2 }])
  })

  it("says Last run while changes wait, through a check, reading only the next run's line aloud", () => {
    const ran = (run: string) =>
      Schema.decodeUnknownSync(BlockView)(
        withCanRun({
          ...Schema.encodeSync(BlockView)(WROTE),
          log: { run, offset: 0, total: 0, lines: [] },
        }),
      )
    const next = waiting("autoAcceptOff")
    const changes = waitingStoreOf(next)
    const live = makeLiveStore()
    const show = (run: string, nextFiles: NextFilesState) =>
      act(() => {
        live.set({
          blocks: new Map([[VPC, ran(run)]]),
          shown: new Map([[0, { index: 0, nextFiles }]]),
        })
      })
    show("r-1", { _tag: "Rendered", version: V1 })
    const value = following(
      { _tag: "Rendered", version: V1 },
      storeShowing({ _tag: "Read", next }),
      [],
      ran("r-1"),
      withSettings({ autoAccept: false }),
    )
    draw({ ...value, live }, [], changes)
    const written = () => {
      const [row] = partsIn(frame(), "block-written-row")
      return [row?.textContent, row?.getAttribute("role")]
    }
    const last = "Last run wrote 2 files · removed 1Changed files"
    const plain = "Wrote 2 files · removed 1Changed files"
    expect(written()).toEqual([last, null])
    expect([frame().dataset["look"], frame().dataset["outcome"]]).toEqual([
      "changesWait",
      "success",
    ])
    expect(partIn(frame(), "block-foot")?.getAttribute("data-panel-tone")).toBe("warn")
    show("r-1", { _tag: "Rendering" })
    expect(written()).toEqual([last, null])
    act(() => {
      changes.set(new Map())
    })
    expect(written()).toEqual([plain, null])
    show("r-2", { _tag: "Rendering" })
    expect(written()).toEqual([plain, "status"])
  })

  it("accepts once while Enter is held", () => {
    const asked: ViewRequest[] = []
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: waiting("autoAcceptOff") }),
        asked,
        WROTE,
        withSettings({ autoAccept: false }),
      ),
    )
    screen.getByRole("button", seenAs("Accept all")).focus()
    holdEnter()
    expect(asked).toHaveLength(1)
  })

  it.each([
    [
      "agentChange",
      "An AI agent may have changed something it uses: 1 change waits for you.Accept all",
    ],
    ["noPersonChange", "You didn't change its inputs: 1 change waits for you.Accept all"],
    ["lastRunFailed", "The last run failed: 1 change waits.Accept all"],
    ["blockReset", "The block was reset: 1 change waits.Accept all"],
    [
      "instructionMode",
      "Instruction mode is on: 1 change waits. Nothing is written until it is off.",
    ],
  ])("says a change waits for %s, with Accept all but in instruction mode", (waits, line) => {
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: waiting(waits, [MAIN_TF]) }),
      ),
    )
    expect(said()).toEqual([["waits", line]])
  })

  it("sends a block whose files are only held to the Pending tab, saying why it holds them", async () => {
    const user = userEvent.setup()
    const reveals: Reveal[] = []
    const held = { ...MAIN_TF, edited: "changed", state: "held" }
    const next = Schema.decodeUnknownSync(NextFiles)({
      version: V2,
      folder: FOLDER,
      files: [held],
      total: 1,
      edited: 1,
      held: 1,
    })
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next }),
        [],
        WROTE,
        withSettings({ editedFiles: "ask" }),
      ),
      reveals,
      waitingStoreOf(next),
    )
    expect(said()).toEqual([
      [null, "Last run wrote 2 files · removed 1 · 1 heldChanged files"],
      ["held", "1 file held: you changed it since the block wrote it.Review in Pending"],
    ])
    await user.click(screen.getByRole("button", { name: "Review in Pending" }))
    expect(reveals).toEqual([{ block: VPC, tab: "pending" }])
  })

  it("sends a block whose files are only kept to Changed files, saying Always use mine kept them", async () => {
    const user = userEvent.setup()
    const reveals: Reveal[] = []
    const kept = { ...MAIN_TF, edited: "changed", state: "kept" }
    const next = Schema.decodeUnknownSync(NextFiles)({
      version: V2,
      folder: FOLDER,
      files: [kept],
      total: 1,
      edited: 1,
      kept: 1,
    })
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next }),
        [],
        WROTE,
        withSettings({ editedFiles: "mine" }),
      ),
      reveals,
    )
    expect(said()).toEqual([
      [null, "Wrote 2 files · removed 1 · kept 1 of yoursChanged files"],
      ["kept", "Kept 1 file you changed, as Always use mine says.See them"],
    ])
    await user.click(screen.getByRole("button", { name: "See them" }))
    expect(reveals).toEqual([{ block: VPC, tab: "changed" }])
  })

  it.each([
    ["held", "ask", undefined, "2 held"],
    ["kept", "mine", undefined, "Kept 2 of yours"],
    ["held", "ask", true, "2 held"],
    ["kept", "mine", true, "Kept 2 of yours"],
  ] as const)(
    "says only that 2 files were %s under %s, past a run that wrote none or a change that wrote nothing (%j)",
    (state, editedFiles, wroteNothing, line) => {
      const files = [MAIN_TF, { ...PROD, change: "modified" }].map((file) => ({
        ...file,
        edited: "changed",
        state,
      }))
      const ranEmpty = Schema.decodeUnknownSync(BlockView)(
        withCanRun({
          ...Schema.encodeSync(BlockView)(VIEW),
          files: [],
        }),
      )
      draw(
        following(
          { _tag: "Rendered", version: V1 },
          storeShowing({
            _tag: "Read",
            next: Schema.decodeUnknownSync(NextFiles)({
              version: V2,
              folder: FOLDER,
              files,
              total: 2,
              edited: 2,
              [state]: 2,
              ...(wroteNothing === undefined ? {} : { wroteNothing }),
            }),
          }),
          [],
          wroteNothing === undefined ? ranEmpty : WROTE,
          withSettings({ editedFiles }),
        ),
      )
      expect(said()[0]).toEqual([null, `${line}Changed files`])
    },
  )

  it("says what a run that only removed files did", () => {
    const removed = Schema.decodeUnknownSync(BlockView)(
      withCanRun({
        ...Schema.encodeSync(BlockView)(VIEW),
        files: [{ path: `${FOLDER}/dev.tfvars`, change: "deleted" }],
      }),
    )
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, []) }),
        [],
        removed,
      ),
    )
    expect(said()).toEqual([[null, "Removed 1 fileChanged files"]])
  })

  it("says at least how many files it wrote when the engine cut their list", () => {
    const cut = Schema.decodeUnknownSync(BlockView)(
      withCanRun({
        ...Schema.encodeSync(BlockView)(WROTE),
        filesTruncated: true,
      }),
    )
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, []) }),
        [],
        cut,
      ),
    )
    expect(said()).toEqual([[null, "Wrote at least 2 files · removed at least 1Changed files"]])
  })

  it("says there is nothing to update, and offers no Update, when it would change nothing", () => {
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V1, []) }),
      ),
    )
    expect(partIn(frame(), "next-files-note")?.textContent).toBe(
      `Nothing to update: the files in ${FOLDER} are as it would write them.`,
    )
    expect(buttonNames()).toEqual([])
  })

  it("holds Update while it renders, or while the window reads the files, or can't", () => {
    const checking = "Checking what the template would change…"
    for (const [state, shown] of [
      [{ _tag: "Rendering" }, undefined],
      [{ _tag: "Rendered", version: V1 }, { _tag: "Reading" }],
      [{ _tag: "Rendered", version: V1 }, undefined],
    ] as const) {
      draw(following(state, storeShowing(shown)))
      expect(partIn(frame(), "next-files-note")?.textContent).toBe(checking)
      expect(buttonNames()).toEqual([["Update", true]])
      cleanup()
    }
    const line =
      "This session is closed, so what the template would write can't be shown. Open it again with Switch Session."
    draw(following({ _tag: "Rendered", version: V1 }, storeShowing({ _tag: "Failed", line })))
    expect(partIn(frame(), "next-files-note")?.textContent).toBe(line)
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
    expect(partIn(frame(), "next-files-note")?.textContent).toBe(
      "Can't show what the template would change: The template could not be rendered: no such key",
    )
    await user.click(screen.getByRole("button", seenAs("Update")))
    expect(asked).toEqual([{ _tag: "RunBlock" }])
  })

  it("offers Accept all, not Update, once a reset has undone the run with changes waiting, and Update when nothing would change: the block is not done", async () => {
    const user = userEvent.setup()
    const asked: ViewRequest[] = []
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: waiting("autoAcceptOff", [MAIN_TF]) }),
        asked,
        RESET_VIEW,
      ),
    )
    expect(buttonNames()).toEqual([])
    await user.click(screen.getByRole("button", seenAs("Accept all")))
    expect(asked).toEqual([{ _tag: "RunBlock", nextFilesVersion: V2 }])
    cleanup()
    const again: ViewRequest[] = []
    draw(
      following(
        { _tag: "Rendered", version: V1 },
        storeShowing({ _tag: "Read", next: nextOf(V2, []) }),
        again,
        RESET_VIEW,
      ),
    )
    expect(partIn(frame(), "next-files-note")?.textContent).toBe(
      `Nothing to update: the files in ${FOLDER} are as it would write them.`,
    )
    await user.click(screen.getByRole("button", seenAs("Update")))
    expect(again).toEqual([{ _tag: "RunBlock" }])
  })

  it("draws nothing, and Generate as it is, for a task that shows no next files", async () => {
    const user = userEvent.setup()
    const asked: ViewRequest[] = []
    const opened: string[] = []
    draw(following(undefined, storeShowing(undefined, opened), asked))
    expect(frame().querySelector("[data-testid^='next-file']")).toBeNull()
    await user.click(screen.getByRole("button", seenAs("Update")))
    expect(asked).toEqual([{ _tag: "RunBlock" }])
    expect(opened).toEqual([])
  })
})

describe("what Update offers", () => {
  it("is a run as it is, waiting, or nothing: the block's notice accepts what waits", () => {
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
    expect(updateOffer({ _tag: "Rendered", version: V1 }, { _tag: "Failed", line: "x" })).toEqual({
      _tag: "Waiting",
    })
    expect(updateOffer({ _tag: "Rendered", version: V1 }, read([]))).toEqual({ _tag: "Nothing" })
    expect(updateOffer({ _tag: "Rendered", version: V1 }, read([]), false)).toEqual({ _tag: "Run" })
    expect(updateOffer({ _tag: "Rendered", version: V1 }, read([MAIN_TF]))).toEqual({
      _tag: "Nothing",
    })
    expect(updateOffer({ _tag: "Rendered", version: V1 }, read([MAIN_TF]), false)).toEqual({
      _tag: "Nothing",
    })
  })
})

const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [],
  warnings: [],
})

describe("the window reading a task's next files", () => {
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
    for (const [failure, line] of [
      [
        { _tag: "UnknownSession", session: SESSION },
        "This session is closed, so what the template would write can't be shown. Open it again with Switch Session.",
      ],
      [
        { _tag: "Forbidden", command: "GetNextFiles", origin: "person", reason: "personOnly" },
        "Runbooks can't do that from this window, so what the template would write can't be shown. This is a fault in Runbooks: please report it. Details: GetNextFiles",
      ],
    ] as const)
      await reading(fails(failure), (follower, changes) =>
        Effect.gen(function* () {
          follower.nextFiles.open(VPC, V1)
          while (follower.nextFiles.get(VPC, V1)?._tag !== "Failed") yield* Queue.take(changes)
          expect(follower.nextFiles.get(VPC, V1)).toEqual({ _tag: "Failed", line })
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
