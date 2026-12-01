/**
 * The baseline gate's e2e specs: for each of the old app's specs the
 * baseline names (`E2E_SPECS`, and step 0's two), the tests in e2e/ that
 * test what it tests, and each thing it tests that none of them does:
 *
 *   just gate-e2e-specs   (bun baseline/gate/e2eSpecs.ts)
 *
 * A credit is a `Proof`, as fakes.ts's guards have: a test in e2e/ by its
 * title, and a whole line of its body that asserts what the old spec did.
 * An item that says what a test in e2e/ does cites it the same way, not
 * by a line number. Each thing no test covers is one of three
 * (`Uncovered`): a behaviour the rebuild changes on purpose, which CHANGES
 * names; work an open row of the index's Follow-ups owed holds; or left,
 * which nothing covers and no row holds. The gate exits 1, naming each,
 * while a spec has no counterpart in e2e/, anything is left, or a credit or
 * citation is stale: its test is gone, or no longer has its line.
 * e2eSpecs.test.ts checks, with the unit tests, that the map names every
 * spec of the baseline's and only those, that each credit and citation
 * holds, in a spec `just app-test-e2e` runs, and that each row it cites is
 * in the index.
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { E2E_SPECS, STEP_0_E2E_SPECS } from "../baseline.ts"
import type { BehaviourChange } from "../behaviour-changes.ts"
import { type Proof, proofHolds } from "./fakes.ts"

const ROOT = path.resolve(import.meta.dir, "../..")

/** One of the old app's specs the baseline names. */
export type OldSpec = (typeof E2E_SPECS)[number] | (typeof STEP_0_E2E_SPECS)[number]

/** The three things an old spec's test can be that no test in e2e/ does as it did. */
type UncoveredKind =
  /** A behaviour the rebuild changes on purpose, as CHANGES names it. */
  | { readonly what: string; readonly change: BehaviourChange }
  /** Work an open row of the index's Follow-ups owed holds, by words only that row has. */
  | { readonly what: string; readonly row: string }
  /** Nothing in e2e/ covers it, and no row holds it. */
  | { readonly left: string }

/**
 * What an old spec tests that no test in e2e/ does as it did, and each
 * test in e2e/ the item says something of (`cites`), by a line of it.
 */
export type Uncovered = UncoveredKind & { readonly cites?: ReadonlyArray<Proof> }

/** What in e2e/ covers one of the old specs. */
export interface Counterpart {
  /** The tests in e2e/ that test what it tests, each by an assertion in it. Empty: none does. */
  readonly covers: ReadonlyArray<Proof>
  readonly uncovered?: ReadonlyArray<Uncovered>
}

/** The index of the rebuild, whose Follow-ups owed holds the rows the map cites. */
export const INDEX = ".more9s/rebuild.md"

/** The rows of the index's Follow-ups owed the map cites, each by words only it has. */
export const ROWS = {
  resolvedValues: "The window draws no `resolvedValue`, `unresolved`, `validations` or `reviewed`",
  checkAgain: "While a credential block waits at a source, the window offers no Check again",
  markDone: "instruction mode has no Mark as done",
  commandScript:
    "Command draws no command, script metadata or environment variables with their chips",
  authHelp: "The auth blocks' placeholders and help text need a protocol addition",
} as const

const NO_CONSOLE_CHECK =
  "no console errors: of the specs in e2e/, only admonition, chapter and prerequisites check every error the window logs, and resize-runbook.spec.ts reads the console for its own runbook"

/**
 * The check of the errors the window logs, which fixtures.ts's teardown
 * makes after each test that sets `consoleErrors`, as each test of
 * admonition.spec.ts, chapter.spec.ts and prerequisites.spec.ts does
 * (`consoleErrors: []`). A teardown has no line in a test to credit, so
 * this credits clean-checks.spec.ts's test that the check fails a test
 * with `consoleErrors: []` on an error its window logs.
 */
const CHECKS_CONSOLE: Proof = {
  file: "e2e/clean-checks.spec.ts",
  test: "fails on a console error the test doesn't name",
  asserts: "test.fail()",
}

/** resize-runbook.spec.ts's console check, the one spec in e2e/ that reads the console. */
const READS_CONSOLE: Proof = {
  file: "e2e/resize-runbook.spec.ts",
  test: "drags the runbook's width beside the files workspace",
  asserts: "expect(errors).toEqual([])",
}

/** resize-runbook.spec.ts finding my-first-runbook drawn with no warning, misconfigured block or part the window can't show. */
const DRAWS_CLEAN: Proof = {
  file: "e2e/resize-runbook.spec.ts",
  test: "drags the runbook's width beside the files workspace",
  asserts: "await expectCleanRunbook(page)",
}

/** A block waiting for the block its dependsOn names. */
const WAITS_FOR: Proof = {
  file: "e2e/block-frame.spec.ts",
  test: "says which block a Command waits for, and its link scrolls to that block",
  asserts: 'await expect(deploy.getByText("Waiting for:")).toBeVisible()',
}

/** The window denying the page the permissions it asks for. */
const DENIES_PERMISSIONS: Proof = {
  file: "e2e/window.spec.ts",
  test: "denies the page every permission it asks for",
  asserts: 'expect(answers).toEqual({ request: "denied", check: "denied" })',
}

const AGENT_RUN =
  "an agent fills in a form and asks to run a block, which runs once the person approves it in the block"
const PICKER =
  "picker: the page gets the values, a secret redacted, and sets the outputs, which come once it set each; a frame inside it sets none, and Reload withdraws them"
const COMMAND_END_TO_END =
  "runs end-to-end's blocks in order: each one's status, its log and outputs, and the file setup makes"
