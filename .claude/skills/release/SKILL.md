---
name: release
description: Cut a Runbooks release, or a beta of the next one - check main is ready, open the uptick PR, run the Build and Release workflow, which makes the draft release pinned to a commit and attaches the installers, check the draft, and write the release notes with stills and recordings taken from the app. Use when asked to release, cut, ship or uptick a version, to cut a beta, or to write release notes.
---

# Releasing Runbooks

A release is a GitHub release pinned to one commit of `main`. The Build and Release workflow (`.github/workflows/release.yml`), started by hand with a version and a commit, refuses anything but a proper release, creates the draft release of the version targeting the commit, builds the app for macOS, Linux and Windows from that commit, and attaches the installers to the draft. The maintainer publishes the draft, which creates the tag. `docs/src/content/docs/development/workflow.md` ("Releasing") describes the workflow.

Do the steps in order. `X.Y.Z` is the new version, `vX.Y.Z` its tag, `vPREV` the last published release (for a beta, see "A beta"), and `<sha>` the full 40-character lowercase SHA of the commit released.

**Wait for the maintainer's go before each outward step**: pushing and opening a PR (the plugin bump of step 1.5, the macOS floor's, the uptick), starting the workflow (which both creates the draft and starts the build), rerunning its jobs or CI's, deleting a draft, and writing the notes into the draft. Never merge a PR and never publish the release: both are the maintainer's.

Work in worktrees of your own (`git worktree add`), never in a checkout another session may be using.

## A beta

A beta, `vX.Y.Z-beta.N`, is a build of the next version, `X.Y.Z`, to try before it ships. Cut it with the steps below. Where a step says `X.Y.Z` or `vX.Y.Z`, a beta's is `X.Y.Z-beta.N` or `vX.Y.Z-beta.N`, except where a step says otherwise. What differs:

- **The version.** `X.Y.Z` is the version the beta leads to: the next patch, minor or major of the highest published `vX.Y.Z` release, with no published release and no tag as `vX.Y.Z`. `N` is 1 for the first beta of it, and after that one more than the highest published `vX.Y.Z-beta.*`, counted as a number (`beta.10` follows `beta.9`). Pick both with the maintainer. The workflow refuses another `N`, any other label (`rc`, `alpha`) and build metadata.
- **The uptick PR** is the same: `"version": "X.Y.Z-beta.N"` in `package.json`, and `chore: uptick to X.Y.Z-beta.N` as its title.
- **It is a pre-release.** The workflow makes the draft a pre-release, and marks a reused draft of a beta that is not one. Publish it as one: leave "Set as a pre-release" checked, and never choose "Set as the latest release". GitHub never makes a pre-release the latest release, so an installed app that is not a beta is never offered it.
- **`vPREV`** is the highest published release by semver with betas counted: the previous beta of `X.Y.Z` when it has one, otherwise the last release. The draft's notes and the uptick PR's list start there, so beta.2 lists what changed since beta.1.
- **`unreleased.md` stays as it is.** Only the stable release `X.Y.Z` empties it, so its notes still list what each beta had. For that release `vPREV` is the last stable release, so its generated list covers the betas' changes too, and its uptick PR sets plain `X.Y.Z`.
- **Pictures** (step 6) are the maintainer's call for a beta: ask.

The label is `beta` and not `rc` because of auto-update. electron-updater moves an installed pre-release on to a later pre-release, and to the stable release, only for `alpha` and `beta`: an app on `0.36.0-rc.1` would be offered only later `rc` releases, never `0.36.0`.

## 1. Before starting

Stop and report the first check that fails.

1. **The maintainer said go.** Ask, unless they asked for this release themselves.
2. **The version.** Find the last release and what changed since:

   ```bash
   git fetch origin
   gh release list --exclude-drafts --exclude-pre-releases --limit 1 --json tagName --jq '.[0].tagName'   # vPREV of a release
   gh release list --exclude-drafts --limit 10 --json tagName,isPrerelease --jq '.[] | [.tagName, .isPrerelease] | @tsv'   # for a beta: the highest vX.Y.Z or vX.Y.Z-beta.N by semver is vPREV, leaving out a vX.Y.Z marked pre-release
   gh release list --limit 10 --json tagName,isDraft --jq '.[] | select(.isDraft) | .tagName'
   git log --oneline vPREV..origin/main
   ```

   The second command lists drafts: a draft already there for the version you pick is a release someone else started, and the workflow reuses it only for the commit it targets, so ask. Pick `X.Y.Z` with the maintainer: the next patch for fixes only, the next minor for anything new or changed. The workflow accepts only the next patch, minor or major of the highest published `vX.Y.Z` release by semver, not a draft, not a prerelease and not a beta, and only a version with no published release or tag. A beta is accepted for such an `X.Y.Z`, as "A beta" says.
