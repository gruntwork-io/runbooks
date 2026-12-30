import { afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  BlockView,
  DocumentView,
  NextFiles,
  NextFilesVersion,
  type NextFilesState,
} from "@runbooks/core/protocol"
import { makeLiveStore } from "../live.ts"
import type { NextFilesShown, NextFilesStore } from "../nextFiles.ts"
import { makePendingStore } from "./pendingStore.ts"
import { withCanRun } from "../test-utils/canRun.ts"

const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
const V2 = Schema.decodeSync(NextFilesVersion)("2".repeat(32))
const V3 = Schema.decodeSync(NextFilesVersion)("3".repeat(32))
const FOLDER = "/work/s1/generated"

const BLOCK = {
  _tag: "Configured",
  index: 0,
  id: "vpc",
  tag: "Example",
  block: "Example",
  class: "task",
  span: { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } },
  step: true,
  effects: ["files"],
}

const documentOf = (blocks: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children: [] },
    blocks,
    warnings: [],
  })

const viewOf = (
  status: unknown,
  actions: ReadonlyArray<string>,
  more: Record<string, unknown> = {},
) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block: "vpc",
      tag: "Example",
      class: "task",
      status,
      actions,
      outputs: {},
      ...more,
      labels: { run: "Generate", running: "Generating", again: "Update" },
    }),
  )

const fileOf = (path: string, kept: boolean) => ({
  path,
  change: "modified",
  additions: 1,
  deletions: 0,
  diff: { _tag: "Lines", lines: [{ kind: "addition", text: "x" }] },
  ...(kept ? { edited: "changed", state: "kept" } : {}),
})

const readOf = (version: NextFilesVersion, kept: number): NextFilesShown => {
  const files = [
    fileOf("plain.tf", false),
    ...Array.from({ length: kept }, (_, at) => fileOf(`${at}.tf`, true)),
  ]
  return {
    _tag: "Read",
    next: Schema.decodeUnknownSync(NextFiles)({
      version,
      folder: FOLDER,
      files,
      total: files.length,
      ...(kept === 0 ? {} : { edited: kept, kept }),
      waits: "autoAcceptOff",
    }),
  }
}

const stoppedRead = (state: "held" | "kept"): NextFilesShown => ({
  _tag: "Read",
  next: Schema.decodeUnknownSync(NextFiles)({
    version: V1,
    folder: FOLDER,
    files: [{ ...fileOf("a.tf", true), state }],
    total: 1,
    edited: 1,
    [state]: 1,
  }),
})

const DONE = { _tag: "Done", outcome: "success" }
const FAILED = { _tag: "Failed", error: { _tag: "TaskFailed", message: "It failed.", exitCode: 1 } }
const RUNNING = { _tag: "Running" }

const EMPTY = { _tag: "EmptyInput", block: "vpc", input: "region" }
const INVALID = { _tag: "WaitingFor", block: "form", capability: "values" }
const blockedBy = (...by: ReadonlyArray<unknown>) => ({ _tag: "Blocked", by })

const stops: Array<() => void> = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

const started = () => {
  const live = makeLiveStore()
  const answers = new Map<string, NextFilesShown>()
  const opened = new Set<NextFilesVersion>()
  const listeners = new Set<() => void>()
  const nextFiles: NextFilesStore = {
    get: (block, version) => (opened.has(version) ? answers.get(`${block} ${version}`) : undefined),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    open: (_, version) => {
      opened.add(version)
      return () => opened.delete(version)
    },
  }
  const store = makePendingStore(live, nextFiles)
  stops.push(store.start())
  const answer = (version: NextFilesVersion, shown: NextFilesShown) => {
    answers.set(`vpc ${version}`, shown)
    for (const listener of listeners) listener()
  }
  const show = (
    state: NextFilesState | undefined,
    status: unknown = DONE,
    {
      hidden = false,
      blocks = [BLOCK],
      actions = ["run", "reset"],
      run,
      byItself,
      instructionMode = false,
      canRun,
    }: {
      hidden?: boolean
      blocks?: ReadonlyArray<unknown>
      actions?: ReadonlyArray<string>
      run?: string
      byItself?: true
      instructionMode?: boolean
      canRun?: unknown
    } = {},
  ) =>
    live.set({
      blocks: new Map([
        [
          "vpc",
          viewOf(status, actions, {
            ...(run === undefined ? {} : { log: { run, offset: 0, total: 0, lines: [] } }),
            ...(byItself === undefined ? {} : { byItself }),
            ...(canRun === undefined ? {} : { canRun }),
          }),
        ],
      ]),
      instructionMode,
      document: documentOf(blocks),
      shown: new Map([
        [
          0,
          {
            index: 0,
            ...(state === undefined ? {} : { nextFiles: state }),
            ...(hidden ? { hidden: true as const } : {}),
          },
        ],
      ]),
    })
  const counts = () => [store.kept.get().map(({ next }) => next.kept), store.get().length]
  const groups = () => [store.held.get().map(({ next }) => next.total), store.get().length]
  const waiting = () => Array.from(store.waiting.get(), ([id, next]) => [id, next.total])
  const titles = () => store.get().map(({ title }) => title)
  return { answer, show, counts, groups, waiting, titles }
}

