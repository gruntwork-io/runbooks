/**
 * The twenty-seven behaviour changes the rulings make (nine on 2026-11-23,
 * open decision 9's, the refused `<style>` of 2026-11-26, watch mode's
 * `--disable-live-file-reload` of 2026-11-27, decision 12's MCP tools,
 * ruling 4's agent run of an unsubmitted form's reader, the form
 * ruling's Submit kept after a submit and the choices page's settings
 * imported once, all of 2026-11-28, the required
 * title of 2026-11-29, Template's Generate and GitClone's local checkout, which the ruling of 2026-11-29 that
 * every listed behaviour change stays keeps, and glab's ca_cert harvest,
 * the gh and glab degraded sign-in and the recent hosts, which the ruling
 * of 2026-12-01 drops, the local pages' storage per session, GitClone's
 * folder already there, the plain-http GitLab instance's opt-in and
 * ruling 2c's waiting chip that goes to its block, all of 2026-12-02, and
 * the command preview of 2026-11-30), applied to the
 * baseline fixtures, kitchen-sink among them, that rely on the old
 * behaviour. Each patch in `behaviour-changes/` rewrites one of them.
 * Today's app still runs the originals, so the patches stay out of the
 * tree until the new tree runs them: `git apply
 * baseline/behaviour-changes/*.patch`. The old app's e2e specs that relied
 * on the old behaviour are not patched: baseline/gate/e2eSpecs.ts names,
 * for each, the change and where e2e/ covers the new behaviour.
 *
 * `behaviour-changes.test.ts` checks that every patch still applies to
 * today's tree, so a later change to a fixture cannot leave its patch stale.
 */
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"

export const PATCH_DIR = path.resolve(import.meta.dir, "behaviour-changes")

export type BehaviourChange =
  | "envFrom"
  | "runbookEnv"
  | "cd"
  | "exitTwo"
  | "ambientCredentials"
  | "generateButton"
  | "generateFileFalse"
  | "badReference"
  | "repository"
  | "scriptTemplates"
  | "metadataElements"
  | "inlineCommandReloads"
  | "agentTools"
  | "unsubmittedReader"
  | "requiredTitle"
  | "templateGenerate"
  | "localCheckout"
  | "caCertHarvest"
  | "degradedSignIn"
  | "recentHosts"
  | "submitStays"
  | "themeInSettings"
  | "pageStoragePerSession"
  | "existingFolder"
  | "plainHttpGitLab"
  | "commandPreview"
  | "waitingChipLinks"

interface Change {
  readonly before: string
  readonly after: string
  /** Why no fixture or spec relies on the old behaviour, and what tests the new one. */
  readonly unpinned?: string
}

