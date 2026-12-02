import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Deferred, Effect, Schema } from "effect"
import { BlockView, DocumentBlock } from "@runbooks/core/protocol"
import type { Following } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { makeSettingsStore } from "./settings.ts"
import { installDom } from "./testDom.ts"
import { makeTrustingStore } from "./trust.ts"

// What an agent asked of a block that waits for the person, in the block's
// frame, as the person answers it, in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { Markdown } = await import("./markdown.tsx")
afterEach(cleanup)

const placed = (kind: "task" | "credential", fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(DocumentBlock)({
    _tag: "Configured",
    index: 0,
    id: "deploy",
    tag: "Example",
    block: "Example",
    class: kind,
    span: { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } },
    step: true,
    effects: [],
    ...fields,
  })

/** The block's view as the engine sends it, awaiting the approval `asked` names, if it names one. */
const viewOf = (
  asked:
    | {
        readonly approval: string
        readonly action: string
        readonly existingFolder?: string
        readonly nextFilesVersion?: string
      }
    | undefined,
  rest: Record<string, unknown> = {},
) =>
  Schema.decodeUnknownSync(BlockView)({
    block: "deploy",
    tag: "Example",
    class: "task",
    status: { _tag: "Idle" },
    actions: asked === undefined ? ["run"] : ["run", "cancel"],
    outputs: {},
    ...(asked === undefined ? {} : { approval: { block: "deploy", ...asked } }),
    ...rest,
  })

const RUN = { approval: "a-1", action: "run" }

interface Answer {
  readonly block: string
  readonly approval: string
  readonly approve: boolean
}

/**
 * The page with `block` alone in it, the engine holding `view` of it, in
 * instruction mode when `instructionMode` is on. Each answer the person
 * gives is kept, and the engine's answer is `answer`'s.
 */
function page(
  view: BlockView,
  {
    block = placed("task"),
    instructionMode = false,
    answer = () => Effect.succeed(undefined),
  }: {
    readonly block?: DocumentBlock
    readonly instructionMode?: boolean
    readonly answer?: () => Effect.Effect<string | undefined>
  } = {},
) {
  const answered: Answer[] = []
  const live = makeLiveStore()
  live.set({ blocks: new Map([[view.block, view]]), instructionMode })
  const following: Following = {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    act: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: (asked, approval, approve) =>
      Effect.suspend(() => {
        answered.push({ block: asked, approval, approve })
        return answer()
      }),
    trust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
  }
  render(
    <FollowingContext value={following}>
      <Markdown
        document={{
          tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
          blocks: [block],
        }}
        runbook="/work/runbook.mdx"
        session="s-1"
      />
    </FollowingContext>,
  )
  return { answered, live }
}

const request = () => screen.queryByRole("region", { name: "An agent's request" })

describe("an agent's request in its block's frame", () => {
  it("shows a run an agent asked for, with Approve and Deny, which answer it as the person, until the engine no longer holds it", async () => {
    const user = userEvent.setup()
    const { answered, live } = page(viewOf(RUN))
    expect(request()?.textContent).toContain("An AI agent asks to run this block.")
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(answered).toEqual([{ block: "deploy", approval: "a-1", approve: true }])
    // The engine took it: nothing more to answer, until the request goes from the view.
    expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", true)
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", true)
    act(() => live.set({ blocks: new Map([["deploy", viewOf(undefined)]]) }))
    expect(request()).toBeNull()
    // Another request, from scratch.
    act(() => live.set({ blocks: new Map([["deploy", viewOf({ ...RUN, approval: "a-2" })]]) }))
    await user.click(screen.getByRole("button", { name: "Deny" }))
    expect(answered.at(-1)).toEqual({ block: "deploy", approval: "a-2", approve: false })
  })

  it("says when an agent's run would use a folder already there as it is", () => {
    page(viewOf({ ...RUN, existingFolder: "use" }))
    expect(request()?.textContent).toContain(
      "If the folder it makes is already there, it uses that folder as it is, and doesn't make it again.",
    )
    cleanup()
    page(viewOf(RUN))
    expect(request()?.textContent).not.toContain("already there")
  })

  it("says an agent's Update writes the changes the block shows, and nothing once a file there changes", () => {
    page(viewOf({ ...RUN, nextFilesVersion: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }))
    expect(request()?.textContent).toContain(
      "It writes the changes Update shows below. If a file there changes before you approve, it writes nothing, and the block shows the change.",
    )
    cleanup()
    page(viewOf(RUN))
    expect(request()?.textContent).not.toContain("Update shows")
  })

  it.each([
    ["Confirm", "An AI agent asks to use the login found here."],
    ["SignIn", "An AI agent asks to sign in here."],
    ["ChooseTarget", "An AI agent asks to choose what this login works on"],
    ["SignOut", "An AI agent asks to sign out of this login."],
  ])("says what a credential block's %s an agent asked for does", (action, said) => {
    page(viewOf({ approval: "a-1", action }, { class: "credential" }), {
      block: placed("credential"),
    })
    expect(request()?.textContent).toContain(said)
    expect(screen.getByRole("button", { name: "Approve" })).toBeDefined()
  })

  it("turns its buttons off while the engine is asked, and on again, saying why, when the ask failed, until another request replaces it", async () => {
    const user = userEvent.setup()
    const answering = Effect.runSync(Deferred.make<string | undefined>())
    const { answered, live } = page(viewOf(RUN), { answer: () => Deferred.await(answering) })
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", true)
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", true)
    await user.click(screen.getByRole("button", { name: "Deny" }))
    expect(answered.map(({ approve }) => approve)).toEqual([true])
    await act(() =>
      Effect.runPromise(Deferred.succeed(answering, "The engine did not answer: it timed out.")),
    )
    expect(screen.getByText("The engine did not answer: it timed out.").className).toBe(
      "block-approval-said",
    )
    expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false)
    // The agent asked again, for another action: what was said is of the one before.
    act(() =>
      live.set({
        blocks: new Map([["deploy", viewOf({ approval: "a-2", action: "SignOut" })]]),
      }),
    )
    expect(request()?.textContent).toContain("An AI agent asks to sign out of this login.")
    expect(screen.queryByText("The engine did not answer: it timed out.")).toBeNull()
  })

  it("shows on a block folded once done, which nothing else answers it in", () => {
    page(viewOf(RUN, { status: { _tag: "Done", outcome: "success" } }), {
      block: placed("task", { autoCollapse: true }),
    })
    expect(screen.getByRole("button", { name: "Open" })).toBeDefined()
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull()
    expect(request()?.textContent).toContain("An AI agent asks to run this block.")
  })

  it("in instruction mode, which runs nothing, offers Deny alone and says how to approve", async () => {
    const user = userEvent.setup()
    const { answered } = page(viewOf(RUN), { instructionMode: true })
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
    expect(request()?.textContent).toContain("Turn off instruction mode to approve it.")
    await user.click(screen.getByRole("button", { name: "Deny" }))
    expect(answered).toEqual([{ block: "deploy", approval: "a-1", approve: false }])
  })

  it("draws no request for a block whose view holds none", () => {
    page(viewOf(undefined))
    expect(request()).toBeNull()
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
  })
})