const TEMPLATE_INLINE_GENERATE =
  "renders each file once trusted, again as the form's values change, and writes one only on Generate"
const ADMONITION_TYPES =
  "types: each type a note named for it, in its own colors, with no frame around it"
const AWS_SIGN_IN =
  "sign-in: a wrong secret key is refused and the right one signs the block in and reaches the run; neither is in a message the window gets, main's output or the user data folder"
const GOOGLE_SIGN_IN =
  "sign-in: a wrong key is refused and the right one signs the block in, in its project, and reaches the run; neither is in a message the window gets, main's output or the user data folder"
const GIT_CLONE_END_TO_END =
  "runs end-to-end's clones with Clone, and its local checkout with Use This Repo: a clone, a block in it, Replace Existing, a sparse clone, a local checkout and a failed clone"
const SESSION_HISTORY =
  "shows the blocks as they were left on the next launch, and starts them over after a reset"
const THEME_DARK =
  "Dark draws dark, is kept in the settings file and main's native theme across a reload, and Light draws light"
const CHAPTERS =
  "chapters: one chapter at a time, with the chapter bar, Contents and links, whose blocks use each other's outputs"
const INSTRUCTION_MODE =
  "shows a Command's command to copy in instruction mode, says the mode is on, and offers no Run"
const PREREQUISITES_END_TO_END =
  "runs end-to-end's checks with Check the tools: a tool not yet installed, then found once installed, a warning that gives its outputs, and a tool that doesn't run"
const PREREQUISITES_UNTRUSTED =
  "shows what each check runs before it is trusted: the trust prompt names it, and its view lists its tools and their version commands"
const INSTALL =
  "every way to install it explains that a development build can't, and nothing is written"

