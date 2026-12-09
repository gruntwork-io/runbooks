import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Deferred, Effect, Schema } from "effect"
import { useEffect, useEffectEvent, useState } from "react"
import type { View } from "@runbooks/blocks/viewMap"
import type { LookedUp } from "@runbooks/ui/lookup"
import { BlockView, DocumentBlock, Settings } from "@runbooks/core/protocol"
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

// What the frame gives a block's own view to ask its block's lookup, and to
// draw in its block's form (`ViewProps.lookup`, `ViewProps.slot`), in a jsdom
// page (testDom.ts) over an engine that answers a lookup when the test says.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { FollowingContext } = await import("./following.ts")
const { useOptions } = await import("./fieldSlots.tsx")
const { Markdown } = await import("./markdown.tsx")
const { ViewsContext } = await import("./frame.tsx")
afterEach(cleanup)

const block = Schema.decodeUnknownSync(DocumentBlock)({
  _tag: "Configured",
  index: 0,
  id: "clone",
  tag: "Example",
  block: "Example",
  class: "task",
  span: { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } },
  step: true,
  effects: [],
})

const view = Schema.decodeUnknownSync(BlockView)({
  block: "clone",
  tag: "Example",
  class: "task",
  status: { _tag: "Idle" },
  actions: ["run", "setValues"],
  outputs: {},
  fields: [
    {
      name: "gitUrl",
      type: "string",
      description: { type: "root", children: [] },
      required: true,
      sensitive: false,
      validations: [],
      reviewed: false,
      linkedDefault: false,
      unresolved: [],
      placeholder: "https://github.com/org/repo.git",
    },
  ],
})

/** What the engine was asked, and whether each lookup it started was stopped. */
interface Asked {
  readonly block: string
  readonly request: Schema.Json
  stopped: boolean
  /** Answers the lookup, as the engine would. */
  readonly answer: (outcome: LookedUp) => void
}

/** The same block, written with no id. */
const { id: _id, ...ANONYMOUS_BLOCK } = Schema.encodeSync(DocumentBlock)(block)
const anonymous = Schema.decodeUnknownSync(DocumentBlock)(ANONYMOUS_BLOCK)

/** The frame drawing `Own` for a task block, over an engine that answers each lookup when `answer` is called. */
function drawn(
  Own: View<Schema.Json, Schema.Json, Schema.Json>,
  written: DocumentBlock = block,
  shown: BlockView = view,
) {
  const asked: Asked[] = []
  const live = makeLiveStore()
  live.set({ blocks: new Map([[shown.block, shown]]) })
  const following: Following = {
    live,
    settings: makeSettingsStore(
      Schema.decodeUnknownSync(Settings)({
        theme: "system",
        instructionMode: false,
        runbookWidth: null,
        askAboutGeneratedFiles: true,
        caBundleFile: null,
        proxy: null,
        agentAccess: false,
        confirmAgentRuns: true,
        hiddenInRunbooks: [],
      }),
    ),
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
    lookup: (id, request) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<LookedUp>()
        const entry: Asked = {
          block: id,
          request,
          stopped: false,
          answer: (outcome) => {
            Effect.runFork(Deferred.succeed(gate, outcome))
          },
        }
        asked.push(entry)
        return yield* Deferred.await(gate).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              entry.stopped = true
            }),
          ),
        )
      }),
  }
  render(
    <FollowingContext value={following}>
      <ViewsContext value={{ Example: Own }}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [written],
          }}
          runbook="/work/runbook.mdx"
          session="s-1"
        />
      </ViewsContext>
    </FollowingContext>,
  )
  return asked
}

/** A view that asks its lookup once it is drawn, and says what came of it. */
const Asking: View<Schema.Json, Schema.Json, Schema.Json> = ({ lookup }) => {
  const [outcome, setOutcome] = useState<LookedUp | undefined>(undefined)
  // The frame gives a new `lookup` each time it draws: the ask is made once, by the latest.
  const ask = useEffectEvent(() => lookup({ _tag: "Owners" }, setOutcome))
  useEffect(() => ask(), [])
  return (
    <p>
      {outcome === undefined
        ? "asking"
        : outcome._tag === "Replied"
          ? `replied ${JSON.stringify(outcome.reply)}`
          : `failed: ${outcome.said}`}
    </p>
  )
}

