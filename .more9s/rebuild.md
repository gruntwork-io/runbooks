# Runbooks rebuild: stack index

The running index of the rebuild stack. Update it whenever the stack changes.

- Spec: "Runbooks rebuild master plan", https://claude.ai/artifact/8YYhibKcx1Q3HZQGypHNE2 (wins on conflicts),
  and "Runbooks block contract proposal", https://claude.ai/artifact/EEiqpN8kjtoekEV2QX6Qrh (JSON Schema sketch, RFC-188 notes).
- Integration branch: `rebuild/main`, cut from `main` at ac543199 (2026-11-24).
- The bottom open PR targets `rebuild/main`; each later PR targets the branch below it.
- Every PR opens as a draft and goes to runbooks-reviewer once its branch is done and green. It is marked ready for review only after that review passes: a draft has not yet passed agent review (the human, 2026-11-26). Only the human merges.
- On 2026-11-25 the human merged #496 to #560 into `rebuild/main`, one commit per PR. The trunk's tree equals the old stack top's (3cd837b5), so open PRs rebase onto it with `git rebase --onto origin/rebuild/main <old base tip>`.
- Later on 2026-11-25 the human merged #565 to #581 the same way: `rebuild/main` 17064004, whose tree equals #581's head (70ff25fe) outside this file. GitHub rebased #582 onto it (7896e7ba). An index commit on `rebuild/main` leaves #582 one commit behind; its diff is unaffected, and its branch was last pushed by GitHub, so it is not force-pushed from here.
- On 2026-11-26 (UTC) the human merged #582 and #585 to #594 the same way: `rebuild/main` d845152e. GitHub rebased #595 onto it (f8229880), so it is not force-pushed from here; this index commit leaves it one commit behind. A rework of a merged PR comes as a new PR on top of the stack (#596 for #594, #597 for #589), never as a push to the merged branch.
- On 2026-11-26 no PR was merged. #598 to #607 went on top of #597, and runbooks-reviewer's finding 6 (test CLI false greens) closed with #601 to #604. #598 is held for decision 9 (Waiting on the human), and #599 and up are stacked on it: if decision 9 goes another way, they rebase onto #597 with `git rebase --onto`.
- Later on 2026-11-26 the human merged #595 to #597 (`rebuild/main` e3e6b8b0), ruled decision 9 (env only) and had #598 closed. Stack #519 had reached GitHub's cap of 100 PRs, merged ones included, so it was unstacked, and #599 to #612 were rebased off #598 onto e3e6b8b0 and linked as stack #614. The human then merged #599 to #611 the same way: `rebuild/main` 242b4e8c. GitHub rebased #612 onto it (50c89a80), so it is not force-pushed from here; this index commit leaves it one commit behind.
- Later on 2026-11-26 the human merged #612 and #615 to #625 the same way (`rebuild/main` c0df6d11). #626's base, #625, was merged while #626 sat in stack #614, and GitHub refuses a base change inside a stack, so #614 was unstacked, #626 rebased onto `rebuild/main`, and #626 and #627 linked as stack **#628**. #629 to #634 followed on top. This index commit leaves #626 one commit behind; its diff is unaffected, and it is not restacked, so the reviewed heads stay as reviewed.
- Later on 2026-11-26 (14:51 UTC) the human merged #626 to #639 the same way (`rebuild/main` d2c172ed), and ruled #640's `<style>`: refuse it. GitHub rebased #640 to #648 onto `rebuild/main`, patch for patch (`git patch-id --stable` before and after). #640 then gained its behaviour-changes row (fca0c8e9), and #641 to #648 were restacked onto it with leases pinned to GitHub's heads. This index commit leaves #640 one commit behind; it is not restacked.
- Later on 2026-11-26 the human merged #640 to #648 the same way (`rebuild/main` f748174a). GitHub rebased #649 onto it (89592206), patch for patch, so it is not force-pushed from here; this index commit leaves it one commit behind.
- Later on 2026-11-26 #649 and #650 passed runbooks-reviewer and were marked ready. #650's review found that nothing bounds how deep a runbook nests (Electron main ran out of stack on 500 nested quotes), so rows 3g2a (#652, the `tooDeep` code) and 3g2b (#653, the parser's limit) went in above 3g2, and 3g3 is based on 3g2b.
- At 19:17 UTC on 2026-11-26 the human merged #649 to #651 the same way (`rebuild/main` 83c6d949). GitHub rebased #652 onto `rebuild/main` (653e23b0) and #653 onto it (bea07178), patch for patch, so they are not force-pushed from here. Row 3g3 lost watch mode to a row of its own after 3j: its spec runs Command blocks in the window, and a reload has to meet the trust prompt.
- At 19:35 UTC the human merged #652 and #653 (`rebuild/main` bec13f26), and GitHub rebased #655 onto `rebuild/main` (5def7eec), patch for patch. Track A's lock PRs (#656 to #658) went on #655 once plugins v0.2.1 was released, and phase 3 continues above them: #659 (a contract change the window needs) and #660 (3g3).
- At 20:10 UTC the human merged #655 (`rebuild/main` 4b613f21), and GitHub rebased #656 to #660 onto `rebuild/main`, patch for patch. #656 to #659 passed runbooks-reviewer and are ready. #660's review found that a ref lookup or clone whose server never answers hung forever; d0b32d65 bounds every git's wait in `gitSpawnEnv`. The reviewer's notes on #656 and #657 (no check that a pin is the release's, on platforms CI doesn't fetch) became #662, on top. At 21:02 UTC the human merged #656 to #659 (`rebuild/main` 8d560225); GitHub rebased #660 and #662 patch for patch, and the reviewer confirmed both passes for the new heads, so both are ready. Row 3h is three PRs above #662: #663 (contract), #664 (`BlockFrame`), #665 (instruction mode).
- On 2026-11-27 the index's own commits had left #660 behind `rebuild/main`, so #660 and #662 to #665 were restacked, patch for patch, and runbooks-reviewer passed their new heads. Row 3i landed as #670 (contract: `DocumentBlock.Configured.effects`) and #671 (the trust prompt); #671 failed review once (a credential block waiting for trust was untested, 425ca0e7). Row 3j's first part is #672 to #676; its other two parts are rows 3je and 3jf. The follow-up "a run gets the hashed script texts" is closed: #587 gave a task its files through `TaskReads`, which instruction mode builds with no I/O.
- At 06:17 UTC on 2026-11-27 the human merged #660, #662 to #665 and #670 to #676 the same way (`rebuild/main` e232dcf9, whose tree equals #676's head), and GitHub rebased #677 to #679 onto it, patch for patch. Row 3je landed as #677 to #679. #678's review found that a form whose title read its own optional field couldn't be submitted with it empty, so a title or a description now holds nothing (d873a09d), and the block's own form got its test (406dc08d); #679 then took a `Quiet` task for its no-commands cases. Row 3jf landed as #680.
- Later on 2026-11-27 the human merged #677 to #682 the same way (`rebuild/main` 12f13baa, whose tree equals #682's head 610466c8), ruled three watch-mode questions (Other rulings, below) and ruled work product 0.13 done. GitHub rebased #684 and #685 onto it. Row 3j2's engine work landed as #684 (the reload) and #685 (files on disk, `ReloadFiles`). #685 passed runbooks-reviewer and was marked ready; #684's review found that a watcher reload saved trust for the new hash, which the human then ruled out. Both are reworked, #685 goes back to draft, and both return to runbooks-reviewer with row 3j2e (the watcher). All 85 choices of my own built so far are on one page for the human, each with a suggestion (Choices of my own, below).
- Later on 2026-11-27 row 3j2 went on: #684 to #692 passed runbooks-reviewer and are ready. #684 and #685 were reworked for the saved-trust ruling, and #685 gained a `chosen` flag: trust is saved only over a document a person trusted or chose. #686 is the watcher. Its review asked for a test that runbook saves don't delay a notice in `notice` mode (#687), and for a failed watch to reach the window: #688 is the `Unwatched` contract, and #689 is the engine, where the Node layer fails a watch past Linux's limit with `FileWatchLimitError`, by its code. #690 is the window (3j2f); its review made a changed runbook's trust prompt take its hash and blocks from one read. #691 moves `BlockLink` into its own module, and #692 is the frame's "Script changed" notice (3j2g). The e2e port is no longer a row of its own: 3j2h ports `watch-mode.spec.ts` tests 1, 3 and 4 with the flags, and new rows 3j2i to 3j2k build Command's source view (`GetScriptFiles`), which test 2 needs, and port test 2.
- At 05:35 UTC on 2026-11-28 the human merged #684 to #695 the same way (`rebuild/main` 9929f761), and GitHub rebased #696 onto it (72f67686, the tree of the 00258e1e that passed review). At 05:46 UTC the human merged #696 (`rebuild/main` 241285cf), which completes row 3j2 and work product 3.1. Row 3k (Inputs end to end) opened as #698 to #700 (3k1a, 3k1b, 3k2), which GitHub rebased onto `rebuild/main` in turn; this index commit leaves them one commit behind. The human ruled three Inputs questions (H1 to H3) and choices-page entry 11, the `[account]` contract cases (Other rulings, below).
- At 06:10 UTC on 2026-11-28 the human merged #698 to #700 the same way (`rebuild/main` e0043563). The supervised `[account]` run (choices page 11) went against the v0.2.1 binaries: AWS passed 4 of 6, and its expired case waits for the session credentials to lapse; `requirementNotMet` cannot be met by AWS or a Google service account, so #701 makes that scenario optional. Google's run found that no sign-in can succeed against real Google (tokeninfo is POSTed with no body and Google answers 411), which runbooks-plugins is fixing. The human then ruled the whole choices page: every entry as suggested, #11 and #34 as ruled before (Other rulings).
- Later on 2026-11-28 the stack grew to #709. Row 3k3 was 2,400 lines of four kinds (a fix, a parser change, the reader, the block), so it was split into #703 to #706, one kind each (one-kind-per-pr). Review found a fifth place that took the last block of a duplicate id (the test CLI's `targetsOf`, fixed in #703) and three reader settings that did nothing, silently (fixed in #705). Row 3k4 went the same way, as #707 to #709; #709 adds new CLI surface (`--fuzz-seed`). #701 to #709 passed runbooks-reviewer and are ready. Row 3k5 is #710, ready: review found its events queue unbounded, which took away the IPC's ack bound (ipcServer.ts:18-25), so it is now bounded and tested at what main sees. Row 3k6, the form view, is #711 to #714, ready, one kind each. Review found a draft that could hide an agent's value (no read order in the protocol: #715 and #716, ready, add one), an options list that hid a chosen value it doesn't list, and a form's reset labelled Reset though it keeps the values (now Undo Submit). Row 3k7 is #717 (the Inputs e2e), ready. Row 3l, Admonition, is #718 to #724, ready, one kind each, rebuilt from a subagent's six commits: its e2e commit held a view fix and the testdata ids, and its hide commit held the protocol addition. Review found that a `{{ .outputs }}` in a display block's text had the same gap as `inputsId` (#718 now warns of both, `unfilledReference`), and two untested claims (an alias's view, one hide at a time), now tested.
- Later on 2026-11-28 row 3m, AwsAuth and the common auth view, landed as #725 to #739, ready. Building and review found four defects:
  - a `{{ }}` in a credential block's props made it wait for blocks whose values it then never used: it signed in with the text as written (#725);
  - a failed sign-in lost the person's tab and text (#732);
  - the secret check ran only the success path (#736);
  - the parser never saw a `{ block }` detection source, so a misspelled id was silent (#730).

  The last needed a contract addition (#737), and an engine change (#738): detection walks its sources in order, as today's demo documents (`feature-demos/aws-auth/runbook.mdx:377-380`), because an edge that gated the lifecycle broke both orders. AwsAuth then uses them (#739). runbooks-plugins found that the Google plugin stops at `requirementNotMet`, so the walk does too. Stack #628 reached GitHub's 34-entry limit at #734, so #735 to #739 chained by base, unlinked, until #734 merged. CI's unit job runs `scripts/` (a knip-entry check), so a local run includes it.
- At 17:19 UTC on 2026-11-28 the human merged #701 to #734 the same way (`rebuild/main` 568b6266, whose tree equals #734's head 6bd35315 outside this file). #735 to #739 were rebased onto it, patch for patch (heads 806679aa, 98f7605c, 0fb8bb9b, 81e99ee7, ee2eda24), and linked as GitHub stack #740.
- At 17:31 UTC on 2026-11-28 the human merged #735 to #739 (`rebuild/main` 1a0c2b9c, whose tree equals #739's head ee2eda24 outside this folder), which closed stack #740. #735's rebased head 806679aa had no CI run of its own: GitHub ran none after the push to a bottom PR whose base was then changed. Its patch was in #736's green head. Row 3n landed as #741 and #742, and the human's ruling on row 15 of Waiting on the human as #744 (row 3r), all three ready, in GitHub stack #743. The human ruled 14 of the 15 rows waiting on them (Other rulings, 2026-11-28); the form's ten differences wait on a ruling item by item. Rulings 6 to 9 and 14 add rows 3s to 3v.
- At 18:51 UTC on 2026-11-28 the human merged #741 and #742 (`rebuild/main` 5477d3b6). GitHub rebased #744 onto it (5552537a, the same patch-id as the f5292eda reviewed). Row 3o followed as #746 to #749 on #744.
- At 20:49 UTC on 2026-11-28 the human merged #744 and #746 to #749 (`rebuild/main` 340c076d), which closed stack #743. Rows 3s, 3x and 3v, 3w and 3p were built in parallel worktrees off it (the human asked for phase 3's remaining rows in parallel) and linked as stack #756, on #751. #753's review found that a fill, a run's values and an approval's forms took a block's forms in different orders; #754's, that a credential block whose props stop filling was untested. Both were fixed in their PRs, and everything above was restacked, patch for patch.
- At 23:55 UTC on 2026-11-28 the human merged #751 and #752 (`rebuild/main` 7c02f101). GitHub rebased #753 to #775 onto it, tree for tree; #776 to #781 were rebased here. Row 3q, phase 3's Done when, went on top as #783 to #787. #771 (to `main`: the session-name field keeps focus after a refused rename, the flake from row 3n) passed review and is ready. Phase 4 began with Chapter, DirPicker and Check, one agent each, in parallel; a block's agent may not edit `blocks/core`, the engine or another block, and writes what it needs there as a request.
- On 2026-11-29 the human merged #751 to #814 (`rebuild/main` 4612a2d9), then #788 (2ab7f251, once the lead resolved its conflict in `main.ts`) and #789 (`rebuild/main` ea085423), which closed stack #756. Phase 4 goes on as GitHub stack #826 on `rebuild/main`: rows 4e (#815 to #825), 4r (#827 to #829), 4i (#830 to #833), 4k (#835 to #840), 4d (#841 to #853) and 4f (#854 to #858). A native stack takes new PRs only on its top, and GitHub refuses a stacked PR's base change (HTTP 422), so a fix a lower row needs goes into the PR it fixes, as a commit of its own: core's `gitFolderPart` in #831 (#834, opened below it, was closed) and the shared `inlineCode` in #836. The human ruled four things that day (Other rulings): every listed behaviour change stays; the 12 blocks with a default title today require one; a sixth agent fixes runbooks-14's whole-branch review of `rebuild/main` (row 4t); and today's look is ported now (row 4s).
- Later on 2026-11-29 phase 4 went on in GitHub stack #826 to its limit of 94 PRs, at #910: rows 4t (#859 to #871, runbooks-14's Tier 1 fixes), 4s (#872 to #892, the look), 4g (#893 to #903, Template) and lead fixes (L904 to L910). Stack #919 took #911 to #1008 on its top: lead fixes (L911 to L935), 4u (#931), 4l (#937 to #945, AzureAuth), 4q (#946 to #955, ShowWhen), lead fixes (L956 to L963), 4j (#964 to #978, GitPullRequest), 4m (#979 to #993, GitAuth), 4x (#997 to #999, #1007, #1008, lead fixes) and 4j2 (#1000 to #1006, GitPullRequest's review fixes); #994 to #996 were side PRs on #930. Once #919 was full, stack #1025 took rows 4h (#1009 to #1024, TemplateInline) and 4z (#1026 to #1035, GitAuth's review fixes). The human asked for the remaining blocks, one agent each, and then for the fixes #860 waited on first (Other rulings).
- On 2026-11-29 the human merged, one commit per PR: #815 to #859 (`rebuild/main` d03e648f); #860 to #910 (e1704240), which closed stack #826; #911 to #930 (bd0e4e5e); #994 to #996 and #931 to #971 as stack #1037 (5a784998); and #936, CI's concurrency (`rebuild/main` 9d261626, its head at this index commit). #919 and #1025 were unstacked. #972 to #1035 were restacked onto 9d261626, patch for patch, as stack #1038, with their fixes #1039 to #1060 (rows 4z2, 4h2, 4h3) on top, then reordered for the human's priority on the #972 and #988 fixes into stack #1061: #972 to #1008, #1026 to #1035, #1039 to #1049, #1059, #1009 to #1024, #1050 to #1058, #1060, then #1063 and #1064 (row 4h4), 84 PRs, all ready. Row T1 (#1065 to #1108, runbooks-14's Tier 2) and its fixes T1f (#1110, #1111, #1117 to #1122) and the lead's batch of review nits after it, T1n (#1123 to #1131), are stack #1109, on #1064, as #1061 is full. #1071, #1081, #1089, #1091 and #1097 wait on their fixes, #1118 to #1122. #1062 (CI tests only a stack's tip) and its review fixes (#1112 to #1114, #1116, row CI2) are stack #1115 on `rebuild/main`.
- The human's rules of 2026-11-29 (Other rulings): Vercel's red holds no rebuild PR until the cutover; no fixes to `main` or the old app, which the rebuild replaces; only a stack's tip runs CI, and its green covers the PRs below; AzureAuth requires a title. A PR whose fix came as a later PR says "Do not merge without #N" in its body, and is marked ready only once #N passes too.
- On 2026-11-30 (UTC) stack #1109 took #1132 to #1161 on its top and was full at 91 entries: the index's own PRs, #1132 (b6c38a77) and its review #1133 (dc57ab9b); row T1f's parts 9 to 14 (#1134 and #1135: the no-I/O lint and the invisible-character scan; #1140, #1141, #1154 and #1161: four rounds on the markup around a block, each a review of the one before); row 4o (#1136 to #1139, with its review fixes #1147 and #1148: work product 4.4); row 4v (#1142 to #1146, fixes #1156 to #1160: a task's view gets what its run found, Prerequisites' marks, a run label such as Check again); and row 4w (#1149 to #1153, fix #1155: a reload keeps a block whose cosmetic props alone changed). Row 4p (#1162 to #1173, the API audit's B6 and B7: work product 4.6) went in the new GitHub stack #1174, its bottom on #1161's branch, `rebuild/t1f-frame-clips-own-markdown`, with review fixes #1175 (of #1155), #1176 (of #1168) and #1177 (of #1162 and #1169). #1071, #1118, #1140, #1154 and #1161 were marked ready on the tip's green run 46346888164 (#1173 at bff3b2b0), so #1109 holds no draft. Row 4p passed runbooks-reviewer on the same run and was marked ready, but #1168, which waits for #1176. Nothing had merged then.
- From 04:10 to 18:30 UTC on 2026-11-30 the human merged every PR from #972 to #1449 but #1236 (closed) and #1409 to #1412 (open: the gate, stack #1413), one commit per PR: `rebuild/main` c89985616, its head at this index commit. #1162 to #1178 landed as #1180, and the numbers in that range with no PR are GitHub stack ids. That closed stacks #1061, #1109, #1115, #1174, #1183, #1189 (find in page), #1195 (agent access), #1210, #1213, #1223, #1241, #1267, #1270, #1271, #1281 (system), #1291 (sessions), #1342, #1380, #1407, #1442 (6.1 and 6.3, the props tables and the migration guide) and #1443 (6.2, the authoring docs). The merged PRs no other line cites: #1211 (the sign-in blocks run plugins 0.3.0's federated sign-in) with its docs #1212 and #1224; #1214 to #1222 (a field's default linked to other values, and options from an output); #1237 to #1240 (a task names its messages, and Command, Check and Finish say them); #1268 and #1269 (a forge list's one reader, and its 2-minute limit); #1405, #1406 and #1408 (CI's e2e launches and its X server check).
- **Keep it stacked.** The open PRs are GitHub stacks #1061 (on `rebuild/main`), #1109 (on #1064, #1061's top), #1174 (on #1161, #1109's top) and #1115 (on `rebuild/main`) (`gh api repos/gruntwork-io/runbooks/stacks/<n>`); #519 holds #496 to #598, #614 holds #599 to #625, #628 holds #626 to #734, #740 holds #735 to #739, #743 holds #741 to #749, #756 holds #751 to #814, #826 holds #815 to #910, and #1037 holds #994 to #996 and #931 to #971. New PRs go only on the top: `gh stack link` refuses an insert below it ("new PRs must be added to the top of the existing stack"). A stack closes once its PRs merge: the next PR opens on `rebuild/main` and links into a new one. A stack's size is capped: `gh stack link` refused ("exceeds maximum stack size") at 94 entries (#826), 93 (#919) and 84 (#1061), and can reset a PR's base; #1109 was full at 91. `.more9s/stack.sh` keeps it that way:
  - `add <branch> <title> <body-file>` opens each new PR as a draft on the top of the stack, links it into the stack the script's `STACK` names (still #756: set it first), and waits until GitHub lists it on top (two adds in a row once based the second on the PR below the first). Once it is green, send it to runbooks-reviewer, and mark it ready with `gh pr ready` only when the review passes. Don't open a rebuild PR with `gh pr create` alone.
  - `restack` (`--dry-run` first, in a linked worktree) is needed after any commit to `rebuild/main`, such as an index update, or to a lower branch. It rebases each branch onto the one below and force-pushes it with a lease. CI then reruns on every PR above the change, so batch index updates.
  - `check` exits 1 if a PR's base is not the head below it, or if a head lacks commits its base has.

## Finish line

The top of the stack passes, in CI:

- all 39 runbook fixtures, with `baseline/behaviour-changes/*.patch` applied, through the new `runbooks test`;
- all 25 e2e specs, plus the phase 0 files-panel and system specs, against the new app;
- the app's CSP has no `'unsafe-eval'`;
- no block runs against the fake credential provider;
- a toy block added in one folder and two registry lines passes in the app, the CLI and MCP.

## New tree layout

| Path | Package | May import |
|---|---|---|
| `blocks/core/` | block contract | `effect` |
| `packages/core/` | document, parser, engine, protocol, service interfaces, domain | `blocks/core`, `effect` |
| `blocks/<name>/` | one block each | `blocks/core`, `packages/core` |
| `blocks/index.ts`, `blocks/views.ts` | registry, view map | block folders |
| `packages/platform-node/` | layers: the only Node I/O and SDK imports; the MCP server and its app listener (`src/mcp`) | `packages/core` |
| `packages/app-main/` | Electron main: IPC transport | core, platform-node, `blocks/index.ts` |
| `packages/app-renderer/` | React: walks the document | core (protocol only), `blocks/views.ts` |
| `packages/cli/` | `runbooks` CLI: open, test, validate, mcp | core, platform-node, `blocks/index.ts` |
| `plugin/` | `base.schema.json`, `credential.schema.json` | none |
| `gruntwork-io/runbooks-plugins` | track A Rust sign-in binaries: their own repo, made by the human on 2026-11-24 (empty, public, `main`) | none |
| `baseline/` | frozen baseline list, props, security test names, behaviour-change patches | none |

## Stack

Status: planned, open, green (CI passed on the head), red, merged.
"Green" excludes `Pull Request has non-contributor approval`, which fails on every PR until a human who has not pushed to it approves.
L<number> names a PR of lead fixes whose body gives a row name this index uses for other work (4n, 4o, 4p, 4q, 4r) or names no row; the index's own PRs are L1132 and L1133. Row T1's parts are T1-1 to T1-44.

Phase 0 was reordered on 2026-11-24 so dependencies point down the stack: the auth contract owns the credential lifecycle, and the engine protocol carries it.

| # | PR | Phase | Branch | Base | Status | Work products |
|---|---|---|---|---|---|---|
| 1 | #496 | 0 | `rebuild/p0-block-contract` | `rebuild/main` | merged | 0.2 |
| 2 | #497 | 0 | `rebuild/p0-document` | p0-block-contract | merged | 0.4 |
| 3 | #499 | 0 | `rebuild/p0-plugin-transport` | p0-document | merged | 0.5 |
| 4 | #501 | 0 | `rebuild/p0-auth-contract` | p0-plugin-transport | merged | 0.6 |
| 5 | #502 | 0 | `rebuild/p0-engine-protocol` | p0-auth-contract | merged | 0.3 |
| 6 | #503 | 0 | `rebuild/p0-cli-contract` | p0-engine-protocol | merged | 0.7 |
| 7 | #504 | 0 | `rebuild/p0-security-tests` | p0-cli-contract | merged | 0.11 |
| 8 | #505 | 0 | `rebuild/p0-schema-bundle` | p0-security-tests | merged | 0.12 |
| 9 | #507 | 0 | `rebuild/p0-e2e-files-panel` | p0-schema-bundle | merged | 0.9 |
| 10 | #508 | 0 | `rebuild/p0-e2e-system` | p0-e2e-files-panel | merged | 0.10 |
| 11 | #509 | 0 | `rebuild/p0-baseline-list` | p0-e2e-system | merged | 0.8 (the list) |
| 12 | #510 | 0 | `rebuild/p0-behaviour-changes` | p0-baseline-list | merged | 0.8 (the nine changes) |
| 13 | #511 | 1 | `rebuild/p1-packages` | p0-behaviour-changes | merged | 1.1 |
| 14 | #512 | 1 | `rebuild/p1-copy-core` | p1-packages | merged | 1.2 |
| 15 | #513 | 1 | `rebuild/p1-registry` | p1-copy-core | merged | 1.3 |
| 16 | #514 | 1 | `rebuild/p1-block-id` | p1-registry | merged | 1.6 (contract change: `BlockId` normalizes on decode) |
| 17 | #515 | 1 | `rebuild/p1-template-references` | p1-block-id | merged | 1.5 |
| 18 | #516 | 1 | `rebuild/p1-document-contract` | p1-template-references | merged | contract change for 1.4 (guarded edges, `unknownProp`, `notAllowed`) |
| 19 | #517 | 1 | `rebuild/p1-parse` | p1-document-contract | merged | 1.4, part 1: parse, props, ids, errors |
| 20 | #518 | 1 | `rebuild/p1-edge-indices` | p1-parse | merged | contract change for 1.4 (edges by block index; drops the unused `Reference` type) |
| 21 | #521 | 1 | `rebuild/p1-graph` | p1-edge-indices | merged | 1.4, part 2: the reference graph |
| 22 | #522 | 1 | `rebuild/p1-block-errors` | p1-graph | merged | contract change: an error in one block stops that block, not the runbook (`error-scenarios` failed the old contract) |
| 23 | #523 | 1 | `rebuild/p1-files` | p1-block-errors | merged | 1.4, part 3: `loadRunbook`, file hashes, `badFile` |
| 24 | #524 | 1 | `rebuild/p1-edge-source-name` | p1-files | merged | contract change: the template-read edge is tagged `"Output"` (`"Template"` is a block's tag) |
| 25 | #525 | 1 | `rebuild/p1-toy-blocks` | p1-edge-source-name | merged | refactor for 1.7: the core names no block (toy tags, a dead block list) |
| 26 | #526 | 1 | `rebuild/p1-block-lint` | p1-toy-blocks | merged | 1.7; **phase 1's Done when** is in its description |
| 27 | #527 | 2 | `rebuild/p2-refusal-misconfigured` | p1-block-lint | merged | contract change: a misconfigured block's run is refused as `Misconfigured` |
| 28 | #528 | 2 | `rebuild/p2-session` | p2-refusal-misconfigured | merged | 2.1 (sessions, task runs), 2.2 (trust keyed by content hash) |
| 29 | #529 | 2 | `rebuild/p2-plugin-schema-fixes` | p2-session | merged | contract change: plugin schema fixes from the Rust protocol crate |
| 30 | #530 | 2 | `rebuild/p2-field-no-value` | p2-plugin-schema-fixes | merged | contract change: an empty field has no value in the view |
| 31 | #531 | 2 | `rebuild/p2-run-result-submitted` | p2-field-no-value | merged | contract change: a form's submit answers `Submitted` |
| 32 | #532 | 2 | `rebuild/p2-values` | p2-run-result-submitted | merged | 2.1 (form values, submit, review) |
| 33 | #534 | 2 | `rebuild/p2-pretrust-contract` | p2-values | merged | contract change: before-trust functions get no services |
| 34 | #535 | 2 | `rebuild/p2-pretrust` | p2-pretrust-contract | merged | 2.2 (an untrusted session reads the runbook and nothing else) |
| 35 | #536 | 2 | `rebuild/p2-fs-roots-contract` | p2-pretrust | merged | contract change: named roots, open by absolute path |
| 36 | #537 | 2 | `rebuild/p2-fs-roots` | p2-fs-roots-contract | merged | 2.3 |
| 37 | #538 | 2 | `rebuild/p2-env-contract` | p2-fs-roots | merged | contract change: one exit-code table, `envNames` |
| 38 | #539 | 2 | `rebuild/p2-env` | p2-env-contract | merged | 2.4 |
| 39 | #540 | 2 | `rebuild/p2-exit-codes` | p2-env | merged | 2.5 |
| 40 | #541 | 2 | `rebuild/p2-env-event` | p2-exit-codes | merged | contract change: env only through `$RUNBOOK_ENV` |
| 41 | #542 | 2 | `rebuild/p2-run-scope` | p2-env-event | merged | fix: a run's scope ends with the run |
| 42 | #543 | 2 | `rebuild/p2-auth-contract` | p2-run-scope | merged | contract change for 2.6 |
| 43 | #544 | 2 | `rebuild/p2-auth` | p2-auth-contract | merged | 2.6 (detect after trust, credential store, run variables) |
| 44 | #545 | 2 | `rebuild/p2-auth-act` | p2-auth | merged | 2.6 (`ActOnCredential`, sign-out) |
| 45 | #546 | 2 | `rebuild/p2-auth-expiry` | p2-auth-act | merged | 2.6 (expiry, refresh) |
| 46 | #547 | 2 | `rebuild/p2-provider-fit` | p2-auth-expiry | merged | contract change: seven fits the three sign-in binaries found |
| 47 | #548 | 2 | `rebuild/p2-settings-contract` | p2-provider-fit | merged | contract change for 2.7 |
| 48 | #549 | 2 | `rebuild/p2-settings-store` | p2-settings-contract | merged | 2.7 |
| 49 | #550 | 2 | `rebuild/p2-settings-providers` | p2-settings-store | merged | 2.7 (providers get the CA bundle and proxy) |
| 50 | #551 | 2 | `rebuild/p2-settings-import` | p2-settings-providers | merged | 2.7 (first-start import of today's settings files) |
| 51 | #555 | 2 | `rebuild/p2-sessions-contract` | p2-settings-import | merged | contract change for 2.8 |
| 52 | #556 | 2 | `rebuild/p2-sessions-store` | p2-sessions-contract | merged | 2.8 (SQLite database, cipher) |
| 53 | #557 | 2 | `rebuild/p2-sessions-saved` | p2-sessions-store | merged | 2.8 (payload, version, run-log cap) |
| 54 | #558 | 2 | `rebuild/p2-sessions-resume` | p2-sessions-saved | merged | 2.8 (resume) |
| 55 | #559 | 2 | `rebuild/p2-sessions-credentials` | p2-sessions-resume | merged | 2.8 (credential resume) |
| 56 | #560 | 2 | `rebuild/p2-sessions-retention` | p2-sessions-credentials | merged | 2.8 (retention) |
| 57 | #565 | 2 | `rebuild/p2-transport-contract` | `rebuild/main` | merged | contract change for 2.9: `Engine.resolveApproval`; a settings watch ends with the store |
| 58 | #566 | 2 | `rebuild/p2-transport` | p2-transport-contract | merged | 2.9 |
| 59 | #568 | 2 | `rebuild/p2-cli-validate` | p2-transport | merged | 2.10 (`runbooks validate`, the entry point); contract change: `CliFailure` Unreadable, TooManyFiles; knip covers the packages |
| 60 | #569 | 2 | `rebuild/p2-test-schema` | p2-cli-validate | merged | 2.11 |
| 61 | #570 | 2 | `rebuild/p2-cli-test` | p2-test-schema | merged | 2.10 (`runbooks test`); contract change: `CliFailure` Cancelled |
| 62 | #571 | 2 | `rebuild/p2-plugin-contract` | p2-cli-test | merged | contract change for 2.12 (`transport.ts`: `open` sends `configure`, per-method timeout) |
| 63 | #572 | 2 | `rebuild/p2-plugin-owner` | p2-plugin-contract | merged | 2.12 (the owner, a stub binary) |
| 64 | #573 | 2 | `rebuild/p2-plugin-lint` | p2-plugin-owner | merged | 2.12 (the lint) |
| 65 | #574 | 2 | `rebuild/p2-plugin-grace` | p2-plugin-lint | merged | contract change for 2.13: `exitGraceMillis` 5 s; `base.schema.json` `callTimeoutsMillis` |
| 66 | #575 | 2 | `rebuild/p2-credential-contract` | p2-plugin-grace | merged | contract change for 2.13: `credential.schema.json` `envValue.file` |
| 67 | #576 | 2 | `rebuild/p2-credential-host` | p2-credential-contract | merged | 2.13 (a provider's environment, owner-only state folders) |
| 68 | #577 | 2 | `rebuild/p2-plugin-memory` | p2-credential-host | merged | 2.13 (`PluginProcess` in memory) |
| 69 | #578 | 2 | `rebuild/p2-credential-client` | p2-plugin-memory | merged | 2.13 (the credential client) |
| 70 | #579 | 2 | `rebuild/p2-credential-fake` | p2-credential-client | merged | 2.13 (the fake) |
| 71 | #580 | 2 | `rebuild/p2-credential-suite` | p2-credential-fake | merged | 2.13 (the contract suite) |
| 72 | #581 | 2 | `rebuild/p2-credential-names` | p2-credential-suite | merged | 2.13 follow-up (`envConflict`; provider names within the block's) |
| 73 | #582 | 2 | `rebuild/p2-plugin-eof` | `rebuild/main` | merged | contract change: `base.schema.json`, a call in flight at end of input may get no answer |
| 74 | #585 | 2 | `rebuild/p2-main-sync` | p2-plugin-eof | merged | merge `main` at d7136710; baseline refresh (38 fixtures, 22 tags) |
| 75 | #586 | 2 | `rebuild/p2-main-port` | p2-main-sync | merged | port main's git and GitLab service changes into `packages/` |
| 76 | #587 | 2 | `rebuild/p2-task-reads` | p2-main-port | merged | contract change: `TaskReads`, a task reads its files and the outputs its templates name |
| 77 | #588 | 2 | `rebuild/p2-script-values` | p2-task-reads | merged; review asked for changes (row 87) | decision 9: `{{ }}` values inserted as quoted variable expansions |
| 78 | #589 | 2 | `rebuild/p2-command` | p2-script-values | merged; review asked for changes (#597) | Command in the registry; phase 2's Done when |
| 79 | #590 | 2 | `rebuild/p2-fix-id-words` | p2-command | merged | contract change: a block id is letters, digits, `-` and `_` |
| 80 | #591 | 2 | `rebuild/p2-fix-state-dir` | p2-fix-id-words | merged | two ids that differ only in case get two state folders |
| 81 | #592 | 2 | `rebuild/p2-fix-shared-refs` | p2-fix-state-dir | merged | contract change: `inputsId`, `dependsOn`, `envFrom` take one id or a list |
| 82 | #593 | 2 | `rebuild/p2-fix-yaml-aliases` | p2-fix-shared-refs | merged | YAML whose alias holds itself is an error at the alias |
| 83 | #594 | 2 | `rebuild/p2-fix-spawner-bounds` | p2-fix-yaml-aliases | merged; review asked for changes (#596) | the spawner's memory is bounded; a signal exits 128+n |
| 84 | #595 | 2 | `rebuild/p2-fix-trust-hash` | `rebuild/main` | merged | a folder's trust hash covers each byte and executable bit; size and count limits on named files |
| 85 | #596 | 2 | `rebuild/p2-fix-whole-lines` | p2-fix-trust-hash | merged | #594's rework: a long line's pieces are marked and joined for parsers; the spawner pauses only while read |
| 86 | #597 | 2 | `rebuild/p2-command-rework` | p2-fix-whole-lines | merged | #589's rework: an exit test that can fail, recorded calls, no Node in `block.ts` |
| 87 | #598 | 2 | `rebuild/p2-values-rework` | p2-command-rework | closed: the human ruled decision 9 env only | #588's rework: `{{ }}` lexer bypasses, evaluating positions, NUL and size limits, every problem reported |
| 88 | #599 | 2 | `rebuild/p2-command-inputs` | `rebuild/main` | merged | #589 finding 3: a nested `<Inputs>` in a task, read last |
| 89 | #600 | 2 | `rebuild/p2-e2e-spec-list` | p2-command-inputs | merged | the baseline's e2e list equals the specs on disk |
| 90 | #601 | 2 | `rebuild/p2-fix-test-regex` | p2-e2e-spec-list | merged | review finding 6: `runbooks test` reads regexes as today's CLI does |
| 91 | #602 | 2 | `rebuild/p2-run-files-contract` | p2-fix-test-regex | merged | contract change: `BlockView.files` and `filesTruncated` |
| 92 | #603 | 2 | `rebuild/p2-run-generated-files` | p2-run-files-contract | merged | `$GENERATED_FILES` and `$REPO_FILES`; the copy on a good end |
| 93 | #604 | 2 | `rebuild/p2-fix-files-generated` | p2-run-generated-files | merged | review finding 6: `files_generated` counts the named block's files |
| 94 | #605 | 2 | `rebuild/p2-command-repository` | p2-fix-files-generated | merged | Command's `repository` prop, so a Command gets `$REPO_FILES` |
| 95 | #606 | 2 | `rebuild/p2-command-docs-landed` | p2-command-repository | merged | #589 finding 5: Command's `docs.mdx` |
| 96 | #607 | 2 | `rebuild/p2-e2e-test-match` | p2-command-docs-landed | merged | #600 follow-up: each Playwright config runs only `*.spec.ts` |
| 96a | #608 | 2 | `rebuild/p2-fix-status-memo` | p2-e2e-test-match | merged | review: a block's status is decided once per pass |
| 96b | #609 | 2 | `rebuild/p2-fix-credential-restart` | p2-fix-status-memo | merged | review: a block whose provider lost its login finds it again or signs out |
| 96c | #610 | 2 | `rebuild/p2-fix-secret-scan` | p2-fix-credential-restart | merged | contract change: a `values` detection source says which values are secret |
| 96d | #611 | 2 | `rebuild/p2-fix-secret-scan-client` | p2-fix-secret-scan | merged | review: the credential client scans each string, and knows detect's secrets |
| 96e | #612 | 2 | `rebuild/p2-fix-interrupts` | `rebuild/main` | merged | review group 8 items 1 and 2: a run's start and a session's close, once begun, end |
| 96f | #615 | 2 | `rebuild/p2-fix-concurrent-open` | p2-fix-interrupts | merged | review group 8 item 3: two opens at once resume a saved session once |
| 96g | #616 | 2 | `rebuild/p2-events-unknown-sequence` | p2-fix-concurrent-open | merged | contract change: `Events` refuses an `after` the session has not logged (`UnknownSequence`) |
| 96h | #617 | 2 | `rebuild/p2-resume-sequence` | p2-events-unknown-sequence | merged | review group 8: a resumed session goes on past every sequence the one it resumes reserved |
| 96i | #618 | 2 | `rebuild/p2-events-docs` | `rebuild/main` | merged | runbooks-reviewer's notes on #616/#617: where a resumed or trimmed log starts; `LIMITS.keptEvents` |
| 96j | #619 | 2 | `rebuild/p2-settings-import-once` | p2-events-docs | merged | review group 11: today's settings are imported once (`settings.imported`) |
| 96k | #620 | 2 | `rebuild/p2-sessions-db-open` | p2-settings-import-once | merged | review group 11: the sessions database waits for another's lock, and migrates in one transaction |
| 96l | #621 | 2 | `rebuild/p2-env-templates` | p2-sessions-db-open | merged | decision 9: `env` values fill in `{{ }}`, and take numbers and booleans again |
| 96m | #622 | 2 | `rebuild/p2-script-contract` | `rebuild/main` | merged | contract change: `TaskBlock.scripts` (`ScriptSource`) |
| 96n | #623 | 2 | `rebuild/p2-script-template-error` | p2-script-contract | merged | decision 9 and the no-checks ruling: a script runs as written and makes no edges; migrations to `env`; Command docs |
| 96o | #624 | 2 | `rebuild/p2-sessions-db-damaged` | p2-script-template-error | merged | review group 11: a damaged sessions database (`quick_check`) is left as it is |
| 96p | #625 | 2 | `rebuild/p2-settings-temp-name` | p2-sessions-db-damaged | merged | review group 11: each settings write has its own temporary file |
| 96q | #626 | 2 | `rebuild/p2-review-smalls` | `rebuild/main` | merged | runbooks-reviewer's notes on #621, #623 and #625: the `{{ "{{" }}` hint, `Object.hasOwn`, a refused task's props not read, `replaceWith`'s own error |
| 96r | #627 | 2 | `rebuild/p2-cli-contract` | p2-review-smalls | merged | review group 12: `validate` reads `RUNBOOKS_OUTPUT=junit` as text; a test file that can't be loaded fails its runbook's `config` test |
| 96s | #629 | 2 | `rebuild/p2-task-time-limit` | p2-cli-contract | merged | contract change: `TaskBlock.timeLimit`, kept by the engine |
| 96t | #630 | 2 | `rebuild/p2-test-ignores-timeouts` | p2-task-time-limit | merged | review group 12: `runbooks test` ignores a block's own time limit, as today (`blockTimeLimits`) |
| 96u | #631 | 2 | `rebuild/p2-load-flakes` | p2-test-ignores-timeouts | merged | three tests that failed with other suites running (#620's second writer, #608's one-pass ratio, the CLI tests' case-folder check), and #608's Blocked note |
| 96v | #632 | 2 | `rebuild/p2-core-environment` | p2-load-flakes | merged | review group 9: the core reads the app's environment only through `Environment` |
| 96w | #633 | 2 | `rebuild/p2-lint-gaps` | p2-core-environment | merged | review group 9: the lint gaps, and a test of each `block.ts`'s import graph |
| 96x | #634 | 2 | `rebuild/p2-walk-bound` | p2-lint-gaps | merged | review group 9: a walk holds at most 256 entries for its reader |
| 96y | #635 | 2 | `rebuild/p2-run-checked-bytes` | p2-walk-bound | merged | review group 14: a plugin runs from a copy made while hashing, in its own run folder, removed when the scope closes |
| 96z | #636 | 2 | `rebuild/p2-plugin-stdout-close` | p2-run-checked-bytes | merged | review group 13: a plugin that closes its standard output and keeps running is a protocol violation, after a bounded wait for its exit |
| 96aa | #637 | 2 | `rebuild/p2-parse-errors` | p2-plugin-stdout-close | merged | review group 13: a block inside a block that shows no markdown is `badChildren`; `path=""` is a bad prop; a quoted `runbooks` key's error is at its line; no error quotes what a prop holds |
| 96ab | #638 | 2 | `rebuild/p2-template-refs-linear` | p2-parse-errors | merged | review group 13: the template-reference scan is linear in the template |
| 96ac | #639 | 2 | `rebuild/p2-not-allowed-state` | p2-template-refs-linear | merged | contract change: `NotAllowed.state` is a closed set |
| 96ad | #640 | 2 | `rebuild/p2-literal-only-gaps` | `rebuild/main` | merged (the human ruled `<style>` refused) | review group 13: `literalOnly` refuses `<meta>`, `<base>`, `<link>`, `<style>` and `javascript:` markdown URLs; `metadataElements` in baseline/behaviour-changes.ts |
| 96ae | #641 | 2 | `rebuild/p2-renew-before-expiry` | p2-literal-only-gaps | merged | contract change: `env` refreshes a credential within 5 minutes of its expiry; the fake does, and the contract suite has a refresh case |
| 96af | #642 | 2 | `rebuild/p2-blocks-throw-nothing` | p2-renew-before-expiry | merged | `runbooks/no-throw-in-blocks`: block code throws nothing (runbooks-reviewer on #637) |
| 96ag | #643 | 2 | `rebuild/p2-cli-signals` | p2-blocks-throw-nothing | merged | review, inferred item: `runbooks test` stops on SIGTERM as on Ctrl-C; a second signal ends the stop at once; no process a script started outlives the CLI |
| 96ah | #644 | 2 | `rebuild/p2-run-env-bound` | p2-cli-signals | merged | review, inferred item: a run's environment fits what a process can be started with (131072 bytes a variable a block gives, 983040 in all); an output's value is capped in bytes |
| 96ai | #645 | 3 | `rebuild/p3-task-values-redacted` | p2-run-env-bound | merged | 3a, contract change: a task gets every form value it reads `Redacted` (`TaskValues`), as it gets outputs |
| 96aj | #646 | 3 | `rebuild/p3-document-view` | p3-task-values-redacted | merged | 3b, protocol change: `GetDocument` gives a client the document (tree, encoded props for display blocks and formless tasks, each block's errors); `FieldView` has `section` and `optionLabels`; a YAML error quotes none of the runbook (`parseYaml`). 3.2 (part) |
| 96ak | #647 | 3 | `rebuild/p3-form-outputs` | p3-document-view | merged | 3c, contract change: a form output names the field it carries (`FormOutputDecls`), sensitive when the field is; an output naming a missing field is refused at open; the test CLI's `set_outputs` goes to fields |
| 96al | #648 | 3 | `rebuild/p3-app-window` | p3-form-outputs | merged | 3d and 3e, 3.1 (part): `app-main` opens the one window (sandboxed, context-isolated, a CSP without `'unsafe-eval'` or inline script, navigation and new windows refused, permissions denied, an in-memory partition, user data in `<appData>/runbooks-rebuild`); `app-renderer`'s tsconfig maps only the protocol and the views (a compile error otherwise); `electron.vite.app.config.ts` into `app-out/`, `just app-build`, `app-dev`, `app-test-e2e`; an e2e of the window in CI |
| 3f | #649 | 3 | `rebuild/p3-ipc-transport` | `rebuild/main` | merged | 3.1 (part): main hosts the engine, its files in userData; the IPC transport (main, preload, renderer client) with the IPC sender check, the page's messages bounded (1 MiB each, 1024 queued); quit waits for the stops' grace, at most 10 seconds; the rebuilt app's e2e on one shared launch fixture (`e2e/fixtures.ts`, `chromiumSandbox: true`) |
| 3g | #650 | 3 | `rebuild/p3-renderer-walk` | 3f | merged | 3.2: the window opens the runbook given on the command line, or shows a welcome screen; one app per user data folder; the renderer walks `DocumentView`: literal props, MDXContainer's security rendering half, a misconfigured block's errors in place of its view, the body in a `contain: paint` box; the app's CSS under `style-src 'self'`, and a dev CSP; a defect while opening or showing the runbook is said, not a window left asking |
| 3g2 | #651 | 3 | `rebuild/p3-runbook-assets` | 3g | merged | 3.1 (part): the page from `runbooks-app://window/`, so `'self'` isn't every `file://` URL; a runbook's assets from `runbook-asset://<session id>/` behind the path guard, byte ranges streamed as the window pulls them (`stream` and `standard` pinned by the seek e2e); `img-src`/`media-src runbook-asset:`; the seven served-asset tests ported by name; `runbook-assets.spec.ts` ported |
| 3g2a | #652 | 3 | `rebuild/p3-too-deep-contract` | `rebuild/main` | merged | contract change: `tooDeep`, a runbook nested too deep is refused |
| 3g2b | #653 | 3 | `rebuild/p3-nesting-bound` | 3g2a | merged | the parser refuses a runbook nested more than 100 levels (`MAX_NESTING`), before any walk that recurses; e2e against Electron's stacks |
| 3g2c | #655 | 3 | `rebuild/p3-nesting-order` | `rebuild/main` | merged (4b613f21) | a test pins `nestedTooDeep`'s first-in-document-order report (runbooks-reviewer's note on #653) |
| 3g3a | #659 | 3 | `rebuild/p3-list-order` | 100 | merged (8d560225) | contract change: `ListSessions` lists sessions in the order they opened, which 3g3's window relies on |
| 3g3 | #660 | 3 | `rebuild/p3-open-url` | `rebuild/main` | merged | 3.1 (part): open a runbook from a URL on the command line (the old app's clone, in main; clones in `<userData>/v0/clones`); a second launch opens its runbook in the running app, which reloads the page |
| 100a | #662 | A | `rebuild/pA-plugins-pins` | 3g3 | merged | A.5: CI checks every lock pin against the pinned release's `SHA256SUMS`, on all five platforms (the reviewer's note on #656 and #657) |
| 100b1 | #774 | A | `rebuild/pA-fake-token-file` | 3p6 | merged | test support: the fake detects a token in the file its `_FILE` variable names |
| 100b2 | #775 | A | `rebuild/pA-account-detections` | 100b1 | merged | the plugin contract suite's `account.detections` and `account.signIns`: one case per detection path; `expect.source` must be a source the detection gives; `${HOME}` expands in every value a scenario gives; the child gets exactly the case's environment (OIDC, ruling 2026-11-28) |
| 3ha | #663 | 3 | `rebuild/p3-frame-contract` | 100a | merged | contract change: `BlockView.instruction` (built before trust, values redacted), `SessionView.sequence` (where `Events` starts), `DocumentBlock.step` |
| 3h | #664 | 3 | `rebuild/p3-block-frame` | 3ha | merged | 3.3: `BlockFrame` for every block by class (step mark, status, blockers as links, auto-collapse), the window following `Events`, the task default view |
| 3hb | #665 | 3 | `rebuild/p3-instruction-mode` | 3h | merged | 3.3: instruction mode in the frame, followed through `WatchSettings`; Command's instruction in the old app's words |
| 3ia | #670 | 3 | `rebuild/p3-trust-contract` | 3hb | merged | contract change: a configured `DocumentBlock` carries its block's declared `effects` (empty for display and form blocks), for the trust prompt; the window can't import the registry |
| 3i | #671 | 3 | `rebuild/p3-trust-prompt` | 3ia | merged | 3.5: the trust prompt above the runbook's box, each block's effects in plain words; the ask with each failure's line and HashChanged's re-read; `e2e/trust.spec.ts` |
| 3ja | #672 | 3 | `rebuild/p3-log-line-contract` | 3i | merged | contract change: `LIMITS.maxLogLineLength` (16,384) on every `LogLine`; the `Log` task event's optional `cut` |
| 3jb | #673 | 3 | `rebuild/p3-log-line-cut` | 3ja | merged | a longer line is cut where it enters the run's log, with a note of how much (`linesCut` in Command, `logLine` in the engine) |
| 3jc | #674 | 3 | `rebuild/p3-stop-waits` | 3jb | merged | a stopped script's folders go once its processes have ended: the spawner's `kill` waits for the stop (5 s grace); `CancelBlock` answers then |
| 3j | #675 | 3 | `rebuild/p3-command-app` | 3jc | merged | 3.8 (Command, in the app): the task view lists outputs; the failure line gives the exit code once; `e2e/command.spec.ts` runs Command's test runbooks in place |
| 3jd | #676 | 3 | `rebuild/p3-instruction-guard-test` | 3j | merged | test: instruction mode sends no `CancelBlock` and no `ActOnCredential` (3h re-review); `app.tsx`'s leftover comment |
| 3jea | #677 | 3 | `rebuild/p3-gates-contract` | `rebuild/main` | merged | contract change: `Blocker` gains `EmptyInput {block, input}` and `Exclusive {block, runsAlone}`; `TaskBlock.exclusive(props)`, decided before trust |
| 3jeb | #678 | 3 | `rebuild/p3-input-wait` | 3jea | merged | 3.8 (Command): a block waits for each input its run is given (its own props and `env`, not `title` or `description`) to have a value, by #489's rule; the last form with the field is the one named |
| 3je | #679 | 3 | `rebuild/p3-exclusive` | 3jeb | merged | 3.8 (Command): `exclusive`; the engine holds a task that runs commands (the `process` effect) while one that runs alone runs, and the other way round |
| 3jf | #680 | 3 | `rebuild/p3-decision-8-testdata` | 3je | merged | decision 8: testdata's Commands declare every output their scripts write, in place, since the old tree ignores `outputs` (`validate` gave 18 undeclared reads in 4 runbooks; the 21 in 9 counted here before wasn't reproducible); baseline checks for reads, assertions and writes |
| 3j2a | #681 | 3 | `rebuild/p3-watch-contract` | 3jf | merged | contract change: watch mode. `DocumentView.hash`; `OpenSession.watch` (`WatchMode`: off, notice, runbook, runbookAndFiles; the reloading modes are person only); `BlockView.filesOnDisk`, bounded by `LIMITS.maxDiffChars`; `ReloadFiles`, person only, at the hash shown; `SessionView.reloadHeld`; `DocumentChanged`, `ReloadHeldChanged`, `FilesOnDiskChanged` |
| 3j2b | #682 | 3 | `rebuild/p3-live-reload-change` | 3j2a | merged | behaviour change (ruled): `--disable-live-file-reload` reloads inline commands too, and only named script files keep their text (`CHANGES.inlineCommandReloads`; `watch-mode.spec.ts`'s 4th test patched) |
| 3j2c | #684 | 3 | `rebuild/p3-watch-reload` | `rebuild/main` | merged | 3.1 (watch mode): a session reloads its document, keeping each block whose props (shared ones included, apart from `title` and `description`) and file hashes are as they were; trust is kept while the session is open and saved only for a hash a person trusted or chose |
| 3j2d | #685 | 3 | `rebuild/p3-files-on-disk` | 3j2c | merged | 3.1 (watch mode): the core Myers line diff; `BlockView.filesOnDisk` from what the watcher read; `ReloadFiles` takes the bytes shown, and saves trust only when the document it replaces was trusted or chosen by a person (`chosen`) |
| 3j2e | #686 | 3 | `rebuild/p3-watch-mode` | 3j2d | merged | 3.1 (watch mode): the engine's watcher per session through `FileSystem.watch`, debounced 300 ms, one queue per session; reloads held while blocks run, refused or unread (`reloadHeld`) |
| 3j2e1 | #687 | 3 | `rebuild/p3-watch-notice-test` | 3j2e | merged | 3.1 (watch mode), test only: in `notice` mode, runbook saves don't hold a script's notice back (#686 review) |
| 3j2e2 | #688 | 3 | `rebuild/p3-unwatched-contract` | 3j2e1 | merged | contract change: `SessionView.unwatched` and `EngineEvent.Unwatched`, a session that stopped watching (#686 review) |
| 3j2e3 | #689 | 3 | `rebuild/p3-unwatched` | 3j2e2 | merged | 3.1 (watch mode): a failed watch sets `unwatched` with what to do; the Node layer fails a watch past Linux's limit with `FileWatchLimitError` |
| 3j2f | #690 | 3 | `rebuild/p3-watch-window` | 3j2e3 | merged | 3.1 (watch mode): the window redraws on `DocumentChanged`, frames keyed by block id, the trust prompt sends `document.hash` (#671 Gaps), and page notes for `reloadHeld` and `unwatched` |
| 3j2f1 | #691 | 3 | `rebuild/p3-block-link` | 3j2f | merged | refactor: `BlockLink`, `frameId` and `scrollToBlock` move to `blockLink.tsx` |
| 3j2g | #692 | 3 | `rebuild/p3-watch-notice` | 3j2f1 | merged | 3.1 (watch mode): the frame's "Script changed" notice (`script-change-diff`, "Reload script" through `ReloadFiles`), with a note beside it when the diff is truncated |
| 3j2h | #693 | 3 | `rebuild/p3-watch-flags` | 3j2g | merged | 3.1 (watch mode): app-main maps its flags: none to `notice`, `--watch` to `runbookAndFiles`, `--watch --disable-live-file-reload` to `runbook`; `watch-mode.spec.ts` tests 1, 3 and 4 ported (test 4 as 3j2b patched it) |
| 3j2i | #694 | 3 | `rebuild/p3-script-files-contract` | 3j2h | merged | contract change: `GetScriptFiles {session, block}` gives the session's held text of each script file a block runs; `DocumentBlock.scriptFiles?` names them; `LIMITS.maxScriptChars` |
| 3j2j | #695 | 3 | `rebuild/p3-script-files` | 3j2i | merged | 3.1 (watch mode): the engine answers `GetScriptFiles` from the held text, with `{{ }}` left as text and no value in it |
| 3j2k | #696 | 3 | `rebuild/p3-source-view` | 3j2j | merged | 3.1 (watch mode): the frame's "View Source Code", read again on `DocumentChanged`; `watch-mode.spec.ts` test 2 ported |
| 3k1a | #698 | 3 | `rebuild/p3-value-depth` | `rebuild/main` | merged | fix: `MAX_VALUE_DEPTH = 32` on `FieldValue`, checked by a walk with its own stack before the recursive decode, so a value nested too deep is a schema error, not a stack overflow; `parseYaml` says its lists and maps nest too deep |
| 3k1b | #699 | 3 | `rebuild/p3-form-contract` | 3k1a | merged | contract change: `Section.collapsed` (`Section.fields` goes: a field names its section), `BlockView.sections`, `FieldView.schema` and `schemaInstanceLabel`, `nestedIn` on a task's own form, and `FieldView.description` as a `TreeNode` the core parses (`markdownTree`; the walk's allowlist moves to the core as `MarkdownPart`) |
| 3k2 | #700 | 3 | `rebuild/p3-form-engine` | 3k1b | merged | 3.8 (Inputs), engine: fields in section order; a hidden field with an error shown, locked; only valid values for readers; a `{{ }}` default and `optionsFrom` refused as not built yet (3k8); a task's own form (`nestedIn`) is no step and has no Submit |
| 3k2s | #701 | 3 | `rebuild/p3-requirement-case-optional` | `rebuild/main` | merged | test fix: the credential contract's `requirementNotMet` scenario is optional, and its case registered only when given, as `refreshable`'s is; the fake also runs the suite without it |
| 3k2b | #702 | 3 | `rebuild/p3-values-after-submit` | 3k2s | merged | behaviour (ruled H1, 2026-11-27): a form's readers get its starting values until its first Submit, then each change live, as today; reverses #532's live-before-Submit |
| 3k3a | #703 | 3 | `rebuild/p3-first-block-of-an-id` | 3k2b | merged | fix: an id is its first block's, as the parser and the graph have it, in the session's `slotsOf`, the reload's `before`, `fileHashesOf` and `refreshOnDisk`, and the test CLI's `targetsOf`; a later block of the id is a `duplicateId` error |
| 3k3b | #704 | 3 | `rebuild/p3-yaml-problem-lines` | 3k3a | merged | parser: each problem in a block's YAML at its own line, every prop problem at once; a block's YAML prop written as an attribute is ignored with a warning (D14); `nodeAt` moves to yamlData.ts |
| 3k3c | #705 | 3 | `rebuild/p3-boilerplate-reader` | 3k3b | merged | 3.8 (Inputs): the shared boilerplate reader (`formSpec.ts`) for Inputs and Template; each malformed setting, or one that would do nothing, is a configuration error at its path (H2); a folder's `boilerplate.yml`, then `.yaml` (H3) |
| 3k3d | #706 | 3 | `rebuild/p3-inputs` | 3k3c | merged | 3.8 (Inputs): `blocks/inputs/` (definition, docs page, tests, testdata) on the reader, registered in place of the stand-in |
| 3k4a | #707 | 3 | `rebuild/p3-test-inputs-as-values` | 3k3d | merged | test CLI: a test's inputs decode as `FieldValue` at their lines (the `as never` cast goes); a fuzz setting left empty is unset |
| 3k4b | #708 | 3 | `rebuild/p3-fuzz-inputs` | 3k4a | merged | test CLI: `fuzz` inputs drawn, `cli/test/fuzz.ts` ported onto `Random` and `Clock` (D13); pseudo-tty passes. H3 landed in #705 |
| 3k4c | #709 | 3 | `rebuild/p3-fuzz-seed` | 3k4b | merged | test CLI: fuzz inputs draw from a seed the report names (`--fuzz-seed`, `RUNBOOKS_FUZZ_SEED`, `fuzzSeed`); new surface, an addition |
| 3k5 | #710 | 3 | `rebuild/p3-instruction-reads` | 3k4c | merged | out of instruction mode, a value or output change reads again only the blocks its events name (#664); turning the mode on reads every instructed block again; the window takes a session's events only `EVENTS_AHEAD` (256) ahead of its reads, so main's stream waits on the acks |
| 3k6a | #711 | 3 | `rebuild/p3-form-controls` | 3k5 | merged | 3.3: `FormView`, a control per scalar type, read-only and sensitive fields, drafts that keep every keystroke while the engine answers late; `fieldLabel`; the window's first DOM tests (testDom.ts) |
| 3k6b | #712 | 3 | `rebuild/p3-form-collections` | 3k6a | merged | 3.3: list, options list (a chosen value it doesn't list shows and can be removed), map, structured map, tuple |
| 3k6c | #713 | 3 | `rebuild/p3-form-view` | 3k6b | merged | 3.3: a form block's frame: sections, Submit, Undo Submit, per-field Reset; the window's requests go one at a time, in order |
| 3k6d | #714 | 3 | `rebuild/p3-task-own-form` | 3k6c | merged | 3.3: a task's own form, nested or `BlockView.fields`, with the same `FormView` |
| 3k6e | #715 | 3 | `rebuild/p3-view-sequence` | 3k6d | merged | protocol (an addition): `BlockView.sequence` and `SetValuesResult.sequence`, so a client can order a view against its write (#711 review) |
| 3k6f | #716 | 3 | `rebuild/p3-form-draft-sequence` | 3k6e | merged | fix: a form draft yields to a view at or after its last answer, so an agent's value can't stay hidden behind it |
| 3k7 | #717 | 3 | `rebuild/p3-inputs-e2e` | 3k6f | merged | 3.8 (Inputs): `e2e/inputs.spec.ts`, ported from the kitchen-sink, homepage-demo, demo3 and next-app checks |
| 3k8 | #1214 to #1222 | 4 | `rebuild/p4-linked-defaults` | before Template | merged | linked defaults (a `{{ }}` in a default) and options from an output (`optionsFrom`), which 3k2 refuses until built; Template needs both |
| 3l1 | #718 | 3 | `rebuild/p3-display-inputs-id` | 3k7 | merged | 3.8 (Admonition): a display block's `inputsId` (`unknownProp`) and each `{{ .inputs }}` and `{{ .outputs }}` in its props (`unfilledReference`, a new warning code) warn and make no edge |
| 3l2 | #719 | 3 | `rebuild/p3-display-draws-itself` | 3l1 | merged | 3.3 and 3.8: a configured display block's view draws all of it (`drawsItself`, a bare section); a misconfigured one keeps the frame |
| 3l3 | #720 | 3 | `rebuild/p3-views-decode-props` | 3l2 | merged | fix: the view map decodes the props the engine sends with each block's schema (`viewsFromJson`), and keeps a view only for a block's own tag |
| 3l4 | #721 | 3 | `rebuild/p3-admonition` | 3l3 | merged | 3.8 (Admonition): the block, its view and docs, testdata `types` and `misconfigured` |
| 3l5 | #722 | 3 | `rebuild/p3-settings-hidden` | 3l4 | merged | protocol addition: `Settings.hiddenInRunbooks`, `HIDDEN_LIMITS`, `HiddenKey` |
| 3l6 | #723 | 3 | `rebuild/p3-admonition-hide` | 3l5 | merged | 3.8 (Admonition): "Don't show me this again", kept per runbook in the settings (`hidden.ts`, `Following.hide`, `useHidden`, `allowPermanentHide` and `storageKey`), testdata `permanent-hide` |
| 3l7 | #724 | 3 | `rebuild/p3-admonition-e2e` | 3l6 | merged | 3.8 (Admonition): `e2e/admonition.spec.ts`, the old app's checks ported |
| 3m1 | #725 | 3 | `rebuild/p3-credential-no-reads` | 3l7 | merged | fix: a credential block's `inputsId` (`unknownProp`) and each `{{ .inputs }}`/`{{ .outputs }}` in its props (`unfilledReference`) make no edge, as #718 does for display blocks (`getsNoReads`) |
| 3m2 | #726 | 3 | `rebuild/p3-instruction-tree` | 3m1 | merged | protocol addition: a text `InstructionStep` carries the markdown's `tree` beside `markdown` |
| 3m3 | #727 | 3 | `rebuild/p3-instruction-markdown` | 3m2 | merged | fix (#665): instruction mode draws a text step's markdown, not its source |
| 3m4 | #728 | 3 | `rebuild/p3-fake-aws-shape` | 3m3 | merged | test support: the fake answers as AWS does (`names`, a method's `tokenField`, a login's `targets`) |
| 3m5 | #729 | 3 | `rebuild/p3-cli-credentials` | 3m4 | merged | `runbooks test` signs credential blocks in with the providers it is given: the fakes (`blocks/fakes.ts`) |
| 3m6 | #730 | 3 | `rebuild/p3-aws-auth` | 3m5 | merged | 3.8 (AwsAuth): the block, its docs, testdata `detect` and `misconfigured`, the fake `aws` script |
| 3m7 | #731 | 3 | `rebuild/p3-instruction-secret-test` | 3m6 | merged | test: every task's and credential block's instruction, on every block's testdata, shows no value it reads |
| 3m8 | #732 | 3 | `rebuild/p3-auth-view` | 3m7 | merged | 3.4: the common auth view, every lifecycle state; a failed sign-in keeps the person's tab and text, never a secret |
| 3m9 | #733 | 3 | `rebuild/p3-dev-fakes` | 3m8 | merged | dev mode: `RUNBOOKS_FAKE_CREDENTIALS=1` signs credential blocks in against the fakes, only in an unpackaged app |
| 3m10 | #734 | 3 | `rebuild/p3-description-wrap` | 3m9 | merged | fix: a frame's long description wraps inside it |
| 3m11 | #735 | 3 | `rebuild/p3-e2e-helpers` | `rebuild/main` | merged | refactor: `trust` and `recordSentToPage` in `e2e/fixtures.ts` |
| 3m12 | #736 | 3 | `rebuild/p3-aws-auth-e2e` | 3m11 | merged | 3.8 (AwsAuth): `e2e/aws-auth.spec.ts`; the row's Done-when property, a typed secret in no message, the page, main's output or the user data folder, on the success and failure paths |
| 3m13 | #737 | 3 | `rebuild/p3-nested-references` | 3m12 | merged | contract: `NestedReference`, a reference prop that names blocks inside its value; a misspelled id is `missingReference` with the nearest name |
| 3m14 | #738 | 3 | `rebuild/p3-credential-walk` | 3m13 | merged | engine: a credential block walks its detection sources in order, waiting at a block source that has not run, passing over a failed or refused one, stopping at `requirementNotMet`; its source edges are not waits |
| 3m15 | #739 | 3 | `rebuild/p3-aws-auth-source-reference` | 3m14 | merged | 3.8 (AwsAuth): its `{ block }` source is a `NestedReference`, so a misspelled id is a configuration error |
| 3n1 | #741 | 3 | `rebuild/p3-session-cipher` | `rebuild/main` | merged | the app's `SessionCipher` over Electron's safeStorage: none on Linux `basic_text` or a throw; the e2e insecure key only in an unpackaged app |
| 3n2 | #742 | 3 | `rebuild/p3-session-database` | 3n1 | merged | the app keeps each session in `v0/sessions/db/sessions.db` and resumes it; retention drops sessions with their folders; `--use-mock-keychain` on every e2e launch; `e2e/saved-sessions.spec.ts` |
| 3r | #744 | 3 | `rebuild/p3-walk-cycles` | 3n2 | merged | the human's ruling (2026-11-28): detection goes past a login that lacks what the block requires; the first such login outranks a refusal when none meets it |
| 3o1 | #746 | 3 | `rebuild/p3-agent-access` | 3r | merged | 3.7, contract: the engine refuses every command an agent sends while `agentAccess` is off (`Forbidden`, from `AgentAccessMiddleware`); `StartError` and `ActResult` carry it |
| 3o2 | #747 | 3 | `rebuild/p3-agent-confirm` | 3o1 | merged | 3.7: the engine holds an agent's run, and its Confirm, SignIn, ChooseTarget and SignOut, until the person approves; an approval holds only while the block, its run, the forms it reads and the blocks it takes env or outputs from are as asked (runbooks-reviewer's finding, fixed in the PR) |
| 3o3 | #748 | 3 | `rebuild/p3-agent-unsubmitted-form` | 3o2 | merged | the human's ruling: an agent's run of a reader of a form not yet submitted is refused, naming the form |
| 3o4 | #749 | 3 | `rebuild/p3-agent-approval-window` | 3o3 | merged | 3.7: a block's frame shows what an agent asked of it, with Approve and Deny |
| 3s1 | #751 | 3 | `rebuild/p3-template-contract` | 3o4 | merged | contract change: a display or credential block's props fill their `{{ .inputs }}` and `{{ .outputs }}` templates, and what a block shows reaches the window filled (rulings 7 and 8, reversing #718 and #725) |
| 3s2 | #752 | 3 | `rebuild/p3-template-parser` | 3s1 | merged | a display or credential block takes `inputsId`; a reference in text a block only shows is checked, and waits for nothing |
| 3s3 | #753 | 3 | `rebuild/p3-template-fill` | `rebuild/main` | merged | the engine fills what a block shows, with today's `if`, `else` and `end` with `eq` and `ne`, and a sensitive value as `<redacted>`; one merge order (`valueSourcesOf`) for a run's values, an approval's forms and a fill (runbooks-reviewer's finding, fixed in the PR) |
| 3s4 | #754 | 3 | `rebuild/p3-template-credential` | 3s3 | merged | a credential block's request and instruction get its props filled from each form's last Submit; it starts over when the filled request changes, and fails with `PropError` while a Submit leaves them refused |
| 3s5 | #755 | 3 | `rebuild/p3-template-window` | 3s4 | merged | the window draws what a block shows filled; the docs say a display or sign-in block's props fill |
| 3x | #757 | 3 | `rebuild/p3-runbook-size-cap` | 3s5 | merged | `loadRunbook` refuses a runbook file over 256 KiB, naming its size and the cap (ruling 2026-11-28) |
| 3v1 | #758 | 3 | `rebuild/p3-fuzz-caps` | 3x | merged | `runbooks test` caps each fuzz value's size (1024 characters or words, 100 items, entries or schema names), refused at its line in `runbook_test.yml` (ruling 6) |
| 3v2 | #759 | 3 | `rebuild/p3-test-invalid-inputs` | 3v1 | merged | `runbooks test` names a test input its field holds invalid, and why |
| 3v3 | #760 | 3 | `rebuild/p3-fuzz-seed-empty` | 3v2 | merged | `runbooks test` refuses an empty `--fuzz-seed` and quotes the seed it names (the #709 follow-up) |
| 3w1 | #761 | 3 | `rebuild/p3-form-today-contract` | 3v3 | merged | contract change: a read-only field says why, `locked` or `inherited` (ruling b) |
| 3w2 | #762 | 3 | `rebuild/p3-form-read-only-mark` | 3w1 | merged | the form marks a read-only field "(locked)" or "(inherited)" (ruling b) |
| 3w3 | #763 | 3 | `rebuild/p3-form-reset-row` | 3w2 | merged | a field's Reset sits in its label's row (ruling j) |
| 3w4 | #764 | 3 | `rebuild/p3-form-entry-count` | 3w3 | merged | a list and a map count their entries; an empty map says "No entries added yet." (ruling f) |
| 3w5 | #765 | 3 | `rebuild/p3-form-options-popover` | 3w4 | merged | a list's options are a popover with search, and chips (ruling d) |
| 3w6 | #766 | 3 | `rebuild/p3-field-labels` | 3w5 | merged | the window names a field by its label, not its raw name (the #717 follow-up) |
| 3p1 | #767 | 3 | `rebuild/p3-mcp-contract` | 3w6 | merged | 3.6, contract change: the MCP tools, one per command an agent may send, the same headless and in the app; the ten baseline tools keep their names and take their arguments and results from the protocol (the human's ruling, 2026-11-28) |
| 3p2 | #768 | 3 | `rebuild/p3-event-pages` | 3p1 | merged | 3.6: the engine pages a session's events for a client that holds no stream, and bounds an event's log and a stream's chunk |
| 3p3 | #769 | 3 | `rebuild/p3-mcp-tools` | 3p2 | merged | 3.6: the MCP tools, each generated from the engine command it sends, over any engine client |
| 3p4 | #770 | 3 | `rebuild/p3-mcp-headless` | 3p3 | merged | 3.6: `runbooks mcp` serves the tools headless on stdio, trusting the runbooks named on its command line |
| 3p5 | #772 | 3 | `rebuild/p3-mcp-app-listener` | 3p4 | merged | 3.6: the app listens for agents while agent access is on (127.0.0.1, Host and Origin checked, a bearer token, 4 MiB, endpoint files 0600), and `runbooks mcp --app` forwards to it; `mcp.mdx` describes the rebuilt approval |
| 3p6 | #773 | 3 | `rebuild/p3-mcp-approval-e2e` | 3p5 | merged | 3.6, 3.7: e2e, an MCP agent asks, and the person approves and denies in the block; access off refuses |
| 3t1 | #776 | 3 | `rebuild/p3-markdown-props-contract` | 100b2 | merged | contract change: a display block names its markdown props, and the window gets their trees with the values filled (ruling 9) |
| 3t2 | #777 | 3 | `rebuild/p3-markdown-props-engine` | 3t1 | merged | the engine sends a display block's markdown props as trees, each value text in them |
| 3t3 | #778 | 3 | `rebuild/p3-markdown-props-window` | 3t2 | merged | the window draws a display block's markdown props for its view, inline |
| 3t4 | #779 | 3 | `rebuild/p3-admonition-today` | 3t3 | merged | Admonition draws its title and description as markdown, a description in place of its children, and fade (rulings 7 and 9) |
| 3u1 | #780 | 3 | `rebuild/p3-auth-view-defaults` | 3t4 | merged | fix: the common auth view draws a field's new default once the engine sends one, for every credential block |
| 3u2 | #781 | 3 | `rebuild/p3-aws-auth-templates` | 3u1 | merged | AwsAuth fills its sign-in props from a form (ruling 8); its docs say why a form or a sign-in block is no detection source (ruling 14) |
| 3q1 | #783 | 3 | `rebuild/p3-test-case-opener` | 3u2 | merged | refactor: a test case runs in whatever session its opener gives it (`runCase`, `OpenCase`) |
| 3q2 | #784 | 3 | `rebuild/p3-done-when-cli-mcp` | 3q1 | merged | 3.8, phase 3's Done when: step 3's fixtures (`STEP_3_FIXTURES`) pass in `runbooks test`, and over MCP in `runbooks mcp` |
| 3q3 | #785 | 3 | `rebuild/p3-done-when-app` | 3q2 | merged | 3.8, phase 3's Done when: step 3's fixtures pass in the window, as each `runbook_test.yml` says |
| 3q4 | #786 | 3 | `rebuild/p3-done-when-csp` | 3q3 | merged | 3.1, phase 3's Done when: the window's policy, as the page got it, has no `'unsafe-eval'` |
| 3q5 | #787 | 3 | `rebuild/p3-done-when` | 3q4 | merged | 3.8, phase 3's Done when: a secret typed into AwsAuth is in no message the page gets, recorded where its preload gets it |
| 3y1 | #788 | 3 | `rebuild/fix-asset-scheme-early` | `rebuild/main` | merged | fix (users hit it too): main handles `runbook-asset:` before the page loads, as Electron gives a frame no loader for a scheme handled after it commits; runbook-assets.spec.ts's three load flakes |
| 3y2 | #789 | 3 | `rebuild/fix-e2e-start-gate` | `rebuild/main` | merged | fix (e2e): `e2e/start-gate.mjs` holds `app.whenReady()` until the fixture reads main's output, so a line main writes at start (saved-sessions.spec.ts's database warning) is never lost |
| 4c1 | #790 | 4 | `rebuild/p4-script-task` | 3q5 | merged | refactor: a script task's pieces (`scriptProps`, `runScript`, `scriptInstruction`, ...) move from Command into `packages/core/src/domain/exec/scriptTask.ts`, and its fake bash into `test-utils/TestBash.ts`, so Check and Finish declare from them |
| 4c2 | #791 | 4 | `rebuild/p4-task-labels` | 4c1 | merged | contract change: `TaskBlock.labels` (`{ run, running }`), a task's own words for its run, sent in `DocumentBlock.labels` and drawn by the frame; Template's Generate and Finish use it too |
| 4c3 | #792 | 4 | `rebuild/p4-check-outputs-testdata` | 4c2 | merged | testdata's two Checks that write outputs declare them (decision 8): script-env's `print-title`, openclaw's `check-root-hcl` |
| 4c4 | #793 | 4 | `rebuild/p4-check` | 4c3 | merged | 4.1: `<Check>` (task) on the script task, with `warnMessage`, labels Check and Checking, its docs page, testdata, and `e2e/check.spec.ts`; `declared-outputs.test.ts` covers Check |
| 4b1 | #794 | 4 | `rebuild/p4-shown-props-contract` | 4c4 | merged | contract change: a form, task or credential block names the props its view only shows (`ShownProps<P, S>`); the parser waits for nothing they read |
| 4b2 | #795 | 4 | `rebuild/p4-shown-props-engine` | 4b1 | merged | the engine sends the props a block only shows, picked and filled, and `ViewPropsOf` types a view by them |
| 4b3 | #796 | 4 | `rebuild/p4-form-folders` | 4b2 | merged | contract change: a form's folders (`FormBlock.folders`), which the engine lists after trust, contained and bounded, one listing per form at a time; `FoldersChanged` names the block only |
| 4b4 | #797 | 4 | `rebuild/p4-form-own-view` | 4b3 | merged | the frame draws a form's own view above its fields and actions |
| 4b5 | #798 | 4 | `rebuild/p4-dir-picker-contract` | 4b4 | merged | 4.1: `<DirPicker>`'s contract: one required `path` field, published as `PATH`, rooted in `rootDir` or a repository; the path refused if absolute or with a `..` part |
| 4b6 | #799 | 4 | `rebuild/p4-dir-picker-testdata` | 4b5 | merged | DirPicker's testdata, through `runbooks test` |
| 4b7 | #800 | 4 | `rebuild/p4-dir-picker-docs` | 4b6 | merged | DirPicker's docs page |
| 4b8 | #801 | 4 | `rebuild/p4-dir-picker-e2e` | 4b7 | merged | DirPicker in the window, end to end |
| 4b9 | #802 | 4 | `rebuild/p4-dir-picker` | 4b8 | merged | DirPicker's view: today's cascading folder dropdowns |
| 4b10 | #803 | 4 | `rebuild/p4-dir-picker-windows-up` | 4b9 | merged | DirPicker refuses a path part Windows reads as `..`, such as `.. `, in `path` and `rootDir` |
| 4a1 | #804 | 4 | `rebuild/p4-shared-prop-once` | 4b10 | merged | the parser reports a refused prop once when its block has its own of a shared prop |
| 4a2 | #805 | 4 | `rebuild/p4-display-description-warning` | 4a1 | merged | a display block without a description of its own warns that it ignores one |
| 4a3 | #806 | 4 | `rebuild/p4-page-contract` | 4a2 | merged | contract change: a display block may be a page of the runbook, named by its noun (`DisplayBlock.page`) |
| 4a4 | #807 | 4 | `rebuild/p4-page-parser` | 4a3 | merged | the parser refuses a page written inside a block, an element, a quote or a list (`nestedPage`) |
| 4a5 | #808 | 4 | `rebuild/p4-page-engine` | 4a4 | merged | the window gets each page of the runbook, a misconfigured one too, with its noun |
| 4a6 | #809 | 4 | `rebuild/p4-misconfigured-display-children` | 4a5 | merged | a misconfigured display block shows what is written inside it, under its errors |
| 4a7 | #810 | 4 | `rebuild/p4-pager` | 4a6 | merged | the window shows a runbook's pages one at a time, with a bar, Contents and links to the next |
| 4a8 | #811 | 4 | `rebuild/p4-page-links` | 4a7 | merged | a link to a block or a fragment on a hidden page, and an agent's request for one, show its page first |
| 4a9 | #812 | 4 | `rebuild/p4-chapter-block` | 4a8 | merged | 4.1: `<Chapter>` (display), a page of the runbook whose content is written inside it |
| 4a10 | #813 | 4 | `rebuild/p4-chapter-docs` | 4a9 | merged | Chapter's docs and testdata (its `verify` a Check, as today's demo) |
| 4a11 | #814 | 4 | `rebuild/p4-chapter` | 4a10 | merged | Chapter in the window, end to end, with the old app's chapter checks ported |
| 4e1 | #815 | 4 | `rebuild/p4-finishes-session` | `rebuild/main` | merged | contract change: a task's first clean success can finish the session, and the engine logs and shows it |
| 4e2 | #816 | 4 | `rebuild/p4-finished-session-store` | 4e1 | merged | the store saves that a session finished, and the runbook's next open starts a new one, told when |
| 4e3 | #817 | 4 | `rebuild/p4-finish-step-mark` | 4e2 | merged | the window marks a step whose run finishes the session done only after a clean success |
| 4e4 | #818 | 4 | `rebuild/p4-own-form-false` | 4e3 | merged | contract change: a task's markdown children can take no form of their own (`ownForm: false`) |
| 4e5 | #819 | 4 | `rebuild/p4-own-view-in-place` | 4e4 | merged | a form's or a task's own view takes the place of its markdown children, with its class's default below |
| 4e6 | #820 | 4 | `rebuild/p4-finish-block` | 4e5 | merged | Finish, a script task whose final check is optional (phase 4) |
| 4e7 | #821 | 4 | `rebuild/p4-finish-docs` | 4e6 | merged | Finish's docs page (phase 4) |
| 4e8 | #822 | 4 | `rebuild/p4-finish-e2e` | 4e7 | merged | test: Finish in the window, end to end (phase 4) |
| 4e9 | #823 | 4 | `rebuild/p4-finish-view` | 4e8 | merged | Finish's view: its next steps and success message once it passes, with today's confetti (phase 4) |
| 4e10 | #824 | 4 | `rebuild/p4-required-title` | 4e9 | merged | contract change: one schema for a block's required title (`requiredTitle`) |
| 4e11 | #825 | 4 | `rebuild/p4-finish-title` | 4e10 | merged | Finish requires a title, as today's default one is gone |
| 4r1 | #827 | 4 | `rebuild/p4-aws-auth-title` | 4e11 | merged | AwsAuth requires a title, as today's default one is gone |
| 4r2 | #828 | 4 | `rebuild/p4-dir-picker-title` | 4r1 | merged | DirPicker requires a title, as today's default one is gone |
| 4r3 | #829 | 4 | `rebuild/p4-required-title-patches` | 4r2 | merged | the requiredTitle behaviour change, and the patches it needs |
| 4i1 | #830 | 4 | `rebuild/p4-git-clone-standin` | 4r3 | merged | GitClone stands in for the test schema without push, as the block will be |
| 4i2 | #831 | 4 | `rebuild/p4-git-clone` | 4i1 | merged | GitClone, a task that clones a repository into the working folder or uses a checkout there (phase 4) |
| 4i3 | #832 | 4 | `rebuild/p4-git-clone-docs` | 4i2 | merged | GitClone's docs page (phase 4) |
| 4i4 | #833 | 4 | `rebuild/p4-git-clone-e2e` | 4i3 | merged | test: GitClone in the window, end to end (phase 4) |
| 4k1 | #835 | 4 | `rebuild/p4-only-shows` | 4i4 | merged | fix: what a credential block's own title reads holds up no sign-in, as for every block |
| 4k2 | #836 | 4 | `rebuild/p4-google-auth` | 4k1 | merged | GoogleAuth's contract: its props, its request for the google provider, identity outputs and instruction (phase 4) |
| 4k3 | #837 | 4 | `rebuild/p4-google-auth-fake` | 4k2 | merged | GoogleAuth against a fake Google provider: detection, sign-in, filling, and its own title (phase 4) |
| 4k4 | #838 | 4 | `rebuild/p4-google-auth-testdata` | `rebuild/main` | merged | GoogleAuth's testdata through runbooks test, with the fake Google provider (phase 4) |
| 4k5 | #839 | 4 | `rebuild/p4-google-auth-docs` | 4k4 | merged | GoogleAuth's docs page: Filling, "A source must run", workload identity federation, and what changed (phase 4) |
| 4k6 | #840 | 4 | `rebuild/p4-google-auth-e2e` | 4k5 | merged | test: GoogleAuth in the window, end to end (phase 4) |
| 4d1 | #841 | 4 | `rebuild/p4-iframe` | 4k6 | merged | add Iframe, a web page shown in the runbook, as a display block (phase 4) |
| 4d2 | #842 | 4 | `rebuild/p4-iframe-testdata` | 4d1 | merged | Iframe's testdata, and runbooks test on it |
| 4d3 | #843 | 4 | `rebuild/p4-iframe-docs` | 4d2 | merged | Iframe's docs page, with what this version does not do yet |
| 4d4 | #844 | 4 | `rebuild/p4-iframe-e2e` | 4d3 | merged | Iframe end to end in the window, with the old app's checks it can keep |
| 4d5 | #845 | 4 | `rebuild/p4-embed-guests` | 4d4 | merged | a view's embedded pages run in vetted, hardened webview guests (request R-embed) |
| 4d6 | #846 | 4 | `rebuild/p4-iframe-docs-guests` | 4d5 | merged | Iframe's docs say a site's page loads, and what its guest can't do |
| 4d7 | #847 | 4 | `rebuild/p4-view-asset-url` | 4d6 | merged | a view gets the URL of a file in its runbook's assets/, so Iframe shows a local page (request R-asset) |
| 4d8 | #848 | 4 | `rebuild/p4-chooser` | 4d7 | merged | contract change: a chooser, one tag for blocks of different classes that the props as written pick between (row 4d2, R-class) |
| 4d9 | #849 | 4 | `rebuild/p4-field-set-by-view` | 4d8 | merged | contract change: a form's field may be set only by the block's own view, never by an agent (`Field.setBy: "view"`, row 4d2) |
| 4d10 | #850 | 4 | `rebuild/p4-view-values` | 4d9 | merged | contract change: a display block's or a form's view may be sent the values of the forms it reads, a sensitive one `<redacted>` (`viewValues`, row 4d2, R-values) |
| 4d11 | #851 | 4 | `rebuild/p4-embed-relay` | 4d10 | merged | a local page's webview guest gets a relay to its block's view as its preload, and a site's gets none (row 4d2, R-embed's relay) |
| 4d12 | #852 | 4 | `rebuild/p4-iframe-outputs` | 4d11 | merged | an Iframe with outputs is a form whose local page sets them through the relay, submitted once the page set each (row 4d2) |
| 4d13 | #853 | 4 | `rebuild/p4-iframe-docs-exchange` | 4d12 | merged | Iframe's docs say how a local page exchanges values with the runbook, and what today's app does differently (row 4d2) |
| 4f1 | #854 | 4 | `rebuild/p4-prerequisites` | 4d13 | merged | Prerequisites' contract: its tool list's YAML, the outputs it declares, and the commands it runs (phase 4) |
| 4f2 | #855 | 4 | `rebuild/p4-prerequisites-results` | 4f1 | merged | what a Prerequisites check found of each tool, how the check went, its log and its outputs (phase 4) |
| 4f3 | #856 | 4 | `rebuild/p4-prerequisites-task` | 4f2 | merged | <Prerequisites> (task): its run checks named tools, not a script; waits for and holds an exclusive task; `anyOf` (phase 4) |
| 4f4 | #857 | 4 | `rebuild/p4-prerequisites-view` | 4f3 | merged | Prerequisites' view: its tools and the command it runs for each, shown before trust, and how the check stands (phase 4) |
| 4f5 | #858 | 4 | `rebuild/p4-prerequisites-docs` | 4f4 | merged | Prerequisites' docs page: the tool list, what the check runs, the PATH it looks on, and what changed (phase 4) |
| 4t1 | #859 | 4 | `rebuild/p4-r14-spawn-scope` | 4f5 | merged | a cancelled or timed-out git, CLI or script leaves no process running |
| 4t2 | #860 | 4 | `rebuild/p4-r14-git-config-commands` | `rebuild/main` | merged | git in a checkout runs no hook or command its own config names |
| 4t3 | #861 | 4 | `rebuild/p4-r14-windows-up-paths` | 4t2 | merged | rendered files and manifests refuse paths Windows reads as up |
| 4t4 | #862 | 4 | `rebuild/p4-r14-chained-sign-in` | 4t3 | merged | a sign-in reading a login's or form's outputs starts once done |
| 4t5 | #863 | 4 | `rebuild/p4-r14-form-latest-submit` | 4t4 | merged | a sign-in reads a form's outputs as of the form's latest Submit |
| 4t6 | #864 | 4 | `rebuild/p4-r14-remote-clone-bounds` | 4t5 | merged | a remote runbook's clone is bounded in time, size and error text |
| 4t7 | #865 | 4 | `rebuild/p4-r14-plugin-error-text` | 4t6 | merged | a plugin's protocol error never quotes what the plugin sent |
| 4t8 | #866 | 4 | `rebuild/p4-r14-mcp-listener-files` | 4t7 | merged | the MCP listener's files name the address it is bound to |
| 4t9 | #867 | 4 | `rebuild/p4-r14-sensitive-number` | 4t8 | merged | a sensitive number field reads typed text as a number box does |
| 4t10 | #868 | 4 | `rebuild/p4-r14-ci-on-rebuild-main` | 4t9 | merged | CI runs on every push to rebuild/main |
| 4t11 | #869 | 4 | `rebuild/p4-r14-git-clone-checkout-config` | 4t10 | merged | GitClone's local checkout runs git with no command the checkout's own config names |
| 4t12 | #870 | 4 | `rebuild/p4-r14-inline-code` | 4t11 | merged | GitClone's sparse folder and DirPicker's root reach markdown through inlineCode |
| 4t13 | #871 | 4 | `rebuild/p4-r14-view-values-proto` | 4t12 | merged | a view gets a form's field named __proto__ as a value like any other |
| 4s1 | #872 | 4 | `rebuild/p4-look-kit` | 4t13 | merged | the window and the blocks' views draw with today's UI kit and theme |
| 4s2 | #873 | 4 | `rebuild/p4-look-harness` | 4s1 | merged | `just look` shows a runbook in today's app and the rebuilt app, side by side |
| 4s3 | #874 | 4 | `rebuild/p4-look-harness-names` | 4s2 | merged | `just look` names a runbook it can't find, and skips a chapter not shown |
| 4s4 | #875 | 4 | `rebuild/p4-look-window` | 4s3 | merged | the window opens on today's cream page, the runbook in today's card, and its header, welcome and trust banner as today's |
| 4s5 | #876 | 4 | `rebuild/p4-look-harness-press` | 4s4 | merged | `just look` can press a block's buttons in both apps before it screenshots |
| 4s6 | #877 | 4 | `rebuild/p4-look-harness-tall` | 4s5 | merged | `just look` shows a block taller than the window whole |
| 4s7 | #878 | 4 | `rebuild/p4-look-lists-chapter-bar` | 4s6 | merged | github-markdown.css draws the runbook's prose, as today's, and a list's entries still sit under their count |
| 4s8 | #879 | 4 | `rebuild/p4-look-frame` | 4s7 | merged | blocks sit in today's tinted cards, with a status icon column, coloured status, today's buttons and its waiting warning |
| 4s9 | #880 | 4 | `rebuild/p4-look-chapters` | 4s8 | merged | the chapter bar, Contents and the chapter links look as today's |
| 4s10 | #881 | 4 | `rebuild/p4-look-forms` | 4s9 | merged | forms and the sign-in view draw today's fields, buttons, chips and amber tabs, in light and dark |
| 4s11 | #882 | 4 | `rebuild/p4-look-admonition` | 4s10 | merged | an Admonition looks as today's: its type's icon, the theme's colours in light and dark, and its markdown spaced as today's |
| 4s12 | #883 | 4 | `rebuild/p4-look-aws-auth` | 4s11 | merged | AwsAuth's found login, signed-in card and warnings look as today's |
| 4s13 | #884 | 4 | `rebuild/p4-look-dir-picker` | 4s12 | merged | DirPicker's dropdowns and Path caption draw in today's classes and the theme's colours, in light and dark |
| 4s14 | #885 | 4 | `rebuild/p4-look-finish` | 4s13 | merged | Finish says "You finished this runbook!" in today's green, its next steps as today's |
| 4s15 | #886 | 4 | `rebuild/p4-look-command` | 4s14 | merged | a Command's own form sits in its column as today's, and a list's Add sits level with its box |
| 4s16 | #887 | 4 | `rebuild/p4-look-iframe` | 4s15 | merged | an Iframe looks as today's: the theme's colours in light and dark, a globe or file icon, and icon buttons to reload and open |
| 4s17 | #888 | 4 | `rebuild/p4-look-iframe-height` | 4s16 | merged | fix: the Iframe row's loaded page shows at its height, not about 150 px |
| 4s18 | #889 | 4 | `rebuild/p4-look-harness-two-names` | 4s17 | merged | `just look` can press a button the two apps name differently |
| 4s19 | #890 | 4 | `rebuild/p4-look-prerequisites` | 4s18 | merged | Prerequisites' line and tool list look as today's: small bold type, blue while it runs, and the theme's colours in light and dark |
| 4s20 | #891 | 4 | `rebuild/p4-look-auth-optional` | 4s19 | merged | GoogleAuth's and AwsAuth's sign-in mark an optional field and offer Check again above the tabs, as today's |
| 4s21 | #892 | 4 | `rebuild/p4-look-folded-sections` | 4s20 | merged | GitClone's Additional Settings folds behind today's small chevron toggle, not a large heading |
| 4g1 | #893 | 4 | `rebuild/p4-template-renderer` | 4s21 | merged | give the engine a template renderer, over the binary each entry point names |
| 4g2 | #894 | 4 | `rebuild/p4-template-no-hooks` | 4g1 | merged | never run a template's hooks in the cold render |
| 4g3 | #895 | 4 | `rebuild/p4-template-deps-inside` | 4g2 | merged | keep every file a template's dependencies write inside its output folder |
| 4g4 | #896 | 4 | `rebuild/p4-template-values-data` | 4g3 | merged | give a template every value as data, never as a template |
| 4g5 | #897 | 4 | `rebuild/p4-template-no-timing` | 4g4 | merged | keep the cold render's timing off stdout, which runbooks mcp speaks on |
| 4g6 | #898 | 4 | `rebuild/p4-template-url-allowlist` | 4g5 | merged | refuse every template-url the boilerplate CLI may fetch, by an allow-list of local paths |
| 4g7 | #899 | 4 | `rebuild/p4-template-url-inside` | 4g6 | merged | refuse a template-url outside the template's folder, which Runbooks didn't read |
| 4g8 | #900 | 4 | `rebuild/p4-template-names` | 4g7 | merged | fill every file's and folder's name as the boilerplate CLI will, and refuse one that leaves the output folder |
| 4g9 | #901 | 4 | `rebuild/p4-template-block` | 4g8 | merged | <Template>, a task whose form is a boilerplate template's variables and whose run is Generate |
| 4g10 | #902 | 4 | `rebuild/p4-template-docs` | 4g9 | merged | <Template>'s docs say which template-urls and names render |
| 4g11 | #903 | 4 | `rebuild/p4-template-redaction` | 4g10 | merged | <Template> redacts each value it reads from a failed render's reason |
| L904 | #904 | 4 | `rebuild/p4-lead-prereq-probe-marker` | 4g11 | merged | Prerequisites' real-bash test can tell when a shell ran a version argument |
| L905 | #905 | 4 | `rebuild/p4-lead-stays-inside-dot-up` | L904 | merged | staysInside's tests refuse a `..` after a `.` or empty part |
| L906 | #906 | 4 | `rebuild/p4-lead-look-cap-note` | L905 | merged | the look harness's index.html says which shots the window's 12,000 px cap cut |
| L907 | #907 | 4 | `rebuild/p4-lead-frame-status-tests` | L906 | merged | the frame's tests pin each status's tint attributes and head icon |
| L908 | #908 | 4 | `rebuild/p4-lead-look-press-errors` | L907 | merged | a look press that can't be pressed fails naming the press and what it expected |
| L909 | #909 | 4 | `rebuild/p4-lead-contents-no-style` | L908 | merged | a pages test opens Contents and checks no <style> element was added |
| L910 | #910 | 4 | `rebuild/p4-lead-dir-picker-caption-test` | L909 | merged | DirPicker's caption test reads what the caption says, not a class it lacks |
| L911 | #911 | 4 | `rebuild/p4-lead-template-url-redacted` | `rebuild/main` | merged | a template-url refusal quotes no userinfo and no query value |
| L912 | #912 | 4 | `rebuild/p4-lead-engine-boilerplate-cli-test` | L911 | merged | a test shows the app's engine renders with the boilerplate CLI it is given |
| L913 | #913 | 4 | `rebuild/p4-lead-boilerplate-missing-remedy` | L912 | merged | a missing boilerplate CLI's failure says what its user can do |
| L914 | #914 | 4 | `rebuild/p4-lead-dependency-hooks-test` | L913 | merged | a test shows the cold render runs no local dependency's hooks |
| L915 | #915 | 4 | `rebuild/p4-lead-for-each-tests` | L914 | merged | tests show each for_each and for_each_reference item renders, or is refused for leaving |
| L916 | #916 | 4 | `rebuild/p4-lead-output-folder-empty` | L915 | merged | the cold render refuses an output folder that is not empty |
| L917 | #917 | 4 | `rebuild/p4-lead-template-link-test` | L916 | merged | a test shows Template writes no symbolic link the template rendered |
| L918 | #918 | 4 | `rebuild/p4-lead-values-shell-include-test` | L917 | merged | shell and include values render as typed and run nothing, and no unit test pins the escape |
| L920 | #920 | 4 | `rebuild/p4-lead-git-ssh-over-repo-ssh-command` | L918 | merged | git uses GIT_SSH, a wrapper, not the checkout's core.sshCommand |
| L921 | #921 | 4 | `rebuild/p4-lead-push-no-local-remote` | L920 | merged | a push reaches no repository on this machine and no submodule |
| L922 | #922 | 4 | `rebuild/p4-lead-submodule-config-overrides` | L921 | merged | no git runs a filter or command a submodule's own config names |
| L923 | #923 | 4 | `rebuild/p4-lead-plugin-stopped-stderr` | L922 | merged | a credential plugin that stops says what it last wrote to stderr |
| L924 | #924 | 4 | `rebuild/p4-lead-plugin-version-quoted` | L923 | merged | a plugin's odd protocol version reads as "another version" |
| L925 | #925 | 4 | `rebuild/p4-lead-plugin-raw-kind-secret` | L924 | merged | an error kind holding a known secret is not shown |
| L926 | #926 | 4 | `rebuild/p4-lead-clone-max-files` | L925 | merged | a clone of many small files stops at 100,000 entries |
| L927 | #927 | 4 | `rebuild/p4-lead-ref-lookup-deadline` | L926 | merged | a ref lookup gives up on a silent remote after a minute |
| L928 | #928 | 4 | `rebuild/p4-lead-clone-poll-test` | L927 | merged | a test pins the clone's size measure to one each second |
| L929 | #929 | 4 | `rebuild/p4-lead-plugin-stderr-secret-cut` | L928 | merged | a stopped plugin's quote shows no part of a secret it knows |
| L930 | #930 | 4 | `rebuild/p4-lead-gitlink-populated` | L929 | merged | git runs in a clone that holds an empty nested repository |
| L994 | #994 | 4 | `rebuild/p4-lead-gitlink-conflict-count` | `rebuild/main` | merged | a gitlink in a merge conflict counts once toward MAX_GITLINKS, tested |
| L995 | #995 | 4 | `rebuild/p4-lead-gitlink-no-git-no-spawn` | L994 | merged | no git runs to ask about a gitlink with no .git |
| L996 | #996 | 4 | `rebuild/p4-lead-gitlink-pool` | L995 | merged | gitSpawnEnvIn reads a level's gitlinks 16 at once |
| 4u | #931 | 4 | `rebuild/p4-lead-git-folder-links` | L996 | merged | refuse a write a link leads into a repository's .git (row 4u) |
| L932 | #932 | 4 | `rebuild/p4-lead-url-redaction-cases` | 4u | merged | a template-url refusal's redaction, with a `@` in the password or the query |
| L933 | #933 | 4 | `rebuild/p4-lead-clone-link-folder-case` | L932 | merged | a clone's measure counts a link to a folder as itself, tested |
| L934 | #934 | 4 | `rebuild/p4-lead-clone-entries-cleanup` | L933 | merged | the 100,000-entry clone test removes its own files |
| L935 | #935 | 4 | `rebuild/p4-lead-stderr-cut-no-newline` | L934 | merged | a cut standard error with no line break is quoted not at all, tested |
| 4l1 | #937 | 4 | `rebuild/p4-fake-oneof-token` | L935 | merged | the fake credential provider reads a token from the filled field of a oneOf group |
| 4l2 | #938 | 4 | `rebuild/p4-auth-view-oneof-labels` | 4l1 | merged | the auth view names each field of a oneOf group by its label |
| 4l3 | #939 | 4 | `rebuild/p4-auth-view-role-scope` | 4l2 | merged | the auth view names a role a login lacks with its scope |
| 4l4 | #940 | 4 | `rebuild/p4-azure-auth` | 4l3 | merged | AzureAuth's contract: its props, its request for the azure provider, identity outputs and instruction |
| 4l5 | #941 | 4 | `rebuild/p4-azure-auth-fake` | 4l4 | merged | AzureAuth against the fake Azure provider: sign-in, detection, filling, targets |
| 4l6 | #942 | 4 | `rebuild/p4-azure-auth-testdata` | 4l5 | merged | AzureAuth's testdata through runbooks test, against the fake Azure provider |
| 4l7 | #943 | 4 | `rebuild/p4-azure-auth-docs` | 4l6 | merged | AzureAuth's docs page: Filling, "A source must run", identity outputs, and what changed |
| 4l8 | #944 | 4 | `rebuild/p4-azure-auth-e2e` | 4l7 | merged | AzureAuth in the window, end to end, against the fake Azure provider |
| 4l9 | #945 | 4 | `rebuild/p4-azure-auth-title-count` | 4l8 | merged | the baseline's required-title change counts AzureAuth |
| 4q1 | #946 | 4 | `rebuild/p4-show-condition-contract` | 4l9 | merged | a show condition in the block contract |
| 4q2 | #947 | 4 | `rebuild/p4-show-condition-parser` | 4q1 | merged | the parser reads show conditions, checked with no wait |
| 4q3 | #948 | 4 | `rebuild/p4-show-condition-engine` | 4q2 | merged | the engine hides a block while its show condition doesn't hold |
| 4q4 | #949 | 4 | `rebuild/p4-summary-hidden` | 4q3 | merged | a block's summary says by id whether it is hidden |
| 4q5 | #950 | 4 | `rebuild/p4-test-cli-hidden` | 4q4 | merged | runbooks test runs no hidden task, and says why it is hidden |
| 4q6 | #951 | 4 | `rebuild/p4-window-hidden` | 4q5 | merged | the window hides a block while the engine does, and says its condition in instruction mode |
| 4q7 | #952 | 4 | `rebuild/p4-show-when` | 4q6 | merged | ShowWhen, a display block that shows its content by another block's output |
| 4q8 | #953 | 4 | `rebuild/p4-window-reread-on-hide` | 4q7 | merged | the window reads a block again when it hides or shows |
| 4q9 | #954 | 4 | `rebuild/p4-show-when-e2e` | 4q8 | merged | ShowWhen and showWhenBlock in the window, end to end, and on the task docs |
| 4q10 | #955 | 4 | `rebuild/p4-drop-old-show-when` | 4q9 | merged | drop the core's unused copy of today's showWhenBlock module |
| L956 | #956 | 4 | `rebuild/p4-lead-no-cross-block-imports` | 4q10 | merged | a block's folder loads no other block's folder, checked |
| L957 | #957 | 4 | `rebuild/p4-lead-cross-block-type-imports` | L956 | merged | the cross-block check refuses a type imported from another block |
| L958 | #958 | 4 | `rebuild/p4-azure-auth-no-ambient-oidc` | L957 | merged | no run gets a federated Azure token from the machine's environment |
| L959 | #959 | 4 | `rebuild/p4-lead-dangling-link-into-git` | L958 | merged | a dangling link into .git is refused, its links followed as the kernel follows them |
| L960 | #960 | 4 | `rebuild/p4-show-when-docs-changes` | L959 | merged | ShowWhen's docs name three more changes from earlier versions |
| L961 | #961 | 4 | `rebuild/p4-show-condition-error-at-output` | L960 | merged | a show condition's error lands at the prop that reads the output |
| L962 | #962 | 4 | `rebuild/p4-test-cli-hidden-more-tests` | L961 | merged | runbooks test's hidden steps: three more tests |
| L963 | #963 | 4 | `rebuild/p4-show-condition-naming-linear` | L962 | merged | finding the prop that names a show condition's block is linear in its text |
| 4j1 | #964 | 4 | `rebuild/p4-baseline-pr-blocks-name-repository` | L963 | merged | baseline: the pull request blocks in the fixtures name their repository |
| 4j2 | #965 | 4 | `rebuild/p4-lead-fake-canonical-path-kernel-walk` | 4j1 | merged | the test FileSystem's canonicalPath walks links as the kernel does, and fails on a cycle |
| 4j3 | #966 | 4 | `rebuild/p4-engine-git-clients-entry-points` | 4j2 | merged | give the engine git and the GitHub and GitLab clients, at both entry points |
| 4j4 | #967 | 4 | `rebuild/p4-push-deadline-silent-remote` | 4j3 | merged | a push stops after 10 minutes |
| 4j5 | #968 | 4 | `rebuild/p4-contract-task-labels-from-props` | 4j4 | merged | contract change: a task's words for its run may come from its props |
| 4j6 | #969 | 4 | `rebuild/p4-pr-domain-no-node-path` | 4j5 | merged | the domain's pull request steps load no node:path, so a block can run them |
| 4j7 | #970 | 4 | `rebuild/p4-required-message-names-label` | 4j6 | merged | a required field's message names the field by its label |
| 4j8 | #971 | 4 | `rebuild/p4-contract-multiline-field` | 4j7 | merged | contract change: a string field may be multiline, drawn as a box of several lines |
| L936 | #936 | 4 | `rebuild/ci-concurrency` | `rebuild/main` | merged | a pull request's newer head cancels the CI run of the one before |
| 4j9 | #972 | 4 | `rebuild/p4-git-pull-request-block` | `rebuild/main` | ready | <GitPullRequest> (task): commit, push and open a pull or merge request from a named repository |
| 4j10 | #973 | 4 | `rebuild/p4-pr-aliases` | 4j9 | ready | GitHubPullRequest and GitLabMergeRequest: GitPullRequest with its provider locked (row 4n) |
| 4j11 | #974 | 4 | `rebuild/p4-git-pull-request-docs` | 4j10 | ready | GitPullRequest's docs page, with its aliases and what changed |
| 4j12 | #975 | 4 | `rebuild/p4-git-pull-request-e2e` | 4j11 | ready | e2e/git-pull-request.spec.ts: GitPullRequest opens a pull request in the window, and adds a commit to it |
| 4j13 | #976 | 4 | `rebuild/p4-pr-description-multiline` | 4j12 | ready | GitPullRequest's description is a box of several lines |
| 4j14 | #977 | 4 | `rebuild/p4-pr-docs-show-when-block` | 4j13 | ready | GitPullRequest's docs list showWhenBlock, which it takes as every task does |
| 4j15 | #978 | 4 | `rebuild/p4-pr-templated-branch-name` | 4j14 | ready | a prefilledBranchName that reads other values is the form's to refuse, not git's |
| 4m1 | #979 | 4 | `rebuild/p4-device-flow-answers` | 4j15 | ready | a device flow's refusal and expiry are answers, not errors (API audit B2) |
| 4m2 | #980 | 4 | `rebuild/p4-github-endpoints-apart` | 4m1 | ready | the GitHub client names a host's web origin and API base apart (API audit B5) |
| 4m3 | #981 | 4 | `rebuild/p4-in-process-providers` | 4m2 | ready | an entry point serves a credential provider in process beside its plugins (lead's R1 for GitAuth) |
| 4m4 | #982 | 4 | `rebuild/p4-engine-git-credential` | 4m3 | ready | the engine hands a task the git credential its gitAuthId names (lead's R2 for GitAuth) |
| 4m5 | #983 | 4 | `rebuild/p4-gitlab-client-resolver` | 4m4 | ready | the GitLab client reaches an instance through a resolver a test can replace |
| 4m6 | #984 | 4 | `rebuild/p4-git-auth-vocabulary` | 4m5 | ready | GitAuth's request vocabulary, shared by the block and its provider |
| 4m7 | #985 | 4 | `rebuild/p4-lone-target-chosen` | 4m6 | ready | the engine chooses a before-sign-in level's lone target itself (lead's R3 for GitAuth) |
| 4m8 | #986 | 4 | `rebuild/p4-contract-suite-no-pin-mismatch` | 4m7 | ready | the contract suite takes a provider with no pinMismatch scenario (lead's R4 for GitAuth) |
| 4m9 | #987 | 4 | `rebuild/p4-git-auth-block` | 4m8 | ready | GitAuth's contract, with GitHubAuth and GitLabAuth as aliases (rows 4m, 4n) |
| 4m10 | #988 | 4 | `rebuild/p4-git-provider-in-process` | 4m9 | ready | GitAuth's in-process git provider, checked by the contract suite over stand-ins |
| 4m11 | #989 | 4 | `rebuild/p4-entry-points-git-provider` | 4m10 | ready | the app, runbooks test and runbooks mcp serve GitAuth's git provider in process |
| 4m12 | #990 | 4 | `rebuild/p4-git-auth-filled-host` | 4m11 | ready | GitAuth checks a host or instance URL its props fill once filled |
| 4m13 | #991 | 4 | `rebuild/p4-git-login-naming` | 4m12 | ready | the git provider names a login its host names nobody for by where its token came from |
| 4m14 | #992 | 4 | `rebuild/p4-git-auth-docs` | 4m13 | ready | GitAuth's docs page |
| 4m15 | #993 | 4 | `rebuild/p4-git-auth-e2e` | 4m14 | ready | GitAuth's e2e spec |
| 4x1 | #997 | 4 | `rebuild/p4-lead-embedded-repos-doc` | 4m15 | ready | detectEmbeddedRepos' doc comment sits on detectEmbeddedRepos |
| 4x2 | #998 | 4 | `rebuild/p4-lead-resolve-clone-paths-gone` | 4x1 | ready | resolveClonePaths is gone |
| 4x3 | #999 | 4 | `rebuild/p4-lead-git-auth-is-template` | 4x2 | ready | GitAuth tells a prop that reads a value as core does |
| 4j2a | #1000 | 4 | `rebuild/p4-pr-docs-values` | 4x3 | ready | GitPullRequest's docs: values in the title and description, when an empty Branch Name opens another request, and the files disclosure that went |
| 4j2b | #1001 | 4 | `rebuild/p4-pr-run-again-message` | 4j2a | ready | a run with nothing new under a new branch says to run the block again, not to use Git Push |
| 4j2c | #1002 | 4 | `rebuild/p4-pr-e2e-loopback` | 4j2b | ready | e2e/git-pull-request.spec.ts: the stand-in on 127.0.0.1 only, the GitLab test's git isolated, and the token looked for everywhere |
| 4j2d | #1003 | 4 | `rebuild/p4-git-client-branch-queries` | 4j2c | ready | GitClient asks git for origin's default branch and whether a local branch exists |
| 4j2e | #1004 | 4 | `rebuild/p4-pr-queries-through-git-client` | 4j2d | ready | GitPullRequest asks git about its repository through GitClient, so no git it runs gets the run's token |
| 4j2f | #1005 | 4 | `rebuild/p4-pr-422-and-base-tests` | 4j2e | ready | GitPullRequest's tests: another 422 fails the run, and a bad base branch is refused |
| 4j2g | #1006 | 4 | `rebuild/p4-pr-other-provider-login` | 4j2f | ready | GitPullRequest refuses a login gitAuthId names for another provider, not falling back to the run's token |
| 4x4 | #1007 | 4 | `rebuild/p4-lead-resolve-head-no-diagnostic` | 4j2g | ready | resolveHead reads an unborn HEAD with no diagnostic turned off |
| 4x5 | #1008 | 4 | `rebuild/p4-lead-clone-template-docs` | 4x4 | ready | GitClone's and Template's docs no longer say what isn't so |
| 4z1 | #1026 | 4 | `rebuild/p4-git-auth-two-blocks-test` | 4x5 | ready | a task gets the git credential of the block it names, of two (review of #982) |
| 4z2 | #1027 | 4 | `rebuild/p4-git-auth-glab-http` | 4z1 | ready | glab's token goes over plain http only where glab itself uses http (review of #988) |
| 4z3 | #1028 | 4 | `rebuild/p4-git-auth-poll-floor` | 4z2 | ready | the device flow polls no faster than every 5 seconds, and waits 15 minutes at most (review of #988) |
| 4z4 | #1029 | 4 | `rebuild/p4-git-auth-quoted-answer` | 4z3 | ready | a host's answer reaches the person only without the token it was sent (review of #988) |
| 4z5 | #1030 | 4 | `rebuild/p4-git-auth-github-variable-name` | 4z4 | ready | a test that a GitHub variable's login is named by its variable (review of #991, N1) |
| 4z6 | #1031 | 4 | `rebuild/p4-contract-pin-requirement-cases` | 4z5 | ready | the contract suite's pin and requirement cases are account cases, registered only when given (review of #986, R4) |
| 4z7 | #1032 | 4 | `rebuild/p4-github-empty-access-token-test` | 4z6 | ready | a test that an empty access_token is no device flow grant (review of #979, B2b) |
| 4z8 | #1033 | 4 | `rebuild/p4-git-auth-docs-changes` | 4z7 | ready | GitAuth's docs list the configuration errors, expiry, env_prefix and GitClone changes (review of #992) |
| 4z9 | #1034 | 4 | `rebuild/p4-git-auth-default-tab` | 4z8 | ready | a defaultTab that names no method is a configuration error (review of #987) |
| 4z10 | #1035 | 4 | `rebuild/p4-git-auth-detect-no-leak` | 4z9 | ready | the detect e2e test finds no detected token in a message, the page, main's output or the user data folder (review of #993) |
| 4z2a | #1039 | 4 | `rebuild/p4-credential-method-tab` | 4z10 | ready | a credential block's defaultTab check is core's methodTab, which GitAuth uses |
| 4z2b | #1040 | 4 | `rebuild/p4-aws-auth-default-tab` | 4z2a | ready | AwsAuth's defaultTab that names no tab is a configuration error, as GitAuth's is |
| 4z2c | #1041 | 4 | `rebuild/p4-google-auth-default-tab` | 4z2b | ready | GoogleAuth's defaultTab that names no tab is a configuration error, as GitAuth's is |
| 4z2d | #1042 | 4 | `rebuild/p4-azure-auth-default-tab` | 4z2c | ready | AzureAuth's defaultTab that names no tab is a configuration error, as GitAuth's is |
| 4z2e | #1043 | 4 | `rebuild/p4-clone-paths-doc-comment` | 4z2d | ready | ResolvedClonePaths' doc comment goes with it (review of #998) |
| 4z2f | #1044 | 4 | `rebuild/p4-git-auth-instance-url-unclosed-test` | 4z2e | ready | a test that an instanceUrl with an unclosed {{ is checked as written (review of #999) |
| 4z2g | #1045 | 4 | `rebuild/p4-git-auth-device-flow-bounds` | 4z2f | ready | the device flow ends at its deadline whatever numbers the host sends (review of #1028) |
| 4z2h | #1046 | 4 | `rebuild/p4-git-auth-quoted-controls` | 4z2g | ready | a host's quoted answer holds no control character a terminal acts on (review of #1029) |
| 4z2i | #1047 | 4 | `rebuild/p4-git-clone-no-forge-token-vars` | 4z2h | ready | GitClone gives git no forge token variable, so a credential helper can't send a run's token to a host it isn't for |
| 4z2j | #1048 | 4 | `rebuild/p4-git-pr-branch-query-fails-test` | 4z2i | ready | test that GitPullRequest says it could not ask git when asking for the branch to replace fails |
| 4z2k | #1049 | 4 | `rebuild/p4-git-pr-gitauth-host-message` | 4z2j | ready | GitPullRequest says to name a login for origin's host in gitAuthId when the one it names is for another host |
| 4h3a | #1059 | 4 | `rebuild/p4-git-auth-quoted-bare-compare` | 4z2k | ready | a token a host splits with a space, a line break or a zero-width character is still hidden (review of #1046) |
| 4h1 | #1009 | 4 | `rebuild/p4-fence-text-prop` | 4h3a | ready | contract change: a block may take the last code fence in its children as a text prop |
| 4h2 | #1010 | 4 | `rebuild/p4-preview-contract` | 4h1 | ready | contract change: a display or task block may name a file it shows rendered before a run |
| 4h3 | #1011 | 4 | `rebuild/p4-chooser-written-true` | 4h2 | ready | contract change: a chooser may read whether a boolean prop is written true |
| 4h4 | #1012 | 4 | `rebuild/p4-wasm-folder-per-entry` | 4h3 | ready | load the boilerplate WASM from the folder each entry point names |
| 4h5 | #1013 | 4 | `rebuild/p4-preview-after-trust` | 4h4 | ready | contract change: the engine renders a block's preview after trust, within its bounds |
| 4h6 | #1014 | 4 | `rebuild/p4-view-gets-preview` | 4h5 | ready | contract change: a block's own view gets the preview the engine sent it |
| 4h7 | #1015 | 4 | `rebuild/p4-wasm-worker-thread` | 4h6 | ready | render a single template in a worker thread the runtime owns, so a time limit can stop it |
| 4h8 | #1016 | 4 | `rebuild/p4-preview-limit-not-start` | 4h7 | ready | contract change: a preview's time limit counts its template's render, not the renderer's start |
| 4h9 | #1017 | 4 | `rebuild/p4-template-helpers-blocks-core` | 4h8 | ready | contract change: what a template reads of a run, and a failure without its values, move to blocks-core |
| 4h10 | #1018 | 4 | `rebuild/p4-view-blockers` | 4h9 | ready | contract change: a block's own view draws what something of its own waits for as the frame does |
| 4h11 | #1019 | 4 | `rebuild/p4-instruction-draws-preview` | 4h10 | ready | contract change: instruction mode draws a task's preview above its instruction |
| 4h12 | #1020 | 4 | `rebuild/p4-preview-waits-trust` | 4h11 | ready | contract change: a block that previews a file waits for trust, and the trust prompt asks for it |
| 4h13 | #1021 | 4 | `rebuild/p4-instruction-view-previewed` | 4h12 | ready | contract change: a task's instruction is told whether its preview is drawn above it |
| 4h14 | #1022 | 4 | `rebuild/p4-preview-limit-in-permit` | 4h13 | ready | a preview's time limit runs once its render has the worker, so one queued behind another's is not cut |
| 4h15 | #1023 | 4 | `rebuild/p4-template-inline-block` | 4h14 | ready | <TemplateInline>, a display that shows its template rendered, or with generateFile a task whose Generate writes it (row 4h) |
| 4h16 | #1024 | 4 | `rebuild/p4-template-inline-e2e` | 4h15 | ready | TemplateInline's e2e spec: rendered once trusted, again as values change, written only on Generate (row 4h) |
| 4h2a | #1050 | 4 | `rebuild/p4-template-inline-stopped-go` | 4h16 | ready | a render that stops the WASM's Go fails, and the next renders in a fresh worker (review of #1015) |
| 4h2b | #1051 | 4 | `rebuild/p4-template-inline-worker-cut` | 4h2a | ready | a preview's text crosses from the WASM's worker cut to the preview's bound, with its whole length (review of #1015) |
| 4h2c | #1052 | 4 | `rebuild/p4-preview-misconfigured-test` | 4h2b | ready | a test that a block whose configuration is wrong gets no preview (review of #1013) |
| 4h2d | #1053 | 4 | `rebuild/p4-preview-exact-bound-test` | 4h2c | ready | a test that a preview's text of exactly the bound shows whole, with no cut (review of #1013) |
| 4h2e | #1054 | 4 | `rebuild/p4-contract-view-instruction-mode` | 4h2d | ready | contract change: a block's own view is told whether the window is in instruction mode (review of #1023) |
| 4h2f | #1055 | 4 | `rebuild/p4-template-inline-instruction-mode` | 4h2e | ready | in instruction mode, TemplateInline's display gives its template, and asks for no trust it can't get (review of #1023) |
| 4h2g | #1056 | 4 | `rebuild/p4-template-inline-redacted-paths` | 4h2f | ready | a refused file's path shows the values that fill it redacted (review of #1023) |
| 4h2h | #1057 | 4 | `rebuild/p4-template-inline-docs-outputs` | 4h2g | ready | TemplateInline's docs say the template reads only the outputs it names (review of #1023) |
| 4h2i | #1058 | 4 | `rebuild/p4-template-inline-view-limits` | 4h2h | ready | TemplateInline's view states the engine's limits, a template's in characters (review of #1023) |
| 4h3b | #1060 | 4 | `rebuild/p4-template-redacted-paths` | 4h2i | ready | Template's refusals show a rendered file's path with the values that fill it redacted, as TemplateInline's do (review of #1056) |
| 4h4a | #1063 | 4 | `rebuild/p4-display-as-written` | 4h3b | ready | contract change: a display block may keep props as written, so its view gets them unfilled (#1055's e2e at b27d28ea) |
| 4h4b | #1064 | 4 | `rebuild/p4-template-inline-template-as-written` | 4h4a | ready | TemplateInline's display keeps its template as written, so instruction mode before trust shows it unfilled (#1055's e2e at b27d28ea) |
| T1-1 | #1065 | 4 | `rebuild/t1-runs-output-costs-same-however` | 4h4b | ready | a run's output costs the same however many blocks a session has |
| T1-2 | #1066 | 4 | `rebuild/t1-sessions-events-runs-log-are` | T1-1 | ready | a session's events and each run's log are bounded in characters |
| T1-3 | #1067 | 4 | `rebuild/t1-call-after-plugin-stopped-while` | T1-2 | ready | the call after a plugin stopped while idle starts a fresh one |
| T1-4 | #1068 | 4 | `rebuild/t1-event-stream-asked-for-after` | T1-3 | ready | an event stream asked for after SessionClosed ends at once |
| T1-5 | #1069 | 4 | `rebuild/t1-github-gitlab-request-cancelled-timed` | T1-4 | ready | a GitHub or GitLab request is cancelled, timed and size-bounded |
| T1-6 | #1070 | 4 | `rebuild/t1-reader-finds-agent-endpoint-files` | T1-5 | ready | a reader finds the agent endpoint files whole or not at all |
| T1-7 | #1071 | 4 | `rebuild/t1-authors-style-cant-cover-block` | T1-6 | ready | an author's style can't cover a block or hide one |
| T1-8 | #1072 | 4 | `rebuild/t1-runbooks-test-gives-error-block` | T1-7 | ready | runbooks test gives the error of a block the engine misconfigures |
| T1-9 | #1073 | 4 | `rebuild/t1-forges-refusal-quoted-short-list` | T1-8 | ready | a forge's refusal is quoted short, and a list holds 64 MiB at most |
| T1-10 | #1074 | 4 | `rebuild/t1-details-element-holds-block-draws` | T1-9 | ready | a details element that holds a block draws open |
| T1-11 | #1075 | 4 | `rebuild/t1-forms-fields-fail-with-problem` | T1-10 | ready | a form's fields fail with each problem, placed where it is |
| T1-12 | #1076 | 4 | `rebuild/t1-problem-boilerplateyml-error-line` | T1-11 | ready | each problem in a boilerplate.yml is an error at its line |
| T1-13 | #1077 | 4 | `rebuild/t1-bad-pattern-runbooktestyml-fails-line` | T1-12 | ready | a bad pattern in runbook_test.yml fails at its line, before a run |
| T1-14 | #1078 | 4 | `rebuild/t1-runbooks-wizard-refused-flag-cli` | T1-13 | ready | runbooks --wizard is refused as a flag the CLI does not have |
| T1-15 | #1079 | 4 | `rebuild/t1-refused-command-lines-json-report` | T1-14 | ready | a refused command line's json report names its command and flag |
| T1-16 | #1080 | 4 | `rebuild/t1-runbooksmaxparallel-below-1-refused-maxparallel` | T1-15 | ready | RUNBOOKS_MAX_PARALLEL below 1 is refused, as --max-parallel is |
| T1-17 | #1081 | 4 | `rebuild/t1-every-registered-block-checked-for` | T1-16 | ready | every registered block is checked for docs, testdata and fixtures |
| T1-18 | #1082 | 4 | `rebuild/t1-block-any-class-may-have` | T1-17 | ready | a block of any class may have a view without failing a test |
| T1-19 | #1083 | 4 | `rebuild/t1-test-pins-runbooks-test-never` | T1-18 | ready | a test pins that runbooks test never reads a sensitive output |
| T1-20 | #1084 | 4 | `rebuild/t1-test-pins-test-files-pattern` | T1-19 | ready | a test pins that a test file's pattern takes no flags |
| T1-21 | #1085 | 4 | `rebuild/t1-test-pins-child-waits-for` | T1-20 | ready | a test pins that a child waits for a reader 8 MB behind |
| T1-22 | #1086 | 4 | `rebuild/t1-test-pins-folders-dotfiles-are` | T1-21 | ready | a test pins that a folder's dotfiles are in the trust hash |
| T1-23 | #1087 | 4 | `rebuild/t1-tests-click-fold-trust-reload` | T1-22 | ready | tests click the fold, trust and Reload script buttons |
| T1-24 | #1088 | 4 | `rebuild/t1-credentials-kinds-timings-requirements-are` | T1-23 | ready | a credential's kinds, timings and requirements are the wire's |
| T1-25 | #1089 | 4 | `rebuild/t1-core-block-code-may-load` | T1-24 | ready | core and block code may load only modules named as doing no I/O |
| T1-26 | #1090 | 4 | `rebuild/t1-handwritten-usememo-usecallback-memo-fails` | T1-25 | ready | a hand-written useMemo, useCallback or memo fails the lint |
| T1-27 | #1091 | 4 | `rebuild/t1-jsonparse-url-regexp-bigint-die` | T1-26 | ready | JSON.parse, URL, RegExp, BigInt or die in block code fails lint |
| T1-28 | #1092 | 4 | `rebuild/t1-drop-aws-google-executor-logger` | T1-27 | ready | drop the AWS, Google, executor and logger code nothing runs |
| T1-29 | #1093 | 4 | `rebuild/t1-drop-unused-exports-old-runbookoutput` | T1-28 | ready | drop the unused exports and the old RUNBOOK_OUTPUT parser |
| T1-30 | #1094 | 4 | `rebuild/t1-import-graph-reads-file-starts` | T1-29 | ready | the import graph reads a file that starts with a #! line |
| T1-31 | #1095 | 4 | `rebuild/t1-windows-stores-failure-lines-have` | T1-30 | ready | the window's stores and failure lines each have one owner |
| T1-32 | #1096 | 4 | `rebuild/t1-templates-references-are-read-go` | T1-31 | ready | a template's references are read as Go reads its actions |
| T1-33 | #1097 | 4 | `rebuild/t1-five-small-duplicates-have-owner` | T1-32 | ready | five small duplicates each have one owner |
| T1-34 | #1098 | 4 | `rebuild/t1-just-list-says-appdev-runs` | T1-33 | ready | just --list says app-dev runs under the window's CSP |
| T1-35 | #1099 | 4 | `rebuild/t1-forms-submit-state-value-two` | T1-34 | ready | a form's submit state is one value, not two sets that disagree |
| T1-36 | #1100 | 4 | `rebuild/t1-sessions-close-state-so-closed` | T1-35 | ready | a session's close is one state, so closed always means closing |
| T1-37 | #1101 | 4 | `rebuild/t1-session-chosen-only-while-trusted` | T1-36 | ready | a session is chosen only while trusted, by its trust's type |
| T1-38 | #1102 | 4 | `rebuild/t1-blocked-status-refusal-names-least` | T1-37 | ready | a Blocked status or refusal names at least one blocker |
| T1-39 | #1103 | 4 | `rebuild/t1-taskinput-has-own-doc-comment` | T1-38 | ready | taskInput has its own doc comment, and no cast goes unexplained |
| T1-40 | #1104 | 4 | `rebuild/t1-runbooks-open-says-how-open` | T1-39 | ready | runbooks open says how to open a runbook, not when it lands |
| T1-41 | #1105 | 4 | `rebuild/t1-apps-engine-fails-signin-with` | T1-40 | ready | the app's engine fails sign-in with core's no-provider layer |
| T1-42 | #1106 | 4 | `rebuild/t1-servepage-names-only-pages-files` | T1-41 | ready | servePage names only the page's files; the engine's is its own |
| T1-43 | #1107 | 4 | `rebuild/t1-runbook-assets-url-scheme-cores` | T1-42 | ready | a runbook asset's URL scheme is core's alone, the app's included |
| T1-44 | #1108 | 4 | `rebuild/t1-reference-page-documents-clis-flags` | T1-43 | ready | a reference page documents the CLI's flags, reports and exits |
| T1f1 | #1110 | 4 | `rebuild/t1f-window-test-any-order` | T1-44 | ready | the window collector test gives one result in any order |
| T1f2 | #1111 | 4 | `rebuild/t1f-cli-reference-validate-open` | T1f1 | ready | the CLI reference says what validate misses and that open isn't built |
| T1f3 | #1117 | 4 | `rebuild/t1f-github-path-names` | T1f2 | ready | GitHub's client builds request paths from GitHub names only |
| T1f4 | #1118 | 4 | `rebuild/t1f-style-pushed-block-scroll` | T1f3 | ready | a block the author's markup pushes past the body's edge can be scrolled to, and the docs list the style kept (#1071's fix) |
| T1f5 | #1119 | 4 | `rebuild/t1f-lint-import-meta` | T1f4 | ready | the lint keeps `import.meta` out of the core and the blocks, and pins each denied global (#1089's fix) |
| T1f6 | #1120 | 4 | `rebuild/t1f-lint-throwing-pins` | T1f5 | ready | the lint test pins each throwing global and JSON.parse in every form (#1091's fix) |
| T1f7 | #1121 | 4 | `rebuild/t1f-not-driven-fixtures` | T1f6 | ready | NOT_DRIVEN names each fixture of its blocks, and which spec opens it (#1081's fix) |
| T1f8 | #1122 | 4 | `rebuild/t1f-credential-actions-exhaustive` | T1f7 | ready | a credential action added later fails the build until it is sorted (#1097's fix) |
| T1n1 | #1123 | 4 | `rebuild/t1n-template-inline-git-redacted` | T1f8 | ready | TemplateInline's `.git` refusal names the part a value fills `<redacted>` |
| T1n2 | #1124 | 4 | `rebuild/t1n-sensitive-path-redacted-tests` | T1n1 | ready | a test holds a refused path a sensitive output fills redacted, in Template and TemplateInline |
| T1n3 | #1125 | 4 | `rebuild/t1n-token-echo-ignorables` | T1n2 | ready | a host's answer that echoes the token split by a character drawn as nothing still hides it |
| T1n4 | #1126 | 4 | `rebuild/t1n-invisible-characters-test` | T1n3 | ready | a test refuses an invisible format character written literally in tracked source |
| T1n5 | #1127 | 4 | `rebuild/t1n-as-written-not-markdown` | T1n4 | ready | a display that previews names the props it keeps as written, none of them markdown |
| T1n6 | #1128 | 4 | `rebuild/t1n-test-durations-monotonic` | T1n5 | ready | `runbooks test` times durations and step limits by the monotonic clock |
| T1n7 | #1129 | 4 | `rebuild/t1n-forge-status-line` | T1n6 | ready | a forge's refusal with no body says its status, `502 Bad Gateway` or `502` |
| T1n8 | #1130 | 4 | `rebuild/t1n-cut-text-whole-characters` | T1n7 | ready | no cut of text a person reads leaves half a character (`cutText`) |
| T1n9 | #1131 | 4 | `rebuild/t1n-oom-test-time-limit` | T1n8 | ready | the out-of-memory render test fails for its memory on a slow runner |
| L1132 | #1132 | 4 | `rebuild/index-2026-11-30` | T1n9 | ready | the index: #815 to #996 merged, stacks #1061, #1109 and #1115 to row T1n, the human's rulings of 2026-11-29, follow-ups from tagged Gaps |
| L1133 | #1133 | 4 | `rebuild/index-2026-11-30-waiting` | L1132 | ready | the index: Waiting holds GitPullRequest's base branch, TemplateInline's copy buttons and Generate's time limit (review of #1132) |
| T1f9 | #1134 | 4 | `rebuild/t1f-no-test-import-no-eval` | L1133 | ready | the core's and the blocks' code imports no test file, and eval and the Function constructor fail its lint (review of #1119) |
| T1f10 | #1135 | 4 | `rebuild/t1f-invisible-scan-all-files` | T1f9 | ready | the invisible-character scan reads every tracked text file, scripts and pages too (review of #1126) |
| 4o1 | #1136 | 4 | `rebuild/p4-auth-id-alias-tests` | T1f10 | ready | a test holds each of the five `*AuthId` props as an `envFrom` source, with its warning |
| 4o2 | #1137 | 4 | `rebuild/p4-auth-id-alias-no-self-conflict` | 4o1 | ready | an `*AuthId` naming a block `envFrom` names already adds no second source, and no warning that the block conflicts with itself |
| 4o3 | #1138 | 4 | `rebuild/p4-auth-id-alias-whole-envfrom` | 4o2 | ready | an `*AuthId`'s warning names the whole `envFrom` to write when the block has `envFrom` or another `*AuthId` |
| 4o4 | #1139 | 4 | `rebuild/p4-auth-id-alias-window-warning` | 4o3 | ready | the window's warnings list shows an `*AuthId`'s warning, with the `envFrom` to write |
| T1f11 | #1140 | 4 | `rebuild/t1f-block-font-void-children` | 4o4 | ready | no markup around a block shrinks it or keeps it from being drawn (review of #1118) |
| T1f12 | #1141 | 4 | `rebuild/t1f-block-text-unlinked-holders` | T1f11 | ready | a block's text is the page's whatever wraps it, and no link or line around a block is drawn (review of #1140) |
| 4v1 | #1142 | 4 | `rebuild/p4-task-view-findings` | T1f12 | ready | a task's view gets what its run found, a failed or cancelled run's too |
| 4v2 | #1143 | 4 | `rebuild/p4-task-view-nested-markdown` | 4v1 | ready | a task's view draws the markdown written inside a prop it shows, such as each tool's install hint |
| 4v3 | #1144 | 4 | `rebuild/p4-task-view-run-again-label` | 4v2 | ready | a task's run button says its block's word for another run once one has ended, and its words can follow the values it reads |
| 4v4 | #1145 | 4 | `rebuild/p4-prerequisites-tool-marks` | 4v3 | ready | Prerequisites marks each tool with what its check found, a failed check's too, shows an install hint only for a tool with a problem, and says Check again |
| 4v5 | #1146 | 4 | `rebuild/p4-git-clone-use-this-repo` | 4v4 | ready | GitClone's button says Use this repo on the local source, as today's |
| 4o5 | #1147 | 4 | `rebuild/p4-env-from-repeat-error` | 4v5 | ready | an `envFrom` that names a block twice is a configuration error (review of #1137) |
| 4o6 | #1148 | 4 | `rebuild/p4-auth-id-alias-kind-error` | 4o5 | ready | an `*AuthId` that names another kind of block is a configuration error that says to name it in `envFrom` (review of #1138) |
| 4w1 | #1149 | 4 | `rebuild/p4-watch-ready-event` | 4o6 | ready | contract change: a file watch says once it is watching |
| 4w2 | #1150 | 4 | `rebuild/p4-watch-save-before-ready` | 4w1 | ready | a save made just as a runbook opens in watch mode reloads it, once its watch is ready |
| 4w3 | #1151 | 4 | `rebuild/p4-cosmetic-props-contract` | 4w2 | ready | contract change: a block names the text props it only shows, which a reload may change and keep it |
| 4w4 | #1152 | 4 | `rebuild/p4-reload-keeps-cosmetic-edit` | 4w3 | ready | a reload keeps a block whose own props changed only in those it declares cosmetic |
| 4w5 | #1153 | 4 | `rebuild/p4-block-cosmetic-lists` | 4w4 | ready | editing a block's messages or title in watch mode keeps its run, form Submit or sign-in |
| T1f13 | #1154 | 4 | `rebuild/t1f-no-markdown-over-a-block` | 4w5 | ready | no markdown is drawn over a block or lifts one out of reach, and a holder keeps no title (review of #1141) |
| 4w6 | #1155 | 4 | `rebuild/p4-watch-ready-every-stream` | T1f13 | ready | a save made before a folder's or a reload's watch is ready is taken, and a runbook removed then says it can't be read (review of #1150) |
| 4v6 | #1156 | 4 | `rebuild/p4-findings-not-json` | 4w6 | ready | what a run found that isn't JSON, or that a later runbooks can't keep, no longer breaks the block's view (review of #1142) |
| 4v7 | #1157 | 4 | `rebuild/p4-nested-markdown-dot-check` | 4v6 | ready | a block whose prop name has a dot is a registry problem, and a shown prop given as null draws no nested markdown (review of #1143) |
| 4v8 | #1158 | 4 | `rebuild/p4-labels-own-form-only` | 4v7 | ready | a task's run button never says a secret, and its words follow only its own form, which the window reads again (review of #1144) |
| 4v9 | #1159 | 4 | `rebuild/p4-prerequisites-unchecked-dot` | 4v8 | ready | Prerequisites marks each tool with today's grey dot in instruction mode, and a resumed session keeps its marks as today's does (review of #1145) |
| 4v10 | #1160 | 4 | `rebuild/p4-git-clone-after-run-docs` | 4v9 | ready | GitClone's docs say what its buttons do after a run, clone and reset, in place of today's clone again (review of #1146) |
| T1f14 | #1161 | 4 | `rebuild/t1f-frame-clips-own-markdown` | 4v10 | ready | no markdown inside a block covers another block, and a holder keeps colspan and start (review of #1154) |
| 4p1 | #1162 | 4 | `rebuild/p4-fs-read-error-not-missing` | T1f14 | ready | a path that is there but can't be read is a read error, not a missing file (API audit B7) |
| 4p2 | #1163 | 4 | `rebuild/p4-forge-client-shared-types` | 4p1 | ready | GitHub's and GitLab's clients answer with one user, token check, ref and pull request type (API audit B6) |
| 4p3 | #1164 | 4 | `rebuild/p4-gitlab-client-host-last` | 4p2 | ready | GitLab's client takes its instance last and lists refs by owner and repository, as GitHub's does (API audit B6) |
| 4p4 | #1165 | 4 | `rebuild/p4-github-pr-labels-on-create` | 4p3 | ready | GitHub's client opens a pull request with its labels, and says in its answer when GitHub refused them (API audit B6) |
| 4p5 | #1166 | 4 | `rebuild/p4-gitlab-create-pull-request` | 4p4 | ready | GitLab's client opens a merge request with the call GitHub's opens a pull request with (API audit B6) |
| 4p6 | #1167 | 4 | `rebuild/p4-forge-one-token-check` | 4p5 | ready | a token check and a commit's author lookup make one call on whichever forge the provider names (API audit B6) |
| 4p7 | #1168 | 4 | `rebuild/p4-gitlab-token-strict-host` | 4p6 | in review (draft) | a GitLab token for an instance that doesn't parse is sent nowhere, not to gitlab.com |
| 4p8 | #1169 | 4 | `rebuild/p4-b7-core-callers` | 4p7 | ready | a runbook file, credential file or folder, or checkout that can't be read says so, not that it is missing (API audit B7) |
| 4p9 | #1170 | 4 | `rebuild/p4-b7-cli-path-assertions` | 4p8 | ready | runbooks test fails a path assertion on a path it can't read, not_exists too, and says why (API audit B7) |
| 4p10 | #1171 | 4 | `rebuild/p4-b7-launch-unreadable` | 4p9 | ready | a launch whose runbook path can't be read says why, not that nothing is there (API audit B7) |
| 4p11 | #1172 | 4 | `rebuild/p4-b7-git-clone-unreadable` | 4p10 | ready | a local checkout GitClone can't read fails saying why, not that there is no folder (API audit B7) |
| 4p12 | #1173 | 4 | `rebuild/p4-test-file-unreadable` | 4p11 | ready | runbooks test fails a runbook whose test file can't be read, where it dropped it as untested (API audit B7) |
| 4w7 | #1175 | 4 | `rebuild/p4-fs-reads-when-run` | 4p12 | in review (draft) | each file system call reads or writes when it runs, a contract both layers are tested on (review of #1155) |
| 4p13 | #1176 | 4 | `rebuild/p4-gitlab-host-shape` | 4w7 | in review (draft) | a GitLab instance whose host holds a shell's characters or a user is refused, as a GitHub host is (review of #1168) |
| 4p14 | #1177 | 4 | `rebuild/p4-exists-doc-eacces` | 4p13 | in review (draft) | exists says it is false for a path that can't be read, and Node's stat is pinned on a folder the user can't search (review of #1162 and #1169) |
| L1062 | #1062 | 4 | `rebuild/ci-stack-tip` | `rebuild/main` | ready | CI tests only a stack's tip, and the tip cancels the runs below it |
| CI2a | #1112 | 4 | `rebuild/ci-summary-test` | L1062 | ready | a test runs CI Summary's script from test.yml under each case |
| CI2b | #1113 | 4 | `rebuild/ci-stack-tip-pins` | CI2a | ready | tests pin stack-tip's fork field, its sha's anchors and a run's own head |
| CI2c | #1114 | 4 | `rebuild/ci-gate-timeouts` | CI2b | ready | the gate jobs fail after 5 minutes rather than hold the tests |
| CI2d | #1116 | 4 | `rebuild/ci-summary-success-only` | CI2c | ready | CI Summary fails a tested run that skipped a test job |
| 97 | none | 2 | the rest of the `rebuild/main` review's fixes | none | done | every group is fixed: #590 to #644, and group 10 in #657 |
| 98 | #656 | A | `rebuild/pA-plugins-lock` | `rebuild/main` | merged (1414853f) | A.5 (`resources/plugins.lock` pinning v0.2.1 on five platforms, its loader); Google's and Azure's offline contract scenarios built in |
| 99 | #657 | A | `rebuild/pA-plugins-recipes` | 98 | merged (000c8d21) | A.5 (fetch, check and bump recipes); group 10: CI checks `plugin/*.schema.json` against the pinned release's |
| 100 | #658 | A | `rebuild/pA-plugins-packaging` | 99 | merged (ee863b8c) | A.6 (CI and release check the bundled binaries; `mac.signIgnore`; the reviewer built the packaged app on v0.2.1) |

On 2026-11-24 the human found the PRs were not properly stacked:
- #496 lacked four index commits on `rebuild/main`. Every branch was rebased; trees were unchanged apart from this file.
- The PRs were not linked as a GitHub stack. They now are, with `gh stack link --base rebuild/main 496 … 518` (gh-stack v0.2.0), which created stack #519.

Phase 1 ended with #526 on 2026-11-24. Phase 2's work products ended with #581 (merged 2026-11-25); #582 is a contract addendum. Command landing in phase 2 is my choice: the Done when needs a Command fixture in the test CLI, and the registry is empty until it lands. #589 carries phase 2's Done when, and #597 replaces its exit test with one that can fail. runbooks-reviewer's review of `rebuild/main` at 17064004 asked for changes, so the phase 2 fix PRs (from #590) come before track A. Rows 87 to 96 are that queue so far, in the order the reviewer's findings and the docs subagent's report asked for them. The phase 2 fixes ended with #644. Track A's two lock PRs and its packaging PR wait for the plugins 0.2.1 release (the protocol stays "1", the human's ruling), which is the human's to make, so phase 3 started first, with #645 on 2026-11-26. Nothing before the app starts a real plugin (row 3m and later) reads the lock, and the lock PRs open on the stack's top once the release lands.

## Track A: gruntwork-io/runbooks-plugins

The Rust sign-in binaries, on the gruntwork-io-team/rust-base template, as GitHub stack #9 in that repo. **Since 2026-11-25 a separate `runbooks-plugins` Claude session owns it** (the human's instruction): send it plugin work, contract changes and CI findings; don't push there from this session.

- Stack #9 (#7, #8, #10 to #28) was merged by the human on 2026-11-25 (19:40 to 19:49 UTC); main bece31c. The unpushed branches `track-a/schema-resume`, `resume-from-values` and `google-tls-error` were handed to that session.
- `schema/credential.schema.json` there must stay byte-identical to `plugin/credential.schema.json` here. A contract change here is sent to that session with its PR number.
- v0.1.0 was published on 2026-11-25 (tag v0.1.0, a423b78): 12 binaries for darwin arm64 and amd64, linux amd64 and windows amd64, plus `SHA256SUMS`; assets are `<bin>_<ver>_<os>_<arch>[.exe]`. No linux arm64 (the human's call; the lock leaves it out, so the owner answers `notInstalled`). A.5 and A.6 are built on `rebuild/pA-plugins-*` (rows 75 to 77).
- Contract changes since the handover, sent to that session with their hashes: #574 (`callTimeoutsMillis`), #575 (`envValue.file`), #582 (no answer at end of input). v0.1.0 ignores `callTimeoutsMillis` but fails `env` without `file`, so the lock moves to the next release before any block uses a real binary.
- A.6 (the hash check): the owner checks the pinned hash before every start (#572). electron-builder would re-sign bundled Mach-O binaries and change their bytes, so `mac.signIgnore` leaves the plugin binaries as their release signed them; proven on a local ad hoc package (byte-equal, Developer ID kept), unproven with real signing and notarization until a release run.
- Since 2026-11-26 that session copies the schemas from `rebuild/main` (at d845152e: `base.schema.json` ce6348b7, `credential.schema.json` 846beb2a). Its open PRs: #36 (Azure `error_line` past a wrapper's first line, for #520) and #37 to #39 (resume from saved values, Google TLS errors).
- #641 changes `envResult`'s description (the 5-minute refresh window). runbooks-plugins #53 copies it byte for byte; #641 is on `rebuild/main` since f748174a (2026-11-26), and that session was told. Its aws plugin already refreshes within 5 minutes (`REFRESH_MARGIN`); google and azure answer no `expiresAt` for a credential they can refresh.
- **The plugin protocol stays at version "1"** (the human, 2026-11-26: "we should not uptick the protocol to 2, no one uses it yet. Let's start at 1. Keep the variable value for the protocol version though"). `PROTOCOL_VERSION` stays in `packages/core/src/plugin/transport.ts` as "1"; runbooks-plugins dropped its held bump, so 0.2.0 (its #49) speaks "1". Row 98 pins 0.2.0, with a CI check that `plugin/*.schema.json` are byte-equal to the release's schema assets.
- 2026-11-28: plugins #61 to #64 (the `[account]` fixes) and #65 (transport `PluginError::context`, which prefixes a message and keeps its data) passed review and wait on the human's merge. Then Azure's first refusal names its variable family (`ARM_` or `AZURE_`, with its prefix) and Google's `requirementNotMet` names its variable, then 0.2.2. An Azure values source's service principal and its `AZURE_CONFIG_DIR` are one login: no fallback to the copy.
- Federated (OIDC) sign-in for all three plugins (the human's ruling 1, 2026-11-28) ships as plugins 0.3.0, after 0.2.2, all additions under protocol "1": Google `external_account` documents (workload identity federation), Azure `--federated-token` and the `ARM_` OIDC and `AZURE_FEDERATED_TOKEN_FILE` variables, AWS web identity. Its D1 to D9 are ruled as that session recommended (Other rulings). Here it needs row 100b and the CI job in Follow-ups.
- 2026-11-29: #68 to #70 and #72 wait on the human's merge for 0.2.2; #66, #67 (AWS web identity) and #71 (Google `external_account` from a file) are drafts for 0.3.0. #774 and #775 here build the contract suite's detections that their templates are written against.
- Later on 2026-11-29: Azure's federated sign-in is plugins #77 to #80 and #83, for 0.3.0. #82 holds #923's standard-error wording (`base.schema.json` sha256 50572e4d), which ships in 0.3.0 if it merges before #81; then one PR here changes `plugin/base.schema.json` and bumps the lock (`just check-plugin-schemas` compares bytes).
- 2026-12-02: the three lines above are history. resources/plugins.lock pins all three plugins at 0.3.2, past the 0.2.2 and 0.3.0 they name: the 0.2.2 merge and release they wait on are done, and 0.3.0's lock bump with them.
- Crates approved by the human: serde, serde_json, thiserror, tokio, reqwest (rustls), time, typify, jsonschema and tempfile (dev), aws-config, aws-sdk-sts/sso/ssooidc/iam/account, aws-runtime, aws-types, aws-smithy-http-client, rustls, base64, subtle, libc, windows-sys. Any other direct crate is ask-first; transitive ones are vetted in the PR body.

## Work products

| WP | Item | PR | State |
|---|---|---|---|
| 0.1 | Rulings on the 18 open decisions | none | done: all 18 ruled (2026-11-26: 9 as written in its row, 15 as Windows supported, the rest as recommended) |
| 0.2 | `blocks/core/contract.ts` | #496 | merged |
| 0.3 | Engine protocol | #502 | merged |
| 0.4 | Document type | #497 | merged |
| 0.5 | `plugin/base.schema.json` | #499 | merged |
| 0.6 | `plugin/credential.schema.json` | #501 | merged |
| 0.7 | CLI contract | #503 | merged |
| 0.8 | Frozen baseline list, nine changes applied | #509, #510 | merged |
| 0.9 | Files panel e2e spec | #507 | merged |
| 0.10 | System integration e2e spec | #508 | merged |
| 0.11 | Security regression tests by name | #504 | merged |
| 0.12 | Renderer bundle carries Effect Schema | #505 | merged |
| 0.13 | Throwaway prototype | none | done: the human ruled it done on 2026-11-27, since phases 2 and 3 built its path for real (Command through the engine from the app, #675, and from the CLI) |
| 1.1 | Workspace packages with declared exports | #511 | merged; `app-main`, `app-renderer` and `blocks` get their tsconfig when they get code |
| 1.2 | Services, layers, shared domain code copied | #512 | merged |
| 1.3 | Registry and typed view map | #513 | merged |
| 1.4 | `parseRunbook` | #516, #517, #518, #521, #522, #523 | merged |
| 1.5 | The one template-reference extractor | #515 | merged |
| 1.6 | The one id comparison | #514 | merged |
| 1.7 | Lint rules for blocks | #526 (#524, #525 make the tree pass) | merged |
| 2.1 | The session: block states, values, the event log | #528, #532 | merged |
| 2.2 | Trust keyed by content hash; pre-trust marking | #528, #534, #535 | merged |
| 2.3 | Filesystem roots set by the engine | #536, #537 | merged |
| 2.4 | The per-run environment builder | #538, #539 | merged |
| 2.5 | `$RUNBOOK_ENV` and the single exit-code table | #540, #541, #542 | merged |
| 2.6 | The auth lifecycle and the credential store | #543 to #547 | merged |
| 2.7 | The settings store | #548 to #551 | merged |
| 2.8 | The session store | #555 to #560 | merged |
| 2.9 | The in-process transport | #565, #566 | merged |
| 2.10 | `runbooks test` and `runbooks validate` | #568, #570 | merged |
| 2.11 | The `runbook_test.yml` schema | #569 | merged |
| 2.12 | The plugin transport owner, tests against a stub binary | #571, #572, #573 | merged |
| 2.13 | The credential client, the fake provider, the contract suite | #574 to #581 (#582 a contract addendum) | merged |
| 3.1 | The app frame: window, IPC transport, CSP without `'unsafe-eval'`, asset serving, path guard | #648 (the window, the CSP); #649 (the IPC transport); #650 (open from the command line); #651 (assets, path guard, the page's own scheme); #660 (URL, a second launch); row 3j2 (watch mode) | #648 to #651, #660, #681, #682, #684 to #696 merged |
| 3.2 | The renderer that walks the document | #646 (`GetDocument`); #650 (the walk); #653, #655 (a runbook's nesting bounded) | #646, #650, #653, #655 merged |
| 3.3 | `BlockFrame` and the default view for each class | #663, #664, #665; #711 to #716 (the form view, row 3k6); #719 (a display block draws itself); #732 (the credential view) | merged |
| 3.4 | The common auth view | #732 (row 3m8) | merged |
| 3.5 | The trust prompt, listing each block's declared effects | #670 (the effects in the document), #671 (the prompt) | merged |
| 3.6 | The MCP tools generated from the protocol, on both transports | #767 to #770, #772, #773 (row 3p) | merged |
| 3.7 | Agent run confirmation in the engine | #746 to #749 (row 3o) | merged |
| 3.8 | Command, AwsAuth, Inputs and Admonition, end to end | #645 (values redacted), #647 (form outputs); #672 to #676 (Command in the app); #677 to #679 (the input wait, `exclusive`); #680 (decision 8 in testdata); #702 to #716 (rows 3k2b to 3k6f); #717 (3k7); #718 to #724 (rows 3l1 to 3l7); #725 to #739 (row 3m, AwsAuth); #751 to #755 (row 3s), #776 to #779 (3t), #780, #781 (3u), #761 to #766 (3w); #783 to #787 (row 3q, phase 3's Done when) | merged |
| A.1 | The binaries' repo, with its build, signing and release | runbooks-plugins | done (that session) |
| A.2 | The AWS binary | runbooks-plugins | released v0.1.0 |
| A.3 | The Google binary | runbooks-plugins | released v0.1.0 |
| A.4 | The Azure binary, wrapping `az` | runbooks-plugins | released v0.1.0 |
| A.5 | `resources/plugins.lock`, the fetch recipe and the bump recipe | #656, #657; #662 (every pin checked against the release) | merged |
| A.6 | The hash check before a binary starts | #572; #658 for the packaged bytes | #572, #658 merged |
| 4.1 | The other 13 blocks, each with its docs page, tests and fixtures | rows 4a to 4m | merged: Chapter, DirPicker, Check, Finish, GitClone, GoogleAuth, Iframe, Prerequisites, Template, AzureAuth, and ShowWhen (row 4q); ready: GitPullRequest (#964 to #971 merged, #972 to #978 ready), GitAuth (row 4m), TemplateInline (row 4h) |
| 4.2 | The four aliases | #973 (row 4j), #987 (row 4m) | ready |
| 4.3 | GitAuth as an in-process provider | row 4m (#979 to #993) | ready |
| 4.4 | The `*AuthId` aliases for `envFrom`, with their warning | #517 (built); #1136 to #1139, #1147, #1148 (row 4o: each alias tested, no second source, the whole `envFrom` in the warning, the window's list, a repeat and another kind refused) | #517 merged; row 4o ready |
| 4.5 | The seven parallel shell packages | #1184 to #1188, #1203, #1204 (find in page, stack #1189); #1190 to #1194, #1225 to #1229, #1242 (agent access, stack #1195); #1196 to #1201, #1230 to #1235, #1243 (#1236 closed: #1229 holds its log-line wait), then stack #1281: #1273 to #1280, #1330, #1331, #1343, #1344 (system); stack #1210: #1205 to #1209, #1244 to #1251, #1272, #1292 to #1294 (command palette); stack #1267: #1252 to #1266, #1326 to #1329, #1335 to #1337, then #1447 (logs); stack #1342: #1295 to #1316, #1341, #1349 to #1375 (files panel); stack #1291, to #1449: #1282 to #1290, #1318 to #1325, #1332 to #1334, #1338 to #1340, #1345 to #1348, #1446, #1448, #1449 (sessions, with a launch that names no runbook, #1338 to #1340, #1345, #1346) | all seven merged (sessions as stack #1291, logs' copy test as #1447); the sessions e2e spec (e2e/sessions.spec.ts) and the menus', Header menu's and palette's parity with today's are open as #1450 to #1478 |
| 4.6 | The service fixes the API audit lists | #979, #980 (row 4m: B2, B5); #1162 to #1173, #1176, #1177 (row 4p: B6, one shape for the GitHub and GitLab clients; B7, a path that can't be read told from a missing one) | #979, #980 merged; row 4p merged, #1162 to #1178 as #1180; the browse calls' one shape waits for the block that browses (#1164, Follow-ups owed) |
| 6.1 | The props-table generator for the docs, and docs coverage as a loop over the registry | #1381 to #1390, #1396 to #1400, #1414 to #1416 (stack #1442) | merged |
| 6.2 | Authoring docs for `envFrom`, `$RUNBOOK_ENV`, exit code 2, non-persistent `cd` and trust | #1419 to #1430, #1432 to #1440, and their review fixes #1431, #1444 and #1445 (stack #1443) | merged |
| 6.3 | A migration guide and changelog entries for the nine behaviour changes | #1402, #1403, #1417 and #1418 (stack #1442) | merged |
| 6.4 | `AGENTS.md` rewritten for the new layout and the steps to add a block | phase 6 | planned |
| 6.5 | The old tree deleted | #1759 (PR1: nothing outside the old tree uses it, and a guard keeps it so), #1776 (PR2: build, CI and tooling stop running it), #1778 (PR3: the deletion, the 21 dependencies only it used, old-tree-gone.test.ts in the guard's place); PR4 the docs | #1759 merged; #1776 ready; #1778 in review; PR4 planned |
| 6.6 | Packaging: release.yml and package.json build, sign and package the rebuilt app (app-out/, the new CLI and its `runbooks-test` alias, TemplateInline's worker), with an e2e run on a packaged build. Not in the plan's list: added with the human's ruling of 2026-12-02. Owner: the lead. It re-proves release.yml's three build jobs, which the rebuilt app has never run through | phase 6, after 6.5; until it lands release.yml's validate stops every run (#1776) | planned |

## The 18 decisions

On 2026-11-26 the human ruled every one but 15 as the plan recommends ("let's roll with these recommendations"), after reviewing this table. 9 was ruled earlier, as written below. 15's recommendation was itself to decide whether Windows is supported or instruction mode only; asked, the human chose **supported**. 4 (the API audit's renames left out of the rebuild) and 14 (fix today's four behaviour bugs on `main` as four small PRs) need no row of their own above; 14's PRs are queued after row 3h.

Each row names the PR whose description carries the Decisions entry.

| # | Ruled (the plan's recommendation, unless the row says otherwise) | First PR |
|---|---|---|
| 4 | The API audit's renames (one set of `detectCredentials` rules, one output casing, one name for scopes) are left out of the rebuild release | none |
| 14 | Today's four behaviour bugs are fixed on `main` now, as four small PRs: pull request events shared across blocks (I5), OAuth expiry detected by substring (B2), the test CLI dropping all but one auth reference (A1), opposite `gitAuthId` precedence in two blocks (A2) | against `main`, all ready (runbooks-reviewer passed): #666 (A2), #667 (A1, plus tests from review), #668 (B2), #669 (I5). Each failed nothing but the review's untested paths, now tested |
| 1 | A headless engine in the core | #496 |
| 2 | Four classes plus five capabilities | #496 |
| 8 | Command and Check outputs declared through an `outputs` prop | #496 |
| 10 | A top-level `blocks/` folder | #496 |
| 11 | A `repository` prop; `gitAuthId` kept | #496 |
| 7 | No click when pins match; confirm when the block pins nothing (`confirmsDetected`) | #501 |
| 12 | MCP baseline is the in-app server's ten tools (`BASELINE_MCP_TOOLS`) | #502 |
| 18 | More than one window left out; the protocol is session-scoped | #502 |
| 13 | CLI named `runbooks`, `runbooks-test` kept as an alias | #503 |
| 3 | Baseline is today's behaviour with the nine ruled changes applied | #509 |
| 5 | `*AuthId` aliases kept with a warning, no removal date; fixtures keep them | #510 |
| 17 | Finish needs a clean success; gh and az still read their own config | #510 |
| 9 | Ruled by the human (2026-11-26): env only, and then no `{{ }}` checks in scripts ("we only have a few runbooks in public and we manage them. We can retire the old logic entirely and rely on env vars"). A script runs as written: Runbooks neither fills in nor checks a `{{ }}` in it, and a script makes no edges. A value reaches a script only through `env`, whose values are templates | #588 built the old recommendation; #598 closed; #621 to #623 build the ruling |
| 15 | Ruled 2026-11-26: **Windows is supported**, so blocks run there. That needs Windows CI for the engine and blocks, scripts that run on Windows, and a signed Windows build (follow-up row below). Until those land, environment names compare case-sensitively, as #539 built | #539 |
| 6 | Saved sessions keep form values and credentials, drop run history from older versions | #544 |
| 16 | One repo, one version for all binaries, hashes checked against the release's `SHA256SUMS` | #656 |

Other rulings, not among the 18:

| Ruled | What | Where |
|---|---|---|
| 2026-11-26 | `<style>`, `<meta>`, `<base>` and `<link>` in a runbook are refused ("refuse it") | #640 |
| 2026-11-26 | The plugin protocol stays at version "1" | #641, #663, #670 |
| 2026-11-27 | A reload keeps the session's trust while it is open, for the new hash ("Keep trust in watch mode"), and `ReloadFiles` is person only | #681, #684 |
| 2026-11-27 | `--disable-live-file-reload` keeps only named script files at their text; inline commands reload ("Only script files") | #682 |
| 2026-11-27 | Saved trust after a watcher reload: "This session only". Only a hash a person trusted (`TrustSession`) or chose (`ReloadFiles`) is saved as trusted, so reopening a runbook the watcher reloaded asks again | #684, #685 |
| 2026-11-27 | Work product 0.13, the prototype, is done ("you finished the final result") | Work products |
| 2026-11-27 | Inputs H1, "Defaults until Submit": a form's readers get its starting values until its first Submit, then each change live, as today. This reverses the first half of choice 34 (#532's values live before Submit); a person's edit still un-reviews a value an agent set | 3k2b |
| 2026-11-27 | Inputs H2: a malformed form setting is a configuration error, not a warning: a non-integer `order`, a non-boolean `x-locked` or `x-hidden`, a malformed `x-show-when`, `x-sections` naming no section, a duplicate variable name, a `prefilledVariables` name the form lacks | 3k3 |
| 2026-11-27 | Inputs H3: `runbooks test` reads `boilerplate.yaml` as well as `boilerplate.yml`, as the app does | 3k4 |
| 2026-11-28 | Google and Azure gain a federated (OIDC) sign-in method each, as AWS takes OIDC keys through `credentials` with `sessionToken`. With valid credentials, the `[account]` scenarios set up each detection path a plugin reads (a profile, the SSO cache, gcloud ADC, az's config folder) and check each is found. The human: the AWS OIDC path "was meant as a test fixture. The intent was to be able to fetch the ephemeral access key/secret and session token and feed it into the interface as if the user pulled it from their own sso portal or profile. That said, it could be useful for hosted/agentic runbooks. Build it for all of them but make sure we are testing as many auth paths as possible when we get valid credentials (i.e. set up a profile and try to read it)." | Track A; runbooks-plugins |
| 2026-11-28 | The Google plugin takes a service account key with no `project_id`, the project coming from the field or a pin: accepted | runbooks-plugins |
| 2026-11-28 | An agent that runs a reader of a form not yet submitted is refused, with a reason naming the form (recommended option) | row 3o (3o3) |
| 2026-11-28 | A fuzz `list`, or `map` without `schema`, stays JSON text, as today (recommended option) | #708 |
| 2026-11-28 | Each fuzz value's size (`length`, `count`) is capped, refused at its line in `runbook_test.yml` (recommended option) | row 3v |
| 2026-11-28 | Owner only on Windows means the user, SYSTEM and Administrators: accepted | runbooks-plugins #58; the engine's stateDir |
| 2026-11-28 | Admonition fills its templates: "Admonitions should be allowed to render templates." This reverses #718's rule for display blocks | rows 3s, 3t |
| 2026-11-28 | Admonition ports today's three behaviours: its description and markdown children, the fade on close and confirm, and markdown in its title and description ("port today's behavior") | row 3t; #721 decisions 1 to 3 |
| 2026-11-28 | Admonition's "Don't show me this again" keeps its three differences from today's ("keep") | #723 |
| 2026-11-28 | A sign-in block fills the templates in its props: "We should render templates for sign in blocks so we could set regions or projects/accounts/subscriptions for example." This reverses #725 | rows 3s, 3u |
| 2026-11-28 | AwsAuth's outputs stay identity only ("keep") | #730 |
| 2026-11-28 | The common auth view replaces today's AwsAuth layout ("keep") | #732 |
| 2026-11-28 | A `{ block }` detection source must name a block that runs: "keep, make sure docs are updated" | #739; row 3u |
| 2026-11-28 | A credential block's detection goes past a login that lacks what it requires, to later sources: "A missing scope will break the runbook if we declared we need it. We should cycle credentials if possible." When none meets it, the first such login outranks a refusal (my choice, #744 decision). Within a source, the plugins cycle their identities the same way | #744; runbooks-plugins #59's rework, #61, #62 |
| 2026-11-27 | The credential contract's `[account]` cases (choices page 11): the human provides test credentials for the first setup and a supervised run; later, CI fetches ephemeral OIDC credentials to set up the fixture. They are not expected to run locally | Follow-ups owed |
| 2026-11-28 | The choices page (85 entries, https://claude.ai/artifact/JEuPt5qqeeB22XVE6c8SpL): every suggestion accepted ("from the doc, I accept all defaults except the #11 decision we made earlier"); #11 and #34 stand as ruled on 2026-11-27. Among them: GitClone declares `push` only where it pushes to an empty remote (#1); the plan's line 218 now reads `instruction(p, reads: TaskReads)` (#4, edited in the plan); AWS SSO and role logins come back after a restart as plain keys, an encrypted token store later (#69); the plugins keep `unsafe_code = "forbid"` and set the Windows state folder's ACL with `icacls.exe` (#70) | the choices page; Follow-ups owed |
| 2026-11-28 | The window's form ports four of today's ten differences, (b) a locked and an inherited field told apart, (d) an options list as a popover with search and chips, (f) an entry count and "No entries added yet.", (j) Reset in the label row ("It reads better", after an example page), and keeps six: (a) an engine error shows at once, (c) no Show toggle on a sensitive field, (e) each remove button names its entry, (g) Submit stays after a submit, with Undo Submit, (h) a folded section with an error stays folded and says so, (i) no per-field Reset without a default or on a sensitive field | row 3w; #711 to #713 |
| 2026-11-28 | A runbook file over 256 KB is refused ("256KB for now is a fine cap"); MDX parse performance is a follow-up after the rebuild | row 3x; Follow-ups |
| 2026-11-28 | Proxies stay all or none: no no-proxy list in the credential contract "until we get a feature request" | none |
| 2026-11-28 | The old tree's flaky `electron/e2e/sessions.spec.ts:406` gets no fix and no row ("if we destroy the test then don't bother"): phase 6 deletes it | none |
| 2026-11-28 | `RUNBOOKS_TEST_INSECURE_SESSION_KEY=1` works only in an app that is not packaged ("keep it") | #741 |
| 2026-11-28 | The plugins' OIDC plan, D1 to D9 as recommended ("agree with all those auth decisions"): D1 a run gets a copy of an `external_account` document; D2 Google subject tokens from `file` and `url` only, `executable` and `aws1` refused; D3 the principal without impersonation is probed against a real pool first, and a new identity kind would be a contract change here; D4 `federatedToken` is a field of Azure's `service_principal`; D5 Azure env renews a federated login from its file or request URL; D6 AWS web identity is built, profile and env; D7 no AWS SSO cache case; D8 AWS profiles stay a sign-in method; D9 the new fetches take each plugin's timeouts and attempt limits, through the proxy | Track A; row 100b |
| 2026-11-28 | The ten baseline MCP tools: "Break, generated". Their names stay; their arguments and results come from the protocol, with no adapters; `mcp.mdx` and the release notes say so, and the agent-access e2e gets a behaviour-change patch | #767 |
| 2026-11-28 | Google workload identity federation: "Only from your own env". No URL is taken from the document; a file or url `credential_source` is accepted only from the environment, ADC, gcloud or a values source, and refused in a pasted sign-in document | plugins #71; row 4k |
| 2026-11-29 | Every behaviour change listed stays ("keep all of them"): DirPicker's (a) to (d); Finish's (both `command` and `path` an error, an `autoCollapse` Finish never celebrates, an `<Inputs>` in its next steps a block of its own, no confetti for a block drawn finished); an Iframe with `outputs` gives its page sensitive values as `<redacted>` | rows 4b, 4e, 4d |
| 2026-11-29 | A lost default title is accepted "as long as we make the new blocks require a title": the 12 blocks with a default title today require `title` (AwsAuth, GoogleAuth, GitAuth, GitHubAuth, GitLabAuth, Finish, GitClone, Prerequisites, GitPullRequest, GitHubPullRequest, GitLabMergeRequest, DirPicker), and a baseline fixture that leaves one out gets the `requiredTitle` behaviour-change patch | #824, #825, #827 to #829, each block's row |
| 2026-11-29 | The lead's choices, rows 98 to 109: accepted | Choices of my own |
| 2026-11-29 | A sixth agent fixes runbooks-14's whole-branch review ("Add a 6th agent specifically to address it's findings"), all 48 findings ("cycle through them"), Tier 1 first | row 4t |
| 2026-11-29 | Today's look is ported now ("Port the look now"): the kit and theme first, then the built blocks restyled; every later block PR shows today's block beside the new one, and matching it is part of its Done when | row 4s |
| 2026-11-29 | The remaining blocks are built now, one agent each ("keep going with the remaining blocks"): TemplateInline, AzureAuth, GitAuth, GitPullRequest, ShowWhen | rows 4h, 4l, 4m, 4j, 4q |
| 2026-11-29 | Vercel's red holds no rebuild PR until the cutover ("we're not redeploying vercel's docs until we do the cutover") | every rebuild PR |
| 2026-11-29 | AzureAuth requires `title`, a 13th block beside the 12 ("match azureauth in requiring titles", relayed by runbooks-reviewer) | #940, #945 |
| 2026-11-29 | The fixes #860 waited on go first ("prioritize work unblocking #860's merge"), then the #972 and #988 fixes (the second relayed by runbooks-reviewer) | the merges of 2026-11-29; stack #1061's order |
| 2026-11-29 | No fixes to `main` or the old app: the rebuild replaces it | none |
| 2026-11-29 | Only a stack's tip runs CI, and its green covers the PRs below it; their runs are cancelled | #1062, #1112 to #1114, #1116 |
| 2026-11-30 | `githubAuthId` takes the scope `"git"`, as `gitAuthId`, and `gitAuthId` is the written name: "githubAuthId sounds like it should be replaced by a more generic "gitAuthId" to eventually be superceded by envFrom. Let's for now replace githubAuthId with gitAuthId to be more generic and accept both as you recommend" | #1181, #1182 |
| 2026-11-30 | No PR in a stack gets a status of its own, and the work is on the stack's top: "Leave the pr statuses alone, we'll work on the top of stack only" | every stack |
| 2026-11-30 | A GitHub or GitLab list stops at an overall deadline: "A github/Gitlab List should have an overall time limit of 2 minutes" | #1269, #1575 |
| 2026-11-30 | Form defaults hold no template functions, only references, `if` and `eq`: "I accept dropping template functions in form defaults". Overruled on 2026-12-02 (2c's follow-up, below) | #1216 (row 3k8, #1214 to #1222) |
| 2026-11-30 | The command preview is to be built: "add the command preview." The command preview's contract and engine are built | #1554 to #1556; its frame, docs and e2e: Follow-ups owed |
| 2026-11-30 | A runbook test skips a block only where the skip is the test: "For test skips: if the skip is the test (ie testing the skip itself and downstream effects works correctly) then this is fine." Later that day, of the lead's definition (a skip passes only when the skip is the behaviour under test; a step CI can't run runs against fakes): "I accept your definition of skip." (the human, 2026-11-30, in the lead's session) | scripts/test-files/skips.ts:1-5; #1635, #1638, #1639, #1652, #1653, #1665, #1666, #1669, #1678 |
| 2026-11-30 | Tests cover every block and the core interactions between blocks: "Make sure we have full coverage of all blocks and core interactions between our tests." | Follow-ups owed |
| 2026-11-30 | An agent that reads events learns that a hidden value was typed, how many times and when, so the rhythm of its typing, and never a character of it: "accept the hidden-value typing" (the human, 2026-11-30, in the lead's session) | `NextRunVersion` (packages/core/src/engine/protocol.ts:296-302) |
| 2026-11-30 | The old app is removed before the rebuild syncs with `main`: "Remove the old app first before main sync." (the human, 2026-11-30, in the lead's session) | row 6.5, before the sync |
| 2026-11-30 | main reads PATH from the login shell again for a Prerequisites block's check and at every switch to the app: "Reread path on a prereq block and every switch to the app" (the human, 2026-11-30, in the lead's session) | #1280 (each switch), #1548 to #1552 (a check) |
| 2026-12-01 | The old GitAuth behaviours the rebuild wrote and never called: "1, drop. 2, drop, 3, build. 4, change the wording. 5, build other instance now, drop recent hosts." Dropped: trusting each CA file glab's config names (1), the degraded sign-in past a TLS error (2) and the remembered hosts (5); built: main reads the OS trust store again (3), the TLS error's new wording (4) and Other instance (5) | `caCertHarvest`, `degradedSignIn`, `recentHosts` (baseline/behaviour-changes.ts); stacks #1613 and #1618, #1623 to #1680 |
| 2026-12-01 | A cancelled rerun of a finished block leaves it Cancelled, not done, and doesn't put the earlier run back; the blocks that read its outputs keep the earlier run's: "(b), if you cancel a finished block then it's no longer done. We can't make guarantees about what state or side effects the canceled run left behind." (option (b) of the lead's R7) | #1593, #1594 (`BlockView.keptOutputs`), #1596 |
| 2026-12-02 | Each session's local pages keep storage of their own ("Each session should keep it's own storage"): a new session of a runbook (Reset Session, or the next launch after a finished run) starts them empty, where today's kept one storage per runbook | `pageStoragePerSession` (baseline/behaviour-changes.ts); #1690 |
| 2026-12-02 | A theme chosen in the rebuild doesn't reach an earlier version, which kept it in the window and in theme.json: "accept", answering "confirm the theme chosen here doesn't reach an earlier version, or accept it as a consequence of the plan" | `themeInSettings` (baseline/behaviour-changes.ts); #1690 |
| 2026-12-02 | GitClone, cloning into a folder already there, asks to Delete & Clone, Use existing or Cancel: "Now that we have session folders we should give the option to delete+clone to force a start over/ use existing / cancel if we try to clone an existing repo." | `existingFolder` (RunBlock, RunResult, BlockView); #1703, #1704 |
| 2026-12-02 | Template's button reads Generate on its first run and Update on each one after, and shows a live diff of what a run would change, to review before it applies: "For the template change, let's compromise. On first activation the button shows "Generate", subsequent activations the button shows "Update". Let's show a "live diff" to be applied we can review." It answers "no render until a run" (blocks/template/docs.mdx:106, "Generate is a click"), and changes `templateGenerate` (baseline/behaviour-changes.ts:181, "It renders only on a click on Generate") | Follow-ups owed |
| 2026-12-02 | The welcome button's install failure is said in the window, as an alert, as today's says it (electron/e2e/system.spec.ts:231): "Keep it as an alart" | #1702 |
| 2026-12-02 | GitClone adopts an existing checkout from any path, an absolute one included, where the rebuild takes only a folder in the session's working folder (#831, request R2): "B: adopt by a fast local clone into the session folder" (item 1 of the form of 2026-12-02). It changes `localCheckout` (baseline/behaviour-changes.ts:186), whose `after` it contradicts | Follow-ups owed |
| 2026-12-02 | Template's hooks don't run (its docs' "Hooks don't run"): "Keep: hooks don't run" (item 2a of the form of 2026-12-02) | #901 |
| 2026-12-02 | Template's files stay inside the output folder, and a dependency's folder inside the runbook's (its docs' "Files stay inside"): "Keep" (item 2b of the form of 2026-12-02) | #901 |
| 2026-12-02 | Template's values render as templates again, as today's: a typed `{{ }}` becomes a chip, with today's chip styling, and a waiting chip links to the block it waits on: "C. Today's behaviour in full [line break] Typed {{ }} renders as a template and becomes a chip, and linked defaults get a chip for each part. - but also we should adopt the previous styling for chips. The new one is inferior. Make it so "waiting" chips link you to the block that it's waiting on" (item 2c of the form of 2026-12-02, ruled after the explainer page) | #1721 (typed values render), #1723 (parts contract), #1724 (window chips and docs); stack #1725 |
| 2026-12-02 | Form defaults take template functions again, under the same template rules as typed values, as today's, and the contract says so; outputs a Template renders stay data, unruled. The lead asked: "Under C, typed values can use functions again. Should defaults be able to use them too?" The human: "yes, update the contract". It overrules 2026-11-30's "I accept dropping template functions in form defaults" (2c's follow-up) | #1722 (functions in defaults); stack #1725 |
| 2026-12-02 | Whose value wins a variable Template shares with a block `inputsId` names, where the rebuild's own form wins (its docs' "The template's own form wins"): "Today's: the other block's value wins, read-only. Note: This is specifically to give the author of the runbook an ability to hard-wire values without an ability to overload by the operator." (item 2d of the form of 2026-12-02) | Follow-ups owed; #761 |
| 2026-12-02 | Template reads its files as text, so a file's executable bit is lost and a binary file changes (its docs' "Files are text"): "Keep the executable bit and copy binary files as they are" (item 2e of the form of 2026-12-02) | Follow-ups owed |
| 2026-12-02 | Template's and TemplateInline's Generate get a time limit: "Add a time limit, matching the command preview's" (item 3 of the form of 2026-12-02) | Follow-ups owed |
| 2026-12-02 | TemplateInline in instruction mode renders a file only for a session trusted before, and otherwise gives the template: "Keep" (item 4 of the form of 2026-12-02) | #1023 |
| 2026-12-02 | TemplateInline's copy buttons: "Bring back today's two buttons now" (item 5 of the form of 2026-12-02) | Follow-ups owed |
| 2026-12-02 | A show condition can't read a sensitive output, and a sensitive value compares as `<redacted>`: "Confirm" (item 6a of the form of 2026-12-02) | #952 |
| 2026-12-02 | An agent can't run a hidden task: "Confirm" (item 6b of the form of 2026-12-02) | #952 |
| 2026-12-02 | GitAuth doesn't switch provider in place: "Keep" (item 7a of the form of 2026-12-02) | #992 |
| 2026-12-02 | GitAuth doesn't read gh's and glab's files when the CLI is missing: "Keep" (item 7b of the form of 2026-12-02) | #992 |
| 2026-12-02 | GitAuth doesn't follow glab's renewed token: "Keep. Note: we need a special error or similar when a git auth expires to tell the user what just happened. Also, clone/push blocks need the ability to click a link to go to the gitauth block that it relies on if it errors" (item 7c of the form of 2026-12-02) | #992; the note: Follow-ups owed |
| 2026-12-02 | What a string `oauthClientId` means: "Today's: for its host, or github.com" (item 8 of the form of 2026-12-02) | Follow-ups owed |
| 2026-12-02 | GitPullRequest's base branch when Base Branch is empty: "Today's: the checked-out branch" (item 9 of the form of 2026-12-02) | Follow-ups owed |
| 2026-12-02 | Plain-http GitLab instances: "Refuse http:// unless the runbook explicitly opts in" (item 10 of the form of 2026-12-02) | Follow-ups owed |
| 2026-12-02 | Pinning the boilerplate CLI: "Pin each download by SHA-256 too" (item 11 of the form of 2026-12-02) | #1707 |
| 2026-12-02 | The app's data folder at the cutover: "Share today's folder" (item 12 of the form of 2026-12-02) | Follow-ups owed |
| 2026-12-02 | testdata/kitchen-sink as a 39th frozen fixture: "Add it" (item 13 of the form of 2026-12-02) | #1708 |
| 2026-12-02 | A failed read of the login shell's PATH: "Show a notice in the window" (item 14 of the form of 2026-12-02) | #1709, #1710 |
| 2026-12-02 | A runbook test's answer to GitClone's folder question: "Keep the test's answer path-less" (item 15 of the form of 2026-12-02) | #1703, #1704 |
| 2026-12-02 | rebuild/main builds no release until packaging lands: "Is it OK that rebuild/main can't build a release until packaging lands? A. Yes" (item 2 of the second form of 2026-12-02); the lead owns the packaging row (6.6) | row 6.6; release.yml's guard (#1776) |

Choices of my own that need a ruling (not among the 18). All 85 built so far, each with the decision, a suggestion, what it means and the suggestion's impact, are on the page https://claude.ai/artifact/JEuPt5qqeeB22XVE6c8SpL (2026-11-27), numbered 1 to 85; the human rules by those numbers, and an entry not ruled stays as built. The rows below are this index's list; the page's entries it lacked are added at the end as "Page n".

| Choice | PR |
|---|---|
| An expired credential withdraws its env (today it stays published while shown as failed) | #501 |
| `act_on_block` actions with no generic command (GitClone `use_local_checkout`, GitPullRequest `push`/`delete_branch_and_retry`, Iframe, Admonition) settled per block in phase 4; Chapter settled with none: an agent's approval request shows the block's page (row 4a) | #502 |
| The baseline gate also runs the two step 0 e2e specs (27, not the plan's 25) | #509 |
| `$RUNBOOK_ENV` takes multiline values as `NAME<<DELIMITER` (the plan says only `KEY=VALUE`) | #510 |
| `$RUNBOOK_ENV` may set `PATH`; a block takes it only by naming the writer in `envFrom` | #510 |
| A block whose `envFrom` source has not run is Blocked, as for `dependsOn` | #510 |
| Every block that reads or writes a repository names it, not only pull request blocks on two-repository pages | #510 |
| Packages are TypeScript projects with `paths` exports and references, not Bun workspaces (a workspace link makes any import resolve) | #511 |
| `blocks/core` is its own package, `blocks-core`, so `core` can import the contract without a cycle | #511 |
| A domain test that runs against a real layer moves to `platform-node/src/integration/` | #512 |
| The registry is a module of re-exports keyed by tag; `registryProblems` checks name = tag | #513 |
| Only display blocks must have a view; the other classes fall back to their class's view | #513 |
| A view also gets its rendered markdown `children` | #513 |
| The id comparison lives in the `BlockId` schema, so ids compare with `===` | #514 |
| The extractor returns every occurrence; `outputsRead` merges | #515 |
| An unknown prop is a warning, not an error (four baseline fixtures use one) | #516 |
| Shared props apply by class and effects, not per block | #517 |
| `*AuthId` aliases are `envFrom` sources after `envFrom`'s own; code in `parse.ts` (decision 5) | #517 |
| A person's change un-reviews an agent's value (differs from today). The first half, form values live before Submit, was reversed by H1 (#702): readers get a form's starting values until its first Submit | #532, #702 |
| A malformed `$RUNBOOK_OUTPUT`/`$RUNBOOK_ENV` line fails the run (today it is skipped) | #540 |
| Instruction mode copies a command by selection (`user-select: all`), with no Copy button: the page holds no clipboard permission. A button needs the permission allowed, or main to copy | #665 |
| A done task or credential block folds when it asks to (`autoCollapse`), so Finish and Template now fold; a form never does | #664 |
| The in-process transport serves one server per client with its origin fixed at creation, and caps no calls in flight | #566 |
| Command's definition lands in phase 2 so phase 2's Done when holds as written; phase 3 adds its view | planned |
| `runbooks test` refuses before running anything when a test file is invalid; `error_contains` needs `config_error`, `missing_outputs` needs `blocked` | #569, #570 |
| Transport errors end a plugin's session; a remote error ends only its call; a call given up ends the session (closing standard input is the only cancel) | #571 |
| The owner kills the plugin's POSIX process group after the grace; on Windows only the plugin | #572 |
| A request line past the cap fails only that call; no cap on calls in flight; errors never quote a plugin's output | #572 |
| The plugin-binary lint is lexical (a string holding `runbooks-<kind>-`) and covers the packages; blocks cannot import `child_process` at all | #573 |
| Per-method limits, sent in `configure`: configure 30 s; detect, targets, select, env 120 s; signOut 60 s; signIn 15 min. The engine waits each plus configure plus 10 s | #574 |
| A credential plugin runs with the base environment plus its own block's `envNames` from the process environment | #576 |
| The engine makes each block's state folder 0700 and refuses one others can read | #576 |
| The fake works at the wire level (`PluginHandler`), in memory and as a process, so engine tests run the real client | #579 |
| The client looks for secrets it knows (8 characters or more, the last 256) in identities, targets, prompts and errors; a prompt holding one ends the sign-in | #578 |
| A plugin started again must describe the same levels, names and requirements | #578 |
| A provider name outside its block's `envNames` and outputs makes the block unavailable; `envConflict` warns once per pair of blocks | #581 |
| A call in flight when standard input closes gets no answer (with runbooks-plugins) | #582 |
| Track A's lock PRs open on the stack's top once plugins 0.2.1 is released. Phase 3 started first: the release is the human's, and nothing before the app runs a real plugin reads the lock | row 98 |
| The lock is `{ plugins: PluginEntry[] }`; fetch is all or nothing and removes unpinned plugin binaries; bump takes the plugins from `SHA256SUMS` (only `<bin>_<ver>_<os>_<arch>[.exe]` entries: since plugins #46 it also lists `*.schema.json`, which the schema byte check reads), cross-checked both ways with the API's digests | rows 90, 91 |
| Plugin settings: AWS `defaultRegion`; Google `defaultRegion`, `defaultZone`; Azure none. No settings declaration in the contract (with runbooks-plugins: a refusal names the valid ones) | phase 3 |
| After a restart an AWS SSO or role login comes back as plain keys that cannot refresh: carrying the SSO token needs a secret at rest in `stateDir` (not built) | runbooks-plugins resume follow-up |
| runbooks-plugins keeps rust-base's `unsafe_code = "forbid"`: Azure's process tree uses std plus `/bin/kill` and `taskkill.exe`, not the approved libc/windows-sys FFI; Windows ACLs on `stateDir` wait on the same ruling | runbooks-plugins #24 |
| An unknown block is one error per use; a regex prop value is `badProp` | #517 |
| Edges name blocks by index | #518 |
| `githubAuthId` on a block with its own git-credential prop (GitClone, GitHubPullRequest) is that prop's alias, not an `envFrom` source | #517 |
| A cycle is one error per set of blocks that wait for each other, at its first block, naming the shortest loop | #521 |
| `syntax`, `notAllowed`, `unknownBlock`, `versionRequired` and `tooDeep` (#652, more than 100 levels: #653) refuse the runbook; every other error stops its block (`Misconfigured`), and the second of two blocks with one id is the misconfigured one | #522 |
| Parsing takes two steps so the loader reads only the files blocks name; a missing or outside file is `badFile` at its prop; a folder hashes as `hashTemplateDir` | #523 |
| The block-name lint counts the baseline's 21 blocks before they land, counts code (a string equal to a tag or holding `<Tag`, a key, element or export) and not comments or imported names, and covers the packages only | #526 |
| A `views.ts` entry is one line naming its folder | #526 |
| Command lands in phase 2, so its PR carries phase 2's Done when | #589 |
| The baseline keeps `ShowWhen` as a display stand-in | #585 |
| A child killed by a signal exits 128 plus the signal's number; past 8M unread characters the child's pipes pause | #594, #596 |
| A line over 64K characters comes in marked pieces; parsers read whole lines through `wholeLines`; a caller that never reads keeps every line | #596 |
| A file a block names is capped at 1 MiB, a folder at 8 MiB, 2000 entries and 16 levels; file and folder hashes are tagged apart | #595 |
| `block.ts` may import no Node built-in, pure ones included | #597 |
| Command keeps no per-run log file; a declared output never written fails its consumer; an inline command's template error says "The command, line N" | #597 |
| The Azure plugin fails `detect` when `az account list --refresh` fails (today warns and goes on) | runbooks-plugins, for #520 |
| Page 16: Files are read once, at open | #587 |
| Page 17: A task gets only the outputs it names | #587 |
| Page 22: Copies into `$GENERATED_FILES` | #603 |
| Page 23: `$REPO_FILES` and where a Command starts | #603, #605 |
| Page 25: Any nested form feeds its task | #599 |
| Page 26: A block's file list | #602, #604 |
| Page 28: Environment size limits | #644 |
| Page 29: Cancel waits for the script to stop | #674 |
| Page 30: Long log lines are cut | #672, #673 |
| Page 31: What an `env` value may hold | #621 |
| Page 32: What `exclusive` holds | #679 |
| Page 33: testdata declares its outputs in place | #680 |
| Page 35: An empty optional field still gives its output | #647 |
| Page 36: Which reads hold a block | #678 |
| Page 42: `envFrom` takes one id or a list | #592 |
| Page 43: Ids that differ only in case | #591 |
| Page 44: YAML aliases | #593 |
| Page 46: SIGTERM and forced stops | #643 |
| Page 47: `validate --output junit` | #627 |
| Page 49: Where the rebuilt app keeps its data | #648 |
| Page 50: Permissions and outside links | #648, #650 |
| Page 53: A second launch | #660 |
| Page 54: Opening a runbook from a URL | #660 |
| Page 55: Images and media | #651 |
| Page 56: Author styles and unknown elements | #650 |
| Page 57: Which blocks send props to their views | #646 |
| Page 58: The trust prompt's words | #671 |
| Page 59: Where outputs show | #675 |
| Page 60: Quitting waits for scripts | #649 |
| Page 62: A lost login | #609 |
| Page 67: Running a copy of the plugin binary | #635 |
| Page 71: The engine watches and diffs | #681 |
| Page 72: A reload keeps unchanged blocks | #681, #684 |
| Page 73: Agents can't reload | #681 |
| Page 74: Reload takes the bytes the diff showed | #685 |
| Page 75: A changed form's values need review | #684 |
| Page 76: Two opens of one runbook | #615 |
| Page 77: A damaged sessions database | #624 |
| Page 78: Settings are imported once | #619 |
| Step 3's fixtures are found, not listed: every folder of Command's, AwsAuth's, Inputs' and Admonition's testdata, and feature-demos/admonition; `LEFT_OUT` names command/stop (a signal harness) with why | #784 |
| The window's fixture driver types a list's items and a map's entries with Add, so all 19 fixtures run in the window too | #785 |
| A script task's pieces live in the core (`domain/exec/scriptTask.ts`), below the blocks, for Command, Check and Finish (the Check row's R1, the lead's ruling) | #790 |
| A task names its run in its own words with one contract field, `TaskBlock.labels { run, running }`: fixed words, on tasks only (R3, the lead's ruling) | #791 |
| Check's status line says "Checking" with no ellipsis, as Command's "Running" has none | #793 |
| Chapter's pages, the Chapter agent's requests R1 to R4: a display block names itself a page with its noun (`DisplayBlock.page`), the parser refuses a nested one (`nestedPage`), the document marks each page, and the window pages by them, naming no block. A misconfigured page shows its content under its errors, as today (the agent's decision 2, reversed); an agent gets no `show` action (decision 3) | #806 to #812 |
| A block's `since` is its first release: DirPicker 0.6.0 (6519f037), Finish 0.28.0 (73cda10c), Iframe 0.24.0 (6ffb4890) | #798, row 4e, row 4d1 |
| A form's folders list one at a time: a newer request interrupts the one before (`FiberMap`), and `FoldersChanged` names the block only, as the log keeps events by count (runbooks-reviewer) | #796 |
| DirPicker's `path` is refused if absolute, with a `..` part, or with a part Windows reads as `..`, so an agent can't hand readers a path outside the root | #798, #803 |
| A form's or a task's own view takes the place of its markdown children, and the class's default draws below it: one rule, not one per class (Finish's W1) | row 4e |
| Iframe embeds a `<webview>`, not an `<iframe>`: the window's CSP is unchanged | row 4d1 |
| An Iframe with `outputs` is a form through a registry chooser; a page's fields are `setBy: "view"`; a page gets sensitive values as `<redacted>`; auto-submit stays | row 4d2 |

## Waiting on the human

- GitGuardian fails on #1023 (incident 42430260, "Generic Password": the fake values in blocks/template-inline/block.test.ts:502-507). Mark them test secrets in the dashboard.
- GitGuardian incidents 27121678, 33923057 and 33923058, re-raised when the rebuild copied today's tests' fake secrets: mark them in the dashboard too.
- Unruled: four of the changes Template's docs list (blocks/template/docs.mdx:111, :112, :114, :116), which no ruling or item of the form of 2026-12-02 covers: `target="worktree"` names its repository; the block reads the outputs its files name, rather than every output on the page; a `boilerplate.yaml` works; earlier files stay, where earlier versions removed a file the next Generate didn't write (the Template stack, no PR yet, changes this to: Update shows the files it removes). They stay as built until the human rules; not yet asked.
- The PATH notice's design past item 14's "Show a notice in the window" (#1709, #1710): once per failure, a Dismiss, the failure's number in the contract (`LoginPathState`), and the dismissal kept in the page's session storage. It is on the lead's list for the human; no answer yet.
- Whether a red stack tip holds a merge below it (#1062's question): the human's answer of 2026-11-30 covered statuses only.

## Failed attempts

| Check | Attempt | Result |
|---|---|---|
| #573's unit tests in CI | Read the message of a plugin that fails to load from oxlint's output | GitHub's runners default oxlint to its github format, which drops that message; the test asks for `-f default` (907fda47). |
| Generate TS from `plugin/base.schema.json` | `not: { required: [id] }` on notifications | Effect's importer: "Cannot import JSON Schema keyword \"not\"". Rule moved to the transport owner (#499). |
| Decision 9 in CI and review | List the places bash evaluates a word by lexing the script (#588), then patch the misses (#598) | Review rounds 1 and 2 each found classes that still ran a value. The premise, not the patch, failed; the human ruled env only (2026-11-26). |

## Follow-ups owed

| What | Where it lands |
|---|---|
| A block the author's markup pushes aside is reachable, not in view: a cell can put it 100,000 px right, and a tall element far down (#1118) | a later look at row T1f |
| security/execution-model.md's trust banner paragraph describes today's checkbox, not the rebuilt trust prompt (#1118) | the docs pass before the cutover |
| Nothing catches a `.oxlintrc.json` override that turns a plugin rule off: the config tests can't probe a plugin rule through the repo's config, as each rule's root defaults to the repo (#1119) | a tooling PR after row T1n |
| The throwing-globals rule misses an alias: `const J = JSON; J.parse(x)`, `const U = URL; new U(x)` (#1120; none in the tree today) | a lint PR after row T1n |
| No e2e spec opens git-auth/testdata/prefixed, template-inline/testdata/misconfigured or template-inline/testdata/values in the window; NOT_DRIVEN lists them as unopened (#1121) | the e2e specs for those blocks |
| Template's docs say a file's name may read `{{ .outputs.<id>.<key> }}`, but parse.ts's fileReads collects references from the file's text only (#1124) | a Template fix PR |
| `runbooks test` reports a case that died with `durationMillis` 0: runCase's catchCause passes the time it died as its start (#1128) | a CLI fix PR |
| A cut by bytes (readFileUpTo's file heads, shown in scriptChange's diff) can end in part of a UTF-8 sequence, shown as U+FFFD (#1130) | a fix PR after row T1n |
| runbooks-14's Tier 2 findings that row T1 (#1065 to #1108) leaves: 38 (the lead's note: "PluginProcess x2 split") and 42's quit.spec item ("quit.spec raw-engine item"), with VCS_DIRS written three times, at document/files.ts:73, domain/workspace/file.ts:19 and domain/boilerplate/templateHash.ts:53 (#1086); 43 (a), 44 and 46 have rows of their own; 47, the index, is the lead's | a lead row after T1 |
| Iframe's relay bounds each message's size, not how often a page posts (#851); a message over 1 MiB is dropped with no reason shown, and a page isn't told when the engine refuses what it set (#852); `getLastWebPreferences()` leaves out `preload`, so embeds.spec.ts's preload check passes whatever a guest runs (#851) | the next Iframe change |
| Azure, from runbooks-plugins #78 to #80: a federated sign-in's token for another resource (Graph, Key Vault) fails once the federated token expires, before `expiresAt`; `identity.expiresAt` is unset in Azure's detect, signIn and select, only env answers it; `ARM_USE_AKS_WORKLOAD_IDENTITY` isn't read (AKS works through `AZURE_FEDERATED_TOKEN_FILE`) | row 4l |
| An e2e launch fails at start and passes on a rerun: `agent-access.spec.ts` on #858's tree (#858 Gaps), then in CI "The platform failed to initialize" on #843 (admonition.spec), and launch failures on #869, #889 and #925 | it recurs in CI: a fix before phase 6 |
| A block's view copies `Hidden` (and `ViewProps`' shape) from `blocks/views.ts`, which a block may not import (`no-import-between-blocks`); the view map's type checks the copy (#723 Gaps) | the next display view: move the view types into `blocks/core` |
| Hides by runbook path: a URL runbook's hides don't last; a path of many non-ASCII characters can pass the settings file's size; a hide the engine doesn't keep says nothing; two windows hiding at once, last write wins; every settings reader sees the paths (#722, #723 Gaps) | row 3n (settings problems shown); phase 6 |
| No in-app way to show a hidden note again: only by editing `settings.json`, as the old app's localStorage had no undo either (runbooks-reviewer, #723) | phase 4 or later |
| `src/` and its copies in `packages/` drift until the old tree goes | phase 6 |
| Command's `successMessage`, `failMessage` and `runningMessage` aren't drawn in the window, and an input they read holds the block like any own prop (#678 decision 1). When they are drawn, the definition marks which props are only shown, so those hold nothing | with the row that draws them |
| The input wait (#678 Gaps): inputs read in Template's files hold nothing (`fileReads` makes only output references); a path into a field that isn't a map, such as `.inputs.region.x`, waits forever (the old app did too); 15 testdata runbooks read inputs in `env`, and a test that leaves an optional field with no default empty is now held; no e2e shows the blocker. `runbooks test` never meets `Exclusive`, so its words are untested (#677) | phase 4, Template; the phase 6 gate |
| Prerequisites both waits for and holds an exclusive task (#679 decision 1); Check and Finish declare `exclusive` and `process` (#790, #793; the old note that neither prop is built was stale) | phase 4, Prerequisites |
| `runbook-assets.spec.ts` :175 and :197 refused the page's own first asset on CI (run 45944598540 attempt 1, job 140326306044; again on #686, run 46036683789 attempt 1): a possible race between the session's asset host and the first asset request (#651). A person could meet a first image or sound that doesn't load on open | investigate before row 3q |
| The cut note's character count is in UTF-16 code units (#673 review nit) | if it matters |
| Decision 8 for Check: openclaw's Template file reads `check-root-hcl.has_root_hcl`, and script-env's test asserts on `print-title.title`; both Checks write those keys (#680 Gaps). No test checks reads by blocks not yet in the registry (TemplateInline, ShowWhen), and `electron/e2e/agent-access.spec.ts`'s `greet` writes `greeting` undeclared. The authors' table and the old docs lack declared outputs | phase 4, with Check; phase 6 docs |
| The MDXContainer security tests' rendering half (the page shows literal props) | row 3g |
| `rebuild/main` holds `main` to d7136710 (#585, #586); a later sync repeats the merge and the port command in #586's Evidence | before phase 6 |
| A block's errors show in place of its view (#522); #646 sends them | row 3g |
| `showWhenBlock` is no reference: a reference is a wait edge, so `showWhenBlock={{ status: "fail" }}` would wait for its target to pass and hold the block for good. It is a condition on the target's latest result that makes no wait, on Command, Check and Finish (#793 Gaps; #525 removed the old type list) | row 4q, with `<ShowWhen>` |
| `<Iframe>` passes the literal-only check: a test in the Iframe block's folder (#525 moved the core's case to `<Script>`) | phase 4, Iframe |
| The block-name lint reads `baseline/props.json`; when the baseline retires, the registry alone names the blocks (#526) | phase 6 |
| Iframe's outputs (#647): no field can be kept for the window to set, so an agent's `SetValues` can set an Iframe's page fields; a page posting `""` no longer counts as set; `runbooks test`'s `set_outputs` with two outputs on one field keeps the last without a word (runbooks-reviewer) | phase 4, Iframe |
| The baseline's stand-in forms declare outputs over an empty field list (#647): opening a session on one would refuse it | when a stand-in is opened |
| A plugin-backed form needs a read after trust (Layer 3 against the trust rule) | phase 4 (contract change) |
| A person-picked checkout root, and Template targets in it | phase 4 |
| `NodeSessionDatabase` is first wired by the app's entry point; the test CLI keeps no saved sessions (#570) | phase 3 |
| `SetValues` payload (keys, value size) uncapped; a malformed payload from an untyped caller is untested | phase 3, MCP (the first untyped caller) |
| A `LogLines` event's total size is unbounded: every line since the last 250 ms flush, up to 10,000 lines of 16,384 characters (#672); `Events` sends every pending event as one chunk. A `log_*` file line over 64 KiB shows as several lines, each cut (#673) | before MCP (row 3p) |
| The base environment's `PATH` is not refreshed; the heredoc advice in the docs. #1280 reads PATH again from the login shell each time the window comes to the front, for every run from then on (blocks/prerequisites/docs.mdx:177) | done: #1280; the heredoc advice by #1419 (authoring/inputs-and-outputs.mdx:174) and #1402 (authoring/migrating.mdx) |
| `baseline/security-tests.ts`: two tests renamed in phase 2 | phase 6 |
| The test CLI hands `inputs` values to `SetValues` cast `as never`: decode them to the protocol's value type | phase 3 |
| A `runbook_test.yml` file assertion accepts an absolute or `..` path (read only, contains only, 1 MiB cap) | phase 3 |
| The WASM renderer, the new CLI's release packaging and the `runbooks-test` alias binary are not wired; SIGINT handling is untested. #893 wires the WASM renderer (packages/app-main/src/engine.ts:65-72, packages/cli/src/main.ts:25-27), and #643 tests SIGINT (packages/cli/src/main.test.ts:192-253); `just` still compiles the old cli/index.ts as runbooks-test (justfile:49) | #893, #643; the packaging and the alias, the packaging row (6.6) |
| Windows: no process-tree kill for plugins (a job object or `taskkill /T`), no ACL on the state folders the engine makes (the engine owns it: the row on `prepareStateDir`), no Windows CI | decision 15 |
| A stream whose reader stalls stalls the session until a timeout; one group kill after exit leaves a pid-reuse window; a plugin that closes its standard output and ignores stdin's close is stopped after about 10 s, and that kill isn't pinned by #636's test | before phase 6 |
| A plugin's run folder (#635): put `runDir` under userData, owned by the user, 0700, and fail closed if it isn't (a world-writable folder without the sticky bit lets another user swap the copy between close and spawn; `/tmp` may be `noexec`); sweep a crash's leftovers by owner liveness, never by age (macOS kills a program whose file goes early); retry once on `ETXTBSY` if it is ever seen. The first exec of each copy costs about 100 ms on macOS | phase 3, when `runDir` is wired |
| The plugin-binary lint misses a name built without `runbooks-` in one string | if it matters |
| An unknown error kind's raw name, and `values` detection-source values, are not scanned for secrets | phase 3 |
| A bad `RUNBOOKS_OUTPUT` gives `Invalid value for flag --output: "config". Expected: SchemaError(...)`: it names neither the value given nor the variable, and says "flag" though none was given (runbooks-reviewer on #627). Every variable-backed flag does the same, such as `RUNBOOKS_MAX_PARALLEL=abc` | phase 3, with the CLI's help and errors |
| From group 9 (#632 to #634): in block views, `window.` and `self.` get around `no-restricted-globals`; the import ban names `bun`, `bun:sqlite`, `bun:ffi`, not `bun:*`; the graph test covers `block.ts` only, treats npm packages as leaves and takes each alias's first target; `fs.readdir` still lists a folder whole; a walk that stops when its reader stops is untested; `unbornBranchName` has no caller | if they matter |
| `GitCliClient` (a layer) builds git's environment from `process.env`, while the core's git reads `Environment`: make it depend on `Environment` (runbooks-reviewer on #632) | phase 3, when `Environment` is wired |
| `NodeFileSystem.walk`: a file removed between `readdir` and `lstat` fails the whole walk, untested (runbooks-reviewer on #634) | before phase 6 |
| The CLI tests' own temp folder (#631): `expect(os.tmpdir()).toBe(runsTemp)` in `beforeEach` would make the Windows gap fail loudly | with Windows CI (decision 15) |
| `literalOnly` (#640): the `style` prop is allowed, so a fixed full-window `div` could still cover the trust banner (inferred: jsdom has no layout); `<fencedframe>` and `<portal>` are not refused; the old tree's `src/remarkLiteralOnly.ts` has the same gaps | phase 3, with the tree walker; the old tree in phase 6 |
| The contract suite's refresh case (#641) needs an `account.refreshable` scenario: only aws can give one, a `profile` sign-in whose role has `duration_seconds = 900` (about a 10-minute wait, a real account). The suite should say so when a scenario gives `account.refreshable` and the first `env` has no `expiresAt` | the lock PR (row 98) |
| A block can still call a core helper that throws (#642). #1091 makes `JSON.parse`, `URL`, `RegExp`, `BigInt` and `die` in block code fail lint | if it matters |
| Dev mode is not wired to `fakeCredentialProviders`; `just dev` does not fetch plugins; nothing reads the shipped `plugins.lock` | phase 3 |
| Bump `resources/plugins.lock` to the plugins release that sends `envValue.file` | track A, when released |
| Real Developer ID signing and notarization with `mac.signIgnore` | the first release run |
| A large org's target list can pass the 1 MiB line cap (the plugins answer `internal`): page `targets` | a later contract change |
| Inferred from that review: the second Ctrl-C or SIGTERM (reproduced, fixed in #643) and `valueLength` over `MAX_ARG_STRLEN` (reproduced, fixed in #644). Run files 0644 in tmpdir was not reproduced: the run folder is 0700. `agentAccess`/`confirmAgentRuns` not read stays the gate before MCP | row 3o |
| `runbooks test` (#643): SIGHUP isn't handled; `validate` prints "Stopped at once" on Ctrl-C though it runs no script; a child whose `error` event fires after it spawned stays in the spawner's kill set (the pid-reuse window) | if it matters |
| The app's quit: the spawner's exit hook SIGKILLs a stopped script's group at once, and Electron doesn't wait for ref'd timers, so the quit should wait for the stops' grace or say it can't (runbooks-reviewer on #643) | row 3e |
| The environment bound (#644): Windows' 32767-character limit on one variable isn't enforced; on Linux with a stack limit under about 4 MiB the real total is below 983040 bytes; `sizeProblem`'s doc comment breaks after "`totalBytes`. The" | if it matters; the comment at the next touch of env.ts |
| `instruction` unwraps no value only by its doc comment (#645). When a second block has an `instruction`, a test runs every registry block's `instruction` with a fake secret in `values` and looks for it in the result (runbooks-reviewer). Instruction mode's first caller (#665) has only Command, whose block test checks a fake secret | the next task or credential block (rows 3j, 3m) |
| Untested in #664, each a mutant that passes every test (runbooks-reviewer): a link into a misconfigured block's children (`framedIn`); the re-reads on `ApprovalRequested`, `ApprovalResolved`, `CredentialChanged` and `FilesChanged`. #1087 tests the folding again | the first view that shows each (rows 3m, 3o); the link test when it is touched |
| runbooks-reviewer's re-review of row 3h, non-blocking: app.tsx's leftover "What a defect the engine sent says" doc comment sits on `ask`'s own (delete it); instruction mode letting `ActOnCredential` or `CancelBlock` through passes every test (add a case to the guard's test); swallowing an interrupt in follow's or ask's `catchCause` passes every test (harmless: nothing reads the store after unmount) | the next touch of each |
| Decision 14's `main` PRs, non-blocking (runbooks-reviewer): #668's handler passing `interval: undefined` for slow_down passes every test (no electron test sends slow_down through the handler); a `refused` OAuth code reaches the person raw, as before; #669's `isMine` keeps a now-redundant `isCurrent()` | the next touch of github.ts's poll handler |
| A form's, a task-with-a-form's or a credential block's view gets no props (#646 Decision 1: they can hold a secret default). A block whose view needs a prop needs a contract addition naming the props a view may get | phase 4, the first such block (DirPicker) |
| `DocumentView` (#646): `validate` reports only the parser's errors, not those found at open; `FieldView` has each field's section but not `FormSpec.sections`' order; `SessionView.warnings` repeats `DocumentView.warnings`; props typed `Codec<P, Schema.Json>` would move the JSON check to the build | rows 3g, 3k; the rest if it matters |
| `boilerplate.yml` readers (`config.ts:388`, `warmEligibility.ts:95`) move to `yamlData` | phase 4, Template |
| `openFileTail.finish()` reads what is left of a log file in one go when the child ends (#594) | before phase 6 |
| No saved session keeps `BlockView.files` (#602): #1364 saves a run's files with it, at most 128 KiB of paths (`savedFilesOf`, packages/core/src/engine/session.ts:1142-1144), and a resumed session lists them again | #1364 |
| Template and TemplateInline report their files as `File` events, so `files_generated` counts them | phase 4, Template |
| Old-tree CI flakes: `GitAuth.switch` Reload (a stale-effect race), and `SessionName.test.tsx`'s refused-name check (#603's first run; on #636, run 45791836449, `aria-invalid` true; on #706, run 46121918218 attempt 1, `toHaveFocus`; `GitAuth.switch` again on #645, run 45820711300) | with the old tree's deletion (no old-app fixes, 2026-11-29) |
| MDX parse performance: `parseMdx` (the MDX library) is quadratic on an expression attribute that holds many braces: 8k references in one `env`, about 150 KB, took 9 s. The 256 KB cap (row 3x) bounds it for now. `envNameConflicts` is O(blocks × edges), and one `dependsOn` naming n blocks grows faster than linear (#638 Gaps, runbooks-reviewer) | after the rebuild (the human, 2026-11-28) |
| Opening a 3200-block runbook takes 42 to 57 times a 200-block one (16 times the blocks), even with #608: something in open or parse grows faster than linear past about 800 blocks. Not investigated | with the bounds (row 97) |
| `if hasKey` stays refused in `env` (runbooks-reviewer). GitClone's optional output: the block always gives it, empty when it doesn't apply, and a script tests `[ -n "$X" ]` | phase 4, GitClone |
| Check must declare `scripts`, so its script makes no edges | phase 4, Check |
| A sessions database that can't be used (damaged, foreign, newer) is only an `Effect.logWarning`; the person must see it, as settings' `problems` | phase 3, when the database is wired |
| A tab indent reads as UNEXPECTED_TOKEN's reason (#646, runbooks-reviewer): say tabs in that reason at the next touch | `yamlData.ts` |
| `metadataElements`' doc comment (#640) says `<base>` hands the window another document to load; it moves where every relative URL in the window resolves (runbooks-reviewer) | baseline/behaviour-changes.ts, at the next touch |
| `app-main` and `app-renderer` (#648): no lint keeps SDK or Node I/O imports out of the renderer beyond its `types: []`; Linux sandbox evidence is the renderer's seccomp mode | if it matters |
| Not pinned yet (#648, runbooks-reviewer): main's refusal of a client certificate | the first block that makes a network request from the window |
| Not pinned yet (#648, runbooks-reviewer): `ELECTRON_RENDERER_URL` honoured only unpackaged | the packaging row (6.6)'s e2e, on a packaged build |
| The IPC transport (#649): an error page commits no `did-navigate`, so the old connection lives until the next load; after a flood the page's client hangs until a reload, as nothing tells it the connection ended; subframe and `<webview>` senders are unit-tested only | if it matters |
| Quitting (#649): SIGINT and SIGTERM to main are unhandled; a second quit during the wait doesn't force; the 10-second cap is untested. (Command's folders now outlast a stopped script, #674.) | if it matters |
| The renderer bundle is 1.28 MB with effect RPC and the protocol's schemas (#649), and grew with the walk and Tailwind (#650, not measured) | if it matters |
| Two stores on one settings file, as two Runbooks, can lose one's change: each writes back what it holds (#625 Gaps) | if a second writer becomes real |
| The login shell's environment (the old app's `populateShellEnv`) isn't read: main passes its own process environment to the engine (#649 review) | before packaging |
| The page's queue is bounded in messages (1024 of up to 1 MiB), not in characters; nothing checks at the type level that `EngineBridge` matches the preload's bridge (#649 review) | if it matters |
| A launch that can't open its runbook says so only on main's stderr, and the window shows the welcome screen; a second launch focuses the first window and doesn't open its runbook (#650) | a protocol change that tells the window; the second launch is row 3g3 |
| A second launch's runbook that fails to open is reported only on the first app's stderr; the second exits 0. After a second launch the window can't return to the earlier session, which stays open in the engine. While it clones, the window says "Asking the engine.", not "Cloning…". Connecting over http waits on the system's connect timeout (75 s on macOS); plink gets no stall options (#660). A reload during the page's first load may log `ERR_ABORTED` (#660). #1288 and #1289's Switch Session… go back to the earlier session: ResumeSession of an open one opens it (packages/core/src/engine/engine.ts:957-970) | #1288, #1289; the rest, with the launch-failure protocol change |
| Decision 15 ruled Windows supported (2026-11-26): a Windows CI job for the engine, the blocks and the e2e; how a script runs on Windows (bash from Git for Windows, or PowerShell, per block); case-insensitive environment names; a signed Windows build; the plugin binaries already ship windows-amd64 | with Windows CI (decision 15) |
| No CI job runs the credential contract suite against the released plugin binaries; it was run on darwin-arm64 by hand (#656). No release builds a Linux arm64 app for the `linux-arm64` pins | track A |
| The welcome screen names a `runbooks` command, which doesn't launch the rebuilt app (in this build `runbooks path/to/runbook` gives #1104's message); task-list checkboxes show their state and aren't saved; dev mode logs "reading 'onMessage'" once, unexplained (#650) | the packaging row (6.6); if it matters; row 3h |
| A link swapped in between the path guard's check and the read is followed, as in the old app; each asset answer holds its file open until read or cancelled, and nothing caps how many; `<source type>` is dropped; on macOS `./ASSETS/` names the folder but stays text (#651) | if it matters |
| Form values nest (lists and maps, from YAML or a prop), and nothing bounds their depth as #653 bounds the tree's | row 3k1a (#698) |
| A tree too deep for the MDX parser itself (about 10000 levels under Bun) is `syntax` with RangeError's reason at 1:1, not `tooDeep` (#653) | if it matters |
| The trust prompt's button stays enabled while it asks: an `asking` flag in `Trusting` should disable it; a block's title, author text, should be quoted in the prompt (#671 review) | with the next trust change |
| A stop holds the session lock for up to its 5 s grace: RunBlock, SetValues, ConfirmValues and ActOnCredential wait; the block shows Running and offers Cancel, and a second Cancel says "It wasn't running, so nothing was cancelled." A "Stopping" state, with the lock released during the stop (#674) | before MCP (row 3p) |
| The window doesn't draw `BlockView.files`; Command's docs.mdx says "click **View Outputs**", the old app's words (#675) | row 3q; phase 6 docs |
| In watch mode an edit on disk that a reload takes runs without a new look while the session is open (ruled: trust kept for the session). Writes outside the protocol, such as an agent's file edits, are then guarded only by agent run confirmation | row 3o |
| Row 3j2's gaps: a named folder that grows past 2000 entries after open stays watched whole; a save between a reload's read and the new watch is missed; a named file that becomes a folder isn't watched inside until a reload; approvals will count as `Running`; a credential block whose props changed shows Idle, Running, Done across two updates; hunk line numbers start at 1 on an empty side; the fake watch matches chokidar's `depth` and `ignoreInitial` by assertion, with no test against chokidar | rows 3j2e to 3j2; phase 6 |
| Resume keeps runs only when the whole runbook hash matches, while a reload keeps them per block (#684): align resume with the reload's keep rule | phase 3 or 4 |
| `docs/src/content/docs/security/execution-model.md` describes the old app's watch mode | row 3j2 or phase 6 docs |
| Invariant `Effect.die`s in session.ts (`envFrom`, ready while untrusted) and four in credentials.ts don't say they are bugs in Runbooks, as `parseHeld`'s does (#685) | phase 6 |
| The CLI and MCP open sessions with watch `off`; neither has a flag for a watch mode | row 3p |
| A frame keeps its last answer line (`said`) across a reload that starts its block over, so a stale "Refused…" can show; clear it when the status goes back to Idle (#690, #692 reviews). #1087 clicks the fold, trust and "Reload script" buttons in jsdom, as `approvalRequest.test.tsx` already did | the next frame change |
| Command's `instruction` holds the whole held script, and `viewOf` puts it on every `GetBlock`, so a `path` Command sends up to 1 MiB per read with instruction mode off (#692) | row 3j2j or phase 4 |
| The page's `.unwatched` and `.reload-held` notes have no CSS (#690) | row 3q |
| `launch.spec.ts:201` failed to launch Electron on CI with "Missing X server or $DISPLAY" (#688, run 46044943484 attempt 1); attempt 2 passed | if it recurs |
| `loadRunbook` reads runbook.mdx whole (`fs.readFile` in `packages/core/src/document/load.ts`), with no limit, while every file a block names is capped at 1 MiB. A cap on the runbook itself would refuse runbooks the old app opens, so it is a behaviour change for the human to rule on (found in row 3j2i's review) | the human decides |
| The window's script-file store says it drops what it read once a block's last source view closes, and nothing tests it (#696 review): a reopen should show "Reading the script." before its read lands, or the claim goes | with the next change to `scriptFiles.ts` |
| bun's `expect(fn).toThrow()` passes when `fn` returns an Error, and a decoded TaggedError is one (row 3j2i; no other case found) | a lint or a test helper, if it recurs |
| A CI job for the credential contract's `[account]` cases on ephemeral OIDC credentials (ruled 2026-11-27): no long-lived secrets; it fails if no `[account]` case registers; never on a fork's PR; each cloud role trusts only this repo's workflow. The cloud side (an AWS role, a GCP workload identity pool, an Azure federated credential) is the human's; which credential shape each plugin takes from an OIDC exchange is asked of runbooks-plugins | after the supervised run |
| A sensitive field has no per-field Reset, since the window never holds its default (row 3k's plan, D9) | with 3k6, if wanted |
| Row 3m's fix for #665 (instruction text steps) takes 3k1b's path: `markdownTree` in the core, a `TreeNode` in the protocol | row 3m |
| An MCP client gets a field's description as a `TreeNode` (3k1b), so the 3p adapter decides how an agent sees it | row 3p |
| A task's own form answers `RunBlock` with `Submitted`, which it is, where a display block gets `WrongClass` (#700) | row 3p, if an agent needs the difference |
| Google v0.2.1: every sign-in fails against real Google with "Google answered HTTP 411" (`kind: network`): `token_info` (credential-google `api.rs:307-316`) POSTs with no body, so no `Content-Length`. runbooks-plugins fixes it, with a stub that answers 411 as Google does, and releases it with #56 | bump `resources/plugins.lock`, rerun Google's `[account]` cases with the same keys |
| The supervised `[account]` run: AWS's expired case waits for the session to lapse (the same credentials); Azure needs a service principal with Reader on one subscription and a second, expired secret; AWS's refreshable case needs a role the keys can assume (optional) | the human's credentials |
| "gives up a sign-in when asked, and answers the next call afresh" times out at bun's 5 s default about 1 run in 3 at a load average near 7, for the fake as a process and the AWS binary (a 2 s give-up plus a process start) | a per-case timeout from `giveUpAfterMillis` |
| GitClone declares `push` only for its push to an empty remote, so a plain clone runs in `runbooks test` (choices page 1) | phase 4's GitClone brief |
| An encrypted token store, so an AWS SSO or role login survives a restart (choices page 69) | runbooks-plugins, after the first release |
| On Windows, each path a plugin creates inside its state folder is made owner only with `icacls.exe` (choices page 70); the state folder itself is the engine's (the row on `prepareStateDir`) | runbooks-plugins #58 |
| `runbooks test` prints no block's configuration error unless a step names the block, and a later block of a duplicate id can't be named, so a runbook with one passes silently. Today's runner printed a duplicate as a suite warning (`src/domain/registry/executable.ts:465-470`). Print each misconfigured block's errors in its runbook's problems (#703 review) | the next test CLI row |
| A test input its field's type refuses (a literal `cfg.Tags: abc`, or a fuzz list, on a list field) gives only "Expected success, got blocked: Waiting for cfg", naming neither the input nor why: report a value `SetValues` takes but its field holds invalid, naming the input (#708 review) | the next test CLI row, with #708 decision 1's ruling |
| `runbooks test --verbose` no longer prints the resolved inputs, as today's did (since #570; #708 Gaps); a drawn value shows only in step outputs | the next test CLI row |
| The contract suite's optional scenarios (`refreshable`, `requirementNotMet`) are left out when not given; registering them as `it.skipIf` skips named "(no X scenario)" would show a real-cloud run what it didn't check (#701 review) | track A, with the OIDC CI job |
| Inputs' `variant` prop isn't taken (an `unknownProp` warning) (#706 Gaps). A form written in a task's markdown draws inside it (`nestedIn`, #714), which is what `variant` chose, and no testdata or docs page uses it: keep the warning, or take it as a no-op | phase 6 docs |
| A boilerplate file's problems are one configuration error, not one per problem; an unknown `prefilledVariables` name is hidden until a config problem is fixed, inline and in a file (the file side needs `readBoilerplateFile` to return a spec beside its problems) (#706 review) | with Template, phase 4 |
| The old docs' boilerplate.mdx says variable types are lowercase; the reader takes any case (D4) (#706 review) | phase 6 docs |
| The engine on Windows: `prepareStateDir` sets no ACL (Node ignores the mode; `isOwnerOnly(None)` is true, `NodeFileSystem.ts:130`), and stateDir.ts's comment says otherwise. The engine owns the state folder's ACL, as #576 does with 0700 on Unix: it must be owner only before a plugin makes anything in it, since a plugin can restrict a path only after creating it. Owner only is the user, SYSTEM and Administrators, as runbooks-plugins #58 (Waiting on the human). Nothing tests that a plugin gets `SystemRoot` on Windows, which Azure and Google need | with Windows CI (decision 15) |
| Google's `[account]` run again once runbooks-plugins #56 and #57 are released (0.2.2) and the lock is bumped: v0.2.1 POSTs tokeninfo with no body, and Google answers 411 | track A |
| In instruction mode, a value or output change still reads every block with an instruction: `BlockView` carries no graph of what a block reads, and only a `Blocked` status names other blocks. Narrowing it needs a protocol change (#710 Gaps) | a protocol row, before phase 4's blocks with instructions |
| The engine checks only that a list is a list and a map a map (core engine form.ts `typeError`): not a tuple's or a structured map's element types, nor an options list's entries against its options, as today. The window shows an unlisted entry, and the engine should call it an error (#712 review) | the next engine form row |
| A sensitive bool, list or map can't be entered in the window (#711 Gaps) | with the first block that has one |
| The window draws no `resolvedValue`, `unresolved`, `validations` or `reviewed`: today's linked-value chips and agent review marks (#711 Gaps) | rows 3o, 3p |
| The window sends one `SetValues` a keystroke, not merged, so a fast typist queues them behind a slow engine; the field shows what was typed meanwhile (#713 Gaps) | phase 6, if the baseline gate's typing check shows it |
| A task with its own view (`ViewsContext`) draws no fields of its own, and no block defines `TaskBlock.fields` yet, so that case is tested from a written view (#714 Gaps) | with the first such block, phase 4 |
| A form entry can't be edited in place: it is removed and added again, as today (#712 Gaps) | phase 6 |
| `runbooks test` signs credential blocks in against the fakes (`packages/cli` `main.ts`, #729), and so does headless `runbooks mcp` (#770). It must take the real providers before the rebuilt CLI ships, or a credential step passes against a fake login, and AwsAuth's docs.mdx Testing section changes in the same PR (#729 and #730 reviews) | phase 6, the baseline gate |
| A test step's `env_prefix` does nothing (#729 Gaps). The recommendation is to refuse it at its line, as an unknown key; a draft patch was held back from row 3v. The baseline's feature-demos/azure-auth "service-principal-wiring" test sets it, and its verify-azure-env.sh needs the real plugin's names (#942) | the next test CLI row |
| AwsAuth detects no profile or SSO cache by default: the AWS plugin describes no named sources (`sources: []`) (#730 Gaps) | track A, then AwsAuth |
| The fake gives a run only `AWS_SECRET_ACCESS_KEY`: no region, key id or expiry (#730 Gaps) | the next AwsAuth change |
| Found says "the environment" for an `env` source under a prefix (#732 Gaps) | with named sources |
| SignedOut after a failed or cancelled attempt names the block's default method, not the one attempted, which an MCP reader would want (#732 review) | row 3p |
| A `<select>` field's choice isn't tested as kept across a failed sign-in (#732 review) | row 4m (GitAuth) |
| A text step's `assets/` image isn't tested to carry the session (`session=""` survives, #727 review). The first block that puts a form value into a text step must escape it, or use a code step, or `[t](https://…)` becomes a link | the next instruction change; the first such block |
| Only the first refused source shows, as `lastError`, where today joins a warning per refused environment. A source the provider calls malformed (`invalidParams`, such as a bad prefix) is passed over like a refusal, so an authoring error shows only as that `lastError` (#738 Gaps) | the provider protocol's next change |
| While a credential block waits at a source, the window offers no Check again, though an MCP or CLI client can send it. The block also shows Detecting briefly before the wait (#738 Gaps) | row 4m (GitAuth) |
| The toy's only nested reference needs `run`, so a mutant that sets `NestedReference.capability` to `run` passes. Give the toy a nested `values` reference with a `missingCapability` case (#737 review) | the next contract change |
| GitHubAuth's, GoogleAuth's and GitAuth's `{ block }` sources declare a `NestedReference`, as AwsAuth does (AGENTS.md's auth-block consistency) | phase 4, each block |
| Azure's plugin never returns `toolMissing` from detect, so a machine without az reads as no login, not Unavailable (runbooks-plugins#59 Gaps) | track A |
| The app's cipher uses safeStorage's synchronous methods, which Electron 45 deprecates and 46 removes; the bump needs the async ones, and a ruling on `decryptStringAsync`'s `shouldReEncrypt`, as the store has no step that saves a payload again (#741, #742 Gaps) | the Electron 46 bump |
| The window shows neither `SessionView.resumed` nor its problems; today's SessionResumedNotice says a session was resumed (#742 Gaps): #1284 says it, with what the session did not take back (packages/app-renderer/src/sessions/notices.tsx:61-90) | #1284 |
| Retention deletes an expired session's folders; today's app moves them to the OS trash (#742 Gaps): #1288 moves them to the trash (`Trash`, packages/app-main/src/sessions/trash.ts) | #1288 |
| A session that closes with changes it hasn't saved, because an interrupt landed between `PubSub.publish` and `persist` in `updateLogged`, loses them; a last `persist` when the session closes would remove that window (#742 review) | the next session store change |
| `e2e/fixtures.ts` takes `MOCK_KEYCHAIN` and `main-process.ts` from the old tree's `electron/e2e/` (#742) | phase 6, when the old tree goes |
| CI: two rebuilt-e2e launches died with "Missing X server or $DISPLAY" while 72 others under the same `xvfb-run` passed (run 46171509545 attempt 1, #741, which changes nothing the app runs); none of the 24 failed runs before it had it | if it recurs |
| Locally, `e2e/runbook-assets.spec.ts` "seeks within audio and video" failed once with "MEDIA_ELEMENT_ERROR: Format error" for the audio (row 3n's first full run); it passed alone and in the next full run | if it recurs |
| An approved action's own answer reaches nobody: `ResolveApproval` answers nothing, and the block's state shows the outcome; a target the provider does not offer at a Ready block's level is found only then (#747 Gaps) | with the agent's view of an approval, after row 3p |
| The settings watch keeps the latest only: access turned off and on again before the engine reads the change denies nothing, and between the person turning it off and the watch running, the person can still approve (#747 Gaps) | the next settings change |
| A request names the action alone, not ChooseTarget's level and target or SignIn's method: `Approval` carries only the action's tag, as today's dialog shows only its action (#749 Gaps). Showing them is a contract change to `Approval` | after row 3p, if asked |
| A withdrawn request leaves the frame without saying why, and the window has no list of pending requests across blocks, so a request on a block out of view shows only there (#749 Gaps) | with the agent's view of an approval |
| When the engine hands a run a git credential (`taskInput`'s `gitCredential`, `Option.none()` today), that block joins `upstreamOf`, so an approval cannot go stale through it (runbooks-reviewer, #747) | phase 4, the first block with a git-credential prop |
| A CI job with `id-token: write` and ephemeral credentials only (configure-aws-credentials with `role-to-assume` and the ID token in a file; google-github-actions/auth with `create_credentials_file` and `token_format: access_token`; the ID token for `api://AzureADTokenExchange` and `az login --federated-token` into a scratch `AZURE_CONFIG_DIR`), and the script that writes the scenarios file from them, owner-only and never uploaded. It needs the human's trusts in each cloud: an AWS IAM OIDC provider and role, a GCP workload identity pool, provider and service account, an Entra app with a federated credential | after row 100b and plugins 0.3.0 |
| AwsAuth's docs (`docs/src/content/docs/authoring/blocks/AwsAuth.mdx:185`, "either a source_profile or a credential_source") name `web_identity_token_file` profiles and the `AWS_ROLE_ARN` with `AWS_WEB_IDENTITY_TOKEN_FILE` pair (runbooks-reviewer, plugins #66) | when the app takes plugins 0.3.0 |
| A sign-in prop that would take a secret needs `Redacted`, not the fill's `<redacted>` text (#751 Gaps) | the first sign-in prop that takes a secret |
| An agent's SignIn asks no review of the values it fills (`NeedsReview`); #751 adds the path but no block uses it (#751 Gaps) | row 3p's successor, with the agent's view of an approval |
| A shown `{{ .inputs.X }}` isn't checked against the forms `inputsId` names, as today: a misspelling shows as written. The fill runs on every update, with no cache (#752 review) | the next fill change |
| A tried-again login's chosen targets beat a pin changed since; after a resume, a credential block reads a form's edits since its last Submit, as no Submit snapshot is saved (#754 review) | the next credential change |
| A display block whose schema refuses its filled props draws its title as written (#755 review) | the next display block change |
| `inputs-and-outputs.mdx` says only a sensitive output shows `<redacted>`, and `boilerplate.mdx`'s sensitive row needs the same (#755 review) | phase 6, the docs |
| Row 3v's caps let a fuzz schema map exceed 128 KiB as text, and several fuzz values together can pass `SetValues`' 1 MiB `maxValuesChars`: row 3p's cap must take the largest value the fuzz caps draw (#758 review) | the next test CLI row |
| An imported form's invalid test input is named only on the blocks that read it (#759 review) | the next test CLI row |
| `~` in `SHELL_WORD` is untested (#760 review) | the next test CLI row |
| "N selected" counts only listed choices; nothing pins whether an unlisted value counts, where today's MultiSelectInput counts every value (#765 review) | the next form change |
| A script that prints a secret puts it in its log, which `get_block` and `read_events` hand an agent, and a run can put it in what it found (`BlockView.findings`), which an agent also reads through `get_block`: today's window shows it too, but through MCP it reaches a model's context and whatever that logs. Candidate fix: mask the known sensitive values in a run's log and its findings, as the engine knows which env values are `Redacted` (#769 Gaps, runbooks-reviewer). The logs stack was that change and does not mask; it adds two more ways out: Download Logs writes the log to a file the person chooses, and Copy logs and Copy prompt put it on the clipboard. Masking once, where the engine records the line, gives every reader (the view, downloads, Copy, MCP) the masked text (#1259) | the next redaction change |
| Headless `runbooks mcp` ends with exit 0 on a message over 4 MiB, as on a closed stdin, so a client that spawned it can't tell a refused message from a normal end: give it its own documented exit code (`standard-cli-is-a-machine-contract`; #770 Gaps, runbooks-reviewer) | before phase 6 ships the command |
| No MCP tool tells an agent the session's working folder; only stderr names it (#770 Gaps) | the next MCP change |
| At a load average near 23, contract.test.ts's fake-as-a-process cases fail with `providerFailed` after about 5 s, a plugin call's transport timeout under load; #775 adds cases that meet it (runbooks-reviewer) | if it recurs in CI |
| A value can choose which of the author's link definitions a reference link names (`[x][{{ .inputs.ref }}]`), as today's can; only ever an author-written URL (#776 Gaps) | none: as today |
| An Admonition with both a `description` and markdown inside shows only the description, with no warning that the markdown is dropped, as today (#779 Gaps). A candidate parser warning | the next Admonition change |
| No test shows a filled `defaultRegion` reaching a run's `AWS_REGION`: the fake gives a run only the secret key (#781 Gaps) | the plugin transport's tests, or the next fake change |
| No test forces the page to commit before the engine starts, so a regression of #788 shows only as a flake under load. Candidate: a launch whose engine start a test-only hook delays, then an asset load (#788 Gaps) | the next app-main change |
| The window draws no task's messages: Command's `successMessage`, `failMessage` and `runningMessage`, and Check's and its `warnMessage`, which both docs pages describe as shown. Row 4b's shown props let the default task view draw them (#678 decision 1, #793 Gaps) | after row 4b, a commit of its own |
| Command has no `warnMessage` though exit 2 is a warning, and its docs give `runningMessage` the default "Running..." where the window says Running (#790 Gaps) | with the task messages above |
| No spellcheck reads the rebuilt docs: the cspell pre-commit hook reads only `docs/src/content/`, so no `blocks/*/docs.mdx` is checked (#793 Gaps; #1117). Widen the hook's globs to `blocks/*/docs.mdx` | a commit of its own, before more of phase 4's docs pages land |
| Phase 4's block fixtures aren't driven over MCP or in the window, as step 3's are (`STEP_3_FIXTURES`, #784, #785): phase 4's exit test needs the same drive for every block's testdata (#799 review) | phase 4's exit test |
| A `FolderView` is bounded by count, not characters: 32 levels of 1,000 long names (about 8 MB) puts `get_block` past MCP's 2 MiB `maxResultChars` (#796 review) | the next MCP change |
| No test starts two folder listings out of order (#796 Gaps); DirPicker's view calling `pickOf` with no earlier pick survives (#802 Gaps: View.test.tsx draws markup only) | the next DirPicker change |
| No block can give a shared prop a default, so today's titles "Finish this runbook" and "AWS Authentication" are gone (Finish row) | phase 6, the migration guide, or a contract addition if the human wants them |
| The next open after a finished session shows no notice (`previousFinished`, Finish row), and instruction mode has no Mark as done, so Chapter's Contents counts no step a person marks done by hand, as today's does (#813). #1284 shows the notice (packages/app-renderer/src/sessions/notices.tsx:93-101) | #1284; Mark as done, the next instruction mode change |
| Today's docs promise the command palette's "Go to chapter…", and find in page and Jump to section scoped to the chapter on screen; the rebuilt window has neither (#810 Gaps): #1186 finds in the chapter on screen, and #1207 adds Go to chapter… and Jump to section over the chapter shown (palette/commands.ts:205-245, e2e/command-palette.spec.ts:175) | #1186, #1207 |
| Chapter's nits (#804 to #814 review): pages.tsx takes `fresh.at(-1)` when two agent requests come in one read, untested (a mutant taking the first passes); chapter.spec.ts:80's `toBeInViewport` holds without a scroll (pages.test.tsx covers it); session.ts `documentViewOf` derives the top level again beside the parser's `topLevelOf`, where the parser's could be the one source; a reload from one page to two remounts the top-level frames, resetting view state | the next Chapter change |
| An Iframe's local partition serves the host of any open session (a page would need that session's random id); no json, font or wasm types for local pages (4d1 Gaps) | the next Iframe change |
| A block's `since` is "the first app version that has this block", and every phase 3 block says 0.1.0. AwsAuth's folder first appears in beta-v0.1.12 and Inputs' in beta-v0.1.0 (Command, Check and Admonition in beta-v0.0.4); DirPicker's is fixed to 0.6.0 in row 4b. Check each against main's tags, under any earlier name | a commit of its own, with the next block row |
| The engine's field errors name a field by its raw name ("required_string is required" under "Required String") for the window, the CLI and agents alike (#766 Gaps) | whichever row owns field errors |
| No plan row builds the window's agent-access switch and its indicator: the contract assumes a person can turn access on (#772): #1193 builds the AI Agent Access dialog's switches and the indicator (packages/app-renderer/src/agentAccess/agentAccess.tsx) | #1193 |
| `runbooks mcp --app`'s flag description says "session" where it forwards to every session (#772) | the next CLI change |
| CI's "Runbook Tests" job runs the old CLI, so the rebuilt CLI's fixture check lives in Unit Tests (`baseline/step3Fixtures.test.ts`); the secret check is a substring search; `skip` steps are never checked (a credential step's `expect: skip` passes whatever the block did, testRun.ts:393, #942); the window driver doesn't read a test's `settings` (#784, #785) | phase 6, the baseline gate |
| The old tree's flakes in rebuild CI, rerun each time: `web/e2e/resize-runbook.spec.ts:12`'s drag (#762, #786, #789); `GitAuth.switch`'s reload race (#765) and its "keeps the provider picker after detection signs in" (#925, #977); `SessionName.test.tsx`'s "lets the user edit again after the main process refuses the name" (#934, #955) and "shows the main process's reason when it refuses the name, and keeps the field open" (#1029). No fix: the human ruled out old-app fixes on 2026-11-29 (inferred to cover these) | phase 6, when the old tree goes |
| Inline ProcessSpawner fakes in other test files return unscoped effects and count no kills; no test tells GitClone's per-query scope from the run's, so mutants GQ1 and GQ2 survive (#859) | the next spawner change |
| A git with no folder (ls-remote of a URL in remote-source and remoteRunbook, the http.sslBackend probe) runs in the process's own directory with gitSpawnEnv: a checkout's credential.helper there still runs, and with GIT_SSH set to a wrapper so does its core.sshCommand (#860, #920) | the next git spawn change |
| Three core checks refuse only an exact `..` part, so each takes `...` and `.. `, which Windows reads as `..`: cloneSteps.ts:48 and remote-source.ts:432 (`normalizeRepoPath`), assetUrl.ts:42 (`assetPath`). Move them onto hasUpPart and isAbsoluteAnywhere (#861) | decision 15 (Windows) |
| No test has a credential block whose outputs change while it stays done, such as a Ready credential refreshed through `env` (credentials.ts:34-37), so the mutant "publish between restarts and enter" survives: a test where the fake's refresh changes a declared output and a second sign-in that reads it starts over (runbooks-reviewer; #862, #863) | the next credential change |
| Six modules write a plain record key by key with a name a runbook, a template or a script gives, so a `__proto__` key is lost: domain/exec/script.ts:528 and :534, engine/env.ts:191, domain/boilerplate/flattenInputs.ts:268, showWhen.ts:78, domain/exec/render.ts:54, logger.ts:136 (`Object.fromEntries` or a `Map`; #871) | the next touch of each |
| Command draws no command, script metadata or environment variables with their chips, so a person can't see an inline command before Run: the view needs them from the protocol, the most visible gap against today's Command (runbooks-reviewer; #879) | the protocol is #1554 to #1556 (a task's next run); the frame is the command preview's row below |
| The command preview's frame, docs and e2e (ruled 2026-11-30: "add the command preview."): no frame draws a script task's next run or sends its version with a Run, and no docs or e2e cover it; `git grep nextRun` finds it only in packages/core/src/engine and its tests (#1554's, #1555's and #1556's Gaps) | the lead; #1731 (draft, held) |
| A variable an `envFrom` source gives (a sign-in's, a task's exports) is not counted sensitive: `RunEnvLayers.sensitive` holds names in `own` only (packages/core/src/engine/env.ts:187-191), so a run refused for its size tells that variable's bytes and its layer's (#1556's Gaps) | the next run environment change |
| `sizeProblem`'s message (packages/core/src/engine/env.ts:281-320) tells no number that counts a sensitive variable, but still names the largest layers in order, a layer that counts one among them (#1556's Gaps) | the next run environment change |
| runFiles.ts's `VariableTooLong` (packages/core/src/engine/runFiles.ts:115, :192-193) names the bytes of a variable a script exported, whatever it holds (#1556's Gaps) | the next run environment change |
| Today's chips take a value typed in place of an output (#394); the rebuild has no output overrides, and a next run shows values only (#1554's Gaps) | the command preview's frame |
| A next run doesn't name the `envFrom` sources its run gets (#1554's Gaps) | the command preview's frame |
| The decoder drops a script file's leading byte order mark from the text a next run shows and the run uses; the file keeps it (#1554's Gaps) | the next script file change |
| `ShownView`'s title, description, props and values have no cap of their own; their size follows from what `SetValues` and outputs take (#1554's Gaps) | the next protocol change |
| A U+FE0F written literally passes the invisible-character scan anywhere, not only after a character that takes it (`INVISIBLE_CHARACTER`, packages/core/src/document/invisible.ts:24; #1554's Gaps) | the next document scan change |
| Each step drafts every script task's next run again (`draftNextRun`, packages/core/src/engine/session.ts:2863-2871), its env's templates parsed and the forms it reads checked; no `SessionWork` bound covers it (#1555's Gaps) | if a step's time shows it |
| Each keystroke in a sensitive field a script task reads gives a new next run version and a `ShownChanged` (contract decision 4, accepted; #1555's Gaps) | none: accepted |
| An idle block shows a "Ready" status line, where today's shows none (#879) | the next frame change |
| The auth blocks' placeholders and help text need a protocol addition (#881). GitAuth's look (#987, L1 to L4): the signed-out hint, the GitHub tab's words and external-link button, the help disclosures, and the GitLab token form's words, placeholder, show/hide toggle and disabled-until-filled button are gone | a protocol row; the next GitAuth change |
| Finished, Finish's button stays enabled beside Reset; today's is disabled, with a rule above it. That is the frame's behaviour (#885) | the next frame change |
| A view gets no block id, so no display block's bar has today's ID label: a contract change (#887) | a contract change |
| Iframe shows the outputs a page set in its form's read-only fields; today's shows them in a footer (ViewOutputs) (#887) | the next Iframe change |
| Check again shows with `detectCredentials={false}`, and the engine refuses it (`takes`, credentials.ts:388); today's hides it (AwsAuth.mdx:348). SignedOut should say whether it takes CheckAgain, and the view offer the button only then (#891, #944) | the next auth view change |
| Template's cold render has no deadline, where the bundle build has BUNDLE_BUILD_TIMEOUT: an agent's run or a `runbooks test` render can wait without end (#893) | the next Template change |
| Writes to stdout on paths nothing runs yet (NodeWarmRenderDispatcher.ts, NodeWasmRuntime.ts:158, core logger.ts:210) would break `runbooks mcp` with no failing check, and `no-console` is off: a lint or a stdout guard, with a transport-level test (#897) | a commit of its own |
| Template's template-url check names only the first outside url; `_gruntwork-landing-zone`'s other 22 aren't listed (#899) | the next Template change |
| Template's write check refuses names the CLI writes inside (a number, bool or list value; `$.Name`, `index`, `{{ outputFolder }}` or `{{ templateFolder }}` in a name; a `skip_files` form it doesn't read), and fills only the part of a path inside the template's folder, where the CLI renders the whole path (#900) | the next Template change |
| `.outputs.<id>.<key>` with a `-` in the id is the boilerplate CLI's parse error, and the engine's templateReferences accept it (#900) | the next template-reference change |
| A dependency whose template-url leaves the template's folder (lambda's `{{ templateFolder }}/../lambda-src`) stays refused (the lead's ruling): reading it needs runbookFiles to read the template's config, a contract change. Until then testdata's lambda runbook fails, and the baseline gate counts it (#901) | a contract change (runbookFiles beyond the named folder) |
| No end-to-end test of a published output holding `{{ }}` reaching Template: cli.test.ts can't name another block (#901) | the next Template change |
| Stale files from an earlier Generate stay (today's manifest diff removed them); exec bits and binary files are lost, as RunbookTexts is text (#901) | the next Template change |
| A task's run button and Reset are the frame's: Template's Generate is a small outline button, not today's primary button below a rule, and once generated it says "Done" and offers Reset, where today's says "Up to date" and has none (#901) | the next frame change |
| Template's failed-render redaction misses a value the template transforms (`upper`, `b64enc`, `printf "%q"`), a number JS writes with an exponent, a value with U+0085, code points Go and JS class apart, and the copy step's messages, which quote a rendered path (#903) | with engine-wide redaction |
| No engine-wide guarantee that a sensitive value never leaves a run's messages and log lines: each block redacts its own, the renderer's RenderError holds the value, and a short value garbles a reason, as every value is redacted. The engine knows each field's and output's sensitivity, so it can tell a task which to redact (#903; the run log row, #769). A written file's `File` event keeps its whole path, values in it, as Files shows it (#1056, #1060) | an engine row |
| Two URL credential redactors: core's `redactSourceCredentials` (drops the userinfo, redacts only `sshkey`) and #911's; one owner. The output-folder refusals quote the folder as written, unredacted (#911) | the next redaction change |
| No test compiles the CLI, and the packaged app's `whenMissing` has no test (#913) | the packaging row (6.6) |
| A link the template folder holds, which the CLI may copy into the output folder before writing a later file through it, is not probed (#916); no CLI test covers a `shell` call the template makes (#918) | the next Template change |
| A push to a repository on this machine fails, through the user's own pushInsteadOf too, as command scope wins (#921); a later test that pushes through GitClient needs a hosted stand-in, as operations.pr.test.ts has (#921) | if a person needs it; GitPullRequest's tests |
| gitSpawnEnvIn costs one more git spawn per git, two outside a work tree; a clone inside a work tree whose submodule list fails fails too; a test that answers its reads by hand needs the NO_GIT_SUBMODULES answer or makeTestLayer (#922) | if it matters |
| A secret a plugin found on its own and never handed the app would show if the plugin logged it (#923) | runbooks-plugins, with #923's wording |
| Mutant s1h survives: refuseOverSize doesn't hand the walk Effect.promise's AbortSignal, so an interrupted measure finishes its walk in the background, at most 100,001 entries (0.73 s, +54 MB on a 300k-file checkout) (#926) | if it matters |
| A bound's failure reaches GitClone's local checkout as "git could not read the config in <folder>", not naming the bound (#930) | the next GitClone change |
| `captureFilesFromDir`, `applyDiffFromContent` and `writeInlineRenderedFiles` write below a folder without the `.git` link check, though no entry point reaches them yet; the docs describe none of the engine's path refusals; a link swapped in between the check and the write isn't caught (#931) | the first entry point that reaches them; phase 6 docs |
| The fake Azure provider gives a run the federated token in ARM_CLIENT_SECRET and none of the plugin's other names, checks a role at any scope, and takes no tenant by domain or subscription by name (#941) | the next fake change |
| A credential step doesn't wait for detection a form's change restarted: settle() (testRun.ts:339) returns at once, as a Detecting block's status is Idle, so it reports "idle"; a fake's sign-in can't be typed in runbook_test.yml (#942) | the next test CLI row |
| Plugins 0.3.0's OIDC paths in AzureAuth's docs: the Federated Token field (#77), detection from ARM_OIDC_TOKEN, ARM_OIDC_TOKEN_FILE_PATH and AZURE_FEDERATED_TOKEN_FILE (#78), renewal from a token file (#79), GitHub Actions' OIDC request (#83); "Expiring sign-ins" changes too (#943) | when the app takes plugins 0.3.0 |
| Today's User Access Administrator hint is in the plugin's message, which RequirementNotMet doesn't carry (#943) | the provider protocol's next change |
| The old app's only AzureAuth e2e check, kitchen-sink.spec.ts's "renders with no errors", isn't ported (#944) | phase 6, with the kitchen sink |
| AzureAuth's look (#944): the Service Principal tab is three fields, not a radio and one field; a pinned tenant can be edited; a detected login reads "Found a login in the cli source."; the card shows no principal type or guest home tenant | the next AzureAuth change |
| The common view's look: a description's markdown shows raw (`**bold**`), for every block (#944, row 4q); a Done Command keeps Run after its source signs out; a task waiting on a sign-in shows "Waiting for: `sp` to run successfully" with no script and no Run, where today's shows both (#944) and a disabled run button (#972 c); the shared auth view names a target by name and id when they differ, "GitHub (github)" (#993) | the next frame change |
| A "Waiting for" link to a hidden block scrolls to nothing, as today's did (#951) | the next BlockLink change |
| No registry block declares a sensitive output yet, so ShowWhen's sensitive refusal is tested with the toy's `token` only (#952) | the first block with a sensitive output |
| A missing block's nearest id (the error's `suggestion`) isn't shown in the window or printed by the test CLI, so the docs don't promise it (#952) | the next error display change |
| ShowWhen's differences from today's, which #960 puts in its docs: a misconfigured ShowWhen's look, the instruction line's normalized id (`git_auth.X`), and only a task hidden in tests (#952) | phase 6, the migration guide |
| The look harness times out on a block that hides after a press (e2e/look/look.ts:284, #952); feature-demos/github-pull-request stays on "Open a runbook" in the rebuilt app there, unexplained (#972) | moot: #1776 (6.5 PR2) deletes the look harness |
| GitClone's, Prerequisites' and Template's docs don't list `showWhenBlock`, which every task takes (#954) | the next docs change of each |
| The GitHub and GitLab HTTP clients' fetches have no deadline (#967, #972): #1069 (row T1) bounds each request at 30 s. An ssh push that stalls (#927) #967 stops after 10 minutes | #1069 |
| resolveClonePaths has no caller outside its tests (#969): #998 deletes it | #998 |
| GitPullRequest's description has no Write and Preview tabs (today's MarkdownEditor) (#971, #976) | the next GitPullRequest change |
| The engine passes no gitCredential yet, so `gitAuthId` only orders a GitPullRequest run, and the three fixtures' GitHubPullRequest blocks (`githubAuthId` without `envFrom`) get no token: GitAuth's R2 (#982) delivers it (#972) | #982 (row 4m) |
| GitClone's and GitPullRequest's token lookups have drifted: an empty GITHUB_HOST binds GitClone's token to nothing and GitPullRequest's to github.com; with both tokens GitClone takes the URL host's, where GitPullRequest asks for a provider (#972); on a host mismatch GitClone falls back to the run's variables without a word (#982); a GH_TOKEN given through `envFrom` no longer reaches gh's helper, as GitClone reads only GITHUB_TOKEN (#1047). A shared helper should read an empty host as unset | the next GitClone change |
| openclaw and new-infra-live-repo (testdata/sample-runbooks) have pull request blocks with no `repository`, and openclaw's templated prefilled props are configuration errors until the form fills them (#972) | the next testdata change |
| GitPullRequest's look (#972, a to g): "Waiting for:" in place of today's amber note; a form that can be edited while it waits; no disabled Create button while it waits (the common view's row); no "What files will be committed?" disclosure (#1000); labels as a typed list, always shown; no Preview tab (the row above); a help line under each field | the next GitPullRequest change |
| test/fixtures/tls belonged to the old tree, and GitPullRequest's e2e used it (#975): copied to testdata/test-fixtures/tls, which the new tree reads (#1759); the old copy stays with the old tree | done in #1778 (6.5 PR3), which deletes test/ |
| Nothing pins GITLINK_CONCURRENCY's value: the pool test reads the constant (#996) | if it matters |
| No packaged rebuild has run TemplateInline's worker: the config's `files` are the old app's dist/ (#1012) | the packaging row (6.6) |
| ShownChanged carries the text (up to 262,144 characters) and the log keeps 10,000 events by count, so a preview re-rendered with large texts raises the log's worst case (#1013) | the next event log bound |
| The 2 s limit doesn't bound a preview's WASM memory: a template reaches Go's out-of-memory point (about 3.25 GB) in about half a second, once per worker; the 256 MB JS heap limit is never reached (mutant K10 survives) (#1015). A renderer whose start never ends leaves the preview Rendering until a newer render (#1016). nodeWasmRuntime has no cap on the WASM's memory for any render: `WORKER_HEAP_MB` bounds the JS heap, not Go's (#1131's Decision; bound-every-resource) | the next TemplateInline change |
| `{{ .inputs.Name }}` with no inputsId isn't a configuration error; the run fails with boilerplate's "map has no entry for key" (#1023) | the next template-reference change |
| TemplateInline's look (#1023, L1 to L3 and L6): no copy-path and copy-text buttons (they come back now, by item 5 of the form of 2026-12-02: the row on them below), a smaller gap below the file box, a shorter bar with square corners, a dark box where today's Prism coy draws white | the next TemplateInline change |
| A host that echoes part of the token, or the token transformed (URL-encoded), isn't caught unless redactSecrets' shapes match it (#1029) | the next redaction change |
| AwsAuth's, GoogleAuth's and AzureAuth's contract registrations don't require both scenarios: which cases each plugin answers is runbooks-plugins' fact, so it needs a run-time rule per plugin (#1031) | runbooks-plugins, per plugin |
| AwsAuth, GoogleAuth and AzureAuth open their default tab for a `defaultTab` they don't know (#1034): #1039 to #1042 make it a configuration error | #1039 to #1042 |
| The old tree has #1045's cast (src/layers/GitHubHttpClient.ts:209-210, :243) (#1045) | none: phase 6 deletes the old tree |
| `runbooks test`'s text report prints each message as it came (testReport.ts:26, :38, :42), so a host's words in any block's error reach the terminal unstripped (#1046) | the next test CLI row |
| The worker's own exit is a second guard, so mutant N5 survives (#1050). Found by reading: the main thread's bundle renders (NodeWasmRuntime.ts `callBridge`, Template's path) have #1050's fault, so after a stopped Go every later bundle render fails, as "load", until the app restarts (#1050) | a commit of its own |
| Tip-only CI (#1062): a PR left as a tip when the one above it closes unmerged gets no full run until it is pushed or rerun; two races aren't closed: a run whose Stack tip decides to test just before a PR opens above it, and that outlasts the new tip's cancel, keeps testing, and a run in the 3 s or so after its Stack tip job finishes, before its test jobs are listed, reads as not testing and isn't cancelled; it takes effect only once `rebuild/main` holds it and a stack is rebased; CI Summary's shell has no test in the repo (#1112 adds one) | row CI2; the next CI change |
| No registry check refuses a prop named in both `asWritten` and `markdown` (#1063) | the next registry check change |
| The derive passes cost O(blocks) per full update, on each typed value and each run's start and end (#1065); an event bigger than keptEventChars would be kept alone, though none comes near it (#1066) | if it matters |
| A plugin that exits between ensure and the call's write still fails that call; a call on a session whose plugin exited, with a child holding its standard output, waits out its timeout, as only the credential client asks isOpen (#1067) | if it matters |
| A crash between the endpoint file's write and rename leaves the owner-only .tmp file with that launch's token; the next run removes only the two names (#1070) | the next endpoint file change |
| A block inside a `<details>` the person closed stays hidden, its approval request with it; a `<summary>` written on one line is MDX text, not the summary, as in today's app (#1074) | with the agent's view of an approval |
| The fuzz configuration's `pattern` key is never read and not documented (#1077) | the next test CLI row |
| views.ts's single viewsFromJson line and blocks/fakes.ts are shared lines every new block edits (#1082) | if it matters |
| Finding 12: script.ts's old wrapper (wrapBashScript, prepareScript, parseEnvCapture, parseEnvCaptureContent, isValidEnvVarName) has only tests as users, and those real-bash tests also cover LOGGING_FUNCTIONS and resolveScriptRunner's sh handling, which scriptTask.ts uses: port them to scriptTask's form, then delete it (#1093) | a lead row after T1 |
| Nothing fails when an unused export comes back (knip runs without --include-entry-exports), and nothing graphs the CLI's entry outside its tests: the reachability test from the five entries waits until the wave-3 blocks land, the lead's ruling (#1093, #1094). It should find domain/exec/authEnv.ts, old copied code (row 4l) | after rows 4h, 4j and 4m |
| A block's helper files besides block.ts may still use window, document, location and the timers; denying them trips Finish's celebrate.ts (#1089) | the next block lint change |
| A hook imported through a module that re-exports React's isn't seen; nothing does that yet (#1090) | if it matters |
| TrustSession is taken while the session closes: it changes trust and answers Trusted after the close starts, a behaviour change not made (#1100) | the next session change |
| Finding 46: `runbooks open` isn't built; it waits on the packaging row (6.6), which decides how the CLI starts the app (#1104, #1108). The CLI reference says so, and what validate misses (#1111): when validate opens a session (#646's `DocumentView` row) or open is built, that page changes with it | the packaging row (6.6) |
| Finding 43 (a): testing.mdx drifts from the CLI; open.mdx lists `--verbose` for open and `RUNBOOKS_TELEMETRY_DISABLE`, which this CLI's open neither takes nor reads (#1108) | phase 6, the testing.mdx rewrite, with the packaging row (6.6) |
| The other test.yml jobs have no timeout-minutes; their lengths differ, so each needs its own (#1114) | the next CI change |
| Template's form shows no `inherited` field state, where today's shows a shared variable read-only with its source (BoilerplateInputsForm.tsx:266-267): the engine sends only `locked` (#901, a request) | a contract change |
| GitAuth's old docs describe it as a detection source, which is now refused: a migration note (planned row 4m) | phase 6, the migration guide |
| `templateActions` is quadratic in an unclosed `{{` (fill.ts `holdsReference`, `itemsOf`): 160 KB takes 37.5 s, under the 256 KB cap (runbooks-reviewer) | the next fill change |
| `{{ with }}`, `{{ range }}` and `index` reads of `.outputs` are not found as references (runbooks-reviewer) | the next template-reference change |
| Azure, from runbooks-plugins #83: Azure DevOps OIDC isn't detected (SYSTEM_ACCESSTOKEN, SYSTEM_OIDCREQUESTURI, ARM_ADO_PIPELINE_SERVICE_CONNECTION_ID or ARM_OIDC_AZURE_SERVICE_CONNECTION_ID); a resumed request-URL or given-token sign-in comes back as a `cli` copy of the az folder that lapses with its token; detect passes over an http request URL (#83) or a relative token file (#78) without saying why; tests/common/id_token_proxy.rs repeats Google's proxy harness | runbooks-plugins: items 1 to 3 after 0.3.0, the harness once plugins #76 is on main |
| Block icons, provider marks and accents, one design for every block (GitPullRequest's and GitClone's icons, the GitHub and GitLab marks, AzureAuth's logo and blue accent, AWS's and Google's): the lead's R5 on row 4j, "not now" | a design row after phase 4's blocks |
| baseline/standIns.ts:108-115 still names ShowWhen a display stand-in, though row 4q built it (the lead's review of row 4q) | the next baseline change |
| The GitHub client put an origin's owner and repo into request paths raw, so `../../user/keys` sent the token to another API path (the lead, reading row T1): #1117 (row T1f) refuses names GitHub never gives and escapes the rest. GitLab's listRefs escapes a project path of ".." as "..", a dot segment in a URL; nothing calls it yet (#1117) | #1117; GitLab's client at its next change |
| `NodeSessionDatabase`'s "opens a new database the other one is making at that moment" fails in a full unit run only (runbooks-reviewer on row 4d), and in CI on #926 (run 46273970684) | if it recurs |
| Review nits on row T1: #1081's shared harness asserts `warnings: []` for every fixture; #1089 `new Image`, `FontFace`, `open`, `postMessage`, `RTCPeerConnection` in block.ts; #1090 `(await import("react")).useMemo`; #1091 aliases, `atob`, `structuredClone`, `toISOString`, `fromCodePoint`; #1071's `height: 0` pin and `.block` relative; #1097 readUpTo's regular-file FIFO case; #1087's trust test clicks once; #1108 nested report fields, the exit table's 130 and 143 for validate and mcp, y/n booleans; #1076 a capital after a colon; #1070 a mode-at-creation pin; `NeedsInput.fields` as a NonEmptyArray (status.ts) | a lead batch after row T1 |
| The Function constructor through a prototype, such as `(() => 0).constructor("return Bun")()`, passes all three of the no-I/O lint's rules: a lint can't follow every path to it, and only a runtime boundary would. No core or blocks file reads `.constructor` today (#1134) | a runtime boundary for core and block code, if one is built |
| `TEST_MODULE` and `isTest` (scripts/oxlint-plugin.ts:452-455) match case-sensitively, so an import of `./zzr.TEST.ts` loads the exempt `zzr.test.ts` on macOS: match with `/i` (runbooks-reviewer's nit on #1134) | the next lint change |
| Prerequisites, GitClone and GitPullRequest take `envFrom`, so they read the five `*AuthId` aliases too; today's app had no such props on them, and their docs don't mention them (#1138; #1148's docs cover Command, Check and Finish) | those three blocks' docs pages |
| A `<video>` with no `src` whose only `<source>` holds a block shows as "Video" and plays nothing, until the author moves the block out; and a video or audio that holds a block draws any fallback text it holds after it too (#1140) | a later look at row T1f |
| A block in a table's `<caption>`, where the table's cells are narrow, is as wide as its longest word: its description was 624 px tall. Table sizing, not inherited style (#1141) | a later look at row T1f |
| Text larger than its line in a `<sup>`, `<sub>` or `<kbd>` spills over the markdown around it (#1154); since #1161 it reaches no block, only the markdown outside blocks | a later look at row T1f |
| A frame's clip at its top cuts the 1 px row above it: the top line of a focused `<summary>`'s ring when it is first in a ShowWhen, and the faint top row of a form card's shadow (#1161) | a later look at row T1f |
| A block's markdown can still reach 4 px below a block nested in it, over the markdown of the block that holds it (a ShowWhen in a ShowWhen); a form nested in a task has 16 px under it before the Run (#1161) | a later look at row T1f |
| Past a block's sides nothing is clipped: the only arrangement found that sets an earlier block beside a later one, a holder's rowspan, is dropped, and that list is not proven complete (#1161) | a later look at row T1f |
| The rest of watch.mdx's Technical details (the IPC event, the executable registry, `--disable-live-file-reload`) still describes the old app (#1153) | phase 6, the docs |
| A task's run can still read the props its block declares cosmetic: #1153's property test covers what a block's functions give, not what its run does with its props, so a run reading a cosmetic prop is caught only by review, and by `restarts` for a credential's request. The typed `Omit` idea: a run gets its props with the cosmetic ones left out of their type | the next block contract change |
| A task's findings over 64 KB (`LIMITS.maxFindingsChars`) are not kept: the engine drops them at run time, with a log line. Today's app keeps a saved run's outputs, and so its marks, up to 512 KB (`MAX_SAVED_OUTPUTS_CHARS`). Only a tool list of many very long paths reaches either (#1159, runbooks-reviewer) | if a runbook reaches it |
| GitHub's listOrgs, listRepos and getRepo and GitLab's listNamespaces and listProjects browse differently (GitLab's namespaces include the user's own, and its project list is cut at five pages; GitHub's fails past its cap), and nothing in the new tree calls them, so they have no one shape yet (#1164) | the block that browses |
| The domain keeps two pull request flows: `CreatePullRequestParams.host` and `SeedDefaultBranchParams.host` are read only for GitHub, and GitLab's flows take the instance from origin (`https://` + host), though the clients now share one shape (#1167). Not a live bug: GitPullRequest refuses a token whose host isn't origin's, and an http origin (blocks/git-pull-request/run.ts:181-214), so a self-hosted GitLab merge request goes to https and origin's host (runbooks-reviewer) | the next pull request flow change |
| Three names for one set: `VcsProvider`, `GitProvider` and the new `Forge*` types each describe `"github"` or `"gitlab"` (#1167) | the next forge client change |
| `exists` stays a boolean, false for a path that can't be read, so its 14 callers in the new tree read such a path as not there: engine/runFiles.ts:339, domain/workspace/file.ts:79, domain/files/manifest.ts:124 and 356, domain/git/operations.ts:147, domain/git/local-repo.ts:240, domain/git/env.ts:467, platform-node layers/boilerplateWrites.ts:276 and 368, app-main remoteRunbook.ts:371, blocks/git-clone/run.ts:349, blocks/template/block.ts:181 and blocks/template-inline/block.ts:262; cli testCommand.ts:96 is fixed by #1173 (#1169; #1171, #1172). None fails open (runbooks-reviewer): `exists` is `access(F_OK)`, and every later write or git run takes the same path as the same user, so each changes a label, warns, refuses worded as not found, finds git can't enter either, or meets a later write that fails; #1177 documents `exists` so. Eight readFile and readdir callers merge both errors too (such as gitlab/auth.ts:741's CA file, templateHash.ts:30 and :42, config.ts:544), outside B7's scope, where the same-user argument looks to apply | a B7 fix PR after row 4p |
| `resolvePaths` (packages/core/src/engine/roots.ts:64-77) quotes the whole written path in its refusals, where #1123 names the part a value fills `<redacted>`: a possible sibling of #1123 (inferred, not reproduced) | the next roots change |
| The Header menu lists Command Palette…, the theme and instruction mode only: no command is `headerMenu` (palette/commands.ts:80, palette/headerMenu.tsx:43). Today's has Download logs (Raw) and (JSON) above Switch Session…, Rename Session… and Reset Session, and Close Runbook, Custom CA Certificate… and AI Agent Access… (web/src/components/layout/Header.tsx); agentAccess/agentAccess.tsx:3-4 says the menu's item opens the dialog, and the baseline's agent access test turns access off through it (#1193, #1194, #1208, #1277, #1289, #1290, #1319, #1320, the lead's review) | a shell PR before the cutover |
| The session's name is above the runbook (app.tsx:209, `SessionBar`), not in the header (app.tsx:123-125) as in today's title bar; the Header menu shows at every width, where today's hides it below 768px (#1208, #1284, #1320) | a shell PR before the cutover |
| The command palette lists none of today's Open Runbook…, Close Runbook, Download logs (Raw) and (JSON), Show or Hide generated files, Custom CA Certificate…, Install and Uninstall the `runbooks` command, or Runbooks vX to copy: `COMMAND_SOURCES` holds the window's, navigation, find, appearance, help and the sessions' (palette/commands.ts:351-358), and the sessions' Switch Session…, Rename Session… and Reset Session are `unlisted` (sessions/windowCommands.ts:15-40). Why `downloadLogs` left a log out has nowhere to show, and system.spec's check of the palette's Install waits for the command (#1207, #1265, #1278, #1289, #1290, #1319, #1320, #1331) | a shell PR before the cutover |
| Open from URL… isn't built: `openFromUrl` is a window command (protocol.ts:2735), and File > Open from URL… sends it (#1463, open), but no `CommandSource` lists it, and nothing in the window runs it (palette.test.tsx:441-442; e2e/system.spec.ts:30-31). Today's has File > Open from URL… and a palette command (electron/main/menu.ts:123, web/src/components/layout/CommandPalette.tsx:250) (the lead's review) | a shell PR before the cutover |
| Main's menu has no View > Command Palette… (CmdOrCtrl+K), Edit > Find…, Find Next or Find Previous, and no Preferences… (CmdOrCtrl+,, in macOS's app menu, as today's): system/systemMenu.ts has none, and main.ts's `entries` (main.ts:447-451) holds the sessions', Custom CA's and the CLI's only. The window runs each id once an item sends it. File > Open Runbook…'s dialog starts in the OS's default folder, where today's starts in the shown runbook's (`defaultPath`; system/applicationMenu.ts:46-52) (#1207, #1208, #1231, #1233, #1293) | a shell PR before the cutover |
| Today's e2e tests still owed: theme.spec's two that pick Dark and Light from the Header menu, which has those items since #1208 (e2e/theme.spec.ts:8-14 still says they wait for it), and command-palette.spec's two that wait on the system package's menu item and theme, held in a commit off the stack (e2e/command-palette.spec.ts:7-8) (#1208, #1209) | a shell PR before the cutover |
| Three of the window's dialogs are not the kit's AppModal, which app-modal.tsx:1-3 calls the window's one kind: the palette's CommandDialog (packages/ui/src/command.tsx:21-60), the sessions' own Modal (sessionsDialog.tsx:487-550, though app-modal.tsx:3 names the sessions' dialogs) and the Custom CA Certificate dialog (customCaDialog.tsx:235). CommandDialog draws its title and description outside the content that carries `FIND_IGNORE`, so find in page counts "Command Palette" and "Search for a command to run..." (#1293, #1335, #1344, the lead's review) | a shell PR before the cutover |
| The window follows the settings in up to five streams while a runbook is open: palette/windowCommands.ts:107, following.ts:320, agentAccess/control.ts:124, system/colorScheme.ts:77 and system/customCaDialog.tsx:107 (#1207) | if it matters |
| A theme setting that differs from the OS's paints the OS's colors first, until `WatchSettings` answers, on a start and on a reload: today's page keeps the theme in localStorage and draws it before its first paint. The window's background is the OS's (main.ts:561), as main creates the window before the engine starts. Nothing pins main's `show: false` (main.ts:560): the reviewer's mutant to `show: true` fails no test (#1232, #1243) | if it matters |
| #1193's review nits: ForbiddenReason's `"personOnly"` reads "A command in `PERSON_ONLY`" (protocol.ts:1621), but WatchAgentListener is refused that way without being listed (handlers.ts:130-140); the confirm-on sentence names runs, not logins (agentAccess/agentAccess.tsx:124) (#1242) | the next agent access change |
| RenameSession checks person-only inline (packages/core/src/engine/engine.ts:866-873), as TrustSession does (859-863), where the other commands call `personOnly(...)` (544-550). `reviews.delete` on a session's close (engine.ts:501) has no test: deleting it survives (#1446, the lead and runbooks-reviewer) | a sessions nits PR |
| palette.test.tsx's two find tests ("open find in page's bar on Edit > Find…", "opens find in page's bar with the focus on Find in page…") fail when run in one bun process after sessions/windowCommands.test.ts, at 32f277628 too; the full app-renderer run passes. A test isolation fault: state crosses test files (#1446) | a test isolation fix |
| #1447's copy test says "copies the whole log as plain text", but checks only `clipboard.readText()` (e2e/logs.spec.ts): `clipboard.availableFormats()` without text/html would pin it (the lead's review) | the next logs e2e change |
| `Effect.runFork` drops a defect thrown in its callback silently (Effect 4.1.2, #1448). The window's 31 runFork calls in 23 files (app.tsx, following.ts, files/, formView.tsx, sessionsDialog.tsx and the rest) want one shared runner that ignores interruption and logs any other cause, and #1449's lint message (.oxlintrc.json:362-369) should then name it. That rule misses a named import, `import { runPromise } from "effect/Effect"`; the window imports Effect as a namespace everywhere today (#1448, #1449, the lead and runbooks-reviewer) | a window runner PR |
| blocks/finish/docs.mdx:26 says a `dependsOn` keeps "the **Finish** button disabled"; the window draws no button there (the lead's review) | the next Finish change |
| A log search's regular expression that backtracks, such as `(a+)+$`, freezes the window: the search runs on the page's thread at every keystroke, 825 ms on a line of 25 a's and a b in the review's probe, doubling with each character, and a line can be 16,384 characters (`LIMITS.maxLogLineLength`). The fix: search in a Worker with a deadline, and say when it passes it (#1257) | the next logs change |
| A log line has no time: the protocol's LogLine has none (protocol.ts:327-331), so the log view shows no time per line, as today's does, and a downloaded structured entry's `timestamp` is now optional, a change to the file's format (today's LogEntry.timestamp always had one). A time on LogLine would give both (#1259, #1261) | a contract change |
| Every task's log opens on a run; today's Prerequisites keeps its log closed while it runs, as its tool list shows what the check found. Keeping one closed needs the block's view to say so (#1263). Today's also keeps its outputs' room, so the whole block keeps its size through fail, Check again and warn (web/e2e/prerequisites.spec.ts:20); e2e/prerequisites.spec.ts watches the view alone until then (#1692) | the next Prerequisites change |
| The log's prompt for an LLM can't add "(opened from <URL>)" for a remote runbook, as today's does: `SessionSummary` has the runbook file and no URL. With no log file, today's "names the log file" and "available as soon as a log file exists" don't port (#1264) | if it matters |
| The page behind a dialog's backdrop still scrolls under the wheel (a maximized log, AI Agent Access): AppModal draws a backdrop of its own and locks no scroll, as Radix's lock is a `<style>` the CSP refuses (app-modal.tsx:6-9) (#1326) | if it matters |
| A coloured log line's links carry target=_blank and no rel: ansi-to-react builds the `<a>` and takes none. Main's window-open handler denies every new window and opens the URL in the browser, so no window gets an opener (#1327, #1329) | if it matters |
| Main's trust has no RUNBOOKS_TEST_EXTRA_CA test seam, which today's has (electron/main/system-trust.ts). It reads the OS store again mid-session, as today's TLS card Retry (`refreshSystemTrust`) did: `SystemTrust.reread` (packages/app-main/src/system/trust.ts:421), on a refused certificate and on a credential block's Check again. glab's per-host `ca_cert` is dropped by the human's ruling of 2026-12-01 (`caCertHarvest`, #1610) (#1277) | the next GitAuth change |
| `runbooks open SOURCE`, which the installed launcher passes on, opens a runbook named "open": `launchArgument` takes the first positional (packages/app-main/src/launch.ts:75-81), where today's parseCliArgs drops a first `open` (#1278, #1331) | the packaging row (6.6), with finding 46's `runbooks open` |
| The updater runs only in a packaged build, and none is made until the cutover: the real feed, the download, and Restart and install-on-quit through main's will-quit are checked only by the unit tests' stand-ins. As in today's, no menu item or command checks for updates (#1279) | the packaging row (6.6) |
| docs/src/content/docs/security/shell-execution-context.md still says a Prerequisites block that can't find a tool reads PATH again, today's behaviour; once the rebuild replaces it, the paragraph says the window's focus reads PATH again, as ruled (#1280) | phase 6, when the old tree goes |
| The login shell capture (#1280): with SHELL unset or no marker, every focus logs another failure; a profile that leaves a background job holding stdout makes the capture wait its 5 s and fail, as today's does; fish and nushell weren't checked; the tests assert on log lines, not a status; the second instance's skipped capture has no test, as the e2e launches set TERM_PROGRAM. The test CLI reads no login shell, nor does today's (#1280, #1330) | if it matters |
| Credential providers get the engine's base environment, not the live PATH main reads again on focus: `providerEnvironment(base, …)` (packages/core/src/engine/engine.ts:661-662) (#1330) | the next credential change |
| A same-user process can swap the staged launcher for a symlink between staging and root's `install`, and root then copies what it points to into /usr/local/bin, 0755; today's has the same race (#1331) | the next CLI install change |
| A Sessions dialog switch that fails, or a delete the trash refuses, leaves the focus on the body once its disabled control is enabled again (#1334) | a sessions nits PR |
| A remote runbook's session resumes only while its clone is there: main deletes the clone at quit, so the Sessions dialog lists the session by a clone that is gone and can't open it, and a launch with no runbook is NothingToResume; today's clones the source again (`remoteSource`) (#1289, #1339, #1346) | if it matters |
| The Custom CA Certificate dialog shows what main trusts 5 s late when a setting changes and changes back to the file main trusts before main's watch reads either, since main reads only when the file named changes; waking the wait on settings changes too would close it. main.ts's `customCa: trust.changes` (main.ts:487) is checked by the e2e test only (#1344) | if it matters |
| Three copy buttons: files/copy.tsx, logs/copyButton.tsx and sessions/copyButton.tsx. One CopyButton (copied and not-copied states, the timer cleared, the failure reason) wants extracting, and the others moving onto it (#1348) | the next copy button change |
| A repository with no commit yet shows no checkout in the Files panel (git names no ref for it), and only `origin` is read for a repository's name and link (#1349, #1361) | if it matters |
| The Files panel's Changed files tab: git lists every untracked file (`git status --untracked-files=all`, as today's), so an untracked node_modules is read whole before the first 500 are kept; the tab draws every row of up to 4 MiB of diff lines, with no virtualisation; an edit to a file git ignores is no change, so the tab doesn't read it again, as today's (#1350, #1352) | if it matters |
| Under Bun on macOS, a file or link whose name holds a backslash fails the containment check, inside or not: a `runbooks test` or `runbooks mcp` run that leaves one in $GENERATED_FILES fails ("its place in the generated folder leads outside it", runFiles.ts), and the generated and changed files say it leads outside (#1362) | the next containment change |
| `SavedSessionSummary` has no count of runs, which today's Sessions dialog shows ("how many scripts it ran") (#1288) | if it matters |
| The Sessions dialog shows a runbook's full path; today's shortens the home folder to ~ (`useDisplayPath`) (#1289) | if it matters |
| A packaged app gives AwsAuth, GoogleAuth and AzureAuth no credential providers: engine.ts:136 provides `noCredentialProviders("The app")` beside `git`, so outside dev mode those blocks can't sign in. Release-blocking. The fix is built and parked on `rebuild/p6-real-credential-providers` (the app, then `runbooks test` and `runbooks mcp`, then the docs) | phase 6, before the cutover |
| A `{{ }}` in a Command's or Check's script validates clean, with no warning, and reaches the shell as written; the migration guide's search for one stands in (#1417) | a validate warning, phase 6 |
| An `env` value that reads a field no form the block reads has validates clean; the run then fails, naming the variable (#1426) | a validate warning, phase 6 |
| Nothing checks that every `WINDOW_COMMANDS` member has a `CommandSource`, so palette.test's list of commands with no source (`openFromUrl` today) can grow unnoticed | with Open from URL, phase 5 |
| The window doesn't say when Download logs leaves a log out of the zip (a session closed mid-read); only the console says why (#1469) | if it matters |
| The narrow layout's jsdom fallback in #1475 is never taken in the app, and no test checks it, as none can tell it from the wide layout | if it matters |
| On macOS, whether a ⌘K, ⌘F or ⌘G the page handles also fires the menu item's accelerator is inferred from Electron's docs (a `before-input-event` preventDefault stops the menu shortcuts), not shown: a native key press on a macOS runner (osascript `keystroke "k" using command down`) would settle it, ⌘K once leaving the palette open and ⌘G once going from 1 of 3 to 2 of 3 | macOS CI |
| A Check's `env` has no chips either, as Command's has none: no chip names the output a Check's `env` waits for, and the engine keeps no value a person types in place of that output, so the window has no field for it, no `data-state="entered"`, no run with the typed value and no Reset, which the old web/e2e/script-env.spec.ts checks (:21-58) and no e2e test can until both exist | with Command's environment variables and their chips: a protocol row |
| GitClone adopts an existing checkout from any path, an absolute one included, by a fast local clone into the session folder (item 1 of the form of 2026-12-02, B); the rebuild takes only a folder in the session's working folder (`localCheckout`, #831). `localCheckout`'s `after` (baseline/behaviour-changes.ts:186) contradicts it until #1720 changes it to adopt any other path | #1719 (contract), #1720 |
| Template's shared variable: the other block's value wins and is read-only, as today's, so an author hard-wires a value the operator can't change (item 2d of the form of 2026-12-02); the rebuild takes values from `TaskValues` with its own form last (#761; `valueSourcesOf` and `valuesFor`, packages/core/src/engine/session.ts:2387-2399) | the Template agent; no PR yet |
| Template keeps a file's executable bit and copies binary files as they are (item 2e of the form of 2026-12-02); the rebuild reads every file as text and writes each back as text (`templateFiles`, blocks/template/block.ts:109; the write, :243-247) | the Template agent; no PR yet |
| Template's and TemplateInline's Generate get a time limit matching the command preview's (item 3 of the form of 2026-12-02): `renderTemplate` (blocks/template/block.ts:251) and `renderFileStrict` (blocks/template-inline/block.ts:250) take no bounds, and only Cancel or a test's timeout stops them (#1023) | the Template agent; no PR yet |
| TemplateInline gets today's two copy buttons back, copy path and copy text (item 5 of the form of 2026-12-02); the rebuild has neither (#1023, the look's L1 to L3; blocks/template-inline/View.tsx draws no button) | the Template agent; no PR yet |
| Template's button reads Generate on its first run and Update after, with a live diff of what the run would change to review before it applies (the human's compromise of 2026-12-02); `templateGenerate` (baseline/behaviour-changes.ts:181) says "It renders only on a click on Generate", and blocks/template/docs.mdx:106 ("Generate is a click"), and both change with it | the Template agent; no PR yet |
| Template's values render as templates again, with today's chips (item 2c of the form of 2026-12-02): a typed `{{ }}` becomes a chip, a linked default gets a chip for each part, the chips take the previous styling back, and a waiting chip links to the block it waits on | #1721 (typed values render), #1723 (parts contract), #1724 (window chips and docs); stack #1725 |
| Form defaults take template functions again, as typed values do, and the contract's rules for a default say so (ruled 2026-12-02, 2c's follow-up, overruling 2026-11-30) | #1722 (functions in defaults); stack #1725 |
| An expired git sign-in gets an error that says what happened, and a clone or push block that fails for it links to the GitAuth block it relies on (the note to item 7c of the form of 2026-12-02) | #1713 (contract), #1714 (the error), #1716 (the link) |
| A string `oauthClientId` is the OAuth app for its host, or for github.com, as today's (item 8 of the form of 2026-12-02); row 4m built one OAuth app for every host | #1712 |
| GitPullRequest's base branch, when Base Branch is empty, is the clone's checked-out branch, as today's (item 9 of the form of 2026-12-02); the rebuild uses origin's default branch (#972) | #1715 (contract), #1716 |
| A GitLab instance URL with http:// is refused unless the runbook opts in (item 10 of the form of 2026-12-02); today's and the rebuild send the token over it in plaintext (#983) | #1712 |
| The rebuilt app's data folder (`APP_USER_DATA`, `runbooks-rebuild`) becomes today's, `runbooks`, shared with today's app (item 12 of the form of 2026-12-02; runbooks-14's finding 44) | the cutover |
| Tests cover every block and the core interactions between blocks (ruled 2026-11-30: "Make sure we have full coverage of all blocks and core interactions between our tests."): runbooks-reviewer's coverage audit, the skips classified and a matrix of blocks by interactions, is the checklist; no row held it | the gate, before the cutover |
| Redaction misses `user:password@` in a URL it doesn't know for a secret's: a proxy variable (HTTPS_PROXY and the rest) quoted in an error prints its password: `URL_CREDENTIAL_PATTERN` takes only `x-access-token:` and `oauth2:` (packages/core/src/domain/vcs/redact.ts:56) (runbooks-reviewer's review of #1698, 2026-12-02) | the next redaction change |
| Redaction misses fused and plural secret names: MYSECRETS, COOKIES, SIGNATURES, SECRETKEY, DATABASE_URL, STRIPE_SK, HMAC: `SECRET_WORDS`, `SECRET_ENDINGS` and `isSecretName` (packages/core/src/domain/vcs/redact.ts:87-129) (runbooks-reviewer's review of #1698, 2026-12-02) | the next redaction change |
| Optional: a secret-looking name that ends in FILE, PATH or DIR could print its value, as a path isn't the secret: `isSecretName` (packages/core/src/domain/vcs/redact.ts:126-129) (runbooks-reviewer's review of #1698, 2026-12-02) | the next redaction change, if wanted |
| Mutant Z7 survives: `publishes`'s `=== false` (blocks/index.test.ts:343-345) is pinned by no test; a toy-block test would pin it (runbooks-reviewer's review of #1698, 2026-12-02); #1698's Gaps say so | the next redaction change |
| The docs' list of secret words (docs/src/content/docs/authoring/testing.mdx:440) is kept by hand beside `SECRET_WORDS` and `SECRET_ENDINGS` (packages/core/src/domain/vcs/redact.ts:87-118); no check ties the two (#1695's Gaps) | the next redaction change |
| `NodeSessionDatabase`'s "switches a database the other one made to WAL once the other's write ends" fails under load with "unable to open database file" (packages/platform-node/src/layers/NodeSessionDatabase.test.ts:314; seen again in runbooks-reviewer's review of #1698, 2026-12-02); the "second Runbooks" tests failed once more under local load on 2026-12-01 | if it recurs |
| No e2e test shows a new session of a runbook giving its local page empty storage (`pageStoragePerSession`): Reset Session from the menu (`resetFromMenu`), then the page reads nothing back (the e2e wave's review) | the next embeds e2e change |
| e2e/bridge.ts copies the bridge's name (`BRIDGE`, packages/app-main/src/bridge.ts) and no test checks the copy: an app-main test that reads e2e/bridge.ts would (the e2e wave's review) | the next e2e change |
| The local page storage test flushes the partition before each close (e2e/embeds.spec.ts:541-545) and doesn't check that the token reached the disk: a poll of the partition's Local Storage files for it would (the e2e wave's review) | the next embeds e2e change |
| What Undo Submit does to a form's outputs, withdrawing them, no docs page says (the e2e wave's review) | the docs pass before the cutover |
| e2e/system-trust.spec.ts's CI guard checks that Node reads the OS trust store, not that Electron's main does (the e2e wave's review) | the next system-trust change |
| e2e/git-auth.spec.ts's two waits of `AFTER_STORE_READ` (30 s each) can together pass the test's 60 s timeout (the e2e wave's review) | the next GitAuth e2e change |
| A spec header's sentence about the fake git sign-in tab is untrue (the e2e wave's review, which names no spec). Of the two candidates, e2e/git-auth.spec.ts:12 holds (its test at :218 types a token into the Personal Access Token tab of a block that pins nothing, then picks the provider), and e2e/long-paths.spec.ts:239 is an assertion, not its header; its header's only sign-in sentence (:27-31) says AwsAuth and GoogleAuth "sign in through the fake providers", where they sign in nowhere in it (`detectCredentials={false}`). Unconfirmed which sentence the review meant | the next e2e change, once the review names the line |
| testdata/kitchen-sink/checks/verify-workdir.sh's FAIL branch is reached by no test (the e2e wave's review): with the script replaced by `exit 0`, all 5 of kitchen-sink's runbook test cases pass (runbooks-reviewer, #1708). No case reaches it without breaking the product | a change that gives a runbook test a way to reach a check's FAIL step |
| e2e/sample-runbooks.spec.ts's first draws wait the default 5 s, where kitchen-sink's first draw waits `FIRST_DRAW` (30 s) on a cold app under Xvfb (the e2e wave's review) | the next sample-runbooks e2e change |
| The drag helper is in three copies: e2e/fixtures.ts's `dragBy`, and copies in e2e/files-panel.spec.ts and e2e/resize-runbook.spec.ts (the e2e wave's review) | the next drag e2e change |
| e2e/system.spec.ts:82 copies `recordBrowserOpens` inline as `recordOpened` (the e2e wave's review) | the next system e2e change |
| resume.test.ts saves rows named calm-cedar (packages/core/src/engine/resume.test.ts:1464, :1575), a name the generator can draw; #1696 saves its row before any session draws one, rather than a name no candidate can equal with a test that pins it, as the review suggested (the name-collision nit of #1695 to #1697's review) | the next resume test change |
| The runbook's width is saved after it is drawn, not awaited (packages/app-renderer/src/files/filesPanel.tsx:140, `ChangeSettings`), so a reload between a drag's end and the engine's write draws the layout's width; #1697's test waits for settings.json first, and the app is unchanged. The 741 of #1695's run 46798123871 is neither the dragged 450 nor a width the test set, and is unexplained (#1697's review) | if it recurs: the run's trace, then a flush of pending settings before unload |
| A squashed PR's message keeps each commit's gate numbers ("25 left, 6 held by an index row ..." in 8d6b61916, #1692), which later commits in the same PR change, so the merged message gives stale counts (the e2e wave's review) | the next e2e PR: give the gate's numbers at the PR's head too |
| 8d6b61916's message (#1692, the long paths part) reasons that each description's 162-letter segment, "about 1300px at 16px, runs past a frame about 735px wide"; neither width was measured (the e2e wave's review) | the next long-paths e2e change: measure the frame in the test |
| e2e/runbook-scrollbar.spec.ts:291 makes the system's colors light, so the loop's first pick of Light (:306-307) changes nothing it measures, and a `pickTheme` that did nothing would pass it (the e2e wave's review) | the next scrollbar e2e change |
| The first `globals` credit (baseline/gate/e2eSpecs.ts:468) pins only `expect(await inGuest(app, relay, globals)).toEqual([`, the line's start, not the names it expects (the e2e wave's review) | the next e2e map change |
| The gate takes an `uncovered` item (baseline/gate/e2eSpecs.ts:38-47) on its word: it checks that a `row` is in the index and a `change` is in CHANGES, not that what the item says no test does is still not done (the e2e wave's review) | the next e2e map change |
| A ruling's quote in baseline/behaviour-changes.ts is wrapped over two comment lines, so a search for the quote misses it (the e2e wave's review) | the next behaviour-changes edit |
| The welcome screen's Install command line tool, on success, shows main's native "CLI Installed" box and stays offered, where today's turned into an Installed card and checked at launch (`cli:check-install`); ee4cd0c84's message says "a success is as before", which is untrue (#1702's review, owed 1) | the next welcome change |
| welcomeWays.tsx's RpcClientError and failed branches have no test (a bridge failure), and main.ts's `cliInstaller` wiring no unit test (#1702's review, owed 2) | the next welcome change |
| #1702's ee4cd0c84 is red in e2e on its own, which its message doesn't say, nor #1702's body (#1702's review, owed 3) | the lead, in #1702's body, before stack #1705 merges |
| The CLI install's failure: `failureOf` (#1702's packages/app-main/src/system/cliInstallDialogs.ts:43-47) tells a cancel by a substring, and no test has a failure whose message holds "dismissed" or "User canceled" without being a cancel, which it would swallow; its message is unbounded (a 500 KB stderr), on Windows it carries the `reg add` PATH, and `execFile` has no timeout (#1702's review, owed 4; the staged launcher's race has its row) | the next CLI install change |
| The check that NOT_DRIVEN names every testdata folder of its blocks (e2e/step-3-fixtures.spec.ts:512) runs only in CI's E2E job, so a new folder fails there first (#1704, run 46812184329): as a bun test in baseline/step3Fixtures.test.ts, Unit Tests and local runs would catch it | a tooling PR |
| e2e/look/look.ts imports web/e2e/fixtures.ts, the one new-tree file that fails the e2e typecheck once the old tree is gone (TS2307 at :43, TS2339 at :353 in #1759's simulated PR3), and scripts/no-nested-node-modules.ts names the old tree's node_modules folders; both are pinned in the old-tree guard (#1759's review) | done in #1776 (6.5 PR2): e2e/look/ is deleted and the nested node_modules check names no folder |
| AGENTS.md's old-tree section names the old tree's folders and web/e2e/fixtures.ts, so scripts/agents-md.test.ts fails once the old tree is gone (#1759's simulated PR3, review round 3) | done in #1778 (6.5 PR3): the section says the folders are deleted and names old-tree-gone.test.ts |
| The old tree's src/layers/NodeBundleProducer.ts:75 and :79 still say `boilerplate_version` in the justfile, which #1707 replaced with resources/boilerplate.lock (the old tree, so a row, not a fix) | none: row 6.5 deletes the old tree |
| `just fetch-boilerplate`'s Windows and darwin-amd64 passes run only in .github/workflows/release.yml (:134, :241); test.yml fetches linux-amd64 and the macOS runner's own, so a pin for those two is first checked at a release (runbooks-reviewer, #1707) | a release, or a CI job that fetches every pin |
| `just bump-boilerplate` is trust on first use (docs/src/content/docs/development/workflow.md:90 says so): boilerplate's pins are the digests GitHub's API gives for a release's files, which nothing checks against a second source, where the plugins' are checked against their release's `SHA256SUMS` (scripts/plugins/lock.ts:24-30) (runbooks-reviewer, #1707 with #1726) | a boilerplate release that publishes checksums or attestations |
| `just test-runbooks` and the old CLI fail to load testdata/kitchen-sink/runbook_test.yml ("invalid expect value "ready""), so its 19 fixture failures become 20, where AGENTS.md says it runs "as CI does" (the old tree, so a row, not a fix; #1708's review) | moot: #1776 (6.5 PR2) removes `just test-runbooks`; `just gate-fixtures` runs the fixtures through the rebuilt CLI |
| kitchen-sink's dir-picker-test asserts that PATH is the path its case types (testdata/kitchen-sink/runbook_test.yml:49, :109-115); the DirPicker checks no folder is there, so it holds for any text and tests no picking (#1708's review) | if DirPicker comes to check its path |
| readLoginShellPath's "returns soon after the shell exits, though a background job holds its stdout open" (packages/app-main/src/system/shellEnvironment.test.ts:333) times from before the spawn, under 4 s, where the hung-shell tests now time from the shell's start; it passed 8 runs at once under 24 busy loops (the #1710 flake fix's Gaps) | if it fails under load |
| `populateShellEnv`'s capture at start gets `killShellGroup`'s second kill (packages/app-main/src/system/shellEnvironment.ts:78-115) with no test of it there: spawnSync kills the shell first and the group only after the shell has gone, so a fork as the shell's kill came is already in the group at the first group kill (the second kill's Gaps) | the next PATH change |
| `killShellGroup`'s second kill signals the group by the shell's pid 100 ms later; a group gone in that time whose number a new group took would be signalled. Not seen: the number is held while any process of the group lives (the second kill's Gaps) | if it is ever seen |
| Muted text is under AA's 4.5 in light (dark 5.31 to 5.81), on a block's own surface and on every tint: `text-muted-foreground` on `.block`'s `bg-muted` is 4.35, so every block at rest fails, `.block-outputs dd` too; inside a block its state tints, credential 4.47, running credential and finished with a warning 4.22, running task 4.33, finished 4.38, errors 4.33: app.css :288, :291, :298, :311, :318, :321, :413, :421, :473, :586, :689, :702, :705, :725, :808, :814, :818, :838, :856, :917, :967 and the views of Prerequisites, TemplateInline, Iframe and DirPicker; and `.files-diff-number` (:1266) in an added or removed row. (:628 and :631, in `.script-change-diff` on `bg-background`, and :743, on `bg-card`, pass at 4.74.) The light theme's `--muted-foreground` (packages/ui/src/theme.css:85) at oklch(0.535 0 0), from 0.556, paints #6d6d6d: 4.61 on the worst surface, 4.6 or more on the rest, the page and `bg-muted`, and 3.83:1 against the foreground (4.18 now). At 0.54 it paints #6f6f6f, 4.48 on warning-muted, under 4.5 (the diff fold button's commit, and the reviewer's check of it in Chromium, in #1726) | the lead's list for the human: that one token, or a fix per rule |
| text-destructive on bg-destructive-muted is 4.36:1 in light: a danger Admonition's text (blocks/admonition/View.tsx:66) and the page's failed notice (app.css:144, `.failed`) (the diff fold button's commit, in #1726) | the lead, with the muted text's row above |
| A process the shell's profile starts in a new session (`setsid`) leaves the shell's group, so `killShellGroup` can't reach it and it outlives a stopped read; neither the code nor the docs ("with what its profile started") say so. Not new: `killShellGroup` dates from 3897ea028 (the reviewer's check of the second kill, in #1726) | the next PATH change |
| The second kill's test fails without it only on macOS: on Linux the kernel closes the fork race, so CI's Linux jobs pass with the second kill removed (the second kill's commit and the reviewer's check, in #1726) | if CI gains a macOS unit job |
