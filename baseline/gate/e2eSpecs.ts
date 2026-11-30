/**
 * The baseline gate's e2e specs: for each of the old app's specs the
 * baseline names (`E2E_SPECS`, and step 0's two), the specs in e2e/ that
 * test what it tests, and each thing it tests that none of them does:
 *
 *   just gate-e2e-specs   (bun baseline/gate/e2eSpecs.ts)
 *
 * Each such thing is one of three (`Uncovered`): a behaviour the rebuild
 * changes on purpose, which CHANGES names; work an open row of the index's
 * Follow-ups owed holds; or left, which nothing covers and no row holds.
 * The gate exits 1, naming each, while a spec has no counterpart in e2e/ or
 * anything is left. e2eSpecs.test.ts checks, with the unit tests, that the
 * map names every spec of the baseline's and only those, that each spec in
 * e2e/ it names is one `just app-test-e2e` runs, and that each row it cites
 * is in the index.
 */
import { E2E_SPECS, STEP_0_E2E_SPECS } from "../baseline.ts"
import type { BehaviourChange } from "../behaviour-changes.ts"

/** One of the old app's specs the baseline names. */
export type OldSpec = (typeof E2E_SPECS)[number] | (typeof STEP_0_E2E_SPECS)[number]

/** What an old spec tests that no spec in e2e/ does as it did. */
export type Uncovered =
  /** A behaviour the rebuild changes on purpose, as CHANGES names it. */
  | { readonly what: string; readonly change: BehaviourChange }
  /** Work an open row of the index's Follow-ups owed holds, by words only that row has. */
  | { readonly what: string; readonly row: string }
  /** Nothing in e2e/ covers it, and no row holds it. */
  | { readonly left: string }

/** What in e2e/ covers one of the old specs. */
export interface Counterpart {
  /** The specs in e2e/, by file name, that test what it tests. Empty: none does. */
  readonly specs: ReadonlyArray<string>
  readonly uncovered?: ReadonlyArray<Uncovered>
}

/** The index of the rebuild, whose Follow-ups owed holds the rows the map cites. */
export const INDEX = ".more9s/rebuild.md"

/** The rows of the index's Follow-ups owed the map cites, each by words only it has. */
export const ROWS = {
  loginShell: "The login shell's environment (the old app's `populateShellEnv`) isn't read",
  resolvedValues: "The window draws no `resolvedValue`, `unresolved`, `validations` or `reviewed`",
  checkAgain: "While a credential block waits at a source, the window offers no Check again",
  resumed: "The window shows neither `SessionView.resumed` nor its problems",
  finishedNotice: "The next open after a finished session shows no notice",
  palette: "Today's docs promise the command palette's",
  commandScript:
    "Command draws no command, script metadata or environment variables with their chips",
  authHelp: "The auth blocks' placeholders and help text need a protocol addition",
  finishButton: "Finished, Finish's button stays enabled beside Reset",
} as const

const NO_CONSOLE_CHECK = "no console errors: no spec in e2e/ reads the console"

