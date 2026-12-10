/**
 * The fifty-eight behaviour changes the rebuild makes on purpose
 * (`CHANGES`), applied to the baseline fixtures, kitchen-sink among them,
 * that rely on the old behaviour. Each patch in `behaviour-changes/` rewrites
 * one of them. Today's app still runs the originals, so the patches stay out
 * of the tree until the new tree runs them: `git apply
 * baseline/behaviour-changes/*.patch`. The chapters demo's Finish title is
 * in the tree already: the window opens the demo as the tree holds it, and
 * today's Finish reads a title as the rebuilt one does. The old app's e2e
 * specs that relied on the old behaviour are not patched:
 * baseline/gate/e2eSpecs.ts names, for each, the change and where e2e/
 * covers the new behaviour.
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
  | "markedDonePerSession"
  | "existingFolder"
  | "plainHttpGitLab"
  | "commandPreview"
  | "waitingChipLinks"
  | "cloneLimits"
  | "producingSteps"
  | "runbookTitle"
  | "windowTitle"
  | "leastWidth"
  | "stepCountButton"
  | "dirPickerAfterTrust"
  | "pathNotice"
  | "trustUntilChanged"
  | "templateTimeLimit"
  | "inheritedVariable"
  | "templateInputWait"
  | "keyOfKeylessField"
  | "sensitiveTypedText"
  | "valueRenderBounds"
  | "typedValueLoop"
  | "typedValueWaits"
  | "waitingChipMask"
  | "testsFailOnConfigErrors"
  | "fileLimits"
  | "slowRunbooks"
  | "longMarkdown"
  | "earlierSessionsRemoved"
  | "forgeTokensOutOfGit"
  | "cloneTokenByHost"
  | "pullRequestProviderByToken"
  | "unnamedGitCredential"
  | "cliInstallHint"
  | "hostPickConfirms"
  | "strictBoilerplateConfig"

interface Change {
  readonly before: string
  readonly after: string
  /** Why no fixture or spec relies on the old behaviour, and what tests the new one. */
  readonly unpinned?: string
}

