import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import { DocumentView, SessionSummary } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import type { Following } from "../following.ts"
import { makeLiveStore } from "../live.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_NEXT_FILES } from "../nextFiles.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { NO_SESSION_FOLDER } from "../sessionFolder.ts"
import { makeSettingsStore } from "../settings.ts"
import { installDom } from "../testDom.ts"
import { makeTrustingStore } from "../trust.ts"
import { makeNotKeptStore } from "../hidden.ts"

// Find in page over a runbook as the window draws it (runbook.tsx,
// pages.tsx), under its title bar (titleBar.tsx), in a jsdom page: what it
// searches, and what it leaves out.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { FollowingContext } = await import("../following.ts")
const { ViewsContext } = await import("../frame.tsx")
const { Runbook } = await import("../runbook.tsx")
const { RunbookTitle, TitleBar } = await import("../titleBar.tsx")
const { makeSessionRequests } = await import("../sessions/requests.ts")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { makeDialogOpener } = await import("../system/customCaDialog.tsx")
const { FindBar } = await import("./findBar.tsx")
const { find } = await import("./commands.ts")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

// jsdom draws nothing, so it has no checkVisibility: this stands in for
// Chromium's answers. An element under a `hidden` one is not drawn, and one
// under Tailwind's `invisible` (visibility: hidden) is not either, but only
// when the call asks about the visibility property.
const ownCheckVisibility = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility")
beforeEach(() => {
  Element.prototype.checkVisibility = function (this: Element, options?: CheckVisibilityOptions) {
    if (this.closest("[hidden]") !== null) return false
    return options?.visibilityProperty !== true || this.closest(".invisible") === null
  }
})
afterEach(() => {
  if (ownCheckVisibility === undefined) Reflect.deleteProperty(Element.prototype, "checkVisibility")
  else Object.defineProperty(Element.prototype, "checkVisibility", ownCheckVisibility)
})

type TreeNode = DocumentView["tree"]

const RUNBOOK = "/work/needle/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
// Its name is the runbook's, and the title bar shows both.
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "s-1",
  name: "needle",
  path: RUNBOOK,
  blocks: 0,
  openedBy: "person",
})

const p = (value: string): TreeNode => ({
  type: "paragraph",
  children: [{ type: "text", value }],
})
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

/** A page block whose noun is "part", titled `title`. */
const part = (index: number, title: string) => ({
  _tag: "Configured",
  props: { title },
  index,
  tag: "Part",
  block: "Part",
  class: "display",
  span: SPAN,
  step: false,
  effects: [],
  title,
  page: { noun: "part" },
})

/**
 * Intro text, two parts, each with a needle, and text after them. The
 * parts' titles hold one too, which the page bar and the links show.
 */
const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      p("Intro needle."),
      at(0, p("First part's needle.")),
      at(1, p("Second part's needle.")),
      p("After needle."),
    ],
  },
  blocks: [part(0, "Needle one"), part(1, "Needle two")],
  warnings: [],
})

/** A display block with no props, such as `hint(index)`. */
const hint = (index: number) => ({
  _tag: "Configured",
  props: {},
  index,
  tag: "Hint",
  block: "Hint",
  class: "display",
  span: SPAN,
  step: false,
  effects: [],
})

/** Intro text, then a block that draws a hint it keeps room for but hides. */
const HINTED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"1".repeat(64)}`,
  tree: { type: "root", children: [p("Intro needle."), at(0)] },
  blocks: [hint(0)],
  warnings: [],
})

const PartView: View<Schema.Json, Schema.Json, Schema.Json> = ({ children }) => (
  <section>{children}</section>
)
/** As Prerequisites (blocks/prerequisites/View.tsx) draws a tool's install hint once its check passes. */
const HintView: View<Schema.Json, Schema.Json, Schema.Json> = () => (
  <div className="invisible" aria-hidden>
    Install: needle
  </div>
)

async function page(shown: DocumentView = DOCUMENT) {
  const live = makeLiveStore()
  live.set({ blocks: new Map(), document: shown, shown: new Map() })
  const following: Following = {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    act: () => Effect.succeed(undefined),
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
    <FollowingContext value={following}>
      <TitleBar commands={commands}>
        <RunbookTitle
          engine={engine}
          session={session}
          document={shown}
          requests={makeSessionRequests()}
        />
      </TitleBar>
      <ViewsContext value={{ Part: PartView, Hint: HintView }}>
        <Runbook session={session} document={shown} />
      </ViewsContext>
      <FindBar />
    </FollowingContext>,
  )
}

const status = () => within(screen.getByRole("search")).getByRole("status").textContent

describe("find in page over a runbook", () => {
  it("searches the part shown and what is outside every part, and leaves out the title bar, the part bar and the links", async () => {
    await page()
    expect(screen.getByTestId("runbook-name").textContent).toBe("needle")
    expect(screen.getByTestId("session-name").textContent).toBe("needle")
    expect(screen.getByRole("navigation", { name: "Part bar" }).textContent).toContain("Needle one")
    await act(async () => {
      find("open")
    })
    fireEvent.change(screen.getByRole("textbox", { name: "Find in page" }), {
      target: { value: "needle" },
    })
    // Intro, the first part's, and After: not the hidden second part's.
    expect(status()).toBe("1 of 3")

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Part pages" })).getByRole("button"),
    )
    // The second part shown, its text is searched in place of the first's.
    await screen.findByText("Part 2 of 2")
    fireEvent.change(screen.getByRole("textbox", { name: "Find in page" }), {
      target: { value: "second part" },
    })
    expect(status()).toBe("1 of 1")
    fireEvent.change(screen.getByRole("textbox", { name: "Find in page" }), {
      target: { value: "first part" },
    })
    expect(status()).toBe("No results")
  })

  it("leaves out a hint drawn with visibility: hidden, which keeps its room but shows nothing", async () => {
    await page(HINTED)
    expect(screen.getByText("Install: needle")).toBeDefined()
    await act(async () => {
      find("open")
    })
    fireEvent.change(screen.getByRole("textbox", { name: "Find in page" }), {
      target: { value: "needle" },
    })
    // The intro's only, not the hint's.
    expect(status()).toBe("1 of 1")
  })
})
