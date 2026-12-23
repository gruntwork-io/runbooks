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
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installDom } from "./testDom.ts"
import { makeNotKeptStore } from "./hidden.ts"

const uninstall = installDom()
afterAll(uninstall)
const { Runbook } = await import("./runbook.tsx")
const { UnsavedNote } = await import("./watchNotes.tsx")
const { act, cleanup, render, screen } = await import("@testing-library/react")

const RUNBOOK = "/work/demo/runbook.mdx"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 3, column: 20 } }

const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "s-1",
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
  } = {},
) => {
  const live: Live = {
    blocks: new Map(),
    ...(shown.deployHidden === true ? { shown: new Map([[0, { index: 0, hidden: true }]]) } : {}),
    ...(shown.held === undefined ? {} : { reloadHeld: decodeHeld(shown.held) }),
    ...(shown.unwatched === undefined ? {} : { unwatched: decodeUnwatched(shown.unwatched) }),
    ...(shown.notSaved === undefined ? {} : { notSaved: decodeNotSaved(shown.notSaved) }),
    ...(shown.ended === undefined ? {} : { ended: shown.ended }),
  }
  const store = makeLiveStore()
  store.set(live)
  return renderToStaticMarkup(
    <FollowingContext
      value={{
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
        hide: () => Effect.void,
        notKept: makeNotKeptStore(),
        keepWidth: () => Effect.void,
        pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
        previewMarkdown: () =>
          Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
        lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
      }}
    >
      <Runbook session={session} document={document} />
    </FollowingContext>,
  )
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
    expect(shown).toContain('aria-label="Reload held back"')
    expect(shown).toContain(
      "<p>This runbook changed on disk. It reloads once these blocks stop running:</p>",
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
    expect(shown).toContain(
      "This runbook changed on disk, but the saved runbook has errors, so this is still the runbook as it was. It reloads once they are fixed:",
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

  it("says why the saved runbook could not be read", () => {
    expect(
      page({
        held: { _tag: "Unreadable", message: "There is no file at /work/demo/runbook.mdx." },
      }),
    ).toContain(
      "This runbook changed on disk, but the saved runbook could not be read, so this is still the runbook as it was: There is no file at /work/demo/runbook.mdx.",
    )
  })

  it("says nothing of a reload once none is held", () => {
    expect(page()).not.toContain("changed on disk")
    expect(page()).not.toContain("Reload held back")
  })

  it("says the session stopped watching, and what to do, beside a reload it holds back", () => {
    const shown = page({
      held: { _tag: "Running", blocks: ["deploy"] },
      unwatched: { message: UNWATCHED },
    })
    expect(shown).toContain(`<p class="unwatched">${UNWATCHED.replaceAll("'", "&#x27;")}</p>`)
    expect(shown).toContain('aria-label="Reload held back"')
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
      'aria-label="Reload held back"',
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
      ended: "This runbook's session closed, so the window shows it as it was left.",
    })
    expect(shown).not.toContain("Reload held back")
    expect(shown).not.toContain("unwatched")
    expect(shown).not.toContain("not-saved")
  })
})