/** The plan's "What an author will notice" table, one entry per row, and the changes made since. */
export const CHANGES: Record<BehaviourChange, Change> = {
  envFrom: {
    before: "Five *AuthId props name credentials",
    after:
      "One ordered envFrom. The old props work, with a warning, each naming only its own kind of auth block; githubAuthId is the old name of gitAuthId.",
    unpinned:
      "The *AuthId props keep working, so no fixture relies on their being the only way. Fixtures that use them exercise the aliases. The patches use envFrom with task sources; a credential source in envFrom first gets a fixture with its block in phase 4. Today each *AuthId gave a run only its own variables (src/domain/exec/authEnv.ts), read from whatever block it named, so one naming another kind of block gave none. Read as an envFrom source it would give all that block's, so it is a configuration error that says to name the block in envFrom. The path is githubAuthId to gitAuthId now, then envFrom: githubAuthId is read as gitAuthId on every block, so a GitLab sign-in's GITLAB_TOKEN reaches the run too, where today's gave only GITHUB_TOKEN and GITHUB_USER, and a block that has both is a configuration error, where today's read both. testdata/ and docs/ write gitAuthId, which today's app and test CLI read on every block their githubAuthId was on (Command, Check, GitClone, GitHubPullRequest), so no patch carries the rename. Every *AuthId in testdata/ and docs/ names its own kind, and each gitAuthId a GitAuth, GitHubAuth or GitLabAuth; parse.test.ts tests the errors.",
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
      "No fixture has a Command that exits 2. The Checks that do already expect warn. The engine's exit-code table (packages/core/src/engine/exitCodes.test.ts) tests it for every task.",
  },
  ambientCredentials: {
    before: "Ambient credential variables are loaded into every script",
    after: "Stripped unless a credential block is named",
    unpinned:
      "The fixtures' tests already blank the credential variables they care about, and the runs that read credentials without naming a block use gh or az, which read their own config files, and are skipped in tests. The per-run environment builder (packages/core/src/engine/env.test.ts) tests the stripping.",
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
      "No fixture has a mistyped reference. parseRunbook tests it; the document contract's tests already state it.",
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
   * A session holds one document, and the window draws it, so what a block
   * shows is what it runs.
   */
  inlineCommandReloads: {
    before:
      "With --watch --disable-live-file-reload, a reload shows an edited inline command but runs the one opened",
    after: "Runs the edited one; only script files keep their text until reloaded from their block",
  },
  /**
   * Each tool is generated from the engine command it sends, with no
   * adapter, so it takes and answers what that command does.
   */
  agentTools: {
    before:
      "The ten MCP tools take a block_id and answer today's shapes, such as { started, needsReview }",
    after:
      "They keep their names, take the engine command's payload (session, block) and answer { result }, its success",
  },
  /**
   * An agent's run of a block that reads a form nobody has submitted is
   * refused, naming the form, before any review of its values is asked:
   * the agent set or saw values the run would not get.
   */
  unsubmittedReader: {
    before:
      "An agent's run of a reader of an unsubmitted form answers needsReview, naming the form's fields",
    after: "It is Refused: Blocked, waiting for the form's values",
  },
  /**
   * No block can default a shared prop, so the twelve whose title today's app
   * defaults require one. They are AwsAuth, GoogleAuth, GitAuth, GitHubAuth,
   * GitLabAuth, Finish, GitClone, Prerequisites, GitPullRequest,
   * GitHubPullRequest, GitLabMergeRequest and DirPicker. AzureAuth, whose
   * title today's app also defaults ("Azure Authentication"), follows the
   * same rule. A patch gives a block the title today's app defaults it to, so
   * the window draws the same heading. A block built later gets its patches
   * with it: the test that every patched runbook decodes with each block's
   * title says which.
   */
  requiredTitle: {
    before: 'Thirteen blocks default their title, such as <Finish>\'s "Finish this runbook"',
    after: "They require title; one without, or with a blank one, is a configuration error",
  },
  /**
   * Template's "What changed" (blocks/template/docs.mdx, "Generate, then
   * Update"). Today's Template writes again, and removes the files an
   * earlier run wrote that its template no longer gives, as an input
   * changes, with no say for the person. Once the block has generated, the
   * rebuilt one shows what Update would add, change and remove against the
   * files in its folder, and writes only a click on Update, and nothing
   * over a file edited since it showed. TemplateInline with `generateFile`
   * does the same (blocks/template-inline/docs.mdx).
   */
  templateGenerate: {
    before:
      "A Template that generated renders again as an input changes, writing its files and removing the ones its earlier run wrote that it no longer gives",
    after:
      "Generate, then Update with a live diff: once generated, a change shows the files Update would add, change and remove, and only a click on Update writes it",
  },
  /**
   * GitClone's "What changed" (blocks/git-clone/docs.mdx). A checkout at
   * any other path is adopted: cloned into the session's working folder.
   * The clone is `git clone --no-local`, which goes through git's
   * upload-pack, so no file of the checkout's is copied or linked into the
   * session (docs/src/content/docs/security/execution-model.md).
   */
  localCheckout: {
    before: "GitClone's local checkout takes any folder, an absolute path included",
    after:
      "It is a folder in the session's working folder, named relative to it; a checkout at any other path is adopted, cloned with `git clone --no-local` into the session's working folder",
  },
  /**
   * One of the old GitAuth behaviours the rebuild wrote and never called,
   * dropped: a CA file another tool's configuration names no longer widens
   * what the app trusts.
   */
  caCertHarvest: {
    before: "Listing GitLab hosts trusts each CA file glab's config names in a host's ca_cert",
    after: "Only the custom CA setting adds a CA to trust",
  },
  /**
   * One of the old GitAuth behaviours the rebuild wrote and never called,
   * dropped: the app signs in only to a host whose certificate it trusts.
   * Today's app did it for gh as well as glab.
   */
  degradedSignIn: {
    before:
      "A token whose host's certificate chain isn't trusted (kind tls) signs in once gh or glab validates it, after a trust refresh and one retry: degraded auth. An expired or wrong-host certificate (server-cert) never did",
    after: "It stays unreachable, with the TLS error",
  },
  /**
   * One of the old GitAuth behaviours the rebuild wrote and never called,
   * dropped: the person types a host under the host list's Other
   * instance…, so no list of past hosts is kept. It refuses only what is
   * no host to send a token to (`typedHostOf`,
   * packages/core/src/domain/gitAuth/provider.ts): text that looks like a
   * token, text that is no host at all, a name with no dot other than
   * localhost or an IPv6 literal, and an http:// host. The host picked last, which today's app reselected,
   * is dropped with the lists.
   */
  recentHosts: {
    before:
      "GitAuth's host lists remember the GitHub and GitLab hosts signed in to before, across restarts, and reselect the host picked last (lastSelectedGitHubHost and lastSelectedGitLabHost, electron/main/recent-hosts.ts:9-12)",
    after: "Nothing remembers a host, or reselects the host picked last",
  },
  /**
   * A form's Submit is its run, and a submitted form is Done, so it offers
   * what a Done block offers unless it stays done, as Finish does
   * (`runActionsOf`, packages/core/src/engine/session.ts): its run, as
   * Submit, and its reset, as Undo Submit, rather than a form-only rule
   * that hides one.
   */
  submitStays: {
    before: "A submitted form hides Submit",
    after: "It shows Submit, with Undo Submit beside it",
  },
  /**
   * Settings are one store with a schema and a version, and the window
   * persists nothing. They are imported once, at the first start, so a
   * theme chosen here doesn't reach an earlier version, which still reads
   * theme.json.
   */
  themeInSettings: {
    before: "The theme is kept in the window's localStorage (runbooks-theme) and main's theme.json",
    after:
      "It is kept in settings.json with the other settings. The first start takes theme.json's, and nothing writes theme.json",
  },
  /**
   * Each session keeps its own storage, so a new session's pages start
   * without what an earlier one stored. A local page's origin is its
   * runbook's session's id (packages/app-main/src/runbookAssets.ts), where
   * today's derives it from the runbook's path or remote URL
   * (`runbookAssetHost`, electron/main/ipc/path-guard.ts).
   */
  pageStoragePerSession: {
    before: "A runbook's local pages keep one storage for the runbook, across its sessions",
    after:
      "Each session's local pages have storage of their own: a new session of the runbook (Reset Session, or the next launch after a finished run) starts them empty",
  },
  /**
   * The engine holds a person's mark that a step is done, in its session, so
   * a new session starts with none. Today's hook keeps it in localStorage,
   * under a key scoped to the runbook's identity
   * (web/src/components/mdx/_shared/hooks/useBlockCompletion.ts), across
   * every session of the runbook.
   */
  markedDonePerSession: {
    before:
      "A step marked done in instruction mode stays marked for the runbook, in localStorage, across its sessions and restarts",
    after:
      "The session holds the mark: a new session of the runbook (Reset Session, or the next launch after a finished run) starts with no step marked",
  },
  /**
   * With a folder of its own for each session, a clone into a folder already
   * there offers three answers: delete it and clone, to start over; use it as
   * it is; or cancel. Only the person deletes the folder (an agent's delete
   * is Forbidden, `personOnlyChoice`), and a runbook test's step answers with
   * `answer`. Today's agent clone deleted it with `overwrite: true`
   * (web/src/components/mdx/GitClone/GitClone.tsx:702), after the person's
   * approval while confirmRuns is on, its default; today's test CLI ran git
   * clone into it (cli/test/executor.ts:2458), which git refuses unless the
   * folder is empty.
   */
  existingFolder: {
    before:
      "A clone into a folder already there asks to Delete & Clone or Cancel; an agent's clone deletes it with overwrite: true; runbooks test clones into it, which git refuses unless it is empty",
    after:
      "It asks to Delete & Clone, Use existing or Cancel; only the person deletes it, as an agent's delete is Forbidden; a runbook test's step that meets it fails unless its answer says delete or use",
    unpinned:
      "No fixture clones into a folder already there, or into an empty one an earlier step made, and no old e2e spec has an agent clone. dual-clone's overwrite dialog (web/e2e/test-sample-runbooks.spec.ts:686) asks Delete & Clone or Cancel, which still do as they did: the gate maps it to e2e/git-clone.spec.ts, which tests the three answers, as blocks/git-clone/testdata/existing-folder's runbook test and packages/core/src/engine/question.test.ts do the test CLI's and an agent's",
  },
  /**
   * A token sent over http:// goes unencrypted, so the runbook has to opt in.
   * The opt-in is GitAuth's `allowPlainHttp` (blocks/git-auth/block.ts,
   * `plainHttpIssues`); a detection source's http:// host is the provider's
   * `overPlainHttp` (packages/core/src/domain/gitAuth/provider.ts).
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
   * A script task shows its next run before Run, so the person sees what Run
   * runs. A run sends the version of the next run its frame drew
   * (`RunBlock.nextRunVersion`), and the engine refuses one renewed since
   * (`NextRunChanged`). Today's ScriptBlock.tsx ran with the values at the
   * click, and its EnvVars.tsx printed each value, a sensitive input field's too,
   * where a sensitive output showed as `<redacted>`
   * (web/src/components/mdx/_shared/lib/outputOverrides.ts).
   */
  commandPreview: {
    before:
      "Run runs with the values at the click, whatever the block showed; the env list prints a sensitive input field's value in clear",
    after:
      "Run runs the run the block drew, or doesn't run and shows it again; a sensitive value shows by its name only",
    unpinned:
      "No baseline fixture or old e2e spec clicks Run across a change to what the block reads, or reads a sensitive value from an env list: kitchen-sink.spec.ts checks only that its sensitive field is a password input. nextRun.test.tsx and approvalRequest.test.tsx test the new behaviour, and e2e/command.spec.ts's command preview test drives it.",
  },
  /**
   * A chip that waits for a block's output goes to that block, where the
   * person can run it; chips are otherwise as today's. Today's chip, waiting
   * or not, types a value on a click (`ValueChip`,
   * web/src/components/mdx/_shared/components/ValueChip.tsx); a waiting one's
   * pencil does now.
   */
  waitingChipLinks: {
    before:
      "Clicking a chip that waits for a block's output puts a box in its place to type a value",
    after:
      "It goes to that block and focuses it; the pencil beside the chip puts the box in its place",
  },
  /**
   * GitClone's "What changed" (blocks/git-clone/docs.mdx, "Limits"). A clone
   * goes in the session's working folder, in Runbooks' own data, so its run
   * stops where a remote runbook's clone stops: CLONE_DEADLINE_MS, and for
   * a clone from Git URL, whose remote's size is unknown until git has
   * written it, CLONE_MAX_BYTES, CLONE_MAX_FILES
   * (packages/core/src/services/GitClient.ts) and a path too long to open,
   * under which nothing can be measured (`cloneBounds`). An adopted
   * checkout's clone has only the time limit: the person picked the checkout
   * and can see its size, and many monorepo checkouts pass 100,000 files. A
   * folder Use existing takes is one the person put there, as it is, and
   * isn't measured. Today's app sets a remote runbook's clone no limit
   * either.
   */
  cloneLimits: {
    before:
      "A GitClone's clone, and a remote runbook's, runs until git ends, however long it takes and however much it writes",
    after:
      "A run stops, and fails, at 10 minutes, an adopted checkout's among them, and a clone from Git URL at 2 GiB, 100,000 files and folders, or a path longer than the system opens; an adopted checkout's clone and a folder Use existing takes aren't measured. A remote runbook's clone stops at all four",
    unpinned:
      "No baseline fixture or old e2e spec clones a repository that takes 10 minutes, 2 GiB or 100,000 files and folders, or holds a path longer than the system opens: the largest they clone is gruntwork-io/runbooks, about 1,500 files and 150 MB. blocks/git-clone/block.test.ts and cli.test.ts test the new behaviour, and packages/platform-node/src/layers/GitCliClient.test.ts a remote runbook's clone.",
  },
  /**
   * Which blocks are progress steps (docs/src/content/docs/authoring/
   * blocks.md, "Progress"). Each block a person acts on to make something
   * that later blocks, or the person, need is a step: a TemplateInline with
   * `generateFile` has Generate, which writes its file, and an Iframe with
   * `outputs` has Submit, which gives later blocks its outputs. Today's
   * counted neither, so a runbook with one shows a total one higher for
   * each: kitchen-sink's 31 steps where today's shows 30.
   */
  producingSteps: {
    before:
      "A TemplateInline with generateFile, and an Iframe with outputs, are no progress step: the title bar's count and Contents leave them out",
    after:
      "Each is a step, done once Generate wrote its file or its outputs were submitted, as every block with a Generate or Submit is",
    unpinned:
      "No baseline fixture or old e2e spec reads a step count. blocks/template-inline/block.test.ts and blocks/iframe/block.test.ts test that each is a step, and packages/app-renderer/src/titleBar.test.tsx and pages.test.tsx what a step counts for.",
  },
  runbookTitle: {
    before: "The title bar names the runbook by its folder, and shows nothing of its front matter",
    after:
      "The front matter's title, when it sets one, names it, with the folder's name and the file's path in its tooltip; a runbook with none is named by its folder, as before",
    unpinned:
      "No baseline fixture or old e2e spec reads the runbook's name in the title bar. packages/app-renderer/src/titleBar.test.tsx tests the title and its tooltip, and e2e/runbook.spec.ts and launch.spec.ts read the walk runbook's title there.",
  },
  windowTitle: {
    before:
      "The window's title is the session's name and the app's: <session> - Gruntwork Runbooks",
    after:
      "The runbook's name, as the title bar shows it, goes between them: <session> - <runbook> - Gruntwork Runbooks",
  },
  leastWidth: {
    before: "The window can be made as narrow as 800 pixels",
    after:
      "As narrow as 1024 pixels: the layouts for a narrower page show only when it is zoomed in",
    unpinned:
      "No baseline fixture reads the window's size. The old find-in-page, long-paths and runbook-scrollbar specs size the window 900 wide for the layout below 1250px; their counterparts in e2e/ size it 1024 wide, which shows that layout too. e2e/title-bar.spec.ts asserts the least size, the title bar's layout below 1250px at it, and its layout below 768px zoomed in.",
  },
  stepCountButton: {
    before: "The title bar's count of the steps done is text",
    after:
      "While a step is left, it is a button that scrolls to the next step not done, each click to the one after the last it went to, showing the chapter that holds it",
    unpinned:
      "No baseline fixture or old e2e spec reads or clicks the count. packages/app-renderer/src/titleBar.test.tsx tests the button, and e2e/title-bar.spec.ts clicks it through a runbook's chapters.",
  },
  /**
   * DirPicker's folders are its view data (blocks/dir-picker/block.ts,
   * `viewData`), which the engine reads for any block only once the session
   * is trusted, since a read reaches the person's machine as a run does.
   * The trust prompt lists its tag by what its read does. Today's
   * DirPicker listed as the runbook opened, with no trust
   * (web/src/components/mdx/DirPicker/hooks/useDirPicker.ts, `fetchDirs`).
   */
  dirPickerAfterTrust: {
    before: "DirPicker's dropdowns list the folders under its root as the runbook opens",
    after:
      "They list them once the runbook is trusted, and the trust prompt says the block may list the folders under its root folder; until then the block says so, with no dropdown, and the path can be typed",
    unpinned:
      "No baseline fixture or old e2e spec reads DirPicker's dropdowns before trust: kitchen-sink.spec.ts checks only that its DirPicker shows its title and no error, which it still does. blocks/dir-picker/View.test.tsx, packages/core/src/engine/formViewData.test.ts and packages/app-renderer/src/trustPrompt.test.tsx test the new behaviour, and e2e/dir-picker.spec.ts drives it.",
  },
  /**
   * Prerequisites' "What changed" (blocks/prerequisites/docs.mdx). Today's
   * check read PATH again only for a tool it didn't find, and when it
   * couldn't, said so in a warning in its logs, which stay closed, at the
   * check's end (src/domain/prerequisites/check.ts:117). The engine reads
   * PATH again before every check (`TaskBlock.freshPath`), and when it
   * can't, says so as the run starts, in a notice under the block's
   * description, which goes when the block runs again or is reset; its log
   * says so too.
   */
  pathNotice: {
    before:
      "A check that didn't find a tool read PATH again, and when it couldn't, said so in a warning in its closed logs, at the check's end",
    after:
      "Every check reads PATH again first, and when it can't, a notice under the block's description says the run used the PATH from before, from the run's start until the block runs again or is reset; the log says so too",
    unpinned:
      "No baseline fixture or old e2e spec makes a read of PATH fail: a fixture's checks find their tools on the PATH the app has. e2e/system.spec.ts tests the notice, with a login shell that fails, and packages/core/src/engine/env.test.ts when the engine posts it and takes it away.",
  },
  /**
   * The trust prompt's checkbox. Today's banner kept "Don't show me this
   * again" in the window's localStorage, by the runbook's path
   * (web/src/components/MDXContainer.tsx:161).
   */
  trustUntilChanged: {
    before:
      "The trust banner's \"Don't show me this again\" stopped asking for the runbook's path, whatever the runbook or its scripts held later",
    after:
      '"Trust this runbook until it changes", unchecked each time the prompt shows, trusts each session that opens on the path while the runbook and each file its blocks name hold what they held; any change asks again, and the prompt names what changed. Choices made in an earlier version aren\'t kept',
    unpinned:
      "No baseline fixture or old e2e spec checks the banner's \"Don't show me this again\": each trusts its runbook in the session it opens. packages/core/src/engine/rememberedTrust.test.ts tests the new behaviour in the engine, packages/core/src/test-utils/sessionDatabaseContract.ts how the sessions database keeps it, packages/app-renderer/src/trustPrompt.test.tsx the prompt, and e2e/trust.spec.ts drives it.",
  },
  /**
   * Template's and TemplateInline's render runs the boilerplate CLI, which
   * today's app lets run as long as it takes. It is stopped past
   * LIMITS.previewTimeLimitMillis (packages/core/src/domain/files/
   * renderTimeLimit.ts), as a command's preview is, for Generate, Update
   * and the next files the block shows.
   */
  templateTimeLimit: {
    before: "A Template's or TemplateInline's render runs as long as it takes",
    after:
      "A render past the command preview's time limit, 2 seconds, is stopped, and the block fails, saying the render took too long",
    unpinned:
      "No fixture or old e2e spec renders a template for that long. blocks/template/block.test.ts stops a render that never ends, for a run and for the next files; blocks/template-inline/block.test.ts gives its renderer the limit, and fails a render stopped at it",
  },
  /**
   * Template's variable a form its `inputsId` names has too
   * (`TaskBlock.inheritsFields`; blocks/template/docs.mdx). It was read-only
   * and synced in the app, and today's test CLI took the imported value over
   * a value a test set for it (cli/test/executor.test.ts, "gives a Template's
   * shared variables the value of the block it imports"), saying nothing.
   */
  inheritedVariable: {
    before:
      "A runbook test's input for a Template variable that a form its inputsId names has too is taken, and the Template renders the test's input",
    after:
      'The input fails the test, naming the variable: "Env" is read-only: its value comes from a form the block reads (`inputsId`). Set it on the form it comes from',
    unpinned:
      "No baseline fixture or old e2e spec sets such a variable. blocks/template/block.test.ts tests that a value typed in it is refused, and blocks/template/cli.test.ts that a test's input for it fails",
  },
  /**
   * Template's "What changed" (blocks/template/docs.mdx). Today's Template
   * waited only for the outputs its files read
   * (web/src/components/mdx/Template/Template.tsx,
   * `computeUnmetOutputDependencies`), so an empty field a file read as
   * `{{ .inputs.X }}` rendered empty.
   */
  templateInputWait: {
    before: "A Template renders an empty field its files read as {{ .inputs.X }} as empty",
    after:
      "Generate waits for the field to have a value, unless it has a default, as a Command waits for the values its env reads",
  },
  /**
   * Today's app waited for a value at the path (web/src/lib/templateUtils.ts,
   * `computeUnmetInputDependencies`), which a field that isn't a map never
   * has. The engine refuses the read when the session opens
   * (packages/core/src/engine/session.ts, `withKeyedReads`).
   */
  keyOfKeylessField: {
    before:
      "A block that reads a key of a field that isn't a map, such as {{ .inputs.region.name }} of a string field, waits forever",
    after:
      "A configuration error at the place it is written, naming the field, its form and its type, which the app, runbooks validate and runbooks test report when they open the runbook",
    unpinned:
      "No baseline fixture reads a key of a field (testdata/ has no {{ .inputs.X.Y }}), and no old e2e spec does. packages/core/src/engine/engine.test.ts, blocks/template/block.test.ts and blocks/template-inline/block.test.ts test the error.",
  },
  /**
   * What a form does with a value typed with `{{ }}` in it, and the chips of
   * a default (blocks/inputs/docs.mdx, "What's different from earlier
   * versions"; docs/src/content/docs/authoring/migrating.mdx). A sensitive
   * field's typed value is the person's secret, so it is never given to the
   * renderer, which would put it in a template's text and its errors.
   */
  sensitiveTypedText: {
    before:
      "A value typed with {{ }} in a sensitive field renders as a template, and the field shows one chip naming the values its default uses",
    after:
      "A sensitive field's typed value is taken as typed, never rendered, and the field shows no chips",
    unpinned:
      "No baseline fixture or old e2e spec types a value with {{ }} into a sensitive field: no runbook_test.yml input in testdata/ holds one, and web/e2e/template-defaults.spec.ts types only plain values. packages/core/src/engine/form.test.ts tests that a sensitive field's typed {{ }} is taken as typed, and that a sensitive field has no parts.",
  },
  /**
   * A form renders each field's templates in the engine, as the runbook
   * opens, before the person trusts it, so they are bounded: the time the
   * fields' templates have between them, the memory of a render, the parts
   * of a value, and the characters of what is entered.
   */
  valueRenderBounds: {
    before:
      "A field's templates render for as long and in as much memory as they take, and a value or an entry of values holds any number of parts and characters",
    after:
      "Each field's templates render within 2 seconds between them, or the field shows an error, and within 1 GiB of memory; a value holds at most 256 parts, and what a person enters in a form at most 1,048,576 characters",
    unpinned:
      "No baseline fixture or old e2e spec comes near a bound: the defaults in testdata/ hold at most three {{ }} each, on lines under 600 characters. packages/core/src/engine/valueTemplates.test.ts tests the parts and the time, form.test.ts the entry's characters, and packages/platform-node/src/integration/layers/wasmWorker.test.ts the memory.",
  },
  /**
   * A typed value that reads a field whose default reads it back can never
   * be worked out. Today's app used the value as typed.
   */
  typedValueLoop: {
    before:
      "A value typed with {{ }} that uses a field whose default uses it back is left as typed, with no error",
    after:
      "The value is an error, and so is that default, each naming the field it reads: a value can't read itself, or a field whose template reads it",
    unpinned:
      "No baseline fixture or old e2e spec types such a value: no runbook_test.yml input in testdata/ holds {{ }}. packages/core/src/engine/form.test.ts tests the error for a value that reads itself, one that reads a default that reads it, and two that read each other, in every order the form lists them.",
  },
  /**
   * Today's app gave the blocks that read a typed value the {{ }} as
   * written until the output it names existed; the rebuild waits for it, as
   * it does for a default.
   */
  typedValueWaits: {
    before:
      "A value typed with {{ }} that uses a block's output gives the blocks that read it the {{ }} as written until that block has run",
    after:
      "The value waits for the block, as a default does, and the blocks that read it wait with it; it shows what it comes to once the block has run",
    unpinned:
      "No baseline fixture or old e2e spec types a value with {{ }} that uses an output: no runbook_test.yml input in testdata/ holds one. packages/core/src/engine/form.test.ts tests that such a value waits for a block that has not run, and that its readers wait with it.",
  },
  /**
   * A value typed in place of a yellow chip, which waits for a block's
   * output, may be that output's secret: the person typed it knowing what
   * the output will be. It shows once the block has run and the output
   * isn't sensitive. So does one typed in place of an output a task's `env`
   * reads, in its next run's chip.
   */
  waitingChipMask: {
    before:
      "A value typed in place of a chip that waits for a block's output shows as typed, in a text box",
    after:
      "It goes in a password box, which the window gets back empty, until the block has run; once it has, and the output isn't a secret, the value shows",
  },
  /**
   * Today's test CLI listed a runbook's configuration errors and failed no
   * test case for them: only a step that ran a block with an error failed.
   */
  testsFailOnConfigErrors: {
    before:
      "A runbook with configuration errors in blocks no step runs passes its test cases; the errors are listed",
    after:
      "Each test case fails before any block runs on the configuration errors of the blocks no config_error step of it names; the first to fail on a set lists them as the window does, and each later one says it has the same; a config_error step expects the errors of the blocks with the id it names, a later block of a repeated id among them, and a case with no errors left is judged by its steps. The error of a block with no id, an error that refuses the runbook, and the error that counts those past the first 100 are expected by no step, so the error-scenarios fixture drops its block with no id",
  },
  /**
   * What a file or folder a block names may hold, and the inputs its files
   * read (`RUNBOOK_FILE_LIMITS`, packages/core/src/document/files.ts;
   * docs/src/content/docs/authoring/migrating.mdx, "Limits"). The loader
   * refuses a path past the first four, and the parse counts the inputs.
   * Today's app reads any path a block names, and any number of inputs.
   */
  fileLimits: {
    before: "A file or folder a block names, and the inputs its files read, have no limit",
    after:
      "A file over 1 MiB, a folder over 8 MiB, 2,000 files and folders or 16 levels, a block whose files read over 1,000 distinct inputs, and each block after the runbook's blocks have read 10,000 between them, is a configuration error at the path the block names",
    unpinned:
      "No baseline fixture or old e2e spec names a path near a limit: of the 140 runbooks under testdata/, blocks/*/testdata/ and e2e/runbooks/ that parse, the largest file a block names is 11,250 bytes (demo2's templates/infra-live-elements/README.md), the largest folder 25,512 bytes in 10 files and folders (that same folder), and the most inputs a runbook's files read is 11 (demo3), 9 in one block (lambda). packages/core/src/test-utils/runbookFilesContract.ts tests the loader's limits for each file system, and packages/core/src/document/parse.test.ts and fileReadsMemory.test.ts the inputs'.",
  },
  /**
   * What reading a runbook may cost (packages/core/src/document/
   * expressionWork.ts, markdownWork.ts and mdx.ts; migrating.mdx,
   * "Limits"): each limit is checked as the runbook is read, so the app
   * is not held for minutes by a runbook that takes them. Today's app
   * reads any runbook, however long that takes.
   */
  slowRunbooks: {
    before:
      "A runbook of any size, and any expression, list, table or nesting in it, opens, however long it takes to read",
    after:
      "A runbook file over 256 KiB, or one that would take seconds to read, doesn't open: a configuration error at the place it passes a limit, for its expressions together (more than an env of about 1,000 closing braces over 10 KB costs), more than 5,000 list items, more than 3,000 of the characters [, *, ~, | and _ that make links, emphasis and tables, or nesting past 100 levels of blocks, elements, quotes and lists, or of the [, { and ( of an expression",
    unpinned:
      "No baseline fixture or old e2e spec has a runbook near one: the largest runbook under testdata/, blocks/ and e2e/ is 22 KB, the one with the most list items (kitchen-sink) has 50, and the deepest of the repository's 87 MDX files goes 17 levels (the comment of MAX_NESTING in mdx.ts). packages/core/src/document/parse.test.ts, mdx.test.ts, expressionWork.test.ts and markdownWork.test.ts test them, and e2e/too-slow.spec.ts and e2e/runbook.spec.ts the window's refusal.",
  },
  /**
   * How long a text the author writes may be before the window stops
   * drawing it as markdown (`MAX_BLOCK_MARKDOWN_CHARS`, packages/core/src/
   * document/markdown.ts; blocks.md, "Long text in a block"). A markdown
   * tree is many times the size of its text, 66 times as measured for
   * 1,000 characters of lists nested 49 deep, and the core builds it
   * again for each view.
   */
  longMarkdown: {
    before:
      "A block's description, a text prop that is inline markdown, a form field's description, a step of text in instruction mode, and the help a sign-in block shows under its sign-in methods are drawn as markdown, however long",
    after:
      "Over 1,000 characters, as written, each is drawn as plain text, its markdown marks as written",
    unpinned:
      "No baseline fixture or old e2e spec has one over 1,000 characters: the longest description of a block under testdata/, blocks/ and e2e/ is 202 characters (193 in testdata/), and while `runbooks test` ran their fixtures, the longest description of a field was 394, of a step of instruction text 260, and of a sign-in method's markdown 567. packages/core/src/document/markdown.test.ts, engine/engine.test.ts, engine/form.test.ts and engine/credentials.test.ts test it.",
  },
  /**
   * The rebuilt app keeps its sessions in `v1`, in a database of its own,
   * and reads nothing of today's, which sit in `v0` in the same user data
   * folder (packages/app-main/src/system/userData.ts). Left there, they
   * would sit on the disk unread, with the sign-in files of each session.
   */
  earlierSessionsRemoved: {
    before: "An earlier version's saved sessions stay in the user data folder's v0",
    after:
      "The first start of the packaged app removes v0, with each session's folder (which holds the repositories its blocks cloned, so a commit not pushed from one is deleted with it) and sign-in files, and the saved sessions don't carry over. An app that isn't packaged never removes it",
    unpinned:
      "No baseline fixture or old e2e spec keeps sessions across versions. packages/app-main/src/system/todaysSessions.test.ts tests what is removed and what never is, and e2e/saved-sessions.spec.ts launches the app, packaged and not, on a user data folder that holds a v0.",
  },
  /**
   * The token variables gh and glab read stay out of every git GitClone
   * runs (`FORGE_TOKENS` in blocks/git-clone/run.ts). Today's git ran with
   * the app's environment (electron/main/ipc/git.ts, gitSpawnEnv), where a
   * credential helper of the person's could answer any host with one.
   */
  forgeTokensOutOfGit: {
    before:
      "A clone's git runs with the app's environment, so a credential helper such as gh auth git-credential can answer any host with a GH_TOKEN or GITHUB_TOKEN there",
    after:
      "A clone's git runs without GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN, GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN and CI_JOB_TOKEN; the token for the URL's host goes as the clone's own header, and a GH_TOKEN envFrom gives reaches no helper",
    unpinned:
      "No baseline fixture or old e2e spec clones through a credential helper that reads a token from git's environment: the fixtures that clone blank GITHUB_TOKEN and GH_TOKEN (feature-demos/git-clone, kitchen-sink, next-app). blocks/git-clone/block.test.ts (\"a forge's token among the run's variables\") and cli.test.ts, with blocks/git-clone/testdata/credential-helper, test the new behaviour.",
  },
  /**
   * Which token a clone sends without `gitAuthId`. Today's GitClone knew the
   * provider of a URL only by its host's name (electron/main/ipc/git.ts:
   * gitlab.com, or `isGitHubHost` with no known hosts), so a GitHub
   * Enterprise Server or self-managed GitLab clone got no token without a
   * login. The rule the token is read by is packages/core/src/domain/git/token-host.ts.
   */
  cloneTokenByHost: {
    before:
      "Without gitAuthId, a clone sends a session token only to github.com, a GHE.com tenant or gitlab.com, and a self-managed GitLab instance needs gitAuthId",
    after:
      "Without gitAuthId, the GitHub or GitLab token among the block's variables goes to the host it is for, whatever its name, and a clone with both for the URL's host fails, saying to name the login in gitAuthId",
    unpinned:
      'No baseline fixture or old e2e spec clones a GitHub Enterprise Server or self-managed GitLab host, or has both tokens for one host: none sets GITHUB_HOST, GH_HOST or GITLAB_HOST for a clone. blocks/git-clone/block.test.ts ("the token a clone sends") and packages/core/src/domain/git/token-host.test.ts test the new behaviour.',
  },
  /**
   * The provider of a pull request block without `provider`. Today's took
   * origin's host name, then GitHub (GitPullRequest.mdx, "Provider
   * detection"); the rebuilt one reads the tokens the run has, so a
   * self-managed GitLab named by GITLAB_HOST needs no `provider`.
   */
  pullRequestProviderByToken: {
    before:
      "Without provider or a login, the provider is GitHub for an origin on github.com or a GHE.com tenant, GitLab for one on gitlab.com, and GitHub otherwise",
    after:
      "Without provider or a login, the provider is the one whose token the run has, or of two, the one whose token is for origin's host; two for it, neither, or none fail the run, saying what to set",
    unpinned:
      "A pull request block pushes, so no runbook test runs one, and the old e2e specs that open a runbook with one (electron/e2e/kitchen-sink.spec.ts, web/e2e/test-sample-runbooks.spec.ts) check only that it renders. blocks/git-pull-request/block.test.ts tests the new behaviour.",
  },
  /**
   * A block that takes `gitAuthId` and leaves it out, in a runbook with one
   * git credential block (packages/core/src/document/parse.ts,
   * `unnamedGitCredentials`). Today's app warned of nothing, and its GitHub
   * repository browser used any GitHub token the session held. The rebuilt
   * browser and Labels list only through `gitAuthId`, so the warning says
   * to name the block. No patch adds `gitAuthId` to the fixtures that warn:
   * a warning fails no runbook test. In feature-demos/git-clone, naming the
   * block would make the clones wait for a sign-in that
   * generic-clone-public-repo and clone-with-show-file-tree-false never step.
   * kitchen-sink's clone-test would pass either way, as its only test that
   * steps the clone signs in first; it stays unnamed as the window's sample
   * of the warning, which e2e/kitchen-sink.spec.ts expects.
   */
  unnamedGitCredential: {
    before:
      "A GitClone or pull request block with no gitAuthId, in a runbook with one git credential block, has no warning",
    after:
      "It has a configuration warning that names the block to write in gitAuthId, says what the block lacks without it, and says the block then waits for it to sign in",
  },
  /**
   * GitAuth's hint when detection finds no login (`nothingFoundHintOf`,
   * blocks/git-auth/block.ts). Today's app asked main whether gh and glab
   * were installed (vcs:cli-status) to pick one of two hints. The rebuilt
   * block says one that holds either way, so nothing probes for the CLI.
   */
  cliInstallHint: {
    before:
      "Signed out with nothing found, GitAuth says to run 'gh auth login' when gh is installed, and to install the GitHub CLI (gh) when it isn't; on GitLab, glab and the GitLab CLI",
    after:
      "It says one hint either way: run 'gh auth login' (install the GitHub CLI first if you don't have it), with glab and the GitLab CLI on GitLab, and --hostname and the host it pins when that isn't the provider's public one",
  },
  /**
   * A host picked in the signed-out GitAuth form (CheckAgain with
   * `targets`, packages/core/src/engine/credentials.ts, `lookAt`). Today's
   * GitAuth ran its detection again at the host picked
   * (web/src/components/mdx/GitAuth/GitAuth.tsx) and signed in with what it
   * found, as a block locked to its provider does at start. The rebuilt
   * block looks there alone, on a provider of its own, and offers what it
   * finds to confirm: the person picked a host to look at, not a login.
   */
  hostPickConfirms: {
    before:
      "Signed out, picking a host in a GitAuth locked to its provider looks for a login there, in gh, glab and the environment, and signs in with the one it finds",
    after:
      "It looks at that host alone and offers what it finds there to confirm with Use this login; nothing found leaves the form on the host picked. Switch host's form looks at none",
    unpinned:
      "No baseline fixture can pick a host, and the old e2e spec that picks one (electron/e2e/vcs-auth.spec.ts:391's restart) checks only its recent badge, which recentHosts drops. packages/core/src/engine/credentials.test.ts, packages/app-renderer/src/authView.test.tsx and e2e/git-auth.spec.ts test the new behaviour.",
  },
  /**
   * A boilerplate.yml's settings, read as the vendored Boilerplate CLI reads
   * them (`readBoilerplateConfig`, packages/core/src/domain/boilerplate/
   * config.ts; boilerplate.mdx's variable properties, and blocks/template/
   * docs.mdx). Today's form read a `type` in any case and any other as
   * `string`, a number or true/false `name` or `description` as its text,
   * and an `order:` with no value as 0, and the render check read a
   * dependency's and a `skip_files` entry's settings leniently, where
   * Boilerplate refuses each, so a form could stand for a config that a
   * Template then failed to render. The error-scenarios fixture's
   * `unsupported-type` Inputs, whose `type` is custom_unsupported_type, is an
   * error now: its patch expects it with a config_error step, and drops the
   * input for its field, since a block with an error holds no values. No
   * other fixture holds a setting Boilerplate refuses.
   */
  strictBoilerplateConfig: {
    before:
      "A variable's `type` the form doesn't know reads as `string`, one of the seven in another case, such as `Enum`, as that type, a number or true/false `name` or `description` as its text, and an `order:` with no value as 0; the render check takes a dependency's or a `skip_files` entry's settings of another kind, and Boilerplate refuses them as it renders",
    after:
      "A setting Boilerplate refuses is a configuration error at its line, saying what to write: any `type` but `string`, `int`, `float`, `bool`, `list`, `map` or `enum` in lowercase, or none, which is `string`; a `name` or `description` that isn't text; an `order` that isn't a whole number; `options:` on a variable that isn't an `enum`. Each is an error in an `<Inputs>` form and a `<Template>` form, and now in a dependency's variables too, in an entry of `dependencies` and in its own `boilerplate.yml`, which the render check reads: the form already refused `options:` on a variable that isn't an `enum`, so only a dependency's is new. A `<Template>` also reads each dependency's and `skip_files` entry's settings, and the `boilerplate.yml` of each dependency whose `template-url` names its folder without a value, such as `./shared` or `{{ templateFolder }}/../shared`, when the runbook opens, even one its `skip` skips. A dependency whose `template-url` holds a value, such as `{{ .Folder }}/shared`, is checked when the template renders. In a dependency, an enum's options from a block's output are newly refused, since Runbooks fills in none there; so, in a dependency's own `boilerplate.yml`, are `{ value, label }` options and an empty list, and, in either, `validations` that aren't a list. `Enum` says to write `enum`, and `name: 7` to write `\"7\"`",
  },
}

/** Each patch, by file name in `behaviour-changes/`, and the changes it applies. */
export const PATCHES: Record<string, ReadonlyArray<BehaviourChange>> = {
  "runbook-execution-model.patch": ["runbookEnv", "cd"],
  "prerequisites.patch": ["runbookEnv", "requiredTitle"],
  "finish.patch": ["runbookEnv", "requiredTitle"],
  "demo2.patch": ["requiredTitle", "templateInputWait"],
  "homepage-demo.patch": ["requiredTitle"],
  "run-order.patch": ["runbookEnv"],
  "show-when-block.patch": ["runbookEnv"],
  "dual-clone.patch": ["cd"],
  "file-workspace.patch": ["repository"],
  "github-pull-request.patch": ["repository"],
  "next-app.patch": ["repository"],
  "kitchen-sink.patch": ["runbookEnv", "cd", "repository"],
  "error-scenarios.patch": ["testsFailOnConfigErrors", "strictBoilerplateConfig"],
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
