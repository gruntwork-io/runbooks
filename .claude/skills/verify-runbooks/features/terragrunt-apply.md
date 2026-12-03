# The TerragruntApply block

A `<TerragruntApply>` block plans and applies one Terragrunt unit in a clone, such as the one a `<TfModule>` block generated: first a preflight (the tools, the push, and the unit's module's checks, run through the auth blocks its `auth` prop lists), then a plan whose resources open to show their properties, then an apply that shows each resource as it's made, and the unit's outputs.

## Sub-features

- What it runs: the unit's path and who it runs as, one line per auth block.
- Preflight: the Preflight step turns done (its hover lists what passed), or what stops the plan (missing tools, unpushed changes, a failed check with its fix link), or a check that couldn't tell, with Plan anyway.
- Plan, with Stop while it runs; a step rail (Init, Plan, Apply, Outputs).
- The plan's resources with their actions; a property filter, Only known, Table or Plan text layouts.
- Apply, with Stop, each resource's progress, and the outputs (links, copy buttons, sensitive values hidden).
- A plan with nothing to change counts as applied.
- Stale: the unit's path changed since the plan or the apply, so it asks to plan again.
- Stopped: a stopped plan says nothing changed; a stopped apply shows what it finished.
- Failed: the error, what the apply did before it, and Plan again.

## How to get to it (user POV)

Sign in to GitHub and clone the repository at the `<GitClone>` block, fill the `<TfModule>` form and press Generate, then open the pull request, so the code is on the remote. The `apply-group` block waits for the clone, then for the code's path, and its preflight stops while the code isn't pushed.

## Driving it with control-runbooks

1. `$C up testdata/feature-demos/tf-module --real-home`, `$C setup trust`. Sign in at the GitHubAuth and GoogleAuth blocks. Point the GitClone block at a disposable repository you can push to, and clone it.
2. Fill the `group` form as [tf-module-form.md](tf-module-form.md) does, then `$C click button:Generate --within group`. Check: the block lists the files it wrote.
3. Open the pull request at the pull request block, so the branch is on the remote. `$C snapshot --within apply-group`. Check: the unit's path, who it runs as, and Plan.
4. `$C click button:Plan --exact --within apply-group`, `$C wait button:Apply --exact --within apply-group`. Check: the Preflight step done, then the plan with the group and the owner's membership.
5. `$C click button:Apply --exact --within apply-group`, `$C wait --text Applied --within apply-group --timeout 120000`. Check: both resources done, outputs with "View the Google Group" and the group email.
6. Stop: `$C click button:Plan --exact --within apply-group --settle 150`, then `$C click button:Stop --within apply-group`. Check: "You stopped the plan. Nothing changed." in warning colors, not as a failure.
7. Existing resources: change the group's name in the form, Generate, push it with the pull request block's Git Push, and plan again. Check: the group's update with its old and new name.

Proof: the outputs reach other blocks (`{{ .outputs.apply_group.runbooks_console_url }}` in the runbook text renders the link), and the block's progress check turns done once it's applied.

Automated tests: `web/src/components/mdx/TerragruntApply/__tests__/` (the block, its preflight, and `runMachine.test.ts` for phases, stale, stopped, no-change plans), `src/domain/terragrunt/run.test.ts` (reading OpenTofu's JSON), `electron/main/ipc/terragrunt-apply.test.ts` (push and fingerprint checks).

## Gotchas

- Terragrunt must be on PATH, the auth blocks must be signed in, and Apply changes real infrastructure: use a test Workspace, and dry-run first.
- The main process applies only the plan it saved, and only while the unit's files are as they were; anything else fails with "Plan again".