3. **The uptick worktree.** `git worktree add <dir> -b chore/uptick-X.Y.Z origin/main`. Run the next two checks in `<dir>`.
4. **`main` is green.** CI runs on each push to `main`:

   ```bash
   gh run list --workflow test.yml --branch main --event push --commit "$(git rev-parse HEAD)" --json status,conclusion,url
   ```

   It must show `"status":"completed"` and `"conclusion":"success"`. While it runs, wait.
5. **The plugins.** `resources/plugins.lock` pins the plugin release the app runs, and the pins must be that release's:

   ```bash
   just check-plugin-pins                                           # exit 0
   just test-plugins                                                # exit 0
   grep '"version"' resources/plugins.lock | sort -u               # the pinned plugin version
   gh release list -R gruntwork-io/runbooks-plugins --exclude-drafts --limit 1
   ```

   If the last command lists a newer plugin release than the lock pins, ask the maintainer whether this release needs it. If it does, it lands first, in its own PR (`just bump-plugins <version>`), and this step starts again.

## 2. The uptick PR

The uptick changes only `"version"` in `package.json`: `bun.lock` doesn't hold it, and the build reads it from `package.json`. To see what the last one changed, diff the commit vPREV targets with its parent:

```bash
t=$(gh release view vPREV --json targetCommitish --jq .targetCommitish)
git diff --stat "$t^1" "$t"                                  # package.json | 2 +-
```

1. Set `"version": "X.Y.Z"` in `<dir>/package.json` (`X.Y.Z-beta.N` for a beta). `git -C <dir> diff --stat` must show `package.json | 2 +-` and nothing else.
2. If Electron changed major version since vPREV, check the macOS floor first (below).
3. Commit as `chore: uptick to X.Y.Z`. On the maintainer's go, push and open the PR with that title. Its body says "Bumps the app version to X.Y.Z for the next release." and lists the PRs merged since vPREV, as `- title (#N)`, with no `@login`: GitHub notifies each account a PR body names. This turns GitHub's generated notes into that list, dropping their "by @login in URL" and their "New Contributors":

   ```bash
   gh api repos/gruntwork-io/runbooks/releases/generate-notes \
     -f tag_name=vX.Y.Z -f target_commitish=main -f previous_tag_name=vPREV --jq .body \
     | tr -d '\r' \
     | sed -nE 's|^\* (.*) by @[^ ]+ in https://github\.com/gruntwork-io/runbooks/pull/([0-9]+)$|- \1 (#\2)|p'
   ```

   `tr` takes out carriage returns first: a release body GitHub returns, such as `gh release view`'s, ends its lines with CRLF, and the `sed` matches none of them. Then `grep -c @` on the list must print 0: put a title that holds an `@`, such as a dependency's `@types/node`, in backticks.

4. Wait for its CI to pass and for the maintainer to merge it. `<sha>` is the commit the merge made on `main`, which `git rev-parse origin/main` also prints right after the merge:

   ```bash
   gh pr view <number> --json state,mergeCommit --jq '[.state, .mergeCommit.oid] | @tsv'   # MERGED  <sha>
   git fetch origin && git show <sha>:package.json | grep '"version"'                       # "version": "X.Y.Z"
   ```

   Then wait for CI's push run on `main` at `<sha>` to conclude `success`: step 1.4's command with `--commit <sha>`. The workflow refuses the commit until it has.

### The macOS floor

`.github/scripts/release/merge-mac-latest.mjs` writes `MINIMUM_DARWIN_VERSION` into `latest-mac.yml`, and an installed app on an older macOS isn't offered the update. It must match the oldest macOS the Electron in the release runs on.

```bash
git diff vPREV origin/main -- package.json | grep '"electron"'    # no output: Electron is unchanged, nothing to do
just _electron-binary
plutil -extract LSMinimumSystemVersion raw node_modules/electron/dist/Electron.app/Contents/Info.plist
```

