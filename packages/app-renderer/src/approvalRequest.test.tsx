import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { DateTime, Deferred, Effect, Schema } from "effect"
import { BlockView, DocumentBlock, ShownView } from "@runbooks/core/protocol"
import { makeLiveStore } from "./live.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"
import { secondClickArrives } from "./test-utils/secondClick.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { stateOf } from "./test-utils/parts.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")
afterEach(cleanup)

const placed = (kind: "form" | "task" | "credential", fields: Record<string, unknown> = {}) =>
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
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block: "deploy",
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: asked === undefined ? ["run"] : ["run", "cancel"],
      outputs: {},
      ...(asked === undefined ? {} : { approval: { block: "deploy", ...asked } }),
      ...rest,
    }),
  )

const RUN = { approval: "a-1", action: "run" }

interface Answer {
  readonly block: string
  readonly approval: string
  readonly approve: boolean
}

function page(
  view: BlockView,
  {
    block = placed("task"),
    shown,
    answer = () => Effect.succeed(undefined),
  }: {
    readonly block?: DocumentBlock
    readonly shown?: ShownView
    readonly answer?: () => Effect.Effect<string | undefined>
  } = {},
) {
  const answered: Answer[] = []
  const live = makeLiveStore()
  live.set({
    blocks: new Map([[view.block, view]]),
    ...(shown === undefined ? {} : { shown: new Map([[shown.index, shown]]) }),
  })
  const following = fakeFollowing({
    live,
    resolve: (asked, approval, approve, stopped) =>
      Effect.suspend(() => {
        answered.push({ block: asked, approval, approve })
        if (approve) stopped?.("It didn't run.")
        return answer()
      }),
  })
  render(
    <FollowingContext value={following}>
      <Markdown
        document={{
          tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
          blocks: [block],
        }}
        runbook="/work/runbook.mdx"
        session="00000000-0000-7000-8000-000000000001"
      />
    </FollowingContext>,
  )
  return { answered, live }
}

const request = () => screen.queryByRole("region", { name: "An agent's request" })
const answerButton = (name: "Approve" | "Deny") =>
  screen.getByRole<HTMLButtonElement>("button", { name })

/** As a browser does: each keydown nobody prevents clicks what has the focus. */
const enter = (repeat: boolean) => {
  const on = document.activeElement ?? document.body
  if (fireEvent.keyDown(on, { key: "Enter", repeat })) fireEvent.click(on)
}
const holdEnter = () => {
  for (let turn = 0; turn < 8; turn++) enter(turn > 0)
}

