/**
 * The specs CI's Packaged E2E Tests runs (e2e/playwright.packaged.config.ts),
 * as Playwright lists them, and E2E Tests' share of them
 * (e2e/playwright.config.ts). A tag's typo, or a describe's tag dropped,
 * leaves every run green and the packaged one smaller.
 */
import { describe, expect, it } from "bun:test"
import path from "node:path"
import packaged from "./playwright.packaged.config.ts"
import base from "./playwright.config.ts"

const E2E = import.meta.dirname

interface Listed {
  readonly test: string
  readonly tags: ReadonlyArray<string>
}

/** Each test `config` selects, as "file: title" with its tags: `playwright test --list`. */
function listed(config: string): ReadonlyArray<Listed> {
  const run = Bun.spawnSync(
    [process.execPath, "x", "playwright", "test", "--config", config, "--list", "--reporter=json"],
    { cwd: path.dirname(E2E), stdout: "pipe", stderr: "pipe" },
  )
  expect({ code: run.exitCode, err: run.stderr.toString() }).toEqual({ code: 0, err: "" })
  const found: Array<Listed> = []
  const walk = (suite: unknown) => {
    if (typeof suite !== "object" || suite === null) return
    const { specs, suites } = suite as { readonly specs?: unknown; readonly suites?: unknown }
    for (const spec of Array.isArray(specs) ? specs : []) {
      const { file, title, tags } = spec as {
        readonly file: string
        readonly title: string
        readonly tags: ReadonlyArray<string>
      }
      found.push({ test: `${file}: ${title}`, tags })
    }
    for (const inner of Array.isArray(suites) ? suites : []) walk(inner)
  }
  walk(JSON.parse(run.stdout.toString()))
  return found
}

/** What only a packaged app does. */
const PACKAGED_ONLY = [
  "saved-sessions.spec.ts: removes the folder today's app keeps its sessions in, v0, when it starts packaged, and nothing beside it",
  "launch.spec.ts: hands a spec none of main's output once packaged, whose launch can't hear all of it: output() throws",
  "launch.spec.ts: hands a spec none of main's own writes once packaged, whose launch has no start gate to keep them: mainOutput() rejects",
  "window.spec.ts: loads its own page, never the dev server ELECTRON_RENDERER_URL names, once packaged",
]

/** The specs a packaged app runs as an unpackaged one does. */
const PACKAGED = [
  "launch.spec.ts: with no runbook, shows a welcome screen that says how to open one, with today's Open Runbook, Open from URL and Install buttons",
  "launch.spec.ts: with a runbook file's path, opens that runbook",
  "launch.spec.ts: with a relative path, opens the runbook in the folder it names from where it started",
  "launch.spec.ts: again with a runbook's path, from another folder, shows that runbook in the first window",
  "launch.spec.ts: again with the path of the runbook the window shows, keeps its session and opens no other",
  "launch.spec.ts: again with no runbook focuses the first window and opens nothing",
  "template-inline.spec.ts: renders each file once trusted, again as the form's values change, and writes one only on Generate",
  "template-inline.spec.ts: says a template that never ends took too long, and renders the file queued behind it",
  "template.spec.ts: shows the template's variables as its form, and renders them into the generated folder on Generate, not before",
  "window.spec.ts: shows the renderer's page",
  "window.spec.ts: has no require or process",
  "window.spec.ts: runs its renderer in the OS sandbox",
  "window.spec.ts: stays on its page, and opens an https link in the browser instead",
  "window.spec.ts: loads its page again when the page reloads itself",
  "window.spec.ts: opens a mailto link it follows in the mail app, and stays on its page",
  "window.spec.ts: denies the page every permission it asks for",
  "window.spec.ts: keeps nothing in localStorage across a restart",
  "window.spec.ts: keeps its user data in runbooks, today's app's folder, in the app data folder, when no folder is named",
  "window.spec.ts: keeps its user data in the folder --user-data-dir names",
  "window.spec.ts: refuses to run a string as code: eval, Function and an inline script, under the one policy main sends, which has no 'unsafe-eval'",
  "window.spec.ts: styles its page from its own stylesheet, and refuses an inline one",
  "window.spec.ts: refuses a script and a stylesheet from a file:// path",
  "window.spec.ts: opens no other window, and opens only an http, https or mailto URL outside the app",
]

describe("the packaged e2e run", () => {
  it("runs at least the 25 specs tagged @packaged and @packaged-only, each tagged so", () => {
    const run = listed("e2e/playwright.packaged.config.ts")
    const names = run.map(({ test }) => test)
    // The titles it doesn't run, by name, so a failure says which.
    expect([...PACKAGED, ...PACKAGED_ONLY].filter((test) => !names.includes(test))).toEqual([])
    expect(
      run.filter(({ tags }) => !tags.includes("packaged") && !tags.includes("packaged-only")),
    ).toEqual([])
  })

  it("leaves E2E Tests each @packaged spec but no @packaged-only one", () => {
    const run = listed("e2e/playwright.config.ts").map(({ test }) => test)
    expect(PACKAGED.filter((test) => !run.includes(test))).toEqual([])
    expect(run.filter((test) => PACKAGED_ONLY.includes(test))).toEqual([])
    expect(run.length).toBeGreaterThan(PACKAGED.length)
  })

  it("selects by the tags, whole: Playwright reads an @ word in a title as a tag too, but not one that only starts with one", () => {
    // What Playwright matches grep against: the title path, then the tags.
    const matches = (pattern: unknown, title: string) =>
      pattern instanceof RegExp && new RegExp(pattern.source, pattern.flags).test(title)
    const titles = {
      tagged: "window.spec.ts the window shows its page @packaged",
      only: "window.spec.ts the window loads its own page @packaged-only",
      both: "window.spec.ts the window loads its own page @packaged @packaged-only",
      longer: "window.spec.ts the window @packagedness of things",
      inWord: "window.spec.ts mails me@packaged.example",
      other: "window.spec.ts the window @packaged-later",
    }
    const selected = (pattern: unknown) =>
      Object.entries(titles)
        .filter(([, title]) => matches(pattern, title))
        .map(([name]) => name)
    expect(selected(packaged.grep)).toEqual(["tagged", "only", "both"])
    expect(selected(base.grepInvert)).toEqual(["only", "both"])
  })
})
