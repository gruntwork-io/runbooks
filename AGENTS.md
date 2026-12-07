# AGENTS.md

## Overview

**Runbooks** is a desktop application by [Gruntwork](https://gruntwork.io) that turns interactive MDX documents into executable workflows. The engine parses a runbook, keeps its session and runs its blocks. Electron's main process runs the engine and executes scripts on the user's machine; the React window draws the document and talks to the engine over IPC. The `runbooks` CLI runs the same engine for `test`, `validate` and `mcp`.

## Layout

The packages are TypeScript projects, not bun workspaces: none has a `package.json`. `scripts/packages.ts` lists each one's folder and the packages it may import, and `tsconfig.packages.json` maps its exports. A package imports another by name, `@runbooks/<package>/<export>`.

| Folder | Package | Holds | May import |
|---|---|---|---|
| `blocks/core/` | blocks-core | The block contract (`blocks/core/contract.ts`), the registry's types, status, forms | `effect` only |
| `packages/core/` | core | Document and parser, engine, protocol, service interfaces (`packages/core/src/services/`), domain code | blocks-core |
| `blocks/` | blocks | One folder per block, the registry (`blocks/index.ts`), the views (`blocks/views.ts`, typed by `blocks/viewMap.ts`), the fakes (`blocks/fakes.ts`), the in-process providers (`blocks/inProcess.ts`) | blocks-core, core, ui |
| `packages/platform-node/` | platform-node | The layers (`packages/platform-node/src/layers/`): the Node I/O and SDK code behind the core's services. The MCP server (`packages/platform-node/src/mcp/`) | blocks-core, core |
| `packages/app-main/` | app-main | Electron main: the engine behind the IPC transport, the window, agent access | blocks-core, core, platform-node, blocks |
| `packages/app-renderer/` | app-renderer | The window (React). It reads the core's protocol only | blocks-core, core, blocks, ui |
| `packages/ui/` | ui | The UI kit and theme the window and the views draw with | none |
| `packages/cli/` | cli | The `runbooks` command: `open`, `test`, `validate`, `mcp` | blocks-core, core, platform-node, blocks |

The other folders:

| Folder | Holds |
|---|---|
| `e2e/` | The app's Playwright specs (`e2e/playwright.config.ts`) |
| `baseline/` | The frozen baseline: what the app must still do that earlier versions did (fixtures, props, security test names, behaviour-change patches). `baseline/gate/` checks it ([The baseline](#the-baseline)) |
| `scripts/` | The repo's checks and tools: the lint rules (`scripts/oxlint-plugin.ts`), the import graph, the docs generators, the plugin lock |
| `plugin/` | JSON Schemas of the plugin transport and the credential protocol, shared with gruntwork-io/runbooks-plugins |
| `resources/` | `resources/plugins.lock`, the plugin binaries' pins. `just fetch-plugins` and `just fetch-boilerplate` fetch binaries beside it (git-ignored) |
| `testdata/` | Sample runbooks and feature demos: the baseline's fixtures. `testdata/test-fixtures/tls/` holds the TLS tests' certificates, which `scripts/gen-tls-fixtures.sh` writes |
| `docs/` | The docs site (Astro and Starlight, its own `docs/package.json`). It serves each block's `blocks/<name>/docs.mdx` |
| `build/` | Icons and macOS entitlements for packaging |

## The baseline

`baseline/` names tests and code of 0.35 and earlier, whose tree (electron, src, cli, web and test at the repository's root) is deleted: each of its e2e specs with the specs in `e2e/` that cover it (`baseline/gate/e2eSpecs.ts`; `baseline/baseline.ts` and `baseline/gate/e2eSpecs.test.ts` name those specs too), each of its security tests with the test that ports it (`baseline/security-tests.ts`), and each behaviour that changed since (`baseline/behaviour-changes.ts`, with its patches in `baseline/behaviour-changes/`). Their old paths are data there, naming what was ported. A comment may cite where a port came from.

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

The UI kit is `packages/ui/`. The repository has no shadcn config, so a kit component is added by hand: write it at `packages/ui/src/<name>.tsx` (shadcn's source, with `cn` from `packages/ui/src/cn.ts`), add `@runbooks/ui/<name>` to the paths in `tsconfig.packages.json` and `packages/app-renderer/tsconfig.json`, and add the file to the kit's entries in `knip.json`, as `packages/ui/src/dialog.tsx` was.

Read `node_modules/effect/AGENTS.md` before writing Effect code.

## Key commands

| Command | Does |
|---|---|
| `just` | List the recipes |
| `just dev` | Start the app, its page from Vite's dev server |
| `just dev-runbook <path>` | `just dev <path>`: the app with that runbook open, the sample runbook by default |
| `just build` | Build the app into app-out |
| `just test` | Run the unit, e2e, runbook and docs tests |
| `just test-e2e` | Build the app and run its Playwright specs |
| `just test-e2e-run` | Run the Playwright specs against the build in app-out, without building first |
| `just compile-test-cli` | Compile the `runbooks` CLI into `resources/bin/runbooks-test` |
| `just package-local` | Package the app for this host into out/ as a folder, on macOS signed ad hoc and with a dmg |
| `just package` | Build this host's installers into out/, unsigned unless a signing identity is set |
| `just test-e2e-packaged`, `just check-packaged-cli <bin_dir>` | Run the specs tagged `@packaged`, and the package's compiled CLI, against that package: CI's Packaged E2E Tests |
| `just test-unit` | Run every bun test file but `docs/`'s and Playwright's specs: CI's unit tests |
| `bun packages/cli/src/main.ts test <path>` | Run a runbook's tests; `<path>/...` runs every runbook under a folder |
| `just test-runbooks` | Run the runbook tests under `testdata/` through `runbooks test`, as `just gate-fixtures` runs them: CI's Runbook Tests |
| `just gate-fixtures` | Run the baseline's fixtures through `runbooks test`; with fixture folders, only those |
| `just gate-coverage` | Print the block coverage matrix: each block by the interactions authors rely on, each cell with its fixture or test. Exits 1 on a cell nothing covers |
| `just gate-e2e-specs`, `just gate-fakes`, `just gate-toy-block-count`, `just gate-toy-block` | The rest of the baseline gate |
| `just check` | `just lint`, `just fmt-check`, `just knip` and `just typecheck` |
| `just fmt` | Format with oxfmt |
| `just props-tables` | Write each block's props table into its docs page |
| `just fetch-boilerplate`, `just fetch-plugins` | Fetch the vendored boilerplate CLI and the pinned plugin binaries |
| `just test-docs` | Spellcheck, build and link-check the docs site |

## Conventions

Each rule names the check that fails when it is broken, what that check covers, and what no check covers.

- The core and the blocks do no I/O and import no SDK: they reach the OS through Effect services (`packages/core/src/services/`), whose layers are in `packages/platform-node/src/layers/`. In `packages/core/` and `blocks/`, lint (`no-restricted-imports` and `no-restricted-globals` in `.oxlintrc.json`) bans Node's I/O modules, the SDKs (`@aws-sdk/*`, `@smithy/*`, `@modelcontextprotocol/*`, `chokidar`, `electron-updater`, and google-auth-library, which no package uses) and the I/O globals (`fetch`, `Bun`, `process` and others). `scripts/import-graph.test.ts` (`CORE_MAY_LOAD`) names each module from outside the tree that they may load; of Node's, only `node:path` and `node:crypto`.
- I/O and SDKs belong to the packages that run on Node: `packages/platform-node/` (the layers and the MCP server), `packages/app-main/` and `packages/cli/`. `packages/ui/` compiles with no Node types (its `tsconfig.json` sets `types` to none), so a Node import in its source fails the typecheck. In `packages/app-renderer/` one passes the typecheck, and no check stops a Node import there or an SDK import in either.
- The core keeps time through Effect (`Clock`, `Effect.sleep`), and so does a block's run. Lint bans only `setTimeout`, `setInterval` and `setImmediate`, in `packages/core/`, `blocks/core/` and each `blocks/<name>/block.ts`. `Date.now()` and `new Date()` pass it (`packages/core/src/domain/gitlab/auth.ts` calls `new Date()`), and no check covers them.
- A problem in how a runbook is written is a configuration error. The parser reports each as a `ConfigError` (`packages/core/src/document/configError.ts`) at its place, and every client shows them at load, before anything runs. A block gives its own through its props schema (a prop the schema refuses is a `badProp`) and by failing its `fields` with `PropError`s. A failure while a block runs (an exit code, a network or sign-in error) is that block's status, shown in the block: a task's run fails with a `TaskError`, a credential block with a `CredentialFailure` (`blocks/core/contract.ts`). The contract's types are the check: `fields` can fail only with `PropError`s, and a task's run only with a `TaskError`. A document lists its first `MAX_ERRORS` (100) errors and one that counts the rest, whatever the runbook holds: `FoundErrors` (`packages/core/src/document/foundErrors.ts`) builds each one listed, and `scripts/source/config-errors-built-by-found-errors.test.ts` fails on a `new ConfigError(` anywhere else but for a runbook file too large. No check covers the window's issues bar, which counts the error that counts the rest once for each block that has it.
- Only `packages/app-main/` imports Electron: the core, the layers and the blocks run in the CLI too. Lint (`no-restricted-imports`).
- A package imports only what `scripts/packages.ts` allows, by name. The compiler (project references), `scripts/packages.test.ts`, and the lint rule `no-relative-import-across-packages`.
- `blocks/core/` imports `effect` and nothing else. Lint rule `blocks-core-imports-only-effect`.
- A block's folder imports no other block's folder and not the registry. Code two blocks share goes in `blocks/core/` or `packages/core/`. Lint rule `no-import-between-blocks` and `scripts/import-graph.test.ts`.
- `blocks/<name>/block.ts` imports no React, no view and no Node built-in, not even `node:path`. Lint rules `no-react-in-block-ts` and `no-node-in-block-ts`, and `scripts/import-graph.test.ts`.
- No code in the packages names a block outside its folder: no string equal to its tag or holding `<Tag`, no key, JSX element or export named for it. `blocks/index.ts`, `blocks/views.ts`, `blocks/fakes.ts` and `blocks/inProcess.ts` hold one line each and nothing else. Lint rule `block-name-outside-its-folder`. A client loops over the registry instead.
- A block's `.ts` code throws nothing: it fails an Effect or returns a Result. Lint rule `no-throw-in-blocks` reports a `throw` and a call that throws on a bad value there, in `blocks/` and `blocks/core/`, and not in a test or a `.tsx` view, whose `switch` over a closed union throws on a variant its type rules out. The functions the engine calls before trust (`BEFORE_TRUST` in `blocks/core/contract.ts`) get no services, so they do no I/O through them: the compiler checks each against its type.
- In the core and the layers, an Effect dies only through `bugInRunbooks` (`packages/core/src/errors/bug.ts`), for a state the code rules out: a person reads a defect as an unexpected error, and its message says the fault is in Runbooks, not in the runbook. Code that can't return an Effect (a synchronous callback, a getter, a module's top level) throws `bugInRunbooksError` from the same file for such a state. Lint rule `die-outside-bug-in-runbooks` reports `die`, `dieMessage`, `dieSync`, `makeDieReason`, `orDie` and `orDieWith` by member, import or key, and `Effect.promise` as a member, an import or a destructured key of `Effect`: a rejection in it ends the Effect with the OS's own words, which a person reads as the runbook's. A promise Runbooks settles itself and never rejects goes through `neverRejects` (`packages/core/src/errors/bug.ts`), which dies through `orDie`, as only that file may, with the rejection as the defect's `cause`; one that can reject for a reason the OS or a person causes goes through `Effect.tryPromise`, with an error of its own. The rule can't see a key held in a variable, or a `throw` in code an Effect runs (`Effect.sync`, `Effect.suspend`, a generator), so review those. It misses `Effect.promise` where `Effect` has another name or is cast: `import * as E`, `import { Effect as Eff }`, `const E = Effect`, `(Effect as any)`, and `Effect[key]`. It reads no `throw` statement: a `throw` for a state the code rules out is for review to find, and the others left are for what a file, the OS or a server does, in code whose caller catches it, async or not (such as `packages/platform-node/src/path-validation.ts` and `packages/platform-node/src/layers/forgeHttp.ts`, and the synchronous code in `packages/platform-node/src/layers/NodeSessionDatabase.ts` and `packages/platform-node/src/layers/wasmLoad.ts`), or a parser's own error that its caller catches (such as `packages/core/src/remote-source.ts` and `packages/core/src/document/mdx.ts`). Tests and their support may die.
- A secret a scrubber is given leaves no run of 8 of its characters in what it returns: whole, split by a whitespace character or a character a reader doesn't see, or in a URL's userinfo, a `token=` parameter or an `Authorization` header. `packages/core/src/domain/vcs/secretScrubbers.test.ts` checks `redactSecrets`, `quoted`, `withoutValues` and `redactSourceCredentials`, and `packages/core/src/domain/gitAuth/failureText.test.ts` the git credential provider's failure text. The exemptions, each with its reason, are in `packages/core/src/test-utils/secretLeaks.ts`: `redactSecrets` misses a value split by most whitespace characters or by ESC, and, given no value, a token that is a URL's user name, with no password or an empty one; `withoutValues` matches a value only as it was given; and no scrubber that takes a value covers base64, base64url, hex or percent encoding. No check covers a scrubber missing from these tests, such as `stripUrlCredentials` (`packages/core/src/domain/git/url.ts`) and `redactedUrl` (`packages/platform-node/src/layers/boilerplateWrites.ts`).
- Only `packages/platform-node/src/layers/NodePluginProcess.ts` names a plugin binary. Lint rule `plugin-binary-outside-owner`.
- The core and the blocks use no computed `import()`, no `import.meta`, and import no test file. Lint rules `no-computed-import`, `no-import-meta-in-core-or-blocks`, `no-test-import-in-core-or-blocks`.
- Nothing memoizes by hand: the React Compiler does. Lint (`no-restricted-imports`) bans importing `useMemo`, `useCallback`, `memo` and React's default export in `packages/app-renderer/`, `packages/core/` and `blocks/`, not in `packages/ui/`; the `react-compiler` rules keep components compilable everywhere.
- The window runs its effects with `Effect.runFork`. Lint (`no-restricted-properties`) bans `Effect.runPromise` in `packages/app-renderer/`; `Effect.runSync` and `Effect.runPromiseExit` pass it, and no check covers them.
- The window, the blocks and the kit copy to the clipboard only through `packages/ui/src/clipboard.ts`: `useCopyToClipboard` for a button, `copyToClipboard` where none shows. It gives each copy its feedback, its timer's cleanup and the reason a failed one gives. Lint (`no-restricted-properties`) bans a `clipboard` property in `packages/app-renderer/` (its tests aside), `blocks/` and `packages/ui/`, but not in `packages/ui/src/clipboard.ts`, the one kit file that needs it. It sees `navigator.clipboard`, `navigator["clipboard"]` and `const { clipboard } = navigator`. Lint rule `clipboard-outside-owner`, over the same files, reports the property read by its name through `Reflect.get(navigator, "clipboard")` and the property descriptor (`Reflect.getOwnPropertyDescriptor`, `Object.getOwnPropertyDescriptor`). No check covers `document.execCommand("copy")`, `clipboardData.setData` in a copy event, a key built at run time or held in a variable, or an aliased `Reflect` (`const R = Reflect`).
- Classes are a closed set; blocks are an open set. A choice by class names every class in a `switch` (whose `default`, if it has one, takes `never`, as the window's do), so a fifth class fails the typecheck there until it says what the fifth does. `scripts/fifth-class.test.ts` adds a fifth class to a copy of the packages and typechecks it: it fails in the parser, the engine, the test CLI and the window, and at the choices that once fell to an else (`classTakes` in `packages/core/src/document/parse.ts`, `asksOf` in `packages/cli/src/testFile.ts`, `shownPropsOf` and `markdownPropsOf` in `blocks/core/registry.ts`), and at `providesOf` there. The protocol's `BlockSummary`, `BlockView` and `DocumentBlock` (`packages/core/src/engine/protocol.ts`) are unions on class, each member holding only what its class has; a class with no member of its own fails the typecheck at each. No check finds a new compare with one class that leaves the rest to an else, or a `default` that takes a fifth class unseen.
- No unused file, export or dependency: knip (`knip.json`), which `bun run knip` runs twice. The first run's entries are the programs, the tests and the scripts, so it reports an export nothing imports. The second, `knip --production --files`, starts only from the programs (the entries marked `!`, and what `electron.vite.app.config.ts` builds), so it reports a file in `packages/` or `blocks/` that only a test reaches; it leaves out the test support, `packages/<package>/src/test-utils/` and `packages/<package>/src/integration/` among it. Knip reports no entry as unused and no unused export of one, so of the files a package declares in `tsconfig.packages.json`, only the two contracts, `blocks/fakes.ts` and the UI kit are entries, and `scripts/packages.test.ts` fails on any other. A new program goes in `entry`, marked `!`.
- No invisible character written literally: write it as an escape. `scripts/source/invisible-characters.test.ts`, over every tracked file git calls text. No check reads a file with a NUL byte in its first 8,000 bytes, such as one in UTF-16, or a submodule's files.
- No block draws a runbook's own text with a character a reader doesn't see (a right-to-left override, a zero-width space, a tag character) as it is: the window draws it through `ScriptText`, the engine quotes it with `said`, and the tools and the CLI write each as its code point. `scripts/author-text/guard.test.ts` opens each registered block's fixture, hostile in each text the block takes and in the other blocks of the fixture (`scripts/author-text/hostile.ts`), through the engine and the window, on the page and in instruction mode, and fails with the block's name and the text's label on a text, an attribute or a field's value that holds one. It reads the whole document, portals and its title too, after each step that draws more: a run of each task, three times, with a script that prints them on both streams and fails, then one that ends well and writes them, and a second line, to each output the fixture's blocks declare, through the run's outputs file (a tool check finds each tool at a path that hides them), then one that ends with a warning; a run of each that never ends, read while it goes on and then stopped; each tab of a block, the first opened again after; each Add of a map, which opens a new entry's form; each bar segment of a plan, focused; Load page; Contents; each next page; and each list of the command palette. It fails an output's chip that holds a line break, and a tooltip of more than 200 characters. It opens each sign-in block again with a provider whose text hides them, and with one whose missing tool does, and a session whose notes of its reload, its watching and its saving hide them (the view the window reads, altered). A new block is covered by being registered and having a fixture that parses: the guard fails on a block with none, on a fixture that doesn't parse, and on a block it didn't open, compared by name with the registry's. No check covers a state no fixture reaches, such as a click the guard doesn't make.
- No file comes back to the folders of 0.35 and earlier: `scripts/source/old-tree-gone.test.ts` fails on a file tracked in electron, src, cli, web or test at the repository's root.
- No test is left focused with `only`: it runs alone, and the rest of the run is reported as not run, in a green run. Three checks. Lint rule `no-focused-tests` reports `.only` on `test`, `it` and `describe` and their members (`test.describe.serial.only(`), in bun's, Playwright's and Jest's forms, with `test["only"]`, `test?.only(` and `test.only.each` among them. The baseline gate's `focusesOf` (`baseline/gate/fakes.ts`) fails each test the coverage ledger or an e2e credit names when its file has an `.only` anywhere, and says it is focused. Playwright's `forbidOnly`, set in `e2e/playwright.config.ts` when `CI` is, which `e2e/playwright.packaged.config.ts` spreads, fails an e2e run that has one; bun's own error in CI (".only is disabled in CI environments") fails a unit run. The lint misses `(it as any).only`, `const { only } = it`, a renamed or namespace import (`import { test as t }`, `import * as bun`), `const t = test`, a key held in a variable (`test[key]`), and `fit(` and `fdescribe(`. The gate misses `test["only"](`, `test?.only(`, `.only<T>(`, `.only.each`, `.only.skip(`, the same aliases and casts, `fit(` and `fdescribe(`, and reads only the files the ledger and the credits name. `forbidOnly` and bun's CI error catch each of these when the tests run, in CI; a person working locally may still focus a test.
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

What a block shows or asks beyond its class goes through five channels, which the engine and every client run the same way for any block, naming none:

- `findings`: what a task's run found, for its view, as JSON only its schema reads (Prerequisites' tools).
- `question`: what a task's run asks before it starts, with its choices (GitClone's folder already there).
- notices: a warning under a block (`Notice`), which the engine posts from `checkResumed` or `freshPath`.
- `viewData`: what a display, form or task block reads for its view with its services, after trust, as JSON only its schema reads (DirPicker's folders, TemplateInline's file).
- `lookup`: what a person asks a task for while its form is open, answered with its services and the git credential it names, after trust, as JSON its own schemas read and write, for a person only and never an agent (GitClone's repository browsers).

What another block may name it for is `provides`, plus what two members give: a task's `repository` gives the repository a later block works in, and a credential block's `gitCredential` gives the git credential a later block's git uses (`providesOf` in `blocks/core/registry.ts`). A new block's feature goes on a channel, or on a member any block may declare that the engine reads without naming the block. No check stops a member only one block uses.

### Adding a block

To add a block, follow `.claude/skills/new-block/SKILL.md`: the rules below as ordered steps, each with the check that must pass before the next.

The toy blocks (`baseline/gate/toys/`, a patch each) are the smallest blocks the gate proves a developer can add, one of each class: `Toy`, a task with one described prop and its view; `ToyFollow`, a task with no view that names another block in its `references`, gives an output, and is expected blocked in its fixture until that block is done; `ToyForm`, a form with no view, whose fixture also leaves its required field empty; `ToyDisplay`, a display block and its view; `ToyAuth`, a credential block with no view, whose in-process provider, in its folder, reaches no network and takes a token at face value. For a credential block, that proves only a provider served in process: one a plugin serves also needs its pin in `resources/plugins.lock` and its fake in `blocks/fakes.ts`, which no toy has. Each has its docs page with the props table, one fixture with its test file, its line in `blocks/index.ts`, and, with a view, its line in `blocks/views.ts`, or, with an in-process provider, its line in `blocks/inProcess.ts`. To change a toy, `just gate-toy-block-put <name>` puts it in the tree from its patch, and once it passes, `just gate-toy-block-patch <name>` writes its patch back and takes it out.

The baseline freezes 22 tags of an earlier version and their props (`baseline/props.json`). A new tag adds nothing there: `baseline/baseline.test.ts` checks only that the 22 stay documented, each with its frozen props.

1. Make the block's folder, named for its MDX tag in kebab case (`AwsAuth` is `blocks/aws-auth/`).
2. Write `blocks/<name>/block.ts`. Export the block, made with `defineDisplay`, `defineForm`, `defineTask` or `defineCredential` from `@runbooks/blocks-core/contract`. Its `name` is the tag. Its `since` is the release that will first ship it, the one after the latest (`gh release list --limit 1`); `registryProblems` in `blocks/core/registry.ts` checks only that it is a version. A form, task or credential block lists in its `references` each prop that names a block (a `BlockId` or a list of them), with the capability that block must provide: the typecheck refuses one left out.
3. Add its line to `blocks/index.ts`, one line, anywhere in the file: `export { toy as Toy } from "./toy/block.ts"`.
4. If it draws more than its class's view (a display block always does), write `blocks/<name>/View.tsx`, typed with `ViewPropsOf` from `@runbooks/blocks-core/registry`, and add its line to `blocks/views.ts`, one line, anywhere: `export { ToyView as Toy } from "./toy/View.tsx"`. A view draws the runbook's own text, such as a title or a prop, through `markedOneLine` or `markedInvisible` from `@runbooks/core/protocol`, so a character a reader doesn't see shows as its code point: `scripts/author-text/guard.test.ts` fails a block that draws it as it is.
5. Give each prop a description, `.annotate({ description })` on its schema. Write its docs page, `blocks/<name>/docs.mdx`, with the props table markers (`blocks/command/docs.mdx`), and run `just props-tables`, which writes the table from the schema and refuses a prop with no description, as `scripts/docs/coverage.test.ts` does.
6. Add it to `docs/src/content/docs/authoring/blocks.md`, the docs' hand-written list of every block, in its group, and to the Progress section there: a block the user acts on gets a row in its "Done when" table, and a display block goes in the sentence under the table that lists the blocks that aren't steps. These are places the block's name goes beside its registry lines, and no check covers them. If it declares `cosmetic` props other than `title` and `description`, add its row to the table in `docs/src/content/docs/commands/watch.mdx`, which `blocks/index.test.ts` checks.
7. Add at least one fixture: `blocks/<name>/testdata/<case>/runbook.mdx` with its `blocks/<name>/testdata/<case>/runbook_test.yml`. Start from `testdata/sample-runbooks/my-first-runbook/runbook_test.yml`; the format is `docs/src/content/docs/authoring/testing.mdx`.
8. Test it: `blocks/<name>/block.test.ts` for its functions, `blocks/<name>/View.test.tsx` for its view, and for a task that runs a process, `blocks/<name>/cli.test.ts` through `runbooks test` (`blocks/command/cli.test.ts`). No check requires these files, but the block's row of the coverage matrix (`just gate-coverage`) must have no uncovered cell: each interaction its class takes part in is covered by a fixture that runs it, or by a test named in `baseline/gate/coverageLedger.ts` (its file, its title, and what it `covers`), and at least one beyond a client running it is the block's own. A cell a toy of its class covers passes, and the report says so.
9. A credential block names its `provider`: a plugin binary from gruntwork-io/runbooks-plugins, pinned in `resources/plugins.lock`, or an in-process provider as GitAuth's is. A plugin-served block adds `blocks/<name>/fake.ts` and its line in `blocks/fakes.ts`, which a run from source signs in against with `RUNBOOKS_FAKE_CREDENTIALS=1`. An in-process one adds `blocks/<name>/inProcess.ts`, its live and face-value forms (`InProcessForms` in `packages/core/src/credential/inProcess.ts`; the provider's code may be there, as `ToyAuth`'s is, or in the core, as GitAuth's is), and its line in `blocks/inProcess.ts`, which the app, `runbooks test` and `runbooks mcp` serve. `blocks/index.test.ts` checks that each provider has its line in `blocks/inProcess.ts`, or both its pin and its fake.

Outside its folder, a block changes only its line in each registry file, its window spec `e2e/<name>.spec.ts`, its places in the docs (step 6), an entry under "New Features" in `.github/release-notes/unreleased.md`, for a plugin-served credential block its line in `blocks/fakes.ts` and its pin in `resources/plugins.lock`, and for an in-process one its line in `blocks/inProcess.ts`. A cell of its coverage row that no fixture covers adds its test to `baseline/gate/coverageLedger.ts`, and a fixture the window can't drive adds its entry to `baseline/step3.ts`. Every new block also changes six files the tests hold to the registry: the coverage matrix's totals in `baseline/gate/coverage.test.ts`, and the five toy patches under `baseline/gate/toys/`, which hold the registry files' blob hashes and which `just gate-toy-block-patch` writes back once the block is committed (step 10 of `.claude/skills/new-block/SKILL.md`). New words in its docs page go in `docs/cspell.json`. What checks a new block:

- `blocks/index.test.ts`: the folder is the tag's, and it has a docs page and at least one fixture, each with its runbook and test file. A credential block's provider is served, as step 9 says.
- `blocks/views.test.ts` and the typecheck (`blocks/viewMap.ts`): each `blocks/<name>/View.tsx` has its line in `blocks/views.ts`, and each display block has a view.
- `scripts/docs/coverage.test.ts`: the docs page has the props table its schema gives, and each prop has a description.
- `baseline/gate/coverage.test.ts`: the block's row of the coverage matrix has no cell nothing covers and covers an interaction beyond a client running it, and each test the ledger names is in its file, runs, asserts and is its block's: in `blocks/<name>/`, or an e2e spec that names the block. Its failure names each cell, `tag, interaction`, and says to add a fixture or a ledger entry.
- `baseline/step3Fixtures.test.ts`: each fixture passes through `runbooks test` and `runbooks mcp`. `e2e/step-3-fixtures.spec.ts`: each passes in the window.
- CI (`.github/workflows/test.yml`) runs these in its lint, unit, e2e and docs jobs. Its baseline gate job checks the toy blocks: `just gate-toy-block-count` (at most two lines outside each one's folder) and `just gate-toy-block`. That adds each toy's folder and appends its registry lines to the files' ends, runs the checks, the unit tests that read every block (`UNIT_TESTS` in `baseline/gate/toyBlock.ts`), `runbooks test`, `runbooks mcp` and the window over every toy's fixtures, then takes out exactly what it added, on a SIGINT or SIGTERM too. A run that can't take a toy out exits 3, naming it and how to take it out by hand, and the next run takes out what one left. Its first step with the toys in (`covered`) loads the registry and the toys' fixtures and checks that there is a toy of each class, and a task that names another block, gives outputs and is expected blocked in its fixture (`uncovered` in `baseline/gate/toyBlock.ts`).

## Testing

Maximize real code paths. Mock only at true boundaries. Prioritize coverage by risk, not line count. The services' fakes and contract suites are in `packages/core/src/test-utils/`.

- **Unit**: `just test-unit` runs `just fetch-boilerplate`, then every bun test file but `docs/`'s (`just test-docs`) and Playwright's specs, as CI's unit job does, so a new folder's tests run with no change. For one folder: `bun test blocks/command`. A test that runs the vendored boilerplate, such as the template blocks' or `baseline/step3Fixtures.test.ts`, needs `just fetch-boilerplate` to have run once: `bun test scripts baseline` on a fresh clone fails 8 tests without it. The window's and the kit's tests run under bun with a page from `packages/ui/src/test-dom.ts`, one test file's in a global of its own: run more than one of them with `bun test --isolate`, as `just test-unit` does. `installDom` refuses a second page in one global, since what the second file saw would depend on which files ran before it.
- **E2E**: `just test-e2e` builds the app and runs `e2e/` with `e2e/playwright.config.ts`. A spec runs against the build, not the source: after a change, `just build` before `bunx playwright test --config e2e/playwright.config.ts <spec>`, or before `just test-e2e-run` for every spec.
- **Packaged E2E**: `just package-local`, then `just test-e2e-packaged`, runs the specs tagged `@packaged` or `@packaged-only` against the package (`e2e/playwright.packaged.config.ts`), as CI's Packaged E2E Tests does. Tag a test or a describe with `{ tag: "@packaged" }` to run it there as well as in E2E Tests, or `{ tag: "@packaged-only" }` for what only a packaged app does, which E2E Tests leaves out. A packaged app ignores the fake credential providers, `RUNBOOKS_TEST_AGENT_PORT`, `RUNBOOKS_TEST_INSECURE_SESSION_KEY` and `RUNBOOKS_TEST_TRASH_DIR`, and its launch's `output()` throws, so a test that needs one of those stays untagged. `e2e/packagedSelection.test.ts` lists the tagged tests: add a new one there.
- **Runbook tests**: `bun packages/cli/src/main.ts test <path>`. Each block's testdata runs in the unit and e2e tests above; `just test-runbooks` runs the baseline's fixtures through `just gate-fixtures`, as CI's runbook test job does. Credential blocks sign in through the plugins `just fetch-plugins` fetches.
- **Test files**: every runbook under `blocks/<name>/testdata/` has its test file, which `blocks/index.test.ts` checks. `testdata/` holds the baseline's 39 fixtures, 38 frozen and kitchen-sink: `baseline/baseline.test.ts` fails when one is gone or a test file appears anywhere else under `testdata/`. No check requires a runbook there to have one, and five have none. A new fixture goes in its block's testdata.
- **Baseline gate**: `just gate-e2e-specs`, `just gate-fakes`, `just gate-toy-block-count` and `just gate-toy-block`, in CI's baseline gate job.
- **Coverage matrix**: `just gate-coverage` prints each block by the interactions authors rely on (reads, form and sign-in feeding a task, waits, reset, reload, trust, chapters, and the CLI, MCP and window running it). `baseline/gate/coverage.test.ts` fails it in CI's unit job; `just gate-coverage` fails the same way and prints the matrix.

## Bug fixes

When fixing a bug caused by a repeated pattern, search for all instances before making changes. Fix them all at once or extract a shared function.

## Don't do this

- **Don't use npm/yarn**: use bun.
- **Don't name a block outside its folder** and its registry lines.
- **Don't add a block without its docs page, fixtures and tests.**
- **Don't return a secret from a block's `viewData` read**: what it returns isn't redacted, and every client gets it, an agent and the window alike. A read gets each sensitive value as `<redacted>`; a secret it reads some other way, such as from a file, stays out of what it returns.
- **Don't skip pre-commit hooks**: fix spelling or update `docs/cspell.json`.
- On feature branches, don't preserve backward compatibility with earlier versions of the same feature branch.
