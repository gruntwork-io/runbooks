# Default recipe: show available commands
default:
    @just --list

# --- Development ---

# Fail fast if a folder at the repo root with no package.json of its own holds
# packages from an old per-folder install. All dependencies come from the root
# node_modules, and a leftover <folder>/node_modules would shadow it for imports
# from that folder, silently giving stale versions or two copies of
# react/effect. Dot-directories (.vite, .tmp) are tool caches, not packages, and
# are allowed. The check lives in scripts/no-nested-node-modules.ts.
_no-nested-node-modules:
    @mise x bun -- bun scripts/no-nested-node-modules.ts

# Install the dependencies bun.lock pins into node_modules, so a checkout
# that was just cloned or pulled has every package that package.json now
# names. Each recipe that runs the repo's code or a tool from node_modules
# depends on it (scripts/justfile.test.ts). It runs `bun install
# --frozen-lockfile`, so it never rewrites bun.lock, and only when
# package.json or bun.lock changed since its last install, one install at a
# time, so two recipes started at once in one checkout don't both install
# (scripts/bun-install.ts).
#
# Install the dependencies bun.lock pins, frozen, when they changed
_bun-install:
    @mise x bun -- bun scripts/bun-install.ts

# Download the Electron binary into node_modules/electron/dist. Since Electron
# 42, `bun install` no longer does this (the package has no postinstall), and
# electron-vite dev/preview fail with "Electron uninstall" until it is there.
# Exits at once when the binary already matches the installed package.
# The installer asks GitHub's release CDN once, and the CDN answers with an
# error at times (618), so a failed run is run again up to 3 more times, 1, 2
# then 4 seconds apart, as fetch-boilerplate and fetch-plugins ask again.
_electron-binary: _bun-install
    #!/usr/bin/env bash
    set -euo pipefail
    for wait in 1 2 4; do
        mise x node -- node node_modules/electron/install.js && exit 0
        echo "[_electron-binary] the Electron download failed; trying again in ${wait}s" >&2
        sleep "$wait"
    done
    mise x node -- node node_modules/electron/install.js

# --- Build ---

# Fetch the boilerplate CLI and WASM build resources/boilerplate.lock pins,
# from the gruntwork-io/boilerplate release it names, into resources/bin and
# resources/wasm, so electron-builder.extraResources picks them up, and the
# app and the CLI run the vendored copies
# (packages/app-main/src/vendoredBoilerplate.ts,
# packages/cli/src/vendoredBoilerplate.ts). This is the only boilerplate the
# app ever runs: it is not installed via mise and a copy on PATH is never used.
#
# Defaults to the host os/arch (dev / local-packaging case). CI cross-packages
# by passing explicit target os+arch, e.g. on an arm64 macOS runner building
# the x64 .app, `just fetch-boilerplate darwin amd64`. Valid os values:
# darwin, linux, windows. Valid arch values: arm64, amd64. The WASM build and
# wasm_exec.js are architecture-independent. Each file is downloaded to a
# temporary folder and checked against its SHA-256; only when every one
# matches are they moved in. On a mismatch it prints the file, the expected
# hash and the actual one, and exits 1. A file already there with its pinned
# hash is not downloaded again.
#
# Fetch the boilerplate CLI and WASM resources/boilerplate.lock pins, verified
fetch-boilerplate $target_os="" $target_arch="": _bun-install
    mise x bun -- bun scripts/boilerplate/lock.ts fetch ${target_os:+--os "$target_os"} ${target_arch:+--arch "$target_arch"}

# Check that every hash resources/boilerplate.lock pins is the digest GitHub's
# API gives for that file of the release (the release publishes no checksums
# file). Exits 1, naming each file and both hashes, when it is not. CI runs it.
#
# Check resources/boilerplate.lock's pins against the release's digests
check-boilerplate-pins: _bun-install
    mise x bun -- bun scripts/boilerplate/lock.ts pins

# Pin another release of gruntwork-io/boilerplate, e.g.
# `just bump-boilerplate 0.18.0`: rewrites resources/boilerplate.lock with
# the digests GitHub's API gives for its files, and prints each pin it
# changes. If the API gives none for one, or a digest of the release the lock
# already names has changed, the lock is left as it was.
#
# Rewrite resources/boilerplate.lock for another boilerplate release
bump-boilerplate $version: _bun-install
    mise x bun -- bun scripts/boilerplate/lock.ts bump "$version"

