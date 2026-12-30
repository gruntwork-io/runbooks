import { afterAll, afterEach, beforeEach, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import { type CanRun, BlockView, DocumentView, TrustState } from "@runbooks/core/protocol"
import { makeLiveStore } from "./live.ts"
import { installDom } from "./testDom.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { FollowingContext } = await import("./following.ts")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")

beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  cleanup()
  jest.useRealTimers()
})

const HASH = `sha256:${"0".repeat(64)}`
const SPAN = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
const CHECK_SHOWN_AFTER_MS = 300

interface Drawn {
  readonly button: "on" | "off" | "off, in a hidden block" | "absent"
  readonly line: string | null
}

interface Row extends Drawn {
  readonly canRun: typeof CanRun.Encoded
  readonly status: Record<string, unknown>
  readonly more?: Record<string, unknown>
}

const IDLE = { _tag: "Idle" }
const DONE = { _tag: "Done", outcome: "success" }
const WAITS = { _tag: "WaitingFor", block: "other", capability: "env" } as const
const UNSUBMITTED = { _tag: "Unsubmitted", block: "config" } as const
const NEEDS = { _tag: "NeedsInput", fields: ["region"] } as const
const BLOCKED = { _tag: "Blocked", by: [WAITS] } as const

const WAITS_LINE = "Waiting for:other to run successfully"
const CHECKED_LINE = "Waiting for:azure, which is being checked"

const READY: Row = { canRun: { _tag: "Ready" }, status: IDLE, button: "on", line: null }
const NEEDS_INPUT: Row = { canRun: NEEDS, status: NEEDS, button: "on", line: null }
const BLOCKED_ROW: Row = { canRun: BLOCKED, status: BLOCKED, button: "off", line: WAITS_LINE }
const MISCONFIGURED: Row = {
  canRun: { _tag: "Misconfigured" },
  status: { _tag: "Misconfigured" },
  button: "absent",
  line: null,
}

type SentToAForm = "Ready" | "NeedsInput" | "Blocked" | "Misconfigured"

const EVERY_ANSWER: Record<SentToAForm, { readonly task: Row; readonly form: Row }> &
  Record<Exclude<CanRun["_tag"], SentToAForm>, { readonly task: Row }> = {
  Ready: { task: READY, form: READY },
  NeedsInput: { task: NEEDS_INPUT, form: NEEDS_INPUT },
  Blocked: { task: BLOCKED_ROW, form: BLOCKED_ROW },
  Misconfigured: { task: MISCONFIGURED, form: MISCONFIGURED },
  Starting: {
    task: {
      canRun: { _tag: "Starting", checking: ["azure"] },
      status: IDLE,
      button: "off",
      line: CHECKED_LINE,
    },
  },
  Running: {
    task: { canRun: { _tag: "Running" }, status: { _tag: "Running" }, button: "off", line: null },
  },
  AlreadyDone: {
    task: { canRun: { _tag: "AlreadyDone" }, status: DONE, button: "off", line: null },
  },
  Hidden: {
    task: {
      canRun: { _tag: "Hidden" },
      status: IDLE,
      more: { hidden: true, hiddenBy: "config" },
      button: "off, in a hidden block",
      line: null,
    },
  },
}

const MORE_ROWS: ReadonlyArray<readonly [string, "task", Row]> = [
  [
    "Ready, a sign-in being checked",
    "task",
    {
      canRun: { _tag: "Ready", checking: ["azure"] },
      status: IDLE,
      button: "off",
      line: CHECKED_LINE,
    },
  ],
  [
    "Starting, with by",
    "task",
    {
      canRun: { _tag: "Starting", checking: ["azure"], by: [WAITS] },
      status: BLOCKED,
      button: "off",
      line: `${WAITS_LINE}azure, which is being checked`,
    },
  ],
  [
    "Blocked on a Done step, its line naming the forms in waitsForSubmit and nothing else",
    "task",
    {
      canRun: { _tag: "Blocked", by: [WAITS, UNSUBMITTED] },
      status: DONE,
      more: { waitsForSubmit: [UNSUBMITTED] },
      button: "off",
      line: "config has changes that aren't submitted. Submit it first, or change it back.",
    },
  ],
  [
    "Blocked on a Done step that waits for no form",
    "task",
    { canRun: BLOCKED, status: DONE, button: "off", line: null },
  ],
]

const ROWS = [
  ...Object.entries(EVERY_ANSWER).flatMap(([tag, rows]) =>
    Object.entries(rows).map(([kind, row]) => [tag, kind, row] as const),
  ),
  ...MORE_ROWS,
]

const documentFor = (kind: string, canRun: Row["canRun"]) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
    blocks: [
      {
        index: 0,
        id: "deploy",
        tag: "Example",
        block: "Example",
        class: kind,
        span: SPAN,
        step: true,
        effects: [],
        ...(canRun._tag === "Misconfigured"
          ? {
              _tag: "Misconfigured",
              errors: [
                {
                  _tag: "ConfigError",
                  code: "badProp",
                  message: "set `command`",
                  location: { file: "/work/runbook.mdx", span: SPAN },
                },
              ],
            }
          : { _tag: "Configured" }),
      },
    ],
    warnings: [],
  })

const drawn = (): Drawn => {
  const name = /^(Run|Submit)$/
  const button =
    screen.queryByRole<HTMLButtonElement>("button", { name }) ??
    screen.queryByRole<HTMLButtonElement>("button", { name, hidden: true })
  const hidden = button !== null && button.closest("[hidden]") !== null
  return {
    button:
      button === null
        ? "absent"
        : !button.disabled
          ? "on"
          : hidden
            ? "off, in a hidden block"
            : "off",
    line: screen.queryByTestId("block-blockers")?.textContent ?? null,
  }
}

it.each(ROWS)("draws %s, for a %s", async (_, kind, row) => {
  const document = documentFor(kind, row.canRun)
  const view = Schema.decodeUnknownSync(BlockView)({
    block: "deploy",
    tag: "Example",
    class: kind,
    status: row.status,
    canRun: row.canRun,
    actions: ["run"],
    outputs: {},
    ...row.more,
  })
  const live = makeLiveStore()
  live.set({
    document,
    blocks: new Map([[view.block, view]]),
    shown: new Map(row.canRun._tag === "Hidden" ? [[0, { index: 0, hidden: true }]] : []),
    trust: Schema.decodeSync(TrustState)({ trusted: true, hash: HASH }),
  })
  render(
    <FollowingContext value={fakeFollowing({ live })}>
      <Markdown document={document} runbook="/work/runbook.mdx" session="s-1" />
    </FollowingContext>,
  )
  await act(async () => {
    jest.advanceTimersByTime(CHECK_SHOWN_AFTER_MS)
  })
  expect(drawn()).toEqual({ button: row.button, line: row.line })
})
