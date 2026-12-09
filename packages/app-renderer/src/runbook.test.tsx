import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { DocumentView, SessionSummary, Settings } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { type Following, FollowingContext, followingOf } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installDom } from "./testDom.ts"
import { makeNotKeptStore } from "./hidden.ts"

// The window's modules load in a page, as in the app: some of what they
// import decides as it loads whether there is one (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { Runbook } = await import("./runbook.tsx")
const { cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

// The runbook page over a document and session as the engine sends them.

const RUNBOOK = "/work/demo/runbook.mdx"

const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "s-1",
  name: "brave-badger",
  path: RUNBOOK,
  blocks: 0,
  openedBy: "person",
})

const document = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: {
      type: "root",
      children: [{ type: "paragraph", children: [{ type: "text", value: "Body." }] }],
    },
    blocks: [],
    warnings: [],
    ...fields,
  })

const paragraph = (value: string) => ({ type: "paragraph", children: [{ type: "text", value }] })

const page = (fields: Record<string, unknown> = {}) =>
  renderToStaticMarkup(<Runbook session={session} document={document(fields)} />)

/** The settings as the engine sends them, instruction mode `on`. */
const settingsWith = (on: boolean) =>
  Schema.decodeUnknownSync(Settings)({
    theme: "system",
    instructionMode: on,
    runbookWidth: null,
    askAboutGeneratedFiles: true,
    caBundleFile: null,
    proxy: null,
    agentAccess: false,
    confirmAgentRuns: true,
    hiddenInRunbooks: [],
  })

/** A task block with `id`, at `index`, as the document places it. */
const taskAt = (index: number, id: string) => ({
  _tag: "Configured",
  index,
  tag: "Example",
  block: "Example",
  class: "task",
  id,
  span: { start: { line: 3, column: 1 }, end: { line: 3, column: 20 } },
  step: true,
  effects: [],
})