/** The plan's "What an author will notice" table, one entry per row, and the rulings since. */
export const CHANGES: Record<BehaviourChange, Change> = {
  envFrom: {
    before: "Five *AuthId props name credentials",
    after:
      "One ordered envFrom. The old props work, with a warning, each naming only its own kind of auth block; githubAuthId is the old name of gitAuthId.",
    unpinned:
      "The *AuthId props keep working, so no fixture relies on their being the only way. Fixtures that use them exercise the aliases (open decision 5). The patches use envFrom with task sources; a credential source in envFrom first gets a fixture with its block in phase 4. Today each *AuthId gave a run only its own variables (src/domain/exec/authEnv.ts), read from whatever block it named, so one naming another kind of block gave none. Read as an envFrom source it would give all that block's, so it is a configuration error that says to name the block in envFrom. The path is githubAuthId to gitAuthId now, then envFrom (ruled 2026-11-30): githubAuthId is read as gitAuthId on every block, so a GitLab sign-in's GITLAB_TOKEN reaches the run too, where today's gave only GITHUB_TOKEN and GITHUB_USER, and a block that has both is a configuration error, where today's read both. testdata/ and docs/ write gitAuthId, which today's app and test CLI read on every block their githubAuthId was on (Command, Check, GitClone, GitHubPullRequest), so no patch carries the rename. Every *AuthId in testdata/ and docs/ names its own kind, and each gitAuthId a GitAuth, GitHubAuth or GitLabAuth; parse.test.ts tests the errors.",
  },
  runbookEnv: {
    before: "export in bash persists",
    after: "Write KEY=VALUE to $RUNBOOK_ENV",
  },
  cd: {
    before: "cd in a script persists into later blocks",
    after: "Does not persist",
  },
  exitTwo: {
    before: "A Command exiting 2 is shown as a failure",
    after: "A warning that publishes outputs",
    unpinned:
      "No fixture has a Command that exits 2. The Checks that do already expect warn. The engine's exit-code table (phase 2, work product 2.5) tests it for every task.",
  },
  ambientCredentials: {
    before: "Ambient credential variables are loaded into every script",
    after: "Stripped unless a credential block is named",
    unpinned:
      "The fixtures' tests already blank the credential variables they care about, and the runs that read credentials without naming a block use gh or az, which read their own config files (open decision 17), and are skipped in tests. The per-run environment builder (phase 2, work product 2.4) tests the stripping.",
  },
  generateButton: {
    before: "TemplateInline with generateFile writes on mount",
    after: "Writes after a click on Generate",
  },
  generateFileFalse: {
    before: 'generateFile="false" writes the file',
    after: "Does not",
    unpinned:
      'No fixture writes generateFile="false". The TemplateInline block (phase 4) tests it.',
  },
  badReference: {
    before: 'A mistyped block reference waits ("Waiting for…") forever',
    after: "A configuration error with the line",
    unpinned:
      "No fixture has a mistyped reference. parseRunbook (phase 1, work product 1.4) tests it; the document contract's tests already state it.",
  },
  repository: {
    before: 'A pull request block on a page with two repositories uses the "active" one',
    after: "Must name its repository",
    /**
     * The patches go one step further: every block that reads or writes a
     * repository names it, since the plan's environment section has no
     * "active" repository for any block.
     */
  },
  scriptTemplates: {
    before: "A script's {{ .inputs.X }} and {{ .outputs.B.K }} are filled in before it runs",
    after: "The script runs as written; a value reaches it only through the block's env",
  },
  /**
   * A runbook's `<style>` applies to the whole window, and today's CSP allows
   * inline styles, so one can hide the trust banner. `<meta>` and `<link>`
   * hand the window another document to load, and `<base>` moves where every
   * relative URL in the window resolves.
   */
  metadataElements: {
    before: "A runbook's <style>, <link>, <meta> and <base> reach the window",
    after: "A configuration error; restyle an element with its style prop",
    unpinned:
      "No fixture or spec's runbook has one. The only hits are pages a frame loads (testdata/feature-demos/iframe/assets, and iframe.spec.ts's LOCAL_PAGE), not runbooks. packages/core/src/document/security.test.ts tests each refusal.",
  },
  /**
   * Ruled 2026-11-27 ("Only script files"). A session holds one document,
   * and the window draws it, so what a block shows is what it runs.
   */
  inlineCommandReloads: {
    before:
      "With --watch --disable-live-file-reload, a reload shows an edited inline command but runs the one opened",
    after: "Runs the edited one; only script files keep their text until reloaded from their block",
  },
  /**
   * Decision 12, ruled 2026-11-28 ("Break, generated"): each tool is
   * generated from the engine command it sends, with no adapter.
   */
  agentTools: {
    before:
      "The ten MCP tools take a block_id and answer today's shapes, such as { started, needsReview }",
    after:
      "They keep their names, take the engine command's payload (session, block) and answer { result }, its success",
  },
  /**
   * Ruling 4 of 2026-11-28: an agent's run of a block that reads a form
   * nobody has submitted is refused, naming the form, before any review
   * of its values is asked.
   */
  unsubmittedReader: {
    before:
      "An agent's run of a reader of an unsubmitted form answers needsReview, naming the form's fields",
    after: "It is Refused: Blocked, waiting for the form's values",
  },
  /**
   * Ruled 2026-11-29 by the human: no block can default a shared prop, so
   * the twelve whose title today's app defaults require one. They are
   * AwsAuth, GoogleAuth, GitAuth, GitHubAuth, GitLabAuth, Finish, GitClone,
   * Prerequisites, GitPullRequest, GitHubPullRequest, GitLabMergeRequest and
   * DirPicker. AzureAuth, whose title today's app also defaults ("Azure
   * Authentication"), follows the same rule, for the human to confirm (row
   * 4l). A patch gives a block the title today's app defaults it to,
   * so the window draws the same heading. A block built later gets its
   * patches with it: the test that every patched runbook decodes with each
   * block's title says which.
   */
  requiredTitle: {
    before: 'Thirteen blocks default their title, such as <Finish>\'s "Finish this runbook"',
    after: "They require title; one without, or with a blank one, is a configuration error",
  },
  /**
   * Template's "What changed" (blocks/template/docs.mdx, "Generate is a
   * click"), which stays: the human ruled 2026-11-29 that every listed
   * behaviour change stays.
   */
  templateGenerate: {
    before: "A Template that generated renders again as an input changes",
    after: "It renders only on a click on Generate",
  },
  /**
   * GitClone's "What changed" (blocks/git-clone/docs.mdx), under the same
   * ruling. A checkout at any other path is adopted, as the human ruled
   * 2026-12-02. The decision form's item was "1. GitClone: adopt an
   * existing checkout from any path"; the human's answer was "B: adopt by
   * a fast local clone into the session folder".
   */
  localCheckout: {
    before: "GitClone's local checkout takes any folder, an absolute path included",
    after:
      "It is a folder in the session's working folder, named relative to it; a checkout at any other path is adopted, cloned with `git clone --no-local` into the session's working folder",
  },
  /**
   * Ruled 2026-12-01 by the human, on the old GitAuth behaviours the
   * rebuild wrote and never called: "1, drop. 2, drop, 3, build. 4, change
   * the wording. 5, build other instance now, drop recent hosts."
   * This is item 1.
   */
  caCertHarvest: {
    before: "Listing GitLab hosts trusts each CA file glab's config names in a host's ca_cert",
    after: "Only the custom CA setting adds a CA to trust",
  },
  /**
   * Ruled 2026-12-01 by the human, on the old GitAuth behaviours the
   * rebuild wrote and never called: "1, drop. 2, drop, 3, build. 4, change
   * the wording. 5, build other instance now, drop recent hosts."
   * This is item 2. Today's app did it for gh as well as glab.
   */
  degradedSignIn: {
    before:
      "A token whose host's certificate chain isn't trusted (kind tls) signs in once gh or glab validates it, after a trust refresh and one retry: degraded auth. An expired or wrong-host certificate (server-cert) never did",
    after: "It stays unreachable, with the TLS error",
  },
  /**
   * Ruled 2026-12-01 by the human, on the old GitAuth behaviours the
   * rebuild wrote and never called: "1, drop. 2, drop, 3, build. 4, change
   * the wording. 5, build other instance now, drop recent hosts."
   * This is item 5's drop. The host picked last, which today's app
   * reselected, is dropped with the lists, under the same ruling.
   */
  recentHosts: {
    before:
      "GitAuth's host lists remember the GitHub and GitLab hosts signed in to before, across restarts, and reselect the host picked last (lastSelectedGitHubHost and lastSelectedGitLabHost, electron/main/recent-hosts.ts:9-12)",
    after: "Nothing remembers a host, or reselects the host picked last",
  },
  /**
   * Ruled 2026-11-28 by the human: the window's form keeps six of today's
   * ten differences, among them "(g) Submit stays after a submit, with
   * Undo Submit".
   */
  submitStays: {
    before: "A submitted form hides Submit",
    after: "It shows Submit, with Undo Submit beside it",
  },
  /**
   * The plan's Settings, one store with a schema and a version, and "The
   * window persists nothing", with the choices page's "Settings are
   * imported once" (page 78), which the human accepted 2026-11-28. Ruled
   * 2026-12-02 by the human, asked to "confirm the theme chosen here
   * doesn't reach an earlier version, or accept it as a consequence of the
   * plan": "accept".
   */
  themeInSettings: {
    before: "The theme is kept in the window's localStorage (runbooks-theme) and main's theme.json",
    after:
      "It is kept in settings.json with the other settings. The first start takes theme.json's, and nothing writes theme.json",
  },
  /**
   * Ruled 2026-12-02 by the human: "Each session should keep it's own
   * storage." A local page's origin is its runbook's session's id
   * (packages/app-main/src/runbookAssets.ts), where today's derives it from
   * the runbook's path or remote URL (`runbookAssetHost`,
   * electron/main/ipc/path-guard.ts).
   */
  pageStoragePerSession: {
    before: "A runbook's local pages keep one storage for the runbook, across its sessions",
    after:
      "Each session's local pages have storage of their own: a new session of the runbook (Reset Session, or the next launch after a finished run) starts them empty",
  },
  /**
   * Ruled 2026-12-02 by the human: "Now that we have session folders we
   * should give the option to delete+clone to force a start over/ use
   * existing / cancel if we try to clone an existing repo." The ruling's
   * words are the three answers. The rest is the rebuild's, not ruled:
   * only the person deletes the folder (an agent's delete is Forbidden,
   * `deletesFolder`), and a runbook test's step answers with
   * `existing_folder`. Today's agent clone deleted it with `overwrite:
   * true` (web/src/components/mdx/GitClone/GitClone.tsx:702), after the
   * person's approval while confirmRuns is on, its default; today's test
   * CLI ran git clone into it (cli/test/executor.ts:2458), which git
   * refuses unless the folder is empty.
   */
  existingFolder: {
    before:
      "A clone into a folder already there asks to Delete & Clone or Cancel; an agent's clone deletes it with overwrite: true; runbooks test clones into it, which git refuses unless it is empty",
    after:
      "It asks to Delete & Clone, Use existing or Cancel; only the person deletes it, as an agent's delete is Forbidden; a runbook test's step that meets it fails unless its existing_folder says delete or use",
    unpinned:
      "No fixture clones into a folder already there, or into an empty one an earlier step made, and no old e2e spec has an agent clone. dual-clone's overwrite dialog (web/e2e/test-sample-runbooks.spec.ts:686) asks Delete & Clone or Cancel, which still do as they did: the gate maps it to e2e/git-clone.spec.ts, which tests the three answers, as blocks/git-clone/testdata/existing-folder's runbook test and packages/core/src/engine/existingFolder.test.ts do the test CLI's and an agent's",
  },
  /**
   * Ruled 2026-12-02 by the human, ruling 10: "Plain-http GitLab
   * instances: Refuse http:// unless the runbook explicitly opts in". The
   * opt-in is GitAuth's `allowPlainHttp` (blocks/git-auth/block.ts,
   * `plainHttpIssues`); a detection source's http:// host is the
   * provider's `overPlainHttp` (packages/core/src/domain/gitAuth/provider.ts).
   */
  plainHttpGitLab: {
    before:
      "A GitLab instanceUrl over http:// gets the token unencrypted, with nothing in the runbook saying so, and an environment GITLAB_HOST over http:// binds its token to that host, checked over https:// (src/domain/gitlab/auth.ts, mayAutoSendEnvToken)",
    after:
      "An http:// instanceUrl or GitLab host is a configuration error unless the block sets allowPlainHttp, which is itself one on a block that pins no GitLab instance. A detection source's GitLab host over http:// gives no token, but a block's outputs at the instance the block pins",
    unpinned:
      "No baseline fixture, kitchen-sink runbook, testdata runbook or old e2e spec names a GitLab instance over http://, in a prop or in GITLAB_HOST. The new behaviour is tested by blocks/git-auth/block.test.ts, packages/core/src/domain/gitAuth/provider.test.ts, blocks/git-auth/testdata/misconfigured and detect, and e2e/git-auth.spec.ts's sign-in test",
  },
  /**
   * Ruled 2026-11-30 by the human, asked whether the rebuild shows a
   * script task's next run before Run: "add the command preview". A run
   * sends the version of the next run its frame drew (contract decision
   * #2, `RunBlock.nextRunVersion`), and the engine refuses one renewed
   * since (`NextRunChanged`). Today's ScriptBlock.tsx ran with the values
   * at the click, and its EnvVars.tsx printed each value, a sensitive one
   * too.
   */
  commandPreview: {
    before:
      "Run runs with the values at the click, whatever the block showed; the env list prints a sensitive value in clear",
    after:
      "Run runs the run the block drew, or doesn't run and shows it again; a sensitive value shows by its name only",
    unpinned:
      "No baseline fixture or old e2e spec clicks Run across a change to what the block reads, or reads a sensitive value from an env list: kitchen-sink.spec.ts checks only that its sensitive field is a password input. nextRun.test.tsx and approvalRequest.test.tsx test the new behaviour, and e2e/command.spec.ts's command preview test drives it.",
  },
  /**
   * Ruled 2026-12-02 by the human, in ruling 2c, which keeps today's chips
   * otherwise: "Make it so "waiting" chips link you to the block that it's
   * waiting on". Today's chip, waiting or not, types a value on a click
   * (`ValueChip`, web/src/components/mdx/_shared/components/ValueChip.tsx);
   * a waiting one's pencil does now.
   */
  waitingChipLinks: {
    before:
      "Clicking a chip that waits for a block's output puts a box in its place to type a value",
    after:
      "It goes to that block and focuses it; the pencil beside the chip puts the box in its place",
  },
}

