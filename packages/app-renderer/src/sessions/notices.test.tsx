import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  BlockView,
  DocumentView,
  INVISIBLE_CHARACTER,
  SessionId,
  SessionView,
  ShownView,
} from "@runbooks/core/protocol"
import { FollowingContext, OpeningContext } from "../following.ts"
import { type Live, makeLiveStore, type Opened } from "../live.ts"
import { type Opening, type OpeningState, SETTLED } from "../opening.ts"
import { makeStore } from "../store.ts"
import type { SessionRequests } from "./requests.ts"
import { fakeFollowing } from "../test-utils/fakeFollowing.ts"
import { partIn } from "../test-utils/parts.ts"
import { secondClickArrives } from "../test-utils/secondClick.ts"
import { installDom } from "../testDom.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
import { withCanRun } from "../test-utils/canRun.ts"

const uninstall = installDom()
afterAll(uninstall)
const { OpenedNotice } = await import("./notices.tsx")
const { makeSessionRequests } = await import("./requests.ts")
const { act, cleanup, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
quickTimers()
afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
})

const SESSION = "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70"
const OTHER = "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f71"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }

type Step = readonly [id: string, title?: string, kind?: "broken" | "nested"]

const PROBLEM = {
  _tag: "ConfigError",
  code: "badProp",
  message: "<Example> needs the `command` prop.",
  location: { file: "/work/deploy/runbook.mdx", span: SPAN },
}

const documentOf = (steps: ReadonlyArray<Step>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children: steps.map((_, index) => ({ type: "block", index })) },
    blocks: steps.map(([id, title, kind], index) => ({
      ...(kind !== "broken"
        ? { _tag: "Configured" }
        : { _tag: "Misconfigured", errors: [PROBLEM] }),
      index,
      tag: "Example",
      block: "Example",
      class: "task",
      id,
      ...(title === undefined ? {} : { title }),
      span: SPAN,
      step: kind !== "nested",
      effects: ["process"],
      ...(kind === "nested" ? { class: "form", nestedIn: index - 1, effects: [] } : {}),
    })),
    warnings: [],
  })

const STEPS: ReadonlyArray<Step> = [
  ["greet", "Say hello"],
  ["deploy", "Deploy it"],
  ["login", "Sign in"],
  ["form"],
]

const viewOf = (block: string, more: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block,
      tag: "Example",
      class: "task",
      status: { _tag: "Done", outcome: "success" },
      actions: [],
      outputs: {},
      ...more,
    }),
  )

const viewsOf = (...views: ReadonlyArray<BlockView>) =>
  new Map(views.map((view) => [view.block as string, view]))

const noticeOf = async (
  live: Partial<Live> = {},
  {
    steps = STEPS,
    session = SESSION,
    at = { _tag: "Stays" },
  }: { steps?: ReadonlyArray<Step>; session?: string; at?: Opening } = {},
) => {
  const opening = makeStore<OpeningState>({ at, known: true, late: false })
  const store = makeLiveStore()
  store.set({ blocks: new Map(), ...live })
  const following = fakeFollowing({ live: store })
  const requests = makeSessionRequests()
  render(
    <FollowingContext value={following}>
      <OpeningContext value={{ ...SETTLED, get: opening.get, subscribe: opening.subscribe }}>
        <OpenedNotice
          name="brave-badger"
          session={SessionId.make(session)}
          document={documentOf(steps)}
          requests={requests}
        >
          {(above, inPage) => (
            <div className="runbook-column">
              <div data-testid="above">{above}</div>
              <main className="app-main">
                {inPage}
                <div className="runbook-body">
                  {steps.map((_, index) => (
                    <div key={index} data-block-index={index}>{`step ${index}`}</div>
                  ))}
                </div>
              </main>
            </div>
          )}
        </OpenedNotice>
      </OpeningContext>
    </FollowingContext>,
  )
  const goes = (next: Opening) => act(() => opening.set({ ...opening.get(), at: next }))
  return { store, requests, goes }
}

