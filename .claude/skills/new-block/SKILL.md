---
name: new-block
description: Add a block (a new MDX tag) to Runbooks - settle its contract and class, write its folder (block.ts, view, docs page, fixtures, tests), add its registry lines, and run the checks a new block must pass before its PR. Use when asked to add, create or write a new block.
---

# Adding a block

A block is its folder, `blocks/<name>/`, plus one or two registry lines, its window spec `e2e/<name>.spec.ts`, and the few files steps 4, 7 and 9 name. The engine, `runbooks test`, `runbooks validate`, `runbooks mcp` and the window loop over the registry, so they take a registered block with no change in `packages/`. AGENTS.md's Blocks and Conventions sections hold the rules. This skill orders them into steps, each ending in a check. Read those sections before step 1.

Throughout, `<Tag>` is the MDX tag (PascalCase), `<name>` its folder in kebab case (`AwsAuth` is `aws-auth`), `<camelName>` its export in camel case (`awsAuth`), and `<case>` a fixture's folder. Work the steps in order: each check must pass before the next step.

## 1. Settle the contract

Write these down before any code. They go in the PR description.

- **Its tag**, in PascalCase, a word no code in `packages/` or `blocks/` already uses as a string, a key or a name. Once the tag is registered, the lint rule `block-name-outside-its-folder` fails at each use outside the block's folder and its registry lines: a string that is the tag or holds `<Tag`, and an object or interface key, a JSX element or an export named it. Comments don't count. Registering `Note` fails it at Admonition's "Note", among others, and `Reason` at the `Reason` field of `packages/core/src/domain/plan/summary.ts`. A grep for the string misses a key such as that one, so ask the rule itself, in the check below.
- **What it does**, in one sentence an author would read in the docs.
- **Its props**: each name, type, whether it is required, its default, and a one-sentence description. The descriptions become the docs' props table.
- **What it gives the runbook**: nothing; values a person submits; outputs, files and a pass or fail; or environment under a named scope. That picks the class (below).
- **Its outputs**: each name, and whether it is sensitive.
- **What it names**: each prop that holds another block's id, and the capability (`Capability` in `blocks/core/contract.ts`) that block must provide.
- **How it fails**: a problem in how the runbook is written is a configuration error, reported before anything runs (a prop the schema refuses, `writtenChecks`, a form's `fields` failing with `PropError`s). A failure while it runs is its status, shown in the block (a task's `TaskError`, a credential block's `CredentialFailure`). AGENTS.md's Conventions say which is which.
- **What it may do to the machine**: a task's or a credential block's `effects` (`MachineEffect`). A choice of its question that does more, such as a push, declares it on the choice (`Choice.effects`, person-only), not on the block. What it can't do with some props, it names in `unusedEffects`, and `blocks/unusedEffects.test.ts` watches it.
- **Anything it shows or asks beyond its class**: one of the five channels AGENTS.md lists (`findings`, `question`, notices, `viewData`, `lookup`). If the block needs a member no channel or existing member carries, stop. A member one block alone needs doesn't go into the contract: solve it in the block, carry it on a channel, or give it a second block that sets it. With two blocks, it is a contract change to `blocks/core/contract.ts`, in its own PR.

Pick the class from what it gives the runbook (`BlockClass` and the four block types in `blocks/core/contract.ts`; the class table in AGENTS.md):

| If the block | Class | Define with | Read as the model |
|---|---|---|---|
| gives nothing: no status, no step, nothing saved | display | `defineDisplay` | `blocks/admonition/` |
| holds values a person submits, every value a field | form | `defineForm` | `blocks/inputs/` |
| runs on a click and gives outputs, files, and a pass or fail | task | `defineTask` | `blocks/command/` |
| signs in and gives environment under a named scope | credential | `defineCredential` | `blocks/aws-auth/` |

- If the props choose between two classes, it is a chooser (`defineChooser`): read `blocks/iframe/`.
- If it is an existing block with some props locked, it is an alias: one registry line and no folder (`gitHubAuth` in `blocks/git-auth/block.ts`).
- `baseline/gate/toys/` holds the smallest block of each class as a patch (`toy.patch` a task, `toy-form.patch`, `toy-display.patch`, `toy-auth.patch` an in-process credential block). Read the one of your class for the least a block must declare.

Check: the class is one row of the table, and every prop, output, reference and failure has a line in your notes. The tag collides with nothing: the rule reads the tags from `blocks/index.ts`, so append step 4's first line there now, though the folder isn't there yet, and lint:

```bash
echo 'export { <camelName> as <Tag> } from "./<name>/block.ts"' >> blocks/index.ts
bun run lint 2>&1 | grep block-name-outside-its-folder   # prints nothing
```

A line it prints names the file, the line and the use that collides: pick another tag, and edit the line in `blocks/index.ts`. Lint itself exits 1 until step 2's `block.ts` is there, on one warning, at `blocks/index.test.ts`.

## 2. Write `blocks/<name>/block.ts`

Each file a block may have, and the block that shows it best:

| File | Holds | Read |
|---|---|---|
| `block.ts` | The definition: props schema (each prop `.annotate({ description })`), class, `since`, `references`, `effects`, outputs, and the class's functions (a task's `run`, a form's `fields`, a credential block's request). No React, no Node, no `throw`. | your class's model |
| `shape.ts` | What its view reads: the block's class and, with their schemas, its props, findings and view data. Only beside a `View.tsx`. | `blocks/finish/shape.ts` |
| helper modules beside it | Code `block.ts` calls when it is long. There is no separate driver file: the engine drives every block. | `blocks/prerequisites/check.ts` |
| `View.tsx` | What it draws beyond its class's view. A display block always has one. | `blocks/admonition/View.tsx` |
| `fake.ts` | A plugin-served credential block's fake provider (step 8) | `blocks/aws-auth/fake.ts` |
| `inProcess.ts` | An in-process credential provider (step 8) | `blocks/git-auth/inProcess.ts` |
| `docs.mdx` | The docs page, with the props table (step 5) | `blocks/admonition/docs.mdx` |
| `block.test.ts`, `View.test.tsx`, `cli.test.ts` | Its tests (step 7) | `blocks/admonition/`, `blocks/check/`, `blocks/command/` |
| `testdata/<case>/` | Its fixtures, each a `runbook.mdx` and `runbook_test.yml` (step 6) | `blocks/admonition/testdata/` |