# Fetch the plugin binaries resources/plugins.lock pins, at the version it
# pins, into resources/bin for one platform: the host's by default, or one
# the lock names, e.g. `just fetch-plugins darwin-amd64`. Each binary is
# downloaded to a temporary folder and checked against its SHA-256; only
# when every one matches are they moved in, mode 755. On a mismatch it
# prints the asset, the expected hash and the actual one, and exits 1.
# Plugin binaries the lock does not pin for the platform are removed, so
# resources/bin holds one platform's at a time, as with boilerplate.
#
# Fetch the plugin binaries resources/plugins.lock pins, verified, into resources/bin
fetch-plugins $platform="": _bun-install
    mise x bun -- bun scripts/plugins/lock.ts fetch ${platform:+--platform "$platform"}

# Check that a bin folder holds exactly the plugin binaries the lock pins
# for a platform, each with its pinned hash and executable: resources/bin by
# default, or another folder relative to the repo root, such as a packaged
# app's. Exits 1, naming each file, when it does not.
#
# Check a bin folder against the plugin binaries resources/plugins.lock pins
check-plugins $platform="" $bin_dir="": _bun-install
    mise x bun -- bun scripts/plugins/lock.ts check ${platform:+--platform "$platform"} ${bin_dir:+--bin-dir "$bin_dir"}

# Pin another release of gruntwork-io/runbooks-plugins, e.g.
# `just bump-plugins 0.3.0`: rewrites resources/plugins.lock with every
# binary in the release's SHA256SUMS, each checked against the digest
# GitHub's API gives for it. On any disagreement the lock is left as it was.
#
# Rewrite resources/plugins.lock for another plugins release
bump-plugins $version: _bun-install
    mise x bun -- bun scripts/plugins/lock.ts bump "$version"

# Check that plugin/*.schema.json are byte for byte the schemas the release
# resources/plugins.lock pins lists in its SHA256SUMS, and that plugin/ holds
# no other, so the app's protocol types are the plugins'. Exits 1, naming
# each file and both hashes, when they are not. CI runs it.
#
# Check plugin/*.schema.json against the pinned plugins release's schemas
check-plugin-schemas: _bun-install
    mise x bun -- bun scripts/plugins/lock.ts schemas

# Check that every hash resources/plugins.lock pins is the one its release
# lists in SHA256SUMS, for every platform, and that it pins every binary the
# release lists for a platform the app knows, as bump-plugins writes it.
# Exits 1, naming each binary and both hashes, when it does not. CI runs it.
#
# Check resources/plugins.lock's pins against the release's SHA256SUMS
check-plugin-pins: _bun-install
    mise x bun -- bun scripts/plugins/lock.ts pins

# Remove build artifacts
# Retries because macOS Finder can recreate .DS_Store between readdir and rmdir,
# causing "Directory not empty" on the first pass.
clean:
    #!/usr/bin/env bash
    set -u
    for i in 1 2 3; do
        rm -rf dist out app-out resources/bin/runbooks-test resources/bin/runbooks-test.exe resources/bin/boilerplate resources/bin/boilerplate.exe resources/bin/runbooks-credential-* resources/bin/runbooks-driver-* resources/.plugins-download-* resources/wasm resources/.boilerplate-version resources/.boilerplate-download-* && exit 0
        sleep 0.3
    done
    exit 1

# --- Test ---

# Run all tests
test: test-unit test-e2e test-runbooks test-docs

# Run the unit tests: every bun test file in the repository but docs/'s
# (`just test-docs` runs those) and an e2e folder's *.spec.ts, which are
# Playwright's (its *.test.ts are unit tests). A new folder's tests run
# with no change here. It fetches the vendored boilerplate first: the
# cold-render and template tests run it, and fail without it. A fetch that
# finds every file at its pinned hash downloads nothing. Each test file runs
# in a global of its own (--isolate), so none depends on what ran before it.
[doc("Run the unit tests: every bun test file but docs/'s and Playwright's specs")]
test-unit: _no-nested-node-modules _bun-install fetch-boilerplate
    mise x bun -- bun test --isolate --path-ignore-patterns='docs/**' --path-ignore-patterns='node_modules/**' --path-ignore-patterns='**/e2e/**/*.spec.ts'

