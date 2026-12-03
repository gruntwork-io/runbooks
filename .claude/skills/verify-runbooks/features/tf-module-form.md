# Filling a TfModule block's form

A `<TfModule>` block is a form drawn from an OpenTofu module, whose Generate button writes the code that uses the module: `variables.tf` gives each input's name, type, default and validation, and the module's `runbook_block.yml` gives labels, order, option descriptions, lookups that suggest values, and shortcuts. In the demo runbook, the `group` block creates a Google group.

## Sub-features

- A dropdown filled by a lookup: Organization lists the domains from `google.domains`.
- Suggestions as you type: Owners, Members, and Managers suggest people from `google.people`, and take typed addresses too.
- A shortcut: `Add "<your name>" as an owner` adds the signed-in person (`google.me`).
- A suffix: Group email shows `@<domain>` after the field, and the published value includes it.
- Validation: errors show once a field is left, or on Generate; Generate with errors writes nothing, says how many inputs need a fix, and opens Advanced options when one of them is there.
- Generate: lists the files it wrote, and writes them again as the inputs change.
- Advanced options: inputs runbook_block.yml doesn't mark `primary`, folded away.
- A lookup that fails, such as for an account without directory access.

## How to get to it (user POV)

Open the runbook (`runbooks open testdata/feature-demos/tf-module`), trust it, sign in to Google Workspace, and scroll to "Describe the group". The `apply-group` block below it waits for a clone and for Generate.

## Driving it with control-runbooks

1. `$C up testdata/feature-demos/tf-module --real-home`, `$C setup trust`, and sign in at the GoogleAuth block. The lookups below need the sign-in and answer with your own directory: `<domain>` is one of your Workspace domains and `<person>` someone in it.
2. `$C snapshot --within group`. Check: no tabs; Organization, Group email, Name, Description, Owners, Members; Advanced options (3).
3. `$C click button:Generate --within group`. Check: nothing generated; errors under the required fields; a line saying how many inputs need a fix.
4. `$C type <first letters of your domain> --label Organization --within group`, then `$C snapshot --within group`. Check: your domains, the primary one marked.
5. `$C click option:<domain> --within group`. Check: Group email now shows `@<domain>` after it.
6. `$C fill platform --label "Group email" --within group`, `$C fill "Platform team" --label Name --exact --within group`.
7. `$C type <first letters of a name> --label Members --within group`. Check: people suggested with their addresses. `$C click option:"<person>" --within group`. Check: a chip with their address.
8. `$C click button:"as an owner" --within group`. Check: a chip with your own address under Owners.
9. `$C click button:Generate --within group`. Check: the block lists google-groups/platform@<domain>/terragrunt.hcl. With a clone, the files land in it; `apply-group` still needs them pushed (see [terragrunt-apply.md](terragrunt-apply.md)).
10. Failing lookup: signed in as an account without directory access, `$C type bo --label Members --within group`. Check: the error says what's wrong and that a typed value still works; `$C press Enter` adds bo as a chip.

Proof: the published values reach other blocks. Scroll to "Use the values" and run the Command (`$C click button:Run --within show-group`); its output shows the group email, name, and domain you entered.

Automated tests: `web/src/components/mdx/TfModule/__tests__/TfModule.test.tsx` (form, errors, publishing), `src/domain/tf-module/load.test.ts` (runbook_block.yml), `src/domain/lookups/run.test.ts` (lookup answers).

## Gotchas

- Organization's options open only after typing or pressing ArrowDown/Enter in the empty field; focus alone doesn't open them.
- Suggestions are debounced (about 200ms plus the API's answer); use `type`, not `fill`, so they react, and `wait` for the option before clicking it.
- A label like Name also matches "Group name"-style labels; pass `--exact`.