export const E2E_COUNTERPARTS: { readonly [Spec in OldSpec]: Counterpart } = {
  "electron/e2e/agent-access.spec.ts": {
    specs: ["agent-access.spec.ts"],
    uncovered: [
      {
        left: 'access is off by default and turned on from the header menu\'s "AI Agent Access..." (:82-90): each test launches with the setting (agent-access.spec.ts:6-8)',
      },
      {
        what: "get_session's open session with its block ids, and the trust banner read as a block (:129-137), now the engine's session view (agent-access.spec.ts:181-186)",
        change: "agentTools",
      },
      {
        what: "an early run answering needsReview (:141-144), now refused naming the form (agent-access.spec.ts:196-203)",
        change: "unsubmittedReader",
      },
    ],
  },
  "electron/e2e/command-palette.spec.ts": {
    specs: [],
    uncovered: [
      { what: "Jump to section, scoped to the chapter on screen (:125, :140)", row: ROWS.palette },
      {
        left: "the palette opening and closing, from the header menu too; its last row finding in page, find in page from it, and the theme switch (:106, :118, :153, :169, :180)",
      },
    ],
  },
  "electron/e2e/concurrent-runs.spec.ts": {
    specs: ["block-frame.spec.ts", "git-pull-request.spec.ts"],
    uncovered: [
      {
        left: 'a second block running while the first does, stopping one leaving the other running, and a reader waiting while its writer runs again, "Waiting for a running block" (:126, :136, :151): only dependsOn\'s wait is covered (block-frame.spec.ts:30-38)',
      },
      { left: "an `exclusive` block (:183)" },
      {
        what: "the consumer reading the producer's output through its env, not a template (:151's runbook)",
        change: "scriptTemplates",
      },
    ],
  },
  "electron/e2e/custom-ca.spec.ts": {
    specs: [],
    uncovered: [
      { left: "a CA file chosen from the menu trusted, kept across a relaunch, and removed (:72)" },
    ],
  },
  "electron/e2e/electron.spec.ts": { specs: ["window.spec.ts", "launch.spec.ts"] },
  "electron/e2e/execution-flow.spec.ts": {
    specs: ["command.spec.ts", "check.spec.ts"],
    uncovered: [
      {
        what: "set-env's export reaching verify-env (:138), now KEY=VALUE written to $RUNBOOK_ENV (command.spec.ts:54-58)",
        change: "runbookEnv",
      },
      {
        what: "change-dir's cd reaching verify-workdir (:146), now not: the dual-clone fixture asserts it through runbooks test, and no spec in e2e/ does",
        change: "cd",
      },
      { what: "kitchen-sink's GitHubPullRequest naming its repository", change: "repository" },
    ],
  },
  "electron/e2e/find-in-page.spec.ts": {
    specs: ["find-in-page.spec.ts"],
    uncovered: [
      {
        left: 'searching maximized logs, where Escape closes the search first (:301): find-in-page.spec.ts:15-18 defers it to "the logs package", which no row names',
      },
      {
        left: "staying clear of the narrow layout's Markdown/Code toggle (:355): deferred to the files panel package, which no row names",
      },
    ],
  },
  "electron/e2e/iframe-messaging.spec.ts": { specs: ["iframe.spec.ts"] },
  "electron/e2e/iframe.spec.ts": {
    specs: ["iframe.spec.ts", "embeds.spec.ts", "runbook-assets.spec.ts"],
    uncovered: [
      {
        left: "a local page's guest having no require, process or window.api, and shell.openExternal not called (:198): the rebuilt local page has a relay preload",
      },
      { left: "a click moving focus into the guest (:287-304)" },
      {
        left: "a localhost guest loading, and the web partition unable to load the runbook's stylesheets (:310)",
      },
      {
        left: "each runbook's pages getting storage of their own (:350): the rebuilt app shares persist:embed-local and persist:embed-web",
      },
      { left: "the end of a long host staying in view (:373)" },
      {
        left: "the app frame granted clipboard-write (:459): window.spec.ts:242-249 denies every permission",
      },
    ],
  },
  "electron/e2e/kitchen-sink.spec.ts": {
    specs: [
      "admonition.spec.ts",
      "aws-auth.spec.ts",
      "check.spec.ts",
      "command.spec.ts",
      "dir-picker.spec.ts",
      "git-auth.spec.ts",
      "git-clone.spec.ts",
      "git-pull-request.spec.ts",
      "google-auth.spec.ts",
      "inputs.spec.ts",
      "runbook.spec.ts",
      "template-inline.spec.ts",
      "template.spec.ts",
    ],
    uncovered: [
      {
        what: "gen-file-tpl writing its file, now on a click on Generate (template-inline.spec.ts:38-83)",
        change: "generateButton",
      },
      { left: "markdown's em, del and tables" },
      {
        left: 'expr-test and expr-check\'s templated titles, the "Executable not found" and path-error texts, check-with-inputs, and TemplateInline over JSON outputs (list-complex-data, users-list, teams-list)',
      },
      {
        left: "all 39 block ids present at once, and no console or MDX errors: no spec in e2e/ opens testdata/kitchen-sink",
      },
    ],
  },
  "electron/e2e/long-paths.spec.ts": {
    specs: ["admonition.spec.ts", "aws-auth.spec.ts", "google-auth.spec.ts"],
    uncovered: [
      {
        what: "the command box clear of the block id label (:295): Command draws no command",
        row: ROWS.commandScript,
      },
      {
        left: "at a 900px window (:229), long text in Command and Check descriptions, GitAuth, GitHubAuth and GitLabAuth, GitClone's local checkout and the \"Can't use this directory\" panel, identifiers in tables on one line, and the pane never scrolling sideways",
      },
    ],
  },
  "electron/e2e/runbook-assets.spec.ts": { specs: ["runbook-assets.spec.ts"] },
  "electron/e2e/runbook-scrollbar.spec.ts": {
    specs: ["runbook-scrollbar.spec.ts"],
    uncovered: [
      {
        left: "the scrollbar against the divider with the files shown, and the box dragged to its narrowest beside them (:211-254): runbook-scrollbar.spec.ts's runbook generates no files, so the Files panel stays hidden",
      },
      {
        left: "the theme picked from the header's menu (:196-202): runbook-scrollbar.spec.ts switches the system's with prefers-color-scheme emulation",
      },
    ],
  },
  "electron/e2e/sessions.spec.ts": {
    specs: ["saved-sessions.spec.ts", "finish.spec.ts", "template.spec.ts", "launch.spec.ts"],
    uncovered: [
      {
        what: '"Resumed session <name>" with Dismiss on the second launch (:206, :226-227)',
        row: ROWS.resumed,
      },
      {
        what: '"You finished this runbook in session ..." on the next launch (:591)',
        row: ROWS.finishedNotice,
      },
      { what: "a finished Finish's button disabled (:644)", row: ROWS.finishButton },
      {
        what: "the first run's export back on resume and on a switch (:229, :564), now through $RUNBOOK_ENV: no spec in e2e/ asserts it",
        change: "runbookEnv",
      },
      {
        what: "the first run's cd back on resume and on a switch (:229, :564), now not carried over: no spec in e2e/ asserts it",
        change: "cd",
      },
      { what: "the runbooks' scripts reading values through their env", change: "scriptTemplates" },
      { what: "the finished runbook's Finish having a title", change: "requiredTitle" },
      {
        what: "GitClone's local checkout named relative to the session's working folder (:406)",
        change: "localCheckout",
      },
      {
        left: "the window title \"<name> - Gruntwork Runbooks\", a script's working folder the session's own, Copy session directory, the folder's UUIDv7 name, and the runbook's folder getting nothing (:198)",
      },
      {
        left: "with no arguments, resuming the session last launched from that folder, or from the home folder the latest (:242)",
      },
      { left: "renaming from the title bar and the header menu, kept across launches (:282)" },
      {
        left: "after a relaunch, the form still submitted with no Submit, a run's log and output, a reader running on the resumed output, and Reset Session starting over (:327)",
      },
      {
        left: 'a repository kept on the next launch, and "This block\'s repository is gone" once it is deleted (:406)',
      },
      {
        left: "File > Reset Session making a new folder, keeping the old one, and the next launch resuming the new session (:492)",
      },
      {
        left: 'switching in the Sessions dialog, its "Stop the running script?", and Delete moving a session to the trash (:540)',
      },
      {
        left: 'the Sessions dialog\'s "Finished" mark, switching back to a finished session and its notice, and the third launch continuing the new session (:591)',
      },
      { left: "View > Reload showing the runbook open now, in its session (:661)" },
    ],
  },
  "electron/e2e/theme.spec.ts": {
    specs: ["theme.spec.ts"],
    uncovered: [
      {
        left: "the header menu's Dark and Light, switching back to Light while the app runs, and where the choice is kept (localStorage, theme.json): theme.spec.ts:8-14 owes a behaviour change CHANGES doesn't name",
      },
    ],
  },
  "electron/e2e/vcs-auth.spec.ts": {
    specs: ["git-auth.spec.ts"],
    uncovered: [
      { what: "gh's signed-out and install hints (:331, :367)", row: ROWS.authHelp },
      { what: "Check again detecting again (:331)", row: ROWS.checkAgain },
      { left: "the system trust store canary, read in main (:148)" },
      {
        left: 'a self-hosted GitLab "Detected from glab CLI", the host select with Other instance..., the ca_cert harvest (:192), and the glab probe\'s degraded auth (:294): git-auth.spec.ts runs in dev mode, where gh and glab never run',
      },
      { left: "GitLab's TLS card, and Retry with an injected CA (:246)" },
      {
        left: "the Other instance... field, and recent hosts kept across a restart (:391)",
      },
    ],
  },
  "electron/e2e/watch-mode.spec.ts": {
    specs: ["watch-mode.spec.ts"],
    uncovered: [
      {
        what: "a reload running the inline command opened (:186), now the edited one (watch-mode.spec.ts:209-221)",
        change: "inlineCommandReloads",
      },
    ],
  },
  "web/e2e/admonition.spec.ts": {
    specs: ["admonition.spec.ts"],
    uncovered: [{ left: `${NO_CONSOLE_CHECK} (:33)` }],
  },
  "web/e2e/chapters.spec.ts": {
    specs: ["chapter.spec.ts"],
    uncovered: [
      { what: "the Verify chapter's Finish having a title", change: "requiredTitle" },
      {
        what: 'deploy-env\'s chip showing "/tmp/hello-world" before Run (:47)',
        row: ROWS.commandScript,
      },
      {
        left: "a Finish counted as a chapter step: Verify was 0/2, and blocks/chapter/testdata/chapters swaps its Finish for an Admonition (chapter.spec.ts:86-90, 0/1)",
      },
      { left: `no MDX errors, and ${NO_CONSOLE_CHECK} (:51-52)` },
    ],
  },
  "web/e2e/instruction-mode.spec.ts": {
    specs: ["block-frame.spec.ts", "command.spec.ts"],
    uncovered: [
      { what: "Mark step as done, and data-completed (:38-41)", row: ROWS.finishedNotice },
      {
        left: "no banner while the mode is off, and the menu's Instruction mode toggle: block-frame.spec.ts:44 sets the setting",
      },
    ],
  },
  "web/e2e/prerequisites.spec.ts": {
    specs: ["prerequisites.spec.ts"],
    uncovered: [
      {
        left: "one block going from fail through Check again to warn, its height and each tool's place kept on every change between (a MutationObserver, :20, :34-35, :57-80): prerequisites.spec.ts:74-99 compares the Tools list's place before and after one failed run, and the block shows a Log and Outputs after a run (:113-128), so its height is not kept",
      },
      { left: NO_CONSOLE_CHECK },
    ],
  },
  "web/e2e/resize-runbook.spec.ts": {
    specs: [],
    uncovered: [
      {
        left: "dragging the runbook and files divider, with arrow keys, a click doing nothing, a 400px minimum, kept across a reload and reset by a double click, and no console errors",
      },
    ],
  },
  "web/e2e/script-env.spec.ts": {
    specs: ["script-env.spec.ts"],
    uncovered: [
      {
        left: "a Check's chip naming the output it waits for (:21-23, :48-49), which the index holds for Command only (ROWS.commandScript); typing a value in its place, data-state entered, the run printing it, Reset, and the field for a long title scrolling inside the block (:26-58): the engine keeps no value entered for an output",
      },
      { left: NO_CONSOLE_CHECK },
    ],
  },
  "web/e2e/template-defaults.spec.ts": {
    specs: ["template-defaults.spec.ts"],
    uncovered: [
      {
        what: "the default's chips, a value typed in place of one, and its Reset (:17-32, :35-46): the window draws what the default comes to as one value (linkedValue.tsx)",
        row: ROWS.resolvedValues,
      },
      { left: NO_CONSOLE_CHECK },
    ],
  },
  "web/e2e/test-sample-runbooks.spec.ts": {
    specs: ["inputs.spec.ts", "prerequisites.spec.ts"],
    uncovered: [
      {
        left: "opening demo1, demo2, demo3, homepage-demo, markdown-only-full, my-first-runbook and next-app with no errors (:55, :89, :213, :307, :378, :468, :545): no spec in e2e/ opens a sample runbook",
      },
      {
        left: "the files each generates, in the files panel: demo2's large form, demo3's template, my-first-runbook, next-app's welcome-card (:144, :276, :434, :618)",
      },
      {
        left: "dual-clone's overwrite dialog, Delete & Clone and Cancel (:686): the rebuilt GitClone refuses and offers Replace Existing (git-clone.spec.ts:87-101)",
      },
      { what: "dual-clone's cd-subdir no longer moving verify-cwd", change: "cd" },
    ],
  },
  "electron/e2e/files-panel.spec.ts": {
    specs: [],
    uncovered: [
      { what: "TemplateInline writing its file on a click on Generate", change: "generateButton" },
      { what: "edit-repo naming its repository", change: "repository" },
      {
        what: "the Template re-rendering as an input changes, before any Generate",
        change: "templateGenerate",
      },
      {
        what: "GitClone's local checkout taking the checkout by its absolute path",
        change: "localCheckout",
      },
      {
        left: "the files tree with its folders and counts, Copy full path, a repository's diff and changed files, switching between the repository and the generated files, changed-since-reviewed marks, scrolling past a file reviewing it, and the divider (:284 to :528); the files on disk are covered (template.spec.ts:31-61, template-inline.spec.ts:38-83, command.spec.ts:48-52)",
      },
    ],
  },
  "electron/e2e/system.spec.ts": {
    specs: ["system.spec.ts"],
    uncovered: [
      { what: "a desktop launch's login shell environment (:428)", row: ROWS.loginShell },
      {
        left: "installing the runbooks command from the welcome button, the menu and the palette (:221)",
      },
      { left: "Open from URL, Switch Session and Rename Session (:282)" },
    ],
  },
}