export const E2E_COUNTERPARTS: { readonly [Spec in OldSpec]: Counterpart } = {
  "electron/e2e/agent-access.spec.ts": {
    covers: [
      {
        file: "e2e/agent-access.spec.ts",
        test: AGENT_RUN,
        asserts: 'await expect(greet).toHaveAttribute("data-status", "Done")',
      },
      {
        file: "e2e/agent-access.spec.ts",
        test: "an agent through runbooks mcp --app asks to run a block, and nothing runs when the person denies it",
        asserts: "expect(greet.approval).toBeUndefined()",
      },
      {
        file: "e2e/agent-access.spec.ts",
        test: "the person turns agent access off and on with the dialog's switch, and an agent connects at the URL the dialog shows",
        asserts: 'await expect(indicator).toHaveText("AI agent access is on")',
      },
    ],
    uncovered: [
      {
        left: "access off by default (:82-87): agent-access.spec.ts writes agentAccess before every launch, so no test finds it off with no setting; turning it on from the header menu is covered",
        cites: [
          {
            file: "e2e/agent-access.spec.ts",
            test: AGENT_RUN,
            asserts: "await expect(enabled).toBeChecked()",
          },
        ],
      },
      {
        what: "get_session's open session with its block ids, and the trust banner read as a block (:129-137), now the engine's session view",
        change: "agentTools",
        cites: [
          {
            file: "e2e/agent-access.spec.ts",
            test: AGENT_RUN,
            asserts: "expect(view.trust.trusted).toBe(true)",
          },
        ],
      },
      {
        what: "an early run answering needsReview (:141-144), now refused naming the form",
        change: "unsubmittedReader",
        cites: [
          {
            file: "e2e/agent-access.spec.ts",
            test: AGENT_RUN,
            asserts:
              '.toMatchObject({ _tag: "NeedsReview", form: "config", unreviewed: ["Name"] })',
          },
        ],
      },
    ],
  },
  "electron/e2e/command-palette.spec.ts": {
    covers: [
      {
        file: "e2e/command-palette.spec.ts",
        test: "the menu item opens and closes it, and Escape closes it",
        asserts:
          'await expect(palette(page).getByRole("option", { name: /Jump to section/ })).toBeVisible()',
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "Cmd/Ctrl+K opens and closes it",
        asserts: "await expect(palette(page)).toBeHidden()",
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "the Header menu's Command Palette… item opens it with focus",
        asserts: "await expect(menu).toBeFocused()",
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "Jump to section scrolls the runbook to the chosen heading",
        asserts: "await expect(verify).toBeInViewport()",
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "the last row finds the typed text in the page",
        asserts:
          'await expect(palette(page).getByRole("option").last()).toHaveText(/Find "Deployment step 7"/)',
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "Find in page opens the find bar with focus",
        asserts: 'await expect(page.getByRole("textbox", { name: "Find in page" })).toBeFocused()',
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "switches the theme",
        asserts: "await expect(html).toHaveClass(/dark/)",
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "Go to chapter… shows the chapter picked, and Jump to section lists the sections on screen",
        asserts: 'await expect(options).toHaveText(["Chapters", "Check the deployment"])',
      },
    ],
  },
  "electron/e2e/concurrent-runs.spec.ts": {
    covers: [
      WAITS_FOR,
      {
        file: "e2e/git-pull-request.spec.ts",
        test: "runs end-to-end: commits the change, pushes it, opens the pull request with the token, then adds a second commit to it",
        asserts: 'await expect(pr.getByText("Waiting for:")).toBeVisible()',
      },
      {
        file: "e2e/concurrent-runs.spec.ts",
        test: "runs a second block while the first runs: the second's run ends the first's wait",
        asserts: 'await expect(waiter).toHaveAttribute("data-status", "Done")',
      },
      {
        file: "e2e/concurrent-runs.spec.ts",
        test: "stops one running block with its Cancel, and the other keeps running",
        asserts: 'await expect(status(survivor)).toHaveText("Running")',
      },
      {
        file: "e2e/concurrent-runs.spec.ts",
        test: "a block waits while the block whose output it reads runs again, and its Cancel for that block puts the earlier run back, which it reads",
        asserts:
          'await expect(waiting(consumer)).toHaveText(["producer to run successfully Cancel producer"])',
      },
      {
        file: "e2e/concurrent-runs.spec.ts",
        test: "an exclusive block runs alone: it waits for a running block, which its Cancel there stops, and no other block starts while it runs",
        asserts:
          'await expect(waiting(bystander)).toHaveText(["alone to finish: it runs alone Cancel alone"])',
      },
    ],
    uncovered: [
      {
        what: "the consumer reading the producer's output through its env, not a template (:151's runbook)",
        change: "scriptTemplates",
      },
    ],
  },
  "electron/e2e/custom-ca.spec.ts": {
    covers: [
      {
        file: "e2e/custom-ca.spec.ts",
        test: "trusts a custom CA chosen from the menu, keeps it across a relaunch, and removes it",
        asserts:
          "expect(await mainTrust(second.app)).toEqual({ trusted: true, gitCaInfo: bundle })",
      },
      {
        file: "e2e/custom-ca.spec.ts",
        test: "lists the certificates main trusts, though the file is removed after it was chosen",
        asserts: "await expect(shown.getByText(CA_NAME)).toBeVisible()",
      },
    ],
  },
  "electron/e2e/electron.spec.ts": {
    covers: [
      {
        file: "e2e/window.spec.ts",
        test: "shows the renderer's page",
        asserts: 'await expect(page).toHaveTitle("Runbooks")',
      },
      {
        file: "e2e/window.spec.ts",
        test: "has no require or process",
        asserts: "expect(await page.evaluate(() => [typeof require, typeof process])).toEqual([",
      },
      {
        file: "e2e/window.spec.ts",
        test: "runs its renderer in the OS sandbox",
        asserts: "expect(confinement, seen).toEqual(",
      },
      {
        file: "e2e/launch.spec.ts",
        test: "with a runbook file's path, opens that runbook",
        asserts: "expect(await openRunbooks(page)).toEqual([runbook])",
      },
    ],
  },
  "electron/e2e/execution-flow.spec.ts": {
    covers: [
      {
        file: "e2e/command.spec.ts",
        test: COMMAND_END_TO_END,
        asserts: 'await expect(setup).toHaveAttribute("data-outcome", "success")',
      },
      {
        file: "e2e/check.spec.ts",
        test: "runs end-to-end's checks with Check: a pass, a warning that gives its output and says its warnMessage, and a fail",
        asserts: 'await expect(disk).toHaveAttribute("data-outcome", "warning")',
      },
    ],
    uncovered: [
      {
        what: "set-env's export reaching verify-env (:138), now KEY=VALUE written to $RUNBOOK_ENV",
        change: "runbookEnv",
        cites: [
          {
            file: "e2e/command.spec.ts",
            test: COMMAND_END_TO_END,
            asserts:
              'await expect(consume.getByLabel("Outputs").locator("dd")).toHaveText(["eu-west-2/us-east-1"])',
          },
        ],
      },
      {
        what: "change-dir's cd reaching verify-workdir (:146), now not: the dual-clone fixture asserts it through runbooks test, and no spec in e2e/ does",
        change: "cd",
      },
      { what: "kitchen-sink's GitHubPullRequest naming its repository", change: "repository" },
    ],
  },
  "electron/e2e/find-in-page.spec.ts": {
    covers: [
      {
        file: "e2e/find-in-page.spec.ts",
        test: "finds, steps through and highlights matches without losing focus",
        asserts: 'await expect(status).toHaveText("1 of 3")',
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "reopens with the last query and reports no results",
        asserts: 'await expect(input).toHaveValue("needle")',
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "starts at the first match in view and scrolls each match into view",
        asserts: "await expect.poll(currentMatchInView).toBe(true)",
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "searches maximized logs with Find…, where Escape closes the search first",
        asserts: 'await expect(dialog.getByRole("search")).toBeHidden()',
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "stays clear of the narrow layout's Markdown/Code toggle",
        asserts: 'await expect(page.getByRole("search")).toBeVisible()',
      },
    ],
  },
  "electron/e2e/iframe-messaging.spec.ts": {
    covers: [
      {
        file: "e2e/iframe.spec.ts",
        test: PICKER,
        asserts:
          'await expect.poll(sent).toBe(\'{"environment":"production","token":"<redacted>"}\')',
      },
      {
        file: "e2e/iframe.spec.ts",
        test: PICKER,
        asserts: 'await expect(field("Region")).toHaveValue("eu-west-1")',
      },
    ],
  },
  "electron/e2e/iframe.spec.ts": {
    covers: [
      {
        file: "e2e/iframe.spec.ts",
        test: "pages: each frame names its page and where it comes from, with no frame around it, and loads nothing until asked",
        asserts: "await expect(docs.getByText(GATE)).toBeVisible()",
      },
      {
        file: "e2e/embeds.spec.ts",
        test: "a page in the assets folder loads in the local partition with its stylesheet and script; the window's session serves it as bytes",
        asserts: 'await expect(block.locator("webview")).toHaveAttribute("src", local)',
      },
      {
        file: "e2e/embeds.spec.ts",
        test: "the window's field gets what the person types while a guest tries to take the focus",
        asserts: 'await expect(field).toHaveValue("hunter2")',
      },
      {
        file: "e2e/embeds.spec.ts",
        test: "an attach whose src no guest may show makes no guest, and the tag can't choose the partition",
        asserts: 'expect(guest).toMatchObject({ partition: "persist:embed-web" })',
      },
      {
        file: "e2e/runbook-assets.spec.ts",
        test: "loads images, audio and video from the runbook's assets folder",
        asserts: 'await expect(img).toHaveAttribute("src", src)',
      },
      {
        file: "e2e/clipboard.spec.ts",
        test: "a click on the Files panel's Copy full path puts the generated folder's path on the clipboard",
        asserts: 'await expect.poll(readClipboard).not.toBe("")',
      },
      DENIES_PERMISSIONS,
    ],
    uncovered: [
      {
        left: "a local page's guest having no require, process or window.api, and shell.openExternal not called (:198): the rebuilt local page has a relay preload",
      },
      { left: "a click moving focus into the guest (:287-304)" },
      {
        left: "a localhost guest loading, and the web partition unable to load the runbook's stylesheets (:310)",
      },
      {
        left: "each runbook's pages getting storage of their own (:350): a rebuilt page's origin is its session's id (packages/app-main/src/runbookAssets.ts:6), where the old app's was the runbook's, and no test reads a page's storage",
      },
      { left: "the end of a long host staying in view (:373)" },
      {
        left: "the app frame's microphone and camera queries answering denied (:467-468): window.spec.ts asks for Notification and geolocation only",
        cites: [DENIES_PERMISSIONS],
      },
    ],
  },
  "electron/e2e/kitchen-sink.spec.ts": {
    covers: [
      {
        file: "e2e/admonition.spec.ts",
        test: ADMONITION_TYPES,
        asserts: 'await expect(noteOf(page, "a_note")).toHaveAccessibleName("Note")',
      },
      {
        file: "e2e/aws-auth.spec.ts",
        test: AWS_SIGN_IN,
        asserts:
          'await expect(keys.getByRole("tab", { selected: true })).toHaveText("Static Credentials")',
      },
      {
        file: "e2e/check.spec.ts",
        test: "runs end-to-end's checks with Check: a pass, a warning that gives its output and says its warnMessage, and a fail",
        asserts: 'await expect(tools).toHaveAttribute("data-outcome", "success")',
      },
      {
        file: "e2e/command.spec.ts",
        test: COMMAND_END_TO_END,
        asserts:
          'await expect(setup.getByLabel("Outputs").locator("dd")).toHaveText(["us-east-1"])',
      },
      {
        file: "e2e/dir-picker.spec.ts",
        test: "root-dir: the dropdowns pick the Path, Submit gives PATH to the block that reads it, and Select takes PATH back",
        asserts: 'await expect(target.getByLabel("Configuration errors")).toHaveCount(0)',
      },
      {
        file: "e2e/git-auth.spec.ts",
        test: "detect: tokens in the environment sign in the blocks that pin their provider, a block source is waited for, and each run gets its own block's token, which is in no message, page, output or file",
        asserts: 'await expect(github.getByText("Signed in.")).toBeVisible()',
      },
      {
        file: "e2e/git-clone.spec.ts",
        test: GIT_CLONE_END_TO_END,
        asserts: 'await expect(clone.getByLabel("Log")).toContainText("Clone complete: 3 files.")',
      },
      {
        file: "e2e/git-pull-request.spec.ts",
        test: "runs end-to-end: commits the change, pushes it, opens the pull request with the token, then adds a second commit to it",
        asserts:
          'await expect(pr.getByRole("textbox", { name: "Branch Name" })).toHaveValue("add-vpc")',
      },
      {
        file: "e2e/google-auth.spec.ts",
        test: GOOGLE_SIGN_IN,
        asserts:
          'await expect(key.getByRole("tab", { selected: true })).toHaveText("Service Account Key")',
      },
      {
        file: "e2e/inputs.spec.ts",
        test: "end-to-end: the form in its order, the engine's error at once, Submit; deploy reads it, greet its own form",
        asserts:
          'await expect(config.locator(".form-label")).toHaveText(["Name*", "Region", "Count"])',
      },
      {
        file: "e2e/runbook.spec.ts",
        test: "shows its title, headings, a list, a code block, a link and a block's frame",
        asserts:
          'await expect(page.getByRole("heading", { level: 1, name: "Walk the document" })).toBeVisible()',
      },
      {
        file: "e2e/template-inline.spec.ts",
        test: TEMPLATE_INLINE_GENERATE,
        asserts: 'await expect(shown.getByLabel("File text")).toContainText("SERVICE_NAME=api")',
      },
      {
        file: "e2e/template.spec.ts",
        test: "shows the template's variables as its form, and renders them into the generated folder on Generate, not before",
        asserts:
          'await expect(vpc.getByRole("textbox", { name: "Cidr Block" })).toHaveValue("10.0.0.0/16")',
      },
    ],
    uncovered: [
      {
        what: "gen-file-tpl writing its file, now on a click on Generate",
        change: "generateButton",
        cites: [
          {
            file: "e2e/template-inline.spec.ts",
            test: TEMPLATE_INLINE_GENERATE,
            asserts: 'expect(filesNamed(userDataDir, "web.yaml")).toEqual([])',
          },
          {
            file: "e2e/template-inline.spec.ts",
            test: TEMPLATE_INLINE_GENERATE,
            asserts: 'expect(fs.readFileSync(path.join(userDataDir, written[0]!), "utf8")).toBe(',
          },
        ],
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
    covers: [
      {
        file: "e2e/admonition.spec.ts",
        test: ADMONITION_TYPES,
        asserts: "expect(fits).toEqual({ inside: true, within: true })",
      },
      {
        file: "e2e/aws-auth.spec.ts",
        test: AWS_SIGN_IN,
        asserts: "expect(fits).toEqual({ inside: true, within: true })",
      },
      {
        file: "e2e/google-auth.spec.ts",
        test: GOOGLE_SIGN_IN,
        asserts: "expect(fits).toEqual({ inside: true, within: true })",
      },
    ],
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
  "electron/e2e/runbook-assets.spec.ts": {
    covers: [
      {
        file: "e2e/runbook-assets.spec.ts",
        test: "loads images, audio and video from the runbook's assets folder",
        asserts: "expect(video.error).toBeNull()",
      },
      {
        file: "e2e/runbook-assets.spec.ts",
        test: "seeks within audio and video, the audio reading its end only for the seek",
        asserts: "expect(state.currentTime, selector).toBeCloseTo(target, 0)",
      },
    ],
  },
  "electron/e2e/runbook-scrollbar.spec.ts": {
    covers: [
      {
        file: "e2e/runbook-scrollbar.spec.ts",
        test: "sits at the pane's edge, outside the runbook's box",
        asserts: "expect(m.scrolls, at).toBe(true)",
      },
      {
        file: "e2e/runbook-scrollbar.spec.ts",
        test: "ends at the window's foot in a narrow window, so the window never scrolls",
        asserts: "expect(m.windowScrollHeight, at).toBe(m.innerHeight)",
      },
      {
        file: "e2e/chapter.spec.ts",
        test: CHAPTERS,
        asserts: "expect(Math.abs(barBox.y - paneBox.y)).toBeLessThanOrEqual(1)",
      },
    ],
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
    covers: [
      {
        file: "e2e/sessions.spec.ts",
        test: "runs scripts in a directory of the session's own, and resumes it on the next launch",
        asserts: "await expect(second.page.getByText(`Resumed session ${name}`)).toBeVisible()",
      },
      {
        file: "e2e/sessions.spec.ts",
        test: "with no arguments, resumes the session last launched from that directory",
        asserts:
          'await expect(elsewhere.page.getByText("Open a runbook to get started.")).toBeVisible({',
      },
      {
        file: "e2e/sessions.spec.ts",
        test: "renames the session from the title bar, and keeps the name and the directory on the next launch",
        asserts: 'await expect(second.page.getByTestId("session-name")).toHaveText("prod-deploy")',
      },
      {
        file: "e2e/sessions.spec.ts",
        test: SESSION_HISTORY,
        asserts: 'await expect(greetingField(second.page)).toHaveValue("bonjour")',
      },
      {
        file: "e2e/sessions.spec.ts",
        test: "keeps a selected repository on the next launch, and starts the block over once it is gone",
        asserts: 'await expect(block.getByText("This block\'s repository is gone")).toBeVisible({',
      },
      {
        file: "e2e/sessions.spec.ts",
        test: "File > Reset Session starts over in a new directory, and is what the next launch resumes",
        asserts: "expect(secondDir).not.toBe(firstDir)",
      },
      {
        file: "e2e/sessions.spec.ts",
        test: "switches between saved sessions from the header menu, and deletes one",
        asserts: 'await expect(confirm).toContainText("Stop the running script?")',
      },
      {
        file: "e2e/sessions.spec.ts",
        test: "finishing the runbook ends its session: the next launch starts a new one, which can switch back",
        asserts:
          "await expect(second.page.getByText(/You finished this runbook in it/)).toBeVisible()",
      },
      {
        file: "e2e/sessions.spec.ts",
        test: "View > Reload shows the runbook open now, in its session, not the one the app was launched with",
        asserts:
          'await expect(page.getByRole("heading", { name: "Session runbook" })).toHaveCount(0)',
      },
      {
        file: "e2e/saved-sessions.spec.ts",
        test: "a value typed into a trusted runbook's form is back once the app closes and opens it again",
        asserts: 'await expect(config.getByRole("textbox", { name: "Name" })).toHaveValue("web")',
      },
      {
        file: "e2e/finish.spec.ts",
        test: "a warning leaves the session to resume when the runbook opens again; a clean pass finishes it, so the next open is a new session",
        asserts:
          'await expect(warned.locator(".block-status")).toHaveText("Finished, with something to look at")',
      },
      {
        file: "e2e/template.spec.ts",
        test: "renders nothing when a session it generated in comes back",
        asserts: 'await expect(vpc).toHaveAttribute("data-status", "Done")',
      },
      {
        file: "e2e/launch.spec.ts",
        test: "again with a runbook's path, from another folder, shows that runbook in the first window",
        asserts:
          'await expect(page.getByRole("heading", { level: 1, name: "Command, end to end" })).toBeVisible()',
      },
    ],
    uncovered: [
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
        left: "after a relaunch, the submitted form offering no Submit (:370-372): the rebuilt form shows Undo Submit, and keeps Submit beside it (the form ruling of 2026-11-28, (g)), a behaviour change CHANGES doesn't name",
        cites: [
          {
            file: "e2e/sessions.spec.ts",
            test: SESSION_HISTORY,
            asserts:
              'await expect(config.getByRole("button", { name: "Undo Submit" })).toBeVisible()',
          },
        ],
      },
    ],
  },
  "electron/e2e/theme.spec.ts": {
    covers: [
      {
        file: "e2e/theme.spec.ts",
        test: THEME_DARK,
        asserts: 'await expect.poll(() => nativeThemeOf(app)).toBe("light")',
      },
      {
        file: "e2e/theme.spec.ts",
        test: "Dark is main's native theme at the next launch, which draws dark",
        asserts: 'expect(await nativeThemeOf(second.app)).toBe("dark")',
      },
    ],
    uncovered: [
      {
        left: "where the choice is kept, which the old spec reads from localStorage's runbooks-theme and main's theme.json (:65, :76, :97-98): the rebuild keeps it in settings.json, a behaviour change CHANGES doesn't name",
        cites: [
          {
            file: "e2e/theme.spec.ts",
            test: THEME_DARK,
            asserts: 'await expect.poll(() => savedTheme(userDataDir)).toBe("dark")',
          },
        ],
      },
    ],
  },
  "electron/e2e/vcs-auth.spec.ts": {
    covers: [
      {
        file: "e2e/git-auth.spec.ts",
        test: "detect: tokens in the environment sign in the blocks that pin their provider, a block source is waited for, and each run gets its own block's token, which is in no message, page, output or file",
        asserts: 'await expect(github.locator(".block-title")).toHaveText("Sign in to GitHub")',
      },
      {
        file: "e2e/git-auth.spec.ts",
        test: "sign-in: a token typed in signs in a block that pins nothing, the provider chosen after it; Sign in with GitHub says why it can't start; the token is in no message, page, output or file",
        asserts:
          'await expect(off.getByRole("tab")).toHaveText(["Sign in with GitHub", "Personal Access Token"])',
      },
    ],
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
    covers: [
      {
        file: "e2e/watch-mode.spec.ts",
        test: "reloads the runbook and runs the edited command after runbook.mdx changes",
        asserts: 'await expect(block.getByLabel("Log")).toHaveText(printed("watch-after"))',
      },
      {
        file: "e2e/watch-mode.spec.ts",
        test: "saving runbook.mdx unchanged after a script edit shows and runs the edited script",
        asserts: 'await expect(code).toHaveText("#!/bin/bash\\necho script-after\\n")',
      },
      {
        file: "e2e/watch-mode.spec.ts",
        test: "with --disable-live-file-reload, saving runbook.mdx unchanged keeps the script as the session read it",
        asserts: 'await expect(block.getByLabel("Log")).toHaveText(printed("script-before"))',
      },
      {
        file: "e2e/watch-mode.spec.ts",
        test: "with no flags, a runbook saved on disk isn't reloaded: the page and its runs keep the runbook opened",
        asserts: 'await expect(block.getByLabel("Log")).toHaveText(printed("watch-before"))',
      },
    ],
    uncovered: [
      {
        what: "a reload running the inline command opened (:186), now the edited one",
        change: "inlineCommandReloads",
        cites: [
          {
            file: "e2e/watch-mode.spec.ts",
            test: "--disable-live-file-reload reloads the runbook's inline commands too",
            asserts: 'await expect(block.getByLabel("Log")).toHaveText(printed("watch-after"))',
          },
        ],
      },
    ],
  },
  "web/e2e/admonition.spec.ts": {
    covers: [
      {
        file: "e2e/admonition.spec.ts",
        test: ADMONITION_TYPES,
        asserts: 'await expect(noteOf(page, "an_info")).toHaveAccessibleName("Info")',
      },
      {
        file: "e2e/admonition.spec.ts",
        test: "types: closing or confirming fades the whole note off the page, until the runbook opens again",
        asserts: 'await expect(warning).toHaveCSS("transition-duration", "1s")',
      },
      CHECKS_CONSOLE,
    ],
  },
  "web/e2e/chapters.spec.ts": {
    covers: [
      {
        file: "e2e/chapter.spec.ts",
        test: CHAPTERS,
        asserts: 'await expect(bar).toContainText("Chapter 1 of 3 · Set up")',
      },
      { file: "e2e/chapter.spec.ts", test: CHAPTERS, asserts: "await expectCleanRunbook(page)" },
      CHECKS_CONSOLE,
    ],
    uncovered: [
      { what: "the Verify chapter's Finish having a title", change: "requiredTitle" },
      {
        what: 'deploy-env\'s chip showing "/tmp/hello-world" before Run (:47)',
        row: ROWS.commandScript,
      },
      {
        left: "a Finish counted as a chapter step: Verify was 0/2, and blocks/chapter/testdata/chapters swaps its Finish for an Admonition, 0/1",
        cites: [{ file: "e2e/chapter.spec.ts", test: CHAPTERS, asserts: "/Verify\\s*0\\/1/," }],
      },
    ],
  },
  "web/e2e/instruction-mode.spec.ts": {
    covers: [
      {
        file: "e2e/block-frame.spec.ts",
        test: INSTRUCTION_MODE,
        asserts: 'await expect(block.getByText("Run this command:")).toBeVisible()',
      },
      {
        file: "e2e/command.spec.ts",
        test: COMMAND_END_TO_END,
        asserts: 'await expect(fails.getByRole("button", { name: "Run" })).toBeVisible()',
      },
    ],
    uncovered: [
      { what: "Mark step as done, and data-completed (:38-41)", row: ROWS.markDone },
      {
        left: "no banner while the mode is off, and the menu's Instruction mode toggle: block-frame.spec.ts sets the setting",
        cites: [
          {
            file: "e2e/block-frame.spec.ts",
            test: INSTRUCTION_MODE,
            asserts:
              'const { page } = await launch({ args: [runbook("walk")], settings: { instructionMode: true } })',
          },
        ],
      },
    ],
  },
  "web/e2e/prerequisites.spec.ts": {
    covers: [
      {
        file: "e2e/prerequisites.spec.ts",
        test: PREREQUISITES_UNTRUSTED,
        asserts: "await expect(list.locator('[data-testid^=\"tool-\"]')).toHaveCount(5)",
      },
      {
        file: "e2e/prerequisites.spec.ts",
        test: PREREQUISITES_END_TO_END,
        asserts: 'await expect(outputs.locator("dd").nth(4)).toHaveText("1.2.3")',
      },
      CHECKS_CONSOLE,
    ],
    uncovered: [
      {
        left: "one block going from fail through Check again to warn, its height and each tool's place kept on every change between (a MutationObserver, :20, :34-35, :57-80): prerequisites.spec.ts compares the Tools list's place before and after one failed run, and the block shows Outputs after a run, so its height is not kept",
        cites: [
          {
            file: "e2e/prerequisites.spec.ts",
            test: PREREQUISITES_END_TO_END,
            asserts: "expect(await layout()).toEqual(listBefore)",
          },
          {
            file: "e2e/prerequisites.spec.ts",
            test: PREREQUISITES_END_TO_END,
            asserts: 'await expect(outputs.locator("dd").nth(4)).toHaveText("1.2.3")',
          },
        ],
      },
    ],
  },
  "web/e2e/resize-runbook.spec.ts": {
    covers: [
      {
        file: "e2e/resize-runbook.spec.ts",
        test: "drags the runbook's width beside the files workspace",
        asserts: "await expect.poll(width).toBe(400)",
      },
    ],
  },
  "web/e2e/script-env.spec.ts": {
    covers: [
      {
        file: "e2e/script-env.spec.ts",
        test: "waits for the output it reads, then gets it as data, and only that block does",
        asserts: 'await expect(fetch.locator(".block-status")).toHaveText("Done")',
      },
    ],
    uncovered: [
      {
        left: "a Check's chip naming the output it waits for (:21-23, :48-49), which the index holds for Command only (ROWS.commandScript); typing a value in its place, data-state entered, the run printing it, Reset, and the field for a long title scrolling inside the block (:26-58): the engine keeps no value entered for an output",
      },
      { left: NO_CONSOLE_CHECK, cites: [READS_CONSOLE] },
    ],
  },
  "web/e2e/template-defaults.spec.ts": {
    covers: [
      {
        file: "e2e/template-defaults.spec.ts",
        test: "show what they come to and what they wait for, follow the values they use, and clear for a value of the person's own",
        asserts: 'await expect(serviceName).toHaveText("web-service")',
      },
    ],
    uncovered: [
      {
        what: "the default's chips, a value typed in place of one, and its Reset (:17-32, :35-46): the window draws what the default comes to as one value (linkedValue.tsx)",
        row: ROWS.resolvedValues,
      },
      { left: NO_CONSOLE_CHECK, cites: [READS_CONSOLE] },
    ],
  },
  "web/e2e/test-sample-runbooks.spec.ts": {
    covers: [
      {
        file: "e2e/inputs.spec.ts",
        test: "all-types: a control for each type, with its default and description; an empty map says it has no entries; the sensitive field is a password box",
        asserts:
          'await expect(form.getByRole("textbox", { name: "Plain String" })).toHaveValue("hello world")',
      },
      {
        file: "e2e/prerequisites.spec.ts",
        test: PREREQUISITES_UNTRUSTED,
        asserts: 'await expect(prompt.getByRole("listitem")).toHaveText([',
      },
      READS_CONSOLE,
      DRAWS_CLEAN,
    ],
    uncovered: [
      {
        left: "opening demo1, demo2, demo3, markdown-only-full, homepage-demo and next-app with no errors (:55, :89, :213, :307, :468, :545): no spec in e2e/ opens them; resize-runbook.spec.ts opens my-first-runbook and finds it drawn clean, but reads the console only after the window first draws and checks none of its title or blocks (:378)",
        cites: [READS_CONSOLE, DRAWS_CLEAN],
      },
      {
        left: "the files each generates, in the files panel: demo2's large form, demo3's template, my-first-runbook, next-app's welcome-card (:144, :276, :434, :618)",
      },
      {
        left: "dual-clone's overwrite dialog, Delete & Clone and Cancel (:686): the rebuilt GitClone refuses and offers Replace Existing",
        cites: [
          {
            file: "e2e/git-clone.spec.ts",
            test: GIT_CLONE_END_TO_END,
            asserts:
              '"is already there. Set Replace Existing to delete it and clone in its place, or set Local Path to another folder.",',
          },
        ],
      },
      { what: "dual-clone's cd-subdir no longer moving verify-cwd", change: "cd" },
    ],
  },
  "electron/e2e/files-panel.spec.ts": {
    covers: [
      {
        file: "e2e/files-panel.spec.ts",
        test: "generated files appear in the tree as blocks write them, and match the folder on disk",
        asserts: "expect(filesOnDisk(outputDir)).toEqual(Object.keys(expected).sort())",
      },
      {
        file: "e2e/files-panel.spec.ts",
        test: "a changed repository file opens to its diff against the committed version",
        asserts:
          'await expect(diff.getByRole("row").filter({ hasText: "eu-west-1" })).toBeVisible()',
      },
      {
        file: "e2e/files-panel.spec.ts",
        test: "the changed files view lists each added, modified and deleted file, and nothing else",
        asserts:
          'await expect(page.getByRole("treeitem")).toHaveText(["added.txt", "main.tf", "old.txt"])',
      },
      {
        file: "e2e/files-panel.spec.ts",
        test: "a registered repository shows in the panel, and the panel switches between it and the generated files",
        asserts:
          'await expect(panelText(page, "3 files generated")).toBeVisible({ timeout: 20_000 })',
      },
      {
        file: "e2e/files-panel.spec.ts",
        test: "generated files changed since the user reviewed them are marked until reviewed",
        asserts: 'await expect(generatedFile(page, "README.md")).toContainText("Modified +1 -1")',
      },
      {
        file: "e2e/files-panel.spec.ts",
        test: "scrolling down past a changed generated file reviews it",
        asserts: 'await expect(treeItem(page, "README.md")).toHaveAccessibleDescription("")',
      },
      {
        file: "e2e/files-panel.spec.ts",
        test: "the divider between the runbook and the panel drags, keeps its place across a relaunch, and resets on double-click",
        asserts: "expect(WINDOW_WIDTH - (box.x + box.width)).toBeGreaterThanOrEqual(400)",
      },
      {
        file: "e2e/clipboard.spec.ts",
        test: "a click on the Files panel's Copy full path puts the generated folder's path on the clipboard",
        asserts: 'await expect.poll(readClipboard).not.toBe("")',
      },
    ],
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
    ],
  },
  "electron/e2e/system.spec.ts": {
    covers: [
      {
        file: "e2e/system.spec.ts",
        test: "a desktop launch gives scripts the variables and PATH of the user's login shell profile",
        asserts: 'expect(fs.readFileSync(observed, "utf8").trimEnd().split("\\n")).toEqual([',
      },
      {
        file: "e2e/system.spec.ts",
        test: INSTALL,
        asserts: "expect(launcherSnapshot()).toEqual(before)",
      },
      {
        file: "e2e/system.spec.ts",
        test: "File > Open from URL…, Switch Session… and Rename Session… open what they name",
        asserts: 'await expect(page.getByRole("textbox", { name: "Session name" })).toBeFocused()',
      },
      {
        file: "e2e/system.spec.ts",
        test: "File > Open Runbook… opens the chosen runbook, View > Reload keeps it, and File > Close Runbook closes it",
        asserts: 'await expectRunbook(page, "Second runbook")',
      },
    ],
    uncovered: [
      {
        left: "the welcome button's reason in the window, as an alert (:231): the rebuilt button says it in main's error box, a behaviour change CHANGES doesn't name",
        cites: [
          {
            file: "e2e/system.spec.ts",
            test: INSTALL,
            asserts:
              '.toEqual([{ kind: "error", text: expect.stringContaining("development build") }])',
          },
        ],
      },
    ],
  },
}

type Counterparts = { readonly [spec: string]: Counterpart }

/** A credit or citation, with the old spec it is for. */
interface SpecProof {
  readonly spec: string
  readonly proof: Proof
}

/**
 * What the gate finds: the old specs with no counterpart in e2e/, each
 * thing left, and each credit or citation that no longer holds, by spec.
 */
export interface Verdict {
  readonly withoutCounterpart: ReadonlyArray<string>
  readonly left: ReadonlyArray<{ readonly spec: string; readonly left: string }>
  readonly stale: ReadonlyArray<SpecProof>
}

export function verdictOf(map: Counterparts, textOf: (file: string) => string): Verdict {
  const entries = Object.entries(map)
  return {
    withoutCounterpart: entries
      .filter(([, { covers }]) => covers.length === 0)
      .map(([spec]) => spec),
    left: entries.flatMap(([spec, { uncovered = [] }]) =>
      uncovered.flatMap((item) => ("left" in item ? [{ spec, left: item.left }] : [])),
    ),
    stale: proofsOf(map).filter(({ proof }) => !proofHolds(proof, textOf)),
  }
}

/** Every item the map types, with its spec. */
export const itemsOf = (map: Counterparts) =>
  Object.entries(map).flatMap(([spec, { uncovered = [] }]) =>
    uncovered.map((item) => ({ spec, item })),
  )

/** Every credit, then every citation, with its spec. */
export const proofsOf = (map: Counterparts): ReadonlyArray<SpecProof> =>
  Object.entries(map).flatMap(([spec, { covers, uncovered = [] }]) =>
    [...covers, ...uncovered.flatMap(({ cites = [] }) => cites)].map((proof) => ({ spec, proof })),
  )

function main(): number {
  const textOf = (file: string) => {
    const full = path.join(ROOT, file)
    return existsSync(full) ? readFileSync(full, "utf8") : ""
  }
  const verdict = verdictOf(E2E_COUNTERPARTS, textOf)
  const items = itemsOf(E2E_COUNTERPARTS).map(({ item }) => item)
  for (const spec of verdict.withoutCounterpart) console.log(`NO COUNTERPART ${spec}`)
  for (const { spec, left } of verdict.left) console.log(`LEFT ${spec}: ${left}`)
  for (const { spec, proof } of verdict.stale)
    console.log(
      `STALE ${spec}: ${proof.file}'s "${proof.test}" is gone, or no longer asserts \`${proof.asserts}\``,
    )
  const total = Object.keys(E2E_COUNTERPARTS).length
  const rows = items.filter((item) => "row" in item).length
  const changes = items.filter((item) => "change" in item).length
  const proofs = proofsOf(E2E_COUNTERPARTS).length
  console.log(
    `${total} old e2e specs: ${total - verdict.withoutCounterpart.length} have a counterpart in e2e/, ${verdict.withoutCounterpart.length} have none; of what they test that e2e/ doesn't, ${verdict.left.length} left, ${rows} held by an index row, ${changes} changed on purpose; ${verdict.stale.length} of ${proofs} credits and citations stale.`,
  )
  return verdict.withoutCounterpart.length === 0 &&
    verdict.left.length === 0 &&
    verdict.stale.length === 0
    ? 0
    : 1
}

if (import.meta.main) process.exitCode = main()