# Map each e2e spec of 0.35 and earlier that the baseline names to the specs in
# e2e/ that cover it (baseline/gate/e2eSpecs.ts). Exits 1, naming each, while
# one has no counterpart or anything it tested is left uncovered.
gate-e2e-specs: _bun-install
    mise x bun -- bun baseline/gate/e2eSpecs.ts

# Run every runbook's tests under testdata/ through `runbooks test`, as
# `just gate-fixtures` runs them, with no folder: CI's Runbook Tests runs
# the same. Each block's own runbooks, blocks/<name>/testdata/, run in the
# unit and e2e tests.
[doc("Run the runbook tests under testdata/ through `runbooks test`, as gate-fixtures runs them")]
test-runbooks: gate-fixtures

# Run the baseline's fixtures through `runbooks test`, with the
# behaviour-change patches applied to a copy (baseline/gate/fixtures.ts).
# Its credential blocks sign in through the plugins `just fetch-plugins`
# fetches, never the fakes: it takes RUNBOOKS_FAKE_CREDENTIALS out of the
# run's environment. Exits 1, naming each fixture and test case, when one
# does not pass, when a test with no steps skipped a block no step says to
# skip, or when it can't read a fixture's test file to tell. With fixture
# folders, it runs only those.
gate-fixtures *folders: _bun-install fetch-boilerplate fetch-plugins
    mise x bun -- bun baseline/gate/fixtures.ts {{folders}}

# Print the block coverage matrix as markdown: each block in the registry by
# the interactions an author relies on, each cell with the fixture or test
# that covers it (baseline/gate/coverage.ts). Exits 1 while a fixture can't
# be read, the ledger names a test that doesn't run and assert or isn't its
# block's, a block covers no interaction but a client running it, or a cell
# nothing covers.
gate-coverage: _bun-install
    mise x bun -- bun baseline/gate/coverage.ts

# Count the lines each of the baseline gate's toy blocks adds outside its
# folder (baseline/gate/toyBlock.ts). Exits 1 if one's are more than two:
# its line in blocks/index.ts, and one in blocks/views.ts or
# blocks/inProcess.ts.
gate-toy-block-count: _bun-install
    mise x bun -- bun baseline/gate/toyBlock.ts count

# Add the baseline gate's toy blocks to the tree, check they run in the
# typecheck, lint, `runbooks test`, `runbooks mcp` and the window, then take
# them out again (baseline/gate/toyBlock.ts). It launches the app: run it
# under xvfb, or with --no-window where e2e would take the screen.
gate-toy-block *flags: _bun-install fetch-boilerplate
    mise x bun -- bun baseline/gate/toyBlock.ts run {{flags}}

# Put one of the baseline gate's toy blocks, blocks/<name>/, in the tree from
# its patch, to change it (baseline/gate/toyBlock.ts).
gate-toy-block-put name: _bun-install
    mise x bun -- bun baseline/gate/toyBlock.ts put {{name}}

# Write a toy block's patch, baseline/gate/toys/<name>.patch, from its folder
# and its lines in the registry's files as the tree has them, then take it
# out (baseline/gate/toyBlock.ts). Only a change to the toy needs it: the
# patch holds nothing of the registry's files but those lines. One toy at a
# time: it refuses a registry line that is not the toy's.
gate-toy-block-patch name: _bun-install
    mise x bun -- bun baseline/gate/toyBlock.ts patch {{name}}

# Check that each entry that runs blocks picks the real credential providers
# and loads the fake ones only behind a guard, and that the app's main
# process passes `app.isPackaged` to its test-only switches (the session key,
# the agent port, the trash folder), so a packaged app ignores them
# (baseline/gate/fakes.ts). Exits 1, naming each entry and the imports to the
# file, or the switch, while one does not.
gate-fakes: _bun-install
    mise x bun -- bun baseline/gate/fakes.ts

# Run docs tests (spellcheck + link check). --frozen-lockfile, like every other
# CI install: a docs/package.json change that docs/bun.lock doesn't record (a
# Dependabot bump edits only package.json) fails here instead of CI silently
# building with versions the lockfile doesn't pin.
test-docs:
    cd docs && mise x bun -- bun install --frozen-lockfile && mise x bun -- bun run spellcheck && mise x bun -- bun run build && mise x bun -- bun run linkcheck

