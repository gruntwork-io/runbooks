# AGENTS.md

## Overview

**Runbooks** is a [Gruntwork](https://gruntwork.io) desktop app that turns interactive MDX documents into executable workflows. The engine parses a runbook, keeps its session and runs its blocks: Electron's main process runs it and the scripts, the React window draws the document over IPC, and the `runbooks` CLI runs it for `test`, `validate` and `mcp`.

## Layout

The packages are TypeScript projects, not bun workspaces. `scripts/packages.ts` lists their folders and what each imports, `tsconfig.packages.json` maps their exports, and one imports another as `@runbooks/<package>/<export>`.

| Folder | Package | Holds | May import |
|---|---|---|---|
| `blocks/core/` | blocks-core | The block contract (`blocks/core/contract.ts`), registry types, status, forms | `effect` only |
| `packages/core/` | core | Document, parser, engine, protocol, service interfaces (`packages/core/src/services/`) | blocks-core |
| `blocks/` | blocks | One folder per block; the registry files `blocks/index.ts`, `blocks/views.ts`, `blocks/fakes.ts`, `blocks/inProcess.ts` | blocks-core, core, ui |
| `packages/platform-node/` | platform-node | The layers: Node I/O and SDK code behind the core's services; the MCP server | blocks-core, core |
| `packages/app-main/` | app-main | Electron main: the engine behind IPC, the window, agent access | blocks-core, core, platform-node, blocks |
| `packages/app-renderer/` | app-renderer | The window (React); reads the core's protocol only | blocks-core, core, blocks, ui |
| `packages/ui/` | ui | The UI kit and theme | none |
| `packages/cli/` | cli | `runbooks test`, `validate`, `mcp` | blocks-core, core, platform-node, blocks |

Also: `e2e/` (Playwright specs; `e2e/map/features.ts` lists what the app does, a row a feature), `baseline/` ([The baseline](#the-baseline)), `scripts/` (checks, tools, lint rules in `scripts/oxlint-plugin.ts`), `plugin/` (plugin schemas), `resources/plugins.lock`, `testdata/` (sample runbooks, baseline fixtures) and `docs/` (the docs site, serving each `blocks/<name>/docs.mdx`; the runbooks only its pages show are in `docs/examples/`).

## Tooling

- **bun**, not npm or yarn; **just** (`justfile`); **mise** (`mise.toml`); **oxlint** (`.oxlintrc.json`) and **oxfmt** (`.oxfmtrc.json`), not eslint or prettier; **knip** (`knip.json`).
- **Effect** for services, layers and typed errors: read `node_modules/effect/AGENTS.md` first.
- One root `package.json` and `bun.lock`; `bun add -d` for what only the window imports (`packages/app-renderer/`, `packages/ui/`, the views).
- A UI kit component is added by hand (`docs/src/content/docs/development/workflow.md`).

## Key commands

`just check` runs lint, the format check, knip and the typecheck; `just test-unit` runs the bun tests, four files at a time, and hands its arguments to `bun test`; `just build`, then `just test-e2e-run`, runs the Playwright specs, and hands its arguments to `playwright test` (CI runs both in parts, such as `--shard=1/4`; [Testing](#testing) says how it cuts the unit tests); `just gate-coverage` prints the coverage matrix and exits 1 on a cell nothing covers. `bun packages/cli/src/main.ts test <path>` runs a runbook's tests, and `<path>/...` every runbook under a folder.

## Conventions

- The core and the blocks do no I/O and import no SDK: Effect services reach the OS, their layers in `packages/platform-node/src/layers/` (`no-restricted-imports`, `no-restricted-globals`, `scripts/import-graph.test.ts`).
- Nothing under the engine imports from it: no production file of `packages/core/src/domain/`, `packages/core/src/services/`, `packages/core/src/credential/`, `packages/core/src/errors/`, `packages/core/src/document/` or `packages/core/src/plugin/` reaches a file of `packages/core/src/engine/`, types included (`scripts/import-graph.test.ts` names the way to each).
- Only `packages/app-main/` imports Electron (`no-restricted-imports`); the window and the kit load no Node built-in or SDK (`scripts/import-graph.test.ts`, over each non-test window file and what it loads; `packages/ui/` also compiles with no Node types, by the typecheck). The window loads no service, parser or engine of the core but `packages/core/src/engine/protocol.ts` and what it needs, and no `blocks/<name>/block.ts` or `blocks/<name>/run.ts`; it loads each block's view (`scripts/import-graph.test.ts` names the way to each).
- A command only a person may send is marked with `PersonOnlyMiddleware` where `packages/core/src/engine/protocol.ts` declares it, and no other code refuses it (`packages/core/src/engine/inProcess.test.ts`).
- What the engine calls before trust (`BEFORE_TRUST` in `blocks/core/contract.ts`) gets no services, so nothing reads or runs before a person trusts the runbook (the typecheck).
- A package's own code, its tests aside, imports only the exports `scripts/packages.ts` lists for it (`import-outside-package-reads`, `scripts/packages.test.ts`), and its tests only the packages listed there (the compiler, `no-relative-import-across-packages`); `blocks/core/` imports `effect` only (`blocks-core-imports-only-effect`).
- A block imports no other block and not the registry; shared code goes in `blocks/core/` or `packages/core/` (`no-import-between-blocks`, `scripts/import-graph.test.ts`). No code names a block outside its folder and its one line in each registry file (`block-name-outside-its-folder`), and the core writes no word of one sign-in block, such as its scope, its shown name, what it reaches or, but for GitAuth's, its variables: it asks the block (`scripts/source/provider-words.test.ts`).
- A view reads its block through `blocks/<name>/shape.ts`, which its component carries as `shapes` (the typecheck, `blocks/views.test.ts`).
- A button of a task or form step is a `StepButton` (`packages/ui/src/step-button.tsx`), whose type has no `disabled`, because a disabled button loses the keyboard focus; the sign-in blocks' own buttons aside.
- `blocks/<name>/block.ts` and `blocks/<name>/shape.ts` import no React, view or Node built-in (`no-react-in-block-ts`, `no-node-in-block-ts`); the core and the blocks use no computed `import()` or `import.meta` (`no-computed-import`, `no-import-meta-in-core-or-blocks`). Only a test and its support import test code (`no-test-import-outside-tests`).
- A block's `.ts` code never throws: it fails an Effect or returns a Result (`no-throw-in-blocks`).
- An object is told from other values by Effect's `Predicate` or a schema, not by `typeof` (`object-guard-outside-predicate`), but in `packages/core/src/document/embedMessages.ts`, which a sandboxed preload loads with no package.
- In the core and the layers an Effect dies only through `bugInRunbooks` (`packages/core/src/errors/bug.ts`, with `bugInRunbooksError` where no Effect is returned), and a promise goes through `neverRejects` or `Effect.tryPromise`, never `Effect.promise` (`die-outside-bug-in-runbooks`). Code an Effect runs throws only `bugInRunbooksError` (`no-throw-in-effect`; it doesn't see a throw in a function that code calls).
- The core orders text by code unit, with Effect's `Order.String`, not by the machine's language (`no-locale-order-in-core`; `packages/core/src/domain/plan/summary.ts` aside, whose list a person reads).
- Only the engine's own values take a sensitive value as it is: a view, an event and a block get it through `visible` or `shownValue` in `packages/core/src/engine/held.ts` (`held-value-revealed-outside-engine-values`).
- A problem in how a runbook is written is a `ConfigError` built through `FoundErrors` and shown at load (`scripts/source/config-errors-built-by-found-errors.test.ts`); a failure while a block runs is its status, a task's `TaskError` or a credential block's `CredentialFailure` (the typecheck).
- The core and a block's run keep time through Effect (`Clock`, `Effect.sleep`): `no-restricted-globals` bans `setTimeout`, `setInterval` and `setImmediate` in them, a block's view and view hooks (`use*.ts`) aside.
- A process started through ProcessSpawner gives up on a silent peer; a new caller needs a case or an exemption (`packages/core/src/services/silentPeer.test.ts`). That check doesn't see a process started without it, such as the PowerShell of `packages/app-main/src/system/windowsPath.ts`, which has a time limit of its own.
- Only `packages/core/src/document/valueTemplate.ts` finds the `{{ }}` actions in a text (`template-action-outside-owner`; `packages/app-main/` aside, which fills its own launcher).
- A scrubber leaves no 8-character run of a secret it is given in its output, bar the exemptions in `packages/core/src/test-utils/secretLeaks.ts` (`packages/core/src/domain/vcs/secretScrubbers.test.ts`, `packages/core/src/domain/gitAuth/failureText.test.ts`).
- An exemption list that `packages/core/src/test-utils/shrinkOnly.ts` holds to its ceiling only shrinks, but for `unopened` in `baseline/step3.ts`, which a new fixture no spec opens may raise. Others have no ceiling, so only a reviewer stops a new line, among them `scripts/source/kept-waits.txt`, `scripts/source/kept-class-names.txt`, `SKIPPED_ON_LINUX` in `scripts/ci-skips.ts`, `LEFT_OUT` in `baseline/gate/toyBlock.ts` and in `baseline/step3.ts`, and `NO_FEATURE` in `e2e/map/features.test.ts`.
- Production code takes no `any` and narrows no type by a cast the checker can't follow (`no-unsafe-type-assertion` and the five other `no-unsafe-*` rules), but where `scripts/source/unsafe-casts.txt` lists it (`scripts/source/unsafe-casts.test.ts`). The rules report neither a `!` nor a function typed `x is Foo` that returns true for anything.
- A production function is at most 300 lines long, but for those `scripts/source/function-length.test.ts` lists by file and name; a listed name is one function's alone in its file.
- A runbook's own text is drawn through `markedOneLine` or `markedInvisible`, so each character a reader doesn't see shows as its code point (`scripts/author-text/guard.test.ts`); a configuration error quotes it marked and cut (`scripts/author-text/configErrors.test.ts`, `packages/core/src/cutProperties.test.ts`), and a prop whose bad value gives no message is named in `blocks/<name>/configErrors.dropped.txt`.
- Classes are a closed set: a choice by class is a `switch` naming every class, so a fifth class fails the typecheck, and what only one class has is read through `ifClass` (`class-choice-names-every-class`; it doesn't see `includes`, a `Set`, a lookup table with a fallback, a cast of the class, a class destructured or held under another name, an `if` that returns with no `else`, an answer of `ifClass` kept under a name, or `configuredAs`). A new choice goes in the list `scripts/fifth-class.test.ts` checks, which holds `providesOf` and `suggestsOf` in `blocks/core/registry.ts` among them. A choice over what the engine sends is in `packages/core/src/engine/byClass.ts`, for the window and the test runner alike.
- A choice by git provider reads the provider's record (`GIT_PROVIDER_FACTS` in `packages/core/src/domain/git/providers.ts`) or a `Record<GitProvider, ...>`, and is a `switch` naming every provider only where they do different things (`git-provider-choice-names-every-provider`; it sees only an id compared with `==`, `===`, `!=` or `!==`, an id handed to `includes` or `indexOf`, and a `switch` that names some providers and not all).
- Nothing memoizes by hand, the React Compiler does (`no-restricted-imports` bans `useMemo`, `useCallback` and `memo`; `react-compiler` rules keep components compilable); the window runs its effects with `Effect.runFork` (`no-restricted-properties`).
- The window, blocks and kit copy to the clipboard only through `packages/ui/src/clipboard.ts` (`no-restricted-properties`, `clipboard-outside-owner`).
- Only `packages/core/src/domain/exec/blockEnv.ts` quotes a word for a shell (`shell-quote-outside-owner`).
- A sign-in block a plugin serves, and the core's fake plugin, trim with `given`, `givenOf` or `trimLikeRust`, never `String.trim` (`no-restricted-properties`): a plugin trims as Rust does.
- Only `packages/platform-node/src/layers/NodePluginProcess.ts` names a plugin binary (`plugin-binary-outside-owner`), and only `packages/core/src/domain/vcs/forgeCli.ts` starts `gh` and `glab`, each without the token variables that would stand in for its own sign-in (`forge-cli-outside-owner`).
- A temporary folder is made with `temporaryFolder` (`packages/core/src/services/FileSystem.ts`), which removes it when its scope closes, and the command's files come from `recordingNodeFiles` (`packages/cli/src/atOnce.ts`), so a second Ctrl-C removes it too (`temporary-folder-outside-owner`, which names the few files that make one themselves and misses one made with `mkdir`).
- Only `packages/app-renderer/src/live.ts` imports `@runbooks/ui/celebrate`, so the confetti bursts once a session, and only `packages/ui/` imports `canvas-confetti` (`celebrate-outside-owner`).
- No unused file, export or dependency (knip); a new program goes in `entry` in `knip.json`, marked `!`.
- No invisible character written literally: use an escape (`scripts/source/invisible-characters.test.ts`).
- A property, a rule tried on made inputs, is written with `holds` (`packages/core/src/test-utils/holds.ts`), which tries the same inputs in each run, gives the smallest that fails and asks for at least so many of each kind. `PROPERTY_SEED` and `PROPERTY_RUNS` make others by hand, and what they find becomes an example beside the property.
- A runbook's fixtures are LF in every checkout (`scripts/source/fixture-line-endings.test.ts`).
- No file comes back to electron, src, cli, web or test at the repository's root (`scripts/source/old-tree-gone.test.ts`).
- No test is left focused with `only` (`no-focused-tests`, Playwright's `forbidOnly`).
- A test that CI skips fails its run, unless `scripts/ci-skips.ts` names it and says why (`e2e/skipsReporter.ts`, `scripts/check-unit-skips.ts`; neither sees the `bun test` steps of the Windows, Plugin Binaries and Baseline Gate jobs, nor Playwright on a Mac, as in the release's macOS job).
- A unit test waits for a state, not for a set time on the real clock, but where `scripts/source/kept-waits.txt` lists the wait; a new line there is a reviewer's choice (`no-real-wait-in-unit-tests`, which also reports a listed wait that is gone from its file, but not a line whose file is gone). It doesn't see a wait behind a helper or another name, `setInterval`, a loop that ends by a count such as `i < files.length`, a timeout that has to run out, some real waits in a file that uses a quick clock or `quickTimers()`, or the product's own timer. The unit job prints its ten slowest files.
- A unit test finds no part of the window by a class of its style sheets, but where `scripts/source/kept-class-names.txt` lists it with a reason; a new line there is a reviewer's choice (`no-class-selector-in-unit-tests`, which also reports a listed use that is gone from its file, but not a line whose file is gone). It doesn't see a selector or a class held under a name, or a class's name looked for by itself in a page's HTML.
- A test's git reads neither the person's git settings nor the machine's, and gets no repository that a hook or `git rebase -x` names: `.env.test` turns both settings off and holds nothing else, and `scripts/forget-git-variables.ts` drops each other `GIT_` variable for `bun test` from the repository's root (`bunfig.toml`), `e2e/playwright.config.ts` and the fixture gate (`scripts/source/git-settings-in-tests.test.ts`, which misses a test that sets such a variable itself, a git started in a `Worker`, what Playwright's config and the fixture gate drop, and the person's own ignore and attributes files, which git reads all the same).
- A test step expects `skip` only of a credential block (`scripts/test-files/skips.test.ts`).
- Each block's docs page holds the props table its schema gives (`scripts/docs/coverage.test.ts`; `just props-tables` writes it).
- Each protocol command, tag, docs page, palette command, menu item, MCP tool and CLI command is in a row of `e2e/map/features.ts`, which is full: a new row raises the limit in `e2e/map/features.test.ts`. A row names none that is gone (`e2e/map/features.test.ts`; it misses a command or menu item shown only under a condition it doesn't set, a command under a CLI command, and an item of the right-click menu or the window's own Menu and a key, which a row gives in words).
- An example in the docs opens with no error but a block or a file it leaves out. A page links to nothing in this repository that isn't there, and shows or links to no runbook that a patch in `baseline/behaviour-changes/` rewrites (`scripts/docs/examples.test.ts`).
- Comment lines stay under 1% of production code and 0.5% of test code (`just comment-budget` measures them; in Claude Code a hook in `.claude/settings.json` runs `scripts/comment-budget.ts --diff --hook`; CI runs `scripts/source/comment-budget.test.ts`).
- This file names only paths that exist, recipes the justfile has, and in kebab case only lint rules, lint plugins and packages (`scripts/agents-md.test.ts`).

## Blocks

A block is one of four classes (`BlockClass` in `blocks/core/contract.ts`); copy its class's reference block.

| Class | Gives the runbook | Reference | Others |
|---|---|---|---|
| display | nothing | `blocks/admonition/` | Chapter, ShowWhen; Iframe and TemplateInline |
| form | values, once submitted | `blocks/inputs/` | DirPicker; Iframe with outputs |
| task | outputs, files, a pass or fail | `blocks/command/` | Check, Finish, Prerequisites, Template, TemplateInline, GitClone, GitPullRequest |
| credential | environment under a named scope | `blocks/aws-auth/` | AzureAuth, GoogleAuth, GitAuth |

Iframe and TemplateInline are choosers (`defineChooser`): their props pick the class. GitHubAuth, GitLabAuth, GitHubPullRequest and GitLabMergeRequest are aliases, a registry line each.

Five channels carry what a block shows or asks beyond its class, run alike by the engine and every client, naming no block:

- `findings`: what a task's run found, for its view and its next run.
- `question`: what a task's run asks before it starts, with its choices; a person-only choice may declare `effects` (`files` or `push`), which the trust notice names.
- notices: a warning under a block (`Notice`), posted from `checkResumed` or `freshPath`.
- `viewData`: what a display, form or task block reads for its view, after trust, or what a display or form is passed of its forms' values, in instruction mode too. What a display reads fails its step in `runbooks test` when it is tagged `Failed` with a `message` (`ViewFailed`).
- `lookup`: what a person asks a task for while its form is open, never an agent.

Other blocks name a block by what its class gives, what a task `provides` beyond having run, a task's `repository` and a credential block's `gitCredential` (`providesOf` in `blocks/core/registry.ts`). A new block's feature goes in the block, on a channel, or on a member the engine reads without naming the block and two blocks or more set. A member one block alone needs doesn't go into the contract: `blocks/oneUserMembers.test.ts` lists each there is, with its next user or why it has none, and the list only shrinks.

The credential blocks must stay consistent: a change to one is evaluated for all of `blocks/aws-auth/`, `blocks/azure-auth/`, `blocks/google-auth/` and `blocks/git-auth/` (with its aliases GitHubAuth and GitLabAuth), not just its nearest neighbour. `blocks/index.test.ts` holds each to one rule for a blank or padded text prop, a prefix and a second `{ block }` source. They share `packages/app-renderer/src/authView.tsx`, `packages/core/src/credential/lifecycle.ts` and `packages/core/src/engine/credentialMachine.ts`.

### Adding a block

Follow `.claude/skills/new-block/SKILL.md`. A block comes with a docs page, fixtures and tests, and changes outside its folder only its registry lines, in `blocks/oneUserMembers.test.ts`, for each listed member it is the second to set, that line gone and the ceiling lowered, `e2e/<name>.spec.ts`, its docs entries, its row in `e2e/map/features.ts`, with the limit a new row raises, the ways of `blocks/tokenHosts.test.ts` for a block that makes a call with a git login's token, in `scripts/packages.ts` an export no block imported yet, a "New Features" entry in `.github/release-notes/unreleased.md`, in `baseline/gate/coverage.test.ts`, for a fixture no spec opens, the ceiling it raises, and for a credential block its provider's line (`blocks/fakes.ts` and `resources/plugins.lock`, or `blocks/inProcess.ts`); `just gate-toy-block-count` and `just gate-toy-block` hold each class's toy block to that.

## Testing

Maximize real code paths and mock only at true boundaries. Service fakes and contract suites are in `packages/core/src/test-utils/`.

- Unit tests run under bun: `bun test --isolate` for more than one window test file; `just fetch-boilerplate` once before a boilerplate test. Run them from the repository's root, where `bun test` loads `.env.test` and `bunfig.toml`, which keep a test's git from your git settings and from the repository a hook runs in, and give a test 30 s (several files in one process need `--isolate` for that), which `--timeout` doesn't change.
- Test a claim at the lowest level where it can fail: a unit test before an e2e spec, which is for what only the real window or Electron shows.
- A rule that holds for any input, such as that a round trip gives the text back, is a property made with `holds`, as in `packages/core/src/domain/files/lineDiff.test.ts`. Inputs whose answers come from outside, such as what a tool prints, stay a table, and a bug that was found gets one example.
- What depends on the order of events is tried in every order, within bounds, as `packages/core/src/engine/signInOrders.test.ts` tries the sign-in machine, `packages/core/src/engine/credentials.ts`. After a change to that machine, run `just sign-in-orders` once: it tries the larger sets, which CI doesn't.
- See a new test fail, before the fix or with the code broken by hand, and commit neither the break nor a test of a test helper. A fake still runs its service's contract suite, and a lint rule has its cases in `scripts/oxlint-plugin.test.ts`.
- CI cuts the unit tests into four parts by `scripts/unit-times.json` (`just test-unit --shard=2/4 --timings=scripts/unit-times.json` runs part 2), and CI Summary fails for a test file that ran in no part or in two (`scripts/unit-parts.ts`). A test file the times don't name still runs, so leave the times alone when you add, rename or delete a test; when the parts have grown uneven, `just unit-times <run id>` renews them from a CI run that passed.
- CI splits the specs test by test, so each test stands on its own.
- An e2e spec runs against the build, not the source: `just build`, then `bunx playwright test --config e2e/playwright.config.ts <spec>`. On Linux with no display each worker starts an X server of its own (`e2e/screen.ts`), which needs Xvfb, and openbox for `e2e/window-state.spec.ts`.
- A spec tagged `@packaged` also runs against the package (`just package-local`, `just test-e2e-packaged`), `@packaged-only` only there; `e2e/packagedSelection.test.ts` lists them, and a spec needing a fake provider stays untagged.
- Credential blocks sign in against fakes (`RUNBOOKS_FAKE_CREDENTIALS=1`); never test with a real cloud or git login. `just test-runbooks` and `just gate-fixtures` sign in with the real logins, so outside CI they stop unless `RUNBOOKS_REAL_CREDENTIALS=1` is set, and `just test` skips them there; `bun test baseline/step3Fixtures.test.ts` runs each block's fixtures with the fakes.
- An e2e test of what a person sees over several steps goes into a walk in `e2e/map/`, data that one runner plays (`just walks` prints them): a step in an existing walk before a new walk. A block's own goes in `e2e/<name>.spec.ts`.

## The baseline

`baseline/` and the fixtures in `testdata/` freeze what 0.35 and earlier did (22 tags and their props, security tests), checked by `baseline/gate/`. A change to one is a behaviour change recorded in `baseline/behaviour-changes.ts`, not a way to pass a check, and a prop it removes is named in its record's `removes`; a new fixture goes in its block's `testdata/` (`baseline/baseline.test.ts`).

## Bug fixes

A bug from a repeated pattern: search for every instance, then fix them all at once or extract a shared function.

## Don't do this

- **Don't return a secret from a block's `viewData` read**: every client, an agent included, gets it unredacted; a sensitive value reads as `<redacted>`.
- **Don't skip pre-commit hooks**: fix spelling or add the word to `docs/cspell.json`.
- Don't preserve backward compatibility with earlier versions of the same feature branch.