describe("a block's own view, asking its block's lookup", () => {
  it("sends the request for its block, and gets the reply once the engine answers", async () => {
    const asked = drawn(Asking)
    expect(screen.getByText("asking")).not.toBeNull()
    expect(asked.map(({ block: id, request }) => [id, request])).toEqual([
      ["clone", { _tag: "Owners" }],
    ])
    await act(async () => asked[0]?.answer({ _tag: "Replied", reply: { owners: [] } }))
    expect(screen.getByText('replied {"owners":[]}')).not.toBeNull()
  })

  it("gets the words the engine gave for why there is no reply", async () => {
    const asked = drawn(Asking)
    await act(async () => asked[0]?.answer({ _tag: "Failed", said: "GitHub answered 403." }))
    expect(screen.getByText("failed: GitHub answered 403.")).not.toBeNull()
  })

  it("stops the engine's lookup when the view stops asking, and is told nothing after", async () => {
    const asked = drawn(Asking)
    cleanup()
    await act(async () => {})
    expect(asked[0]?.stopped).toBe(true)
  })
})

describe("a block's own view, asking though its block has no id", () => {
  it("is told it can't look anything up, and the engine is asked nothing", async () => {
    const asked = drawn(Asking, anonymous)
    await act(async () => {})
    expect(screen.getByText(/^failed: This block has no id/)).not.toBeNull()
    expect(asked).toEqual([])
  })
})

describe("a block's own view, drawing in its block's form", () => {
  const Under: View<Schema.Json, Schema.Json, Schema.Json> = ({ slot }) =>
    slot("gitUrl", {
      node: <button type="button">Browse repositories</button>,
      placeholder: "https://gitlab.acme.dev/group/project.git",
    })

  it("draws under the field it names and in its empty box, in a task's form", () => {
    drawn(Under)
    const under = screen.getByRole("button", { name: "Browse repositories" })
    expect(under.closest('[data-testid="field-gitUrl"]')).not.toBeNull()
    expect(screen.getByRole("textbox", { name: /Git URL/ }).getAttribute("placeholder")).toBe(
      "https://gitlab.acme.dev/group/project.git",
    )
  })

  it("holds the names the view gives for a field in the form's slots, for the field it names", () => {
    const Listing = ({ field }: { readonly field: string }) => (
      <p>{`${field}: ${JSON.stringify(useOptions(field) ?? "none")}`}</p>
    )
    const Choosing: View<Schema.Json, Schema.Json, Schema.Json> = ({ slot }) => (
      <>
        {slot("gitUrl", { options: ["bug", "docs"] })}
        <Listing field="gitUrl" />
        <Listing field="ref" />
      </>
    )
    drawn(Choosing)
    expect(screen.getByText('gitUrl: ["bug","docs"]')).not.toBeNull()
    expect(screen.getByText('ref: "none"')).not.toBeNull()
  })

  it("gives the view the fields of its task's own form, as it gets a form block's", () => {
    const Naming: View<Schema.Json, Schema.Json, Schema.Json> = ({ fields }) => (
      <p>{(fields ?? []).map((each) => each.name).join(",")}</p>
    )
    drawn(Naming)
    expect(screen.getByText("gitUrl")).not.toBeNull()
  })
})

describe("a block's own view, drawing after a section of its block's form", () => {
  const field = (name: string, rest: Record<string, unknown> = {}) => ({
    name,
    type: "string",
    description: { type: "root", children: [] },
    required: false,
    sensitive: false,
    validations: [],
    reviewed: false,
    linkedDefault: false,
    unresolved: [],
    ...rest,
  })
  const sectioned = Schema.decodeUnknownSync(BlockView)({
    block: "clone",
    tag: "Example",
    class: "task",
    status: { _tag: "Idle" },
    actions: ["run", "setValues"],
    outputs: {},
    fields: [field("Title"), field("Branch", { section: "Commit" })],
    sections: [{ name: "Commit", collapsed: true }],
  })
  const After: View<Schema.Json, Schema.Json, Schema.Json> = ({ sectionSlot }) =>
    sectionSlot("Commit", { node: <p>files to commit</p> })

  it("draws after the section it names, outside its fold, in a task's form", () => {
    drawn(After, block, sectioned)
    const node = screen.getByText("files to commit")
    expect(screen.queryByRole("textbox", { name: /Branch/ })).toBeNull()
    expect(node.closest(".form-section")).toBeNull()
    expect(node.closest("[data-section-slot]")?.previousElementSibling?.className).toBe(
      "form-section",
    )
  })

  it("draws nothing for a block with no form, whose view is drawn alone", () => {
    const note = Schema.decodeUnknownSync(DocumentBlock)({
      _tag: "Configured",
      index: 0,
      id: "note",
      tag: "Example",
      block: "Example",
      class: "display",
      span: { start: { line: 3, column: 1 }, end: { line: 3, column: 20 } },
      step: false,
      effects: [],
      props: {},
    })
    const Noting: View<Schema.Json, Schema.Json, Schema.Json> = ({ sectionSlot }) => (
      <div>
        <p>a note</p>
        {sectionSlot("Commit", { node: <p>files to commit</p> })}
      </div>
    )
    drawn(Noting, note, sectioned)
    expect(screen.getByText("a note")).not.toBeNull()
    expect(screen.queryByText("files to commit")).toBeNull()
  })
})