describe("an agent's request in its block's frame", () => {
  it("shows a run an agent asked for, with Approve and Deny, which answer it as the person, until the engine no longer holds it, and says why an approved run didn't start", async () => {
    const user = userEvent.setup()
    const { answered, live } = page(viewOf(RUN))
    expect(request()?.textContent).toContain("An AI agent asks to run this block.")
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(secondClickArrives()).toBe(false)
    expect(answered).toEqual([{ block: "deploy", approval: "a-1", approve: true }])
    expect(screen.getAllByText("It didn't run.")).not.toEqual([])
    expect(stateOf(answerButton("Approve"))).toBe("off")
    expect(stateOf(answerButton("Deny"))).toBe("off")
    act(() => live.set({ blocks: new Map([["deploy", viewOf(undefined)]]) }))
    expect(screen.queryByLabelText("An agent's request")).toBeNull()
    act(() => live.set({ blocks: new Map([["deploy", viewOf({ ...RUN, approval: "a-2" })]]) }))
    await user.click(screen.getByRole("button", { name: "Deny" }))
    expect(secondClickArrives()).toBe(false)
    expect(answered.at(-1)).toEqual({ block: "deploy", approval: "a-2", approve: false })
  })

  it("shows an agent's request to stop a run or reset a task or a form, saying what stays, and answers it as the person", async () => {
    const user = userEvent.setup()
    const running = { status: { _tag: "Running" }, actions: ["cancel", "reset"] }
    const { answered } = page(viewOf({ approval: "a-1", action: "cancel" }, running))
    expect(request()?.textContent).toContain("An AI agent asks to stop this block.")
    expect(request()?.textContent).toContain("Its run ends where it is.")
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(answered).toEqual([{ block: "deploy", approval: "a-1", approve: true }])
    for (const kind of ["task", "form"] as const) {
      cleanup()
      page(viewOf({ approval: "a-2", action: "reset" }, { class: kind }), { block: placed(kind) })
      expect(request()?.textContent).toContain("An AI agent asks to reset this block.")
      expect(request()?.textContent).toContain("wait until it runs, or is submitted, again")
    }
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

  it("names the target an agent's ChooseTarget or SignInTo is for by the masked name and ID the engine sent, with no value of its own", () => {
    for (const action of ["ChooseTarget", "SignInTo"]) {
      page(
        viewOf(
          {
            approval: "a-1",
            action,
            target: { level: "account", id: "<redacted>", name: "Held <redacted>" },
          },
          { class: "credential" },
        ),
        { block: placed("credential") },
      )
      expect(request()?.querySelector("dl > dd:last-of-type")?.textContent).toBe(
        "Held <redacted> (<redacted>)",
      )
      cleanup()
    }
  })

  it("says an agent's Update writes the changes the Pending tab shows, by the choice for a file the person changed, and nothing once a file there changes", () => {
    page(viewOf({ ...RUN, nextFilesVersion: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }))
    expect(request()?.textContent).toContain(
      "It writes the changes the Files panel's Pending tab shows, as the Menu says for a file you changed. If a file there changes before you approve, it writes nothing, and the tab shows the change.",
    )
    cleanup()
    page(viewOf(RUN))
    expect(request()?.textContent).not.toContain("Pending tab")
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
    const { answered, live } = page(
      viewOf({ approval: "a-1", action: "SignIn" }, { class: "credential" }),
      { block: placed("credential"), answer: () => Deferred.await(answering) },
    )
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(stateOf(answerButton("Approve"))).toBe("off")
    expect(stateOf(answerButton("Deny"))).toBe("off")
    await user.click(screen.getByRole("button", { name: "Deny" }))
    expect(answered.map(({ approve }) => approve)).toEqual([true])
    await act(() => Effect.runPromise(Deferred.succeed(answering, "Runbooks stopped responding.")))
    expect(screen.getByTestId("block-approval-said").textContent).toBe(
      "Runbooks stopped responding.",
    )
    expect(stateOf(answerButton("Approve"))).toBe("on")
    act(() =>
      live.set({
        blocks: new Map([
          ["deploy", viewOf({ approval: "a-2", action: "SignOut" }, { class: "credential" })],
        ]),
      }),
    )
    expect(request()?.textContent).toContain("An AI agent asks to sign out of this login.")
    expect(screen.queryByText("Runbooks stopped responding.")).toBeNull()
  })

  it("answers once while Enter is held, though a refusal opens the request again", () => {
    const { answered } = page(viewOf(RUN), { answer: () => Effect.succeed("No.") })
    const approve = answerButton("Approve")
    act(() => approve.focus())
    holdEnter()
    expect(answered).toHaveLength(1)
    expect(stateOf(approve)).toBe("on")
    expect(document.activeElement).toBe(approve)
  })

  it("shows on a block folded once done, which nothing else answers it in", () => {
    page(viewOf(RUN, { status: { _tag: "Done", outcome: "success" } }), {
      block: placed("task", { autoCollapse: true }),
    })
    expect(screen.getByRole("button", { name: "Open" })).toBeDefined()
    expect(screen.queryByRole("button", seenAs("Run"))).toBeNull()
    expect(request()?.textContent).toContain("An AI agent asks to run this block.")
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
    const drawnIn = () =>
      Array.from(frame()?.querySelectorAll("[data-next-run]") ?? [], (drawn) =>
        request()?.contains(drawn) !== true ? "body" : "request",
      )

    it("draws the next run it asks to approve in the request, by Approve, in place of the body's, and the body's again once it goes", async () => {
      const user = userEvent.setup()
      const { answered, live } = page(viewOf({ ...RUN, nextRunVersion: ASKED }), {
        block: SCRIPTED,
        shown: nextRunAt(ASKED, "Ada"),
      })
      expect(drawnIn()).toEqual(["request"])
      expect(request()?.querySelector("section dl")?.textContent).toBe("NAMEAda")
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
      const approve = screen.getByRole("button", { name: "Approve" })
      expect(approve.getAttribute("aria-disabled")).toBe("true")
      expect(approve).toHaveProperty("disabled", false)
      const why = document.getElementById(approve.getAttribute("aria-describedby") ?? "")
      expect(why?.textContent).toContain("shows a different run than the one the agent asked about")
      expect(why?.getAttribute("role")).toBe("status")
      await user.click(approve)
      expect(answered).toEqual([])
      expect(drawnIn()).toEqual(["body"])
      await user.click(screen.getByRole("button", { name: "Deny" }))
      expect(answered).toEqual([{ block: "deploy", approval: "a-1", approve: false }])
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
      const chip = request()?.querySelector("section dd > [data-state]")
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
      const line = { stream: "stdout", text: "started", at: DateTime.makeUnsafe(0) }
      const log = { run: "run-1", offset: 0, total: 1, lines: [line] }
      const running = { status: { _tag: "Running" }, actions: ["cancel", "reset"], log }
      const stop = viewOf({ approval: "a-1", action: "cancel" }, running)
      for (const view of [viewOf(RUN), stop]) {
        page(view, { block: SCRIPTED, shown: nextRunAt(ASKED, "Ada") })
        expect(drawnIn()).toEqual(["body"])
        const approve = screen.getByRole("button", { name: "Approve" })
        expect(approve).toHaveProperty("disabled", false)
        expect([
          approve.getAttribute("aria-disabled"),
          approve.getAttribute("aria-describedby"),
        ]).toEqual([null, null])
        cleanup()
      }
    })
  })
})