type Started = ReturnType<typeof started>

describe("the count of a block's files kept as the person changed them", () => {
  it("holds while the block renders again, runs with no next files, or renders a version not yet read, and takes the next read's count", () => {
    const rb = started()
    rb.answer(V1, readOf(V1, 2))
    rb.show({ _tag: "Rendered", version: V1 })
    const seen = [rb.counts()]
    rb.show({ _tag: "Rendering" })
    seen.push(rb.counts())
    rb.show(undefined, { _tag: "Running" })
    seen.push(rb.counts())
    rb.show({ _tag: "Rendered", version: V2 })
    seen.push(rb.counts())
    rb.answer(V2, readOf(V2, 1))
    seen.push(rb.counts())
    expect(seen).toEqual([
      [[2], 1],
      [[2], 0],
      [[2], 0],
      [[2], 0],
      [[1], 1],
    ])
  })

  it.each([
    [
      "is reset: no next files, and not running",
      (rb: Started) => rb.show(undefined, { _tag: "Idle" }),
    ],
    ["is hidden", (rb: Started) => rb.show({ _tag: "Rendering" }, DONE, { hidden: true })],
    [
      "is gone from the document",
      (rb: Started) => rb.show({ _tag: "Rendering" }, DONE, { blocks: [] }),
    ],
  ])("is gone once the block %s", (_, leaves) => {
    const rb = started()
    rb.answer(V1, readOf(V1, 2))
    rb.show({ _tag: "Rendered", version: V1 })
    rb.show({ _tag: "Rendering" })
    const before = rb.counts()
    leaves(rb)
    expect([before, rb.counts()]).toEqual([
      [[2], 0],
      [[], 0],
    ])
  })
})

describe("a block's groups as the Files button counts them", () => {
  it("hold while the block renders again, runs with no next files, or renders a version not yet read, and take the next read's, then those of a newer version that comes with no render between", () => {
    const rb = started()
    rb.answer(V1, readOf(V1, 2))
    rb.show({ _tag: "Rendered", version: V1 })
    const seen = [rb.groups()]
    rb.show({ _tag: "Rendering" })
    seen.push(rb.groups())
    rb.show(undefined, { _tag: "Running" })
    seen.push(rb.groups())
    rb.show({ _tag: "Rendered", version: V2 })
    seen.push(rb.groups())
    rb.answer(V2, readOf(V2, 1))
    seen.push(rb.groups())
    rb.answer(V3, readOf(V3, 0))
    rb.show({ _tag: "Rendered", version: V3 })
    seen.push(rb.groups())
    expect(seen).toEqual([
      [[3], 1],
      [[3], 0],
      [[3], 0],
      [[3], 0],
      [[2], 1],
      [[1], 1],
    ])
  })

  it("hold when a run's end is read before the block shows its next render", () => {
    const rb = started()
    rb.answer(V1, readOf(V1, 2))
    rb.show({ _tag: "Rendered", version: V1 })
    rb.show(undefined, { _tag: "Running" })
    rb.show(undefined)
    expect(rb.groups()).toEqual([[3], 0])
  })

  it.each([
    ["is reset", (rb: Started) => rb.show(undefined, { _tag: "Idle" })],
    [
      "can't run, with a field it needs empty",
      (rb: Started) => rb.show(undefined, DONE, { actions: ["reset"] }),
    ],
  ])("are gone once the block %s", (_, leaves) => {
    const rb = started()
    rb.answer(V1, readOf(V1, 2))
    rb.show({ _tag: "Rendered", version: V1 })
    rb.show({ _tag: "Rendering" })
    leaves(rb)
    expect(rb.groups()).toEqual([[], 0])
  })
})

describe("the name a block's changes wait under", () => {
  it("is the id as written for a blank title", () => {
    const rb = started()
    rb.answer(V1, readOf(V1, 0))
    rb.show({ _tag: "Rendered", version: V1 }, DONE, {
      blocks: [{ ...BLOCK, title: " ", idAsWritten: "my-vpc" }],
    })
    expect(rb.titles()).toEqual(["my-vpc"])
  })
})

