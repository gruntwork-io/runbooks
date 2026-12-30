import { afterAll, afterEach, beforeEach, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import { type CanRun, BlockView, DocumentView, TrustState } from "@runbooks/core/protocol"
import { makeLiveStore } from "./live.ts"
import { installDom } from "./testDom.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { stateOf } from "./test-utils/parts.ts"
import { seenAs } from "./test-utils/seenAs.ts"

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
  readonly quiet?: true | undefined
  readonly stop?: true | undefined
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

const WAITS_LINE = "Waiting for other to be done."
const CHECKED_LINE = "Waiting for azure, which is being checked."
const AGAIN_LINE = "It can't run again yet."
const AGENT_LINE = "An AI agent asks to run this block. Checking azure first."
const UNSUBMITTED_LINE =
  "config has changes that aren't submitted. Submit it first, or change it back."
const FAILED = { _tag: "Failed", error: { _tag: "TaskCancelled" } }
const EXCLUSIVE = { _tag: "Exclusive", block: "migrate", runsAlone: "running" } as const
const LABELS = { run: "Run", running: "Running" }
const QUESTION = {
  origin: "person",
  subject: "/work/repo",
  heading: "Local path already exists",
  message: "Delete it?",
  choices: [{ key: "use", label: "Use existing", does: "Uses the folder." }],
}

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
      stop: true,
    },
  },
  Running: {
    task: {
      canRun: { _tag: "Running" },
      status: { _tag: "Running" },
      button: "off",
      line: null,
      stop: true,
    },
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
      button: "on",
      line: AGENT_LINE,
      stop: true,
    },
  ],
  [
    "Starting, with by",
    "task",
    {
      canRun: { _tag: "Starting", checking: ["azure"], by: [WAITS] },
      status: BLOCKED,
      button: "off",
      line: "Waiting for:other to be doneazure, which is being checked",
      stop: true,
    },
  ],
  [
    "Blocked on a Done step: every reason, after it says it can't run again",
    "task",
    {
      canRun: { _tag: "Blocked", by: [WAITS, UNSUBMITTED] },
      status: DONE,
      button: "off",
      line: `${AGAIN_LINE}${UNSUBMITTED_LINE}${WAITS_LINE}`,
      quiet: true,
    },
  ],
  [
    "Blocked on a Done step by a running block and trust too, which get no line",
    "task",
    {
      canRun: { _tag: "Blocked", by: [{ _tag: "Untrusted" }, EXCLUSIVE, WAITS] },
      status: DONE,
      button: "off",
      line: `${AGAIN_LINE}${WAITS_LINE}`,
      quiet: true,
    },
  ],
  [
    "Blocked on a Done step by a running block alone",
    "task",
    { canRun: { _tag: "Blocked", by: [EXCLUSIVE] }, status: DONE, button: "off", line: null },
  ],
  [
    "Blocked on a Failed step: the strip of a blocked one",
    "task",
    { canRun: BLOCKED, status: FAILED, button: "off", line: WAITS_LINE },
  ],
  [
    "Blocked on a Failed step by a running block",
    "task",
    {
      canRun: { _tag: "Blocked", by: [EXCLUSIVE] },
      status: FAILED,
      button: "off",
      line: "Waiting for migrate to finish. Nothing else can run at the same time.",
    },
  ],
  [
    "Starting on a Done step, with by, which doesn't say it can't run again",
    "task",
    {
      canRun: { _tag: "Starting", checking: ["azure"], by: [EXCLUSIVE, WAITS] },
      status: DONE,
      button: "off",
      line: "Waiting for:migrate to finishother to be doneazure, which is being checked",
      stop: true,
    },
  ],
  [
    "Blocked on a Done step that shows its start-over button and no Run",
    "task",
    {
      canRun: BLOCKED,
      status: DONE,
      more: { actions: ["reset"], fields: [], labels: { ...LABELS, reset: "Start over" } },
      button: "absent",
      line: null,
    },
  ],
  [
    "Blocked on a Done step whose question stands where its buttons do",
    "task",
    {
      canRun: BLOCKED,
      status: DONE,
      more: { question: QUESTION },
      button: "absent",
      line: null,
    },
  ],
  [
    "Ready on a Done step with no Run button, a sign-in being checked",
    "task",
    {
      canRun: { _tag: "Ready", checking: ["azure"] },
      status: DONE,
      more: {
        actions: ["run", "reset", "cancel"],
        fields: [],
        labels: { ...LABELS, reset: "Start over" },
      },
      button: "absent",
      line: AGENT_LINE,
      stop: true,
    },
  ],
  [
    "Ready on a Failed step whose question stands where its buttons do, a sign-in being checked",
    "task",
    {
      canRun: { _tag: "Ready", checking: ["azure"] },
      status: FAILED,
      more: {
        actions: ["run", "cancel"],
        question: {
          ...QUESTION,
          choices: [{ key: "delete", label: "Delete & Clone", does: "Clones again." }],
        },
      },
      button: "absent",
      line: AGENT_LINE,
    },
  ],
  [
    "Ready with an approval of a run",
    "task",
    {
      canRun: { _tag: "Ready" },
      status: IDLE,
      more: {
        actions: ["run", "cancel"],
        approval: { block: "deploy", approval: "a-1", action: "run" },
      },
      button: "on",
      line: null,
    },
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
  const name = /^(Run|Submit)(: |$)/
  const button =
    screen.queryByRole<HTMLButtonElement>("button", { name }) ??
    screen.queryByRole<HTMLButtonElement>("button", { name, hidden: true })
  const hidden = button !== null && button.closest("[hidden]") !== null
  const strip = screen.queryByTestId("block-blockers")
  return {
    button:
      button === null
        ? "absent"
        : stateOf(button) === "on"
          ? "on"
          : hidden
            ? "off, in a hidden block"
            : "off",
    line: strip?.textContent ?? null,
    quiet: strip?.hasAttribute("data-quiet") || undefined,
    stop: screen.queryByRole("button", seenAs("Stop")) !== null || undefined,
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
  expect(drawn()).toEqual({
    button: row.button,
    line: row.line,
    quiet: row.quiet,
    stop: row.stop,
  })
})
