---
title: Overview
---

Blocks are the interactive components of a `runbook.mdx` file. Write them as JSX tags within your markdown.

## Available blocks

These are all the blocks a runbook can use. A component that isn't listed here, such as `<Tabs>`, fails to render.

### Collect input and generate files

- [`<Inputs>`](/authoring/blocks/inputs) renders a form whose values other blocks use in their scripts, templates and props.
- [`<Template>`](/authoring/blocks/template) generates files from a Boilerplate template directory, with a form for the template's variables.
- [`<TemplateInline>`](/authoring/blocks/templateinline) renders a Boilerplate template written in the runbook itself and shows the result inline.
- [`<DirPicker>`](/authoring/blocks/dirpicker) selects a directory path with a cascading set of dropdowns.

### Run scripts

- [`<Command>`](/authoring/blocks/command) runs a shell command or script that changes state, such as a deployment.
- [`<Check>`](/authoring/blocks/check) runs a shell command or script that reports whether the user's system is in the expected state.
- [`<Prerequisites>`](/authoring/blocks/prerequisites) checks that the tools the runbook needs are installed, at the versions it needs, and says how to install the ones that aren't.
- [`<Mise>`](/authoring/blocks/mise) installs the tools that a mise configuration names, and gives them to the blocks that need them.
- [`<Finish>`](/authoring/blocks/finish) marks the end of the runbook. It can run a final check, then shows your next steps.

### Authenticate

- [`<AwsAuth>`](/authoring/blocks/awsauth) signs in to AWS with static credentials, AWS SSO, or a local AWS profile.
- [`<GoogleAuth>`](/authoring/blocks/googleauth) signs in to Google Cloud with a service account key, a Google sign-in, or a gcloud configuration.
- [`<AzureAuth>`](/authoring/blocks/azureauth) signs in to Azure with the Azure CLI, a device code, or a service principal.
- [`<GitAuth>`](/authoring/blocks/gitauth) signs in to GitHub or GitLab, chosen from a dropdown.
- [`<GitHubAuth>`](/authoring/blocks/gitauth/) is `<GitAuth>` locked to GitHub.
- [`<GitLabAuth>`](/authoring/blocks/gitauth/) is `<GitAuth>` locked to GitLab.

### Work with git repositories