macOS 13 is Darwin 22, 14 is 23, 15 is 24, 26 is 25. If the floor is above `MINIMUM_DARWIN_VERSION`, raise it, as a full `x.y.z` string such as `'23.0.0'`, in its own PR, merged before the uptick.

## 3. Start the build

On the maintainer's go, start the workflow. This one step creates the draft release and starts the build:

```bash
before=$(gh run list --workflow release.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0')
gh workflow run release.yml -f version=vX.Y.Z -f commit=<sha>
gh run list --workflow release.yml --limit 5 --json databaseId,headSha,url \
  --jq ".[] | select(.databaseId > $before) | [.headSha, .url] | @tsv"
```

Don't add `--ref`: the run takes `main`'s copy of the workflow, and builds `<sha>`. The last command prints the head commit and URL of each run started since `before`, the URL's last part its id; GitHub can take a few seconds to list a new run, so until it prints one, run it again. `--limit 1` alone, right after the dispatch, can list the previous release's run.

When it prints more than one, another person started a run too: take the one whose head commit is `<sha>`. A dispatched run's head is `main`'s tip when it started, not its `commit` input, so it is `<sha>` only while nothing has merged since the uptick. When none matches, add `--user "$(gh api user --jq .login)"` to the last command, which then lists only the runs of the account `gh` signs in as.

Its Validate Release job checks these in order, before it creates anything. A refused run creates nothing; its error annotation names the input, its value and what was expected (`gh run view <run id> --log-failed`):

| Gate | Fix when it refuses |
| --- | --- |
| `version` is `vX.Y.Z` or `vX.Y.Z-beta.N`, with N from 1 and no leading zero, and no other pre-release label or build suffix | Pass it with its `v`, as `v0.36.0` or `v0.36.0-beta.1`. |
| `commit` is the full 40-character lowercase SHA of a commit in this repository | Pass `<sha>` as `gh pr view` printed it, never a branch or a short SHA. |
| `main` holds the commit | Pass the uptick's merge commit, not its PR branch's head. |
| `package.json` at the commit holds `version` without its `v`, a beta's suffix included | The uptick hasn't merged, or the commit is older than it: pass its merge commit. |
| `version` is the next patch, minor or major of the highest published `vX.Y.Z`, with no published release or tag | Pass one of the three versions the annotation lists. One already published or tagged needs a new uptick to another version. |
| For a beta, `X.Y.Z` is one of those three, with no published release and no tag as `vX.Y.Z`, and `N` is 1 or one more than the highest published `vX.Y.Z-beta.*` | Pass the beta the annotation names, or a beta of one of the three versions it lists. A beta of a version already released or tagged needs a new uptick to another version. |
| CI (`test.yml`) concluded `success` on a push to `main` at the commit | No such run: pass a commit that was `main`'s head when CI ran. One under way or failed: wait for it, or rerun it on the maintainer's go, then start again. |
| `APP_USER_DATA` in `packages/platform-node/src/mcp/contract.ts` at the commit is `"runbooks"`; an older commit that lacks the file is refused here too | Stop and tell the maintainer: a PR to `main` must set it back, and the release is of a commit after it. |

Last, it creates the draft release `vX.Y.Z`, titled `vX.Y.Z`, targeting `<sha>`, with GitHub's generated notes from `vPREV` on, which step 7 replaces. A beta's draft is a pre-release. GitHub refuses a release body of more than 125,000 characters, which the notes of a long gap since `vPREV` can pass: when the generated notes are over 125,000 bytes, the draft's body is instead a short note that gives their size and the limit and links `https://github.com/gruntwork-io/runbooks/compare/vPREV...vX.Y.Z`, and the run prints a `::warning::`. The link works once the tag exists, at publishing. If GitHub can't generate the notes, the run fails before it creates anything. If drafts of the version are already there:

- One that targets `<sha>` is reused. If it is a beta's and is not a pre-release, the workflow marks it as one.
- One that targets another commit is refused, naming both. Run with the draft's commit to build it again, or, on the maintainer's go, `gh release delete vX.Y.Z` and run again.
- Two or more are refused. On the maintainer's go, delete all but the one to build.

## 4. Watch it and check the draft

```bash
gh run watch <run id> --exit-status      # in the background; exits 0 once every job passed
```

