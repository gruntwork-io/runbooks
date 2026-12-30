---
title: Execution security model
description: How Runbooks decides which scripts may run, and how it runs them
---

Runbooks runs the commands and shell scripts in a runbook directly on your computer. This page describes the checks Runbooks applies before and while a script runs.

## Trust

A runbook opens untrusted. Until you click **I trust this runbook** in its trust notice, Runbooks reads the runbook and the files its blocks name, checks their configuration, and does nothing else: no script, no sign-in detection, no clone, no template render, no folder listing, and no form's value passed to an `<Iframe>`'s page. [Trusting a runbook](/authoring/opening-runbooks/#trusting-a-runbook) shows what the notice lists.

- **Trust is for what you were shown.** The engine, not the window, holds it, for a hash of the runbook and every file its blocks name. A click for a hash that is no longer what the runbook holds trusts nothing, and the notice shows what the runbook holds now.
- **Only a person trusts.** An agent connected over [MCP](/commands/mcp/) can't trust a session, and can't open one in watch mode.
- **Runbooks saves it with the session.** Opening the runbook again restores it only for the same hash. After any change to the runbook or its files, you are asked again.
- **You can trust a runbook until it changes.** Unless you check **Trust this runbook until it changes, in all its sessions, new ones too.** beside the button, only this session stays trusted, even after you quit. Check it, and Runbooks keeps the runbook's path with the hash of it and of each file its blocks name, in its sessions database. Each session that opens on that path holding that hash is trusted at once: a new one, a reset one, or one an agent opens. Once anything changed, the notice shows again and names the files that changed, added or removed since, up to 20 of them in a box that scrolls, and counts the rest. Only your click with the box checked keeps it: an agent can't, and neither can the runbook, a reload, or a script's run. Runbooks keeps it for the 100 runbooks you chose last. **Stop Trusting This Runbook**, in the command palette, forgets it and the trust of each of the runbook's saved sessions; the open session stays trusted until it closes.
- **A reload in watch mode keeps it while the session is open,** for the new content. What Runbooks saves stays the hash you trusted, so opening the runbook again later asks again.
- **Reload asks again for a changed runbook.** Chosen from the **Menu**, or with **Cmd+R** or **Ctrl+R**, it reads `runbook.mdx` and every file its blocks name from disk again. If anything changed, the session is untrusted until you trust what it holds now, as when you open a runbook that changed, unless you trusted that content with **Trust this runbook until it changes**. A runbook that didn't change reloads with nothing new, and stays trusted.

## Opening a runbook never runs its code

A `runbook.mdx` file is compiled and rendered inside the Runbooks app, so Runbooks only accepts MDX that is purely declarative. If a runbook contains any of the following, Runbooks shows an error instead of rendering it:

- `import` or `export` statements
- JavaScript expressions, such as `{new Date().toString()}` or `command={buildCommand()}`
- Spread props, such as `<Command {...props} />`
- `<script>` elements, and elements that embed another document: `<iframe>`, `<frame>`, `<frameset>`, `<fencedframe>`, `<portal>`, `<object>`, `<embed>` and `<webview>`
- Elements that make the app load another document: `<meta>` (a refresh navigates the window), `<base>` (it moves where every relative link and image loads from) and `<link>` (it loads a stylesheet or prefetches a page)
- `<style>` elements, because their CSS applies to the whole app window and could hide the trust notice. The `style` prop on an element is still allowed, with limits described [below](#styles-cant-hide-a-block).
- Props that inject raw HTML: `dangerouslySetInnerHTML` and `srcDoc`
- Custom elements (element names with a `-`, such as `<my-widget>`), dotted element names (such as `<Admonition.Title>`) and namespaced element names (such as `<svg:script>`)
- `__proto__` as a prop name or object key
- `javascript:` URLs in any prop, such as `<a href="javascript:...">`, and in markdown links and images, such as `[Next step](javascript:...)`

You can still use `{...}` for literal values: strings, numbers (including a leading `-` or `+`, but none too large to hold, such as `1e999`), booleans, `null`, regex literals, template strings without `${...}` substitutions, and arrays or objects made only of those. For example, `detectCredentials={['env']}` and `detectCredentials={[{ env: { prefix: 'PROD_' } }, 'env']}` are allowed, and so are `{/* comments */}`.

So opening a runbook, from your machine or from a remote URL, runs no code of its own. Once you trust it, the scripts in `<Command>` and `<Check>` blocks run when you click Run or Check, and a `<Finish>` block's final check when you click Finish. A `<Prerequisites>` block runs when you click **Check the tools**: it runs the tools it lists.

## Styles can't hide a block

A runbook's markdown is drawn in a box below the trust notice. Nothing in it paints or takes a click above or below that box, and an element with `position: fixed` stays inside it.

The `style` prop keeps only the properties that change an element's own look inside its own box, such as its color, font, padding, border and size. Margins, positions and every other property are dropped without a warning. [Styles](/authoring/markdown/#styles) lists the properties kept.

An element that holds a block keeps no style and no `title`, so no tooltip shows over the block. A table cell that holds a block keeps no `rowspan`, which would set the block beside the rows after it, and a `<details>` that holds a block opens. A block's text is drawn in the page's own font, size, line height and color whatever wraps it, so nested `<small>` or `<sub>` tags can't shrink it out of sight, a `<pre>` can't keep it from wrapping, and a `<del>` can't strike it through. A link that holds a block isn't drawn as a link, so a click on Run or Approve follows no link. A block written inside an element that shows no content, such as a `<br>` or a `<video>`, is drawn after it. Content pushed past the box's right edge isn't cut off: the window can scroll sideways to it, so a wide table cell or deep nesting can't put a block out of reach. No element is drawn away from its place: a `<sup>` or `<sub>` raises or lowers its text within its line, so headings nested in superscripts can't lift a block above the box or over what comes before it. And each block is drawn above the markdown around it, and cuts off its own markdown at its top and 4 pixels below its bottom, where the next block is drawn over it, so no markdown, inside a block or outside one and however large its text, paints over another block or takes a click meant for it.

## What runs is what you trusted

When a runbook opens, Runbooks reads `runbook.mdx` and every file its blocks name, such as the script a `<Command>`, `<Check>` or `<Finish>` names with `path` and a `<Template>`'s folder, and holds that text. The hash you trust is of that text. A block runs the text Runbooks holds: Runbooks doesn't read a script file again until a reload takes it, as [below](#when-runbooks-reads-files-again).

The other files in the runbook's folder, those no block names, count as part of what you trusted, because a script can read them. Runbooks copies them when the runbook opens or reloads, and at each save of one in watch mode without `--disable-live-file-reload`, for a script's [`$RUNBOOK_SOURCE_FILES`](/authoring/blocks/command/#reading-the-runbooks-files), but they are no part of the hash you trust: **Trust this runbook until it changes** doesn't compare them, and no notice shows when one changes. That includes a change made by an AI agent that can write to the folder: for a runbook an agent runs, leave **Trust this runbook until it changes** unchecked, or keep agent approvals on and look at the folder before you approve. An agent's request to run a script that [waits for your approval](/commands/mcp/#approve-what-an-agent-asks) does go, unapproved, once Runbooks has read a change to them, so **Approve** runs with the files the agent asked against. Trust a runbook only in a folder you would run whole.

Runbooks reads the file once, in its engine. A block in a code block, in inline code or in a `{/* comment */}` is no block, and a runbook that isn't valid MDX, or that contains anything listed in [the section above](#opening-a-runbook-never-runs-its-code), doesn't open.

A form field that [suggests values from a sign-in](/authoring/boilerplate/#x-suggest) reads the sign-in's list only once you trust the runbook and sign in, when you go to the field, and only for you: an agent's request for one is refused. The list holds what the sign-in can see, such as its accounts or regions. The runbook gets the value you pick, not the list.

When you click Run, the window sends the engine the session and the block's ID. It never sends a script, a template value or an environment variable. The engine runs the block only if the session is trusted and the block has nothing left to wait for, and builds the run's environment itself, from what the block names.

A script runs as written: Runbooks doesn't fill in a `{{ }}` in it. A value reaches a script only through the block's [`env`](/authoring/blocks/command/#setting-variables-with-env), as an environment variable, so the shell never runs it as code.

## Electron settings

The renderer runs with `sandbox: true`, `contextIsolation: true` and `nodeIntegration: false`. It has no access to Node.js APIs or the file system and talks to the main process only through the API that the preload script exposes with `contextBridge`. Script execution, file access and the environment of each run are the engine's, in the main process, which is a separate OS process from the renderer.

`webviewTag` is enabled so the [Iframe block](/authoring/blocks/iframe/) can embed pages in `<webview>` guests. Every guest is sandboxed and context-isolated, runs no Node.js, and opens no dialog, window or download. Only a page from the runbook's `assets/` folder gets a preload, which passes messages between the page and its block. A runbook can't write a `<webview>` itself.

The window itself downloads only the files its own page makes, which are the [logs a block downloads](/authoring/blocks/command/#viewing-logs), and Electron asks you where to save each one. The main process cancels any other download the window starts.

## Git commands

Runbooks runs `git` itself to clone repositories and to look at a checkout already on disk: a local checkout, including one a `<GitClone>` block names before you have chosen it, a folder **Use existing** takes, and a checkout **Adopt Checkout** names. A repository's own config can name commands for git to run, and that config arrives with the directory, so:

- Every `git` Runbooks runs has `core.fsmonitor` off, so no command a folder's config names for `git status` and `git ls-files` to run starts, `safe.bareRepository` set to `explicit`, and `protocol.ext.allow` set to `never`, so no `ext::` URL starts a command. A directory that only holds a repository's files (`HEAD`, `objects/`, `refs/`), which a clone can contain as ordinary committed files, is not opened as a repository. A `.git` directory, a linked worktree and a submodule work as usual.
- A `git` that works in no repository runs in an empty folder of Runbooks' own that goes when it ends, not in the folder you started Runbooks in: the one that lists the branches and tags of a remote runbook's repository, and the ones that read a single value of your git config. A checkout there would have its config read, and its credential helper run when the remote asked for a login. git doesn't look above that folder for a repository, so a temporary folder (`TMPDIR`) in a checkout, or a checkout's own folder, brings none of its config in. The `git` that reads your whole config (`git config --list`, to find your `core.sshCommand`, and to read a checkout's config before its commands are turned off) runs in the folder the config is about. It prints the config and runs none of the commands it names, so no folder's config runs there.
- No `git` Runbooks runs takes its repository from the environment Runbooks started in. git sets some of them for a hook, such as `GIT_INDEX_FILE` for a commit hook, `GIT_DIR` for a hook of a linked worktree, of a repository whose git directory is elsewhere, of a bare repository and of a `git` run with `--git-dir`, and `GIT_OBJECT_DIRECTORY` for `pre-receive`, so a `runbooks` that a hook starts has them. A `git` that took them would read that repository's config instead of the folder's, run its credential helper, and stage and commit in it. Runbooks leaves out of the environment of every `git` it starts each variable that `git rev-parse --local-env-vars` lists, such as `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY` and `GIT_ALTERNATE_OBJECT_DIRECTORIES`, and `GIT_NAMESPACE`, `GIT_REFERENCE_BACKEND` and `GIT_QUARANTINE_PATH`, so each works in the folder it runs in. The list holds `GIT_CONFIG_COUNT` too, which Runbooks keeps, as the next bullet says.
- No `git` Runbooks runs takes git settings from the environment Runbooks started in. `git -c` hands its settings to the processes it starts, a hook among them, as `GIT_CONFIG_PARAMETERS`, and git lets that variable win over the settings above, so Runbooks leaves `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG` out of the environment of every `git` it starts, as it does the variables above. The git config a block's variables pass (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`) reaches git, and Runbooks adds its own settings after it.
- No `git` Runbooks runs takes the programs it starts from the environment Runbooks started in. `GIT_EXEC_PATH` names the folder git runs its own programs from, such as `git-remote-https` and `git-upload-pack`, so a value that a hook or another Git sets would run programs that don't match the `git` Runbooks checked. Runbooks leaves it out of the environment of every `git` it starts, so each runs its own.
- In a checkout already on disk, Runbooks first reads the config git finds there, with the files it includes, and its submodules' config, and turns off each command it names for every `git` that runs there: its hooks, both the files in its hooks folder and those the config names (`hook.<name>.command`), a filter's `clean`, `smudge` and `process` (the filter is then required, so git refuses a file that needs it rather than read it without), a signing program, a credential helper, an alias and a program for git-lfs (`lfs.extension.<name>.clean` and `.smudge`, `lfs.customtransfer.<name>.path` and `.args`). A commit starts no maintenance of a repository whose config names a `gc.recentObjectsHook`. A partial clone fetches nothing it lacks from a repository on this computer, as its config could name a command for that, and nothing over SSH where its config names an `uploadpack`, the program the other host would run: the error says how to fetch it all yourself. That holds from the first `git` that looks at the checkout's files. Where Runbooks can't find every such command it runs no `git` in the checkout, and the error says why: its config, or a submodule's, keeps the files elsewhere (`core.worktree`), or holds a name with a carriage return, or names a command under a name that isn't UTF-8 text. Your own global and system config still applies: a relative `core.hooksPath` there names a folder in each repository, so with one set Runbooks runs a cloned repository's own hooks, as your git does.
- A checkout's own config can also choose the server a request reaches, or which servers git trusts, with settings such as `http.proxy`, `remote.<name>.proxy`, `http.sslVerify` and `http.sslCAInfo`, so Runbooks sends no login by them, neither a token nor one your credential helper keeps. It pushes nothing over HTTP from such a checkout, and the error names the settings. A partial clone with one fetches nothing it lacks over HTTP. A setting that is yours belongs in your own git config: `git config --global` sets it for every repository, an `[http "https://git.example.com"]` section there for one host, and an `includeIf` there for one folder. A CI system may write one, such as its server's certificate authority, into the checkout it makes: set it in the job with `git config --global` or `GIT_SSL_CAINFO`, and unset the checkout's. A setting that leads no request elsewhere, such as `http.version`, `http.postBuffer` or the `Authorization` header that `actions/checkout` keeps in `http.<url>.extraHeader`, stops nothing. Runbooks pushes a branch to the branch of the same name, whatever the checkout's `remote.<name>.push` says.
- git gets a token from Runbooks only when the host it is for asks for a login. A host that sends git on to another one doesn't take the token along, and git asks no credential helper of yours there. A host that sends git on to an address of its own, as for a renamed repository, gets the token there too, but not on another port. The token goes in place of a login of yours for the host, in a credential helper, a `.netrc` or an `Authorization` header. Where you have a `.netrc`, git first sends the host an empty login, not the file's; the host may count that as refused. With a token, Runbooks holds an `http.followRedirects=true` it reads in your git config to git's default, `initial`. The host has to take a Basic login and not offer NTLM beside it, as git may pick that. Where your own git config can't be read, git gets no token, and the step says why.
- Adopting a checkout clones it through git's `upload-pack` (`git clone --no-local`), so no file of the checkout's is copied or linked into it. A partial clone is refused before anything is cloned, as a clone of it would fetch what it lacks with the command the checkout's own config names for the fetch, and so is a checkout another user owns, as git refuses it. That is what keeps a checkout made to turn a clone against its user (CVE-2024-32021, CVE-2024-32004) from getting anything from a Git without their fixes, such as Ubuntu 24.04's first 2.43.0.
- A `git` that doesn't end is stopped: one that reads a repository after 60 seconds, and one that stages or commits after 10 minutes. So is one that prints more than Runbooks holds: 65,536 characters or 1,000 lines of an answer, such as a branch name or a URL, and 134,217,728 characters or 1,000,000 lines of a list of the repository's changes. What staging and committing print isn't held, so no amount of it stops them. The error says which git it stopped.

The settings above are passed through the environment, after any git config the block's variables pass, so they win over the folder's config and over those variables.

A path in a variable such as `GIT_SSL_CAINFO` or `GIT_SSH_COMMAND` has to be absolute, since git may run in another folder than the one you started Runbooks in.

This covers the `git` commands Runbooks runs. A script that runs `git` gets your own git configuration, and the settings that `GIT_CONFIG_COUNT` and `GIT_CONFIG_PARAMETERS` pass in the environment Runbooks started in. From that environment it gets none of the other variables that `git rev-parse --local-env-vars` lists, `GIT_DIR`, `GIT_CONFIG` and `GIT_NO_REPLACE_OBJECTS` among them, and none of `GIT_NAMESPACE`, `GIT_REFERENCE_BACKEND` and `GIT_QUARANTINE_PATH`, so a script of a runbook that a hook starts works in the folder it runs in, not in the hook's repository. One that a block's `env`, a block it names in `envFrom` or a test file's `env` sets does reach the script.

### The Git version Runbooks needs

Every `git` Runbooks runs needs Git 2.38 or later: a `<GitClone>`'s clone and its look at a checkout, a `<GitPullRequest>`'s commit and push, the branch and tag list of a remote runbook's repository, and a read of your git config. Git ignores settings it doesn't know without saying so, and 2.38 is the first that honours `safe.bareRepository`, so an older Git would look at a folder with a guard missing and say nothing.

Runbooks runs the first `git` it finds in an entry of the `PATH` that `git` runs with that is a full path, which can differ from Runbooks' own `PATH`, and runs it by that full path: `git.com` or `git.exe` on Windows, in an entry that names a drive or a share. It skips an entry that isn't a full path, such as an empty one, `.` or a relative one, and a `PATH` with no `git` in a full-path entry fails as a missing Git does. The `PATH` that `git` runs with holds only the full-path entries of the one it was given, in their order, so the programs `git` starts, such as `ssh`, are found in those entries too.

Before it starts a `git`, Runbooks runs `git --version` on that one, in the environment that `git` will run with. When the version is older than 2.38, or can't be read, that `git` doesn't run, and what asked for it fails with a message such as "Runbooks needs Git 2.38 or later, and found Git 2.34.1. Update Git and try again." Once a Git has passed, Runbooks doesn't ask about it again until it restarts. After one that fails, a `PATH` with none, or a `git` that passed and then won't start (it was removed, or you can no longer run it), it looks and asks again at the next `git`, so install or update Git and run the block again: Runbooks needs no restart.

Ubuntu 22.04 ships Git 2.34. Install a newer one from the git-core PPA:

```sh
sudo add-apt-repository ppa:git-core/ppa
sudo apt update
sudo apt install git
```

## When Runbooks reads files again

Every script Runbooks runs is text it holds. The ways of opening a runbook differ in when Runbooks reads the files on disk again.

### Opening a runbook

Without `--watch`, Runbooks reads the runbook and its files, and the rest of the runbook's folder, when the runbook opens, and takes them again only when you reload. A change to `runbook.mdx` afterwards doesn't run until you open the runbook again or choose **Reload**, which reads `runbook.mdx`, every file its blocks name and the rest of the runbook's folder again, and asks you to [trust](#trust) the runbook again if `runbook.mdx` or a file its blocks name changed. The window says when `runbook.mdx` was saved after it read it, or [is gone](/commands/watch/#when-the-file-is-gone), and nothing changes until you reload. While a block runs, **Reload** waits until none does, and the window says which blocks it waits for. A change to a file a block names shows on that block, and that block runs it only once you [reload it](#reloading-a-changed-file) from the block, or reload the whole runbook. This is the mode for consumers who want to run exactly what the author wrote.

### Watch mode

With [`--watch`](/commands/watch/), each save of `runbook.mdx` reloads it, and reads every file its blocks name again, and the rest of the runbook's folder. So does its return after it, or a folder above it, was moved away. A save of a file in the folder that no block names reads the folder again for the copy scripts get, and reloads nothing: the session's trust and every block's run stay as they were, and only an agent's request to run a script goes, if the copy changed. The session stays trusted through the reload, so whatever is on disk at that moment runs, and anything that can write to the runbook's files while you work can change what runs. This is the mode for authors editing their own files. An agent can't open a runbook in watch mode. A **Reload** that waits for a running block, found errors or couldn't read the runbook stays in force until a reload applies, or until the runbook and the files its blocks name are again what the session holds. Until then, a save of `runbook.mdx` counts as that **Reload**: the reload asks you to trust the runbook again if it or a file its blocks name changed, unless you trusted that content with **Trust this runbook until it changes**.

### Keeping the files a runbook names

With `--watch --disable-live-file-reload`, each save of `runbook.mdx` still reloads it, so an edited inline `command` runs after the reload. Every file a block names keeps the text Runbooks holds, and so does the rest of the runbook's folder, which a save of a file in it doesn't read again. **Reload** reads them all again, and asks you to trust the runbook again if a file a block names changed. **Reload script** reads that block's files and the whole folder again. A block whose file changed shows a "Script changed" notice, as without `--watch`.

### Reloading a changed file

In every mode, Runbooks watches the files that blocks name. When one changes on disk, nothing about what runs changes. Its block shows a "Script changed" notice with a diff between the text Runbooks holds and the file on disk, and a **Reload script** button.

1. Until you click **Reload script**, the block runs the text Runbooks holds.
2. The click sends the engine the block's ID and the hash of the change you were shown, never a path or a file's content.
3. The engine takes the files only if they still have that hash. If they changed again in between, nothing is taken, and the notice shows the newer diff. If the new file would refuse the runbook, as a `boilerplate.yml` with a field name of more than 100 characters does, nothing is taken either, and the notice says why.
4. Nothing reloads while a block runs. Click again once it has stopped.
5. The block starts over with the new text, and the session stays trusted. Only a person can reload a block's files: an agent can't.
6. The click also reads the whole of the runbook's folder again, for the copy scripts get. So a script that reads another block's file through `$RUNBOOK_SOURCE_FILES` gets that file as it is on disk now, even while its own block still shows "Script changed". A change to a file no block names shows no notice, and reaches a script at a reload like this one, when you choose **Reload** from the **Menu**, or, in watch mode, at the next save that reads the folder.

## How scripts run

1. The window sends the block's ID. The engine checks that the session is trusted and that the block has nothing to wait for.
2. It builds the run's environment from the block's `envFrom` and `env`. See [A run's environment](/security/shell-execution-context/#a-runs-environment).
3. It writes the script, as Runbooks holds it, to a folder of the run's own, with the [logging functions](/authoring/blocks/command/#logging) for a bash or sh script. It also writes a fresh copy of the runbook's folder there, as Runbooks last read it, and a `$RUNBOOK_SOURCE_FILES` that names it. A script file runs from its place in the copy, or, for a [PowerShell](/security/shell-execution-context/#powershell) file that doesn't end in `.ps1`, from a copy beside it that does. The copy leaves out links and large files, and some folders, and a folder over its limits gets none: see [Reading the runbook's files](/authoring/blocks/command/#reading-the-runbooks-files).
4. It reads the shebang line to pick the interpreter, by file name on `PATH`, defaulting to `bash`. See [Interpreter detection](/security/shell-execution-context/#interpreter-detection).
5. It runs the interpreter on the file without a terminal and with empty standard input, in the session's directory, or in the repository the block names.
6. It streams the script's output to the window.
7. When the script ends with exit code 0 or 2, it reads `$RUNBOOK_OUTPUT` and `$RUNBOOK_ENV`, and copies `$GENERATED_FILES` into the generated folder. Whatever the exit code, and when the block's time limit stopped the script, it reads the plans in `$RUNBOOK_PLAN_DIR`, within [limits](/authoring/blocks/command/#showing-a-plan). It reads none from a run you stop. Then it deletes the run's folder.

Scripts run with your user's permissions. Only run runbooks you trust.

A value in `env` reaches the script as data, and the shell never runs it. A program inside the script can still read a value as its own code, such as `awk` or `jq` given the value in their program text. See [Values in the script](/authoring/blocks/command/#values-in-the-script).

For interpreter detection, shell limitations and what a script can pass to later blocks, see [Shell execution context](/security/shell-execution-context/).
