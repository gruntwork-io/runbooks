---
title: Shell execution context
description: What a script runs with, where it starts, and what it can pass to later blocks
---

## Each run starts fresh

Every run of a `<Command>`, `<Check>` or `<Finish>` script is a new process. What a script changes in its own shell ends with it:

| What the script does | What later blocks see |
|----------------------|-----------------------|
| `export AWS_PROFILE=prod` or `unset DEBUG` | Nothing. Write `NAME=value` to `$RUNBOOK_ENV`, and name the block in their `envFrom`. |
| `os.environ["VAR"] = "value"` in Python | Nothing. A script in any language can write to `$RUNBOOK_ENV`. |
| `cd /path/to/project` | Nothing. Each script starts in the [session's directory](/commands/sessions/), or in the repository its block names. |
| Writes `key=value` to `$RUNBOOK_OUTPUT` | An output, once the script exits 0 or 2 |
| Writes `NAME=value` to `$RUNBOOK_ENV` | A variable, in the blocks that name it in `envFrom`, once the script exits 0 or 2 |
| Leaves files in `$GENERATED_FILES` | Files in the generated folder, once the script exits 0 or 2 |
| Writes plans as JSON to `$RUNBOOK_PLAN_DIR` | Nothing. Its own block shows what they will change, once the script exits, whatever its exit code, or its time limit stops it |
| Writes files in `$RUNBOOK_SOURCE_FILES` | Nothing. It is a copy of the runbook's folder, for this run alone, deleted when the run ends. A crash or a kill of Runbooks can leave it in the system's temporary folder |
| Writes files anywhere else, such as in `$REPO_FILES` | The files on disk, whatever its exit code |

Earlier versions of Runbooks kept a Bash script's exports, unsets and `cd` for every later block. See [Migrating](/authoring/migrating/), and [Environment variables](/authoring/inputs-and-outputs/#environment-variables) for `$RUNBOOK_ENV` and `envFrom`.

## A run's environment

Runbooks builds each run's environment when the run starts, from these layers, a later one winning:

1. The environment Runbooks started with, less every variable the runbook's sign-in blocks declare, such as `AWS_ACCESS_KEY_ID` for an `<AwsAuth>` or `GITHUB_TOKEN` for a `<GitHubAuth>`, less the names Runbooks keeps for itself, and less the [git variables Runbooks leaves out](/security/execution-model/#git-commands), such as `GIT_DIR`, which git sets for a hook.
2. The variables of each block the block's `envFrom` names, in order: what a script wrote to `$RUNBOOK_ENV`, or a sign-in block's credentials.
3. The block's [`env`](/authoring/blocks/command/#setting-variables-with-env) prop.
4. The [variables Runbooks sets](#built-in-environment-variables) for the run.

A cloud sign-in gives some values under [several names](/authoring/blocks/command/#setting-variables-with-env), such as `AWS_REGION` and `AWS_DEFAULT_REGION`. What a later layer sets for one of them reaches the others, unless the sign-in left that name out on purpose, such as `ARM_TENANT_ID` after an `az login`.

A script runs with your own environment, less the variables of the sign-in blocks in its runbook. It gets those only from the sign-in block it names in `envFrom`. In a runbook with no sign-in block, it runs with your environment as in your terminal, less the others above. Runbooks removes only the variables above, and no files: a `GH_CONFIG_DIR` the terminal set stays, `gh` still finds its own login, and `aws`, `gcloud` and `az` look for a login in their default places. See [Credentials reach only the blocks that name them](/authoring/migrating/#credentials-reach-only-the-blocks-that-name-them). The first three layers have a size limit: see [Execution context](/authoring/blocks/command/#execution-context).

### Starting environment

The first layer is the environment the Runbooks app was started with. If you start it from a terminal, scripts see that terminal's variables, such as its `PATH`, but for the sign-in blocks' variables above. If you start it from Finder, the Dock or a desktop entry, on macOS or Linux, Runbooks runs your login shell once as it starts and takes its variables, so scripts get the `PATH` and the variables your shell profile sets.

### When PATH is read again

On macOS and Linux, however you started it, Runbooks reads `PATH` again from your login shell:

- each time its window comes to the front;
- before each [Prerequisites](/authoring/blocks/prerequisites/) check, **Check again** too, which waits for the read.

The read starts your login shell with the environment Runbooks was started with, as a restart would, and with the SSH agent it found. How it joins the result into the `PATH` every script starts with depends on how you started Runbooks:

| Started from | `PATH` after a read |
|--------------|---------------------|
| Finder, the Dock or a desktop entry | Your login shell's folders, in its order, then any it lacks that were on the `PATH` scripts got when Runbooks started |
| A terminal, with the `runbooks` command too | The folders already there, in their order, then those your login shell's `PATH` has and they don't |

So a tool you install in a terminal, even into a folder your profile only now puts on `PATH`, is found once you come back to Runbooks. An AWS, Google Cloud or Azure sign-in block finds it too on **Check again**, which opens the block's credential provider again with `PATH` as it is then. A block that is signed in keeps the provider it has. After a start from the desktop, a new version of a tool that your login shell now finds is the one later steps run, even while the old one is still installed. After a start from a terminal, that terminal's folders stay first, so a project's own version still wins. To pick up a changed default version there, quit Runbooks and open it again from a new terminal, unless the version's folder keeps its name.

After a start from the desktop, a script that changes your shell profile, or a tool's default version, changes which tools later steps run, from the next read on, in every open session, and which `git`, `gh` and `glab` Runbooks itself runs.

A read changes only `PATH`. Another variable your version manager sets, such as `JAVA_HOME`, stays as Runbooks started with it. A block whose `env` or `envFrom` sets `PATH` keeps that `PATH`.

One read runs at a time. A read asked for while one runs, by the window or by a check, starts when that one ends, and a check waits for it, so it sees what changed before you clicked. A login shell that doesn't finish within 10 seconds, or that prints more than 1 MiB, is stopped, with what its profile started. A read that is stopped or fails leaves `PATH` as it was. A Prerequisites check that waited for it says so under its block's description and in its log, and looks on the `PATH` from before; the app's log says why too.

The window says so too, in a notice at the top: why the read failed, that scripts keep the `PATH` from before, and what a read needs: `SHELL` names a login shell that is installed, and `$SHELL -ilc env` finishes soon in a terminal and prints your environment, `PATH` among it, without much else. It shows once for each failure, which lasts until a read ends well. While your login shell keeps failing, coming back to Runbooks doesn't bring back a notice you closed, nor does opening another runbook. The notice goes once a read ends well, and the next read that fails shows it again.

On Windows, Runbooks doesn't read `PATH` again: restart it to pick up a changed `PATH`.

### Running scripts at the same time

You can click Run on a block while another block's script is still going, and both keep running. Runbooks holds a block back while it has to wait: it reads the outputs of a block that is running, a block its `dependsOn` or `envFrom` names isn't done, or it would overlap with an `exclusive` block. See [Run order](/authoring/blocks/command/#run-order).

Two scripts running at once share no variables and no directory, only the files on disk. A block that names another in `envFrom` gets what that block's latest run wrote.

## Built-in environment variables

Runbooks sets these for every script, and keeps their names for itself: `env` can't set them, and a script can't write them to `$RUNBOOK_ENV`.

| Variable | Description |
|----------|-------------|
| `RUNBOOK_OUTPUT` | Path to a file where the script writes `key=value` lines, its [block outputs](/authoring/inputs-and-outputs/#producing-outputs). Write `sensitive:key=value` to hide a credential (see [Sensitive outputs](/authoring/inputs-and-outputs/#sensitive-outputs)). |
| `RUNBOOK_ENV` | Path to a file where the script writes `NAME=value` lines, the [variables](/authoring/inputs-and-outputs/#environment-variables) the blocks that name it in `envFrom` get. |
| `GENERATED_FILES` | Path to an empty folder of the run's own. What the script leaves there is copied to the generated folder when it exits 0 or 2. |
| `REPO_FILES` | Path to the repository the block names with `repository`. Unset in a block that names none. |
| `RUNBOOK_SOURCE_FILES` | Path to a copy of the runbook's folder, made for the run, so a script can read the files that ship with the runbook, such as a helper it sources. A script file runs from its place in it. Unset when the folder gets no copy, as it is over a limit or is your home folder (see [Reading the runbook's files](/authoring/blocks/command/#reading-the-runbooks-files)). |
| `RUNBOOK_PLAN_DIR` | Path to an empty folder of the run's own, where the script writes OpenTofu plans as JSON, such as with Terragrunt's `--json-out-dir`. The block shows what they will change (see [Showing a plan](/authoring/blocks/command/#showing-a-plan)). |

Each script also gets log files. The `log_info`, `log_warn`, `log_error` and `log_debug` functions append to `RUNBOOK_LOG`, and each of their lines names its level. `RUNBOOK_INFO_LOG`, `RUNBOOK_WARN_LOG`, `RUNBOOK_ERROR_LOG` and `RUNBOOK_DEBUG_LOG` take lines that don't name a level, which show up at the file's level. The files are deleted when the run ends. See [Log files](/authoring/blocks/command/#log-files).

Every name that starts with `RUNBOOK_` is kept for Runbooks, not only these.

### Capturing output files

Write files to `$GENERATED_FILES` to save them to the generated folder:

```bash
#!/bin/bash
tofu output -json > "$GENERATED_FILES/outputs.json"

mkdir -p "$GENERATED_FILES/config"
echo '{"env": "production"}' > "$GENERATED_FILES/config/settings.json"
```

Files are copied only when the script exits 0 or 2. Symbolic links aren't copied. See [Writing to generated files](/authoring/blocks/command/#writing-to-generated-files).

### Changing a repository's files

A block that names a [`<GitClone>`](/authoring/blocks/gitclone/) block with `repository` starts in that repository, and `$REPO_FILES` holds its path:

```mdx
<Command id="add-setting" repository="clone-repo" path="scripts/add-setting.sh" />
```

```bash
#!/bin/bash
echo "new config" >> "$REPO_FILES/settings.hcl"
```

Writes to `$REPO_FILES` go straight to the checkout on disk, whatever the script's exit code.

## Non-interactive shell

Scripts run in a non-interactive shell, which limits what they can use:

| Feature | Available | Notes |
|---------|-----------|-------|
| Environment variables | Yes | The run's environment, as [built above](#a-runs-environment) |
| Binaries in `$PATH` | Yes | `git`, `aws`, `tofu` and so on |
| Shell aliases | No | `ll`, `la`, custom aliases |
| Shell functions | No | `nvm`, `rvm`, `assume` and so on |
| RC files | No | Scripts do not source `.bashrc` or `.zshrc` |
| A terminal (TTY) | No | Tools may turn off colors and progress bars, and a `sudo` password prompt fails |
| Standard input | No | Input is empty, so `read` and confirmation prompts get no answer. Use non-interactive flags such as `-auto-approve` or `-y` |

### Aliases and binaries

```bash
# Fails: ll is usually a shell alias for "ls -l"
<Check command="ll" ... />

# Works: ls is a binary
<Check command="ls -l" ... />
```

### Tools that are shell functions

Some developer tools are shell functions defined in your rc files (`.bashrc`, `.zshrc`), so they exist only in interactive shells:

- `nvm`, Node Version Manager
- `rvm`, Ruby Version Manager
- `pyenv` shell integration
- `conda activate`
- `assume`, from [Granted](https://docs.commonfate.io/granted/introduction)

They are functions because they change the current shell's environment, such as `$PATH`, which a child process cannot do.

### Workarounds

For a tool that is a shell function, check for its installation:

```bash
#!/bin/bash
# "nvm --version" fails here, so check that nvm is installed
if [ -d "$HOME/.nvm" ] && [ -s "$HOME/.nvm/nvm.sh" ]; then
    echo "nvm is installed"
    exit 0
else
    echo "nvm is not installed"
    exit 1
fi
```

If a script needs the function itself, source the rc file in the script. This ties the script to one shell's configuration.

```bash
#!/bin/bash
source ~/.bashrc 2>/dev/null || source ~/.zshrc 2>/dev/null

nvm --version
```

## Interpreter detection

If a script starts with a shebang such as `#!/bin/bash` or `#!/usr/bin/env python3`, Runbooks runs it with that interpreter. Without a shebang it uses `bash`.

Runbooks finds the interpreter by its file name on `PATH`, not at the path the shebang gives: `#!/bin/bash` runs the first `bash` on `PATH`, which on macOS is not always `/bin/bash`, and `#!/opt/tools/bin/python3` runs the first `python3` on `PATH`. With `env`, Runbooks skips its options, `NAME=value` settings and `-u`, `-C`, `-P`, `-a` and their arguments, and runs the next word, by its file name, as the interpreter, with the words after it as its arguments. `#!/usr/bin/env -S bash -e` runs `bash -e`. The options aren't honored, because Runbooks starts the interpreter itself, with the run's environment: `-i` and `-u NAME` change nothing. A shebang of `#!/usr/bin/env` with no interpreter runs `bash`.

| Shebang | Interpreter |
|---------|-------------|
| `#!/bin/bash` | Bash |
| `#!/bin/sh` | Bash, with its `xpg_echo` option on |
| `#!/bin/zsh` | Zsh |
| `#!/usr/bin/env python3` | Python 3 |
| `#!/usr/bin/env node` | Node.js |
| `#!/usr/bin/env pwsh` | PowerShell |

A script for bash or sh runs under `bash`, which first loads the [logging functions](/authoring/blocks/command/#logging). Bash runs POSIX `sh` scripts as they are. For a `#!/bin/sh` script Runbooks turns on Bash's `xpg_echo` option, so `echo "a\nb"` prints two lines, as `sh` does on macOS, Debian and Ubuntu. A `#!/bin/bash` script keeps Bash's default, where `echo` prints `\n` as written unless you pass `-e`.

Start each script with a shebang so the interpreter does not depend on the default:

```bash
#!/bin/bash
set -e
# Your script here...
```

### PowerShell

A script whose first line names `pwsh` runs on every system as `pwsh -NoProfile -NonInteractive <arguments> -File <path>`, where `<arguments>` are the first line's own. Your profile isn't loaded, and a script that asks a question fails instead of waiting. The script's `exit` code is the step's [exit code](/authoring/blocks/command/#exit-codes).

The file ends in `.ps1`. A `path` file that doesn't runs from a copy beside it that does, such as `setup.ps1` for `setup`, and `$PSCommandPath` has that name. In a folder that gets [no copy](/authoring/blocks/command/#reading-the-runbooks-files), a script runs as `script.ps1` in a temporary folder.

Runbooks refuses these as the runbook opens, in an inline script and in a `path` file:

| First line | Write instead |
|------------|---------------|
| One that names `powershell`, Windows PowerShell 5.1 | `#!/usr/bin/env pwsh` |
| One with `-Command`, `-c`, `-CommandWithArgs`, `-EncodedCommand` or a short form of one | The command in the script's body |

A `-File` in the first line does no harm. Runbooks doesn't pass `-ExecutionPolicy`: add it to the first line if you need it.

The step fails, and says so, when `pwsh` isn't installed. To install PowerShell 7:

- **Windows:** run `winget install --id Microsoft.PowerShell --source winget`, then restart Runbooks, which doesn't read `PATH` again.
- **macOS and Linux:** follow [Microsoft's instructions](https://learn.microsoft.com/powershell/scripting/install/installing-powershell).

## Demo runbooks

The Runbooks repository has runbooks that use these features. The first and the last are also tests of their blocks, so a few of their blocks check what the others did, and their last block fails on purpose.

[Command, end to end](https://github.com/gruntwork-io/runbooks/tree/main/blocks/command/testdata/end-to-end) passes values between blocks:

- `setup` writes a variable to `$RUNBOOK_ENV`, which `consume` reads through `envFrom`
- `setup` writes an output to `$RUNBOOK_OUTPUT`, which `consume` reads through `env`

[`capture-files-from-scripts`](https://github.com/gruntwork-io/runbooks/tree/main/testdata/feature-demos/capture-files-from-scripts) covers using `$GENERATED_FILES` to capture generated files.

[GitClone, end to end](https://github.com/gruntwork-io/runbooks/tree/main/blocks/git-clone/testdata/end-to-end) clones a repository with `<GitClone>`, with no network, and runs commands in the clone with `repository` and `$REPO_FILES`.