A second run of the same version waits for the first to finish; it doesn't cancel it. GitHub keeps one waiting run of a version, though: a third run cancels the second while it waits. Upload Release Assets attaches only to a draft that still targets `<sha>`: if the draft is published or retargeted during the build, it uploads nothing. Never pass `--target` to `gh release edit`.

Build macOS, which packages both architectures one after the other, takes longest. To see how long the last release's jobs took:

```bash
id=$(gh run list --workflow release.yml --status success --limit 1 --json databaseId --jq '.[0].databaseId')
gh run view "$id" --json jobs --jq '.jobs[] | "\(.name)\t\(((.completedAt | fromdate) - (.startedAt | fromdate)) / 60 | floor) min"'
```

Write the notes (step 5) meanwhile.

When it passes, check the draft:

```bash
gh release view vX.Y.Z --json isDraft,targetCommitish,name --jq '[.isDraft, .targetCommitish, .name] | @tsv'   # true  <sha>  vX.Y.Z
gh release view vX.Y.Z --json isPrerelease --jq .isPrerelease                                                           # a beta only: true
v=X.Y.Z
diff <(gh release view "v$v" --json assets --jq '.assets[].name' | sort) <(printf '%s\n' \
  "Runbooks-$v-mac-arm64.dmg" "Runbooks-$v-mac-arm64.zip" "Runbooks-$v-mac-x64.dmg" "Runbooks-$v-mac-x64.zip" \
  "Runbooks-$v-linux-x86_64.AppImage" "Runbooks-$v-linux-amd64.deb" "Runbooks-$v-win-x64.exe" \
  latest-mac.yml latest-linux.yml latest.yml SHA256SUMS | sort)                         # no output: the 11 assets, no more
gh release download "v$v" -p SHA256SUMS -O - | wc -l                                     # 7, one per installer
gh release download "v$v" -p latest-mac.yml -O - | grep -E 'url:|minimumSystemVersion' # both arches, and the floor
```

If a job fails, read `gh run view <run id> --log-failed` and report the failing step with its lines. Then, on the maintainer's go:

- `gh run rerun <run id> --failed` runs the failed jobs again ("Re-run failed jobs"). A new run with the same version and commit works too: it reuses the draft. Upload Release Assets deletes every asset an earlier run left on the draft before it uploads.
- A fix that needs a new commit: merge it to `main` and wait for its CI, then `gh release delete vX.Y.Z`, since the draft targets the old commit, and start the workflow with the new `<sha>`.

### Not proven before a release

Before it uploads, the release job starts the packaged macOS app (Apple silicon only, signed when the certificate secret is set) and the packaged Windows app on its runners: each trusts a runbook, renders a file and writes one (`just check-packaged-app`). CI's Windows job does the same with a folder package (`electron-builder --dir`) of its own, and CI's Packaged E2E Tests runs the `@packaged` specs against a Linux one, then installs a `.deb` made from it and runs its `runbooks` command. The release job also checks the installed `runbooks` command on the Apple silicon app (`just check-installed-command`). CI checks it too, on a `.deb`, an AppImage and a Windows folder package of its own. A green build doesn't prove these:

- The installers: nothing installs the release's dmg, zip, AppImage, deb or nsis.
- The Intel Mac's app and CLI, which nothing runs (the release's checks run on the arm64 pass only). The CLI's cross-compiled signature is valid only once electron-builder signs it.
- Anything only a person's own machine shows, such as Gatekeeper's check of a downloaded app, or Windows' warning about an unsigned installer.

Tell the maintainer these are unproven, so they can install from the draft's assets and try them before publishing.

## 5. Write the release notes

### Gather the changes

```bash
git log --oneline vPREV..<sha>
gh release view vX.Y.Z --json body --jq .body
git show <sha>:.github/release-notes/unreleased.md
```

- `unreleased.md` holds entries written ahead, with the changes that make them: start from them. The first PR after the stable release empties it, down to its comment; a beta leaves it.
- The second command gives the notes the workflow put on the draft: GitHub's list of the PRs since `vPREV`, which goes under "All changes", and its Full Changelog line. When the run warned that the notes were too long, the draft holds only the short note: get the list with step 2's `generate-notes` pipeline, which gives it as `- title (#N)` lines. Read each user-facing PR's description and diff, not only its title. A commit pushed straight to `main` has no PR: add it by hand.

### Format

