# Pinned version of gruntwork-io/boilerplate to bundle.
# Bump and re-run `just fetch-boilerplate` to pick up a new release.
boilerplate_version := "v0.17.1"

# Default recipe: show available commands
default:
    @just --list

# --- Development ---

# Fail fast if web/ or cli/ holds packages from an old per-directory install.
# Neither directory has a package.json any more; all dependencies come from the
# root node_modules. A leftover web/node_modules or cli/node_modules would still
# shadow the root tree for imports from that directory, silently giving stale
# versions or two copies of react/effect. Dot-directories (.vite, .tmp) are tool
# caches, not packages, and are allowed. The check lives in
# scripts/no-nested-node-modules.ts, which electron.vite.config.ts,
# web/vitest.config.ts and web/playwright.config.ts also call.
_no-nested-node-modules:
    @mise x bun -- bun scripts/no-nested-node-modules.ts

# Download the Electron binary into node_modules/electron/dist. Since Electron
# 42, `bun install` no longer does this (the package has no postinstall), and
# electron-vite dev/preview fail with "Electron uninstall" until it is there.
# Exits at once when the binary already matches the installed package.
# The installer asks GitHub's release CDN once, and the CDN answers with an
# error at times (618), so a failed run is run again up to 3 more times, 1, 2
# then 4 seconds apart, as fetch-boilerplate and fetch-plugins ask again.
_electron-binary:
    #!/usr/bin/env bash
    set -euo pipefail
    for wait in 1 2 4; do
        mise x node -- node node_modules/electron/install.js && exit 0
        echo "[_electron-binary] the Electron download failed; trying again in ${wait}s" >&2
        sleep "$wait"
    done
    mise x node -- node node_modules/electron/install.js

# Start Electron app in dev mode with HMR. Depends on fetch-boilerplate so
# the app always renders with the vendored boilerplate under resources/ —
# the main process never falls back to a boilerplate on PATH.
dev: _no-nested-node-modules _electron-binary fetch-boilerplate
    mise x node -- npx electron-vite dev

# Start Electron app pointing at a specific runbook
dev-runbook path="testdata/sample-runbooks/my-first-runbook": _no-nested-node-modules _electron-binary fetch-boilerplate
    mise x node -- npx electron-vite dev -- --runbook {{path}}

# --- Build ---

# Build the Electron app (main + preload + renderer)
build: _no-nested-node-modules
    mise x node -- npx electron-vite build

# Compile the test CLI as a standalone binary (no Node.js required)
compile-test-cli: _no-nested-node-modules
    #!/usr/bin/env bash
    set -euo pipefail
    mise x bun -- bun build --compile --outfile resources/bin/runbooks-test cli/index.ts
    # Bun's --compile embeds a malformed LC_CODE_SIGNATURE placeholder on macOS,
    # which breaks electron-builder's hardened-runtime signing
    # ("invalid or unsupported format for signature"). Strip it so downstream
    # codesign --force can overwrite cleanly. See oven-sh/bun#7208.
    if [[ "$(uname)" == "Darwin" ]]; then
        codesign --remove-signature resources/bin/runbooks-test 2>/dev/null || true
    fi