const openedFrom = (fields: Record<string, unknown>): Opened => {
  const view = Schema.decodeUnknownSync(Schema.toCodecJson(SessionView))({
    session: SESSION,
    name: "brave-badger",
    path: "/work/deploy/runbook.mdx",
    trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
    blocks: [],
    shown: [],
    warnings: [],
    ...fields,
  })
  return {
    ...(view.resumed === undefined ? {} : { resumed: view.resumed }),
    ...(view.previousFinished === undefined ? {} : { previousFinished: view.previousFinished }),
    ...(view.finished === undefined ? {} : { finished: view.finished }),
  }
}

const HOUR = 60 * 60_000
const ago = (millis: number) => new Date(Date.now() - millis).toISOString()

const resumed = (fields: Record<string, unknown> = {}, lastUsed = ago(3 * HOUR)) =>
  openedFrom({ resumed: { lastUsed, problems: [], ...fields } })

const notice = () => document.querySelector("section[data-notice]")
const paragraph = () => partIn(notice(), "session-notice-title")?.nextElementSibling?.textContent
const items = () => Array.from(notice()?.querySelectorAll("li") ?? [], (item) => item.textContent)
const spoken = () => screen.getByRole("status").textContent

describe("the notice of how the session opened", () => {
  it("says when a resumed session was last used and how many steps are done, as the header counts them", async () => {
    const { store } = await noticeOf({
      name: "brave-badger",
      opened: resumed(),
      blocks: viewsOf(viewOf("greet")),
    })
    expect(screen.getByText("Resumed session brave-badger")).toBeDefined()
    expect(paragraph()).toBe("Last used 3 hours ago. 1 of 4 steps done.")
    expect(notice()?.querySelector("ul")).toBeNull()
    act(() =>
      store.set({
        ...store.get(),
        name: "prod-deploy",
        blocks: viewsOf(viewOf("greet"), viewOf("deploy")),
      }),
    )
    expect(screen.getByText("Resumed session prod-deploy")).toBeDefined()
    expect(paragraph()).toBe("Last used 3 hours ago. 2 of 4 steps done.")
  })

  it.each([
    [[["only"]], "Last used 3 hours ago. 0 of 1 step done."],
    [[["only"], ["it", "Never runs", "broken"]], "Last used 3 hours ago. 0 of 2 steps done."],
    [[], "Last used 3 hours ago."],
  ] as const)("counts the steps %j", async (steps, said) => {
    await noticeOf({ opened: resumed() }, { steps })
    expect(paragraph()).toBe(said)
  })

  it("counts a step marked as done in instruction mode", async () => {
    await noticeOf({
      opened: resumed(),
      instructionMode: true,
      blocks: viewsOf(viewOf("greet", { status: { _tag: "Idle" }, markedDone: true })),
    })
    expect(paragraph()).toBe("Last used 3 hours ago. 1 of 4 steps done.")
  })

  it.each([
    ["when it was saved", { finishedAt: ago(96 * HOUR) }, undefined],
    ["since", {}, ago(96 * HOUR)],
  ] as const)("says the runbook was finished %s", async (_, fields, at) => {
    await noticeOf({
      opened: {
        ...resumed(fields),
        ...openedFrom(at === undefined ? {} : { finished: { at, block: "greet" } }),
      },
    })
    expect(paragraph()).toBe(
      "Last used 3 hours ago. 0 of 4 steps done. You finished this runbook 4 days ago. Next time you open the runbook, it won't come back to this session.",
    )
  })

  it("says last time didn't come back where it couldn't be saved, after the count", async () => {
    await noticeOf({ opened: resumed({ unsaved: true }) })
    expect(paragraph()).toBe(
      "Last used 3 hours ago. 0 of 4 steps done. Runbooks couldn't save what you did last time, so it didn't come back. The session's files are still here.",
    )
  })

  it.each([
    [
      "RunbookChanged",
      "The runbook changed, so this step starts over: Say hello.",
      "The runbook changed, so these steps start over: Say hello and Deploy it.",
    ],
    [
      "OlderVersion",
      "This step needs running again after the update: Say hello. Its values and sign-in were kept.",
      "These steps need running again after the update: Say hello and Deploy it. Their values and sign-ins were kept.",
    ],
    [
      "NewerVersion",
      "A newer version of Runbooks saved this step, and this one can't read it, so it starts over: Say hello.",
      "A newer version of Runbooks saved these steps, and this one can't read them, so they start over: Say hello and Deploy it.",
    ],
    [
      "Unreadable",
      "This step couldn't be decrypted, so it starts over: Say hello.",
      "These steps couldn't be decrypted, so they start over: Say hello and Deploy it.",
    ],
  ])("names by title what starts over for %s, one or several", async (tag, one, several) => {
    const version = tag === "OlderVersion" || tag === "NewerVersion" ? { version: 1 } : {}
    await noticeOf({
      opened: resumed({ problems: [{ _tag: tag, ...version, blocks: ["greet"] }] }),
    })
    expect(items()).toEqual([one])
    cleanup()
    window.sessionStorage.clear()
    await noticeOf({
      opened: resumed({ problems: [{ _tag: tag, ...version, blocks: ["greet", "deploy"] }] }),
    })
    expect(items()).toEqual([several])
  })

  it("gives each reason one line, and names a step with no title or gone from the runbook by its id", async () => {
    await noticeOf({
      opened: resumed({
        problems: [
          { _tag: "OlderVersion", version: 1, blocks: ["greet"] },
          { _tag: "OlderVersion", version: 2, blocks: ["form"] },
          { _tag: "Unreadable", blocks: ["removed"] },
        ],
      }),
    })
    expect(screen.getByRole("list", { name: "Not resumed" })).toBeDefined()
    expect(items()).toEqual([
      "These steps need running again after the update: Say hello and form. Their values and sign-ins were kept.",
      "This step couldn't be decrypted, so it starts over: removed.",
    ])
  })

  it.each([
    [
      "NewerVersion",
      "A newer version of Runbooks saved this step, and this one can't read it, so it starts over: Print Greeting.",
      "A newer version of Runbooks saved these steps, and this one can't read them, so they start over: Print Greeting and Print Greeting.",
    ],
    [
      "Unreadable",
      "This step couldn't be decrypted, so it starts over: Print Greeting.",
      "These steps couldn't be decrypted, so they start over: Print Greeting and Print Greeting.",
    ],
  ])("names each step once for %s, and two steps of one title as two", async (tag, one, two) => {
    const version = tag === "NewerVersion" ? { version: 1 } : {}
    const steps: ReadonlyArray<Step> = [
      ["greet", "Print Greeting"],
      ["names", "Names", "nested"],
      ["again", "Print Greeting"],
    ]
    const lost = (...blocks: ReadonlyArray<string>) =>
      resumed({ problems: [{ _tag: tag, ...version, blocks }] })
    await noticeOf({ opened: lost("greet", "names") }, { steps })
    expect(items()).toEqual([one])
    cleanup()
    window.sessionStorage.clear()
    await noticeOf({ opened: lost("greet", "names", "again") }, { steps })
    expect(items()).toEqual([two])
  })

  it("says only that the runbook changed where nothing was lost", async () => {
    await noticeOf({ opened: resumed({ problems: [{ _tag: "RunbookChanged", blocks: [] }] }) })
    expect(items()).toEqual(["The runbook changed since then."])
  })

  it("names a step by the title drawn for it now, with its hidden characters shown", async () => {
    await noticeOf(
      {
        opened: resumed({ problems: [{ _tag: "Unreadable", blocks: ["greet", "deploy"] }] }),
        shown: new Map([
          [0, Schema.decodeUnknownSync(ShownView)({ index: 0, title: "Greet\u202Eprod" })],
        ]),
      },
      {
        steps: [
          ["greet", "{{ .inputs.name }}"],
          ["deploy", "Deploy\u200Bit"],
        ],
      },
    )
    expect(items()).toEqual([
      "These steps couldn't be decrypted, so they start over: Greet[U+202E]prod and Deploy[U+200B]it.",
    ])
  })

  it.each([
    [
      ["deploy"],
      "Runbooks can't read your saved progress for this step right now: Deploy it. It comes back once your progress can be saved again, unless you do the step again first.",
    ],
    [
      ["form", "deploy"],
      "Runbooks can't read your saved progress for these steps right now: form and Deploy it. It comes back once your progress can be saved again, except for steps you do again first.",
    ],
  ] as const)(
    "says %j comes back while the app can't encrypt, and that it starts over only while it can",
    async (blocks, locked) => {
      const { store } = await noticeOf({
        opened: resumed({ problems: [{ _tag: "Unreadable", blocks }] }),
        notSaved: { message: "for agents", unencrypted: true },
      })
      expect(items()).toEqual([locked])
      act(() => store.set({ ...store.get(), notSaved: { message: "the disk is full" } }))
      expect(items()[0]).toContain("couldn't be decrypted, so")
    },
  )

  const newSession = () =>
    openedFrom({ previousFinished: { at: ago(48 * HOUR), name: "brave-badger" } })

  it("says the runbook opened in a new session in place of a finished one, naming both", async () => {
    await noticeOf({ name: "calm-cedar", opened: newSession() })
    expect(screen.getByText("New session calm-cedar")).toBeDefined()
    expect(paragraph()).toBe(
      "You finished this runbook in session brave-badger (2 days ago), so it opened in a new one. The finished session is still saved.",
    )
  })

  it("starts the runbook over from a resumed session's notice, and opens the Sessions dialog from a new one's", async () => {
    const user = userEvent.setup()
    const heard: string[] = []
    const listen = ({ requests }: { readonly requests: SessionRequests }) => {
      requests.onResetSession(() => heard.push("reset"))
      requests.onSwitchSession(() => heard.push("switch"))
    }
    listen(await noticeOf({ opened: resumed() }))
    expect(screen.queryByRole("button", { name: "Switch session…" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Start new session" }))
    expect(heard).toEqual(["reset"])
    cleanup()
    listen(await noticeOf({ opened: newSession() }))
    expect(screen.queryByRole("button", { name: "Start new session" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Switch session…" }))
    expect(heard).toEqual(["reset", "switch"])
  })

  it.each([
    [
      "a resumed session",
      () => resumed(),
      "Resumed session brave-badger. Last used 3 hours ago. 0 of 4 steps done.",
    ],
    [
      "a new session",
      newSession,
      "New session brave-badger. You finished this runbook in session brave-badger (2 days ago), so it opened in a new one. The finished session is still saved.",
    ],
  ])("has a screen reader hear the title and first paragraph of %s once", async (_, of, said) => {
    const opened = of()
    const { store } = await noticeOf()
    expect(notice()).toBeNull()
    expect(spoken()).toBe("")
    act(() => store.set({ ...store.get(), opened }))
    expect(notice()?.getAttribute("role")).toBeNull()
    await waitFor(() => expect(spoken()).toBe(said))
    act(() => store.set({ ...store.get(), name: "prod-deploy", blocks: viewsOf(viewOf("greet")) }))
    await Bun.sleep(150)
    expect(spoken()).toBe(said)
    expect(screen.getByRole("status").closest("[data-find-ignore]")).not.toBeNull()
  })

  it.each([
    ["a resumed session", (at: string) => openedFrom({ resumed: { lastUsed: at, problems: [] } })],
    [
      "a new session",
      (at: string) => openedFrom({ previousFinished: { at, name: "brave-badger" } }),
    ],
  ])("shows once each time you come back to %s", async (_, of) => {
    const first = of(ago(3 * HOUR))
    await noticeOf({ opened: first })
    expect(notice()).not.toBeNull()
    cleanup()
    await noticeOf({ opened: first }, { session: OTHER })
    expect(notice()).not.toBeNull()
    cleanup()
    await noticeOf({ opened: first })
    expect(notice()).toBeNull()
    await Bun.sleep(150)
    expect(spoken()).toBe("")
    cleanup()
    await noticeOf({ opened: of(ago(HOUR)) })
    expect(notice()).not.toBeNull()
  })

  it("shows again where the page's storage fails", async () => {
    const own = Object.getOwnPropertyDescriptor(window, "sessionStorage")
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get: () => {
        throw new Error("The page may not use storage.")
      },
    })
    try {
      const opened = resumed()
      await noticeOf({ opened })
      expect(notice()).not.toBeNull()
      cleanup()
      await noticeOf({ opened })
      expect(notice()).not.toBeNull()
    } finally {
      if (own === undefined) Reflect.deleteProperty(window, "sessionStorage")
      else Object.defineProperty(window, "sessionStorage", own)
    }
  })

  it("goes when dismissed, by a × that says so in its tooltip", async () => {
    const user = userEvent.setup()
    await noticeOf({ opened: resumed() })
    const dismiss = screen.getByRole("button", { name: "Dismiss" })
    expect(dismiss.getAttribute("title")).toBe("Dismiss")
    await user.click(dismiss)
    expect(secondClickArrives()).toBe(false)
    expect(notice()).toBeNull()
    expect(spoken()).toBe("")
  })

  it("is not there for a session that opened new, or before the window read it", async () => {
    await noticeOf({ opened: {} })
    expect(notice()).toBeNull()
    cleanup()
    await noticeOf()
    expect(notice()).toBeNull()
  })

  const NEXT: Opening = { _tag: "Next", step: 1, trusted: false }
  const title = () => partIn(notice(), "session-notice-title")?.textContent
  const above = () => screen.getByTestId("above").querySelector("section[data-notice]")
  const running = (block: string) => viewOf(block, { status: { _tag: "Running" } })

  it("says above the page where it resumed, naming the step, and has a screen reader hear both", async () => {
    await noticeOf({ opened: resumed(), blocks: viewsOf(viewOf("greet")) }, { at: NEXT })
    expect(title()).toBe("Resumed at your next step")
    expect(paragraph()).toBe("Last used 3 hours ago. 1 of 4 steps done. Next: Deploy it.")
    expect(above()).not.toBeNull()
    await waitFor(() =>
      expect(spoken()).toBe(
        "Resumed at your next step. Last used 3 hours ago. 1 of 4 steps done. Next: Deploy it.",
      ),
    )
  })

  it("names the next step with its hidden characters shown, to a screen reader too", async () => {
    await noticeOf(
      { opened: resumed(), blocks: viewsOf(viewOf("greet")) },
      { at: NEXT, steps: [["greet"], ["deploy", "Deploy\u200Bit"]] },
    )
    const said = "Last used 3 hours ago. 1 of 2 steps done. Next: Deploy[U+200B]it."
    expect(paragraph()).toBe(said)
    await waitFor(() => expect(spoken()).toBe(`Resumed at your next step. ${said}`))
    expect(document.body.innerHTML).not.toMatch(INVISIBLE_CHARACTER)
  })

  it("says the work that couldn't be saved before the next step", async () => {
    await noticeOf({ opened: resumed({ unsaved: true }) }, { at: NEXT })
    expect(paragraph()).toEndWith("The session's files are still here. Next: Say hello.")
  })

  it("moves above the page when trusting sends it to the next step, keeping what it said and heard", async () => {
    const { goes } = await noticeOf(
      { opened: resumed(), blocks: viewsOf(viewOf("greet")) },
      { at: { _tag: "Waits" } },
    )
    expect(title()).toBe("Resumed session brave-badger")
    expect(above()).toBeNull()
    await waitFor(() => expect(spoken()).toStartWith("Resumed session"))
    goes(NEXT)
    expect(title()).toBe("Resumed at your next step")
    expect(above()).not.toBeNull()
    await Bun.sleep(150)
    expect(spoken()).toStartWith("Resumed session")
  })

  it("stays dismissed when trusting comes after the ×", async () => {
    const user = userEvent.setup()
    const { goes } = await noticeOf({ opened: resumed() }, { at: { _tag: "Waits" } })
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    goes(NEXT)
    expect(notice()).toBeNull()
  })

  it("isn't drawn before the app knows where the runbook opens", async () => {
    await noticeOf({ opened: resumed() }, { at: { _tag: "Unknown" } })
    expect(notice()).toBeNull()
  })

  it.each([
    ["a step starts", viewsOf(viewOf("greet"), running("deploy"))],
    ["a step is done", viewsOf(viewOf("greet"), viewOf("deploy"))],
    ["a step is done no longer", viewsOf()],
    [
      "a step has failed",
      viewsOf(
        viewOf("greet"),
        viewOf("deploy", {
          status: { _tag: "Failed", error: { _tag: "TaskFailed", message: "no" } },
        }),
      ),
    ],
  ])("goes by itself above the page once %s", async (_, blocks) => {
    const opened = resumed()
    const { store } = await noticeOf({ opened, blocks: viewsOf(viewOf("greet")) }, { at: NEXT })
    act(() => store.set({ ...store.get(), name: "prod-deploy" }))
    expect(notice()).not.toBeNull()
    act(() => store.set({ ...store.get(), blocks }))
    expect(notice()).toBeNull()
    cleanup()
    await noticeOf({ opened, blocks }, { at: NEXT })
    expect(notice()).toBeNull()
  })

  it("stays while a step that ran when it came still runs", async () => {
    const { store } = await noticeOf(
      { opened: resumed(), blocks: viewsOf(running("deploy")) },
      { at: NEXT },
    )
    act(() => store.set({ ...store.get(), blocks: viewsOf(running("deploy")) }))
    expect(notice()).not.toBeNull()
  })

  it("stays through a run where it lists steps that start over, naming the next step still", async () => {
    const problems = [{ _tag: "RunbookChanged", blocks: ["greet"] }]
    const { store } = await noticeOf({ opened: resumed({ problems }) }, { at: NEXT })
    act(() => store.set({ ...store.get(), blocks: viewsOf(viewOf("greet")) }))
    expect(paragraph()).toBe("Last used 3 hours ago. 1 of 4 steps done. Next: Deploy it.")
    expect(items()).toHaveLength(1)

    act(() => store.set({ ...store.get(), blocks: viewsOf(...STEPS.map(([id]) => viewOf(id))) }))
    expect(title()).toBe("Resumed at your next step")
    expect(paragraph()).toBe("Last used 3 hours ago. 4 of 4 steps done.")
  })

  describe("while saved logins are checked again", () => {
    const signIn = (block: string, more: Record<string, unknown> = {}) =>
      viewOf(block, { class: "credential", ...more })
    const checking = (block: string) =>
      signIn(block, { status: { _tag: "Running" }, checkingSavedLogin: true })
    const looking = (block: string) => signIn(block, { status: { _tag: "Running" } })
    const EXPIRED = { _tag: "CredentialError", kind: "expired", message: "no" }
    const failed = (block: string) => signIn(block, { status: { _tag: "Failed", error: EXPIRED } })
    const returned = async (...views: ReadonlyArray<BlockView>) => {
      const { store } = await noticeOf(
        { opened: resumed(), blocks: viewsOf(...views) },
        { at: NEXT },
      )
      return (...now: ReadonlyArray<BlockView>) =>
        act(() => store.set({ ...store.get(), blocks: viewsOf(...now) }))
    }
    const LOST = "Last used 3 hours ago. 1 of 4 steps done. Next: Sign in."

    it("changes nothing when the check passes", async () => {
      const shows = await returned(viewOf("greet"), checking("login"))
      const before = above()?.innerHTML
      expect(paragraph()).toBe("Last used 3 hours ago. 2 of 4 steps done. Next: Deploy it.")
      shows(viewOf("greet"), signIn("login"))
      expect(above()?.innerHTML).toBe(before!)
    })

    it("stays when the check fails, naming the sign-in, heard once more, and goes as before then", async () => {
      const shows = await returned(viewOf("greet"), checking("login"))
      const dismiss = screen.getByRole("button", { name: "Dismiss" })
      act(() => dismiss.focus())
      for (const now of [looking, failed]) {
        shows(viewOf("greet"), now("login"))
        expect(title()).toBe("Resumed session brave-badger")
        expect(paragraph()).toBe(LOST)
        expect(above()).not.toBeNull()
        expect(document.activeElement).toBe(dismiss)
      }
      await waitFor(() => expect(spoken()).toBe(`Resumed session brave-badger. ${LOST}`))
      shows(viewOf("greet"), looking("login"))
      expect(notice()).toBeNull()
    })

    it("names the first of several that fail, and is heard for the first only", async () => {
      const shows = await returned(checking("deploy"), checking("login"))
      shows(checking("deploy"), looking("login"))
      const first = "Last used 3 hours ago. 1 of 4 steps done. Next: Sign in."
      await waitFor(() => expect(spoken()).toContain(first))
      shows(looking("deploy"), looking("login"))
      expect(paragraph()).toBe("Last used 3 hours ago. 0 of 4 steps done. Next: Deploy it.")
      await Bun.sleep(150)
      expect(spoken()).toContain(first)
    })

    it("doesn't come back once it was closed or has gone", async () => {
      const shows = await returned(viewOf("greet"), checking("login"))
      shows(viewOf("greet"), running("deploy"), checking("login"))
      expect(notice()).toBeNull()
      shows(viewOf("greet"), looking("login"))
      expect(notice()).toBeNull()
      cleanup()
      window.sessionStorage.clear()
      const again = await returned(viewOf("greet"), checking("login"))
      act(() => screen.getByRole("button", { name: "Dismiss" }).click())
      again(viewOf("greet"), looking("login"))
      expect(notice()).toBeNull()
      expect(spoken()).toBe("")
    })

    it("calls no login lost when instruction mode comes on during the check", async () => {
      const views = viewsOf(viewOf("greet"), checking("login"))
      const { store } = await noticeOf({ opened: resumed(), blocks: views })
      const before = "Last used 3 hours ago. 2 of 4 steps done."
      await waitFor(() => expect(spoken()).toBe(`Resumed session brave-badger. ${before}`))
      act(() => store.set({ ...store.get(), instructionMode: true }))
      expect(paragraph()).toBe("Last used 3 hours ago. 0 of 4 steps done.")
      expect(spoken()).toBe(`Resumed session brave-badger. ${before}`)
    })

    it("names the step Next step goes to once instruction mode is on, not a lost sign-in", async () => {
      const { store } = await noticeOf(
        { opened: resumed(), blocks: viewsOf(checking("login")) },
        { at: NEXT },
      )
      act(() => store.set({ ...store.get(), blocks: viewsOf(looking("login")) }))
      expect(paragraph()).toBe("Last used 3 hours ago. 0 of 4 steps done. Next: Sign in.")
      act(() => store.set({ ...store.get(), instructionMode: true }))
      expect(paragraph()).toBe("Last used 3 hours ago. 0 of 4 steps done. Next: Say hello.")
    })

    it("names the sign-in at the top of the page too", async () => {
      const { store } = await noticeOf({
        opened: resumed(),
        blocks: viewsOf(viewOf("greet"), viewOf("deploy"), checking("login"), viewOf("form")),
      })
      act(() =>
        store.set({
          ...store.get(),
          blocks: viewsOf(viewOf("greet"), viewOf("deploy"), looking("login"), viewOf("form")),
        }),
      )
      expect(paragraph()).toBe("Last used 3 hours ago. 3 of 4 steps done. Next: Sign in.")
    })
  })

  it("stays through a run at the top of the page", async () => {
    const { store } = await noticeOf({ opened: resumed() })
    act(() => store.set({ ...store.get(), blocks: viewsOf(viewOf("greet")) }))
    expect(notice()).not.toBeNull()
  })

  it("leaves the notice of a new session in the page", async () => {
    await noticeOf({ opened: newSession() }, { at: NEXT })
    expect(above()).toBeNull()
    expect(title()).toBe("New session brave-badger")
  })

  const rects = () => {
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.matches("main")) return DOMRect.fromRect({ y: 0, height: 500 })
      const index = Number(this.getAttribute("data-block-index") ?? 0)
      return DOMRect.fromRect({ y: index * 100 - 150, height: 90 })
    }
  }
  const owned = Element.prototype.getBoundingClientRect
  afterEach(() => {
    Element.prototype.getBoundingClientRect = owned
  })

  it("gives the focus to the first step in view when the × takes it, and holds back the key's repeats", async () => {
    const user = userEvent.setup()
    await noticeOf({ opened: resumed() }, { at: NEXT })
    rects()
    screen.getByRole("button", { name: "Dismiss" }).focus()
    await user.keyboard("{Enter}")
    await waitFor(() => expect(document.activeElement?.textContent).toBe("step 2"))
    const repeat = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    })
    window.dispatchEvent(repeat)
    expect(repeat.defaultPrevented).toBe(true)
  })

  it("gives the focus to a step when it goes by itself with the focus inside", async () => {
    const { store } = await noticeOf({ opened: resumed() }, { at: NEXT })
    rects()
    screen.getByRole("button", { name: "Start new session" }).focus()
    act(() => store.set({ ...store.get(), blocks: viewsOf(viewOf("greet")) }))
    await waitFor(() => expect(document.activeElement?.textContent).toBe("step 2"))
  })
})