A prop typed `RunbookPath`, or a list of them, needs `runbookFiles`, or a task's `scripts`: the typecheck fails a definition with neither.

A display or task block whose prop is a template with `{{ }}` in it names the prop in `templates`, with who fills it: `"boilerplate"`, which renders the text as a file's, or `"runbooks"`, which puts each value in its place. Give a map kept in a constant `satisfies Templates<Props>`, or a misspelt prop in it passes the typecheck.

A task with `files` among its `effects`, a `repository` or a `renderOutput` gives `writtenNames`: the name of each file and folder it writes, as the author or the form wrote it, and the values the name reads, as `blocks/template-inline/block.ts` does. It gives `Result.succeed([])` when no value fills a name. A name that reads a sensitive value is then refused, when the runbook opens or before the run, since a name is shown wherever files are listed. `registryProblems` in `blocks/index.test.ts` fails a task that leaves `writtenNames` out.

`name` is the tag. `since` is the release after the latest one `gh release list --limit 1` prints.

A task's buttons take their words from its `labels` (`TaskLabels` in `blocks/core/contract.ts`): `run` and `running` where "Run" doesn't say what it does (`running` ends in no dots: the window adds "…"), `done` where the line under its buttons should say more than "Done", and `reset` for a button that sends the engine's reset once a run has ended, as Command's "Reset" and GitClone's "Clone again". A view that has more to say there than one text, as Prerequisites has, draws the line's words itself through the `resultLine` prop (`ViewProps` in `blocks/viewMap.ts`); its second argument, true, says that something goes on before a run, and keeps the running sign and the step's colour. `rowButton` puts a view's own button in the block's row, drawn by the frame (`does: "run"` is greyed whenever the block can't run, and `"startOver"` comes back as a reset does), and `belowLine` puts content after the line. A button that the view draws outside the row takes its `aria-label` from `heard`, given the word on it. The window draws a reset only where the block names one; with none, only an agent or the CLI can reset it. Name one where a person needs to start over, and always for a task whose `scripts.sources` gives `ONLY_MARKS_DONE`: once it passes it offers no run until a reset, so without one its person has no way back. "every task a pass leaves done" in `blocks/index.test.ts` fails a task in your testdata that stays done and names none.