- [`<GitClone>`](/authoring/blocks/gitclone) clones a git repository, or uses a checkout the user already has on disk.
- [`<GitPullRequest>`](/authoring/blocks/gitpullrequest) commits the changes in a cloned repository and opens a GitHub pull request or a GitLab merge request.
- [`<GitHubPullRequest>`](/authoring/blocks/gitpullrequest/#githubpullrequest-and-gitlabmergerequest) is `<GitPullRequest>` locked to GitHub.
- [`<GitLabMergeRequest>`](/authoring/blocks/gitpullrequest/#githubpullrequest-and-gitlabmergerequest) is `<GitPullRequest>` locked to GitLab.

### Show content

- [`<Admonition>`](/authoring/blocks/admonition) renders a note, info, warning, or danger callout.
- [`<Chapter>`](/authoring/blocks/chapter) splits a long runbook into chapters, shown one at a time with a table of contents.
- [`<ShowWhen>`](/authoring/blocks/showwhen) shows its content only while another block's output has a given value, such as the GitHub or GitLab steps after a `<GitAuth>`.
- [`<Iframe>`](/authoring/blocks/iframe) embeds a web page: an external site, or an HTML page from the runbook's `assets/` folder.

## Block IDs

Interactive blocks take an `id` prop, a unique identifier for the block. When one block references another, it does so by the other block's ID:

- `inputsId` uses the values collected by an `<Inputs>` or `<Template>` block. See [Wiring blocks with `inputsId`](/authoring/inputs-and-outputs/#wiring-blocks-with-inputsid).
- `awsAuthId`, `azureAuthId`, `googleAuthId` and `gitAuthId` choose which auth block's credentials a block uses.
- `dependsOn` names the `<Command>` or `<Check>` blocks that must succeed before a `<Command>`, `<Check>` or `<Finish>` can run. A `<Check>` that ends with a warning counts too. See [Run order](/authoring/blocks/command/#run-order).
- `showWhenBlock` shows a `<Command>`, `<Check>` or `<Finish>` only while another block's latest run ended a certain way. See [Show a block after another one's result](/authoring/blocks/showwhen/#show-a-block-after-another-ones-result).
- `<ShowWhen output="<block_id>.<OUTPUT_NAME>">` shows its content only while another block's output has a given value. See [`<ShowWhen>`](/authoring/blocks/showwhen/).
- `repository` names the block whose repository a block works in: a `<GitPullRequest>` opens its request from it, a script starts in it, a `<Prerequisites>` check runs in it, a `<Mise>` installs the tools it names, and a `<DirPicker>` lists its folders.
- `{{ .outputs.<block_id>.<output_name> }}` reads the outputs of a block that has already run. In template syntax, write any hyphens in the ID as underscores. See [Block outputs](/authoring/inputs-and-outputs/#block-outputs).

Each ID must be unique within a runbook, and can have at most 100 characters: with a longer one, the runbook doesn't open. IDs that differ only in hyphens versus underscores (such as `create-account` and `create_account`) count as the same ID.

Runbook tests use IDs too: each step in `runbook_test.yml` names the block it runs by its ID. See [Testing](/authoring/testing/#block-ids).

In Runbooks, most blocks show a small **ID** badge in their top-right corner. `<TemplateInline>` doesn't, and neither does an `<Inputs>` block nested inside another block. Hover over the badge (or Tab to it) to see the block's ID, and click it to copy the ID to your clipboard.

## Long text in a block

A block's `description` is inline markdown, as is each text prop that says so in its table, such as an `<Admonition>`'s `title` or a `<Command>`'s `successMessage`. Each text is drawn as markdown up to 1,000 characters. A longer one is drawn as plain text, its markdown marks as you wrote them. The count is of the text as written, so a `{{ .inputs.name }}` counts as its 18 characters, whatever its value is. A form field's `description`, in an `<Inputs>` block's YAML or a template's `boilerplate.yml`, follows the same limit, and so does each step of text in [instruction mode](/intro/instruction-mode/), such as a `<Prerequisites>` block's list of tools: past it, the step shows its markdown as written. The help a sign-in block draws under its sign-in methods follows it too. To say more, split the text over blocks, or write it as markdown in the runbook around them.

## Progress

The title bar shows how far through the runbook the user is: a bar along its bottom edge fills in, and a count beside the runbook's name, such as "2 of 5 steps done", says how many steps are done. The count shows at every width, and a narrower title bar writes it "2/5". While a step is running, the count has a spinner. A `<Template>` or `<TemplateInline>` that writes your change by itself stays done, with no spinner. After a jump, by **Next step**, **Jump to Section or Step…**, a chapter's bar, Contents or links, or a link to a block, a screen reader hears where the user is among the steps, with the step's title, such as "At step 3 of 5: Publish the new key", "Before step 3 of 5" or "After step 5 of 5".

Clicking the count goes to the **Contents** panel, and opens it if it is hidden. **Cmd+B** on macOS, or **Ctrl+B** on Windows and Linux, shows and hides the panel. It lists the runbook's chapters, headings and steps with how each step stands, marks the one **Next step** goes to, and goes to the one picked. A step that waits says why when the pointer is on it, and to a screen reader.

Until every step is done, the title bar has a **Next step** button, also **Cmd+J** on macOS or **Ctrl+J** on Windows and Linux. It goes to the first step, in the runbook's order, that isn't done, isn't waiting for another block and can run, and shows that step's [chapter](/authoring/blocks/chapter) first if it is hidden. A step someone skips on purpose stays the next one, and they go past it with **Contents**. While the runbook asks for trust, the button reads **Go to trust notice** and goes to that notice, and trusts nothing. When no step can be done, it is grey and says so.

After the count the title bar says how many steps failed, such as "1 failed": their last run or sign-in failed. One that someone stopped, or that is running again, hasn't failed. Clicking it goes to the first of them. [Instruction mode](/intro/instruction-mode/#tracking-your-progress) shows no step as failed.

A step with a configuration error, such as a duplicate ID or a script that isn't there, can't run. It still counts as a step, and after the count the title bar says how many there are, such as "4 can't run". Clicking that goes to the first of them. It is never done, with one exception: in [instruction mode](/intro/instruction-mode/#tracking-your-progress), a step whose own form is misconfigured can be marked as done. One with a configuration error of its own can't.

Each block the user acts on is a step. Outside instruction mode, it is done once the block shows it's done, and stops being done if the block goes back:

| Block | Done when |
|-------|-----------|
| `<Command>` | Its last run succeeded. |
| `<Check>` | Its last run succeeded, or ended with a warning, which also lets the blocks that depend on it run. |
| `<Prerequisites>` | Its last check found every required tool. A missing optional tool doesn't matter. |
| `<Mise>` | Its last run installed every tool. |
| `<Finish>` | The runbook is finished. A final check that ends with a warning leaves it unfinished. |
| `<Inputs>` | Its form was submitted, and is green. |
| `<Template>` | Its files were generated. It stays done, and turns yellow, while changes wait or a file is held. |
| `<TemplateInline>` with `generateFile` | **Generate** wrote its file. |
| `<Iframe>` with `outputs` | Its outputs were submitted. |
| `<AwsAuth>`, `<GoogleAuth>`, `<GitAuth>`, `<GitHubAuth>` and `<GitLabAuth>` | It is signed in, and green: credentials that expire within five minutes turn it red. |
| `<AzureAuth>` | It is signed in. |
| `<GitClone>` | It cloned or found its repository, which is still on the session's branch. |
| `<GitPullRequest>`, `<GitHubPullRequest>` and `<GitLabMergeRequest>` | It opened its pull or merge request. |
| `<DirPicker>` | It has a path. |

`<Admonition>`, `<Chapter>` and `<ShowWhen>` aren't steps, and neither is a `<TemplateInline>` without `generateFile` or an `<Iframe>` without `outputs`, as there is nothing in them for the user to do. The blocks inside a `<Chapter>` are steps as they would be anywhere else, and its table of contents counts them per chapter. The blocks inside a `<ShowWhen>` are steps only while its content shows. Neither is an `<Inputs>` nested in a `<Command>` or `<Check>`, which is part of that block.

A [resumed session](/commands/sessions/#resuming-a-session) brings the blocks back as the user left them, so their steps are done as they were. In [instruction mode](/intro/instruction-mode/#tracking-your-progress), a step is done only once the user marks it as done.

## Folding done blocks

A block that the user acts on once and then doesn't need to look at again, such as a `<Command>` that installs tools or a sign-in, can fold out of the way once it's done. Set `autoCollapse` on it:

```mdx
<Command id="install-tools" title="Install the tools" command="brew bundle" autoCollapse />
```

Once the block is done, as in the [Progress](#progress) table, it folds down to its title: its status icon, title and **ID** badge stay where they were, and the rest is hidden. Click **Show**, beside its **ID** badge, to show the block in full, and **Hide** to fold it again. A `<Command>` or `<Check>` without a title shows its command, or its script's path, in place of one.

The block folds each time it becomes done, such as when a run succeeds again, and shows in full whenever it isn't done, such as a sign-in whose credentials are about to expire. A [resumed session](/commands/sessions/#resuming-a-session) brings its done blocks back folded. Folding only hides a block: its logs, outputs and values stay as they were, for the blocks that use them.

`autoCollapse` works on `<Command>`, `<Check>`, `<Prerequisites>`, `<Mise>`, `<AwsAuth>`, `<GoogleAuth>`, `<AzureAuth>`, `<GitAuth>`, `<GitHubAuth>`, `<GitLabAuth>`, `<GitClone>`, `<GitPullRequest>`, `<GitHubPullRequest>` and `<GitLabMergeRequest>`. In [instruction mode](/intro/instruction-mode/#tracking-your-progress), these blocks fold once the user marks them as done.
