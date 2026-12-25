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

const viewOf = (status: unknown, actions: ReadonlyArray<string>) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block: "vpc",
      tag: "Example",
      class: "task",
      status,
      actions,
      outputs: {},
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

const DONE = { _tag: "Done", outcome: "success" }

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
    }: {
      hidden?: boolean
      blocks?: ReadonlyArray<unknown>
      actions?: ReadonlyArray<string>
    } = {},
  ) =>
    live.set({
      blocks: new Map([["vpc", viewOf(status, actions)]]),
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
  return { answer, show, counts, groups }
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
