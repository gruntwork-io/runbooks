import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionView } from "@runbooks/core/protocol"
import { type Following, FollowingContext } from "../following.ts"
import { type Live, makeLiveStore, type Opened } from "../live.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_NEXT_FILES } from "../nextFiles.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { NO_SESSION_FOLDER } from "../sessionFolder.ts"
import { makeSettingsStore } from "../settings.ts"
import { makeTrustingStore } from "../trust.ts"
import type { SessionRequests } from "./requests.ts"
import { installDom } from "../testDom.ts"
import { makeNotKeptStore } from "../hidden.ts"

const uninstall = installDom()
afterAll(uninstall)
const { OpenedNotice } = await import("./notices.tsx")
const { makeSessionRequests } = await import("./requests.ts")
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

const SESSION = "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70"

const noticeOf = async (live: Partial<Live> = {}) => {
  const store = makeLiveStore()
  store.set({ blocks: new Map(), ...live })
  const following: Following = {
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
  }
  const requests = makeSessionRequests()
  render(
    <FollowingContext value={following}>
      <OpenedNotice name="brave-badger" requests={requests} />
    </FollowingContext>,
  )
  return { store, requests }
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

describe("the notice of how the session opened", () => {
  const notice = () => screen.queryByRole("status")

  it("says the engine resumed a session, when it was last used and finished, and what it did not take back", async () => {
    const lastUsed = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
    await noticeOf({
      name: "brave-badger",
      opened: openedFrom({
        resumed: {
          lastUsed,
          problems: [
            { _tag: "RunbookChanged", blocks: ["greet", "deploy"] },
            { _tag: "OlderVersion", version: 1, blocks: ["greet"] },
            { _tag: "NewerVersion", version: 9, blocks: ["login"] },
            { _tag: "Unreadable", blocks: ["form", "login", "deploy"] },
            { _tag: "RunbookChanged", blocks: [] },
          ],
        },
        finished: { at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), block: "done" },
      }),
    })
    expect(screen.getByText("Resumed session brave-badger")).toBeDefined()
    expect(notice()?.textContent).toContain(
      "Last used 3 hours ago. Its blocks, files and environment are as you left them. You finished this runbook in it (2 hours ago), so opening the runbook again won't resume it.",
    )
    expect(
      Array.from(
        screen.getByRole("list", { name: "Not resumed" }).querySelectorAll("li"),
        (item) => item.textContent,
      ),
    ).toEqual([
      "The runbook changed since then, so the runs of greet and deploy were not kept.",
      "An older Runbooks saved the runs of greet, so they were not kept. Their values and sign-ins were.",
      "A newer Runbooks saved what login held, which this one can't read, so they start over.",
      "What form, login, and deploy held could not be decrypted, so they start over.",
      "The runbook changed since then.",
    ])
  })

  it("names the resumed session by its name now, and says nothing of a finish or problems it does not have", async () => {
    const { store } = await noticeOf({
      name: "brave-badger",
      opened: openedFrom({ resumed: { lastUsed: new Date().toISOString(), problems: [] } }),
    })
    expect(notice()?.textContent).not.toContain("You finished")
    expect(screen.queryByRole("list")).toBeNull()
    act(() => store.set({ ...store.get(), name: "prod-deploy" }))
    expect(screen.getByText("Resumed session prod-deploy")).toBeDefined()
    expect(notice()?.textContent).toContain("Last used just now.")
  })

  it("says the runbook opened in a new session in place of a finished one, naming both", async () => {
    await noticeOf({
      name: "calm-cedar",
      opened: openedFrom({
        previousFinished: {
          at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
          name: "brave-badger",
        },
      }),
    })
    expect(screen.getByText("New session calm-cedar")).toBeDefined()
    expect(notice()?.textContent).toContain(
      "You finished this runbook in session brave-badger (2 days ago), so it opened in a new one. The finished session is still saved.",
    )
  })

  it("says a resumed session was finished when it was saved so, with no run of it since", async () => {
    await noticeOf({
      name: "brave-badger",
      opened: openedFrom({
        resumed: {
          lastUsed: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
          problems: [],
          finishedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(),
        },
      }),
    })
    expect(notice()?.textContent).toContain(
      "You finished this runbook in it (4 days ago), so opening the runbook again won't resume it.",
    )
  })

  it("starts the runbook over from a resumed session's notice, and opens the Sessions dialog from a new one's", async () => {
    const user = userEvent.setup()
    const heard: string[] = []
    const listen = ({ requests }: { readonly requests: SessionRequests }) => {
      requests.onResetSession(() => heard.push("reset"))
      requests.onSwitchSession(() => heard.push("switch"))
    }
    listen(
      await noticeOf({
        name: "brave-badger",
        opened: openedFrom({ resumed: { lastUsed: new Date().toISOString(), problems: [] } }),
      }),
    )
    expect(screen.queryByRole("button", { name: "Switch session…" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Start new session" }))
    expect(heard).toEqual(["reset"])
    cleanup()
    listen(
      await noticeOf({
        name: "calm-cedar",
        opened: openedFrom({
          previousFinished: { at: new Date().toISOString(), name: "brave-badger" },
        }),
      }),
    )
    expect(screen.queryByRole("button", { name: "Start new session" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Switch session…" }))
    expect(heard).toEqual(["reset", "switch"])
  })

  const resumed = (fields: Record<string, unknown>) =>
    openedFrom({ resumed: { lastUsed: new Date().toISOString(), problems: [], ...fields } })

  it("says last time isn't shown where it couldn't be saved, in place of saying things are as they were left", async () => {
    await noticeOf({ name: "brave-badger", opened: resumed({ unsaved: true }) })
    expect(notice()?.textContent).toContain(
      "Last used just now. Runbooks couldn't save what you did last time, so it isn't shown. The session's files are still here.",
    )
    expect(notice()?.textContent).not.toContain("as you left")
  })

  it.each([
    [
      ["deploy"],
      "Runbooks can't read your saved progress for this step right now: deploy. It comes back once your progress can be saved again, unless you do the step again first.",
    ],
    [
      ["form", "deploy"],
      "Runbooks can't read your saved progress for these steps right now: form and deploy. It comes back once your progress can be saved again, except for steps you do again first.",
    ],
  ] as const)(
    "says %j comes back while the app can't encrypt, and that it starts over only while it can",
    async (blocks, locked) => {
      const { store } = await noticeOf({
        name: "brave-badger",
        opened: resumed({ problems: [{ _tag: "Unreadable", blocks }] }),
        notSaved: { message: "for agents", unencrypted: true },
      })
      const item = () => screen.getByRole("list", { name: "Not resumed" }).textContent
      expect(item()).toBe(locked)
      act(() => store.set({ ...store.get(), notSaved: { message: "the disk is full" } }))
      expect(item()).toContain("could not be decrypted, so they start over.")
    },
  )

  it("goes when dismissed, and is not there for a session that opened new, or before the window read it", async () => {
    const user = userEvent.setup()
    await noticeOf({
      opened: openedFrom({ resumed: { lastUsed: new Date().toISOString(), problems: [] } }),
    })
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(notice()).toBeNull()
    cleanup()
    await noticeOf({ name: "brave-badger", opened: {} })
    expect(notice()).toBeNull()
    cleanup()
    await noticeOf()
    expect(notice()).toBeNull()
  })
})
