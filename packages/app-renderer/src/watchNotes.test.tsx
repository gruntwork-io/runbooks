import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { DocumentView, SessionSummary, SessionView } from "@runbooks/core/protocol"
import { FollowingContext } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { NOTHING_PRESSED } from "./pressed.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installDom } from "./testDom.ts"
import { makeNotKeptStore } from "./hidden.ts"

const uninstall = installDom()
afterAll(uninstall)
const { Runbook } = await import("./runbook.tsx")
const { UnsavedNote } = await import("./watchNotes.tsx")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")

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

const decodeHeld = Schema.decodeUnknownSync(SessionView.fields.reloadHeld)
const decodeUnwatched = Schema.decodeUnknownSync(SessionView.fields.unwatched)
const decodeNotSaved = Schema.decodeUnknownSync(SessionView.fields.notSaved)

const UNWATCHED =
  "Runbooks could not watch /work/demo/runbook.mdx, or the files it names, for changes (ENOSPC: System limit for number of file watchers reached), so saving them shows nothing here. Linux's limit on file watches was reached: raise fs.inotify.max_user_watches, then open the runbook again."

const NOT_SAVED =
  "This session is not being saved. The session store could not save a session event: database is locked."

const page = (
  shown: {
    readonly held?: unknown
    readonly unwatched?: unknown
    readonly notSaved?: unknown
    readonly ended?: string
    readonly deployHidden?: boolean
    readonly reloadsOnSave?: true
    readonly instructionMode?: boolean
    readonly trusted?: boolean
  } = {},
) => renderToStaticMarkup(following(storeOf(liveOf(shown))))

const storeOf = (live: Live) => {
  const store = makeLiveStore()
  store.set(live)
  return store
}

const liveOf = (shown: NonNullable<Parameters<typeof page>[0]>) => {
  const live: Live = {
    blocks: new Map(),
    ...(shown.reloadsOnSave === undefined ? {} : { reloadsOnSave: shown.reloadsOnSave }),
    ...(shown.instructionMode === undefined ? {} : { instructionMode: shown.instructionMode }),
    ...(shown.trusted === undefined
      ? {}
      : { trust: { trusted: shown.trusted, hash: document.hash } }),
    ...(shown.deployHidden === true ? { shown: new Map([[0, { index: 0, hidden: true }]]) } : {}),
    ...(shown.held === undefined ? {} : { reloadHeld: decodeHeld(shown.held) }),
    ...(shown.unwatched === undefined ? {} : { unwatched: decodeUnwatched(shown.unwatched) }),
    ...(shown.notSaved === undefined ? {} : { notSaved: decodeNotSaved(shown.notSaved) }),
    ...(shown.ended === undefined ? {} : { ended: shown.ended }),
  }
  return live
}

const following = (
  store: ReturnType<typeof makeLiveStore>,
  reloadRunbook: () => void = () => {},
) => {
  return (
    <FollowingContext
      value={{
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
        reloadRunbook,
        hide: () => Effect.void,
        notKept: makeNotKeptStore(),
        keepWidth: () => Effect.void,
        pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
        previewMarkdown: () =>
          Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
        lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
        suggest: () => Effect.succeed({ _tag: "NotOffered" }),
      }}
    >
      <Runbook session={session} document={document} />
    </FollowingContext>
  )
}

const noticeOf = (markup: string) => {
  const holder = globalThis.document.createElement("div")
  holder.innerHTML = markup
  const notice = holder.querySelector(".reload-held")
  return notice === null
    ? undefined
    : {
        name: notice.getAttribute("aria-label"),
        says: notice.querySelector("p")?.textContent,
        lists: Array.from(notice.querySelectorAll("li"), (item) => item.textContent),
        buttons: Array.from(notice.querySelectorAll("button"), (button) => button.textContent),
        after: notice.querySelector("button")?.previousElementSibling?.tagName,
      }
}

const configError = (file: string, line: number, message: string, suggestion?: string) => ({
  _tag: "ConfigError",
  code: "syntax",
  message,
  location: { file, span: { start: { line, column: 1 }, end: { line, column: 9 } } },
  ...(suggestion === undefined ? {} : { suggestion }),
})