The window shows the prop your `messages.failure` names only for a `TaskFailed` that has an `exitCode` or `verdict: true`. For any other it shows the error's `message`, as the block didn't get to do its work. Set `verdict: true` when a run with no exit code did its work and the answer is a fail, as `blocks/prerequisites/check.ts` does.

Check:

```bash
bun check                      # the typecheck; `references` left out of a task fails here
bun run lint                   # no-throw-in-blocks, no-node-in-block-ts, no-react-in-block-ts, ...
                               # import-outside-package-reads names an export no block imports yet: add it to blocks in scripts/packages.ts
```

## 3. Write the view, if it has one

A display block always has one; another class has one only if it draws more than its class's view. Write it before the registry lines: a display block registered with no view fails the typecheck at `blocks/viewMap.ts`, and so does a view that carries no shape.

What the view reads of the block is declared in its `shape.ts`, as `<camelName>Shape`: the block's `class`, the `props` the view reads, and the block's `findings` and `viewData` schemas if it has them. The window loads this file, so it imports nothing the block runs. `block.ts` spreads `...<camelName>Shape.props.fields` into its own props, so each is written once, and a block that isn't a display names them in `shown`, which is what the engine sends.

The view's props are `typeof <camelName>Shape.props.Type`, and `View.tsx` ends with `<Tag>View.shapes = [<camelName>Shape] as const`; a chooser's view has one shape for each class (`blocks/iframe/View.tsx`). Once the view is registered, `blocks/viewMap.ts` fails the typecheck on a view that reads a prop its shape lacks, and `blocks/views.test.ts` fails on a shape with another schema than its block's, or with a prop the engine doesn't send. Draw the runbook's own text (a title, a prop) through `markedOneLine` or `markedInvisible` from `@runbooks/core/protocol`, or `scripts/author-text/guard.test.ts` fails it.

Check: `bun check` passes.

## 4. Add the registry lines

The toy-block gate (`baseline/gate/toyBlock.ts`, `just gate-toy-block-count`) proves a block needs only its folder and at most two lines outside it:

1. `blocks/index.ts`: `export { <camelName> as <Tag> } from "./<name>/block.ts"`, anywhere in the file. Step 1 added it.
2. With a view, `blocks/views.ts`: `export { <Tag>View as <Tag> } from "./<name>/View.tsx"`. With an in-process provider instead, `blocks/inProcess.ts`.

Outside code, a block also changes:

- `docs/src/content/docs/authoring/blocks.md`: its line in the hand-kept list of blocks, in its group, and in the Progress section. A block the user acts on is a step, and gets a row in the "Done when" table. A block with nothing in it for the user to do, such as a display block, isn't: it goes in the sentence under the table that lists the blocks that aren't steps. No check covers either.
- `e2e/map/features.ts`: its tag and its docs page in the row of the feature it serves, or a row of its own. The list is full, so a new row raises the limit in `e2e/map/features.test.ts` in the same change. `bun test e2e/map/features.test.ts` names what no row has.
- `.github/release-notes/unreleased.md`: an entry under `## ✨ New Features`, written with the block, as the file's comment says: a line under `### Also new`, or a `### ` section of its own with the smallest snippet that shows it, for a block an author will want shown. The release skill's Format section (`.claude/skills/release/SKILL.md`) gives the shape, and the entry links the docs page, `https://runbooks.gruntwork.io/authoring/blocks/<tag in lower case>/`.
- `docs/src/content/docs/commands/watch.mdx`: a row, if it declares `messages`, or `cosmetic` props. Its own `title` and `description` need no line in `cosmetic`, and neither does a prop its `messages` names.
- `docs/cspell.json`: new words its docs page uses.
- `blocks/oneUserMembers.test.ts`, which lists the members of the contract one block alone sets, and only shrinks: for a member the block is the second to set, take its line out and lower the ceiling. A block that is the only one to set a member gets no line: see step 1.
- `blocks/tokenHosts.test.ts`, for a block that makes a call with a git login's token: a way in `WAYS` that makes the call.
- `scripts/packages.ts`: under `blocks`, each export of another package that no block's own code imported before. The lint rule `import-outside-package-reads` names the line to add.
- For a plugin-served credential block, its line in `blocks/fakes.ts` and its pin in `resources/plugins.lock` (step 8).

Check:

```bash
bun check                               # with the view registered, blocks/viewMap.ts checks its props
bun run lint                            # exit 0: no block-name-outside-its-folder, so the tag collides with nothing
bun test --isolate blocks/index.test.ts blocks/oneUserMembers.test.ts blocks/views.test.ts
                                        # fails only the tests below, each until its step
```

- "every block in the registry > ships docs.mdx, and testdata ...": until steps 5 and 6.
- "names each member of the block contract only one block sets ...": a member only this block sets, which it prints, to be handled as step 1 says, or a listed line it has made untrue, to take out.
- "only shrinks the list of members ...": until the ceiling is the list's length.
- A task or credential block: "every block's instruction > shows no value it reads, for each task and credential block in each block's testdata": until step 6 gives it a fixture with the block written well-formed.
- A block with `cosmetic` props: "every block's cosmetic props > change nothing its functions give, for each block in each block's testdata": until step 6 too. If they go beyond its own `title` and `description`, "every block's cosmetic props > are the watch mode page's table, but title and description ...": until the row in `watch.mdx` above is there.

## 5. Write the docs page

`blocks/<name>/docs.mdx`: front matter `title: <Tag>` (in angle brackets), what it does, an example, a section per behaviour an author needs, then `## Props` with the two table markers copied from `blocks/admonition/docs.mdx`. The site's build copies the page to `/authoring/blocks/<tag in lower case>/` (`scripts/docs/site-pages.ts`) and the sidebar lists it by itself: the Blocks group is generated from that folder. Add no screenshot unless asked to.

```bash
just props-tables                 # writes the table from the schema; exits 1 naming a prop with no description
bun test scripts/docs             # the page has the table its schema gives, and each of its examples opens
just test-docs                    # spell check, site build and link check; add new words to docs/cspell.json
```

## 6. Write the fixtures

Each fixture is `blocks/<name>/testdata/<case>/runbook.mdx` with its `runbook_test.yml`. Start the test file from `testdata/sample-runbooks/my-first-runbook/runbook_test.yml`; the format is `docs/src/content/docs/authoring/testing.mdx`.

