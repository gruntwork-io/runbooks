import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { DocumentView, SessionSummary } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { type Following, FollowingContext, followingOf } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { NOTHING_PRESSED } from "./pressed.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installDom } from "./testDom.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { makeNotKeptStore } from "./hidden.ts"
import type { WindowCommands } from "./palette/windowCommands.ts"

const uninstall = installDom()
afterAll(uninstall)
const { Runbook } = await import("./runbook.tsx")
const { WindowCommandsContext } = await import("./palette/windowCommands.ts")
const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

const RUNBOOK = "/work/demo/runbook.mdx"

const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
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

const settingsWith = (on: boolean) => ({ ...SETTINGS, instructionMode: on })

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
}

describe("the runbook page", () => {
  it("holds the walked body, with no heading of its own, nor the front matter's title", () => {
    const shown = page({ title: "Deploy the VPC" })
    expect(shown).toContain(
      '<div class="runbook-body" data-testid="runbook-body" style="display:flow-root;overflow-y:clip">' +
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

  it("draws the issues bar in the page above the body, and a click on its toggle hides the lists", async () => {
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
    const bar = screen.getByRole("status").closest(".issues")
    const body = window.document.querySelector(".runbook-body")
    expect(bar?.closest("article.runbook")).not.toBeNull()
    expect(bar?.compareDocumentPosition(body!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.getByRole("list", { name: "Warnings" })).toBeDefined()
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Hide until the runbook changes" }))
    expect(screen.queryByRole("list", { name: "Warnings" })).toBeNull()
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
    const list = shown.slice(shown.indexOf('aria-label="Warnings"'))
    expect(list).toContain("&lt;Example&gt; has no `colour` prop, so it is ignored.")
    expect(list).toContain(">line 4<")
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
      "&lt;Example&gt; has no `colour` prop, so it is ignored. Did you mean &quot;color&quot;?",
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
    expect(shown).toContain("&lt;Example&gt; has no `colour` prop")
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
              Effect.succeed({
                _tag: "Failed",
                said: "Couldn't preview: No engine answers previews.",
              }),
            lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
            suggest: () => Effect.succeed({ _tag: "NotOffered" }),
          }}
        >
          <Runbook session={session} document={document({})} />
        </FollowingContext>,
      )
    const banner =
      "Instruction mode is on, so Runbooks runs nothing. Each step shows the command for you to copy and run."
    const shown = inMode(true)
    expect(shown).toContain(banner)
    expect(shown.indexOf(banner)).toBeLessThan(shown.indexOf('class="runbook-body"'))
    expect(inMode(false)).not.toContain(banner)
  })
})

describe("Turn off in Instruction mode's banner", () => {
  const inInstructionMode = (trusted: boolean) => {
    const shownDocument = document({ blocks: [taskAt(0, "deploy")] })
    const live = makeLiveStore()
    live.set({
      blocks: new Map(),
      instructionMode: true,
      trust: { trusted, hash: shownDocument.hash },
    })
    const asked: unknown[] = []
    const commands = {
      publish: () => {},
      now: () => ({ changeSettings: (changes: unknown) => asked.push(changes) }),
    } as unknown as WindowCommands
    render(
      <WindowCommandsContext value={commands}>
        <FollowingContext value={{ ...followingWith(live.get()), live }}>
          <Runbook session={session} document={shownDocument} />
        </FollowingContext>
      </WindowCommandsContext>,
    )
    const button = screen.getByRole("button", { name: "Turn off Instruction mode" })
    const saved = () => act(() => live.set({ ...live.get(), instructionMode: false }))
    return { asked, button, saved, user: userEvent.setup() }
  }
  const heldEnterGoesThrough = () =>
    fireEvent.keyDown(globalThis.document.activeElement!, { key: "Enter", repeat: true })
  const focusOn = (selector: string) =>
    waitFor(() =>
      expect(
        globalThis.document.activeElement === globalThis.document.querySelector(selector),
      ).toBe(true),
    )

  it("turns the mode off and puts the focus on the trust notice, and a held Enter does nothing more", async () => {
    const { asked, button, saved, user } = inInstructionMode(false)
    button.focus()
    await user.keyboard("{Enter>}")
    expect(asked).toEqual([{ instructionMode: false }])
    expect(heldEnterGoesThrough()).toBe(false)
    saved()
    expect(screen.queryByRole("button", { name: "Turn off Instruction mode" }) === null).toBe(true)
    await focusOn(".runbook > .trust")
    expect(heldEnterGoesThrough()).toBe(false)
    await user.keyboard("{/Enter}")
    expect(asked).toHaveLength(1)
  })

  it("puts the focus at the start of the body of a trusted runbook", async () => {
    const { button, saved, user } = inInstructionMode(true)
    button.focus()
    await user.keyboard("{Enter}")
    saved()
    await focusOn(".runbook > .runbook-body")
  })

  it("keeps the banner and the focus while the setting is not saved", async () => {
    const { button, user } = inInstructionMode(false)
    await user.click(button)
    await act(() => Bun.sleep(10))
    expect(screen.getByRole("button", { name: "Turn off Instruction mode" }) === button).toBe(true)
    expect(globalThis.document.activeElement === button).toBe(true)
  })

  it("leaves the focus alone when it is elsewhere as the mode goes off", async () => {
    const { saved } = inInstructionMode(false)
    saved()
    await act(() => Bun.sleep(10))
    expect(globalThis.document.activeElement === globalThis.document.body).toBe(true)
  })
})
