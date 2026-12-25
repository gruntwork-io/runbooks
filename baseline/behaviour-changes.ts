import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import type { E2E_SPECS, STEP_0_E2E_SPECS } from "./baseline.ts"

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
  | "agentStops"
  | "unsubmittedReader"
  | "stepWaitsForSubmit"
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
  | "earlierSessionsNotResumed"
  | "forgeTokensOutOfGit"
  | "cloneTokenByHost"
  | "pullRequestProviderByToken"
  | "unnamedGitCredential"
  | "cliInstallHint"
  | "hostPickConfirms"
  | "sensitiveFileNames"
  | "strictBoilerplateConfig"
  | "undeclaredOutputRead"
  | "filesPanelFillsWidth"
  | "clonedTemplate"
  | "dirPickerRepository"
  | "celebratesOnce"
  | "cliTokenFiles"
  | "signInPrefix"
  | "signInIds"
  | "signInSourceOutputs"
  | "envFromTargets"
  | "boilerplateBin"
  | "nameLimit"
  | "iframeValuesAfterTrust"

type OldSpec = (typeof E2E_SPECS)[number] | (typeof STEP_0_E2E_SPECS)[number]

interface Change {
  readonly before: string
  readonly after: string
  readonly unpinned?: string
  readonly oldSpecs?: ReadonlyArray<OldSpec>
  readonly removes?: ReadonlyArray<`${string}.${string}`>
}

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
    before:
      "Every script keeps the person's environment, except in a runbook with an <AwsAuth> block: there no script gets the person's AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY or AWS_SESSION_TOKEN, and each script after the block signs in gets the block's keys, whether it names the block or not",
    after:
      "Every script keeps the person's environment, less the variables of the sign-in blocks in its runbook, which it gets only from the one it names in envFrom. A warning at load names a sign-in block that no block names, when a script after it names no sign-in block",
    unpinned:
      "The fixtures' tests already blank the credential variables they care about, and the runs that read credentials without naming a block use gh or az, which read their own config files, and are skipped in tests. The per-run environment builder (packages/core/src/engine/env.test.ts) tests a runbook with a sign-in block and one without.",
  },
  generateButton: {
    before: "TemplateInline with generateFile writes on mount",
    after: "Writes after a click on Generate",
    oldSpecs: ["electron/e2e/kitchen-sink.spec.ts", "electron/e2e/files-panel.spec.ts"],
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
    after: "Must name its repository, and a warning says so at load",
  },
  scriptTemplates: {
    before: "A script's {{ .inputs.X }} and {{ .outputs.B.K }} are filled in before it runs",
    after: "The script runs as written; a value reaches it only through the block's env",
    oldSpecs: ["electron/e2e/concurrent-runs.spec.ts", "electron/e2e/sessions.spec.ts"],
  },
  metadataElements: {
    before: "A runbook's <style>, <link>, <meta> and <base> reach the window",
    after: "A configuration error; restyle an element with its style prop",
    unpinned:
      "No fixture or spec's runbook has one. The only hits are pages a frame loads (testdata/feature-demos/iframe/assets, and iframe.spec.ts's LOCAL_PAGE), not runbooks. packages/core/src/document/security.test.ts tests each refusal.",
  },
  inlineCommandReloads: {
    before:
      "With --watch --disable-live-file-reload, a reload shows an edited inline command but runs the one opened",
    after: "Runs the edited one; only script files keep their text until reloaded from their block",
    oldSpecs: ["electron/e2e/watch-mode.spec.ts"],
  },
  agentTools: {
    before:
      "The ten MCP tools take a block_id and answer today's shapes, such as { started, needsReview }",
    after:
      "They keep their names, take the engine command's payload (session, block) and answer { result }, its success",
    oldSpecs: ["electron/e2e/agent-access.spec.ts"],
  },
  agentStops: {
    before: "An agent's cancel_block presses any block's Stop button",
    after:
      "It stops an agent's run at once, and waits for the person's approval to stop or reset what the person started, while Ask me before an agent runs a block, uses a login, or stops or resets what I started is on",
    unpinned:
      "No baseline fixture or old e2e spec has an agent stop a block. packages/core/src/engine/agentStops.test.ts and e2e/agent-access.spec.ts test the new behaviour.",
  },
  unsubmittedReader: {
    before:
      "An agent's run of a reader of an unsubmitted form answers needsReview, naming the form's fields",
    after: "It is Refused: Blocked, waiting for the form's values",
    oldSpecs: ["electron/e2e/agent-access.spec.ts"],
  },
  stepWaitsForSubmit: {
    before:
      "A step that reads a form changed and never submitted runs with the values the form started with",
    after: "It waits, naming the form, until the form is submitted or changed back",
    unpinned:
      "No baseline fixture or old e2e spec runs a step after typing in a form it reads with no Submit. packages/core/src/engine/unsubmittedForm.test.ts and e2e/inputs.spec.ts test the new behaviour.",
  },
  requiredTitle: {
    before: 'Thirteen blocks default their title, such as <Finish>\'s "Finish this runbook"',
    after: "They require title; one without, or with a blank one, is a configuration error",
  },
  templateGenerate: {
    before:
      "A Template that generated renders again as an input changes, writing its files and removing the ones its earlier run wrote that it no longer gives",
    after:
      "Generate, then changes: once generated, with Auto-accept on, the default, a person's change writes at once as before (in a form never submitted, at its Submit), and an AI agent's change, or every change with Auto-accept off, waits in the Files panel's Pending tab until the person accepts it. A file the person edited follows For a file you changed: by default it is written over, as before, or it is kept, or held in Pending for a choice",
    oldSpecs: ["electron/e2e/files-panel.spec.ts"],
  },
  localCheckout: {
    before: "GitClone's local checkout takes any folder, an absolute path included",
    after:
      "It is a folder in the session's working folder, named relative to it; a checkout at any other path is adopted, cloned with `git clone --no-local` into the session's working folder",
    oldSpecs: ["electron/e2e/sessions.spec.ts", "electron/e2e/files-panel.spec.ts"],
  },
  caCertHarvest: {
    before: "Listing GitLab hosts trusts each CA file glab's config names in a host's ca_cert",
    after: "Only the custom CA setting adds a CA to trust",
    oldSpecs: ["electron/e2e/vcs-auth.spec.ts"],
  },
  degradedSignIn: {
    before:
      "A token whose host's certificate chain isn't trusted (kind tls) signs in once gh or glab validates it, after a trust refresh and one retry: degraded auth. An expired or wrong-host certificate (server-cert) never did",
    after: "It stays unreachable, with the TLS error",
    oldSpecs: ["electron/e2e/vcs-auth.spec.ts"],
  },
  recentHosts: {
    before:
      "GitAuth's host lists remember the GitHub and GitLab hosts signed in to before, across restarts, and reselect the host picked last (lastSelectedGitHubHost and lastSelectedGitLabHost, electron/main/recent-hosts.ts:9-12)",
    after: "Nothing remembers a host, or reselects the host picked last",
    oldSpecs: ["electron/e2e/vcs-auth.spec.ts"],
  },
  submitStays: {
    before: "A submitted form hides Submit",
    after: "It shows Submit, with Undo Submit beside it",
    oldSpecs: ["electron/e2e/sessions.spec.ts"],
  },
  themeInSettings: {
    before: "The theme is kept in the window's localStorage (runbooks-theme) and main's theme.json",
    after:
      "It is kept in settings.json with the other settings. The first start takes theme.json's, and nothing writes theme.json",
    oldSpecs: ["electron/e2e/theme.spec.ts"],
  },
  pageStoragePerSession: {
    before: "A runbook's local pages keep one storage for the runbook, across its sessions",
    after:
      "Each session's local pages have storage of their own: a new session of the runbook (Start New Session, or the next launch after a finished run) starts them empty",
    oldSpecs: ["electron/e2e/iframe.spec.ts"],
  },
  markedDonePerSession: {
    before:
      "A step marked done in instruction mode stays marked for the runbook, in localStorage, across its sessions and restarts",
    after:
      "The session holds the mark: a new session of the runbook (Start New Session, or the next launch after a finished run) starts with no step marked",
    oldSpecs: ["web/e2e/instruction-mode.spec.ts"],
  },
  existingFolder: {
    before:
      "A clone into a folder already there asks to Delete & Clone or Cancel; an agent's clone deletes it with overwrite: true; runbooks test clones into it, which git refuses unless it is empty",
    after:
      "It asks to Delete & Clone, Use existing or Cancel; only the person deletes it, as an agent's delete is Forbidden; a runbook test's step that meets it fails unless its answer says delete or use",
    unpinned:
      "No fixture clones into a folder already there, or into an empty one an earlier step made, and no old e2e spec has an agent clone. dual-clone's overwrite dialog (web/e2e/test-sample-runbooks.spec.ts:686) asks Delete & Clone or Cancel, which still do as they did: the gate maps it to e2e/git-clone.spec.ts, which tests the three answers, as blocks/git-clone/testdata/existing-folder's runbook test and packages/core/src/engine/question.test.ts do the test CLI's and an agent's",
  },
  plainHttpGitLab: {
    before:
      "A GitLab instanceUrl over http:// gets the token unencrypted, with nothing in the runbook saying so, and an environment GITLAB_HOST over http:// binds its token to that host, checked over https:// (src/domain/gitlab/auth.ts, mayAutoSendEnvToken)",
    after:
      "An http:// instanceUrl or GitLab host is a configuration error unless the block sets allowPlainHttp, which is itself one on a block that pins no GitLab instance. A detection source's GitLab host over http:// gives no token, but a block's outputs at the instance the block pins",
    unpinned:
      "No baseline fixture, kitchen-sink runbook, testdata runbook or old e2e spec names a GitLab instance over http://, in a prop or in GITLAB_HOST. The new behaviour is tested by blocks/git-auth/block.test.ts, packages/core/src/domain/gitAuth/provider.test.ts, blocks/git-auth/testdata/misconfigured and detect, and e2e/git-auth.spec.ts's sign-in test",
  },
  commandPreview: {
    before:
      "Run runs with the values at the click, whatever the block showed; the env list prints a sensitive input field's value in clear",
    after:
      "Run runs the run the block drew, or doesn't run and shows it again; a sensitive value shows by its name only",
    unpinned:
      "No baseline fixture or old e2e spec clicks Run across a change to what the block reads, or reads a sensitive value from an env list: kitchen-sink.spec.ts checks only that its sensitive field is a password input. nextRun.test.tsx and approvalRequest.test.tsx test the new behaviour, and e2e/command.spec.ts's command preview test drives it.",
  },
  waitingChipLinks: {
    before:
      "Clicking a chip that waits for a block's output puts a box in its place to type a value",
    after:
      "It goes to that block and focuses it; the pencil beside the chip puts the box in its place",
    oldSpecs: ["web/e2e/template-defaults.spec.ts"],
  },
  cloneLimits: {
    before:
      "A GitClone's clone, and a remote runbook's, runs until git ends, however long it takes and however much it writes",
    after:
      "A run stops, and fails, at 10 minutes, an adopted checkout's among them, and a clone from Git URL at 2 GiB, 100,000 files and folders, or a path longer than the system opens; an adopted checkout's clone and a folder Use existing takes aren't measured. A remote runbook's clone stops at all four",
    unpinned:
      "No baseline fixture or old e2e spec clones a repository that takes 10 minutes, 2 GiB or 100,000 files and folders, or holds a path longer than the system opens: the largest they clone is gruntwork-io/runbooks, about 1,500 files and 150 MB. blocks/git-clone/block.test.ts and cli.test.ts test the new behaviour, and packages/platform-node/src/layers/GitCliClient.test.ts a remote runbook's clone.",
  },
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
      "The runbook's name, as the title bar shows it, goes first, with the session's in brackets: <runbook> (<session>) - Gruntwork Runbooks",
    oldSpecs: ["electron/e2e/sessions.spec.ts"],
  },
  leastWidth: {
    before: "The window can be made as narrow as 800 pixels",
    after:
      "As narrow as 1024 pixels: the layouts for a narrower page show only when it is zoomed in. The header gives way by its own width, the session's name below 940 of its pixels, and keeps the runbook's name and the Menu at every width and zoom",
    unpinned:
      "No baseline fixture reads the window's size. The old find-in-page, long-paths and runbook-scrollbar specs size the window 900 wide for the layout below 1250px; their counterparts in e2e/ size it 1024 wide, which shows that layout too. e2e/title-bar.spec.ts asserts the least size and the title bar at it, and e2e/header.spec.ts its layout at every width and zoom.",
  },
  stepCountButton: {
    before: "The title bar's count of the steps done is text",
    after:
      "It is text still, shown at every width, and a Next step button, also on Cmd or Ctrl and J and in the command palette, goes to the first step left that can be done, and while the trust notice shows, to it",
    unpinned:
      "No baseline fixture or old e2e spec reads or clicks the count. packages/app-renderer/src/titleBar.test.tsx and nextStep.test.tsx test the count and the button, and e2e/title-bar.spec.ts and header.spec.ts drive them.",
  },
  dirPickerAfterTrust: {
    before: "DirPicker's dropdowns list the folders under its root as the runbook opens",
    after:
      "They list them once the runbook is trusted, and the trust notice says it can list folders in the runbook's folder, or in a repository it uses; until then the block says so, with no dropdown, and the path can be typed",
    unpinned:
      "No baseline fixture or old e2e spec reads DirPicker's dropdowns before trust: kitchen-sink.spec.ts checks only that its DirPicker shows its title and no error, which it still does. blocks/dir-picker/View.test.tsx, packages/core/src/engine/formViewData.test.ts and packages/app-renderer/src/trustPrompt.test.tsx test the new behaviour, and e2e/dir-picker.spec.ts drives it.",
  },
  pathNotice: {
    before:
      "A check that didn't find a tool read PATH again, and when it couldn't, said so in a warning in its closed logs, at the check's end",
    after:
      "Every check reads PATH again first, and when it can't, a notice under the block's description says the run used the PATH from before, from the run's start until the block runs again or is reset; the log says so too",
    unpinned:
      "No baseline fixture or old e2e spec makes a read of PATH fail: a fixture's checks find their tools on the PATH the app has. e2e/system.spec.ts tests the notice, with a login shell that fails, and packages/core/src/engine/env.test.ts when the engine posts it and takes it away.",
  },
  trustUntilChanged: {
    before:
      "The trust banner's \"Don't show me this again\" stopped asking for the runbook's path, whatever the runbook or its scripts held later",
    after:
      '"Trust this runbook until it changes", unchecked each time the prompt shows, trusts each session that opens on the path while the runbook and each file its blocks name hold what they held; any change asks again, and the prompt names what changed. Choices made in an earlier version aren\'t kept',
    unpinned:
      "No baseline fixture or old e2e spec checks the banner's \"Don't show me this again\": each trusts its runbook in the session it opens. packages/core/src/engine/rememberedTrust.test.ts tests the new behaviour in the engine, packages/core/src/test-utils/sessionDatabaseContract.ts how the sessions database keeps it, packages/app-renderer/src/trustPrompt.test.tsx the prompt, and e2e/map/walk.spec.ts drives it.",
  },
  templateTimeLimit: {
    before: "A Template's or TemplateInline's render runs as long as it takes",
    after:
      "A Template's render past a minute, and a TemplateInline's past 2 seconds, is stopped, and the block fails, saying the render took too long",
    unpinned:
      "No fixture or old e2e spec renders a template for that long. blocks/template/block.test.ts, on the test's clock, stops a render that never ends, for a run and for the next files, and ends one the person stops; blocks/template-inline/block.test.ts gives its renderer the limit, and fails a render stopped at it",
  },
  inheritedVariable: {
    before:
      "A runbook test's input for a Template variable that a form its inputsId names has too is taken, and the Template renders the test's input",
    after:
      'The input fails the test, naming the variable: "Env" is read-only: its value comes from a form the block reads (`inputsId`). Set it on the form it comes from',
    unpinned:
      "No baseline fixture or old e2e spec sets such a variable. blocks/template/block.test.ts tests that a value typed in it is refused, and blocks/template/cli.test.ts that a test's input for it fails",
  },
  templateInputWait: {
    before: "A Template renders an empty field its files read as {{ .inputs.X }} as empty",
    after:
      "Generate waits for the field to have a value, unless it has a default, as a Command waits for the values its env reads",
  },
  keyOfKeylessField: {
    before:
      "A block that reads a key of a field that isn't a map, such as {{ .inputs.region.name }} of a string field, waits forever",
    after:
      "A configuration error at the place it is written, naming the field, its form and its type, which the app, runbooks validate and runbooks test report when they open the runbook",
    unpinned:
      "No baseline fixture reads a key of a field (testdata/ has no {{ .inputs.X.Y }}), and no old e2e spec does. packages/core/src/engine/engine.test.ts, blocks/template/block.test.ts and blocks/template-inline/block.test.ts test the error.",
  },
  sensitiveTypedText: {
    before:
      "A value typed with {{ }} in a sensitive field renders as a template, and the field shows one chip naming the values its default uses",
    after:
      "A sensitive field's typed value is taken as typed, never rendered, and the field shows no chips",
    unpinned:
      "No baseline fixture or old e2e spec types a value with {{ }} into a sensitive field: no runbook_test.yml input in testdata/ holds one, and web/e2e/template-defaults.spec.ts types only plain values. packages/core/src/engine/form.test.ts tests that a sensitive field's typed {{ }} is taken as typed, and that a sensitive field has no parts.",
  },
  valueRenderBounds: {
    before:
      "A field's templates render for as long and in as much memory as they take, and a value or an entry of values holds any number of parts and characters",
    after:
      "Each field's templates render within 2 seconds between them, or the field shows an error, and within 1 GiB of memory; a value holds at most 256 parts, and what a person enters in a form at most 1,048,576 characters",
    unpinned:
      "No baseline fixture or old e2e spec comes near a bound: the defaults in testdata/ hold at most three {{ }} each, on lines under 600 characters. packages/core/src/engine/valueTemplates.test.ts tests the parts and the time, form.test.ts the entry's characters, and packages/platform-node/src/integration/layers/wasmWorker.test.ts the memory.",
  },
  typedValueLoop: {
    before:
      "A value typed with {{ }} that uses a field whose default uses it back is left as typed, with no error",
    after:
      "The value is an error, and so is that default, each naming the field it reads: a value can't read itself, or a field whose template reads it",
    unpinned:
      "No baseline fixture or old e2e spec types such a value: no runbook_test.yml input in testdata/ holds {{ }}. packages/core/src/engine/form.test.ts tests the error for a value that reads itself, one that reads a default that reads it, and two that read each other, in every order the form lists them.",
  },
  typedValueWaits: {
    before:
      "A value typed with {{ }} that uses a block's output gives the blocks that read it the {{ }} as written until that block has run",
    after:
      "The value waits for the block, as a default does, and the blocks that read it wait with it; it shows what it comes to once the block has run",
    unpinned:
      "No baseline fixture or old e2e spec types a value with {{ }} that uses an output: no runbook_test.yml input in testdata/ holds one. packages/core/src/engine/form.test.ts tests that such a value waits for a block that has not run, and that its readers wait with it.",
  },
  waitingChipMask: {
    before:
      "A value typed in place of a chip that waits for a block's output shows as typed, in a text box",
    after:
      "It goes in a password box, which the window gets back empty, until the block has run; once it has, and the output isn't a secret, the value shows",
    oldSpecs: ["web/e2e/script-env.spec.ts", "web/e2e/template-defaults.spec.ts"],
  },
  testsFailOnConfigErrors: {
    before:
      "A runbook with configuration errors in blocks no step runs passes its test cases; the errors are listed",
    after:
      "Each test case fails before any block runs on the configuration errors of the blocks no config_error step of it names; the first to fail on a set lists them as the window does, and each later one says it has the same; a config_error step expects the errors of the blocks with the id it names, a later block of a repeated id among them, and a case with no errors left is judged by its steps. The error of a block with no id, an error that refuses the runbook, and the error that counts those past the first 100 are expected by no step, so the error-scenarios fixture drops its block with no id",
  },
  fileLimits: {
    before: "A file or folder a block names, and the inputs its files read, have no limit",
    after:
      "A file over 1 MiB, a folder over 8 MiB, 2,000 files and folders or 16 levels, a block whose files read over 1,000 distinct inputs, and each block after the runbook's blocks have read 10,000 between them, is a configuration error at the path the block names",
    unpinned:
      "No baseline fixture or old e2e spec names a path near a limit: of the 140 runbooks under testdata/, blocks/*/testdata/ and e2e/runbooks/ that parse, the largest file a block names is 11,250 bytes (demo2's templates/infra-live-elements/README.md), the largest folder 25,512 bytes in 10 files and folders (that same folder), and the most inputs a runbook's files read is 11 (demo3), 9 in one block (lambda). packages/core/src/test-utils/runbookFilesContract.ts tests the loader's limits for each file system, and packages/core/src/document/parse.test.ts and fileReadsMemory.test.ts the inputs'.",
  },
  slowRunbooks: {
    before:
      "A runbook of any size, and any expression, list, table or nesting in it, opens, however long it takes to read",
    after:
      "A runbook file over 256 KiB, or one that would take seconds to read, doesn't open: a configuration error at the place it passes a limit, for its expressions together (more than an env of about 1,000 closing braces over 10 KB costs), more than 5,000 list items, more than 3,000 of the characters [, *, ~, | and _ that make links, emphasis and tables, or nesting past 100 levels of blocks, elements, quotes and lists, or of the [, { and ( of an expression",
    unpinned:
      "No baseline fixture or old e2e spec has a runbook near one: the largest runbook under testdata/, blocks/ and e2e/ is 22 KB, the one with the most list items (kitchen-sink) has 50, and the deepest of the repository's 87 MDX files goes 17 levels (the comment of MAX_NESTING in mdx.ts). packages/core/src/document/parse.test.ts, mdx.test.ts, expressionWork.test.ts and markdownWork.test.ts test them, and e2e/too-slow.spec.ts and e2e/runbook.spec.ts the window's refusal.",
  },
  longMarkdown: {
    before:
      "A block's description, a text prop that is inline markdown, a form field's description, a step of text in instruction mode, and the help a sign-in block shows under its sign-in methods are drawn as markdown, however long",
    after:
      "Over 1,000 characters, as written, each is drawn as plain text, its markdown marks as written",
    unpinned:
      "No baseline fixture or old e2e spec has one over 1,000 characters: the longest description of a block under testdata/, blocks/ and e2e/ is 202 characters (193 in testdata/), and while `runbooks test` ran their fixtures, the longest description of a field was 394, of a step of instruction text 260, and of a sign-in method's markdown 567. packages/core/src/document/markdown.test.ts, engine/engine.test.ts, engine/form.test.ts and engine/credentials.test.ts test it.",
  },
  earlierSessionsNotResumed: {
    before:
      "An earlier version resumes the sessions it saved in the user data folder's v0, where 0.35 also keeps their Azure CLI sign-ins as plain files, in v0/sessions/credentials",
    after:
      "Those sessions aren't read, listed or resumed. Their files stay in v0, with the repositories their blocks cloned, and the packaged app says once where their folders are. It deletes only v0/sessions/credentials. An app that isn't packaged does none of this",
    unpinned:
      "No baseline fixture or old e2e spec keeps sessions across versions. packages/app-main/src/system/earlierSessions.test.ts tests what is deleted and what never is, and e2e/saved-sessions.spec.ts launches the app, packaged and not, on a user data folder that holds a v0.",
  },
  forgeTokensOutOfGit: {
    before:
      "A clone's git runs with the app's environment, so a credential helper such as gh auth git-credential can answer any host with a GH_TOKEN or GITHUB_TOKEN there",
    after:
      "A clone's git runs without GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN, GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN and CI_JOB_TOKEN; the token for the URL's host goes as the clone's own header, and a GH_TOKEN envFrom gives reaches no helper",
    unpinned:
      "No baseline fixture or old e2e spec clones through a credential helper that reads a token from git's environment: the fixtures that clone blank GITHUB_TOKEN and GH_TOKEN (feature-demos/git-clone, kitchen-sink, next-app). blocks/git-clone/block.test.ts (\"a forge's token among the run's variables\") and cli.test.ts, with blocks/git-clone/testdata/credential-helper, test the new behaviour.",
  },
  cloneTokenByHost: {
    before:
      "Without gitAuthId, a clone sends a session token only to github.com, a GHE.com tenant or gitlab.com, and a self-managed GitLab instance needs gitAuthId",
    after:
      "Without gitAuthId, the GitHub or GitLab token among the block's variables goes to the host it is for, whatever its name, and a clone with both for the URL's host fails, saying to name the login in gitAuthId",
    unpinned:
      'No baseline fixture or old e2e spec clones a GitHub Enterprise Server or self-managed GitLab host, or has both tokens for one host: none sets GITHUB_HOST, GH_HOST or GITLAB_HOST for a clone. blocks/git-clone/block.test.ts ("the token a clone sends") and packages/core/src/domain/git/token-host.test.ts test the new behaviour.',
  },
  pullRequestProviderByToken: {
    before:
      "Without provider or a login, the provider is GitHub for an origin on github.com or a GHE.com tenant, GitLab for one on gitlab.com, and GitHub otherwise",
    after:
      "Without provider or a login, the provider is the one whose token the run has, or of two, the one whose token is for origin's host; two for it, neither, or none fail the run, saying what to set",
    unpinned:
      "A pull request block pushes, so no runbook test runs one, and the old e2e specs that open a runbook with one (electron/e2e/kitchen-sink.spec.ts, web/e2e/test-sample-runbooks.spec.ts) check only that it renders. blocks/git-pull-request/block.test.ts tests the new behaviour.",
  },
  unnamedGitCredential: {
    before:
      "A GitClone or pull request block with no gitAuthId, in a runbook with one git credential block, has no warning",
    after:
      "It has a configuration warning that names the block to write in gitAuthId, says what the block lacks without it, and says the block then waits for it to sign in",
    oldSpecs: ["electron/e2e/kitchen-sink.spec.ts"],
  },
  cliInstallHint: {
    before:
      "Signed out with nothing found, GitAuth says to run 'gh auth login' when gh is installed, and to install the GitHub CLI (gh) when it isn't; on GitLab, glab and the GitLab CLI",
    after:
      "It says one hint either way: run 'gh auth login' (install the GitHub CLI first if you don't have it), with glab and the GitLab CLI on GitLab, and --hostname and the host it pins when that isn't the provider's public one",
    oldSpecs: ["electron/e2e/vcs-auth.spec.ts"],
  },
  hostPickConfirms: {
    before:
      "Signed out, picking a host in a GitAuth locked to its provider looks for a login there, in gh, glab and the environment, and signs in with the one it finds",
    after:
      "It looks at that host alone and offers what it finds there to confirm with Use this login; nothing found leaves the form on the host picked. Switch host's form looks at none",
    unpinned:
      "No baseline fixture can pick a host, and the old e2e spec that picks one (electron/e2e/vcs-auth.spec.ts:391's restart) checks only its recent badge, which recentHosts drops. packages/core/src/engine/credentials.test.ts, packages/app-renderer/src/authView.test.tsx and e2e/git-auth.spec.ts test the new behaviour.",
  },
  sensitiveFileNames: {
    before:
      "A Template or a TemplateInline writes a file or folder whose name reads a sensitive field or output, so the secret is in the name, which every list of files shows",
    after:
      "A name that reads a field marked sensitive, a field whose default reads one, or an output a block declares sensitive is a configuration error that names the name and the value it reads; one that reads an output a script marks sensitive as it runs fails the run, and the next-files preview, before anything is written. A dependency whose `template-url` holds a value is judged against each folder it could render. A name that reads no sensitive value renders as before",
    unpinned:
      "No baseline fixture or old e2e spec writes a name from a sensitive value: the templated names under testdata/ read DefaultRegion, RootTerragruntFileName, AccountName, AwsRegion and ModuleName, none declared sensitive or derived from a sensitive field, no TemplateInline outputPath there holds a {{ }}, and the one fixture with a sensitive field (kitchen-sink) names no file from it. blocks/template/sensitiveNames.test.ts, blocks/template/block.test.ts and blocks/template-inline/block.test.ts, with the fixtures in blocks/template/testdata/sensitive-names, blocks/template/testdata/sensitive-output-names and blocks/template-inline/testdata/sensitive-path, test the new behaviour.",
  },
  strictBoilerplateConfig: {
    before:
      "A variable's `type` the form doesn't know reads as `string`, one of the seven in another case, such as `Enum`, as that type, a number or true/false `name` or `description` as its text, and an `order:` with no value as 0; the render check takes a dependency's or a `skip_files` entry's settings of another kind, and Boilerplate refuses them as it renders. A `{{ .N }}` without quotes, as a key or a value, opened the form, which held a map in its place; in a `<Template>`, Boilerplate then refused the whole file when it rendered, and as an enum's `options` it was a configuration error. `010` was the number 10, and rendered as 10; as an enum's option the form offered `10`, and Boilerplate refused it, since it takes 8. `1_0` and `0b11` were that text, and an `int` field with either failed to render. A whole number past 2^53 that JavaScript can't write back, such as `9007199254740993`, was rounded, and rendered as `9007199254740992`. A whole number in a `float` field failed to render",
    after:
      "A setting Boilerplate refuses is a configuration error at its line, saying what to write: any `type` but `string`, `int`, `float`, `bool`, `list`, `map` or `enum` in lowercase, or none, which is `string`; a `name` or `description` that isn't text, such as an unquoted date or a number with `_`; an `order` that isn't a whole number; `options:` on a variable that isn't an `enum`. Each is an error in an `<Inputs>` form and a `<Template>` form, and now in a dependency's variables too, in an entry of `dependencies` and in its own `boilerplate.yml`, which the render check reads: the form already refused `options:` on a variable that isn't an `enum`, so only a dependency's is new. A `<Template>` also reads each dependency's and `skip_files` entry's settings, and the `boilerplate.yml` of each dependency whose `template-url` names its folder without a value, such as `./shared` or `{{ templateFolder }}/../shared`, when the runbook opens, even one its `skip` skips. A dependency whose `template-url` holds a value, such as `{{ .Folder }}/shared`, is checked when the template renders. In a dependency, an enum's options from a block's output are newly refused, since Runbooks fills in none there; so, in a dependency's own `boilerplate.yml`, are `{ value, label }` options and an empty list, and, in either, `validations` that aren't a list. `Enum` says to write `enum`, and `name: 7` to write `\"7\"`. A `{{ }}` without quotes, as a key or a value, is a configuration error when the runbook opens. `010` is 8, and `1_0` and `0b11` are the numbers 10 and 3. A whole number past 2^53 that JavaScript can't write back leaves an `int` field waiting for a value, is kept as written in a text field, and in a list, a map or a `float` field is rounded, as before. A whole number in a `float` field renders, as Boilerplate renders `2.0`",
  },
  undeclaredOutputRead: {
    before:
      "A block declared no outputs: a read such as {{ .outputs.build.tag }}, in a block's text or in a Template's boilerplate.yml, got whatever name=value line the script wrote, and rendered empty when it wrote none",
    after:
      'A configuration error at each read, in the runbook or in the file, the same for every read of one block: it names the block, every output read from it and the `outputs={[...]}` to write on it, such as `outputs={["tag"]}`; a block whose outputs are fixed lists what it gives',
    unpinned:
      "baseline/declared-outputs.test.ts loads every runbook under testdata/ and fails on an undeclared read, and the frozen fixtures declare their outputs in place, so no patch carries it; the document tests state the message.",
  },
  filesPanelFillsWidth: {
    before:
      "The Files panel is at most 80rem wide unless the runbook was dragged, the panes together at most 130rem, and the panel slides open and shut over 700 ms",
    after:
      "The panel takes all the width the runbook leaves it, at least 25rem, with no upper bound, and it shows and hides at once, with no slide",
    unpinned:
      "No baseline fixture or old e2e spec reads the panel's width above 25rem or the length of its slide: the old specs that open it drag the runbook's width, which e2e/resize-runbook.spec.ts covers.",
  },
  clonedTemplate: {
    before:
      "A Template's dependency, or its path, may be in a repository a GitClone cloned, and a dependency's template-url may be one the renderer can never take, both found only when the template renders",
    after:
      "It is a configuration error when the runbook opens, which says to copy the files into the runbook's folder: it names the clone, or says that the address is on the web, absolute or in the output folder",
    unpinned:
      "No baseline fixture reads a template from a clone or has such an address: blocks/template/block.test.ts holds the errors, blocks/template/testdata/cloned runs through `runbooks test`, and e2e/template.spec.ts opens it.",
  },
  dirPickerRepository: {
    before: "A DirPicker names the block whose repository it lists in gitCloneId",
    after: "It names it in repository, as every other block that works in a repository does",
    unpinned: "No baseline fixture or old e2e spec has a DirPicker with gitCloneId.",
    removes: ["DirPicker.gitCloneId"],
  },
  celebratesOnce: {
    before: "Confetti each time a Finish block goes from not finished to finished, a re-run too",
    after: "Confetti once a session, the first time a Finish block passes",
    unpinned:
      "No baseline fixture runs a passed Finish again. packages/app-renderer/src/live.test.ts tests the new behaviour.",
  },
  cliTokenFiles: {
    before:
      "When gh or glab isn't installed, GitAuth and a runbook opened from a URL take the token in gh's hosts.yml or glab's config.yml",
    after:
      "Neither takes a token from those files: Runbooks asks the tool, which must be installed, and reads the files only for the hosts they name",
    unpinned:
      "No baseline fixture or old e2e spec has either file. packages/core/src/domain/git/hostToken.test.ts and packages/core/src/domain/gitAuth/live.test.ts test it.",
  },
  signInPrefix: {
    before:
      "A sign-in block refuses a prefix such as prod_ in detectCredentials once it looks for a login, and a test file's env_prefix is any text",
    after:
      "Each is a configuration error when the runbook or its test file opens: a prefix is upper-case letters, digits and _, starting with a letter and ending with _",
    unpinned:
      "No baseline fixture or old e2e spec writes another kind: testdata/ has PROD_, CI_ and RUNBOOKS_TEST_. blocks/index.test.ts tests each sign-in block, and packages/cli/src/testFile.test.ts env_prefix.",
  },
  signInSourceOutputs: {
    before:
      "A block declared no outputs: a sign-in block with a { block } source took whatever name=value lines that block's script wrote. When they held no login, or the block never gives one, such as a GitClone, it went on to the next source in its list",
    after:
      "A source block that doesn't declare the outputs the sign-in needs is a configuration error when the runbook opens, and so is one that never gives a login. Both also stop a runbook that signs in today through another source in the same list: taking the block out of the list is enough there",
    unpinned:
      "No baseline fixture or old e2e spec has such a source: the block sources in testdata/feature-demos/aws-auth and testdata/feature-demos/google-auth declare names that sign in. packages/core/src/document/graph.test.ts and each sign-in block's block.test.ts test it.",
  },
  signInIds: {
    before:
      "A wrong ssoAccountId or tenantId, such as an account ID with a digit missing, fails as the person signs in. An ssoAccountId is ignored without ssoRoleName, and in any login but an AWS SSO one",
    after:
      "It is a configuration error when the runbook opens: an account ID is 12 digits, and a tenant ID is a GUID or a domain name. One that reads a value is checked once it is filled",
    unpinned:
      "No baseline fixture or old e2e spec writes one: testdata/feature-demos/azure-auth fills its tenantId from a form, and nothing in testdata/ sets ssoAccountId. blocks/aws-auth/block.test.ts and blocks/azure-auth/block.test.ts test it.",
  },
  envFromTargets: {
    before:
      "A Command or Check names the Azure tenants its script needs in azureTenants, and Runbooks finds the AzureAuth in envFrom that lists them",
    after:
      'It names them beside the sign-in\'s id in envFrom, as envFrom={[{ id: "azure", tenants: ["billing"] }]}. azureTenants is a configuration error that gives the envFrom to write',
    unpinned:
      "No baseline fixture or old e2e spec writes azureTenants. blocks/azure-auth/block.test.ts tests the error and the envFrom it gives.",
    removes: ["Command.azureTenants", "Check.azureTenants"],
  },
  boilerplateBin: {
    before:
      "The app sets BOILERPLATE_BIN, and so every script gets it, to the Boilerplate program that ships in the app",
    after:
      "A script gets BOILERPLATE_BIN only if your own environment has it, so a script that runs it fails, or finds no program: name boilerplate in a <Prerequisites> block, and call it by name",
    unpinned:
      "No baseline fixture or old e2e spec names BOILERPLATE_BIN or runs boilerplate in a script.",
  },
  nameLimit: {
    before: "A block's id, an output's name and a form field's name can be of any length",
    after:
      "One of more than 100 characters is a configuration error at the id, at outputs or at the field's line, and the runbook doesn't open",
    unpinned:
      "No baseline fixture or old e2e spec has one: the longest names in this repository's runbooks are an id of 49 characters, an output's of 27 and a field's of 30. blocks/index.test.ts tests each tag's id, packages/core/src/document/parse.test.ts outputs, and blocks/inputs/block.test.ts and blocks/template/block.test.ts fields.",
  },
  iframeValuesAfterTrust: {
    before:
      "A page from assets/ gets the values of the forms its Iframe's inputsId names as soon as a person loads it, before the runbook is trusted too",
    after:
      "It gets them once the runbook is trusted, one already loaded at that click, and in instruction mode with no trust, as before",
    oldSpecs: ["electron/e2e/iframe-messaging.spec.ts"],
  },
}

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

export function patchFiles(): string[] {
  return readdirSync(PATCH_DIR)
    .filter((f) => f.endsWith(".patch"))
    .sort((a, b) => a.localeCompare(b))
}

export function filesIn(patch: string): string[] {
  const text = readFileSync(path.join(PATCH_DIR, patch), "utf8")
  return [...text.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]!)
}
