/**
 * The baseline gate's e2e specs: for each of the old app's specs the
 * baseline names (`E2E_SPECS`, and step 0's two), the tests in e2e/ that
 * test what it tests, and each thing it tests that none of them does:
 *
 *   just gate-e2e-specs   (bun baseline/gate/e2eSpecs.ts)
 *
 * A credit is a `Proof`, as fakes.ts's guards have: a test in e2e/ by its
 * title, and one assertion of its body that asserts what the old spec did,
 * as whole lines of code: `expect(`, `expect.poll(` or a call of a helper
 * of fixtures.ts's that ASSERTION_HELPERS allows, that the test makes
 * once, and the test not skipped, marked to fail or left unrun by a test
 * focused with `only`. An item that says what
 * a test in e2e/ does cites it the same way, not by a line number. Each
 * thing no test covers is one of three (`Uncovered`): a behaviour the
 * rebuild changes on purpose, which CHANGES names; work still owed, said
 * in a sentence; or left, which nothing covers and nothing owes. The gate
 * exits 1, naming each, while a spec has no counterpart in e2e/, anything
 * is left, or a credit or citation is stale (`faultOf`): it is no
 * assertion, its file can't be read as code, or its test is gone, no
 * longer makes it, makes it twice, or is skipped or left unrun.
 * e2eSpecs.test.ts checks, with the unit tests, that the map names every
 * spec of the baseline's and only those, that each credit and citation
 * holds, in a spec `just test-e2e` runs.
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { E2E_SPECS, STEP_0_E2E_SPECS } from "../baseline.ts"
import type { BehaviourChange } from "../behaviour-changes.ts"
import {
  ASSERTION_HELPERS,
  assertionCallOf,
  caseIn,
  codeOf,
  faultsOf,
  linesAt,
  type Proof,
  spanOf,
  unrunOf,
} from "./fakes.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const E2E = path.join(ROOT, "e2e")

/** One of the old app's specs the baseline names. */
export type OldSpec = (typeof E2E_SPECS)[number] | (typeof STEP_0_E2E_SPECS)[number]

/** The three things an old spec's test can be that no test in e2e/ does as it did. */
type UncoveredKind =
  /** A behaviour the rebuild changes on purpose, as CHANGES names it. */
  | { readonly what: string; readonly change: BehaviourChange }
  /** Work still owed, said in a sentence. */
  | { readonly what: string; readonly owed: string }
  /** Nothing in e2e/ covers it, and nothing owes it. */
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

/** e2e/script-env.spec.ts's test of an output entered by hand in place of the chip. */
const ENTERED_BY_HAND = "runs with an output entered by hand, then goes back to the output"

/**
 * The check of the errors the app's page logs, which fixtures.ts's
 * teardown makes after every test in e2e/, against the errors the test
 * names (`consoleErrors`), none unless it sets them. A teardown has no
 * line in a test to credit, so this credits clean-checks.spec.ts's test
 * that the launch hears, as the check counts them, a console error and an
 * uncaught exception from the app's page. Its two tests that the check
 * then fails a test (`test.fail()`) are left uncredited: a credit names
 * what a test asserts, and theirs is only that the test fails.
 */
