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
import { makeSettingsStore } from "./settings.ts"
import { installDom } from "./testDom.ts"
import { makeTrustingStore } from "./trust.ts"

// What the title bar's step count tells a screen reader after a jump in the
// runbook: Jump to section, a move to another part, a link to a block, and
// a click on the count itself. A runbook as the window draws it (runbook.tsx,
// pages.tsx), under its title bar (titleBar.tsx), in a jsdom page.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { ViewsContext } = await import("./frame.tsx")
const { BlockLink } = await import("./blockLink.tsx")
const { Runbook } = await import("./runbook.tsx")
const { RunbookTitle, TitleBar } = await import("./titleBar.tsx")
const { makeSessionRequests } = await import("./sessions/requests.ts")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands, WindowCommandsContext } = await import("./palette/windowCommands.ts")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

type TreeNode = DocumentView["tree"]

const RUNBOOK = "/work/steps/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "s-1",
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
/** A page block whose noun is "part", titled `title`. */
const part = (index: number, title: string) => ({
  ...configured(index, "Part"),
  props: { title },
  step: false,
  title,
  page: { noun: "part" },
})
/** A task the engine counts as a progress step. */
const step = (index: number, id: string) => ({
  ...configured(index, "Step"),
  class: "task",
  id,
  step: true,
})

/**
 * Start, then the step `check`; part One, with Configure and the step
 * `configure`; part Two, with the steps `deploy` and `verify`; then End.
 */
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
    step(0, "check"),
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

/** The window over `DOCUMENT`, with the blocks the engine hides (`ShownView.hidden`) in `shown`. */
async function page(shown: ReadonlyMap<number, ShownView> = new Map()) {
  const live = makeLiveStore()
  live.set({ blocks: new Map(), document: DOCUMENT, shown })
  const following: Following = {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    notKept: makeNotKeptStore(),
    sessionFolder: NO_SESSION_FOLDER,
    nextFiles: NO_NEXT_FILES,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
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
        <TitleBar commands={commands}>
          <RunbookTitle
            engine={engine}
            session={session}
            document={DOCUMENT}
            requests={makeSessionRequests()}
          />
        </TitleBar>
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

/** The title bar's status regions. */
const regions = () =>
  screen.queryAllByRole("status").filter((status) => status.closest(".title-bar-center") !== null)

/** What the title bar's status region says now: one string for each region it has. */
const said = () => regions().map((status) => status.textContent)

/** Jumps to the section `text` names, as the palette's Jump to section does. */
function jumpTo(commands: Awaited<ReturnType<typeof page>>["commands"], text: string) {
  const navigation = commands.published.get().navigation
  const section = navigation?.sections().find((each) => each.text === text)
  if (navigation === undefined || section === undefined) throw new Error(`No section ${text}`)
  act(() => navigation.jump(section))
}

/** Waits until the title bar's status says `words`, as it does a moment after a jump. */
const heard = async (words: string) => {
  await screen.findByText(words, { selector: ".title-bar-center [role='status']" })
  expect(said()).toEqual([words])
}

describe("the step count, after a jump", () => {
  it("has its status region from the start, empty, before any jump", async () => {
    await page()
    expect(screen.getByTestId("runbook-progress-count").textContent).toBe("0 of 4 steps done")
    expect(said()).toEqual([""])
  })

  it("says where its own click went: at the step", async () => {
    await page()
    await userEvent.setup().click(screen.getByTestId("runbook-progress-count"))
    await heard("At step 1 of 4")
  })

  it("says where Jump to section went: before the step the section leads to, or after the last", async () => {
    const { commands } = await page()
    jumpTo(commands, "Configure")
    await heard("Before step 2 of 4")
    jumpTo(commands, "End")
    await heard("After step 4 of 4")
    jumpTo(commands, "Start")
    await heard("Before step 1 of 4")
  })

  it("says where a move to another part went: before its first step", async () => {
    await page()
    const user = userEvent.setup()
    await user.click(
      within(screen.getByRole("navigation", { name: "Part pages" })).getByRole("button"),
    )
    await screen.findByText("Part 2 of 2")
    await heard("Before step 3 of 4")
  })

  it("says where a link to a block went, on a part the window hid: at that step", async () => {
    await page()
    await userEvent
      .setup()
      .click(within(screen.getByRole("navigation", { name: "Links" })).getByRole("link"))
    await heard("At step 4 of 4")
  })

  it("counts only the steps the engine shows: a step a ShowWhen hides is in neither number", async () => {
    // The first step, `check`, is hidden: configure, deploy and verify count.
    const { commands } = await page(new Map([[0, { index: 0, hidden: true }]]))
    expect(screen.getByTestId("runbook-progress-count").textContent).toBe("0 of 3 steps done")
    jumpTo(commands, "Start")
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
    // Every step is hidden: none counts, and the title bar draws no count.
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
