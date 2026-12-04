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
- **Settings that do nothing.** In an `<Inputs>` or `<Template>` block's `boilerplate.yml`, an `x-schema` on a variable that isn't a `list` or a `map`, or beside a list's `x-options`, and an `x-schema-instance-label` on one that isn't a `map`, were ignored without a word. Each now shows a warning at its line, in the window, `runbooks validate`, `runbooks test` and to an agent over MCP, and the form works as before. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#inputs)
- **MCP tools.** The ten tools keep their names, and take the engine's arguments and give its results. An agent written against them needs changing. [Guide](https://runbooks.gruntwork.io/authoring/migrating/#ai-agents)

## ✨ New Features

### Also new

- Drop a runbook file, or the folder that holds its `runbook.mdx`, onto the window to open it in place of the one on screen. A file that isn't a `.mdx` or `.md` file, or a runbook that doesn't open, leaves the runbook on screen, and a box on the window says why. [Docs](https://runbooks.gruntwork.io/intro/ui_tour/)
- When Runbooks can't save a session, as when the disk is full or another program holds its database, a note above the runbook says so and why, and goes once a save succeeds. An agent sees it as `notSaved` in `get_session`. [Docs](https://runbooks.gruntwork.io/commands/sessions/) (#1813)
- The title bar names a runbook by the `title` in its front matter, when it sets one, with the folder's name and the file's path in the name's tooltip. A `title` that isn't text, such as `title: 2024`, is ignored with a warning. [Docs](https://runbooks.gruntwork.io/authoring/runbook-structure/#front-matter) (#1834)
- The window's title names the runbook between the session and the app, as in `elegant-elephant - Deploy the service - Gruntwork Runbooks`. [Docs](https://runbooks.gruntwork.io/commands/sessions/#session-names) (#1834)
- While a step is left, the title bar's step count, such as "2 of 5 steps done", is a button: each click scrolls to the next step not done, in whichever chapter holds it. [Docs](https://runbooks.gruntwork.io/authoring/blocks/#progress) (#1834)
- The window can't be made narrower than 1024 pixels, where it could be 800, which squeezed the runbook, the title bar and the files panel. (#1834)
- A form's **Submit**, and GitClone's **Clone**, can be clicked while only the form's own fields are empty or invalid: clicking then shows each field's message and how many there are, and a field's message shows once you leave it. Every sign-in block's buttons, a sign-in method's help and **Clone complete** read at 4.5:1 contrast or more in light and dark, and `<AwsAuth>` signs in with the blue button the other sign-in blocks use. [Docs](https://runbooks.gruntwork.io/authoring/blocks/inputs/) (#1834)
