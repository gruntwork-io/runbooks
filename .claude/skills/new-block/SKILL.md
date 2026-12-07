---
name: new-block
description: Add a block (a new MDX tag) to Runbooks - settle its contract and class, write its folder (block.ts, view, docs page, fixtures, tests), add its registry lines, and run the checks a new block must pass before its PR. Use when asked to add, create or write a new block.
---

# Adding a block

A block is its folder, `blocks/<name>/`, plus one or two registry lines. The engine, `runbooks test`, `runbooks validate`, `runbooks mcp` and the window loop over the registry, so they take a registered block with no change in `packages/`. AGENTS.md's Blocks section, "Adding a block" with it, holds the rules. This skill orders them into steps, each ending in a check. Read that section before step 1.

Throughout, `<Tag>` is the MDX tag (PascalCase), `<name>` its folder in kebab case (`AwsAuth` is `aws-auth`), and `<case>` a fixture's folder. Work the steps in order: each check must pass before the next step.

## 1. Settle the contract

Write these down before any code. They go in the PR description.

- **What it does**, in one sentence an author would read in the docs.
- **Its props**: each name, type, whether it is required, its default, and a one-sentence description. The descriptions become the docs' props table.
- **What it gives the runbook**: nothing; values a person submits; outputs, files and a pass or fail; or environment under a named scope. That picks the class (below).
- **Its outputs**: each name, and whether it is sensitive.
- **What it names**: each prop that holds another block's id, and the capability (`Capability` in `blocks/core/contract.ts`) that block must provide.
- **How it fails**: a problem in how the runbook is written is a configuration error, reported before anything runs (a prop the schema refuses, `writtenChecks`, a form's `fields` failing with `PropError`s). A failure while it runs is its status, shown in the block (a task's `TaskError`, a credential block's `CredentialFailure`). AGENTS.md's Conventions say which is which.
- **What it may do to the machine**: its `effects` (`MachineEffect`).
- **Anything it shows or asks beyond its class**: one of the five channels AGENTS.md lists (`findings`, `question`, notices, `viewData`, `lookup`). If the block needs a member no channel or existing member carries, stop: that is a contract change to `blocks/core/contract.ts`, its own PR, before the block.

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

Check: the class is one row of the table, and every prop, output, reference and failure has a line in your notes.

## 2. Write `blocks/<name>/block.ts`

Each file a block may have, and the block that shows it best:

| File | Holds | Read |
|---|---|---|
| `block.ts` | The definition: props schema (each prop `.annotate({ description })`), class, `since`, `references`, `effects`, outputs, and the class's functions (a task's `run`, a form's `fields`, a credential block's request). No React, no Node, no `throw`. | your class's model |
| helper modules beside it | Code `block.ts` calls when it is long. There is no separate driver file: the engine drives every block. | `blocks/prerequisites/check.ts` |
| `View.tsx` | What it draws beyond its class's view. A display block always has one. | `blocks/admonition/View.tsx` |
| `fake.ts` | A plugin-served credential block's fake provider (step 8) | `blocks/aws-auth/fake.ts` |
| `inProcess.ts` | An in-process credential provider (step 8) | `blocks/git-auth/inProcess.ts` |
| `docs.mdx` | The docs page, with the props table (step 5) | `blocks/admonition/docs.mdx` |
| `block.test.ts`, `View.test.tsx`, `cli.test.ts` | Its tests (step 7) | `blocks/admonition/`, `blocks/check/` |
| `testdata/<case>/` | Its fixtures, each a `runbook.mdx` and `runbook_test.yml` (step 6) | `blocks/admonition/testdata/` |

`name` is the tag. `since` is the release after the latest one `gh release list --limit 1` prints.

Check:

```bash
bun check                      # the typecheck; `references` left out of a task fails here
bun run lint                   # no-throw-in-blocks, no-node-in-block-ts, no-react-in-block-ts, ...
```

## 3. Add the registry lines

The toy-block gate (`baseline/gate/toyBlock.ts`, `just gate-toy-block-count`) proves a block needs only its folder and at most two lines outside it:

1. `blocks/index.ts`: `export { <camelName> as <Tag> } from "./<name>/block.ts"`, anywhere in the file.
2. With a view, `blocks/views.ts`: `export { <Tag>View as <Tag> } from "./<name>/View.tsx"`. With an in-process provider instead, `blocks/inProcess.ts`.

The lint rule `block-name-outside-its-folder` refuses the tag anywhere else in `packages/`. Outside code, a block also changes:

- `docs/src/content/docs/authoring/blocks.md`: its line in the hand-kept list of blocks, in its group. No check covers it.
- `docs/src/content/docs/commands/watch.mdx`: a row, if it declares `cosmetic` props other than `title` and `description`.
- `docs/cspell.json`: new words its docs page uses.
- For a plugin-served credential block, its line in `blocks/fakes.ts` and its pin in `resources/plugins.lock` (step 8).

Check:

```bash
bun test blocks/index.test.ts -t "the registry"     # registryProblems: the tag is its own, `since` a version
```

## 4. Write the view, if it has one

Type it with `ViewPropsOf` from `@runbooks/blocks-core/registry`. Draw the runbook's own text (a title, a prop) through `markedOneLine` or `markedInvisible` from `@runbooks/core/protocol`, or `scripts/author-text/guard.test.ts` fails it.

Check:

```bash
bun check
bun test --isolate blocks/views.test.ts             # each View.tsx has its line, each display block a view
```

## 5. Write the docs page

`blocks/<name>/docs.mdx`: front matter `title: <Tag>` (in angle brackets), what it does, an example, a section per behaviour an author needs, then `## Props` with the two table markers copied from `blocks/admonition/docs.mdx`. The site's build copies the page to `/authoring/blocks/<tag in lower case>/` (`scripts/docs/site-pages.ts`) and the sidebar lists it by itself: the Blocks group is generated from that folder. Add no screenshot unless the human asks for one.

```bash
just props-tables                 # writes the table from the schema; exits 1 naming a prop with no description
bun test scripts/docs             # the page has the table its schema gives
just test-docs                    # spell check, site build and link check; add new words to docs/cspell.json
```

## 6. Write the fixtures

Each fixture is `blocks/<name>/testdata/<case>/runbook.mdx` with its `runbook_test.yml`. Start the test file from `testdata/sample-runbooks/my-first-runbook/runbook_test.yml`; the format is `docs/src/content/docs/authoring/testing.mdx`.

- One fixture per behaviour an author relies on, each step naming a block by its id and its expected result.
- `testdata/misconfigured/`: one block per configuration error the block gives, each with a step `expect: config_error` and `error_contains` holding the error's words, and one well-formed block that still works (`blocks/admonition/testdata/misconfigured/`).
- A fixture where another block reads it, or it reads another's (`inputsId`, `{{ .outputs.<id>.<output> }}`, a reference): the coverage matrix's Reads cell.

Check:

```bash
bun packages/cli/src/main.ts validate blocks/<name>/testdata/<case>       # no errors for a well-formed fixture
bun packages/cli/src/main.ts validate blocks/<name>/testdata/misconfigured # each error, at its line
bun packages/cli/src/main.ts test blocks/<name>/testdata/...              # every test case passes
bun test blocks/index.test.ts                                             # docs page and fixtures there, each with its test file
```

## 7. Write the unit tests

Test as the nearest block of its class does, through its public interface:

- `blocks/<name>/block.test.ts`: the block through the real parser and engine over in-memory services (`blocks/admonition/block.test.ts` for a display block, `blocks/check/block.test.ts` for a task).
- `blocks/<name>/View.test.tsx`: the view in a page from `@runbooks/ui/test-dom` (`blocks/admonition/View.test.tsx`).
- `blocks/<name>/cli.test.ts`, for a task that runs a process: `runbooks test` on its fixtures with a real shell (`blocks/check/cli.test.ts`).

No check requires these files. The coverage matrix does require that each interaction of its class is covered:

```bash
bun test --isolate blocks/<name>
just gate-coverage                # the block's row: no cell uncovered; exits 1 naming each `<Tag>, <interaction>`
```

A cell no fixture covers takes a fixture, or a test named in `baseline/gate/coverageLedger.ts` (its file, its title, what it `covers`). A cell marked `class` is covered by a toy of its class only. At least one cell beyond a client running it must be the block's own.

