<!--
Entries for the next release's notes, written ahead with the change that
makes them. The release skill (.claude/skills/release/SKILL.md, "Gather the
changes") starts the notes from this file, and the first PR after the
release empties it. The format is the release body's.
-->

## 🛠️ Behavior Changes

This release rebuilds Runbooks. Most runbooks open unchanged, and some need edits. The [migration guide](https://runbooks.gruntwork.io/authoring/migrating/) shows each change with what to write instead, and `runbooks validate` lists the configuration errors and warnings a runbook has.

- **Titles.** The 13 blocks that had a default title, such as `<Finish>` and `<AwsAuth>`, need `title`. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#blocks-that-had-a-default-title-need-one)
- **Declared outputs.** A Command or Check lists the outputs its script writes in `outputs`, and Runbooks keeps only those. Reading one it doesn't declare is a configuration error. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#scripts-declare-their-outputs)
- **Repositories.** No repository is active. A pull request block names the block that clones its repository in `repository`, on any page, and so does a Template or TemplateInline with `target="worktree"`. A Command gets `$REPO_FILES` only when it names a repository. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#a-block-that-works-in-a-repository-names-it)
- **Exporting environment.** An `export` no longer reaches later scripts. A script writes `NAME=value` lines to `$RUNBOOK_ENV`, and a block that names it in `envFrom` gets them. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#variables-pass-through-runbook_env)
- **TemplateInline with `generateFile`.** It writes its file when the user clicks **Generate**, not when the runbook opens or a value changes. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#templateinline-writes-its-file-on-generate)
- **`cd`.** A `cd` lasts only for its script. Every script starts in the session's working folder, or in the repository its block names. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#a-cd-lasts-only-for-its-script)
- **Ambient credentials.** Runbooks removes the variables auth blocks set, such as `AWS_ACCESS_KEY_ID` or `GITHUB_TOKEN`, from the environment it starts scripts with, and a sign-in reaches only the blocks that name its auth block. Other variables and files stay: an `AWS_PROFILE` in the environment still reaches scripts, and `aws`, `gh` and `az` still read their logins from their own files. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#credentials-reach-only-the-blocks-that-name-them)
- **Naming credentials.** `envFrom` names every block a script takes variables from, auth blocks included. `awsAuthId`, `googleAuthId`, `azureAuthId`, `githubAuthId` and `gitAuthId` still work, with a warning that gives the `envFrom` to write. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#envfrom-replaces-the-authid-props)
- **Script templates.** A script runs as written: Runbooks fills in no `{{ }}` in it. Pass values through `env`. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#a-script-runs-as-written)
- **Exit code 2.** A Command that exits 2 ends with a warning: its outputs are kept, and the blocks that name it in `dependsOn` or `envFrom` can run. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#exit-code-2-is-a-warning)
- **`generateFile="false"`.** It writes nothing, where earlier versions wrote the file. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#generatefilefalse-writes-nothing)
- **A mistyped block ID.** A reference to an ID no block has is a configuration error at its line, where the block waited forever. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#a-mistyped-block-id-is-an-error)
- **`<style>`, `<link>`, `<meta>` and `<base>`.** A runbook with one doesn't open. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#style-link-meta-and-base-are-refused)
- **Saved sessions and settings.** Updating is one-way. The theme, custom CA certificate and agent access settings carry over, and sessions an earlier version saved aren't resumed: a runbook opens in a new session. Going back to an earlier version, or running it beside this one, isn't supported. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#saved-sessions-and-settings)
- **Watch mode.** With `--watch --disable-live-file-reload`, a reload runs an edited inline command. Only script files keep their text until reloaded from their block. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#watch-mode)
- **Clone limits.** A `<GitClone>` run stops, and fails, at 10 minutes, and a clone from a Git URL at 2 GiB, 100,000 files and folders, or a path longer than the system opens. An adopted local checkout's clone has only the time limit. A remote runbook's clone stops at all four. Earlier versions set no limit. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#gitclone)
- **A clone into a folder already there.** A `<GitClone>` asks **Delete & Clone**, **Use existing** or **Cancel**, with the folder's path on a line of its own. Only you delete the folder: an AI agent's run asks you in the window, or uses the folder as it is, and a runbook test's step says `answer: delete` or `answer: use`. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#gitclone)
- **Settings that do nothing.** In an `<Inputs>` or `<Template>` block's `boilerplate.yml`, an `x-schema` on a variable that isn't a `list` or a `map`, or beside a list's `x-options`, and an `x-schema-instance-label` on one that isn't a `map`, were ignored without a word. Each now shows a warning at its line, in the window, `runbooks validate`, `runbooks test` and to an agent over MCP, and the form works as before. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#inputs)
- **MCP tools.** The ten tools keep their names, and take the engine's arguments and give its results. An agent written against them needs changing. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#ai-agents)
- **`<DirPicker>` waits for trust.** Its dropdowns list folders once you trust the runbook, and the trust prompt says it may list the folders under its root. Until then, you can type the path. [Docs](https://runbooks.gruntwork.io/authoring/blocks/dirpicker/)

## ✨ New Features

### Also new

- When a `<Prerequisites>` check can't read PATH again from your login shell, a notice under the block's description says it used the PATH from before, from the run's start until the block runs again or is reset. An agent sees it in `get_block`'s `notices`. [Docs](https://runbooks.gruntwork.io/authoring/blocks/prerequisites/)
- An AI agent sees what a block read to show you, such as a `<DirPicker>`'s folders or a `<TemplateInline>`'s rendered file, in `get_block`'s `viewData`. Each block's page gives its shape. [Docs](https://runbooks.gruntwork.io/commands/mcp/)
- An AI agent sees the question a block asks before its run, such as a `<GitClone>`'s about a folder already there, in `get_block`'s `question`, with its choices, and answers it with `run_block`'s `answer`. [Docs](https://runbooks.gruntwork.io/commands/mcp/#a-blocks-question)
- When Runbooks can't save a session, as when the disk is full or another program holds its database, a note above the runbook says so and why, and goes once a save succeeds. An agent sees it as `notSaved` in `get_session`. [Docs](https://runbooks.gruntwork.io/commands/sessions/) (#1813)