describe("a block whose changes wait or are held", () => {
  /** Done by the run r-1, with the changes of its next render read. */
  const afterRun = (read: NextFilesShown = readOf(V1, 0)) => {
    const rb = started()
    rb.answer(V1, read)
    rb.show({ _tag: "Rendered", version: V1 }, DONE, { run: "r-1" })
    expect(rb.waiting()).toEqual([["vpc", 1]])
    return rb
  }
  const byItself = { run: "r-2", byItself: true as const }

  it.each([
    [
      "renders again",
      (rb: Started) => rb.show({ _tag: "Rendering" }, DONE, { run: "r-1" }),
      undefined,
    ],
    [
      "shows a version not yet read",
      (rb: Started) => rb.show({ _tag: "Rendered", version: V2 }, DONE, { run: "r-1" }),
      undefined,
    ],
    [
      "can't read its next files",
      (rb: Started) => {
        rb.answer(V2, { _tag: "Failed", line: "Not read." })
        rb.show({ _tag: "Rendered", version: V2 }, DONE, { run: "r-1" })
      },
      undefined,
    ],
    ...(
      [
        ["has a field of its own emptied", { _tag: "NeedsInput", fields: ["region"] }],
        ["has a field it reads emptied", blockedBy(INVALID, EMPTY)],
        ["has a value it reads typed halfway", blockedBy(INVALID)],
        ["checks its sign-in before a run", { _tag: "Starting", checking: ["login"] }],
      ] as const
    ).map(
      ([name, canRun]) =>
        [
          name,
          (rb: Started) => rb.show(undefined, DONE, { run: "r-1", canRun }),
          undefined,
        ] as const,
    ),
    [
      "runs by itself",
      (rb: Started) => {
        rb.show(undefined, RUNNING, byItself)
        rb.show({ _tag: "Rendering" }, DONE, { run: "r-2" })
      },
      undefined,
    ],
    [
      "holds a file over a run by itself that was never seen as Running",
      (rb: Started) => rb.show({ _tag: "Rendering" }, DONE, { run: "r-2" }),
      stoppedRead("held"),
    ],
    [
      "renders again after a run that failed, with changes that still wait",
      (rb: Started) => {
        rb.answer(V2, readOf(V2, 0))
        rb.show({ _tag: "Rendered", version: V2 }, FAILED, { run: "r-2" })
        rb.show({ _tag: "Rendering" }, FAILED, { run: "r-2" })
      },
      undefined,
    ],
  ])("stays one while it %s", (_, then, read) => {
    const rb = afterRun(read)
    then(rb)
    expect(rb.waiting()).toEqual([["vpc", 1]])
  })

  it.each([
    ["is run", (rb: Started) => rb.show(undefined, RUNNING, { run: "r-2" })],
    ["is reset", (rb: Started) => rb.show(undefined, { _tag: "Idle" })],
    [
      "is hidden",
      (rb: Started) => rb.show({ _tag: "Rendering" }, DONE, { run: "r-1", hidden: true }),
    ],
    [
      "is in instruction mode",
      (rb: Started) =>
        rb.show({ _tag: "Rendered", version: V1 }, DONE, { run: "r-1", instructionMode: true }),
    ],
  ])("is no longer one once it %s, with a file held", (_, leaves) => {
    const rb = afterRun(stoppedRead("held"))
    leaves(rb)
    expect(rb.waiting()).toEqual([])
  })

  it.each([
    [
      "its login signed out or expired",
      blockedBy({ _tag: "WaitingFor", block: "login", capability: "env" }),
    ],
    ["its form left unsubmitted", blockedBy({ _tag: "Unsubmitted", block: "form" })],
    ["a field empty and its form unsubmitted", blockedBy(EMPTY, { _tag: "Untrusted" })],
  ])("is no longer one once it can't be checked, with %s", (_, canRun) => {
    const rb = afterRun()
    rb.show(undefined, DONE, { run: "r-1", canRun })
    expect(rb.waiting()).toEqual([])
    rb.answer(V2, readOf(V2, 0))
    rb.show({ _tag: "Rendered", version: V2 }, DONE, { run: "r-1" })
    expect(rb.waiting()).toEqual([["vpc", 1]])
  })

  it("is no longer one once a run that was never seen as Running has made its files anew", () => {
    const rb = afterRun()
    rb.show({ _tag: "Rendered", version: V1 }, DONE, { run: "r-2" })
    const beforeCheck = rb.waiting()
    rb.show({ _tag: "Rendering" }, DONE, { run: "r-2" })
    expect([beforeCheck, rb.waiting()]).toEqual([[["vpc", 1]], []])
  })

  it("is not one for files that are only kept", () => {
    const rb = started()
    rb.answer(V1, stoppedRead("kept"))
    rb.show({ _tag: "Rendered", version: V1 })
    expect(rb.waiting()).toEqual([])
  })
})