# Write each block's props table into its docs page, blocks/<folder>/docs.mdx,
# between the page's table markers: one row for each prop the parser takes on
# the block's tag, with its type, whether it is required, its default and its
# description, all from the block's schema. Run it after changing a block's
# props: scripts/docs/coverage.test.ts fails while a page's table is not the
# one this writes. Exits 1, naming each prop with no description, and writes
# nothing.
#
# Write each block's props table into its docs page
props-tables: _bun-install
    mise x bun -- bun scripts/docs/write-props-tables.ts

# --- Code Quality ---

# Lint with oxlint
lint: _bun-install
    mise x bun -- bun run lint

# Format with oxfmt (config and ignored paths: .oxfmtrc.json)
fmt: _bun-install
    mise x bun -- bun run fmt

# Check formatting without writing
fmt-check: _bun-install
    mise x bun -- bun run fmt:check

# Find unused files, exports and dependencies (config: knip.json)
knip: _bun-install
    mise x bun -- bun run knip

# Type check with `bun check`. The root tsconfig.json has no files of its own,
# so `bun check` checks the projects it references. Same check as
# `bun run typecheck` and CI.
typecheck: _no-nested-node-modules _bun-install
    mise x bun -- bun check

# Run all checks (lint + format check + unused code + typecheck)
check: lint fmt-check knip typecheck

# --- The app (packages/app-main, packages/app-renderer) ---
# Built by electron.vite.app.config.ts into app-out/.

# Build the app into app-out/
build: _bun-install
    mise x node -- npx electron-vite build -c electron.vite.app.config.ts

# Compile the `runbooks` CLI (packages/cli) into one executable that runs
# without Bun, resources/bin/runbooks-test (runbooks-test.exe for Windows),
# with scripts/cli/compile.ts. electron-builder's extraResources ships it in
# the packaged app's bin folder, beside the boilerplate CLI and the plugins
# it runs. Defaults to the host os/arch; the release cross-compiles, as
# fetch-boilerplate takes them: `just compile-test-cli darwin amd64`.
#
# Compile the `runbooks` CLI into resources/bin/runbooks-test
compile-test-cli $target_os="" $target_arch="": _bun-install
    mise x bun -- bun scripts/cli/compile.ts ${target_os:+--os "$target_os"} ${target_arch:+--arch "$target_arch"}

# The compiled CLI's file name in a bin folder (compile-test-cli).
runbooks_test := "runbooks-test" + if os() == "windows" { ".exe" } else { "" }

# Run a packaged app's `runbooks`, runbooks-test in its bin folder (bin_dir,
# such as out/linux-unpacked/resources/bin), on fixtures that need what the
# package holds beside it: Template's and TemplateInline's render with the
# boilerplate CLI and the WASM worker, and AwsAuth's "nothing to find" runs
# the AWS plugin, here with no AWS_ variable to find. Exits 1 when a test
# fails. A compiled `runbooks` never signs in against the fakes.
#
# Run a packaged app's runbooks-test on fixtures that use its bin and wasm folders
check-packaged-cli $bin_dir:
    "$bin_dir/{{runbooks_test}}" test blocks/template/testdata/generate blocks/template-inline/testdata/preview
    env $(env | sed -n 's/^\(AWS_[A-Za-z0-9_]*\)=.*/-u \1/p') "$bin_dir/{{runbooks_test}}" test --test "nothing to find" blocks/aws-auth/testdata/detect

# Start the app in dev mode, its page from Vite's dev server (HMR), under the window's CSP.
# Before it starts, it installs everything it needs, so a fresh clone, or a pull that changed
# package.json, needs no other step: the dependencies bun.lock pins (bun install), the Electron
# binary, the vendored boilerplate, which Template and TemplateInline render with, and the
# credential plugins resources/plugins.lock pins, which AwsAuth, GoogleAuth and AzureAuth sign
# in through. Each step skips what is already there at its pinned version.
# Its arguments are the app's command line, each passed as one argument ("$@"):
# `just dev testdata/sample-runbooks/my-first-runbook` opens that runbook, a path from the
# repo's root or a URL, as the app opens the one it is launched with (launchArgument), and
# `just dev --watch <path>` opens it in watch mode, which reloads it on each save
# (watchModeOf). A path that starts with `-` reads as a switch: write it as ./-x. An empty
# argument is dropped, so `just dev ""` opens no runbook, as `just dev` does.
# It keeps its data in runbooks-app-dev in the temp folder ($TMPDIR, else /tmp), not in the
# installed app's `runbooks`: there it would write into that app's data, and while that app
# runs it would hand it its arguments and quit. `--user-data-dir=<folder>` picks another.
[positional-arguments]
[doc("Start the app in dev mode, its data in $TMPDIR/runbooks-app-dev; arguments go to the app: a runbook, --watch")]
dev *args: _bun-install _electron-binary fetch-boilerplate fetch-plugins
    data="${TMPDIR:-/tmp}"; data="${data%/}/runbooks-app-dev"; for arg; do shift; case "$arg" in "") ;; --user-data-dir=*) data=; set -- "$@" "$arg" ;; *) set -- "$@" "$arg" ;; esac; done; mise x node -- npx electron-vite dev -c electron.vite.app.config.ts --entry app-out/main/index.js -- ${data:+"--user-data-dir=$data"} "$@"