describe("what the page says of the runbook on disk", () => {
  it("names the blocks a held reload waits for, each linked to its frame as a block's waits are", () => {
    const shown = page({ held: { _tag: "Running", blocks: ["deploy", "gone"] } })
    expect(shown).toContain('aria-label="This runbook changed on disk"')
    expect(shown).toContain(
      "<p>This runbook changed on disk. It reloads once these steps stop running:</p>",
    )
    expect(shown).toContain('<a href="#runbook-block-deploy" class="block-link">deploy</a>')
    expect(shown).toContain('<code class="block-link">gone</code>')
  })

  it("names a block the engine hides as its id, and links it once it shows", () => {
    const held = { _tag: "Running", blocks: ["deploy"] }
    expect(page({ held, deployHidden: true })).toContain('<code class="block-link">deploy</code>')
    expect(page({ held, deployHidden: false })).toContain(
      '<a href="#runbook-block-deploy" class="block-link">deploy</a>',
    )
  })

  it("says the saved runbook has errors, each with its file and line, as the window shows a block's", () => {
    const shown = page({
      held: {
        _tag: "Invalid",
        errors: [
          configError(RUNBOOK, 7, "Expected a closing tag for `<Run>`."),
          configError("/work/demo/scripts/setup.yml", 2, "The YAML does not parse."),
        ],
        warnings: [],
      },
    })
    expect(noticeOf(shown)?.says).toBe(
      "This runbook changed on disk, but the new version has errors. You're still seeing the earlier version. Fix these, then reload:",
    )
    expect(shown).toContain("<li>Line 7: Expected a closing tag for `&lt;Run&gt;`.</li>")
    expect(shown).toContain("<li>scripts/setup.yml, line 2: The YAML does not parse.</li>")
  })

  it("says the nearest name a saved runbook's error found", () => {
    const shown = page({
      held: {
        _tag: "Invalid",
        errors: [configError(RUNBOOK, 7, "This runbook uses <Rn>.", "<Run>")],
        warnings: [],
      },
    })
    expect(shown).toContain(
      "<li>Line 7: This runbook uses &lt;Rn&gt;. Did you mean &quot;&lt;Run&gt;&quot;?</li>",
    )
  })

  const invalid = (count: 1 | 2) => ({
    _tag: "Invalid",
    errors: [
      configError(RUNBOOK, 7, "First."),
      ...(count === 1 ? [] : [configError(RUNBOOK, 9, "Second.")]),
    ],
    warnings: [],
  })
  const unreadable = (message: string) => ({ _tag: "Unreadable", message })
  const running = (...blocks: ReadonlyArray<string>) => ({ _tag: "Running", blocks })
  const NOT_WATCHED = { message: UNWATCHED }
  const REST_NOT_WATCHED = {
    message:
      "Runbooks could not watch the files in /work/demo that no block names for changes (EACCES: permission denied, watch '/work/demo/locked'), so saving one shows nothing here. Saving the runbook reads them again.",
  }

  const CHANGED = "This runbook changed on disk"
  const NEW_VERSION = `${CHANGED}, but the new version has`
  const EARLIER = "You're still seeing the earlier version."
  const FIX_ONE = `${NEW_VERSION} an error. ${EARLIER} Fix this, then reload:`
  const FIX_ALL = `${NEW_VERSION} errors. ${EARLIER} Fix these, then reload:`
  const ONCE_ONE = `${NEW_VERSION} an error. ${EARLIER} It reloads once this is fixed:`
  const ONCE_ALL = `${NEW_VERSION} errors. ${EARLIER} It reloads once these are fixed:`
  const CANNOT_READ = `${CHANGED}, but it can't be read: There is no file at ${RUNBOOK}. ${EARLIER}`
  const DENIED = `${CHANGED}, but it can't be read: EACCES: permission denied. ${EARLIER}`

  const STATES: ReadonlyArray<
    readonly [string, Parameters<typeof liveOf>[0], string, ReadonlyArray<string>]
  > = [
    ["errors", { held: invalid(2) }, FIX_ALL, ["Reload"]],
    ["one error", { held: invalid(1) }, FIX_ONE, ["Reload"]],
    ["errors, with --watch", { held: invalid(2), reloadsOnSave: true }, ONCE_ALL, []],
    ["one error, with --watch", { held: invalid(1), reloadsOnSave: true }, ONCE_ONE, []],
    [
      "errors, with --watch that watches nothing",
      { held: invalid(2), reloadsOnSave: true, unwatched: NOT_WATCHED },
      FIX_ALL,
      ["Reload"],
    ],
    [
      "errors, with --watch that watches all but the rest of the folder",
      { held: invalid(2), reloadsOnSave: true, unwatched: REST_NOT_WATCHED },
      FIX_ALL,
      ["Reload"],
    ],
    [
      "unreadable, its message ending in a full stop",
      { held: unreadable(`There is no file at ${RUNBOOK}.`) },
      CANNOT_READ,
      ["Reload"],
    ],
    [
      "unreadable, its message without a full stop",
      { held: unreadable("EACCES: permission denied") },
      DENIED,
      ["Reload"],
    ],
    [
      "unreadable, with --watch",
      { held: unreadable("EACCES: permission denied"), reloadsOnSave: true },
      DENIED,
      [],
    ],
    [
      "unreadable, with --watch that watches nothing",
      {
        held: unreadable("EACCES: permission denied"),
        reloadsOnSave: true,
        unwatched: NOT_WATCHED,
      },
      DENIED,
      ["Reload"],
    ],
    [
      "one step running",
      { held: running("deploy") },
      `${CHANGED}. It reloads once this step stops running:`,
      [],
    ],
    [
      "steps running",
      { held: running("deploy", "gone") },
      `${CHANGED}. It reloads once these steps stop running:`,
      [],
    ],
    [
      "a step running, with --watch",
      { held: running("deploy"), reloadsOnSave: true },
      `${CHANGED}. It reloads once this step stops running:`,
      [],
    ],
  ]

  const WHERE: ReadonlyArray<readonly [string, Parameters<typeof liveOf>[0]]> = [
    ["trusted", { trusted: true }],
    ["before trust", { trusted: false }],
    ["in instruction mode", { instructionMode: true }],
  ]

  describe.each(WHERE)("%s", (_, where) => {
    it.each(STATES)("says of a held reload: %s", (_state, shown, says, buttons) => {
      const notice = noticeOf(page({ ...where, ...shown }))
      expect(notice?.name).toBe(CHANGED)
      expect(notice?.says).toBe(says)
      expect(notice?.buttons).toEqual([...buttons])
      expect(notice?.after).toBe(
        buttons.length === 0 ? undefined : notice?.lists.length === 0 ? "P" : "UL",
      )
    })
  })

  it("keeps the notice with the errors as they are now after a reload, until one works", async () => {
    let asked = 0
    const store = storeOf(liveOf({ held: invalid(2) }))
    render(following(store, () => (asked += 1)))
    const reload = () => screen.getByRole("button", { name: "Reload" })
    fireEvent.click(reload())
    expect(asked).toBe(1)
    expect(fireEvent.keyDown(window, { key: "Enter", repeat: true })).toBe(false)
    fireEvent.keyDown(window, { key: "Tab" })
    await act(async () => store.set(liveOf({ held: invalid(1) })))
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Line 7: First.",
    ])
    fireEvent.click(reload())
    expect(asked).toBe(2)
    fireEvent.keyDown(window, { key: "Tab" })
    await act(async () => store.set(liveOf({})))
    expect(screen.queryByRole("button", { name: "Reload" }) === null).toBe(true)
    cleanup()
  })

  it("says nothing of a reload once none is held", () => {
    expect(page()).not.toContain("changed on disk")
    expect(page()).not.toContain("reload-held")
  })

  it("says the session stopped watching, and what to do, beside a reload it holds back", () => {
    const shown = page({
      held: { _tag: "Running", blocks: ["deploy"] },
      unwatched: { message: UNWATCHED },
    })
    expect(shown).toContain(`<p class="unwatched">${UNWATCHED.replaceAll("'", "&#x27;")}</p>`)
    expect(shown).toContain('aria-label="This runbook changed on disk"')
    expect(page({ unwatched: { message: UNWATCHED } })).toContain('<p class="unwatched">')
  })

  it("says the session is not saved, and why, as a status a screen reader announces, until a save succeeds", () => {
    expect(page({ notSaved: { message: NOT_SAVED } })).toContain(
      `<p role="status" class="not-saved">${NOT_SAVED}</p>`,
    )
    expect(page()).not.toContain("not-saved")
  })

  const unencrypted = { message: "for agents", unencrypted: true }

  it("says in place of any other note about saving that progress isn't being saved, in a region with a heading, above the trust notice", () => {
    const shown = page({ notSaved: unencrypted, unwatched: { message: UNWATCHED } })
    expect(shown).not.toContain("not-saved")
    expect(shown).not.toContain("for agents")
    const labelled = /<section class="unsaved" aria-labelledby="([^"]+)">/.exec(shown)?.[1]
    expect(shown).toContain(`<h2 id="${labelled}">Your progress isn&#x27;t being saved</h2>`)
    expect(shown).toContain(
      "<p>Runbooks will forget what you do here when you close this runbook, switch sessions or quit. The session&#x27;s files are kept.</p>",
    )
    expect(shown.indexOf('class="unsaved"')).toBeLessThan(shown.indexOf('class="unwatched"'))
    expect(shown.indexOf('class="unsaved"')).toBeLessThan(shown.indexOf('class="runbook-body"'))
    const note = shown.slice(shown.indexOf('class="unsaved"'), shown.indexOf("</section>"))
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
    expect(page({ notSaved: unencrypted, ended: "Closed." })).not.toContain("unsaved")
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
      held: { _tag: "Running", blocks: ["deploy"] },
      unwatched: { message: UNWATCHED },
      notSaved: { message: NOT_SAVED },
    })
    const box = shown.indexOf('class="runbook-body"')
    for (const note of [
      'aria-label="This runbook changed on disk"',
      'class="unwatched"',
      'class="not-saved"',
    ]) {
      expect(shown.indexOf(note)).toBeGreaterThan(-1)
      expect(shown.indexOf(note)).toBeLessThan(box)
    }
  })

  it("says none once the window stopped following the session, when nothing reloads or saves", () => {
    const shown = page({
      held: { _tag: "Running", blocks: ["deploy"] },
      unwatched: { message: UNWATCHED },
      notSaved: { message: NOT_SAVED },
      ended:
        "This session is closed, so the window shows it as it was left. Open it again with Switch Session.",
    })
    expect(shown).not.toContain("reload-held")
    expect(shown).not.toContain("unwatched")
    expect(shown).not.toContain("not-saved")
  })
})
