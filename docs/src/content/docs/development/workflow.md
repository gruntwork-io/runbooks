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

`just dev-runbook <path>` does the same and opens the runbook at that path. Without a path it opens `testdata/sample-runbooks/my-first-runbook`.

This runs `electron-vite` in dev mode with hot module replacement (HMR) for the renderer process.

It first runs `just fetch-boilerplate`, which downloads the pinned [Boilerplate](https://github.com/gruntwork-io/boilerplate) release (CLI + WASM build) into `resources/`. The app renders templates with this vendored copy and ignores any `boilerplate` on your `PATH`, so you develop against the version that ships in the packaged app. [Boilerplate's pins](#boilerplate-pins) say how it is checked and bumped.

It also checks that the Electron binary for your platform is in `node_modules/electron/dist`, and downloads it if not. `bun install` doesn't download it (Electron stopped doing that in version 42), so the first `just dev` after an install or an Electron upgrade needs network access. `bun run dev` and `bun run preview` run the same check.

To test a custom Boilerplate build, set `RUNBOOKS_BOILERPLATE_BIN` (path to the CLI) and/or `RUNBOOKS_BOILERPLATE_WASM_DIR` (directory containing `boilerplate-full.wasm.br` and `wasm_exec.js`) before launching. The main process logs a warning at startup whenever an override is active. The CLI and WASM build must come from the same Boilerplate source, or renders will differ between the warm (WASM) and cold (CLI) paths.

## Making changes

| You edit | What happens |
|----------|--------------|
| `web/src/` | The renderer picks up the change through HMR. No restart. |
| `src/` or `electron/` | The main process rebuilds and restarts. |
| The runbook you're testing with | Nothing, until you reload the window with **View > Reload**. |

## Testing

```bash
# Everything below, in this order
just test

# Unit tests (Bun test runner for src/, Vitest for web/ and test/integration/)
just test-unit

# End-to-end tests (Playwright). Builds the app first.
just test-e2e

# Runbook tests: runs the compiled test CLI on every runbook under testdata/
just test-runbooks

# Docs: spellcheck, build, and link check
just test-docs
```

## Building

```bash
# Build the app (electron-vite build)
just build

# Package distributable (electron-builder). Fetches the plugin binaries first.
just package
```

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

Boilerplate's releases publish no checksums file, so `bump-boilerplate` takes each hash from the digest GitHub's API gives for that file, which GitHub computes as the file is uploaded. It prints every pin it changes, the old hash and the new, says when the release is older than the lock's, and refuses to change a pin of the release the lock already names. CI runs `check-boilerplate-pins`, so a lock edited by hand fails it.

A bump is trust on first use: GitHub set each digest when the file was uploaded, and nothing else vouches for it unless the release is immutable or attested, so read the release, whether it is either, and the bump's diff before you commit it. A pin protects against a download that was tampered with or corrupted, and against a file swapped in the release after the pin. It doesn't protect against a release that was malicious before the pin: one published by anyone who can publish gruntwork-io/boilerplate's releases, or from an account of theirs someone else took over.

### Plugin binaries

`resources/plugins.lock` pins the [runbooks-plugins](https://github.com/gruntwork-io/runbooks-plugins) release the app bundles, with one SHA-256 per binary, OS and architecture. Four recipes work from it:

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
```

`fetch-plugins` downloads into a temporary folder and moves the binaries into `resources/bin` only when every hash matches the lock. On a mismatch it prints the asset, the expected hash and the actual one, and exits non-zero. A download that fails, or that the release answers with an error status (GitHub answers 618 at times), is asked again up to three more times, 1, 2 then 4 seconds apart, unless part of the file has arrived; the error then says how many times it asked. `bump-plugins` reads the release's `SHA256SUMS` file and writes nothing if any hash in it differs from the digest GitHub's API gives for that asset.

The protocol schemas in `plugin/` are the ones the pinned release lists in its `SHA256SUMS`, byte for byte. CI runs `check-plugin-schemas`, so a bump to a release whose schemas changed fails until `plugin/` holds that release's copies, which go in the same diff.

CI also runs `check-plugin-pins`: every hash in the lock is the one the release's `SHA256SUMS` lists for that binary, on every platform, and the lock pins every binary the release lists for a platform the app knows. A lock edited by hand, rather than by `bump-plugins`, fails it, though CI fetches only the Linux binaries.

CI fetches the Linux binaries and checks them on every pull request. The release workflow fetches and checks each platform's binaries before it packages that platform, then checks the `bin` folder of the app it built. On macOS, `mac.signIgnore` in `package.json` keeps electron-builder from signing the plugin binaries again: they are signed and notarized by their own release, and a new signature would change their hash.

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

The app has one `package.json` and one `bun.lock`, both at the repo root. They cover the Electron main process, the preload script, the test CLI in `cli/` and the React renderer in `web/`. Neither `cli/` nor `web/` has a `package.json` of its own, so run `bun add` from the repo root. The docs site in `docs/` is the one exception: it is a separate project with its own `package.json` and `bun.lock`.

If your checkout has a `web/node_modules` or `cli/node_modules` with packages in it, delete it. It shadows the root packages for imports from that directory. These commands stop with an error until it is gone:

- `just dev`, `just dev-runbook`, `just build`, `just typecheck`, `just compile-test-cli`, `just test-backend`, `just test-web`, `just test-integration` and `just test-e2e-run`, and every recipe that depends on one of them, such as `just package` and `just test`.
- `bun run dev`, `bun run build`, `bun run preview`, `bun run typecheck`, `bun run test`, `bun run test:backend`, `bun run test:web`, `bun run test:watch`, `bun run test:coverage`, `bun run test:integration`, `bun run test:e2e` and `bun run test:electron-e2e`. Running `electron-vite` directly, or `vitest` or Playwright on the tests in `web/`, is covered too, because their config files (`electron.vite.config.ts`, `web/vitest.config.ts` and `web/playwright.config.ts`) run the check.

Running `bun check`, `bun test` or `bun cli/index.ts` directly skips the check. `bun scripts/no-nested-node-modules.ts` runs it on its own.

The section a package goes in decides whether it ships inside the packaged app:

- `dependencies` is for packages that `electron/`, `src/` or `cli/` import at runtime. electron-builder copies these into the app's `node_modules`. Add them with `bun add <package>`.
- `devDependencies` is for packages that only `web/` imports, plus build and test tools. Vite bundles the renderer's packages into `dist/renderer`, so the app doesn't need its own copy of them. Add them with `bun add -d <package>`.

## Adding shadcn/ui components

The renderer's UI components come from [shadcn/ui](https://ui.shadcn.com/). To add one, run the shadcn CLI from the repo root, where `components.json` lives:

```bash
bunx shadcn@latest add <component-name>
```

The CLI writes the component to `web/src/components/ui/`. It installs any packages a component needs with `bun add`, which puts them under `dependencies`. Move them to `devDependencies`, because only the renderer uses them.