Match the last releases (`gh release view vPREV --json body --jq .body`). Keep the notes short, and write for someone who uses or writes runbooks, not for a contributor.

````markdown
## 🛠️ Behavior Changes        (only if something existing now acts differently; goes first)

- One line for each change, and what to write instead. (#120)

## ✨ New Features

### Named for what the user can now do

```mdx
<the smallest snippet that shows it>
```

One short paragraph: what it does, where it works, the limits worth knowing. [Docs](https://runbooks.gruntwork.io/...) (#123)

📎 feature-name.png

### Also new

- One line for each small feature. (#124)

## 🐛 Fixes

- One line for each fix, saying what now works. (#125)

<details>
<summary>All changes</summary>

<the generated PR list>

</details>

**Full Changelog**: https://github.com/gruntwork-io/runbooks/compare/vPREV...vX.Y.Z
````

- Leave out a section with nothing in it. Dependency bumps, tests, CI and refactors appear only under "All changes".
- A release body holds at most 125,000 characters. When "All changes" would take the notes past that, as the list of a long gap can on its own, leave it out and keep the Full Changelog line.
- Put several PRs in one entry when they make one feature: `(#394, #395)`. GitHub doesn't link a range such as `#362–#365`: list each number.
- If a runbook that uses a feature needs this version to open, say so, as v0.35.0's "A runbook that uses `tenants`, `azureTenants` or `cloud` needs this version."

### Check the docs links

Each `[Docs](...)` link must reach a page, and its `#anchor` a heading on it, in the docs at `<sha>`. In the worktree built for the pictures (media.md), build the docs site and check the notes against it:

```bash
cd docs && bun install --frozen-lockfile && bun run build && cd ..
.claude/skills/release/check-doc-links.sh <notes file>    # "checked N links", exit 0
```

It prints each link that fails, as `no page:` or `no anchor:`, and exits 1.

## 6. Pictures

Each change a reader would want to see gets a picture:

| Change | Picture |
| --- | --- |
| An interaction: several steps, state that changes over time, something that folds, moves or updates as you type | A recording (`.mp4`) |
| It shows in one frame: a new field, label, layout or style | A still (`.png`) |
| Nothing visible, or a fix whose "after" looks like any other screen | None |

Read [media.md](media.md) before taking any: it builds the release commit and runs `capture.ts`, which launches the app with its window never shown, a mock keychain, its own user data and an empty home folder, and signs auth blocks in against the fakes. It refuses a picture whose text holds the machine's home folder, user name or host name: a still's block as it is shot, and a recording's whole page, text and field values, at every change from before its first frame to after its last. It knows no other private data, and reads only the app's own page, not an iframe's page, a shadow root, a canvas or an image, so look at every picture yourself too (media.md, "No private data"). A capture stopped with Ctrl-C once the app is up closes it and writes nothing; media.md says what a stop while it starts may leave. Keep the files in the scratch folder: never commit them or attach them to the release.

## 7. Hand over

1. Write the notes to a file in the scratch folder, with a `📎 <file name>` line where each picture goes. `wc -c < <file>` must print at most 125000: GitHub refuses a longer release body.
2. Show the maintainer the notes, and each picture's full path and size.
3. On their go, replace the draft's body, GitHub's generated notes or the short note, with yours and check it is still the same draft:

   ```bash
   gh release edit vX.Y.Z --notes-file <file>
   gh release view vX.Y.Z --json isDraft,targetCommitish,name --jq '[.isDraft, .targetCommitish, .name] | @tsv'   # true  <sha>  vX.Y.Z
   ```

4. Report to the maintainer:
   - the draft's URL (`gh release view vX.Y.Z --json url --jq .url`), its commit, and the workflow run's URL and result;
   - the asset check's output from step 4;
   - the unproven list above;
   - what is left for them: drag each picture onto its 📎 line in the draft's editor and delete the line, install from the draft's assets and try what is unproven, and publish (a beta as a pre-release, as "A beta" says).

## After publishing

Installed apps pick the release up through `latest*.yml`. The first PR after a stable release empties `.github/release-notes/unreleased.md`. A fix after the tag ships as a patch release: start again at step 1. An installed beta is offered later betas and the stable release; no other app is ever offered a beta. Its check asks for the release's `beta*.yml` first, gets a 404, since none is published, and then reads that release's `latest*.yml`: the 404 in its log is expected. A fix after a beta ships as the next beta.