# Start the app in dev mode with a runbook open: `just dev-runbook <path>`
# runs `just dev <path>`, and with no path opens the sample runbook.
[doc("Start the app in dev mode with a runbook open, the sample runbook by default")]
dev-runbook path="testdata/sample-runbooks/my-first-runbook": (dev path)

# Build the app and run its Playwright specs (e2e/): `just build`,
# then `just test-e2e-run`.
[doc("Build the app and run its Playwright specs (e2e/)")]
test-e2e: build test-e2e-run

# Run the Playwright specs (e2e/) against the build already in app-out/,
# without building it first. It fetches the vendored boilerplate first,
# which Template and TemplateInline render with.
[doc("Run the Playwright specs (e2e/) against the build in app-out/, without building first")]
test-e2e-run: _bun-install fetch-boilerplate
    mise x bun -- bunx playwright test --config e2e/playwright.config.ts

# Package the app for this host into out/ as a folder (electron-builder
# --dir): app-out/, and in resources/bin the compiled CLI, the boilerplate
# CLI and the plugins resources/plugins.lock pins, beside resources/wasm.
# `just package` makes this host's installers, and release.yml every
# platform's.
# Its executable is out/linux-unpacked/runbooks on Linux and
# out/mac-arm64/Runbooks.app/Contents/MacOS/Runbooks on Apple silicon.
#
# On macOS it then signs the app ad hoc and builds a dmg from it,
# out/Runbooks-0.1.0-local-<arch>.dmg. electron-builder on a host with no
# Developer ID certificate skips signing entirely, which leaves each binary
# with only the linker's ad hoc signature and the bundles unsealed:
# `codesign --verify --deep --strict` refuses the app ("code has no
# resources but signature indicates they must be present"). So the app is
# signed here, each Mach-O file before the bundle that
# holds it (dylibs and .node addons in Frameworks, each framework's Helpers
# and Libraries, its main binary, the framework, the helper apps, the app),
# and the dmg is made after, so it holds the signed app. The plugin
# binaries in Resources/bin are not signed again: their release signed and
# notarized them, and a new signature changes the hash resources/plugins.lock
# pins (mac.signIgnore in package.json), so they are checked after.
# Linux and Windows stop after electron-builder.
[doc("Package the app for this host into out/ as a folder, on macOS signed ad hoc and with a dmg")]
package-local: _bun-install build fetch-boilerplate fetch-plugins compile-test-cli
    #!/usr/bin/env bash
    set -euo pipefail

    CSC_IDENTITY_AUTO_DISCOVERY=false mise x node -- npx electron-builder --dir --publish never

    if [[ "$(uname)" != "Darwin" ]]; then
        exit 0
    fi

    ENTITLEMENTS="build/entitlements.mac.plist"
    INHERIT_ENTITLEMENTS="build/entitlements.mac.inherit.plist"

    # Sign every Mach-O file under a directory.
    sign_mach_o_files_in() {
        local dir="$1"
        [ -d "$dir" ] || return 0
        find "$dir" -type f -print0 | while IFS= read -r -d '' f; do
            if file -b "$f" | grep -q "Mach-O"; then
                codesign --force --sign - --timestamp=none --options runtime "$f"
            fi
        done
    }

    for app in out/mac*/Runbooks.app; do
        [ -d "$app" ] || continue
        echo "Ad-hoc signing $app"
        frameworks_dir="$app/Contents/Frameworks"

        # Loose dylibs and .node addons directly under Frameworks/
        for f in "$frameworks_dir"/*.dylib "$frameworks_dir"/*.node; do
            [ -f "$f" ] && codesign --force --sign - --timestamp=none --options runtime "$f"
        done

        # Framework bundles: Helpers/ and Libraries/, then the main binary, then the bundle.
        for fw in "$frameworks_dir"/*.framework; do
            [ -d "$fw" ] || continue
            versions="$fw/Versions/A"
            fw_name="$(basename "$fw" .framework)"

            sign_mach_o_files_in "$versions/Helpers"
            sign_mach_o_files_in "$versions/Libraries"

            if [ -f "$versions/$fw_name" ]; then
                codesign --force --sign - --timestamp=none --options runtime "$versions/$fw_name"
            fi
            codesign --force --sign - --timestamp=none --options runtime "$fw"
        done

        # Helper apps
        for helper in "$frameworks_dir"/*.app; do
            [ -d "$helper" ] || continue
            helper_name="$(basename "$helper" .app)"
            if [ -f "$helper/Contents/MacOS/$helper_name" ]; then
                codesign --force --sign - --timestamp=none --options runtime \
                    --entitlements "$INHERIT_ENTITLEMENTS" \
                    "$helper/Contents/MacOS/$helper_name"
            fi
            codesign --force --sign - --timestamp=none --options runtime \
                --entitlements "$INHERIT_ENTITLEMENTS" "$helper"
        done

        # The app
        codesign --force --sign - --timestamp=none --options runtime \
            --entitlements "$ENTITLEMENTS" "$app"

        echo "Verifying $app"
        codesign --verify --deep --strict --verbose=2 "$app"
        "{{just_executable()}}" check-plugins "" "$app/Contents/Resources/bin"

        # The dmg, from the signed app
        arch_suffix="$(basename "$(dirname "$app")")"   # mac-arm64 | mac
        case "$arch_suffix" in
            mac-arm64) arch="arm64" ;;
            mac)       arch="x64"   ;;
            *)         arch="${arch_suffix#mac-}" ;;
        esac
        dmg_out="out/Runbooks-0.1.0-local-${arch}.dmg"
        rm -f "$dmg_out"

        staging="$(mktemp -d)"
        cp -R "$app" "$staging/"
        ln -s /Applications "$staging/Applications"
        hdiutil create -volname "Runbooks" -srcfolder "$staging" \
            -ov -format UDZO "$dmg_out" >/dev/null
        rm -rf "$staging"
        echo "Built $dmg_out"
    done

# Build this host's installers into out/ with electron-builder, as
# release.yml builds that platform's: a dmg and a zip for this Mac's arch
# (--mac --arm64 or --mac --x64), an AppImage and a deb for Linux x64
# (--linux), or an nsis installer for Windows x64 (--win). It builds the
# app, fetches the boilerplate CLI and the plugins, and compiles the CLI
# for this host first, as package-local does. It passes no signing or
# notarizing secret: electron-builder signs only with an identity it finds
# itself (one in the macOS keychain, or CSC_LINK in the environment) and
# otherwise builds unsigned. `--publish never`: it uploads nothing. The
# release builds no installer for another host, so neither does this: it
# exits 1, naming the host, on Linux or Windows on arm64.
[doc("Build this host's installers into out/, unsigned unless a signing identity is set")]
package: _bun-install build fetch-boilerplate fetch-plugins compile-test-cli
    #!/usr/bin/env bash
    set -euo pipefail
    case "{{os()}}-{{arch()}}" in
        macos-aarch64) target=(--mac --arm64) ;;
        macos-x86_64) target=(--mac --x64) ;;
        linux-x86_64) target=(--linux) ;;
        windows-x86_64) target=(--win) ;;
        *) echo "[package] release.yml builds installers for macOS on arm64 and x64, and Linux and Windows on x64, not {{os()}} on {{arch()}}" >&2; exit 1 ;;
    esac
    mise x node -- npx electron-builder "${target[@]}" --publish never

# Run the Playwright specs tagged @packaged against the app `just package-local`
# packaged (e2e/playwright.packaged.config.ts). It doesn't package the app
# itself: on Linux, Chromium's sandbox needs the package's chrome-sandbox
# owned by root with mode 4755 first, as CI's Packaged E2E Tests sets it
# between the two. `just check-packaged-cli` runs the package's CLI.
[doc("Run the specs tagged @packaged against the app `just package-local` packaged")]
test-e2e-packaged: _bun-install
    mise x bun -- bunx playwright test --config e2e/playwright.packaged.config.ts
