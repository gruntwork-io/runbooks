import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Exit, Schema, Scope } from "effect"
import * as registry from "@runbooks/blocks"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { PAGE_MESSAGE_CHANNEL } from "@runbooks/core/document/embedMessages"
import { BlockView, DocumentView, SessionId, Settings, TrustState } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
import { withCanRun } from "../test-utils/canRun.ts"
import { seenAs } from "../test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { variantViewKey, views } = await import("@runbooks/blocks/viewMap")
const { FollowingContext, followingOf } = await import("../following.ts")
const { RunbookMarkdown: Markdown } = await import("../runbookMarkdown.tsx")
quickTimers()

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const HASH = `sha256:${"0".repeat(64)}`
const AT = { span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }

interface Inner {
  readonly tag: string
  readonly props?: Readonly<Record<string, unknown>>
}

const documentOf = (tag: string, inner: Inner, nested: boolean) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: {
      type: "root",
      children: [
        {
          type: "block",
          index: 0,
          children: nested ? [{ type: "block", index: 1 }] : [],
        },
        ...(nested ? [] : [{ type: "block", index: 1 }]),
      ],
    },
    blocks: [
      {
        _tag: "Configured",
        index: 0,
        id: "deploy",
        tag,
        block: tag,
        class: "task",
        ...AT,
        step: true,
        effects: ["process"],
      },
      {
        _tag: "Configured",
        index: 1,
        id: "config",
        tag: inner.tag,
        block: inner.tag,
        ...(inner.props === undefined ? {} : { props: inner.props }),
        class: "form",
        ...AT,
        ...(nested ? { step: false, nestedIn: 0 } : { step: true }),
        effects: [],
      },
    ],
    warnings: [],
  })

const VIEWS = [
  { block: "deploy", class: "task", actions: ["run"] },
  {
    block: "config",
    class: "form",
    actions: ["setValues"],
    fields: [
      {
        name: "zone",
        type: "string",
        description: { type: "root", children: [] },
        required: false,
        sensitive: false,
        validations: [],
        reviewed: false,
        linkedDefault: false,
        unresolved: [],
        value: { _tag: "Shown", value: "a" },
      },
    ],
  },
] as const

const viewsAt = (running: boolean, nested: boolean, page: boolean) =>
  new Map(
    VIEWS.map((view) =>
      Schema.decodeUnknownSync(BlockView)(
        withCanRun({
          tag: "Example",
          status: { _tag: running && view.block === "deploy" ? "Running" : "Idle" },
          outputs: {},
          sequence: running ? 2 : 1,
          ...view,
          // As the engine has it: a form written in a running step takes no values, a page's aside.
          ...(running && nested && !page && view.block === "config"
            ? { actions: ["confirmValues"] }
            : {}),
        }),
      ),
    ).map((view) => [view.block, view]),
  )

const rest = () => act(() => Effect.runPromise(Effect.sleep(20)))

const drawnByTheFrame = (tag: string) => !(tag in views)
const STEPS = Object.keys(registry).filter(
  (tag) =>
    drawnByTheFrame(tag) &&
    blocksOf(registry, tag).some(
      (block) =>
        block.class === "task" &&
        block.children.kind === "markdown" &&
        block.children.ownForm !== false,
    ),
)

const drawn = async (
  tag: string,
  inner: Inner = { tag: "Example" },
  { nested = true, viewData }: { nested?: boolean; viewData?: unknown } = {},
) => {
  const document = documentOf(tag, inner, nested)
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const answers: Array<(value: unknown) => void> = []
  const main = fakeMain(
    () =>
      new Promise((resolve) => {
        answers.push(resolve)
      }),
  )
  const client = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  const live = makeLiveStore()
  const shown = new Map(viewData === undefined ? [] : [[1, { viewData }]])
  const show = (running: boolean) =>
    live.set({
      document,
      blocks: viewsAt(running, nested, inner.tag === EMBEDDED_PAGE),
      shown: shown as unknown as NonNullable<ReturnType<typeof live.get>["shown"]>,
      trust: Schema.decodeSync(TrustState)({ trusted: true, hash: HASH }),
    })
  show(false)
  render(
    <FollowingContext
      value={{
        ...followingOf(
          client,
          Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"),
          { document, settings: Schema.decodeUnknownSync(Settings)(SETTINGS) },
        ),
        live,
      }}
    >
      <Markdown document={document} runbook="/work/runbook.mdx" session="s-1" />
    </FollowingContext>,
  )
  const running = () => act(async () => show(true))
  const sent = () =>
    main.asked
      .filter((request) => request.tag === "SetValues")
      .map(({ payload }) => (payload as { values: unknown }).values)
  const refuse = async () => {
    await act(async () => {
      answers[0]!({ _tag: "Refused", reason: { _tag: "AlreadyRunning" } })
    })
    await rest()
  }
  const pressRun = () => fireEvent.click(screen.getByRole("button", seenAs("Run")))
  return { running, sent, refuse, pressRun }
}

