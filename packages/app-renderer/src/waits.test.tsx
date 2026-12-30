import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import { BlockView, DocumentView, TrustState } from "@runbooks/core/protocol"
import { makeLiveStore } from "./live.ts"
import { installDom } from "./testDom.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, within } = await import("@testing-library/react")
const { FollowingContext } = await import("./following.ts")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")

beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  cleanup()
  jest.useRealTimers()
})

const HASH = `sha256:${"0".repeat(64)}`
const SPAN = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
const LONGEST_DELAY_MS = 300
const IDLE = { _tag: "Idle" }
const FAILS = { _tag: "Result", block: "catalog", endings: ["fail"] }

const env = (block: string) => ({ _tag: "WaitingFor", block, capability: "env" })

interface Step {
  readonly id: string
  readonly title?: string
  readonly kind?: "task" | "form"
  readonly nestedIn?: number
  readonly showWhen?: typeof FAILS
}

const STEPS: ReadonlyArray<Step> = [
  { id: "deploy", title: "Deploy the app" },
  { id: "catalog", title: "Clone the catalog" },
  { id: "account", title: "Create the account", kind: "form" },
  { id: "inner", kind: "form", nestedIn: 0 },
]

interface State {
  readonly status?: Record<string, unknown>
  readonly canRun?: Record<string, unknown>
}

function draw({
  steps = STEPS,
  states = {},
  instructionMode,
}: {
  readonly steps?: ReadonlyArray<Step>
  readonly states?: Readonly<Record<string, State>>
  readonly instructionMode?: boolean
}) {
  const document = Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: {
      type: "root",
      children: steps.flatMap(({ nestedIn }, index) =>
        nestedIn === undefined ? [{ type: "block", index, children: [] }] : [],
      ),
    },
    blocks: steps.map(({ kind = "task", ...step }, index) => ({
      ...step,
      _tag: "Configured",
      props: {},
      index,
      tag: "Example",
      block: "Example",
      class: kind,
      span: SPAN,
      step: step.nestedIn === undefined,
      effects: [],
    })),
    warnings: [],
  })
  const viewsOf = (now: Readonly<Record<string, State>>) =>
    new Map(
      steps.map(({ id, kind = "task" }) => {
        const view = Schema.decodeUnknownSync(BlockView)({
          block: id,
          tag: "Example",
          class: kind,
          status: now[id]?.status ?? IDLE,
          canRun: now[id]?.canRun ?? { _tag: "Ready" },
          actions: ["run"],
          outputs: {},
        })
        return [view.block, view]
      }),
    )
  const live = makeLiveStore()
  const show = (now: Readonly<Record<string, State>>, titles: Record<string, string> = {}) =>
    live.set({
      document,
      blocks: viewsOf(now),
      shown: new Map(
        steps.flatMap(({ id }, index) => {
          const title = titles[id]
          return title === undefined ? [] : [[index, { index, title }]]
        }),
      ),
      trust: Schema.decodeSync(TrustState)({ trusted: true, hash: HASH }),
      ...(instructionMode === undefined ? {} : { instructionMode }),
    })
  show(states)
  const { container } = render(
    <FollowingContext value={fakeFollowing({ live })}>
      <Markdown document={document} runbook="/work/runbook.mdx" session="s-1" />
    </FollowingContext>,
  )
  const frameOf = (id: string) =>
    within(container.querySelector<HTMLElement>(`#runbook-block-${id}`)!)
  return {
    frameOf,
    strip: () => frameOf("deploy").getByTestId("block-blockers"),
    show: (now: Readonly<Record<string, State>>, titles?: Record<string, string>) =>
      act(async () => show(now, titles)),
  }
}

const blocked = (...by: ReadonlyArray<Record<string, unknown>>): State => ({
  status: { _tag: "Blocked", by },
  canRun: { _tag: "Blocked", by },
})

const lines = (strip: HTMLElement) =>
  Array.from(strip.querySelectorAll("li"), (line) => line.textContent)

const pass = () =>
  act(async () => {
    jest.advanceTimersByTime(LONGEST_DELAY_MS)
  })