/** The window following a session as `live` shows it. */
const followingWith = (live: Live): Following => {
  const store = makeLiveStore()
  store.set(live)
  return {
    live: store,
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
}

describe("the runbook page", () => {
  // Its name is in the title bar (titleBar.tsx), as today's, which shows no front matter.
  it("holds the walked body, with no heading of its own, nor the front matter's title", () => {
    const shown = page({ title: "Deploy the VPC" })
    expect(shown).toContain(
      '<div class="runbook-body" style="display:flow-root;overflow-y:clip">' +
        '<div style="transform:translate(0)"><p>Body.</p></div></div>',
    )
    expect(shown).not.toContain("Deploy the VPC")
    expect(shown).not.toContain("<h1")
  })

  it("keeps its warnings outside the body's box", () => {
    const shown = page({
      warnings: [
        {
          _tag: "ConfigWarning",
          code: "unknownProp",
          message: "<Example> has no `colour` prop, so it is ignored.",
          location: {
            file: RUNBOOK,
            span: { start: { line: 4, column: 2 }, end: { line: 4, column: 9 } },
          },
        },
      ],
    })
    expect(shown.indexOf('aria-label="Warnings"')).toBeGreaterThan(-1)
    expect(shown.indexOf('aria-label="Warnings"')).toBeLessThan(
      shown.indexOf('class="runbook-body"'),
    )
  })

  it("draws its warnings where the issues bar goes to them", async () => {
    render(
      <Runbook
        session={session}
        document={document({
          warnings: [
            {
              _tag: "ConfigWarning",
              code: "unknownProp",
              message: "<Example> has no `colour` prop, so it is ignored.",
              location: {
                file: RUNBOOK,
                span: { start: { line: 4, column: 2 }, end: { line: 4, column: 9 } },
              },
            },
          ],
        })}
      />,
    )
    const list = screen.getByRole("list", { name: "Warnings" })
    const scrolled: string[] = []
    Reflect.set(list, "scrollIntoView", () => scrolled.push("warnings"))
    await userEvent.setup().click(screen.getByRole("button", { name: "Show details" }))
    expect(scrolled).toEqual(["warnings"])
  })

  it("shows each warning with its line", () => {
    const shown = page({
      warnings: [
        {
          _tag: "ConfigWarning",
          code: "unknownProp",
          message: "<Example> has no `colour` prop, so it is ignored.",
          location: {
            file: RUNBOOK,
            span: { start: { line: 4, column: 2 }, end: { line: 4, column: 9 } },
          },
        },
      ],
    })
    expect(shown).toContain("Line 4: &lt;Example&gt; has no `colour` prop, so it is ignored.")
  })

  it("says the nearest name a warning found", () => {
    const shown = page({
      warnings: [
        {
          _tag: "ConfigWarning",
          code: "unknownProp",
          message: "<Example> has no `colour` prop, so it is ignored.",
          location: {
            file: RUNBOOK,
            span: { start: { line: 4, column: 2 }, end: { line: 4, column: 9 } },
          },
          suggestion: "color",
        },
      ],
    })
    expect(shown).toContain(
      "Line 4: &lt;Example&gt; has no `colour` prop, so it is ignored. Did you mean &quot;color&quot;?",
    )
  })

  it("draws the runbook the window follows, once the session reloaded it, in place of the one it opened with", () => {
    const opened = document({
      tree: {
        type: "root",
        children: [paragraph("Before"), { type: "block", index: 0, children: [] }],
      },
      blocks: [taskAt(0, "removed")],
    })
    const reloaded = document({
      hash: `sha256:${"1".repeat(64)}`,
      tree: {
        type: "root",
        children: [paragraph("After"), { type: "block", index: 0, children: [] }],
      },
      blocks: [taskAt(0, "added")],
      warnings: [
        {
          _tag: "ConfigWarning",
          code: "unknownProp",
          message: "<Example> has no `colour` prop, so it is ignored.",
          location: {
            file: RUNBOOK,
            span: { start: { line: 4, column: 2 }, end: { line: 4, column: 9 } },
          },
        },
      ],
    })
    const shown = renderToStaticMarkup(
      <FollowingContext value={followingWith({ blocks: new Map(), document: reloaded })}>
        <Runbook session={session} document={opened} />
      </FollowingContext>,
    )
    expect(shown).toContain("<p>After</p>")
    expect(shown).toContain('id="runbook-block-added"')
    expect(shown).toContain("Line 4: &lt;Example&gt; has no `colour` prop")
    expect(shown).not.toContain("Before")
    expect(shown).not.toContain("removed")
  })

  it("draws the runbook it opened with until the window has read the session", () => {
    const shown = renderToStaticMarkup(
      <FollowingContext value={followingWith({ blocks: new Map() })}>
        <Runbook
          session={session}
          document={document({ tree: { type: "root", children: [paragraph("Before")] } })}
        />
      </FollowingContext>,
    )
    expect(shown).toContain("<p>Before</p>")
  })

  // The e2e specs wait for a frame's `data-status` to know the window has
  // read the session, and only then look for the trust prompt.
  it("draws each block of the runbook it opened with no status and no trust prompt until the window has read the session, then each block's status and the prompt in one render", async () => {
    const opened = document({
      tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
      blocks: [taskAt(0, "greet")],
    })
    const greet = {
      block: "greet",
      tag: "Example",
      class: "task",
      status: { _tag: "Blocked", by: [{ _tag: "Untrusted" }] },
      actions: [],
      outputs: {},
    }
    let answerSession: (view: unknown) => void = () => {}
    const main = fakeMain((tag) =>
      tag === "GetSession"
        ? new Promise((resolve) => {
            answerSession = resolve
          })
        : tag === "GetBlock"
          ? greet
          : tag === "GetDocument"
            ? Schema.encodeSync(DocumentView)(opened)
            : undefined,
    )
    const { before, read } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const following = followingOf(engine, session.session, {
            document: opened,
            settings: settingsWith(false),
          })
          const draw = () =>
            renderToStaticMarkup(
              <FollowingContext value={following}>
                <Runbook session={session} document={opened} />
              </FollowingContext>,
            )
          // The page as drawn at each change of what the window shows.
          const pages = yield* Queue.unbounded<string>()
          following.live.subscribe(() => Queue.offerUnsafe(pages, draw()))
          yield* Effect.acquireRelease(Effect.sync(following.start), (stop) => Effect.sync(stop))
          while (!main.asked.some(({ tag }) => tag === "GetSession")) yield* Effect.yieldNow
          const drawnBefore = [draw(), ...(yield* Queue.clear(pages))]
          answerSession({
            session: session.session,
            name: session.name,
            path: RUNBOOK,
            trust: { trusted: false, hash: opened.hash },
            blocks: [greet],
            shown: [],
            warnings: [],
          })
          let withStatus = yield* Queue.take(pages)
          while (!withStatus.includes("data-status")) withStatus = yield* Queue.take(pages)
          return { before: drawnBefore, read: withStatus }
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    for (const drawn of before) {
      expect(drawn).toContain('id="runbook-block-greet"')
      expect(drawn).not.toContain("data-status")
      expect(drawn).not.toContain('aria-label="Trust this runbook"')
    }
    // The first page with a status: the session's trust came with it.
    expect(read).toContain('data-status="Blocked"')
    expect(read).toContain('aria-label="Trust this runbook"')
  })

  it("says how many parts it shows only as text, and which", () => {
    const shown = page({
      tree: {
        type: "root",
        children: [
          { type: "mdxJsxFlowElement", name: "button", props: {}, children: [] },
          { type: "mdxJsxFlowElement", name: "button", props: {}, children: [] },
          { type: "math", value: "x" },
        ],
      },
    })
    expect(shown).toContain("can&#x27;t show 3 parts of the runbook yet")
    expect(shown).toContain("&lt;button&gt; (2), math (1)")
  })

  it("says nothing of such parts when there are none", () => {
    expect(page()).not.toContain("can&#x27;t show")
  })

  it("says when it is in instruction mode, above the runbook's box, and not when it isn't", () => {
    const inMode = (instructionMode: boolean) =>
      renderToStaticMarkup(
        <FollowingContext
          value={{
            live: makeLiveStore(),
            settings: makeSettingsStore(settingsWith(instructionMode)),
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
              Effect.succeed({
                _tag: "Failed",
                said: "Couldn't preview: No engine answers previews.",
              }),
            lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
          }}
        >
          <Runbook session={session} document={document({})} />
        </FollowingContext>,
      )
    const banner =
      "Instruction mode: nothing here runs automatically. Each step shows the exact command to copy and run yourself."
    const shown = inMode(true)
    expect(shown).toContain(banner)
    expect(shown.indexOf(banner)).toBeLessThan(shown.indexOf('class="runbook-body"'))
    expect(inMode(false)).not.toContain(banner)
  })
})
