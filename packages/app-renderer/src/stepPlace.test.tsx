import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import { DocumentView, SessionSummary, type ShownView } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import type { Following } from "./following.ts"
import { makeNotKeptStore } from "./hidden.ts"
import { makeLiveStore } from "./live.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { NOTHING_PRESSED } from "./pressed.ts"
import { makeSettingsStore } from "./settings.ts"
import { installDom } from "./testDom.ts"
import { makeTrustingStore } from "./trust.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { ViewsContext } = await import("./frame.tsx")
const { BlockLink } = await import("./blockLink.tsx")
const { Runbook } = await import("./runbook.tsx")
const { RunbookTitle } = await import("./titleBar.tsx")
const { makeSessionRequests } = await import("./sessions/requests.ts")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands, WindowCommandsContext } = await import("./palette/windowCommands.ts")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")
const { landOnRow } = await import("./step.ts")
quickTimers()

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

type TreeNode = DocumentView["tree"]

const RUNBOOK = "/work/steps/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
  name: "steps",
  path: RUNBOOK,
  blocks: 0,
  openedBy: "person",
})

const heading = (depth: number, value: string): TreeNode => ({
  type: "heading",
  depth,
  children: [{ type: "text", value }],
})
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

const configured = (index: number, tag: string) => ({
  _tag: "Configured",
  props: {},
  index,
  tag,
  block: tag,
  class: "display",
  span: SPAN,
  effects: [],
})
const part = (index: number, title: string) => ({
  ...configured(index, "Part"),
  props: { title },
  step: false,
  title,
  page: { noun: "part" },
})
const step = (index: number, id: string, title?: string) => ({
  ...configured(index, "Step"),
  class: "task",
  id,
  step: true,
  ...(title === undefined ? {} : { title }),
})

const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      heading(1, "Start"),
      at(0),
      at(1, heading(2, "Configure"), at(2)),
      at(3, at(4), at(5)),
      heading(2, "End"),
    ],
  },
  blocks: [
    step(0, "check", "Check the tools"),
    part(1, "One"),
    step(2, "configure"),
    part(3, "Two"),
    step(4, "deploy"),
    step(5, "verify"),
  ],
  warnings: [],
})

const Drawn: View<Schema.Json, Schema.Json, Schema.Json> = ({ children }) => (
  <section>{children}</section>
)

async function page(shown: ReadonlyMap<number, ShownView> = new Map()) {
  const live = makeLiveStore()
  const trust = { trusted: true, hash: DOCUMENT.hash } as const
  live.set({ blocks: new Map(), document: DOCUMENT, shown, trust })
  const following: Following = {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    notKept: makeNotKeptStore(),
    sessionFolder: NO_SESSION_FOLDER,
    pressed: NOTHING_PRESSED,
    nextFiles: NO_NEXT_FILES,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    tick: () => Effect.void,
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    reloadRunbook: () => {},
    hide: () => Effect.void,
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
    suggest: () => Effect.succeed({ _tag: "NotOffered" }),
  }
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  render(
    <WindowCommandsContext value={commands}>
      <FollowingContext value={following}>
        <RunbookTitle
          commands={commands}
          engine={engine}
          session={session}
          document={DOCUMENT}
          requests={makeSessionRequests()}
        />
        <ViewsContext value={{ Part: Drawn, Step: Drawn }}>
          <Runbook session={session} document={DOCUMENT} />
        </ViewsContext>
        <nav aria-label="Links">
          <BlockLink block="verify" onPage={new Set(["verify"])} />
        </nav>
      </FollowingContext>
    </WindowCommandsContext>,
  )
  return { commands }
}

const regions = () =>
  screen.queryAllByRole("status").filter((status) => status.parentElement?.tagName === "HEADER")

const said = () => regions().map((status) => status.textContent)