/** Each patch, by file name in `behaviour-changes/`, and the changes it applies. */
export const PATCHES: Record<string, ReadonlyArray<BehaviourChange>> = {
  "runbook-execution-model.patch": ["runbookEnv", "cd"],
  "prerequisites.patch": ["runbookEnv", "requiredTitle"],
  "finish.patch": ["runbookEnv", "requiredTitle"],
  "chapters.patch": ["requiredTitle"],
  "demo2.patch": ["requiredTitle"],
  "homepage-demo.patch": ["requiredTitle"],
  "run-order.patch": ["runbookEnv"],
  "show-when-block.patch": ["runbookEnv"],
  "dual-clone.patch": ["cd"],
  "file-workspace.patch": ["repository"],
  "github-pull-request.patch": ["repository"],
  "next-app.patch": ["repository"],
  "kitchen-sink.patch": ["runbookEnv", "cd", "repository"],
}

/** The patch files on disk. */
export function patchFiles(): string[] {
  return readdirSync(PATCH_DIR)
    .filter((f) => f.endsWith(".patch"))
    .sort((a, b) => a.localeCompare(b))
}

/** The files a patch changes, from its `diff --git a/<path> b/<path>` lines. */
export function filesIn(patch: string): string[] {
  const text = readFileSync(path.join(PATCH_DIR, patch), "utf8")
  return [...text.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]!)
}
