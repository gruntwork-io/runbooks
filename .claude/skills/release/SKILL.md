---
name: release
description: Cut a Runbooks release - check main is ready, open the uptick PR, run the Build and Release workflow, which makes the draft release pinned to a commit and attaches the installers, check the draft, and write the release notes with stills and recordings taken from the app. Use when asked to release, cut, ship or uptick a version, or to write release notes.
---

# Releasing Runbooks

A release is a GitHub release pinned to one commit of `main`. The Build and Release workflow (`.github/workflows/release.yml`), started by hand with a version and a commit, checks both, makes the draft release, builds the app for macOS, Linux and Windows from that commit, and attaches the installers to the draft. The maintainer publishes the draft, which creates the tag.

Do the steps in order. `X.Y.Z` is the new version, `vX.Y.Z` its tag, `vPREV` the last published tag, and `<sha>` the full 40-character commit released.

**Wait for the maintainer's go before each outward step**: pushing and opening the uptick PR, starting the workflow, and writing the notes into the draft. Never merge the uptick PR and never publish the release: both are the maintainer's.

Work in worktrees of your own (`git worktree add`), never in a checkout another session may be using.

## 1. Before starting

Stop and report the first check that fails.

1. **The maintainer said go.** Ask, unless they asked for this release themselves.
2. **The version.** Find the last release and what changed since:

   ```bash
   git fetch origin
   gh release list --exclude-drafts --limit 1 --json tagName --jq '.[0].tagName'        # vPREV
   gh release list --limit 10 --json tagName,isDraft --jq '.[] | select(.isDraft) | .tagName'
   git log --oneline vPREV..origin/main
   ```

   The second command lists drafts: a draft already there for the version you pick is a release someone else started, so ask. Pick `X.Y.Z` with the maintainer: the next patch for fixes only, the next minor for anything new or changed. The workflow accepts only the next patch, minor or major of the highest published version.
3. **The uptick worktree.** `git worktree add <dir> -b chore/uptick-X.Y.Z origin/main`. Run the next two checks in `<dir>`.
4. **`main` is green.** CI runs on each push to `main`:

   ```bash
   gh run list --workflow test.yml --branch main --event push --commit "$(git rev-parse HEAD)" --json status,conclusion,url
   ```

   It must show `"status":"completed"` and `"conclusion":"success"`. While it runs, wait.
5. **The plugins.** `resources/plugins.lock` pins the plugin release the app runs, and the pins must be that release's:

   ```bash
   just check-plugin-pins                                           # exit 0
   grep '"version"' resources/plugins.lock | sort -u               # the pinned plugin version
   gh release list -R gruntwork-io/runbooks-plugins --exclude-drafts --limit 1
   ```

   If the last command lists a newer plugin release than the lock pins, ask the maintainer whether this release needs it. If it does, it lands first, in its own PR (`just bump-plugins <version>`), and this step starts again.

## 2. The uptick PR

The uptick changes only `"version"` in `package.json`, as every release from 0.28.0 to 0.35.0 did: `bun.lock` doesn't hold it, and the build reads it from `package.json`.

1. Set `"version": "X.Y.Z"` in `<dir>/package.json`. `git -C <dir> diff --stat` must show `package.json | 2 +-` and nothing else.
2. If Electron changed major version since vPREV, check the macOS floor first (below).
3. Commit as `chore: uptick to X.Y.Z`. On the maintainer's go, push and open the PR with that title, and in its body the PRs since vPREV:

   ```bash
   gh api repos/gruntwork-io/runbooks/releases/generate-notes \
     -f tag_name=vX.Y.Z -f target_commitish=main -f previous_tag_name=vPREV --jq .body
   ```

4. Wait for its CI to pass and for the maintainer to merge it. Then take the commit it made on `main`:

   ```bash
   gh pr view <number> --json state,mergeCommit --jq '[.state, .mergeCommit.oid] | @tsv'   # MERGED  <sha>
   git fetch origin && git show <sha>:package.json | grep '"version"'                       # "version": "X.Y.Z"
   ```

   and wait for `main`'s CI at `<sha>` to pass (step 1.4's command with `--commit <sha>`).

### The macOS floor

`.github/scripts/release/merge-mac-latest.mjs` writes `MINIMUM_DARWIN_VERSION` into `latest-mac.yml`, and an installed app on an older macOS isn't offered the update. It must match the oldest macOS the Electron in the release runs on.

```bash
git diff vPREV origin/main -- package.json | grep '"electron"'    # no output: Electron is unchanged, nothing to do
just _electron-binary
plutil -extract LSMinimumSystemVersion raw node_modules/electron/dist/Electron.app/Contents/Info.plist
```

macOS 13 is Darwin 22, 14 is 23, 15 is 24, 26 is 25. If the floor is above `MINIMUM_DARWIN_VERSION`, raise it, as a full `x.y.z` string such as `'23.0.0'`, in its own PR, merged before the uptick.

## 3. Start the build

On the maintainer's go:

```bash
gh workflow run release.yml -f version=vX.Y.Z -f commit=<sha>
gh run list --workflow release.yml --limit 1 --json databaseId,url,createdAt   # the run just started
```

