import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { DocumentView, SessionSummary, SessionView } from "@runbooks/core/protocol"
import { FollowingContext } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { unstyled } from "./test-utils/parts.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { Runbook } = await import("./runbook.tsx")
const { UnsavedNote } = await import("./watchNotes.tsx")
const { act, cleanup, render, screen } = await import("@testing-library/react")

const RUNBOOK = "/work/demo/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 3, column: 20 } }

const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
  name: "demo",
  path: RUNBOOK,
  blocks: 1,
  openedBy: "person",
})

const document = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
  blocks: [
    {
      _tag: "Configured",
      index: 0,
      tag: "Example",
      block: "Example",
      class: "task",
      id: "deploy",
      span: SPAN,
      step: true,
      effects: [],
    },
  ],
  warnings: [],
})

const decodeUnwatched = Schema.decodeUnknownSync(SessionView.fields.unwatched)
const decodeNotSaved = Schema.decodeUnknownSync(SessionView.fields.notSaved)

const UNWATCHED =
  "Runbooks could not watch /work/demo/runbook.mdx, or the files it names, for changes (ENOSPC: System limit for number of file watchers reached), so saving them shows nothing here. Linux's limit on file watches was reached: raise fs.inotify.max_user_watches, then open the runbook again."

const UNWATCHED_MARKUP = UNWATCHED.replaceAll("'", "&#x27;")

const NOT_SAVED =
  "This session is not being saved. The session store could not save a session event: database is locked."

const page = (
  shown: {
    readonly unwatched?: unknown
    readonly notSaved?: unknown
    readonly ended?: string
  } = {},
) => unstyled(renderToStaticMarkup(following(storeOf(liveOf(shown)))))

const storeOf = (live: Live) => {
  const store = makeLiveStore()
  store.set(live)
  return store
}

const liveOf = (shown: NonNullable<Parameters<typeof page>[0]>) => {
  const live: Live = {
    blocks: new Map(),
    ...(shown.unwatched === undefined ? {} : { unwatched: decodeUnwatched(shown.unwatched) }),
    ...(shown.notSaved === undefined ? {} : { notSaved: decodeNotSaved(shown.notSaved) }),
    ...(shown.ended === undefined ? {} : { ended: shown.ended }),
  }
  return live
}

const following = (store: ReturnType<typeof makeLiveStore>) => {
  return (
    <FollowingContext value={fakeFollowing({ live: store })}>
      <Runbook session={session} document={document} />
    </FollowingContext>
  )
}

describe("what the page says of saving and watching", () => {
  it("says the session stopped watching, and what to do", () => {
    const said = `<p>${UNWATCHED_MARKUP}</p>`
    const shown = page({ unwatched: { message: UNWATCHED } })
    expect(shown).toContain(said)
    expect(page()).toBe(shown.replace(said, ""))
  })

  it("says the session is not saved, and why, as a status a screen reader announces, until a save succeeds", () => {
    const said = `<p role="status">${NOT_SAVED}</p>`
    const shown = page({ notSaved: { message: NOT_SAVED } })
    expect(shown).toContain(said)
    expect(page()).toBe(shown.replace(said, ""))
  })

  const unencrypted = { message: "for agents", unencrypted: true }

  it("says in place of any other note about saving that progress isn't being saved, in a region with a heading, above the trust notice", () => {
    const shown = page({ notSaved: unencrypted, unwatched: { message: UNWATCHED } })
    expect(shown).not.toContain('<p role="status">')
    expect(shown).not.toContain("for agents")
    const labelled = /<section aria-labelledby="([^"]+)">/.exec(shown)?.[1]
    expect(shown).toContain(`<h2 id="${labelled}">Your progress isn&#x27;t being saved</h2>`)
    expect(shown).toContain(
      "<p>Runbooks will forget what you do here when you close this runbook, switch sessions or quit. The session&#x27;s files are kept.</p>",
    )
    const from = shown.indexOf("<section aria-labelledby=")
    expect(from).toBeLessThan(shown.indexOf("Runbooks could not watch "))
    expect(from).toBeLessThan(shown.indexOf('data-testid="runbook-body"'))
    const note = shown.slice(from, shown.indexOf("</section>"))
    expect(note.match(/<(a|button|input)\b|tabindex/g)).toEqual(["<a"])
    expect(note).toContain(
      '<a href="https://runbooks.gruntwork.io/commands/sessions/#when-progress-isnt-saved">Why progress isn&#x27;t saved</a>',
    )
  })

  it.each([
    ["darwin", "allow it when macOS asks about your keychain"],
    ["linux", "set up or unlock a system keyring, such as GNOME Keyring or KWallet"],
    ["win32", undefined],
  ] as const)("says what to do about it on %s", (platform, remedy) => {
    const shown = renderToStaticMarkup(<UnsavedNote platform={platform} />)
    expect(shown.includes("To save your progress from the next start on")).toBe(
      remedy !== undefined,
    )
    if (remedy !== undefined) expect(shown).toContain(remedy)
    expect(shown).toContain("Why progress isn&#x27;t saved</a>")
  })

  it("says nothing of it once the window stopped following the session", () => {
    expect(page({ notSaved: unencrypted, ended: "Closed." })).toBe(page({ ended: "Closed." }))
  })

  it("tells a screen reader its title and what is lost, once", async () => {
    render(<UnsavedNote platform="linux" />)
    await act(() => Effect.runPromise(Effect.sleep("200 millis")))
    expect(screen.getAllByRole("status").map((status) => status.textContent)).toEqual([
      "Your progress isn't being saved. Runbooks will forget what you do here when you close this runbook, switch sessions or quit. The session's files are kept.",
    ])
    expect(globalThis.document.activeElement).toBe(globalThis.document.body)
    cleanup()
  })

  it("sits above the runbook's box, so nothing the author styles covers it", () => {
    const shown = page({
      unwatched: { message: UNWATCHED },
      notSaved: { message: NOT_SAVED },
    })
    const box = shown.indexOf('data-testid="runbook-body"')
    for (const note of [UNWATCHED_MARKUP, NOT_SAVED]) {
      expect(shown.indexOf(note)).toBeGreaterThan(-1)
      expect(shown.indexOf(note)).toBeLessThan(box)
    }
  })

  it("says none once the window stopped following the session, when nothing is watched or saved", () => {
    const ended =
      "This session is closed, so the window shows it as it was left. Open it again with Switch Session."
    const notes = { unwatched: { message: UNWATCHED }, notSaved: { message: NOT_SAVED } }
    expect(page({ ...notes, ended })).toBe(page({ ended }))
  })
})