- One fixture per behaviour an author relies on, each step naming a block by its id and its expected result.
- `testdata/misconfigured/`: one block per configuration error the block gives, each with a step `expect: config_error` and `error_contains` holding the error's words, and one well-formed block that still works (`blocks/admonition/testdata/misconfigured/`). A `config_error` step expects only the errors of the block it names, so every test case of the fixture needs those steps, not just the first: a case with fewer fails on the errors of the blocks it leaves out (`blocks/git-auth/testdata/misconfigured/`'s "detection off").
- A fixture for each cell of the coverage matrix that your class leaves to fixtures. `just gate-coverage` prints what each cell means and, for each cell, the test case that covers it. A toy of the class covers the cells marked `class` there: its Reset, Reload and Trust (a test in step 7 covers them for a block of its own), a task's and a form's Chapters, and a credential block's Waits. Each fixture below is one the repo credits with the cell, so it is the shape to follow, with your block in the place of the block it is about:
  - **display**: Reads, as `blocks/admonition/testdata/values` ("values"): another block's values fill its props, through `inputsId`. Chapters, as `blocks/chapter/testdata/sign-in` ("signed in"): it inside a `<Chapter>`, in a test case where it runs.
  - **form**: Reads and Form → task, as `blocks/dir-picker/testdata/root-dir` ("root-dir"): a task reads its values through `inputsId`.
  - **task**: Reads and Form → task, as `blocks/command/testdata/messages` ("a filled form"): it reads a form's values through `inputsId`. Reads also covers another task's outputs, as `blocks/check/testdata/end-to-end` ("end-to-end"): `{{ .outputs.<id>.<output> }}`. Waits, and Sign-in → task if it has the `process` effect (which gives it `envFrom`, `env` and `exclusive`) or a reference that asks for the `env` or `git-credential` capability, as `blocks/aws-auth/testdata/detect` ("found" and "nothing to find"): it takes a credential block's login through `envFrom`, and a test case expects its step `blocked`, as the credential block found no login. A task without the `process` effect gets its Waits from a reference of its own, as ToyFollow does: its fixture is in `baseline/gate/toys/toy-follow.patch`.
  - **credential**: Reads, as `blocks/aws-auth/testdata/values` ("the form's account"): a form's values fill its props. Chapters, as `blocks/chapter/testdata/sign-in` ("signed in"). Sign-in → task, as `blocks/aws-auth/testdata/detect` ("found"): a task takes its login through `envFrom`.

  Every fixture covers CLI, MCP and Window, unless `baseline/step3.ts` leaves it out (step 9).

A fixture with a credential block in it signs in against the block's fake, which a run from source does only with `RUNBOOKS_FAKE_CREDENTIALS=1` in the environment (`blocks/fakes.ts`). Without it, `runbooks test` fails a Sign-in → task fixture with "aws: Expected success, got skip ... AWS STS refused the credentials".

Check:

```bash
bun packages/cli/src/main.ts validate blocks/<name>/testdata/<case>                      # "1 valid, 0 invalid. 0 errors" for a well-formed fixture
bun packages/cli/src/main.ts validate blocks/<name>/testdata/misconfigured               # each error, at its line; exit 1
RUNBOOKS_FAKE_CREDENTIALS=1 bun packages/cli/src/main.ts test blocks/<name>/testdata/... # "0 failed"
bun test --isolate blocks/index.test.ts blocks/views.test.ts blocks/trustGate.test.ts    # "0 fail": docs page and fixtures there
just gate-coverage                                                                       # the block's row may still show **no** only where step 7's tests go
```

## 7. Write the unit tests

Test as the nearest block of its class does, through its public interface:

- `blocks/<name>/block.test.ts`: the block through the real parser and engine over in-memory services (`blocks/admonition/block.test.ts` for a display block, `blocks/check/block.test.ts` for a task).
- `blocks/<name>/View.test.tsx`: what the view draws from its props (`renderToStaticMarkup`), and in a page from `@runbooks/ui/test-dom` what it does on a click (`blocks/admonition/View.test.tsx`).
- `blocks/<name>/cli.test.ts`, for what only a `runbooks` process shows, such as the arguments a tool gets or the PATH it is found on (`blocks/prerequisites/cli.test.ts`). `baseline/step3Fixtures.test.ts` already runs each fixture through `runbooks test` with a real shell.

No check requires these files. `bun test scripts/author-text/configErrors.test.ts` writes each prop of the block wrong, and expects a message for each. A case that gives none fails it by name: give the prop a check that reports it, or, where every value is right, list the case in `blocks/<name>/configErrors.dropped.txt`, one name a line, sorted, as the test prints it.

The coverage matrix does require each cell of the block's row to be covered:

```bash
bun test --isolate blocks/<name>  # "0 fail" and no "error" line
just gate-coverage                # exit 0: the block's row has no **no**; else it names each `<Tag>, <interaction>`
```