# Fetch the boilerplate CLI + WASM artifacts from gruntwork-io/boilerplate
# release assets, pinned to {{boilerplate_version}}. Lands them under
# resources/bin and resources/wasm so electron-builder.extraResources picks
# them up and the main process points BOILERPLATE_BIN / BOILERPLATE_WASM_DIR
# at the vendored copies. This is the only boilerplate the app ever runs —
# it is not installed via mise and a copy on PATH is never used.
#
# Defaults to the host os/arch (dev / local-packaging case). CI cross-packages
# by passing explicit target os+arch — e.g. on an arm64 macOS runner building
# the x64 .app, `just fetch-boilerplate darwin amd64`. Valid os values:
# darwin, linux, windows. Valid arch values: arm64, amd64. The WASM blob and
# wasm_exec.js are architecture-independent. Idempotent: the marker file
# encodes version+os+arch, so re-running with a different target re-fetches.
fetch-boilerplate target_os="" target_arch="":
    #!/usr/bin/env bash
    set -euo pipefail

    VERSION="{{boilerplate_version}}"
    MARKER="resources/.boilerplate-version"

    os="{{target_os}}"
    arch="{{target_arch}}"

    if [ -z "$os" ]; then
        case "$(uname -s)" in
            Darwin)               os="darwin"  ;;
            Linux)                os="linux"   ;;
            MINGW*|MSYS*|CYGWIN*) os="windows" ;;
            *) echo "[fetch-boilerplate] Unsupported OS: $(uname -s)" >&2; exit 1 ;;
        esac
    fi
    if [ -z "$arch" ]; then
        case "$(uname -m)" in
            arm64|aarch64) arch="arm64" ;;
            x86_64|amd64)  arch="amd64" ;;
            *) echo "[fetch-boilerplate] Unsupported arch: $(uname -m)" >&2; exit 1 ;;
        esac
    fi

    # Windows boilerplate ships as .exe and the main process looks for
    # boilerplate.exe on win32 (electron/main/index.ts).
    if [ "$os" = "windows" ]; then
        bin_name="boilerplate.exe"
        asset_suffix=".exe"
    else
        bin_name="boilerplate"
        asset_suffix=""
    fi

    target_id="$VERSION $os $arch"

    if [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$target_id" ] \
        && [ -f "resources/bin/$bin_name" ] \
        && [ -f "resources/wasm/boilerplate-full.wasm.br" ] \
        && [ -f "resources/wasm/wasm_exec.js" ]; then
        echo "[fetch-boilerplate] $target_id already present, skipping"
        exit 0
    fi

    base="https://github.com/gruntwork-io/boilerplate/releases/download/${VERSION}"

    mkdir -p resources/bin resources/wasm
    # Drop any stale alternate-target binary so the bundle never ends up with
    # both boilerplate (arm64) and boilerplate (amd64) side by side.
    rm -f resources/bin/boilerplate resources/bin/boilerplate.exe

    echo "[fetch-boilerplate] $VERSION CLI for ${os}_${arch}"
    curl -fL --retry 3 --retry-all-errors -o "resources/bin/$bin_name" "${base}/boilerplate_${os}_${arch}${asset_suffix}"
    if [ "$os" != "windows" ]; then
        chmod +x "resources/bin/$bin_name"
    fi

    echo "[fetch-boilerplate] $VERSION WASM blob (boilerplate-full.wasm.br)"
    curl -fL --retry 3 --retry-all-errors -o resources/wasm/boilerplate-full.wasm.br "${base}/boilerplate-full.wasm.br"

    echo "[fetch-boilerplate] $VERSION wasm_exec.js"
    curl -fL --retry 3 --retry-all-errors -o resources/wasm/wasm_exec.js "${base}/wasm_exec.js"

    echo "$target_id" > "$MARKER"
    echo "[fetch-boilerplate] Done"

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
fetch-plugins $platform="":
    mise x bun -- bun scripts/plugins/lock.ts fetch ${platform:+--platform "$platform"}

# Check that a bin folder holds exactly the plugin binaries the lock pins
# for a platform, each with its pinned hash and executable: resources/bin by
# default, or another folder relative to the repo root, such as a packaged
# app's. Exits 1, naming each file, when it does not.
#
# Check a bin folder against the plugin binaries resources/plugins.lock pins
check-plugins $platform="" $bin_dir="":
    mise x bun -- bun scripts/plugins/lock.ts check ${platform:+--platform "$platform"} ${bin_dir:+--bin-dir "$bin_dir"}

# Pin another release of gruntwork-io/runbooks-plugins, e.g.
# `just bump-plugins 0.3.0`: rewrites resources/plugins.lock with every
# binary in the release's SHA256SUMS, each checked against the digest
# GitHub's API gives for it. On any disagreement the lock is left as it was.
#
# Rewrite resources/plugins.lock for another plugins release
bump-plugins $version:
    mise x bun -- bun scripts/plugins/lock.ts bump "$version"

# Check that plugin/*.schema.json are byte for byte the schemas the release
# resources/plugins.lock pins lists in its SHA256SUMS, and that plugin/ holds
# no other, so the app's protocol types are the plugins'. Exits 1, naming
# each file and both hashes, when they are not. CI runs it.
#
# Check plugin/*.schema.json against the pinned plugins release's schemas
check-plugin-schemas:
    mise x bun -- bun scripts/plugins/lock.ts schemas

# Check that every hash resources/plugins.lock pins is the one its release
# lists in SHA256SUMS, for every platform, and that it pins every binary the
# release lists for a platform the app knows, as bump-plugins writes it.
# Exits 1, naming each binary and both hashes, when it does not. CI runs it.
#
# Check resources/plugins.lock's pins against the release's SHA256SUMS
check-plugin-pins:
    mise x bun -- bun scripts/plugins/lock.ts pins

# Package the Electron app for distribution
package: build compile-test-cli fetch-boilerplate fetch-plugins
    mise x node -- npx electron-builder

# Package for local testing. electron-builder on this host has no Developer ID
# cert, and both `identity=null` and `CSC_IDENTITY_AUTO_DISCOVERY=false` make it
# skip signing entirely — leaving Electron Inc's Team ID on the framework and
# crashing at launch on macOS 14+/Sequoia. Workaround: build the unpacked .app
# only, manually ad-hoc sign it leaf-first, then repackage the DMG ourselves
# so the installer actually contains the signed bundle.
package-local: build compile-test-cli fetch-boilerplate fetch-plugins
    #!/usr/bin/env bash
    set -euo pipefail

    # 1. Build unpacked .app bundles (no DMG/zip yet).
    CSC_IDENTITY_AUTO_DISCOVERY=false mise x node -- npx electron-builder --mac --dir

    if [[ "$(uname)" != "Darwin" ]]; then
        exit 0
    fi

    ENTITLEMENTS="build/entitlements.mac.plist"
    INHERIT_ENTITLEMENTS="build/entitlements.mac.inherit.plist"

    # Sign every Mach-O file directly inside a directory (non-recursive).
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

        # 2a. Loose dylibs / .node addons directly under Frameworks/
        for f in "$frameworks_dir"/*.dylib "$frameworks_dir"/*.node; do
            [ -f "$f" ] && codesign --force --sign - --timestamp=none --options runtime "$f"
        done

        # 2b. Framework bundles: leaves (Helpers/, Libraries/) → main binary → bundle.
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

        # 2c. Helper .app bundles.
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

        # 2d. Outer app bundle.
        codesign --force --sign - --timestamp=none --options runtime \
            --entitlements "$ENTITLEMENTS" "$app"

        echo "Verifying $app"
        codesign --verify --deep --strict --verbose=2 "$app"

        # 3. Build a DMG ourselves from the now-signed .app.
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

# Remove build artifacts
# Retries because macOS Finder can recreate .DS_Store between readdir and rmdir,
# causing "Directory not empty" on the first pass.
clean:
    #!/usr/bin/env bash
    set -u
    for i in 1 2 3; do
        rm -rf dist out app-out resources/bin/runbooks-test resources/bin/runbooks-test.exe resources/bin/boilerplate resources/bin/boilerplate.exe resources/bin/runbooks-credential-* resources/bin/runbooks-driver-* resources/.plugins-download-* resources/wasm resources/.boilerplate-version && exit 0
        sleep 0.3
    done
    exit 1

# --- Test ---

# Run all tests
test: test-unit test-e2e test-runbooks test-docs

# Run backend unit tests (Bun test runner)
# test/** is excluded: test/integration/ is the Node-environment Vitest suite
# (Bun 1.3.x has no tls.setDefaultCACertificates) — see `just test-integration`.
# An e2e folder's *.spec.ts are Playwright's; its *.test.ts are unit tests.
test-backend: _no-nested-node-modules
    mise x bun -- bun test --path-ignore-patterns='web/**' --path-ignore-patterns='docs/**' --path-ignore-patterns='node_modules/**' --path-ignore-patterns='**/e2e/**/*.spec.ts' --path-ignore-patterns='test/**'

# web/ has no package.json of its own: the renderer's dependencies live in the
# root package.json/bun.lock, so the tests resolve the same node_modules tree
# that electron-vite bundles.

# Run web unit tests (Vitest — jsdom)
test-web: _no-nested-node-modules
    cd web && mise x bun -- bun run vitest run

# Run TLS integration tests (Vitest — Node environment; needs APIs Bun lacks)
test-integration: _no-nested-node-modules
    mise x node -- npx vitest run --config vitest.integration.config.ts

# Run all unit tests
test-unit: test-backend test-web test-integration

# Run Playwright E2E tests (requires build)
test-e2e: build fetch-boilerplate
    mise x bun -- bunx playwright test --config web/playwright.config.ts
    mise x bun -- bunx playwright test --config electron/e2e/playwright.config.ts --workers=1

# Run Playwright E2E tests without rebuilding (CI calls `just build` separately)
test-e2e-run: _no-nested-node-modules fetch-boilerplate
    mise x bun -- bunx playwright test --config web/playwright.config.ts
    mise x bun -- bunx playwright test --config electron/e2e/playwright.config.ts --workers=1

# Run automated runbook tests via compiled CLI
test-runbooks: build compile-test-cli
    resources/bin/runbooks-test test testdata/...

# Map each of the old app's e2e specs the baseline names to the specs in
# e2e/ that cover it (baseline/gate/e2eSpecs.ts). Exits 1, naming each, while
# one has no counterpart or anything it tested is left uncovered.
gate-e2e-specs:
    mise x bun -- bun baseline/gate/e2eSpecs.ts

# Run the baseline's fixtures through the rebuilt `runbooks test`, with the
# behaviour-change patches applied to a copy (baseline/gate/fixtures.ts).
# Its credential blocks sign in through the plugins `just fetch-plugins`
# fetches, but those of the fixtures SIGNS_IN_WITH_FAKES names, which run in
# a pass of their own with RUNBOOKS_FAKE_CREDENTIALS=1 and sign in against
# the fakes. Exits 1, naming each fixture and test case, when one does not
# pass, when a test with no steps skipped a block no step says to skip, or
# when it can't read a fixture's test file to tell. With fixture folders, it
# runs only those.
gate-fixtures *folders: fetch-boilerplate fetch-plugins
    mise x bun -- bun baseline/gate/fixtures.ts {{folders}}

# Count the lines the baseline gate's toy block adds outside its folder
# (baseline/gate/toyBlock.ts). Exits 1 if they are more than the registry's two.
gate-toy-block-count:
    mise x bun -- bun baseline/gate/toyBlock.ts count

# Add the baseline gate's toy block to the tree, check it runs in the
# typecheck, lint, `runbooks test`, `runbooks mcp` and the window, then take
# it out again (baseline/gate/toyBlock.ts). It launches the app: run it
# under xvfb, or with --no-window where e2e would take the screen.
gate-toy-block *flags: fetch-boilerplate
    mise x bun -- bun baseline/gate/toyBlock.ts run {{flags}}

# Check that each entry that runs blocks picks the real credential providers
# and loads the fake ones only behind a guard (baseline/gate/fakes.ts).
# Exits 1, naming each entry and the imports to the file, while one does not.
gate-fakes:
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
props-tables:
    mise x bun -- bun scripts/docs/write-props-tables.ts

# --- Code Quality ---

# Lint with oxlint
lint:
    mise x bun -- bun run lint

# Format with oxfmt (config and ignored paths: .oxfmtrc.json)
fmt:
    mise x bun -- bun run fmt

# Check formatting without writing
fmt-check:
    mise x bun -- bun run fmt:check

# Find unused files, exports and dependencies (config: knip.json)
knip:
    mise x bun -- bun run knip

# Type check with `bun check`. The root tsconfig.json has no files of its own,
# so `bun check` checks the projects it references. Same check as
# `bun run typecheck` and CI.
typecheck: _no-nested-node-modules
    mise x bun -- bun check

# Run all checks (lint + format check + unused code + typecheck)
check: lint fmt-check knip typecheck

# --- The rebuilt app (packages/app-main, packages/app-renderer) ---
# Built by electron.vite.app.config.ts into app-out/, beside the old app.

# Build the rebuilt app into app-out/
app-build:
    mise x node -- npx electron-vite build -c electron.vite.app.config.ts

# Start the rebuilt app in dev mode, its page from Vite's dev server (HMR), under the window's CSP
app-dev: _electron-binary
    mise x node -- npx electron-vite dev -c electron.vite.app.config.ts --entry app-out/main/index.js

# Build the rebuilt app and run its Playwright specs (e2e/)
app-test-e2e: app-build
    mise x bun -- bunx playwright test --config e2e/playwright.config.ts

# --- The look harness (e2e/look/look.ts), until phase 6 deletes the old tree ---

# `just look blocks/command/testdata/end-to-end /tmp/look/command [light|dark] [presses]`
# writes each pair of PNGs, and an index.html that shows them side by side, into
# the out dir. Presses, such as `1:Run,3:Check`, press a block's button by its
# place on the page and the button's name, in both apps, before the screenshots.
# `2:Check|Check the tools` names a button the two apps name differently.
# It builds both apps first: today's needs the boilerplate binary, and both the
# Electron binary.
# Screenshot a runbook in today's app and in the rebuilt app, for a reviewer to compare
look runbook out theme="light" presses="": _no-nested-node-modules _electron-binary fetch-boilerplate build app-build
    LOOK_RUNBOOK={{quote(join(invocation_directory(), runbook))}} LOOK_OUT={{quote(join(invocation_directory(), out))}} LOOK_THEME={{quote(theme)}} LOOK_PRESS={{quote(presses)}} mise x bun -- bunx playwright test --config e2e/look/playwright.config.ts