/** What the gate finds: the old specs with no counterpart in e2e/, and each thing left, by spec. */
export interface Verdict {
  readonly withoutCounterpart: ReadonlyArray<string>
  readonly left: ReadonlyArray<{ readonly spec: string; readonly left: string }>
}

export function verdictOf(map: { readonly [spec: string]: Counterpart }): Verdict {
  const entries = Object.entries(map)
  return {
    withoutCounterpart: entries.filter(([, { specs }]) => specs.length === 0).map(([spec]) => spec),
    left: entries.flatMap(([spec, { uncovered = [] }]) =>
      uncovered.flatMap((item) => ("left" in item ? [{ spec, left: item.left }] : [])),
    ),
  }
}

/** Every item the map types, with its spec. */
export const itemsOf = (map: { readonly [spec: string]: Counterpart }) =>
  Object.entries(map).flatMap(([spec, { uncovered = [] }]) =>
    uncovered.map((item) => ({ spec, item })),
  )

function main(): number {
  const verdict = verdictOf(E2E_COUNTERPARTS)
  const items = itemsOf(E2E_COUNTERPARTS).map(({ item }) => item)
  for (const spec of verdict.withoutCounterpart) console.log(`NO COUNTERPART ${spec}`)
  for (const { spec, left } of verdict.left) console.log(`LEFT ${spec}: ${left}`)
  const total = Object.keys(E2E_COUNTERPARTS).length
  const rows = items.filter((item) => "row" in item).length
  const changes = items.filter((item) => "change" in item).length
  console.log(
    `${total} old e2e specs: ${total - verdict.withoutCounterpart.length} have a counterpart in e2e/, ${verdict.withoutCounterpart.length} have none; of what they test that e2e/ doesn't, ${verdict.left.length} left, ${rows} held by an index row, ${changes} changed on purpose.`,
  )
  return verdict.withoutCounterpart.length === 0 && verdict.left.length === 0 ? 0 : 1
}

if (import.meta.main) process.exitCode = main()