A cell no fixture covers (often Reset, Reload or Trust) takes a test named in `baseline/gate/coverageLedger.ts`: its file, its title as written, and what it `covers`. A cell marked `class` is covered by a toy of its class only. At least one cell beyond a client running it must be the block's own.

## 8. A credential block

Skip this step for any other class.

- Its `provider` is served one of two ways. A plugin from gruntwork-io/runbooks-plugins speaks the credential protocol (`plugin/credential.schema.json`, `plugin/base.schema.json`; the client is `packages/core/src/credential/plugin.ts`): its binary is pinned in `resources/plugins.lock` by `just bump-plugins <version>`, and the block adds `blocks/<name>/fake.ts` and its line in `blocks/fakes.ts`, which a run from source signs in against with `RUNBOOKS_FAKE_CREDENTIALS=1`. An in-process provider adds `blocks/<name>/inProcess.ts` (`InProcessForms` in `packages/core/src/credential/inProcess.ts`) and its line in `blocks/inProcess.ts`.
- A sign-in block reads its text props with `given` or `givenOf` (`blocks/core/given.ts`) and its `detectCredentials` with `detectSources` (`packages/core/src/credential/detectSources.ts`): `blocks/index.test.ts` holds it to both.
- A sign-in that gives one value under several of its `envNames`, such as `AWS_REGION` and `AWS_DEFAULT_REGION`, declares those names as a group in `envGroups`, so that a block that sets one of them sets them all (`blocks/aws-auth/block.ts`).
- What it says of each target level its provider describes, such as an account or a tenant, goes in the request's one record `levels`, an entry a level: its field in the sign-in form, a hint under its list, and whether and for whom it can change (`LevelRequest` in `blocks/core/contract.ts`; `blocks/azure-auth/block.ts` shows it).
- Does the provider use a login already on this computer as the block opens, with nothing to detect? If so, set `alwaysFindsSignIns`, so the trust notice says so.
- The credential blocks stay consistent: AGENTS.md says a change to one is weighed for all of `blocks/aws-auth/`, `blocks/azure-auth/`, `blocks/google-auth/` and `blocks/git-auth/`. A new one is weighed against all of them: its methods, detection sources, pins, outputs and words match theirs unless the PR says why not. They share the auth view (`packages/app-renderer/src/authView.tsx`), the lifecycle (`packages/core/src/credential/lifecycle.ts`) and the engine's state machine for it (`packages/core/src/engine/credentialMachine.ts`).

Check:

```bash
bun test blocks/index.test.ts -t "credential"   # envNames hold no secret; its provider is served
just gate-fakes                                 # the fakes load only behind their guard
just check-plugin-pins                          # a plugin-served block: the pin is the release's
```

## 9. See it in each client

`runbooks test` and `runbooks validate` ran it in step 6. The rest:

```bash
bun test baseline/step3Fixtures.test.ts -t "blocks/<name>/"   # "0 fail": each fixture driven by an agent through runbooks mcp
just build
bunx playwright test --config e2e/playwright.config.ts e2e/step-3-fixtures.spec.ts --grep "blocks/<name>/"
                                                              # one passed test per test case of its fixtures
```

To look at the block, a person runs `just dev blocks/<name>/testdata/<case>`. It runs `electron-vite dev`, which never returns, and opens the app's window in front, so an agent never runs it. An agent checks the window through the e2e specs: `e2e/fixtures.ts` launches the app on a user data folder of its own, with `--use-mock-keychain`, and holds its start with `e2e/start-gate.mjs`, which keeps a window from taking focus.

`e2e/step-3-fixtures.spec.ts` drives in the window, by class, the fixtures of each block that `NOT_DRIVEN` (`baseline/step3.ts`) doesn't name, so a new block's too. If a fixture needs what it can't drive, name the block there, and this spec drives none of its fixtures. Put each of them in one list: `opens` or `openedBy`, for the spec that opens it; or `unopened`, with why none does, which isn't for a fixture with a case that only skips. `unopened` is full, so a fixture put there raises its ceiling in `baseline/gate/coverage.test.ts` in the same change. A test case an agent is refused by design goes in `AGENT_REFUSED` there.