describe("a form written inside a step", () => {
  it("can be written inside several of the steps the frame draws", () => {
    expect(STEPS.length).toBeGreaterThanOrEqual(2)
  })

  for (const tag of STEPS)
    it(`is read-only while its step is asked to run: ${tag}`, async () => {
      const step = await drawn(tag)
      const zone = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Zone" })
      expect(zone().readOnly).toBe(false)
      step.pressRun()
      expect(zone().readOnly).toBe(true)
      await rest()
      await step.refuse()
      expect(zone().readOnly).toBe(false)
    })
})

const FORM_VIEWS = Object.keys(registry).filter(
  (tag) =>
    blocksOf(registry, tag).some((block) => block.class === "form") &&
    (tag in views || variantViewKey({ block: tag, class: "form" }) in views),
)
const [PICKER] = FORM_VIEWS.filter((tag) => blocksOf(registry, tag).length === 1)
const [EMBEDDED_PAGE] = FORM_VIEWS.filter((tag) => blocksOf(registry, tag).length > 1)

const PAGE = { src: "./assets/site/index.html", outputs: ["zone"] }

describe("an embedded page written inside a step", () => {
  it("has the values it sends during the step's run reach the engine", async () => {
    const step = await drawn(STEPS[0]!, { tag: EMBEDDED_PAGE!, props: PAGE })
    fireEvent.click(screen.getByRole("button", { name: "Load page" }))
    const webview = document.querySelector("webview")!
    Object.assign(webview, {
      getURL: () => webview.getAttribute("src"),
      send: () => Promise.resolve(),
    })
    await step.running()
    fireEvent(
      webview,
      Object.assign(new Event("ipc-message"), {
        channel: PAGE_MESSAGE_CHANNEL,
        args: [{ type: "runbooks:set-outputs", outputs: { zone: "b" } }],
      }),
    )
    await rest()
    await act(() => Bun.sleep(100))
    expect(step.sent()).toEqual([{ zone: "b" }])
  })
})

const RULE = '.block-body > :has(~ .form[data-gray]) select[aria-disabled="true"]'

const FOLDERS = {
  _tag: "Read",
  data: { _tag: "Folders", path: "", levels: [{ _tag: "Listed", folders: ["dev"] }] },
}

describe("a folder picker", () => {
  const picker = async (nested: boolean) => {
    const step = await drawn(
      STEPS[0]!,
      { tag: PICKER!, props: { title: "Pick", rootDir: "envs" } },
      { nested, viewData: FOLDERS },
    )
    const level = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Level 1" })
    const pick = () => fireEvent.change(level(), { target: { value: "dev" } })
    return { ...step, level, pick }
  }

  it("is grayed by the rule the app's style has for it", () => {
    expect(readFileSync(new URL("../app.css", import.meta.url), "utf8")).toContain(`  ${RULE} {`)
  })

  it("written inside a step sends nothing during the run", async () => {
    const step = await picker(true)
    await step.running()
    step.pick()
    await rest()
    expect(step.sent()).toEqual([])
    expect(step.level().value).toBe("")
  })

  it("written inside a step takes no pick in the moment of the press, and turns gray 0.3 s later", async () => {
    const step = await picker(true)
    step.pressRun()
    step.pick()
    expect(step.level().getAttribute("aria-disabled")).toBe("true")
    expect(step.level().matches(RULE)).toBe(false)
    await act(() => Effect.runPromise(Effect.sleep(400)))
    expect(step.level().matches(RULE)).toBe(true)
    await step.refuse()
    expect(step.sent()).toEqual([])
    expect(step.level().matches(RULE)).toBe(false)
  })

  it("that stands by itself is neither grayed nor marked while a step runs", async () => {
    const step = await picker(false)
    step.pressRun()
    await act(() => Effect.runPromise(Effect.sleep(400)))
    expect(step.level().getAttribute("aria-disabled")).toBeNull()
    expect(step.level().matches(RULE)).toBe(false)
    step.pick()
    await step.refuse()
    expect(step.sent()).toEqual([{ path: "dev" }])
  })
})