const CHECKS_CONSOLE: Proof = {
  file: "e2e/clean-checks.spec.ts",
  test: "passes a console error and an uncaught exception the test names",
  asserts: 'expect(errors().map((e) => e.kind)).toEqual(["console", "uncaught"])',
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
const LOCAL_GUEST =
  "a local page's guest gets its relay and nothing else: no bridge and no Node, and a window.open opens nothing, in the app or the browser"
const LOCAL_STORAGE =
  "each runbook's local pages keep their storage apart from another runbook's, and across a relaunch"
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
  "runs end-to-end's clones with Clone, and its local checkout with Use This Repo: a clone, a block in it, a sparse clone, a local checkout and a failed clone"
const GIT_CLONE_EXISTING_FOLDER =
  "runs existing-folder: a clone into its folder already there asks first; Cancel leaves the folder, Use existing keeps its marker file and gives the outputs, and Delete & Clone clones fresh"
const SESSION_HISTORY =
  "shows the blocks as they were left on the next launch, and starts them over after a reset"
const THEME_DARK =
  "Dark draws dark, is kept in the settings file and main's native theme across a reload, and Light draws light"
const CHAPTERS =
  "chapters: one chapter at a time, with the chapter bar, Contents and links, whose blocks use each other's outputs"
/** e2e/block-frame.spec.ts's test of Mark as done. */
const MARK_DONE =
  "marks a step done in instruction mode from its corner: the block turns green and counts as done, until the mark comes off"
const INSTRUCTION_MODE =
  "shows a Command's command to copy in instruction mode, says the mode is on, and offers no Run"
const PREREQUISITES_END_TO_END =
  "runs end-to-end's checks with Check the tools: a tool not yet installed, then found once installed, a warning that gives its outputs, and a tool that doesn't run"
const PREREQUISITES_UNTRUSTED =
  "shows what each check runs before it is trusted: the trust prompt names it, and its view lists its tools and their version commands"
const INSTALL =
  "every way to install it explains that a development build can't, and nothing is written"
const OPEN_RUNBOOK =
  "File > Open Runbook… opens the chosen runbook, View > Reload keeps it, and File > Close Runbook closes it"
const CANCELLED_RERUN =
  "a block waits while the block whose output it reads runs again, and its Cancel for that block leaves that block Cancelled, with the earlier run's output, which it reads"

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
      {
        file: "e2e/agent-access.spec.ts",
        test: AGENT_RUN,
        asserts: "await expect(enabled).not.toBeChecked()",
      },
    ],
    uncovered: [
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
            asserts: [
              "await expect",
              '.poll(async () => (await call("run_block", { session, block: "config" })).reason)',
              '.toMatchObject({ _tag: "NeedsReview", form: "config", unreviewed: ["Name"] })',
            ].join("\n"),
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
        test: "the menu item opens and closes it, and Escape closes it",
        asserts: 'await expect(palette(page), "closed by the menu item").toBeHidden()',
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "Cmd/Ctrl+K opens and closes it",
        asserts: "await expect(palette(page)).toBeHidden()",
      },
      {
        file: "e2e/command-palette.spec.ts",
        test: "the Header menu's Command Palette… item opens it with focus",
        asserts: 'await expect(palette(page).getByRole("combobox")).toBeFocused()',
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
        test: "stops one running block with its Stop, and the other keeps running",
        asserts: 'await expect(status(stopped), "stopped by its Stop").toHaveText("Cancelled")',
      },
      {
        file: "e2e/concurrent-runs.spec.ts",
        test: "stops one running block with its Stop, and the other keeps running",
        asserts: 'await expect(survivor).toHaveAttribute("data-outcome", "success")',
      },
      {
        file: "e2e/concurrent-runs.spec.ts",
        test: CANCELLED_RERUN,
        asserts:
          'await expect(waiting(consumer)).toHaveText(["producer to run successfully Cancel producer"])',
      },
      {
        file: "e2e/concurrent-runs.spec.ts",
        test: CANCELLED_RERUN,
        asserts: [
          "await expect(status(producer)).toHaveText(",
          '"Cancelled. Blocks that read this one still use its earlier outputs, and the cancelled run may have changed things.",',
          ")",
        ].join("\n"),
      },
      {
        file: "e2e/concurrent-runs.spec.ts",
        test: CANCELLED_RERUN,
        asserts:
          'await expect(consumer.getByLabel("Log output", { exact: true })).toHaveText("read run 1\\n")',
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
        asserts:
          'await expect(shown.getByText(CA_NAME), "listed once its file is removed").toBeVisible()',
      },
    ],
  },
  "electron/e2e/electron.spec.ts": {
    covers: [
      {
        file: "e2e/window.spec.ts",
        test: "shows the renderer's page",
        asserts: 'await expect(page).toHaveTitle("Gruntwork Runbooks")',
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
            asserts: [
              'await expect(consume.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([',
              '"eu-west-2/us-east-1",',
              "])",
            ].join("\n"),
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
        asserts: 'expect(await highlightSize("runbooks-find-match")).toBe(3)',
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "reopens with the last query and reports no results",
        asserts: 'await expect(input, "the last query, on reopening").toHaveValue("needle")',
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "starts at the first match in view and scrolls each match into view",
        asserts: 'await expect(status).toHaveText("2 of 4")',
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "starts at the first match in view and scrolls each match into view",
        asserts:
          "await expect.poll(currentMatchInView, { message: `match ${current} in view` }).toBe(true)",
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "searches maximized logs with Find…, where Escape closes the search first",
        asserts: 'await expect(dialog.getByRole("search")).toBeHidden()',
      },
      {
        file: "e2e/find-in-page.spec.ts",
        test: "searches maximized logs with Find…, where Escape closes the search first",
        asserts: "await expect(dialog).toBeVisible()",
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
        asserts: 'await expect.poll(sent).toBe(\'{"environment":"staging","token":"<redacted>"}\')',
      },
      {
        file: "e2e/iframe.spec.ts",
        test: PICKER,
        asserts: [
          "await expect",
          '.poll(sent, { message: "the values again, once they change" })',
          '.toBe(\'{"environment":"production","token":"<redacted>"}\')',
        ].join("\n"),
      },
      {
        file: "e2e/iframe.spec.ts",
        test: PICKER,
        asserts: 'await expect(show).toContainText("Deploying to eu-west-1, zone b")',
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
        test: LOCAL_GUEST,
        asserts: "expect(await inGuest(app, relay, globals)).toEqual([",
      },
      {
        file: "e2e/embeds.spec.ts",
        test: LOCAL_GUEST,
        asserts: 'expect(await inGuest(app, relay, added)).toEqual(["got", "post"])',
      },
      {
        file: "e2e/embeds.spec.ts",
        test: LOCAL_GUEST,
        asserts: "expect(await guestsOf(app)).toMatchObject([localGuest, localGuest])",
      },
      {
        file: "e2e/embeds.spec.ts",
        test: LOCAL_GUEST,
        asserts: "expect(await opened()).toEqual([])",
      },
      {
        file: "e2e/embeds.spec.ts",
        test: LOCAL_STORAGE,
        asserts: 'expect(await seen("other")).toBe("nothing")',
      },
      {
        file: "e2e/embeds.spec.ts",
        test: LOCAL_STORAGE,
        asserts: 'expect(await seen("runbook")).toBe("saved by runbook")',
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
      {
        file: "e2e/window.spec.ts",
        test: "denies the page every permission it asks for",
        asserts: 'expect(devices).toEqual({ microphone: "denied", camera: "denied" })',
      },
      {
        file: "e2e/iframe.spec.ts",
        test: "a long host loses its start in the title bar, so its end, which names the site, stays in view",
        asserts: "expect(inView).toEqual({ first: false, last: true })",
      },
      {
        file: "e2e/embeds.spec.ts",
        test: "a page on localhost loads in the web partition, which can't load a stylesheet of the runbook's that the local partition loads",
        asserts:
          'await expect.poll(() => inGuest(app, localhost, "document.title").catch(() => "")).toBe("ran")',
      },
      {
        file: "e2e/embeds.spec.ts",
        test: "a page on localhost loads in the web partition, which can't load a stylesheet of the runbook's that the local partition loads",
        asserts: "expect(await stylesheetLoads(app, localhost, stylesheet)).toBe(false)",
      },
      {
        file: "e2e/embeds.spec.ts",
        test: "a click on a guest moves the keyboard focus out of the window and into it",
        asserts:
          'await expect.poll(focus, { timeout: 1_000 }).toEqual({ focused: "A site", inWindow: false })',
      },
    ],
    uncovered: [
      {
        what: "one storage for a runbook's local pages across its sessions (:350 checks a relaunch, which resumes the session): a new session of the rebuilt runbook starts them empty",
        change: "pageStoragePerSession",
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
        asserts: 'await expect(keys.getByText("AWS Authentication (Optional)")).toBeVisible()',
      },
      {
        file: "e2e/aws-auth.spec.ts",
        test: AWS_SIGN_IN,
        asserts:
          'await expect(keys.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)',
      },
      {
        file: "e2e/check.spec.ts",
        test: "runs end-to-end's checks with Check: a pass, a warning that gives its output and says its warnMessage, and a fail",
        asserts: 'await expect(tools).toHaveAttribute("data-outcome", "success")',
      },
      {
        file: "e2e/command.spec.ts",
        test: COMMAND_END_TO_END,
        asserts: [
          'await expect(setup.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([',
          '"us-east-1",',
          "])",
        ].join("\n"),
      },
      {
        file: "e2e/dir-picker.spec.ts",
        test: "root-dir: the dropdowns pick the Path, Submit gives PATH to the block that reads it, and Select takes PATH back",
        asserts:
          'await expect(target.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)',
      },
      {
        file: "e2e/git-auth.spec.ts",
        test: "detect: tokens in the environment sign in the blocks that pin their provider, a block source is waited for, and each run gets its own block's token, which is in no message, page, output or file",
        asserts: 'await expect(github.getByText("Signed in.")).toBeVisible()',
      },
      {
        file: "e2e/git-clone.spec.ts",
        test: GIT_CLONE_END_TO_END,
        asserts: [
          'await expect(clone.getByLabel("Log output", { exact: true })).toContainText(',
          '"Clone complete: 3 files.",',
          ")",
        ].join("\n"),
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
          'await expect(key.locator(".block-title")).toHaveText("Google Cloud Authentication (Optional)")',
      },
      {
        file: "e2e/google-auth.spec.ts",
        test: GOOGLE_SIGN_IN,
        asserts:
          'await expect(key.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)',
      },
      {
        file: "e2e/inputs.spec.ts",
        test: "end-to-end: the form in its order, Name's required error once the person leaves it, a Submit Name holds sends nothing, then Submit; deploy reads it, greet its own form",
        asserts:
          'await expect(config.locator(".form-label")).toHaveText(["Name*", "Region", "Count"])',
      },
      {
        file: "e2e/runbook.spec.ts",
        test: "shows its name in the title bar, headings, a list, a code block, a link and a block's frame",
        asserts: 'await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")',
      },
      {
        file: "e2e/template-inline.spec.ts",
        test: TEMPLATE_INLINE_GENERATE,
        asserts:
          'await expect(shown.getByLabel("File text", { exact: true })).toContainText("SERVICE_NAME=api")',
      },
      {
        file: "e2e/template.spec.ts",
        test: "shows the template's variables as its form, and renders them into the generated folder on Generate, not before",
        asserts:
          'await expect(vpc.getByRole("textbox", { name: "Cidr Block" })).toHaveValue("10.0.0.0/16")',
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "opens clean but for its three *AuthId warnings and its clone's gitAuthId one, with its emphasis, strikethrough and table, and all 39 block ids at once",
        asserts: "await expectCleanRunbook(page, { warnings: WARNINGS, ...FIRST_DRAW })",
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "opens clean but for its three *AuthId warnings and its clone's gitAuthId one, with its emphasis, strikethrough and table, and all 39 block ids at once",
        asserts:
          'await expect(formatting.locator("em")).toHaveText(["italic text", "bold italic"])',
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "opens clean but for its three *AuthId warnings and its clone's gitAuthId one, with its emphasis, strikethrough and table, and all 39 block ids at once",
        asserts: 'await expect(formatting.locator("del")).toHaveText(["strikethrough"])',
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "opens clean but for its three *AuthId warnings and its clone's gitAuthId one, with its emphasis, strikethrough and table, and all 39 block ids at once",
        asserts:
          'await expect(table.getByRole("columnheader")).toHaveText(["Feature", "Status", "Notes"])',
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "opens clean but for its three *AuthId warnings and its clone's gitAuthId one, with its emphasis, strikethrough and table, and all 39 block ids at once",
        asserts: [
          "await expect",
          ".poll(",
          "() =>",
          "page",
          ".locator(\"section[id^='runbook-block-']\")",
          ".evaluateAll((frames) => frames.map((frame) => frame.id)),",
          "FIRST_DRAW,",
          ")",
          ".toEqual(BLOCK_IDS.map((id) => `runbook-block-${blockId(id)}`))",
        ].join("\n"),
      },
      CHECKS_CONSOLE,
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "trusted: expr-test's and expr-check's titles follow all-types' Submit, an inline and a script Command run, check-with-inputs checks its form's value, and users-list and teams-list render list-complex-data's JSON",
        asserts: 'await expect(exprTest.locator(".block-title")).toHaveText("Deploy to prod")',
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "trusted: expr-test's and expr-check's titles follow all-types' Submit, an inline and a script Command run, check-with-inputs checks its form's value, and users-list and teams-list render list-complex-data's JSON",
        asserts:
          'await expect(exprCheck.locator(".block-title")).toHaveText("Validate prod environment")',
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "trusted: expr-test's and expr-check's titles follow all-types' Submit, an inline and a script Command run, check-with-inputs checks its form's value, and users-list and teams-list render list-complex-data's JSON",
        asserts:
          'await expect(inline.locator(".block-status")).toHaveText("Inline command succeeded!")',
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "trusted: expr-test's and expr-check's titles follow all-types' Submit, an inline and a script Command run, check-with-inputs checks its form's value, and users-list and teams-list render list-complex-data's JSON",
        asserts: [
          'await expect(setup.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([',
          '"123456789012",',
          '"us-west-2",',
          '"kitchen-sink",',
          "])",
        ].join("\n"),
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "trusted: expr-test's and expr-check's titles follow all-types' Submit, an inline and a script Command run, check-with-inputs checks its form's value, and users-list and teams-list render list-complex-data's JSON",
        asserts:
          'await expect(check.locator(".block-status")).toHaveText("Version 1.0.0 looks good!")',
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "trusted: expr-test's and expr-check's titles follow all-types' Submit, an inline and a script Command run, check-with-inputs checks its form's value, and users-list and teams-list render list-complex-data's JSON",
        asserts: [
          "await expect(lines(users)).toHaveText([",
          '"=== Organization Users ===",',
          '"- alice",',
          '"- bob",',
          '"- charlie",',
          '"",',
          "])",
        ].join("\n"),
      },
      {
        file: "e2e/kitchen-sink.spec.ts",
        test: "trusted: expr-test's and expr-check's titles follow all-types' Submit, an inline and a script Command run, check-with-inputs checks its form's value, and users-list and teams-list render list-complex-data's JSON",
        asserts: 'await expect(teams.locator(".truncate")).toHaveText("teams.yaml")',
      },
    ],
    uncovered: [
      {
        what: "the issues banner showing no issue (:580): clone-test, a GitClone with no gitAuthId in a runbook with one git credential block, now warns",
        change: "unnamedGitCredential",
        cites: [
          {
            file: "e2e/kitchen-sink.spec.ts",
            test: "opens clean but for its three *AuthId warnings and its clone's gitAuthId one, with its emphasis, strikethrough and table, and all 39 block ids at once",
            asserts: "await expectCleanRunbook(page, { warnings: WARNINGS, ...FIRST_DRAW })",
          },
        ],
      },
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
      {
        file: "e2e/long-paths.spec.ts",
        test: "stay inside their blocks in a 1024px window, identifiers in a table on one line, and the pane never scrolls sideways",
        asserts: "expect(frames).toBeGreaterThanOrEqual(BLOCKS)",
      },
      {
        file: "e2e/long-paths.spec.ts",
        test: "stay inside their blocks in a 1024px window, identifiers in a table on one line, and the pane never scrolls sideways",
        asserts: "expect(overflows).toEqual([])",
      },
      {
        file: "e2e/long-paths.spec.ts",
        test: "stay inside their blocks in a 1024px window, identifiers in a table on one line, and the pane never scrolls sideways",
        asserts:
          "expect(await code.evaluate((element) => element.getClientRects().length), id).toBe(1)",
      },
      {
        file: "e2e/long-paths.spec.ts",
        test: "stay inside their blocks in a 1024px window, identifiers in a table on one line, and the pane never scrolls sideways",
        asserts: "expect(pane.scroll).toBe(pane.client)",
      },
      // The command box clear of the block id label (:295).
      {
        file: "e2e/long-paths.spec.ts",
        test: "stay inside their blocks in a 1024px window, identifiers in a table on one line, and the pane never scrolls sideways",
        asserts: "expect(below || beside, id).toBe(true)",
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
      {
        file: "e2e/runbook-scrollbar.spec.ts",
        test: "sits against the divider with the files shown, in the theme picked from the Menu, and the box keeps its shape dragged to its narrowest",
        asserts: "expect(Math.abs(m.scrollbarRight - divider), at).toBeLessThanOrEqual(1)",
      },
      {
        file: "e2e/runbook-scrollbar.spec.ts",
        test: "sits against the divider with the files shown, in the theme picked from the Menu, and the box keeps its shape dragged to its narrowest",
        asserts: 'expect(m.colorScheme, at).toBe(theme === "Dark" ? "dark" : "normal")',
      },
      {
        file: "e2e/runbook-scrollbar.spec.ts",
        test: "sits against the divider with the files shown, in the theme picked from the Menu, and the box keeps its shape dragged to its narrowest",
        asserts: "await expect.poll(async () => (await pane.boundingBox())?.width).toBe(400)",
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
        asserts: [
          "await expect(",
          'block.getByRole("region", { name: "This block\'s repository is gone" }),',
          ").toBeVisible({",
        ].join("\n"),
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
        test: "writes nothing when a session it generated in comes back",
        asserts: 'await expect(vpc).toHaveAttribute("data-status", "Done")',
      },
      {
        file: "e2e/launch.spec.ts",
        test: "again with a runbook's path, from another folder, shows that runbook in the first window",
        asserts: 'await expect(page.getByTestId("runbook-name")).toHaveText("end-to-end")',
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
        what: "the window's title as the session's name and the app's (:205, :303), now with the runbook's name between them",
        change: "windowTitle",
        cites: [
          {
            file: "e2e/sessions.spec.ts",
            test: "renames the session from the title bar, and keeps the name and the directory on the next launch",
            asserts:
              'await expect(first.page).toHaveTitle("prod-deploy - runbook - Gruntwork Runbooks")',
          },
        ],
      },
      {
        what: "after a relaunch, the submitted form offering no Submit (:370-372): the rebuilt form shows Undo Submit, and keeps Submit beside it",
        change: "submitStays",
        cites: [
          {
            file: "e2e/sessions.spec.ts",
            test: SESSION_HISTORY,
            asserts:
              'await expect(config.getByRole("button", { name: "Undo Submit" })).toBeVisible()',
          },
          {
            file: "e2e/sessions.spec.ts",
            test: SESSION_HISTORY,
            asserts:
              'await expect(config.getByRole("button", { name: "Submit", exact: true })).toBeVisible()',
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
        what: "where the choice is kept, which the old spec reads from localStorage's runbooks-theme and main's theme.json (:65, :76, :97-98): the rebuild keeps it in settings.json",
        change: "themeInSettings",
        cites: [
          {
            file: "e2e/theme.spec.ts",
            test: THEME_DARK,
            asserts: 'await expect.poll(() => savedTheme(userDataDir)).toBe("dark")',
          },
          {
            file: "e2e/theme.spec.ts",
            test: THEME_DARK,
            asserts: 'expect(fs.existsSync(path.join(userDataDir, "theme.json"))).toBe(false)',
          },
          {
            file: "e2e/theme.spec.ts",
            test: THEME_DARK,
            asserts:
              'expect(await page.evaluate(() => localStorage.getItem("runbooks-theme"))).toBeNull()',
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
      {
        file: "e2e/git-auth.spec.ts",
        test: "other instance: a host typed under Other instance… is refused at its field when it isn't one, and signed in to with the token typed, the one request it gets, and the run that names the block gets that host",
        asserts:
          'await expect(picker.locator("option")).toHaveText(["github.com", "Other instance…"])',
      },
      {
        file: "e2e/git-auth.spec.ts",
        test: "host picker: GitLabAuth asks for its host above its tabs, with where each was found; Reload lists a host glab's configuration gains; an http:// Instance URL is refused at its field; the host picked is signed in to",
        asserts: "await expect(instance).toBeFocused()",
      },
      {
        file: "e2e/system-trust.spec.ts",
        test: "trusts Node's own roots and the OS trust store from start, and finds certificates in the store where this machine's Node does",
        asserts: "expect(main.system).toBeGreaterThanOrEqual(Math.min(found, 1))",
      },
      {
        file: "e2e/system-trust.spec.ts",
        test: "trusts Node's own roots and the OS trust store from start, and finds certificates in the store where this machine's Node does",
        asserts: "expect(main.untrusted).toEqual({ system: 0, bundled: 0 })",
      },
      {
        file: "e2e/git-auth.spec.ts",
        test: "glab: a self-hosted GitLab glab is logged into is found, with where it was found, and signing in another way lists glab's hosts after gitlab.com",
        asserts:
          'await expect(gitlab.getByText("Found a login in the cli source. Use it?")).toBeVisible()',
      },
      {
        file: "e2e/git-auth.spec.ts",
        test: "glab: a self-hosted GitLab glab is logged into is found, with where it was found, and signing in another way lists glab's hosts after gitlab.com",
        asserts:
          'await expect(hosts.getByRole("button")).toHaveText([\n"gitlab.com (https://gitlab.com)",\n`${forge.host} (${forge.web})`,\n"Other instance…",\n])',
      },
      {
        file: "e2e/git-auth.spec.ts",
        test: "untrusted certificate: glab's GitLab, whose certificate no authority the app trusts signed, is refused with why and what to do, gets nothing, and is signed in to by Check again once the custom CA trusts it",
        asserts:
          "await expect(refused).toContainText(\n`Not signed in: GitLab at ${forge.web}: its certificate isn't signed by an authority Runbooks trusts.`,\n{ timeout: AFTER_STORE_READ },\n)",
      },
      {
        file: "e2e/git-auth.spec.ts",
        test: "untrusted certificate: glab's GitLab, whose certificate no authority the app trusts signed, is refused with why and what to do, gets nothing, and is signed in to by Check again once the custom CA trusts it",
        asserts: 'await expect(gitlab.getByText("Signed in.")).toBeVisible()',
      },
      // :331's Check again, offered beside the hint once nothing is found. The test asserts it is offered, and that the click shows no refusal.
      {
        file: "e2e/check-again.spec.ts",
        test: "a sign-in block that looks in no source offers no Check again, nor Reload, and one that looked and found nothing offers it, and the engine takes it",
        asserts: 'await expect(on.getByRole("button", { name: "Check again" })).toBeVisible()',
      },
    ],
    uncovered: [
      {
        what: "gh's signed-out and install hints (:331, :367), now one hint",
        change: "cliInstallHint",
        cites: [
          {
            file: "e2e/git-auth.spec.ts",
            test: "host picker: GitLabAuth asks for its host above its tabs, with where each was found; Reload lists a host glab's configuration gains; an http:// Instance URL is refused at its field; the host picked is signed in to",
            asserts:
              "await expect(\ngitlab.getByText(\n\"No existing credentials found. Sign in below, set GITLAB_TOKEN, or run 'glab auth login' (install the GitLab CLI first if you don't have it).\",\n),\n).toBeVisible()",
          },
        ],
      },
      { what: "the ca_cert harvest (:192)", change: "caCertHarvest" },
      { what: "the glab probe's degraded auth (:294)", change: "degradedSignIn" },
      { what: "recent hosts kept across a restart (:391)", change: "recentHosts" },
    ],
  },
  "electron/e2e/watch-mode.spec.ts": {
    covers: [
      {
        file: "e2e/watch-mode.spec.ts",
        test: "reloads the runbook and runs the edited command after runbook.mdx changes",
        asserts:
          'await expect(block.getByLabel("Log output", { exact: true })).toHaveText(printed("watch-after"))',
      },
      {
        file: "e2e/watch-mode.spec.ts",
        test: "saving runbook.mdx unchanged after a script edit shows and runs the edited script",
        asserts: 'await expect(code).toHaveText("#!/bin/bash\\necho script-after\\n")',
      },
      {
        file: "e2e/watch-mode.spec.ts",
        test: "with --disable-live-file-reload, saving runbook.mdx unchanged keeps the script as the session read it",
        asserts: [
          'await expect(block.getByLabel("Log output", { exact: true })).toHaveText(',
          'printed("script-before"),',
          ")",
        ].join("\n"),
      },
      {
        file: "e2e/watch-mode.spec.ts",
        test: "with no flags, a runbook saved on disk isn't reloaded: the page and its runs keep the runbook opened",
        asserts: [
          'await expect(block.getByLabel("Log output", { exact: true })).toHaveText(',
          'printed("watch-before"),',
          ")",
        ].join("\n"),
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
            asserts:
              'await expect(block.getByLabel("Log output", { exact: true })).toHaveText(printed("watch-after"))',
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
        asserts: 'await expect(setUp.getByRole("heading", { name: "Name the app" })).toBeVisible()',
      },
      {
        file: "e2e/chapter.spec.ts",
        test: CHAPTERS,
        asserts: 'await expect(page.getByRole("heading", { name: "Deploy the app" })).toBeHidden()',
      },
      { file: "e2e/chapter.spec.ts", test: CHAPTERS, asserts: "await expectCleanRunbook(page)" },
      {
        file: "e2e/chapter.spec.ts",
        test: CHAPTERS,
        asserts: [
          "await expect(await contents(page)).toHaveText([",
          "/Set up\\s*2\\/2/,",
          "/Deploy hello-world\\s*0\\/1/,",
          "/Verify\\s*0\\/2/,",
          "])",
        ].join("\n"),
      },
      // deploy-env's chip showing "/tmp/hello-world" before Run (:47).
      {
        file: "e2e/chapter.spec.ts",
        test: CHAPTERS,
        asserts: [
          "await expect(",
          'frameOf(page, "deploy").getByRole("region", { name: "Environment variables" }).locator("dd"),',
          ').toHaveText(["hello-world", "/tmp/hello-world"])',
        ].join("\n"),
      },
      CHECKS_CONSOLE,
    ],
    uncovered: [{ what: "the Verify chapter's Finish having a title", change: "requiredTitle" }],
  },
  "web/e2e/instruction-mode.spec.ts": {
    covers: [
      {
        file: "e2e/block-frame.spec.ts",
        test: INSTRUCTION_MODE,
        asserts: 'await expect(block.getByText("Run this command:")).toBeVisible()',
      },
      {
        file: "e2e/block-frame.spec.ts",
        test: INSTRUCTION_MODE,
        asserts: 'await expect(block.getByRole("button", { name: "Run" })).toHaveCount(0)',
      },
      {
        file: "e2e/command.spec.ts",
        test: COMMAND_END_TO_END,
        asserts: 'await expect(fails.getByRole("button", { name: "Run" })).toBeVisible()',
      },
      {
        file: "e2e/block-frame.spec.ts",
        test: "turns instruction mode on from the Menu: no banner while it is off, then the banner and a Command's command to copy in place of its Run",
        asserts: "await expect(banner).toHaveCount(0)",
      },
      {
        file: "e2e/block-frame.spec.ts",
        test: "turns instruction mode on from the Menu: no banner while it is off, then the banner and a Command's command to copy in place of its Run",
        asserts: "await expect(banner).toBeVisible()",
      },
      {
        file: "e2e/block-frame.spec.ts",
        test: "turns instruction mode on from the Menu: no banner while it is off, then the banner and a Command's command to copy in place of its Run",
        asserts: "await expect(run).toHaveCount(0)",
      },
      {
        file: "e2e/block-frame.spec.ts",
        test: MARK_DONE,
        asserts: 'await expect(block).toHaveAttribute("data-completed", "true")',
      },
      {
        file: "e2e/block-frame.spec.ts",
        test: MARK_DONE,
        asserts: 'await expect(progress).toHaveAttribute("aria-valuetext", "1 of 1 step done")',
      },
    ],
    uncovered: [
      {
        what: "a mark kept for the runbook across its sessions, in localStorage (:38-41): the rebuilt session holds it, and a new session starts with none",
        change: "markedDonePerSession",
        cites: [
          {
            file: "e2e/finish.spec.ts",
            test: "in instruction mode, keeps a step's mark when the runbook opens again; a Finish marked done finishes the session, with confetti, so the next open is a new one, with no marks",
            asserts: 'await expect(setupAgain).not.toHaveAttribute("data-completed")',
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
      {
        file: "e2e/prerequisites.spec.ts",
        test: "keeps its block's height and each tool's place as one block fails, is checked again and warns",
        asserts: 'await expect(block).toHaveAttribute("data-outcome", "warning")',
      },
      {
        file: "e2e/prerequisites.spec.ts",
        test: "keeps its block's height and each tool's place as one block fails, is checked again and warns",
        asserts: "expect(layouts).toEqual([layouts[0]])",
      },
      CHECKS_CONSOLE,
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
      // A Check's chip naming the output it waits for (:21-23), then showing it (:48-49).
      {
        file: "e2e/script-env.spec.ts",
        test: "waits for the output it reads, then gets it as data, and only that block does",
        asserts:
          'await expect(env.locator("dd")).toHaveText(["fetch_title.title waits for fetch_title"])',
      },
      {
        file: "e2e/script-env.spec.ts",
        test: "waits for the output it reads, then gets it as data, and only that block does",
        asserts: 'await expect(env.locator("dd")).toHaveText([TITLE])',
      },
      // Typing a value in place of the chip, data-state entered (:26-34), the run printing it
      // (:36-38), Reset back to waiting (:40-42), and the field for a long title inside the block (:52-57).
      {
        file: "e2e/script-env.spec.ts",
        test: ENTERED_BY_HAND,
        asserts: 'await expect(field).toHaveAttribute("data-state", "entered")',
      },
      {
        file: "e2e/script-env.spec.ts",
        test: ENTERED_BY_HAND,
        asserts: [
          'await expect(print.getByLabel("Log output", { exact: true })).toContainText(',
          '"Title: Typed by hand",',
          ")",
        ].join("\n"),
      },
      {
        file: "e2e/script-env.spec.ts",
        test: ENTERED_BY_HAND,
        asserts:
          'await expect(env.locator("dd")).toHaveText(["fetch_title.title waits for fetch_title"])',
      },
      {
        file: "e2e/script-env.spec.ts",
        test: ENTERED_BY_HAND,
        asserts:
          "expect(fieldBox.x + fieldBox.width).toBeLessThanOrEqual(printBox.x + printBox.width)",
      },
      CHECKS_CONSOLE,
    ],
    uncovered: [
      {
        what: 'the value typed in that box shows in it, a text box (:33, toHaveValue("Typed by hand")): the rebuilt box is a password box the window gets back empty until fetch_title has run',
        change: "waitingChipMask",
        cites: [
          {
            file: "e2e/script-env.spec.ts",
            test: ENTERED_BY_HAND,
            asserts: 'await expect(field).toHaveAttribute("type", "password")',
          },
          {
            file: "e2e/script-env.spec.ts",
            test: ENTERED_BY_HAND,
            asserts: 'await expect(field).toHaveValue("")',
          },
        ],
      },
    ],
  },
  "web/e2e/template-defaults.spec.ts": {
    covers: [
      {
        file: "e2e/template-defaults.spec.ts",
        test: "show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own",
        asserts: 'await expect(serviceName).toHaveText("web-service")',
      },
      {
        file: "e2e/template-defaults.spec.ts",
        test: "show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own",
        asserts: 'await expect(accountId).toHaveAttribute("data-state", "entered")',
      },
      {
        file: "e2e/template-defaults.spec.ts",
        test: "show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own",
        asserts: "await expect(createAccount).toBeInViewport()",
      },
      {
        file: "e2e/template-defaults.spec.ts",
        test: "show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own",
        asserts: 'await expect(replica).toHaveText("initech-state")',
      },
      CHECKS_CONSOLE,
    ],
    uncovered: [
      {
        what: "clicking the chip that waits for create_account puts a box in its place, focused (:22-25): the rebuilt chip goes to the block, and its pencil puts the box there",
        change: "waitingChipLinks",
        cites: [
          {
            file: "e2e/template-defaults.spec.ts",
            test: "show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own",
            asserts: "await expect(accountId).toBeFocused()",
          },
        ],
      },
      {
        what: 'the value typed in that box shows in it, a text box (:26-28, toHaveValue("111111111111")): the rebuilt box is a password box the window gets back empty until create_account has run',
        change: "waitingChipMask",
        cites: [
          {
            file: "e2e/template-defaults.spec.ts",
            test: "show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own",
            asserts: 'await expect(accountId).toHaveAttribute("type", "password")',
          },
          {
            file: "e2e/template-defaults.spec.ts",
            test: "show what each part comes to, and what it waits for with a link to that block, follow the values they use, take a value typed in place of a part, and clear for a value of the person's own",
            asserts: 'await expect(accountId).toHaveValue("")',
          },
        ],
      },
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
      DRAWS_CLEAN,
      CHECKS_CONSOLE,
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo1: opens clean, with its title, its sections and its architecture image loaded",
        asserts: "await expectCleanRunbook(page)",
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo1: opens clean, with its title, its sections and its architecture image loaded",
        asserts: "await expect.poll(() => loadedWidth(image)).toBeGreaterThan(0)",
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo2: opens clean, with its tools before they are checked, and its forms; Generate on mise-config-inputs shows .mise.toml in the Files panel",
        asserts: "await expectCleanRunbook(page)",
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo2: opens clean, with its tools before they are checked, and its forms; Generate on mise-config-inputs shows .mise.toml in the Files panel",
        asserts:
          'await expect(generatedFile(page, ".mise.toml")).toContainText(\'opentofu = "1"\')',
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo2: the large form takes each type of value, and Generate shows its files in the Files panel",
        asserts: [
          "await expect",
          '.poll(() => shownIn(page, "Generated files"))',
          ".toEqual([",
          '"subfolder",',
          '".gitignore",',
          '"accounts.yml",',
          '"common.hcl",',
          '"multi_region_common.hcl",',
          '"README.md",',
          '"tags.yml",',
          '"terragrunt2.hcl",',
          "])",
        ].join("\n"),
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo2: the large form takes each type of value, and Generate shows its files in the Files panel",
        asserts:
          'await expect(generatedFile(page, "common.hcl")).toContainText(\'name_prefix    = "acme"\')',
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo3: opens clean, with test2's defaults, the TemplateInlines rendered, and test6's own form, which test6 runs with",
        asserts: "await expectCleanRunbook(page)",
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo3: opens clean, with test2's defaults, the TemplateInlines rendered, and test6's own form, which test6 runs with",
        asserts: [
          'await expect(test6.getByLabel("Log output", { exact: true })).toContainText(',
          '"Project: my-awesome-project by Developer",',
          ")",
        ].join("\n"),
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "demo3: Generate on test1 shows its template's files, with the form's values, in the Files panel",
        asserts:
          'await expect(generatedFile(page, "common.hcl")).toContainText(\'name_prefix    = "demo3_prefix"\')',
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "markdown-only-full: opens clean and draws each markdown element",
        asserts: "await expectCleanRunbook(page)",
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "markdown-only-full: opens clean and draws each markdown element",
        asserts: 'await expect(body.locator("del")).toHaveText(["Strikethrough text"])',
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "my-first-runbook: opens clean, with its title, sections, table and blocks, and check-git runs",
        asserts: 'await expect(page.locator(".runbook-body h1")).toHaveText("My First Runbook")',
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "my-first-runbook: opens clean, with its title, sections, table and blocks, and check-git runs",
        asserts:
          'await expect(project.getByRole("combobox", { name: "Language" })).toHaveValue("Go")',
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "my-first-runbook: Generate on project shows its README.md, with the form's values, and its .gitignore in the Files panel",
        asserts:
          'await expect(generatedFile(page, "README.md")).toContainText("Created by **Alice**")',
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "homepage-demo: opens clean, with its tools, its form's defaults and deploy; Check the tools finds git, and deploy runs with the Environment submitted",
        asserts: "await expectCleanRunbook(page)",
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "homepage-demo: opens clean, with its tools, its form's defaults and deploy; Check the tools finds git, and deploy runs with the Environment submitted",
        asserts: [
          'await expect(deploy.getByLabel("Log output", { exact: true })).toContainText(',
          '"Deploying my-service to staging...",',
          ")",
        ].join("\n"),
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "next-app: opens clean but for gitAuthId's warning, with its title, sections, blocks and each form's defaults",
        asserts: "await expectCleanRunbook(page, { warnings: [GIT_AUTH_ID_WARNING] })",
      },
      {
        file: "e2e/sample-runbooks.spec.ts",
        test: "next-app: signed in by GITHUB_TOKEN, it clones the prefilled URL from a local repository, and welcome-card's Generate shows WelcomeCard.tsx, with its Title, in the repository's Changed files",
        asserts: [
          "await expect(",
          'page.getByRole("tree", { name: "Changed files", exact: true }).getByRole("treeitem"),',
          ').toHaveText(["src", "components", "WelcomeCard.tsx"])',
        ].join("\n"),
      },
      // dual-clone's overwrite dialog (:686): a second clone into the folder asks first, its
      // heading today's "Local path already exists", with Delete & Clone and Cancel.
      {
        file: "e2e/git-clone.spec.ts",
        test: GIT_CLONE_EXISTING_FOLDER,
        asserts: 'await expect(question.locator("strong")).toHaveText("Local path already exists")',
      },
      {
        file: "e2e/git-clone.spec.ts",
        test: GIT_CLONE_EXISTING_FOLDER,
        asserts: [
          'await expect(question.getByRole("button")).toHaveText([',
          '"Delete & Clone",',
          '"Use existing",',
          '"Cancel",',
          "])",
        ].join("\n"),
      },
      // Its Cancel dismisses the dialog.
      {
        file: "e2e/git-clone.spec.ts",
        test: GIT_CLONE_EXISTING_FOLDER,
        asserts: "await expect(question).toHaveCount(0)",
      },
    ],
    uncovered: [{ what: "dual-clone's cd-subdir no longer moving verify-cwd", change: "cd" }],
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
        asserts: "expect(panel.width).toBeGreaterThanOrEqual(400)",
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
        cites: [
          {
            file: "e2e/template.spec.ts",
            test: "once generated, a changed input shows what Update would change, writes nothing, and Update writes it",
            asserts: [
              "await expect(mainTf.locator('tr[data-kind=\"addition\"] .files-diff-text')).toHaveText([",
              '/^ *Name *= "edge"$/,',
              "])",
            ].join("\n"),
          },
          {
            file: "e2e/template.spec.ts",
            test: "once generated, a changed input shows what Update would change, writes nothing, and Update writes it",
            asserts: 'expect(fs.readFileSync(main, "utf8")).toContain(\'Name        = "edge"\')',
          },
        ],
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
        test: INSTALL,
        asserts:
          'await expect(welcomeScreen.getByRole("alert")).toContainText("development build")',
      },
      {
        file: "e2e/system.spec.ts",
        test: "File > Open from URL…, Switch Session… and Rename Session… open what they name",
        asserts: 'await expect(page.getByRole("textbox", { name: "Session name" })).toBeFocused()',
      },
      {
        file: "e2e/system.spec.ts",
        test: OPEN_RUNBOOK,
        asserts:
          'await expect(page.getByRole("heading", { name: "First runbook" })).toHaveCount(0)',
      },
      {
        file: "e2e/system.spec.ts",
        test: OPEN_RUNBOOK,
        asserts:
          'await expect(page.getByRole("heading", { name: "Second runbook" })).toHaveCount(0)',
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

/** A credit or citation that doesn't hold, and why (`faultOf`). */
interface Stale extends SpecProof {
  readonly why: string
}

/**
 * Whether a file, by its path from the root, is a spec `just test-e2e`
 * runs: one in e2e/ itself that exists and that its Playwright config's
 * `testMatch` matches.
 */
export async function playwrightRuns(): Promise<(file: string) => boolean> {
  const config: {
    readonly default: { readonly testDir?: string; readonly testMatch?: string }
  } = await import(path.join(E2E, "playwright.config.ts"))
  const { testDir = ".", testMatch } = config.default
  if (typeof testMatch !== "string")
    throw new Error("e2e/playwright.config.ts has no testMatch string to read the specs it runs.")
  const matches = new Bun.Glob(testMatch)
  return (file) => {
    const full = path.join(ROOT, file)
    return (
      path.dirname(full) === E2E &&
      existsSync(full) &&
      matches.match(path.relative(path.join(E2E, testDir), full))
    )
  }
}

/** Where ASSERTION_HELPERS are. */
const FIXTURES = "e2e/fixtures.ts"

/** Whether `fixtures` exports a function `helper`, as code. */
export const definesHelper = (fixtures: string, helper: string): boolean =>
  new RegExp(`^export (?:async )?function ${helper}\\(`, "mu").test(codeOf(fixtures, FIXTURES).code)

/**
 * The statements of a credit's lines: a line starts one, unless it goes on
 * with the one before, inside its brackets or chained on with a leading
 * `.`. Each is its lines joined, so `await expect` then `.poll(read)`
 * reads `await expect.poll(read)`.
 */
export function statementsOf(asserts: string): ReadonlyArray<string> {
  const codes = codeOf(asserts).code.split("\n")
  const statements: Array<string> = []
  let depth = 0
  for (const [at, line] of asserts.split("\n").entries()) {
    const last = statements.length - 1
    if (last >= 0 && (depth > 0 || line.startsWith("."))) statements[last] += line
    else statements.push(line)
    for (const char of codes[at] ?? "")
      if ("([{".includes(char)) depth++
      else if (")]}".includes(char)) depth--
  }
  return statements
}

/**
 * Why a credit or citation doesn't hold, or undefined while it does: its
 * lines are not one assertion (`assertionCallOf`); its file can't be read as code
 * (`faultsOf`); its test is gone, or doesn't make the assertion, or makes
 * it more than once, so the credit doesn't say which; the test is skipped,
 * marked to fail or left unrun by a focused test (`unrunOf`); or the helper
 * it calls is not one fixtures.ts exports.
 */
export function faultOf(proof: Proof, textOf: (file: string) => string): string | undefined {
  const shown = `\`${proof.asserts.split("\n").join(" ")}\``
  const statements = statementsOf(proof.asserts)
  const call = statements.length === 1 ? assertionCallOf(statements[0] ?? "") : undefined
  if (call === undefined)
    return `credits ${shown}, which is not one assertion: \`expect(\`, \`expect.poll(\` or a call of ${ASSERTION_HELPERS.join(", ")}`
  const source = textOf(proof.file)
  const faults = faultsOf(source, proof.file)
  if (faults.length > 0) return `can't be read as code: ${faults.join("; ")}`
  const code = codeOf(source, proof.file)
  const span = caseIn(code, proof.test)
  if (span === undefined) return "is gone"
  const times = linesAt(spanOf(code, span), proof.asserts).length
  if (times === 0) return `no longer asserts ${shown}`
  if (times > 1) return `asserts ${shown} ${times} times, so the credit doesn't say which`
  const unrun = unrunOf(code, span)
  if (unrun !== undefined) return unrun
  const helper = ASSERTION_HELPERS.find((name) => name === call)
  if (helper !== undefined && !definesHelper(textOf(FIXTURES), helper))
    return `calls ${helper}, which ${FIXTURES} doesn't export`
  return undefined
}

/**
 * What the gate finds: the old specs with no counterpart in e2e/, each
 * thing left, and each credit or citation that no longer holds, by spec.
 */
export interface Verdict {
  readonly withoutCounterpart: ReadonlyArray<string>
  readonly left: ReadonlyArray<{ readonly spec: string; readonly left: string }>
  readonly stale: ReadonlyArray<Stale>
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
    stale: proofsOf(map).flatMap((one) => {
      const why = faultOf(one.proof, textOf)
      return why === undefined ? [] : [{ ...one, why }]
    }),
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

/** The gate's exit code: 1 while an old spec has no counterpart, anything is left, or a credit or citation is stale, and 0 otherwise. */
export const exitCodeOf = (verdict: Verdict): 0 | 1 =>
  verdict.withoutCounterpart.length === 0 && verdict.left.length === 0 && verdict.stale.length === 0
    ? 0
    : 1

/** The line the gate prints for a credit or citation that doesn't hold. */
export const staleLineOf = ({ spec, proof, why }: Stale): string =>
  `STALE ${spec}: ${proof.file}'s "${proof.test}" ${why}`

function main(): number {
  const textOf = (file: string) => {
    const full = path.join(ROOT, file)
    return existsSync(full) ? readFileSync(full, "utf8") : ""
  }
  const verdict = verdictOf(E2E_COUNTERPARTS, textOf)
  const items = itemsOf(E2E_COUNTERPARTS).map(({ item }) => item)
  for (const spec of verdict.withoutCounterpart) console.log(`NO COUNTERPART ${spec}`)
  for (const { spec, left } of verdict.left) console.log(`LEFT ${spec}: ${left}`)
  for (const stale of verdict.stale) console.log(staleLineOf(stale))
  const total = Object.keys(E2E_COUNTERPARTS).length
  const owed = items.filter((item) => "owed" in item).length
  const changes = items.filter((item) => "change" in item).length
  const proofs = proofsOf(E2E_COUNTERPARTS).length
  console.log(
    `${total} old e2e specs: ${total - verdict.withoutCounterpart.length} have a counterpart in e2e/, ${verdict.withoutCounterpart.length} have none; of what they test that e2e/ doesn't, ${verdict.left.length} left, ${owed} still owed, ${changes} changed on purpose; ${verdict.stale.length} of ${proofs} credits and citations stale.`,
  )
  return exitCodeOf(verdict)
}

if (import.meta.main) process.exitCode = main()