Then write `e2e/<name>.spec.ts` for what only the real window shows beyond the fixture's steps. Read one of your class first: `e2e/admonition.spec.ts` (display), `e2e/inputs.spec.ts` (form), `e2e/git-clone.spec.ts` (task) or `e2e/aws-auth.spec.ts` (credential). The window runs nothing, a form's Submit included, until the runbook is trusted: call `trust(page)` from `e2e/fixtures.ts` first.

```bash
just build && bunx playwright test --config e2e/playwright.config.ts e2e/<name>.spec.ts   # every test passed
```

## 10. Commit

Commit the block. No file outside the folder and the ones steps 4 to 9 name changes with it. `baseline/gate/coverage.test.ts` works out the coverage matrix's totals from the registry and the fixtures, so a new block changes no count in it but the ceiling on `unopened`, for a fixture it puts there, and the toy patches under `baseline/gate/toys/` hold only each toy's own lines of the registry's files, so a new block leaves them as they are. Remake a toy's patch only to change that toy: `just gate-toy-block-put <name>`, then `just gate-toy-block-patch <name>`.

Check:

```bash
bun test --isolate baseline/gate/coverage.test.ts baseline/gate/entryPoints.test.ts baseline/gate/toyBlock.test.ts   # "0 fail"
git status --short                                                                                                    # nothing
```

## 11. The checks before the PR

Run each from the repository's root, on the committed tree. Each must show what its comment says. First `just fmt`, and commit what it changes: `fmt-check`, in `just check`, flags a hand-written `block.ts`, `View.tsx`, test or `runbook_test.yml` that it would rewrite. It leaves the docs pages (`.md` and `.mdx`) as they are.

```bash
just check                        # exit 0: lint, fmt-check, knip and typecheck
bun test --isolate blocks/<name> blocks/index.test.ts blocks/views.test.ts blocks/trustGate.test.ts scripts baseline packages/cli/src e2e/map/features.test.ts
                                  # "0 fail" and no "error" line: every test that loads the whole registry (about 6 minutes)
just gate-coverage                # exit 0; the block's row has no **no**
just gate-toy-block-count         # exit 0
just test-docs                    # spell check "Issues found: 0", the site builds, the link check passes
just build && bunx playwright test --config e2e/playwright.config.ts e2e/<name>.spec.ts e2e/step-3-fixtures.spec.ts
                                  # every test passed
git diff --name-only origin/main...HEAD | grep -vE '^(blocks/<name>/|e2e/<name>\.spec\.ts$|e2e/map/features(\.test)?\.ts$|blocks/(index|views|inProcess|fakes|(oneUserMembers|tokenHosts)\.test)\.ts$|baseline/gate/coverage(Ledger|\.test)\.ts$|baseline/step3\.ts$|docs/|scripts/packages\.ts$|resources/plugins\.lock$|\.github/release-notes/unreleased\.md$)'
                                  # prints nothing: the block changed nothing but its folder, its spec and the files above
```

Under load a test that starts a shell can hit its 30 s limit; run a failing file alone before you call it real.

What the other gates check, so a failure there is read right:

- `just gate-fixtures` (and `just test-runbooks`) runs the baseline's fixtures under `testdata/`, not the block's own. It fails only if the change breaks one of them. It signs in with the real logins on the machine, so it stops outside CI unless `RUNBOOKS_REAL_CREDENTIALS=1` is set; `bun test baseline/step3Fixtures.test.ts` runs each block's fixtures with fake sign-ins.
- `just gate-toy-block` puts the toys in and runs the checks above over them: run it if the change touched `blocks/core/` or the engine.

CI (`.github/workflows/test.yml`) runs all of these, and `just test-unit` runs every unit test.
