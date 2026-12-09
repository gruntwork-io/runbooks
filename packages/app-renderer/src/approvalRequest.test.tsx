import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Deferred, Effect, Schema } from "effect"
import { BlockView, DocumentBlock, ShownView } from "@runbooks/core/protocol"
import type { Following } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { installDom } from "./testDom.ts"
import { makeTrustingStore } from "./trust.ts"
import { makeNotKeptStore } from "./hidden.ts"

// What an agent asked of a block that waits for the person, in the block's
// frame, as the person answers it, in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, within } = await import("@testing-library/react")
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
        readonly answer?: { readonly choice: string; readonly does: string }
        readonly nextRunVersion?: string
        readonly target?: Record<string, string | null>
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
 * The page with `block` alone in it, the engine holding `view` of it and
 * showing `shown` of it, in instruction mode when `instructionMode` is on.
 * Each answer the person gives is kept, and the engine's answer is
 * `answer`'s.
 */
function page(
  view: BlockView,
  {
    block = placed("task"),
    shown,
    instructionMode = false,
    answer = () => Effect.succeed(undefined),
  }: {
    readonly block?: DocumentBlock
    readonly shown?: ShownView
    readonly instructionMode?: boolean
    readonly answer?: () => Effect.Effect<string | undefined>
  } = {},
) {
  const answered: Answer[] = []
  const live = makeLiveStore()
  live.set({
    blocks: new Map([[view.block, view]]),
    ...(shown === undefined ? {} : { shown: new Map([[shown.index, shown]]) }),
    instructionMode,
  })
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
    resolve: (asked, approval, approve) =>
      Effect.suspend(() => {
        answered.push({ block: asked, approval, approve })
        return answer()
      }),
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

  it("says what the answer an agent's run gives its block's question does, in the block's words", () => {
    const does =
      "If the folder it makes is already there, it uses that folder as it is, and doesn't make it again."
    page(viewOf({ ...RUN, answer: { choice: "use", does } }))
    expect(request()?.textContent).toContain(does)
    cleanup()
    page(viewOf(RUN))
    expect(request()?.textContent).not.toContain("already there")
  })

  it("names the tenant an agent's sign-in to another is for, by its name and ID and the role, each invisible character in them marked", () => {
    page(
      viewOf(
        {
          approval: "a-1",
          action: "SignInTo",
          target: {
            role: "bill\u202eing",
            id: "00000000-0000-0000-0000-0000000fab01",
            name: "Fake Fabrikam",
          },
        },
        { class: "credential" },
      ),
      { block: placed("credential") },
    )
    const text = request()?.textContent ?? ""
    expect(text).toContain("Fake Fabrikam")
    expect(text).toContain("00000000-0000-0000-0000-0000000fab01")
    expect(text).toContain("billU+202Eing")
    expect(
      Array.from(request()?.querySelectorAll("mark") ?? [], (mark) => mark.textContent),
    ).toEqual(["U+202E"])
  })

  it("names the level and the target an agent's ChooseTarget asks for, and None for no target", () => {
    page(
      viewOf(
        { approval: "a-1", action: "ChooseTarget", target: { level: "subscription", id: "sub-1" } },
        { class: "credential" },
      ),
      { block: placed("credential") },
    )
    expect(request()?.textContent).toContain("subscription")
    expect(request()?.textContent).toContain("sub-1")
    cleanup()
    page(
      viewOf(
        { approval: "a-1", action: "ChooseTarget", target: { level: "subscription", id: null } },
        { class: "credential" },
      ),
      { block: placed("credential") },
    )
    expect(request()?.textContent).toContain("None")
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
    ["ChangeTarget", "An AI agent asks to change what this login works on, such as a tenant"],
    ["SignOut", "An AI agent asks to sign out of this login."],
  ])("says what a credential block's %s an agent asked for does", (action, said) => {
    page(viewOf({ approval: "a-1", action }, { class: "credential" }), {
      block: placed("credential"),
    })
    expect(request()?.textContent).toContain(said)
    expect(screen.getByRole("button", { name: "Approve" })).toBeDefined()
  })

  it("says an agent's SignIn in a switch replaces the login, at the target the card names, and that a Switch replaces nothing yet", () => {
    const switching = {
      class: "credential",
      credential: {
        _tag: "Switching",
        identity: { principal: "alice", kind: "user", method: "pat", targets: {} },
        source: "env",
        methods: [],
        choices: [],
      },
    }
    page(
      viewOf(
        {
          approval: "a-1",
          action: "SignIn",
          target: { level: "host", id: "gitlab.example.com", name: "gitlab.example.com" },
        },
        switching,
      ),
      { block: placed("credential") },
    )
    const card = request()?.textContent ?? ""
    expect(card).toContain(
      "An AI agent asks to sign in at the target shown, in place of this login.",
    )
    expect(card).toContain("If it works, this login is replaced")
    expect(card).toContain("If it fails, this login stays.")
    expect(card).toContain("Targetgitlab.example.com (gitlab.example.com)")
    expect(card).not.toContain("An AI agent asks to sign in here.")
    cleanup()
    page(
      viewOf(
        { approval: "a-1", action: "Switch", target: { level: "host" } },
        { class: "credential" },
      ),
      {
        block: placed("credential"),
      },
    )
    const switchCard = request()?.textContent ?? ""
    expect(switchCard).toContain("This login stays until the new sign-in is accepted")
    expect(switchCard).toContain(
      "Nothing is signed out. This login is replaced only if a sign-in there is accepted.",
    )
  })

  it("turns its buttons off while the engine is asked, and on again, saying why, when the ask failed, until another request replaces it", async () => {
    const user = userEvent.setup()
    const answering = Effect.runSync(Deferred.make<string | undefined>())
    // A credential block's, whose agent asks for one action, then another.
    const { answered, live } = page(
      viewOf({ approval: "a-1", action: "SignIn" }, { class: "credential" }),
      { block: placed("credential"), answer: () => Deferred.await(answering) },
    )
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
        blocks: new Map([
          ["deploy", viewOf({ approval: "a-2", action: "SignOut" }, { class: "credential" })],
        ]),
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

  describe("for a run of a next run", () => {
    const ASKED = "0123456789abcdef0123456789abcdef"
    const OTHER = "fedcba9876543210fedcba9876543210"
    const SCRIPTED = placed("task", { props: { command: 'echo "Hello, $NAME"' } })
    /** What the block shows: its next run at `version`, its NAME `name`. */
    const nextRunAt = (version: string, name: string) =>
      Schema.decodeUnknownSync(ShownView)({
        index: 0,
        nextRun: {
          version,
          document: `sha256:${"a".repeat(64)}`,
          scripts: [
            {
              source: { _tag: "Prop", prop: "command" },
              language: "bash",
              lines: 1,
              invisible: [],
            },
          ],
          env: [
            {
              name: "NAME",
              parts: [
                {
                  _tag: "Reference",
                  source: { _tag: "Input", path: ["Name"] },
                  state: { _tag: "Shown", value: name },
                },
              ],
            },
          ],
        },
      })
    const frame = () => document.getElementById("runbook-block-deploy")
    /** Where the frame draws the next run: in the request, or in the body. */
    const drawnIn = () =>
      Array.from(frame()?.querySelectorAll(".next-run") ?? [], (drawn) =>
        drawn.closest(".block-approval") === null ? "body" : "request",
      )

    it("draws the next run it asks to approve in the request, by Approve, in place of the body's, and the body's again once it goes", async () => {
      const user = userEvent.setup()
      const { answered, live } = page(viewOf({ ...RUN, nextRunVersion: ASKED }), {
        block: SCRIPTED,
        shown: nextRunAt(ASKED, "Ada"),
      })
      expect(drawnIn()).toEqual(["request"])
      expect(request()?.querySelector(".next-run-vars")?.textContent).toBe("NAMEAda")
      expect(request()?.querySelector("pre")?.textContent).toBe('echo "Hello, $NAME"')
      await user.click(screen.getByRole("button", { name: "Approve" }))
      expect(answered).toEqual([{ block: "deploy", approval: "a-1", approve: true }])
      act(() =>
        live.set({
          blocks: new Map([["deploy", viewOf(undefined)]]),
          shown: new Map([[0, nextRunAt(ASKED, "Ada")]]),
        }),
      )
      expect(drawnIn()).toEqual(["body"])
    })

    it("turns Approve off, and says why without claiming the run changed, while the window shows another next run than the one asked", async () => {
      const user = userEvent.setup()
      const { answered } = page(viewOf({ ...RUN, nextRunVersion: ASKED }), {
        block: SCRIPTED,
        shown: nextRunAt(OTHER, "Bob"),
      })
      expect(request()?.textContent).toContain(
        "This window shows a different run than the one the agent asked about, so it can't approve yet. If the run changed, the request goes and the agent can ask again.",
      )
      // Approve stays focusable, does nothing, and is described by why.
      const approve = screen.getByRole("button", { name: "Approve" })
      expect(approve.getAttribute("aria-disabled")).toBe("true")
      expect(approve).toHaveProperty("disabled", false)
      const why = document.getElementById(approve.getAttribute("aria-describedby") ?? "")
      expect(why?.textContent).toContain("shows a different run than the one the agent asked about")
      expect(why?.getAttribute("role")).toBe("status")
      await user.click(approve)
      expect(answered).toEqual([])
      // What it would run now is the body's, above Run, not the request's.
      expect(drawnIn()).toEqual(["body"])
      await user.click(screen.getByRole("button", { name: "Deny" }))
      expect(answered).toEqual([{ block: "deploy", approval: "a-1", approve: false }])
    })

    // Instruction mode draws no next run above Run
    // (`drawn` in frame.tsx is none there), but the request still draws the
    // one it asks, so the person reads what they deny.
    it("draws the next run it asks in instruction mode too, with Deny alone, and doesn't say it changed", () => {
      page(viewOf({ ...RUN, nextRunVersion: ASKED }), {
        block: SCRIPTED,
        shown: nextRunAt(ASKED, "Ada"),
        instructionMode: true,
      })
      expect(drawnIn()).toEqual(["request"])
      expect(request()?.querySelector(".next-run-vars")?.textContent).toBe("NAMEAda")
      expect(request()?.textContent).not.toContain(
        "a different run than the one the agent asked about",
      )
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
      expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false)
    })

    it("draws an output its env reads as a chip that takes no value: the person approves the run as drawn", () => {
      const reading = Schema.decodeUnknownSync(ShownView)({
        index: 0,
        nextRun: {
          version: ASKED,
          document: `sha256:${"a".repeat(64)}`,
          scripts: [
            {
              source: { _tag: "Prop", prop: "command" },
              language: "bash",
              lines: 1,
              invisible: [],
            },
          ],
          env: [
            {
              name: "TITLE",
              parts: [
                {
                  _tag: "Reference",
                  source: { _tag: "Output", block: "fetch", key: "title" },
                  state: { _tag: "Shown", value: "Fix typo" },
                },
              ],
            },
          ],
        },
      })
      page(viewOf({ ...RUN, nextRunVersion: ASKED }), { block: SCRIPTED, shown: reading })
      expect(drawnIn()).toEqual(["request"])
      const chip = request()?.querySelector(".next-run-vars dd > [data-state]")
      expect([chip?.tagName, chip?.getAttribute("data-state"), chip?.textContent]).toEqual([
        "SPAN",
        "linked",
        "Fix typo",
      ])
      const asked = request()
      if (asked === null) throw new Error("no request drawn")
      expect(within(asked).queryByRole("button", { name: /^fetch\.title/ })).toBeNull()
      expect(within(asked).queryByLabelText("Value for fetch.title")).toBeNull()
    })

    it("leaves the next run to the body for a request that names no version", () => {
      page(viewOf(RUN), { block: SCRIPTED, shown: nextRunAt(ASKED, "Ada") })
      expect(drawnIn()).toEqual(["body"])
      const approve = screen.getByRole("button", { name: "Approve" })
      expect(approve).toHaveProperty("disabled", false)
      expect([
        approve.getAttribute("aria-disabled"),
        approve.getAttribute("aria-describedby"),
      ]).toEqual([null, null])
    })
  })
})
