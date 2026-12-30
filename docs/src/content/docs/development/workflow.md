---
title: Development workflow
---

This page is for people working on the Runbooks app itself.

## Prerequisites

[mise](https://mise.jdx.dev/) manages the tool versions. Install mise, then run:

```bash
mise install
```

This installs Node.js, bun, and the [just](https://github.com/casey/just) command runner.

## Running the app in dev mode

```bash
just dev
```

`just dev <path>` does the same and opens the runbook at that path, relative to the repo root, or at a URL. Without one it resumes the session last launched from the repo root, or shows the welcome screen.

`just dev --watch <path>` opens it in [watch mode](/commands/watch/), which reloads it each time you save `runbook.mdx`. The recipe passes each of its arguments to the app unchanged, so `--disable-live-file-reload` works too.

`just dev-runbook <path>` runs `just dev <path>`. With no path it opens `testdata/sample-runbooks/my-first-runbook`.

It keeps its settings and sessions in `runbooks-app-dev` in the temp folder (`$TMPDIR`, else `/tmp`), not in the installed app's [user data folder](/commands/mcp/), `runbooks`. There it would write into the installed app's data, and while the installed app runs, it would hand that app its arguments and quit. To use another folder, pass `--user-data-dir=<folder>`, with the `=`.

Before it starts the app, it installs the dependencies `bun.lock` pins, and fetches what a release ships beside it into `resources/`: the boilerplate CLI and its WASM build, which Template and TemplateInline render with, and the credential plugins `resources/plugins.lock` pins, which AwsAuth, GoogleAuth and AzureAuth sign in through. Each file is checked against its pinned SHA-256, and one already there with that hash isn't downloaded again, so only the first start needs the network.

This runs `electron-vite` in dev mode with hot module replacement (HMR) for the renderer process.

It first runs `just fetch-boilerplate`, which downloads the pinned [Boilerplate](https://github.com/gruntwork-io/boilerplate) release (CLI + WASM build) into `resources/`. The app renders templates with this vendored copy and ignores any `boilerplate` on your `PATH`, so you develop against the version that ships in the packaged app. [Boilerplate's pins](#boilerplate-pins) say how it is checked and bumped.

It also checks that the Electron binary for your platform is in `node_modules/electron/dist`, and downloads it if not. `bun install` doesn't download it (Electron stopped doing that in version 42), so the first `just dev` after an install or an Electron upgrade needs network access.

## Making changes

| You edit | What happens |
|----------|--------------|
| Code the renderer runs: `packages/app-renderer/`, `packages/ui/` or a block's `View.tsx` | The renderer picks up the change through HMR. No restart. |
| Code the main process runs: `packages/app-main/`, `packages/platform-node/`, `packages/core/` or a block's `block.ts` or `shape.ts` | The main process keeps the code it started with. `just dev` builds main and the preload scripts once, so stop it and run it again. |
| The runbook you're testing with | The window says **Runbook changed**, and the session keeps the text it opened until you choose **Reload**, in that notice or the **Menu**, which reads the runbook from disk again and asks you to trust it again if it changed. Start the app with `just dev --watch <path>` and each save reloads the runbook, or open it again with **Open Runbook…**. |

## Testing

Test a claim at the lowest level where it can fail: an end-to-end spec is for what only the real window or Electron shows. A rule that holds for any input, such as that a round trip gives the text back, is a property made with `holds` (`packages/core/src/test-utils/holds.ts`), as in `packages/core/src/domain/files/lineDiff.test.ts`, while inputs whose answers come from outside, such as what a tool prints, stay a table, and a bug that was found gets one example. An end-to-end test of what a person sees over several steps goes into a walk in `e2e/map/`: a step in an existing walk before a new one. See a new test fail, before the fix or with the code broken by hand, and don't commit the break.

```bash
# Everything below, in this order
just test

# Unit tests (Bun test runner): every test file but docs/'s and the Playwright specs.
# Fetches the boilerplate CLI first, which the template tests run.
# Runs four files at a time. Arguments go to `bun test`: CI runs the files in parts, such as `just test-unit --shard=1/4 --timings=scripts/unit-times.json`.
just test-unit

# End-to-end tests (Playwright, e2e/). Builds the app first.
just test-e2e

# The same specs against the build already in app-out/, without building first.
# Arguments go to `playwright test`: CI runs the specs in parts, such as `just test-e2e-run --shard=1/4`.
# On Linux with no display, each worker starts an X server of its own, which needs Xvfb, and openbox for `e2e/window-state.spec.ts`.
just test-e2e-run

# Print the walks: the steps of the specs in e2e/map/, as tables
just walks

# Docs: spellcheck, build, and link check
just test-docs

# Runbook tests: runs the baseline's runbooks under testdata/ through `runbooks test`, last in `just test`.
# Fetches the boilerplate CLI and the plugin binaries first. `just gate-fixtures <folder>` runs only that one.
# CI runs it. Elsewhere `just test` skips it, and `just test-runbooks` stops before it fetches the boilerplate CLI or the plugin binaries, or runs a runbook.
# `RUNBOOKS_REAL_CREDENTIALS=1 just test-runbooks` runs it anyway.
just test-runbooks
```

CI runs the unit tests in four parts. bun cuts them by the milliseconds `scripts/unit-times.json` gives each test file, so `just test-unit --shard=2/4 --timings=scripts/unit-times.json` runs CI's part 2 on your machine when you are on the commit CI ran, which for a pull request is its merge with `main`; without `--timings` it runs other files. A test file the times don't name still runs, in one part, and is taken to last as long as the middle one. An entry for a file that is gone does no harm, so leave the times alone when you add, rename or delete a test. When the parts have grown uneven, `just unit-times <run id>` renews the times from the reports of a CI run that passed, which CI keeps for 30 days. With several ids it takes the mean, which evens out slow and fast runners. It needs `gh`, signed in. CI Summary (`scripts/unit-parts.ts`) fails for each test file that ran in no part or in two, or that git doesn't list. A test file with no test in it counts as one that ran in no part.

CI runs the specs in four parts. `e2e/partReporter.ts` deals the tests out to them in turn, in list order, there and back (1 2 3 4 4 3 2 1 and again), so `just test-e2e-run --shard=2/4` runs CI's part 2 on your machine. To add a reporter, use `--add-reporter`: `--reporter` takes `partReporter.ts` away, and Playwright then cuts the parts its own way. CI Summary compares what the parts ran with a list of all the tests. `Ran in no part` there means that no part's report has a result for a listed test: it never ran, or its part's report is missing.

The runbook tests sign in with the real logins: the sign-in plugins run without the fakes, with your HOME, so they read your own AWS, gh and glab logins. Outside CI (`GITHUB_ACTIONS` isn't `true`; `CI=1` doesn't count), `just test` skips them and prints one line, and `just test-runbooks` stops before it fetches the boilerplate CLI or the plugin binaries, or runs a runbook. `bun test baseline/step3Fixtures.test.ts` runs each block's fixtures with fake sign-ins.

To test one runbook, run `runbooks test` from source: `bun packages/cli/src/main.ts test <path>`. `<path>/...` tests every runbook under a folder.

## Building

```bash
# Build the app (electron-vite build) into app-out/
just build

# Compile the runbooks CLI into resources/bin/runbooks-test, for this machine or another platform
just compile-test-cli
just compile-test-cli darwin amd64

# Package the app for this machine into out/ as a folder (electron-builder --dir); on macOS, signed ad hoc, with a dmg.
# Builds the app, fetches the boilerplate CLI and the plugin binaries, and compiles the CLI first.
just package-local

# Build this machine's installers into out/, as the release workflow builds its platform's:
# a dmg and a zip on macOS, an AppImage and a deb on Linux, an nsis installer on Windows.
just package

# Run the Playwright specs tagged @packaged against the package-local package
just test-e2e-packaged

# Run the package's runbooks-test on fixtures that run scripts and use the bin and wasm folders beside it
just check-packaged-cli out/mac-arm64/Runbooks.app/Contents/Resources/bin

# Check the installed `runbooks` command on a packaged app's executable, an AppImage or an installed launcher
just check-installed-command out/mac-arm64/Runbooks.app/Contents/MacOS/Runbooks

# Start the packaged app and check that it trusts a runbook, renders a file and writes one, and on Windows runs a script under the bash on PATH
just check-packaged-app
```

`just package-local` notarizes nothing and makes no installer, except that on macOS it signs the app ad hoc and builds a dmg from it, `out/Runbooks-0.1.0-local-<arch>.dmg`. electron-builder with no Developer ID certificate skips signing, which leaves Electron's own signature on the app, and macOS 14 and later crash such an app at launch. The plugin binaries keep the signature their release gave them (`mac.signIgnore` in `package.json`), and the recipe checks them against `resources/plugins.lock` after it signs. `just package` signs the macOS app only with an identity electron-builder finds itself, one in your keychain or `CSC_LINK`, notarizes nothing, and on Linux or Windows builds only for x64, as the release does. The package's `bin/runbooks-test` is the `runbooks` CLI, compiled with `bun build --compile`: it runs without Bun, and finds the boilerplate CLI, the WASM and the plugins in the package beside it. It reads no `bunfig.toml` or `.env` from the folder it runs in. On x64, on macOS, Linux and Windows alike, it needs a CPU with SSE4.2 (Intel Nehalem or AMD Bulldozer, or newer), as Bun's documentation says of its x64 runtime. On Linux, Chromium's sandbox needs the package's `chrome-sandbox` owned by root with mode 4755 before `just test-e2e-packaged` launches the app, as CI sets it.

The release workflow (`.github/workflows/release.yml`) makes the installers. For each platform it builds the app, fetches and checks the boilerplate CLI and the plugin binaries, compiles the CLI, and packages them with electron-builder. electron-builder signs and notarizes the macOS app when the workflow's `MACOS_CERTIFICATE` secret is set, and builds it unsigned when it isn't; the Linux and Windows packages are never signed. The workflow then checks the packaged plugins and runs `check-packaged-cli` on each package but the Intel Mac's, whose CLI the Apple silicon runner can't run. On macOS and Windows it then runs `just check-packaged-app`, which starts the packaged app (on macOS, the Apple silicon one), trusts a runbook in it, renders a file and writes one. On Windows it also checks that a script runs under the `bash` on PATH, not a `bash.exe` in the folder it runs in. A package that fails either check never reaches the draft release. It also runs `just check-installed-command` on the Apple silicon app, which starts the `runbooks` command and runs its `mcp` and `test`. The workflow starts no Linux app: CI does. Each job holds only the token permissions it uses: Validate Release creates the draft release and Upload Release Assets attaches to it, so both can write to the release; Validate Release can also read the repository's Actions runs, to check CI; and the build jobs can only read the repository.

CI's Packaged E2E Tests job packages the app on Linux and runs the specs tagged `@packaged` and `check-packaged-cli` against it in every CI run that tests: a push to `main`, and a pull request at the tip of its stack. A pull request below the tip passes on the tip's run, whose tree holds it (the Stack tip job, `scripts/stack-tip.ts`). The job also makes a `.deb` and an AppImage and runs `just check-installed-command` on each. CI starts no macOS app: only the release workflow does.

CI's Windows CLI Tests job compiles the CLI on a Windows runner, as the release does, and runs `check-packaged-cli` and the fixtures' line-ending test (`scripts/source/fixture-line-endings.test.ts`) against it, in the same runs. It then builds the app, packages it as a folder (`electron-builder --dir`) and runs `just check-packaged-app` and `just check-installed-command` on it. It also runs the test of the `PATH` edit (`packages/app-main/src/system/windowsPath.test.ts`) against that runner's registry, and the test that the compiled CLI runs a script under the `bash` on PATH (`packages/cli/src/windowsPrograms.test.ts`). `.gitattributes` keeps `testdata/` and each block's `testdata/` LF in a Windows checkout, where git would write them with CRLF.

### Releasing

The release workflow takes two inputs: `version`, as `vX.Y.Z` or, for a beta, `vX.Y.Z-beta.N`, and `commit`, the full 40-character SHA of the commit to release, usually the merge commit of the pull request that sets `package.json`'s version:

```bash
gh workflow run release.yml -f version=vX.Y.Z -f commit="$(git rev-parse origin/main)"
```

Its Validate Release job refuses anything but a proper release before it creates anything. Each refusal is an error annotation on the run that names the input, its value and what was expected:

- `version` is `vX.Y.Z` or `vX.Y.Z-beta.N`, with N from 1 and no leading zero. No other pre-release label and no build suffix is accepted.
- `commit` is the full SHA of a commit in the repository, and `main` holds it.
- `package.json`'s version at the commit is `version` without its `v`, a beta's suffix included: `0.36.0-beta.1` for `v0.36.0-beta.1`.
- `version` is the next patch, minor or major of the highest published release: the highest `vX.Y.Z` tag by semver, not a draft, not a prerelease and not a beta. After `v0.35.0`, that is `v0.35.1`, `v0.36.0` or `v1.0.0`. No release is published, and no tag exists, for `version`.
- A beta's `X.Y.Z` is one of those three, and `vX.Y.Z` has no published release and no tag. Its N is 1 when no `vX.Y.Z-beta.*` release is published, and otherwise one more than the highest published N, counted as a number, so `beta.10` follows `beta.9`. After `v0.35.0`, with `v0.36.0-beta.1` published, the next beta is `v0.36.0-beta.2`, and `v0.36.0` is still allowed.
- CI concluded success on a push to `main` at the commit.
- The app at the commit keeps its data in `runbooks`, the released app's folder, which the app imports each user's settings from.

It then creates the draft release of `version`, targeting the commit, with GitHub's generated notes, for the release notes to replace. GitHub refuses a release body of more than 125,000 characters. The workflow counts the generated notes in bytes, which are never fewer than characters, and when they are over 125,000 bytes the draft gets a short note instead, which gives their size and links the changes since the starting tag, and the run prints a warning. The draft is made either way. For a release, the generated notes start from the highest published release, so they cover everything since the last release, whatever betas came between. For a beta, they start from the highest published release by semver with betas counted, so the notes of `v0.36.0-beta.2` start from `v0.36.0-beta.1`. A beta's draft is created as a pre-release, so publishing it doesn't make it the latest release. Running the workflow again with the same version and commit reuses that draft, so a failed build can run again. With another commit it is refused, naming both: delete the draft first to release another commit. One run of a version runs at a time. Upload Release Assets deletes any assets an earlier run left on the draft, then attaches the installers and `SHA256SUMS`. A maintainer publishes the draft, which creates the tag. A beta stays a pre-release when published.

A beta is a build to try before the release it leads to. The label is `beta` and not `rc`: electron-updater moves an installed pre-release on to a later pre-release and to the final release only for `alpha` and `beta`, so an app on an `rc` would never be offered the final release. An installed app that is not a beta asks GitHub for its latest release, which is never a pre-release, so it is never offered a beta. An installed beta is offered later betas and the final release through the same `latest*.yml` files a release has: electron-builder's GitHub channel is `latest` whatever the version. An installed beta asks for that release's `beta*.yml` first; none is published, so each check gets a 404 there and then reads the same release's `latest*.yml`, as electron-updater does after any error on that first request.

Each job has a time limit of about three times its longest run in the last four releases, so a job that hangs fails rather than holding its runner. Notarization on Apple's side has no known upper bound, so on a slow day Build macOS can pass its 43 minutes and fail. Run the workflow again with the same version and commit: it reuses the draft.

### Boilerplate pins

`resources/boilerplate.lock` pins the Boilerplate release the app bundles, with one SHA-256 per file the app runs: the CLI for each OS and architecture, the WASM build and its `wasm_exec.js`. Three recipes work from it:

```bash
# Download the pinned CLI for this machine's platform, or another one, and the WASM build
just fetch-boilerplate
just fetch-boilerplate darwin amd64

# Move to another release. This rewrites the lock, so the version and every hash change in one diff.
just bump-boilerplate 0.18.0

# Check that every pin in the lock is the digest GitHub gives for that file of the release
just check-boilerplate-pins
```

`fetch-boilerplate` downloads into a temporary folder and starts moving the files into `resources/bin` and `resources/wasm` only when every hash matches the lock. On a mismatch it prints the file, the expected hash and the actual one, moves nothing, and exits non-zero. A file already there with its pinned hash isn't downloaded again. It asks again after a failed download as `fetch-plugins` does.

Boilerplate's releases publish no checksums file, so `bump-boilerplate` takes each hash from the digest GitHub's API gives for that file, which GitHub computes as the file is uploaded. It prints every pin it changes, the old hash and the new, says when the release is older than the lock's, and refuses to change a pin of the release the lock already names. CI runs `check-boilerplate-pins`, so a lock edited by hand fails it. It also fetches the CLI of every platform the lock pins, in its Boilerplate Binaries job, so a pin that doesn't match its file fails the pull request that sets it, not the release run.

A bump is trust on first use: GitHub set each digest when the file was uploaded, and nothing else vouches for it unless the release is immutable or attested, so read the release, whether it is either, and the bump's diff before you commit it. A pin protects against a download that was tampered with or corrupted, and against a file swapped in the release after the pin. It doesn't protect against a release that was malicious before the pin: one published by anyone who can publish gruntwork-io/boilerplate's releases, or from an account of theirs someone else took over.

### Plugin binaries

`resources/plugins.lock` pins the [runbooks-plugins](https://github.com/gruntwork-io/runbooks-plugins) release the app bundles, with one SHA-256 per binary, OS and architecture. Six recipes work from it:

```bash
# Download the pinned binaries for this machine's platform, or another one, into resources/bin
just fetch-plugins
just fetch-plugins windows-amd64

# Check that a folder holds exactly the pinned binaries for a platform
just check-plugins
just check-plugins darwin-arm64 out/mac-arm64/Runbooks.app/Contents/Resources/bin

# Move to another release. This rewrites the lock, so the version and every hash change in one diff.
just bump-plugins 0.3.0

# Check that plugin/*.schema.json are the pinned release's schemas, byte for byte
just check-plugin-schemas

# Check that every pin in the lock is the hash the release lists, on every platform
just check-plugin-pins

# Run the pinned binaries, for real but offline, through the credential contract tests
just test-plugins
```

`fetch-plugins` downloads into a temporary folder and moves the binaries into `resources/bin` only when every hash matches the lock. On a mismatch it prints the asset, the expected hash and the actual one, and exits non-zero. A download that fails, or that the release answers with an error status (GitHub answers 618 at times), is asked again up to three more times, 1, 2 then 4 seconds apart, unless part of the file has arrived; the error then says how many times it asked. `bump-plugins` reads the release's `SHA256SUMS` file and writes nothing if any hash in it differs from the digest GitHub's API gives for that asset.

The protocol schemas in `plugin/` are the ones the pinned release lists in its `SHA256SUMS`, byte for byte. CI runs `check-plugin-schemas`, so a bump to a release whose schemas changed fails until `plugin/` holds that release's copies, which go in the same diff.

CI also runs `check-plugin-pins`: every hash in the lock is the one the release's `SHA256SUMS` lists for that binary, on every platform, and the lock pins every binary the release lists for a platform the app knows. A lock edited by hand, rather than by `bump-plugins`, fails it, though CI fetches only the Linux binaries.

CI fetches the Linux binaries and checks them in every run that tests, as above. It then runs them with `just test-plugins`, which puts each through the credential contract tests and checks the limits the app and the plugins share. It also sends each plugin and its fake in `blocks/fakes.ts` the same requests, and fails when they offer different sign-ins or refuse one in different words, bar the cases `scripts/plugins/fakes.test.ts` lists. Nothing signs in: each sign-in is refused, or waits on a proxy that never answers. The release workflow fetches and checks each platform's binaries before it packages that platform, then checks the `bin` folder of the app it built. On macOS, `mac.signIgnore` in `package.json` keeps electron-builder from signing the plugin binaries again: they are signed and notarized by their own release, and a new signature would change their hash.

## Code quality

```bash
# Lint (oxlint)
just lint

# Format (oxfmt). `just fmt-check` reports without writing.
just fmt

# Unused files, exports and dependencies (knip)
just knip

# Type checking (bun check)
just typecheck

# lint, fmt-check, knip and typecheck together
just check
```

## Adding dependencies

The app has one `package.json` and one `bun.lock`, both at the repo root. They cover every package under `packages/` and `blocks/`: the Electron main process, the preload scripts, the renderer, the `runbooks` CLI and the blocks. None of these has a `package.json` of its own, so run `bun add` from the repo root. The docs site in `docs/` is the one exception: it is a separate project with its own `package.json` and `bun.lock`.

Each `just` recipe that runs the repo's code or a tool in `node_modules` first installs the dependencies `bun.lock` pins, so after a pull that changes `package.json` the next recipe installs what it added, and a fresh clone needs only `mise install`. It runs `bun install --frozen-lockfile`, which never rewrites `bun.lock`: a `package.json` change that `bun.lock` doesn't record fails it, and running `bun install` yourself updates `bun.lock`. It installs only when `package.json` or `bun.lock` changed since its last install that succeeded, whose hash a stamp in `node_modules` holds, so an install that fails or is stopped runs again next time. It installs one at a time, holding `node_modules/.bun-install-lock`, so two recipes started at once in one checkout don't both install: the second waits, and says so. If no install runs and a recipe still waits, it gives up after 10 minutes and names that file to delete. A package deleted by hand from `node_modules` goes unnoticed until one of the two files changes: run `bun install`, or delete `node_modules`. Running `bun` directly, such as `bun test` or `bun packages/cli/src/main.ts`, installs nothing.

Delete any `node_modules` with packages in it from a folder at the repo root that has no `package.json`, such as a `web/node_modules` left from the tree of 0.35 and earlier. It shadows the root packages for imports from that folder. These commands stop with an error until it is gone:

- `just test-unit` and `just typecheck`, and the recipes that depend on them, `just test` and `just check`.
- `bun run test` and `bun run typecheck`.

Every other recipe skips the check, as does running `bun check`, `bun test` or `bun packages/cli/src/main.ts` directly. `bun scripts/no-nested-node-modules.ts` runs it on its own.

The section a package goes in decides whether it ships inside the packaged app:

- `dependencies` is for packages that the main process, the CLI, `packages/platform-node/`, `packages/core/` or the blocks import at runtime. electron-builder copies these into the app's `node_modules`. Add them with `bun add <package>`.
- `devDependencies` is for packages that only the renderer imports (`packages/app-renderer/`, `packages/ui/` and the blocks' views), plus build and test tools. Vite bundles the renderer's packages into `app-out/renderer`, so the app doesn't need its own copy of them. Add them with `bun add -d <package>`.

## Adding UI kit components

The renderer's UI kit, `packages/ui/`, takes its components from [shadcn/ui](https://ui.shadcn.com/). The repo has no shadcn config (`components.json`), so add a component by hand, as `packages/ui/src/dialog.tsx` was:

1. Write it at `packages/ui/src/<name>.tsx`: shadcn's source, with `cn` from `packages/ui/src/cn.ts`.
2. Add `@runbooks/ui/<name>` to the paths in `tsconfig.packages.json` and `packages/app-renderer/tsconfig.json`.
3. Add the file to the UI kit's entries in `knip.json`.

Add any package the component needs with `bun add -d`, because only the renderer uses them.