## 8. A credential block

Skip this step for any other class.

- Its `provider` is served one of two ways. A plugin from gruntwork-io/runbooks-plugins speaks the credential protocol (`plugin/credential.schema.json`, `plugin/base.schema.json`; the client is `packages/core/src/credential/plugin.ts`): its binary is pinned in `resources/plugins.lock` by `just bump-plugins <version>`, and the block adds `blocks/<name>/fake.ts` and its line in `blocks/fakes.ts`, which a run from source signs in against with `RUNBOOKS_FAKE_CREDENTIALS=1`. An in-process provider adds `blocks/<name>/inProcess.ts` (`InProcessForms` in `packages/core/src/credential/inProcess.ts`) and its line in `blocks/inProcess.ts`.
- The credential blocks stay consistent: AGENTS.md says a change to one is weighed for all of `blocks/aws-auth/`, `blocks/azure-auth/`, `blocks/google-auth/` and `blocks/git-auth/`. A new one is weighed against all of them: its methods, detection sources, pins, outputs and words match theirs unless the PR says why not. They share the auth view (`packages/app-renderer/src/authView.tsx`) and the lifecycle (`packages/core/src/credential/lifecycle.ts`).

Check:

```bash
bun test blocks/index.test.ts -t "credential"   # envNames hold no secret; its provider is served
just gate-fakes                                 # the fakes load only behind their guard
just check-plugin-pins                          # a plugin-served block: the pin is the release's
```

## 9. See it in each client

`runbooks test` ran it in step 6. The rest:

```bash
bun test baseline/step3Fixtures.test.ts -t "<name>"   # each fixture driven by an agent through runbooks mcp
just dev blocks/<name>/testdata/<case>                # look at it in the window
just build
bunx playwright test --config e2e/playwright.config.ts e2e/step-3-fixtures.spec.ts --grep "blocks/<name>/"
```

`e2e/step-3-fixtures.spec.ts` drives every block's fixtures in the window by class. If a fixture needs what it can't drive, name it in `NOT_DRIVEN` (`baseline/step3.ts`) with the spec that opens it. A test case an agent is refused by design goes in `AGENT_REFUSED` there.

Then write `e2e/<name>.spec.ts` for what a person does in the window beyond the fixture's steps: its view, its clicks, instruction mode. Read the spec of your model block (`e2e/admonition.spec.ts`, `e2e/check.spec.ts`, `e2e/aws-auth.spec.ts`).

```bash
just build && bunx playwright test --config e2e/playwright.config.ts e2e/<name>.spec.ts
```

## 10. The checks before the PR

Run each from the repository's root. Each must show what its comment says.

```bash
just check                                          # lint, fmt-check, knip, typecheck: no output from a failure
bun test --isolate blocks/<name> blocks/index.test.ts blocks/views.test.ts scripts baseline/baseline.test.ts baseline/gate/coverage.test.ts
                                                    # "0 fail" and no "error" line
bun test baseline/step3Fixtures.test.ts             # "0 fail": every fixture through runbooks test and runbooks mcp
just gate-coverage                                  # exit 0; the block's row has no uncovered cell
just gate-toy-block-count                           # exit 0
just test-docs                                      # spell check, build and link check pass
just build && bunx playwright test --config e2e/playwright.config.ts e2e/<name>.spec.ts e2e/step-3-fixtures.spec.ts
                                                    # every test passed
git diff --name-only origin/main... | grep -v '^blocks/<name>/'
                                                    # only the registry lines, the docs list, and what steps 3 and 8 name
```

What the other gates check, so a failure there is read right:

- `just gate-e2e-specs` maps each e2e spec of 0.35 and earlier to the specs in `e2e/` that cover it. A new block adds nothing there; it fails only if the change breaks a test it credits.
- `just gate-fixtures` (and `just test-runbooks`) runs the baseline's fixtures under `testdata/`, not the block's own. It fails only if the change breaks one of them.
- `just gate-toy-block` puts the toys in and runs the checks above over them: run it if the change touched `blocks/core/` or the engine.

CI (`.github/workflows/test.yml`) runs all of these.