The workflow file comes from `main`, the code it builds from `<sha>`. `validate` refuses a version that isn't the next patch, minor or major of the highest published release, a `<sha>` whose `package.json` doesn't hold `X.Y.Z`, that isn't on `main`, or whose CI didn't pass, and an app that keeps its data in another folder than `runbooks`, which earlier versions use (`APP_USER_DATA` in `packages/platform-node/src/mcp/contract.ts`). Then it makes the draft release `vX.Y.Z` pinned to `<sha>`. A rerun reuses the draft for the same version and commit.

## 4. Watch it and check the draft

```bash
gh run watch <run id> --exit-status      # in the background; exits 0 once every job passed
```

The last four releases' runs took 12 to 17 minutes: Validate under 15 s, Build Linux 1.5 to 2.5 min, Build Windows 3 to 4 min, Build macOS 10.5 to 14.5 min, Upload 1 to 2.5 min. Those runs built an app without the plugins or the compiled CLI. Build macOS, which packages both architectures one after the other, now fetches the plugins and compiles the CLI for each too, so expect it to run longer. Write the notes (step 5) meanwhile.

When it passes, check the draft:

```bash
gh release view vX.Y.Z --json isDraft,targetCommitish --jq '[.isDraft, .targetCommitish] | @tsv'   # true  <sha>
v=X.Y.Z
diff <(gh release view "v$v" --json assets --jq '.assets[].name' | sort) <(printf '%s\n' \
  "Runbooks-$v-mac-arm64.dmg" "Runbooks-$v-mac-arm64.zip" "Runbooks-$v-mac-x64.dmg" "Runbooks-$v-mac-x64.zip" \
  "Runbooks-$v-linux-x86_64.AppImage" "Runbooks-$v-linux-amd64.deb" "Runbooks-$v-win-x64.exe" \
  latest-mac.yml latest-linux.yml latest.yml SHA256SUMS | sort)                         # no output: the 11 assets, no more
gh release download "v$v" -p SHA256SUMS -O - | wc -l                                     # 7, one per installer
gh release download "v$v" -p latest-mac.yml -O - | grep -E 'url:|minimumSystemVersion' # both arches, and the floor
```

If a job fails, read `gh run view <run id> --log-failed` and report the failing step with its lines. Rerunning failed jobs is safe, since uploads overwrite: `gh run rerun <run id> --failed`, on the maintainer's go. A fix that needs a new commit changes `<sha>`: ask the maintainer how to proceed.

### Not proven before a release

CI packages only the Linux app, as a folder (`electron-builder --dir`), and tests that. Nothing before the release build makes or runs these, so a green build doesn't prove them:

- The signed and notarized macOS app.
- The Windows package. The release job builds it and runs `check-packaged-cli` on its CLI, but nobody has run the app on Windows hardware.
- The installers: `--dir` writes no dmg, zip, AppImage, deb or nsis.
- The Intel Mac's CLI, which the release never runs either (`check-packaged-cli` runs on the arm64 pass only), and whose cross-compiled signature is valid only once electron-builder signs it.

Tell the maintainer these are unproven, so they can install from the draft's assets and try them before publishing.

## 5. Write the release notes

### Gather the changes

```bash
git log --oneline vPREV..<sha>
gh api repos/gruntwork-io/runbooks/releases/generate-notes \
  -f tag_name=vX.Y.Z -f target_commitish=<sha> -f previous_tag_name=vPREV --jq .body
git show <sha>:.github/release-notes/unreleased.md
```

- `unreleased.md` holds entries written ahead, with the changes that make them: start from them. The first PR after the release empties it, down to its comment.
- The second command gives GitHub's PR list, which goes at the bottom. Read each user-facing PR's description and diff, not only its title. A commit pushed straight to `main` has no PR: add it by hand.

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

Read [media.md](media.md) before taking any: it builds the release commit and runs `capture.ts`, which launches the app with its window never shown, a mock keychain and a user data folder of its own, signs auth blocks in against the fakes, and refuses a picture that shows the machine's home folder, user name or host name. Then look at every picture yourself for anything else private. Keep the files in the scratch folder: never commit them or attach them to the release.

## 7. Hand over

1. Write the notes to a file in the scratch folder, with a `📎 <file name>` line where each picture goes.
2. Show the maintainer the notes, and each picture's full path and size.
3. On their go, put the notes on the draft and check it is still the same draft:

   ```bash
   gh release edit vX.Y.Z --notes-file <file>
   gh release view vX.Y.Z --json isDraft,targetCommitish --jq '[.isDraft, .targetCommitish] | @tsv'   # true  <sha>
   ```

4. Report to the maintainer:
   - the draft's URL (`gh release view vX.Y.Z --json url --jq .url`), its commit, and the workflow run's URL and result;
   - the asset check's output from step 4;
   - the unproven list above;
   - what is left for them: drag each picture onto its 📎 line in the draft's editor and delete the line, install from the draft's assets and try what is unproven, and publish.

## After publishing

Installed apps pick the release up through `latest*.yml`. The first PR after it empties `.github/release-notes/unreleased.md`. A fix after the tag ships as a patch release: start again at step 1.