describe("what a step waits for", () => {
  it("is one sentence with the step's name linked in it, when it is one wait", () => {
    const { strip } = draw({ states: { deploy: blocked(env("catalog")) } })
    expect(strip().textContent).toBe("Waiting for Clone the catalog to be done.")
    expect(within(strip()).queryByRole("list")).toBeNull()
    expect(within(strip()).getByRole("link", { name: "Clone the catalog" })).toBeDefined()
  })

  it("is one wait when one step is waited for in two ways", () => {
    const repository = { _tag: "WaitingFor", block: "catalog", capability: "repository" }
    const { strip } = draw({ states: { deploy: blocked(env("catalog"), repository) } })
    expect(strip().textContent).toBe("Waiting for Clone the catalog to be done.")
  })

  it("is a list of lines, each to its own step, though two have one name", () => {
    const { strip } = draw({
      steps: [
        { id: "deploy" },
        { id: "first", title: "Sign in" },
        { id: "second", title: "Sign in" },
      ],
      states: { deploy: blocked(env("first"), env("second")) },
    })
    expect(strip().textContent).toStartWith("Waiting for:")
    expect(lines(strip())).toEqual(["Sign in to be done", "Sign in to be done"])
    expect(within(strip()).getByRole("list")).toBeDefined()
    expect(
      within(strip())
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["#runbook-block-first", "#runbook-block-second"])
  })

  it("keeps the focus on a link as the list becomes a sentence, and under a new title", async () => {
    const { strip, show } = draw({
      states: { deploy: blocked(env("catalog"), env("account")) },
    })
    const link = within(strip()).getByRole("link", { name: "Clone the catalog" })
    act(() => link.focus())
    await show({ deploy: blocked(env("catalog")) }, { catalog: "Clone prod" })
    expect(strip().textContent).toBe("Waiting for Clone prod to be done.")
    expect(within(strip()).getByRole("link")).toBe(link)
    expect(document.activeElement).toBe(link)
  })

  it.each([
    ["running", "Nothing else can run at the same time."],
    ["waiting", "This step can't run at the same time as another."],
  ])("says why a step that runs alone is waited for, one %s", (runsAlone, why) => {
    const { strip } = draw({
      states: { deploy: blocked({ _tag: "Exclusive", block: "catalog", runsAlone }) },
    })
    expect(strip().textContent).toBe(`Waiting for Clone the catalog to finish. ${why}`)
  })

  it("names no step after a field of its own form, and another form's step after its field", () => {
    const { strip } = draw({
      states: {
        deploy: blocked(
          { _tag: "EmptyInput", block: "inner", input: "Region" },
          { _tag: "EmptyInput", block: "account", input: "Name" },
        ),
      },
    })
    expect(strip().textContent).toStartWith("Fill these in first:")
    expect(lines(strip())).toEqual(["Region", "Name in Create the account"])
    expect(within(strip()).getByRole("link").textContent).toBe("Create the account")
  })

  it("names the missing values of its own form without a step, and another's with one", () => {
    const needs = (field: string): State => ({
      status: { _tag: "NeedsInput", fields: [field] },
      canRun: { _tag: "NeedsInput", fields: [field] },
    })
    const values = (block: string) => ({ _tag: "WaitingFor", block, capability: "values" })
    const { strip } = draw({
      states: {
        deploy: blocked(values("inner"), values("account")),
        inner: needs("region"),
        account: needs("name"),
      },
    })
    expect(lines(strip())).toEqual(["Region", "Name in Create the account"])
  })

  it("cuts the name on Stop, beside a wait for a running step", () => {
    const title = "x".repeat(300)
    const { strip } = draw({
      steps: [{ id: "deploy" }, { id: "catalog", title }],
      states: {
        deploy: blocked(env("catalog")),
        catalog: { status: { _tag: "Running" }, canRun: { _tag: "Running" } },
      },
    })
    const stop = within(strip()).getByRole("button")
    expect(stop.textContent).toStartWith("Stop xxxx")
    expect(stop.textContent!.length).toBeLessThan(100)
  })

  it.each([
    [
      "Starting",
      "Waiting for Clone the catalog, which is being checked.",
      "Waiting for Clone prod, which is being checked.",
    ],
    [
      "Ready",
      "An AI agent asks to run this block. Checking Clone the catalog first.",
      "An AI agent asks to run this block. Checking Clone prod first.",
    ],
  ])(
    "doesn't read a sign-in being checked out again under a new title, %s",
    async (tag, heard, then) => {
      const states = { deploy: { canRun: { _tag: tag, checking: ["catalog"] } } }
      const { frameOf, strip, show } = draw({ states })
      await pass()
      await pass()
      const said = () =>
        frameOf("deploy")
          .getAllByRole("status")
          .map((region) => region.textContent)
          .filter(Boolean)
      expect(strip().textContent).toBe(heard)
      expect(said()).toEqual([heard])
      await show(states, { catalog: "Clone prod" })
      await pass()
      expect(strip().textContent).toBe(then)
      expect(said()).toEqual([heard])
    },
  )
})

describe("a frame's own words about a step", () => {
  it("has no header title for a blank one, and marks as done by the step's id", () => {
    const { frameOf } = draw({
      steps: [{ id: "deploy", title: " " }],
      instructionMode: true,
    })
    expect(frameOf("deploy").queryByTestId("block-title")).toBeNull()
    expect(frameOf("deploy").getByRole("button", { name: "Mark as done: deploy" })).toBeDefined()
  })

  it("says by name in instruction mode which step's failure it is for", async () => {
    const { frameOf, show } = draw({
      steps: [...STEPS, { id: "fix", showWhen: FAILS }],
      instructionMode: true,
    })
    expect(frameOf("fix").getByText("Only when Clone the catalog fails:")).toBeDefined()
    await show({}, { catalog: "Clone prod" })
    expect(frameOf("fix").getByText("Only when Clone prod fails:")).toBeDefined()
  })
})
