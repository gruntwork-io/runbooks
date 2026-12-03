# AGENTS.md

## Overview

**Runbooks** is a desktop application by [Gruntwork](https://gruntwork.io) that turns interactive MDX documents into executable workflows. The engine parses a runbook, keeps its session and runs its blocks. Electron's main process runs the engine and executes scripts on the user's machine; the React window draws the document and talks to the engine over IPC. The `runbooks` CLI runs the same engine for `test`, `validate` and `mcp`.

This file describes the new tree, the rebuild. [The old tree](#the-old-tree) lists the released app's files.

## Layout

The packages are TypeScript projects, not bun workspaces: none has a `package.json`. `scripts/packages.ts` lists each one's folder and the packages it may import, and `tsconfig.packages.json` maps its exports. A package imports another by name, `@runbooks/<package>/<export>`.

| Folder | Package | Holds | May import |
|---|---|---|---|
| `blocks/core/` | blocks-core | The block contract (`blocks/core/contract.ts`), the registry's types, status, forms | `effect` only |
| `packages/core/` | core | Document and parser, engine, protocol, service interfaces (`packages/core/src/services/`), domain code | blocks-core |
| `blocks/` | blocks | One folder per block, the registry (`blocks/index.ts`), the views (`blocks/views.ts`, typed by `blocks/viewMap.ts`), the fakes (`blocks/fakes.ts`) | blocks-core, core, ui |
| `packages/platform-node/` | platform-node | The layers (`packages/platform-node/src/layers/`): the Node I/O and SDK code behind the core's services. The MCP server (`packages/platform-node/src/mcp/`) | blocks-core, core |
| `packages/app-main/` | app-main | Electron main: the engine behind the IPC transport, the window, agent access | blocks-core, core, platform-node, blocks |
| `packages/app-renderer/` | app-renderer | The window (React). It reads the core's protocol only | blocks-core, core, blocks, ui |
| `packages/ui/` | ui | The UI kit and theme the window and the views draw with | none |
| `packages/cli/` | cli | The `runbooks` command: `open`, `test`, `validate`, `mcp` | blocks-core, core, platform-node, blocks |

The other folders:

| Folder | Holds |
|---|---|
| `e2e/` | The rebuilt app's Playwright specs (`e2e/playwright.config.ts`), and the look harness (`e2e/look/`) |
| `baseline/` | The frozen baseline: what the rebuild must still do (fixtures, props, security test names, behaviour-change patches). `baseline/gate/` is the phase 6 gate |
| `scripts/` | The repo's checks and tools: the lint rules (`scripts/oxlint-plugin.ts`), the import graph, the docs generators, the plugin lock |
| `plugin/` | JSON Schemas of the plugin transport and the credential protocol, shared with gruntwork-io/runbooks-plugins |
| `resources/` | `resources/plugins.lock`, the plugin binaries' pins. `just fetch-plugins` and `just fetch-boilerplate` fetch binaries beside it (git-ignored) |
| `testdata/` | Sample runbooks and feature demos: the baseline's fixtures. `testdata/test-fixtures/tls/` holds the TLS tests' certificates, which `scripts/gen-tls-fixtures.sh` writes |
| `docs/` | The docs site (Astro and Starlight, its own `docs/package.json`). It serves each block's `blocks/<name>/docs.mdx` |
| `build/` | Icons and macOS entitlements for packaging |
| `.more9s/rebuild.md` | The rebuild's stack index |

## The old tree

`electron/`, `src/`, `cli/`, `web/` and `test/` are the released app, with the root configs that build and test it: `electron.vite.config.ts`, `playwright.config.ts`, `vitest.config.ts`, `vitest.integration.config.ts`, `tsconfig.main.json`, `tsconfig.preload.json` and `components.json`. [Work product 6.5](.more9s/rebuild.md) deletes them. The new tree's TLS tests read their fixtures from `testdata/test-fixtures/tls/`, which `scripts/gen-tls-fixtures.sh` writes. The old tree gets no changes, fixes included (the human, 2026-11-29: "We are ignoring all fixes to the main/currently released app as we are replacing it with our rebuild.").

These recipes build or test the old tree, alone or with the new: `just dev`, `just dev-runbook`, `just build`, `just compile-test-cli`, `just test`, `just test-unit`, `just test-web`, `just test-integration`, `just test-e2e`, `just test-e2e-run`, `just test-runbooks`, `just package`, `just package-local`.

Until 6.5's PR2, three files in the new tree still read the old: `e2e/look/look.ts` imports `web/e2e/fixtures.ts`, `scripts/no-nested-node-modules.ts` names the `node_modules` folders of `web/` and `cli/`, and `tsconfig.e2e.json` compiles the old specs and integration suites. `baseline/` names old tests and code: each old spec with the new specs that cover it (`baseline/gate/e2eSpecs.ts`; `baseline/baseline.ts` and `baseline/gate/e2eSpecs.test.ts` name the old specs too), each old security test with the new test that ports it (`baseline/security-tests.ts`), and each behaviour the rebuild changed (`baseline/behaviour-changes.ts`, with its patches in `baseline/behaviour-changes/`). 6.5's PR3 rewrites this section with the deletion. A comment may cite where a port came from. See the Conventions rule for the check.

## Tooling

| Use this | Not this | Notes |
|---|---|---|
| **bun** | npm / yarn | All JS package management and script running |
| **just** | task / make | Recipes in `justfile` |
| **mise** | nvm | Tool versions (`mise.toml`) |
| **oxlint** | eslint | Linting (`.oxlintrc.json`; the repo's own rules in `scripts/oxlint-plugin.ts`) |
| **oxfmt** | prettier | Formatting (`.oxfmtrc.json`) |
| **knip** | ts-prune | Unused files, exports and dependencies (`knip.json`) |
| **electron-vite** | manual vite | Builds main, preload and the window (`electron.vite.app.config.ts`) |
| **Effect** | raw promises | Services, layers, typed errors, streams |
| **React Compiler** | `useMemo` / `useCallback` | Memoizes components at build time (`scripts/vite-react.ts`); oxlint's `react-compiler` rules keep them compilable |
| **OpenTofu** | Terraform | IaC examples |

Dependencies: one `package.json` and `bun.lock` at the root. The packages and `blocks/` have none; `docs/` is a separate project. Run `bun add` from the root. Packages only the window imports (`packages/app-renderer/`, `packages/ui/`, the blocks' views) go in `devDependencies` (`bun add -d`), because Vite bundles them. `dependencies` is for what main, the CLI, the layers, the core and the blocks import at run time, and ships in the app. No check holds this split: knip reports a dependency nothing imports, not one in the wrong list.

The UI kit is `packages/ui/`. shadcn's `components.json` writes to `web/`, the old tree, so a kit component is added by hand: write it at `packages/ui/src/<name>.tsx` (shadcn's source, with `cn` from `packages/ui/src/cn.ts`), add `@runbooks/ui/<name>` to the paths in `tsconfig.packages.json` and `packages/app-renderer/tsconfig.json`, and add the file to the kit's entries in `knip.json`, as `packages/ui/src/dialog.tsx` was.

Read `node_modules/effect/AGENTS.md` before writing Effect code.

## Key commands

| Command | Does |
|---|---|
| `just` | List the recipes |
| `just app-dev` | Start the rebuilt app, its page from Vite's dev server |
| `just app-build` | Build the rebuilt app into app-out |
| `just app-test-e2e` | Build the rebuilt app and run its Playwright specs |
| `just test-backend` | Run every bun test file, both trees: CI's unit tests |
| `bun packages/cli/src/main.ts test <path>` | Run a runbook's tests; `<path>/...` runs every runbook under a folder |
| `just gate-fixtures` | Run the baseline's fixtures through the rebuilt `runbooks test` |
| `just gate-e2e-specs`, `just gate-fakes`, `just gate-toy-block-count`, `just gate-toy-block` | The rest of the baseline gate |
| `just check` | `just lint`, `just fmt-check`, `just knip` and `just typecheck` |
| `just fmt` | Format with oxfmt |
| `just props-tables` | Write each block's props table into its docs page |
| `just fetch-boilerplate`, `just fetch-plugins` | Fetch the vendored boilerplate CLI and the pinned plugin binaries |
| `just test-docs` | Spellcheck, build and link-check the docs site |
| `just look` | Screenshot a runbook in the released app and the rebuilt app, side by side |

## Conventions

Each rule names the check that fails when it is broken, what that check covers, and what no check covers.

- The core and the blocks do no I/O and import no SDK: they reach the OS through Effect services (`packages/core/src/services/`), whose layers are in `packages/platform-node/src/layers/`. In `packages/core/` and `blocks/`, lint (`no-restricted-imports` and `no-restricted-globals` in `.oxlintrc.json`) bans Node's I/O modules, the SDKs (`@aws-sdk/*`, `@smithy/*`, `@modelcontextprotocol/*`, `google-auth-library`, `chokidar`, `electron-updater`) and the I/O globals (`fetch`, `Bun`, `process` and others). `scripts/import-graph.test.ts` (`CORE_MAY_LOAD`) names each module from outside the tree that they may load; of Node's, only `node:path` and `node:crypto`.
- I/O and SDKs belong to the packages that run on Node: `packages/platform-node/` (the layers and the MCP server), `packages/app-main/` and `packages/cli/`. `packages/ui/` compiles with no Node types (its `tsconfig.json` sets `types` to none), so a Node import in its source fails the typecheck. In `packages/app-renderer/` one passes the typecheck, and no check stops a Node import there or an SDK import in either.
- The core keeps time through Effect (`Clock`, `Effect.sleep`), and so does a block's run. Lint bans only `setTimeout`, `setInterval` and `setImmediate`, in `packages/core/`, `blocks/core/` and each `blocks/<name>/block.ts`. `Date.now()` and `new Date()` pass it (`packages/core/src/domain/gitlab/auth.ts` calls `new Date()`), and no check covers them.
- A problem in how a runbook is written is a configuration error. The parser reports each as a `ConfigError` (`packages/core/src/document/configError.ts`) at its place, and every client shows them at load, before anything runs. A block gives its own through its props schema (a prop the schema refuses is a `badProp`) and by failing its `fields` with `PropError`s. A failure while a block runs (an exit code, a network or sign-in error) is that block's status, shown in the block: a task's run fails with a `TaskError`, a credential block with a `CredentialFailure` (`blocks/core/contract.ts`). The contract's types are the check: `fields` can fail only with `PropError`s, and a task's run only with a `TaskError`.
- Only `packages/app-main/` imports Electron: the core, the layers and the blocks run in the CLI too. Lint (`no-restricted-imports`).
- A package imports only what `scripts/packages.ts` allows, by name. The compiler (project references), `scripts/packages.test.ts`, and the lint rule `no-relative-import-across-packages`.
- `blocks/core/` imports `effect` and nothing else. Lint rule `blocks-core-imports-only-effect`.
- A block's folder imports no other block's folder and not the registry. Code two blocks share goes in `blocks/core/` or `packages/core/`. Lint rule `no-import-between-blocks` and `scripts/import-graph.test.ts`.
- `blocks/<name>/block.ts` imports no React, no view and no Node built-in, not even `node:path`. Lint rules `no-react-in-block-ts` and `no-node-in-block-ts`, and `scripts/import-graph.test.ts`.
- No code in the packages names a block outside its folder: no string equal to its tag or holding `<Tag`, no key, JSX element or export named for it. `blocks/index.ts`, `blocks/views.ts` and `blocks/fakes.ts` hold one line each and nothing else. Lint rule `block-name-outside-its-folder`. A client loops over the registry instead.
- Block code throws nothing: it fails an Effect or returns a Result. Lint rule `no-throw-in-blocks`. The functions the engine calls before trust (`BEFORE_TRUST` in `blocks/core/contract.ts`) get no services, so they do no I/O through them: the compiler checks each against its type.
- Only `packages/platform-node/src/layers/NodePluginProcess.ts` names a plugin binary. Lint rule `plugin-binary-outside-owner`.
- The core and the blocks use no computed `import()`, no `import.meta`, and import no test file. Lint rules `no-computed-import`, `no-import-meta-in-core-or-blocks`, `no-test-import-in-core-or-blocks`.
- Nothing memoizes by hand: the React Compiler does. Lint (`no-restricted-imports`) bans importing `useMemo`, `useCallback`, `memo` and React's default export in `packages/app-renderer/`, `packages/core/` and `blocks/`, not in `packages/ui/`; the `react-compiler` rules keep components compilable everywhere.
- The window runs its effects with `Effect.runFork`. Lint (`no-restricted-properties`) bans `Effect.runPromise` in `packages/app-renderer/`; `Effect.runSync` and `Effect.runPromiseExit` pass it, and no check covers them.
- Classes are a closed set: a client switches over `BlockClass` exhaustively, so a fifth class fails the typecheck. Blocks are an open set.
- No unused file, export or dependency: knip (`knip.json`). Its `entry` globs take whole folders as entry points, among them `packages/core/src/{credential,document,domain,errors,plugin,services,test-utils}/**` and `packages/platform-node/src/layers/**`. Knip reports no entry file as unused and no unused export of one, so an unused file or export there passes. A new entry point goes in `entry`.
- No invisible character written literally: write it as an escape. `scripts/source/invisible-characters.test.ts`, over every tracked file git calls text. No check reads a file with a NUL byte in its first 8,000 bytes, such as one in UTF-16, or a submodule's files.
- The new tree names no path in the old tree in code. `scripts/source/old-tree-references.test.ts` reads code, and markdown's code spans, fenced blocks, link targets and tags, not comments or prose. A file one of 6.5's later PRs changes is pinned to each old path it names, with a count, until that PR. A folder named alone counts where a path must be: after `cd`, `pushd`, `working-directory:`, `--cwd` or `-C`, after `$GITHUB_WORKSPACE/` or `$PWD/`, or in a join from the root. No check sees a path built at run time, a backslash path, an indented code block, or a folder named alone elsewhere, such as `ls web`, `{"cwd": "web"}`, `directory: web` or `--filter web`.
- A test step expects `skip` only of a credential block. `scripts/test-files/skips.test.ts`.
- Each block's docs page holds the props table its schema gives. `scripts/docs/coverage.test.ts`; `just props-tables` writes it. Docs spelling: `docs/cspell.json`, `just test-docs` and the pre-commit hook (`.pre-commit-config.yaml`).
- This file names only paths that exist (git-ignored ones aside), recipes the justfile has, and in kebab case only lint rules and plugins `.oxlintrc.json` turns on, or packages. `scripts/agents-md.test.ts`.

The credential blocks must stay consistent: a change to one is evaluated for all of `blocks/aws-auth/`, `blocks/azure-auth/`, `blocks/google-auth/` and `blocks/git-auth/` (with its aliases GitHubAuth and GitLabAuth), not just its nearest neighbour. They share the common auth view (`packages/app-renderer/src/authView.tsx`) and the credential lifecycle (`packages/core/src/credential/lifecycle.ts`).

## Blocks

A block is a value of one of four classes (`BlockClass` in `blocks/core/contract.ts`). Copy the reference block of its class.

| Class | Gives the runbook | Reference | Others |
|---|---|---|---|
| display | nothing | `blocks/admonition/` | Chapter, ShowWhen; Iframe and TemplateInline by their props |
| form | values, once submitted | `blocks/inputs/` | DirPicker; Iframe with outputs |
| task | outputs, files, a pass or fail | `blocks/command/` | Check, Finish, Prerequisites, Template, TemplateInline, GitClone, GitPullRequest |
| credential | environment under a named scope | `blocks/aws-auth/` | AzureAuth, GoogleAuth, GitAuth |

Iframe and TemplateInline are choosers (`defineChooser`): their props pick the class. GitHubAuth and GitLabAuth (of GitAuth), and GitHubPullRequest and GitLabMergeRequest (of GitPullRequest), are aliases: a registry line each, exported from `blocks/git-auth/block.ts` and `blocks/git-pull-request/block.ts`.

### Adding a block

The toy block (`baseline/gate/toy-block.patch`) is the smallest block the gate proves a developer can add: a task with one described prop, its view, its docs page with the props table, one fixture with its test file, and one line in each of `blocks/index.ts` and `blocks/views.ts`.

The baseline freezes the old app's 22 tags and their props (`baseline/props.json`). A new tag adds nothing there: `baseline/baseline.test.ts` checks only that the 22 stay documented, each with its frozen props.

1. Make the block's folder, named for its MDX tag in kebab case (`AwsAuth` is `blocks/aws-auth/`).
2. Write `blocks/<name>/block.ts`. Export the block, made with `defineDisplay`, `defineForm`, `defineTask` or `defineCredential` from `@runbooks/blocks-core/contract`. Its `name` is the tag. Its `since` is the release that will first ship it, the one after the latest (`gh release list --limit 1`); `registryProblems` in `blocks/core/registry.ts` checks only that it is a version.
3. Add its line to `blocks/index.ts`, one line, anywhere in the file: `export { toy as Toy } from "./toy/block.ts"`.
4. If it draws more than its class's view (a display block always does), write `blocks/<name>/View.tsx`, typed with `ViewPropsOf` from `@runbooks/blocks-core/registry`, and add its line to `blocks/views.ts`, one line, anywhere: `export { ToyView as Toy } from "./toy/View.tsx"`.
5. Give each prop a description, `.annotate({ description })` on its schema. Write its docs page, `blocks/<name>/docs.mdx`, with the props table markers (`blocks/command/docs.mdx`), and run `just props-tables`, which writes the table from the schema and refuses a prop with no description, as `scripts/docs/coverage.test.ts` does.
6. Add it to `docs/src/content/docs/authoring/blocks.md`, the docs' hand-written list of every block, in its group. This is a third place the block's name goes, beside its two registry lines, and no check covers it. If it declares `cosmetic` props other than `title` and `description`, add its row to the table in `docs/src/content/docs/commands/watch.mdx`, which `blocks/index.test.ts` checks.
7. Add at least one fixture: `blocks/<name>/testdata/<case>/runbook.mdx` with its `blocks/<name>/testdata/<case>/runbook_test.yml`. Start from `testdata/sample-runbooks/my-first-runbook/runbook_test.yml`; the format is `docs/src/content/docs/authoring/testing.mdx`.
8. Test it: `blocks/<name>/block.test.ts` for its functions, `blocks/<name>/View.test.tsx` for its view, and for a task that runs a process, `blocks/<name>/cli.test.ts` through `runbooks test` (`blocks/command/cli.test.ts`). No check requires these files.
9. A credential block names its `provider`: a plugin binary from gruntwork-io/runbooks-plugins, pinned in `resources/plugins.lock`, or an in-process provider as GitAuth's is. A plugin-served block adds `blocks/<name>/fake.ts` and its line in `blocks/fakes.ts`, which a run from source signs in against with `RUNBOOKS_FAKE_CREDENTIALS=1`. No check requires the pin or the fake.

Outside its folder, a block changes only its line in each registry file, its line in the docs' list, a row of the watch page's table if step 6 says so, and for a plugin-served credential block its line in `blocks/fakes.ts` and its pin in `resources/plugins.lock`. New words in its docs page go in `docs/cspell.json`. What checks a new block:

- `blocks/index.test.ts`: the folder is the tag's, and it has a docs page and at least one fixture, each with its runbook and test file.
- `blocks/views.test.ts` and the typecheck (`blocks/viewMap.ts`): each `blocks/<name>/View.tsx` has its line in `blocks/views.ts`, and each display block has a view.
- `scripts/docs/coverage.test.ts`: the docs page has the props table its schema gives, and each prop has a description.
- `baseline/step3Fixtures.test.ts`: each fixture passes through `runbooks test` and `runbooks mcp`. `e2e/step-3-fixtures.spec.ts`: each passes in the window.
- CI (`.github/workflows/test.yml`) runs these in its lint, unit, e2e and docs jobs. Its baseline gate job checks the toy block: `just gate-toy-block-count` (at most two lines outside its folder) and `just gate-toy-block`. That adds the toy's folder and appends its two registry lines to the files' ends, runs the checks, the unit tests that read every block (`UNIT_TESTS` in `baseline/gate/toyBlock.ts`), `runbooks test`, `runbooks mcp` and the window, then takes out exactly what it added.

## Testing

Maximize real code paths. Mock only at true boundaries. Prioritize coverage by risk, not line count. The services' fakes and contract suites are in `packages/core/src/test-utils/`.

- **Unit**: `just test-backend` runs every bun test file but Playwright's specs, as CI's unit job does, after `just fetch-boilerplate`. For one folder: `bun test blocks/command`. The window's and the kit's tests run under bun with a page from `packages/ui/src/test-dom.ts`.
- **E2E**: `just app-test-e2e` builds the app and runs `e2e/` with `e2e/playwright.config.ts`. A spec runs against the build, not the source: after a change, `just app-build` before `bunx playwright test --config e2e/playwright.config.ts <spec>`.
- **Runbook tests**: `bun packages/cli/src/main.ts test <path>`. Each block's testdata runs in the unit and e2e tests above; `just gate-fixtures` runs the baseline's fixtures, as CI's runbook test job does. Credential blocks sign in through the plugins `just fetch-plugins` fetches.
- **Test files**: every runbook under `blocks/<name>/testdata/` has its test file, which `blocks/index.test.ts` checks. `testdata/` holds the baseline's 39 fixtures, 38 frozen and kitchen-sink: `baseline/baseline.test.ts` fails when one is gone or a test file appears anywhere else under `testdata/`. No check requires a runbook there to have one, and five have none. A new fixture goes in its block's testdata.
- **Baseline gate**: `just gate-e2e-specs`, `just gate-fakes`, `just gate-toy-block-count` and `just gate-toy-block`, in CI's baseline gate job.

## Bug fixes

When fixing a bug caused by a repeated pattern, search for all instances before making changes. Fix them all at once or extract a shared function.

## Don't do this

- **Don't use npm/yarn**: use bun.
- **Don't change the old tree**: `electron/`, `src/`, `cli/`, `web/` and `test/`.
- **Don't name a block outside its folder** and its registry lines.
- **Don't add a block without its docs page, fixtures and tests.**
- **Don't skip pre-commit hooks**: fix spelling or update `docs/cspell.json`.
- On feature branches, don't preserve backward compatibility with earlier versions of the same feature branch.