function jumpTo(commands: Awaited<ReturnType<typeof page>>["commands"], text: string) {
  const row = commands.published
    .get()
    .allRows?.()
    .find((each) => each.kind === "section" && each.section.text === text)
  if (row === undefined) throw new Error(`No section ${text}`)
  act(() => landOnRow(commands.published.get(), row))
}

const heard = async (words: string) => {
  await screen.findByText(words, { selector: "header > [role='status']" })
  expect(said()).toEqual([words])
}

describe("the step count, after a jump", () => {
  it("has its status region from the start, empty, before any jump", async () => {
    await page()
    expect(
      screen.getByTestId("runbook-progress-count").querySelector(".sr-only")?.textContent,
    ).toBe("0 of 4 steps done")
    expect(said()).toEqual([""])
  })

  it("says where its own click went: at the step", async () => {
    await page()
    await userEvent.setup().click(screen.getByRole("button", { name: /^Go to next step/ }))
    await heard("At step 1 of 4: Check the tools")
  })

  it("names a step it lands on by the title the runbook's values give it", async () => {
    await page(new Map([[0, { index: 0, title: "Check the\u202etools of prod" }]]))
    await userEvent.setup().click(screen.getByRole("button", { name: /^Go to next step/ }))
    await heard("At step 1 of 4: Check the[U+202E]tools of prod")
  })

  it("says where Jump to Section or Step… went: before the step the section leads to, or after the last", async () => {
    const { commands } = await page()
    jumpTo(commands, "Configure")
    await heard("Before step 2 of 4")
    jumpTo(commands, "End")
    await heard("After step 4 of 4")
  })

  it("says where a move to another part went: before its first step", async () => {
    await page()
    const user = userEvent.setup()
    await user.click(
      within(screen.getByRole("navigation", { name: "Previous and next part" })).getByRole(
        "button",
      ),
    )
    await screen.findByText("Part 2 of 2")
    await heard("Before step 3 of 4")
  })

  it("says where a link to a block went, on a part the window hid: at that step", async () => {
    await page()
    await userEvent
      .setup()
      .click(within(screen.getByRole("navigation", { name: "Links" })).getByRole("link"))
    await heard("At step 4 of 4: verify")
  })

  it("counts only the steps the engine shows: a step a ShowWhen hides is in neither number", async () => {
    const { commands } = await page(new Map([[0, { index: 0, hidden: true }]]))
    expect(
      screen.getByTestId("runbook-progress-count").querySelector(".sr-only")?.textContent,
    ).toBe("0 of 3 steps done")
    jumpTo(commands, "Configure")
    await heard("Before step 1 of 3")
    jumpTo(commands, "End")
    await heard("After step 3 of 3")
  })

  it("keeps the one status region it had from the start, and changes only its words", async () => {
    const { commands } = await page()
    const [region, ...others] = regions()
    expect(others).toEqual([])
    jumpTo(commands, "Configure")
    await heard("Before step 2 of 4")
    jumpTo(commands, "End")
    await heard("After step 4 of 4")
    expect(regions().length).toBe(1)
    expect(regions()[0]).toBe(region)
  })

  it("says it again after a jump to the same place, emptying the same region first", async () => {
    const { commands } = await page()
    const [region] = regions()
    jumpTo(commands, "End")
    await heard("After step 4 of 4")
    jumpTo(commands, "End")
    expect(said()).toEqual([""])
    await heard("After step 4 of 4")
    expect(regions().length).toBe(1)
    expect(regions()[0]).toBe(region)
  })

  it("keeps its region, and says nothing after a jump, while no step counts", async () => {
    const { commands } = await page(
      new Map([0, 2, 4, 5].map((index) => [index, { index, hidden: true }])),
    )
    expect(screen.queryByTestId("runbook-progress-count")).toBeNull()
    expect(said()).toEqual([""])
    jumpTo(commands, "End")
    await act(() => Bun.sleep(200))
    expect(said()).toEqual([""])
  })
})
