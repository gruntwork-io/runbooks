---
title: Overview
sidebar:
   order: 5
---

Blocks are the interactive components of a `runbook.mdx` file. Write them as JSX tags within your markdown.

## Available blocks

These are all the blocks a runbook can use. A component that isn't listed here, such as `<Tabs>`, fails to render.

### Collect input and generate files

- [`<Inputs>`](/authoring/blocks/inputs) renders a form whose values other blocks use in their scripts, templates and props.
- [`<TfModule>`](/authoring/blocks/tfmodule) renders a form for an OpenTofu module's inputs, built from the module's own `variables.tf`, and generates the code that uses the module. Experimental.
- [`<Template>`](/authoring/blocks/template) generates files from a Boilerplate template directory, with a form for the template's variables.
- [`<TemplateInline>`](/authoring/blocks/templateinline) renders a Boilerplate template written in the runbook itself and shows the result inline.
- [`<DirPicker>`](/authoring/blocks/dirpicker) selects a directory path with a cascading set of dropdowns.

### Run scripts

- [`<Command>`](/authoring/blocks/command) runs a shell command or script that changes state, such as a deployment.
- [`<Check>`](/authoring/blocks/check) runs a shell command or script that reports whether the user's system is in the expected state.
- [`<Prerequisites>`](/authoring/blocks/prerequisites) checks that the tools the runbook needs are installed, at the versions it needs, and says how to install the ones that aren't.
- [`<Finish>`](/authoring/blocks/finish) marks the end of the runbook. It can run a final check, then shows your next steps.

### Authenticate

- [`<AwsAuth>`](/authoring/blocks/awsauth) signs in to AWS with static credentials, AWS SSO, or a local AWS profile.
- [`<GoogleAuth>`](/authoring/blocks/googleauth) signs in to Google Cloud with a service account key, a Google sign-in, or a gcloud configuration.
- [`<AzureAuth>`](/authoring/blocks/azureauth) signs in to Azure with the Azure CLI, a device code, or a service principal.
- [`<GitAuth>`](/authoring/blocks/gitauth) signs in to GitHub or GitLab, chosen from a dropdown.
- [`<GitHubAuth>`](/authoring/blocks/githubauth) is `<GitAuth>` locked to GitHub.
- [`<GitLabAuth>`](/authoring/blocks/gitlabauth) is `<GitAuth>` locked to GitLab.

### Work with git repositories

- [`<GitClone>`](/authoring/blocks/gitclone) clones a git repository, or uses a checkout the user already has on disk.
- [`<GitPullRequest>`](/authoring/blocks/gitpullrequest) commits the changes in a cloned repository and opens a GitHub pull request or a GitLab merge request.
- [`<GitHubPullRequest>`](/authoring/blocks/githubpullrequest) is `<GitPullRequest>` locked to GitHub.
- [`<GitLabMergeRequest>`](/authoring/blocks/gitlabmergerequest) is `<GitPullRequest>` locked to GitLab.
- [`<GitCommitPush>`](/authoring/blocks/gitcommitpush) commits the changed files the user chooses and pushes them, to an open pull request or the branch a clone is on. Experimental.
- [`<TerragruntApply>`](/authoring/blocks/terragruntapply) plans and applies a Terragrunt unit in a cloned repository, after a preflight. Experimental.

### Show content

- [`<Admonition>`](/authoring/blocks/admonition) renders a note, info, warning, or danger callout.
- [`<Chapter>`](/authoring/blocks/chapter) splits a long runbook into chapters, shown one at a time with a table of contents.
- [`<ShowWhen>`](/authoring/blocks/showwhen) shows its content only while another block's output has a given value, such as the GitHub or GitLab steps after a `<GitAuth>`.
- [`<Iframe>`](/authoring/blocks/iframe) embeds a web page: an external site, or an HTML page from the runbook's `assets/` folder.

## Block IDs

Interactive blocks take an `id` prop, a unique identifier for the block. When one block references another, it does so by the other block's ID:

- `inputsId` uses the values collected by an `<Inputs>`, `<Template>` or `<TfModule>` block. See [Wiring blocks with `inputsId`](/authoring/inputs-and-outputs/#wiring-blocks-with-inputsid).
- `awsAuthId`, `azureAuthId`, `googleAuthId`, `gitAuthId` and `githubAuthId` choose which auth block's credentials a block uses.
- `dependsOn` names the `<Command>`, `<Check>`, `<Prerequisites>` or `<GitCommitPush>` blocks that must succeed before a `<Command>`, `<Check>` or `<Finish>` can run. A `<Check>` or `<Prerequisites>` that ends with a warning counts too. See [Run order](/authoring/blocks/command/#run-order).
- `showWhenBlock` shows a `<Command>`, `<Check>` or `<Finish>` only while another block's latest run ended a certain way. See [Showing a block after another one fails](/authoring/blocks/command/#showing-a-block-after-another-one-fails).
- `<ShowWhen output="<block_id>.<OUTPUT_NAME>">` shows its content only while another block's output has a given value. See [`<ShowWhen>`](/authoring/blocks/showwhen/).
- `gitCloneId` roots a `<DirPicker>` in the repository a `<GitClone>` block cloned, and names the clone a `<TerragruntApply>` or pull request block works in when it isn't the nearest one above it.
- `pullRequestId` names the pull request block whose pull request a `<GitCommitPush>` block commits to.
- `auth` lists the auth blocks a `<TerragruntApply>` block runs Terragrunt with, and, as a map, binds each lookup group of a `<TfModule>` block to an auth block.
- `{{ .outputs.<block_id>.<output_name> }}` reads the outputs of a block that has already run. In template syntax, write any hyphens in the ID as underscores. See [Block outputs](/authoring/inputs-and-outputs/#block-outputs).

Each ID must be unique within a runbook. IDs that differ only in hyphens versus underscores (such as `create-account` and `create_account`) count as the same ID.

Runbook tests use IDs too: each step in `runbook_test.yml` names the block it runs by its ID. See [Testing](/authoring/testing/#block-ids).

In Runbooks, most blocks show a small **ID** badge in their top-right corner. `<TemplateInline>` doesn't, and neither does an `<Inputs>` block nested inside another block. Hover over the badge (or Tab to it) to see the block's ID, and click it to copy the ID to your clipboard.

## Progress

The title bar shows how far through the runbook the user is: a bar along its bottom edge fills in, and a count next to the session name, such as "2 of 5 steps done", says how many steps are done. A window narrower than 1024 pixels shows only the bar.

Each block the user acts on is a step. It is done once the block shows it's done, and stops being done if the block goes back:

| Block | Done when |
|-------|-----------|
| `<Command>` | Its last run succeeded. |
| `<Check>` | Its last run succeeded, or ended with a warning, which also lets the blocks that depend on it run. |
| `<Prerequisites>` | Its last check found every required tool. A missing optional tool doesn't matter. |
| `<Finish>` | The runbook is finished. A final check that ends with a warning leaves it unfinished. |
| `<Inputs>` | Its form was submitted, and is green. |
| `<Template>` | Its files were generated, and its form is green. |
| `<TfModule>` | Its code was generated for its inputs as they are now. |
| `<AwsAuth>`, `<GoogleAuth>`, `<GitAuth>`, `<GitHubAuth>` and `<GitLabAuth>` | It is signed in, and green: credentials that expire within five minutes turn it red. |
| `<AzureAuth>` | It is signed in. |
| `<GitClone>` | It cloned or found its repository, which is still on the session's branch. |
| `<GitPullRequest>`, `<GitHubPullRequest>` and `<GitLabMergeRequest>` | It opened its pull or merge request. |
| `<GitCommitPush>` | It pushed at least once, or, with `allowPullRequestMerge`, its pull request is merged. |
| `<TerragruntApply>` | Its unit, or every unit of its stack, is applied or planned with nothing to change, for the code as it is now. |
| `<DirPicker>` | It has a path. |

`<TemplateInline>`, `<Admonition>`, `<Chapter>`, `<ShowWhen>` and `<Iframe>` aren't steps, as there is nothing in them for the user to do. The blocks inside a `<Chapter>` are steps as they would be anywhere else, and its table of contents counts them per chapter. The blocks inside a `<ShowWhen>` are steps only while its content shows. Neither is an `<Inputs>` nested in a `<Command>` or `<Check>`, which is part of that block, nor a block that shows a configuration error, such as a duplicate ID, in its place.

A [resumed session](/commands/sessions/#resuming-a-session) brings the blocks back as the user left them, so their steps are done as they were. In [instruction mode](/intro/instruction-mode/#tracking-your-progress), a step is done once the user marks it as done.

## Folding done blocks

A block that the user acts on once and then doesn't need to look at again, such as a `<Command>` that installs tools or a sign-in, can fold out of the way once it's done. Set `autoCollapse` on it:

```mdx
<Command id="install-tools" title="Install the tools" command="brew bundle" autoCollapse />
```

Once the block is done, as in the [Progress](#progress) table, it folds down to its title: its status icon, title and **ID** badge stay where they were, and the rest is hidden. Click anywhere on it to show the block in full, and the arrow beside its **ID** badge to fold it again. A `<Command>` or `<Check>` without a title shows its command, or its script's path, in place of one.

The block folds each time it becomes done, such as when a run succeeds again, and shows in full whenever it isn't done, such as a sign-in whose credentials are about to expire. A [resumed session](/commands/sessions/#resuming-a-session) brings its done blocks back folded. Folding only hides a block: its logs, outputs and values stay as they were, for the blocks that use them.

`autoCollapse` works on `<Command>`, `<Check>`, `<Prerequisites>`, `<AwsAuth>`, `<GoogleAuth>`, `<AzureAuth>`, `<GitAuth>`, `<GitHubAuth>`, `<GitLabAuth>`, `<GitClone>`, `<GitPullRequest>`, `<GitHubPullRequest>` and `<GitLabMergeRequest>`. In [instruction mode](/intro/instruction-mode/#tracking-your-progress), these blocks fold once the user marks them as done.
