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
import { NOTHING_PRESSED } from "../pressed.ts"
import { makeSettingsStore } from "../settings.ts"
import { installDom } from "../testDom.ts"
import { makeTrustingStore } from "../trust.ts"
import { makeNotKeptStore } from "../hidden.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { FollowingContext } = await import("../following.ts")
const { ViewsContext } = await import("../frame.tsx")
const { Runbook } = await import("../runbook.tsx")
const { RunbookTitle } = await import("../titleBar.tsx")
const { makeSessionRequests } = await import("../sessions/requests.ts")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { makeDialogOpener } = await import("../system/customCaDialog.tsx")
const { FIND_BAR_WAITS, FindBar } = await import("./findBar.tsx")
const { find } = await import("./commands.ts")
const { CommandPalette } = await import("../palette/palette.tsx")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

// jsdom has no checkVisibility: this answers as Chromium does for `hidden` and, when asked, `invisible`.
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
const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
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

const HINTED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"1".repeat(64)}`,
  tree: { type: "root", children: [p("Intro needle."), at(0)] },
  blocks: [hint(0)],
  warnings: [],
})

const PartView: View<Schema.Json, Schema.Json, Schema.Json> = ({ children }) => (
  <section>{children}</section>
)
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
    pressed: NOTHING_PRESSED,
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
    notKept: makeNotKeptStore(),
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
    <FollowingContext value={following}>
      <RunbookTitle
        commands={commands}
        engine={engine}
        session={session}
        document={shown}
        requests={makeSessionRequests()}
      />
      <ViewsContext value={{ Part: PartView, Hint: HintView }}>
        <Runbook session={session} document={shown} />
      </ViewsContext>
      <FindBar />
      <CommandPalette commands={commands} />
    </FollowingContext>,
  )
  return commands
}

const status = () => screen.getByRole("search").querySelector(".find-status")!.textContent

describe("find in page over a runbook", () => {
  it("searches every part, its title and what is outside them, and leaves out the title bar, the part bar and the links", async () => {
    await page()
    expect(screen.getByTestId("runbook-name").textContent).toBe("needle")
    expect(screen.getByTestId("session-name").textContent).toBe("needle")
    expect(screen.getByRole("navigation", { name: "Parts" }).textContent).toContain("Needle one")
    await act(async () => {
      find("open")
    })
    const type = (value: string) =>
      fireEvent.change(screen.getByRole("textbox", { name: "Find in runbook" }), {
        target: { value },
      })
    type("needle")
    expect(status()).toBe("1 of 6")

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Previous and next part" })).getByRole(
        "button",
      ),
    )
    await screen.findByText("Part 2 of 2")
    await waitFor(() => expect(status()).toBe("4 of 6 · Needle two"))
    type("second part")
    expect(status()).toBe("1 of 1 · Needle two")
    type("first part")
    expect(status()).toBe("1 of 1 · Needle one")
    await screen.findByText("Part 1 of 2")
  })

  it("waits behind the command palette, and has the focus again at the same match", async () => {
    const commands = await page()
    await act(async () => {
      find("open")
    })
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Find in runbook" })
    fireEvent.change(field, { target: { value: "needle" } })
    fireEvent.keyDown(field, { key: "Enter" })
    expect(status()).toBe("2 of 6 · Needle one")
    act(() => commands.setPalette(true))
    const palette = await screen.findByRole("dialog", { name: "Command Palette" })
    for (const mark of Object.keys(FIND_BAR_WAITS)) expect(palette.hasAttribute(mark)).toBe(true)
    await waitFor(() => expect(palette.contains(document.activeElement)).toBe(true))
    act(() => commands.setPalette(false))
    await waitFor(() => expect(document.activeElement).toBe(field))
    expect(status()).toBe("2 of 6 · Needle one")
  })

  it("finds a chapter's title by the words on screen, marks and all, and paints it in the bar", async () => {
    const painted = new Map<string, Set<Range>>()
    Reflect.set(CSS, "highlights", painted)
    Reflect.set(globalThis, "Highlight", class extends Set<Range> {})
    try {
      const title = "Nee\u200bdle one"
      await page(
        Schema.decodeUnknownSync(DocumentView)({
          hash: `sha256:${"2".repeat(64)}`,
          tree: { type: "root", children: [at(0, p("Words.")), at(1, p("More."))] },
          blocks: [part(0, title), part(1, "Two")],
          warnings: [],
        }),
      )
      await act(async () => {
        find("open")
      })
      const bar = () => screen.getByRole("navigation", { name: "Parts" })
      for (const [typed, inBar] of [
        ["one", "one"],
        ["[U+200B]dle", "NeeU+200Bdle one"],
      ] as const) {
        fireEvent.change(screen.getByRole("textbox", { name: "Find in runbook" }), {
          target: { value: typed },
        })
        expect(status()).toBe("1 of 1 · Nee[U+200B]dle one")
        const active = [...painted.get("runbooks-find-active")!][0]!
        expect(bar().contains(active.startContainer)).toBe(true)
        expect(active.toString()).toBe(inBar)
      }
    } finally {
      Reflect.deleteProperty(CSS, "highlights")
      Reflect.deleteProperty(globalThis, "Highlight")
    }
  })

  it("leaves out a hint drawn with visibility: hidden, which keeps its room but shows nothing", async () => {
    await page(HINTED)
    expect(screen.getByText("Install: needle")).toBeDefined()
    await act(async () => {
      find("open")
    })
    fireEvent.change(screen.getByRole("textbox", { name: "Find in runbook" }), {
      target: { value: "needle" },
    })
    expect(status()).toBe("1 of 1")
  })
})
