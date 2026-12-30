# Default recipe: show available commands
default:
    @just --list

_no-nested-node-modules:
    @mise x bun -- bun scripts/no-nested-node-modules.ts

_bun-install:
    @mise x bun -- bun scripts/bun-install.ts

# bun install fetches no Electron binary (no postinstall): electron-vite fails "Electron uninstall".
_electron-binary: _bun-install
    #!/usr/bin/env bash
    set -euo pipefail
    for wait in 1 2 4; do
        mise x node -- node node_modules/electron/install.js && exit 0
        echo "[_electron-binary] the Electron download failed; trying again in ${wait}s" >&2
        sleep "$wait"
    done
    mise x node -- node node_modules/electron/install.js

# Fetch the boilerplate CLI and WASM resources/boilerplate.lock pins, verified
fetch-boilerplate $target_os="" $target_arch="": _bun-install
    mise x bun -- bun scripts/boilerplate/lock.ts fetch ${target_os:+--os "$target_os"} ${target_arch:+--arch "$target_arch"}

# Check resources/boilerplate.lock's pins against the release's digests
check-boilerplate-pins: _bun-install
    mise x bun -- bun scripts/boilerplate/lock.ts pins

# Rewrite resources/boilerplate.lock for another boilerplate release
bump-boilerplate $version: _bun-install
    mise x bun -- bun scripts/boilerplate/lock.ts bump "$version"

# Fetch the plugin binaries resources/plugins.lock pins, verified, into resources/bin
fetch-plugins $platform="": _bun-install
    mise x bun -- bun scripts/plugins/lock.ts fetch ${platform:+--platform "$platform"}

# Check a bin folder against the plugin binaries resources/plugins.lock pins
check-plugins $platform="" $bin_dir="": _bun-install
    mise x bun -- bun scripts/plugins/lock.ts check ${platform:+--platform "$platform"} ${bin_dir:+--bin-dir "$bin_dir"}

# Rewrite resources/plugins.lock for another plugins release
bump-plugins $version: _bun-install
    mise x bun -- bun scripts/plugins/lock.ts bump "$version"

# Check plugin/*.schema.json against the pinned plugins release's schemas
check-plugin-schemas: _bun-install
    mise x bun -- bun scripts/plugins/lock.ts schemas

# Check resources/plugins.lock's pins against the release's SHA256SUMS
check-plugin-pins: _bun-install
    mise x bun -- bun scripts/plugins/lock.ts pins

# Run the pinned plugins, for real but offline, through the credential contract tests, and hold the fakes to them
test-plugins: _bun-install fetch-plugins
    RUNBOOKS_PINNED_PLUGINS=1 mise x bun -- bun test packages/platform-node/src/integration/credential/contract.test.ts packages/platform-node/src/integration/credential/pinned.test.ts scripts/plugins/fakes.test.ts

# macOS Finder can write a .DS_Store between readdir and rmdir, failing "Directory not empty".
# Remove build artifacts
clean:
    #!/usr/bin/env bash
    set -u
    for i in 1 2 3; do
        rm -rf dist out app-out resources/bin/runbooks-test resources/bin/runbooks-test.exe resources/bin/boilerplate resources/bin/boilerplate.exe resources/bin/runbooks-credential-* resources/bin/runbooks-driver-* resources/.plugins-download-* resources/wasm resources/.boilerplate-version resources/.boilerplate-download-* && exit 0
        sleep 0.3
    done
    exit 1

# Run all tests; the baseline's fixtures only in CI or with RUNBOOKS_REAL_CREDENTIALS=1
test: test-unit test-e2e test-docs
    #!/usr/bin/env bash
    set -euo pipefail
    skipped="$(mise x bun -- bun baseline/gate/fixtures.ts --skipped-line)"
    if [ -z "$skipped" ]; then just test-runbooks; else echo "$skipped"; fi

[positional-arguments]
[doc("Run the unit tests: every bun test file but docs/'s and Playwright's specs; arguments go to bun test, such as --shard=1/4")]
test-unit *args: _no-nested-node-modules _bun-install fetch-boilerplate
    mise x bun -- bun test --isolate --parallel=4 --path-ignore-patterns='docs/**' --path-ignore-patterns='node_modules/**' --path-ignore-patterns='**/e2e/**/*.spec.ts' "$@"

[positional-arguments]
[doc("Write scripts/unit-times.json, the times CI cuts the unit tests into parts by, from the reports of the CI runs with these ids; needs gh, signed in")]
unit-times +runs: _bun-install
    #!/usr/bin/env bash
    set -euo pipefail
    reports="$(mktemp -d)"
    trap 'rm -rf "$reports"' EXIT
    for run in "$@"; do
        gh run download "$run" --pattern 'unit-tests-*' --dir "$reports/$run"
    done
    mise x bun -- bun scripts/unit-times.ts "$reports"

[doc("Run the runbook tests under testdata/ through `runbooks test`, as gate-fixtures runs them; only in CI or with RUNBOOKS_REAL_CREDENTIALS=1")]
test-runbooks: gate-fixtures

# Stop with the gate's refusal outside CI, before gate-fixtures fetches the boilerplate CLI or the plugin binaries
_refuse-fixtures-outside-ci: _bun-install
    mise x bun -- bun baseline/gate/fixtures.ts --refuse-only

# Run the baseline's fixtures through `runbooks test`, signing in for real, only in CI or with RUNBOOKS_REAL_CREDENTIALS=1; with folders, only those
gate-fixtures *folders: _bun-install _refuse-fixtures-outside-ci fetch-boilerplate fetch-plugins
    mise x bun -- bun baseline/gate/fixtures.ts {{folders}}

# Print the block coverage matrix as markdown; exits 1 on a cell nothing covers
gate-coverage: _bun-install
    mise x bun -- bun baseline/gate/coverage.ts

# Count the lines each toy block adds outside its folder; exits 1 past two
gate-toy-block-count: _bun-install
    mise x bun -- bun baseline/gate/toyBlock.ts count

# Add the toy blocks, run the checks, `runbooks test`, `runbooks mcp` and the window, then remove them
gate-toy-block *flags: _bun-install fetch-boilerplate
    mise x bun -- bun baseline/gate/toyBlock.ts run {{flags}}

# Put a toy block in the tree from its patch, to change it
gate-toy-block-put name: _bun-install
    mise x bun -- bun baseline/gate/toyBlock.ts put {{name}}

# Write a toy block's patch from the tree, then take the toy out
gate-toy-block-patch name: _bun-install
    mise x bun -- bun baseline/gate/toyBlock.ts patch {{name}}

# Check that each entry loads the fake providers and test-only switches only behind a guard
gate-fakes: _bun-install
    mise x bun -- bun baseline/gate/fakes.ts

# Run the docs tests: spellcheck, build and link check
test-docs:
    cd docs && mise x bun -- bun install --frozen-lockfile && mise x bun -- bun run spellcheck && mise x bun -- bun run build && mise x bun -- bun run linkcheck

# Write each block's props table into its docs page
props-tables: _bun-install
    mise x bun -- bun scripts/docs/write-props-tables.ts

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

# Type check every project with `bun check`
typecheck: _no-nested-node-modules _bun-install
    mise x bun -- bun check

# Run all checks (lint + format check + unused code + typecheck)
check: lint fmt-check knip typecheck

# Count comment lines against the budget, 1% of production code and 0.5% of test code; --files lists each file, --diff [base] the branch
comment-budget *args: _bun-install
    mise x bun -- bun scripts/comment-budget.ts {{args}}

# Try the sign-in machine in the larger sets of orders, which CI doesn't run, or go one way that a failure of signInOrders.test.ts printed
sign-in-orders $RUNBOOKS_SIGN_IN_ORDERS="all": _bun-install
    mise x bun -- bun test packages/core/src/engine/signInOrders.test.ts

# Build the app into app-out/
build: _bun-install
    mise x node -- npx electron-vite build -c electron.vite.app.config.ts

# Compile the `runbooks` CLI into resources/bin/runbooks-test
compile-test-cli $target_os="" $target_arch="": _bun-install
    mise x bun -- bun scripts/cli/compile.ts ${target_os:+--os "$target_os"} ${target_arch:+--arch "$target_arch"}

runbooks_test := "runbooks-test" + if os() == "windows" { ".exe" } else { "" }

# Run a packaged app's runbooks-test on fixtures that use its bin and wasm folders, and two that run scripts
check-packaged-cli $bin_dir:
    "$bin_dir/{{runbooks_test}}" test blocks/template/testdata/generate blocks/template-inline/testdata/preview blocks/command/testdata/end-to-end
    "$bin_dir/{{runbooks_test}}" test --test "reads the runbook's files from a fresh copy for each run" blocks/command/testdata/runbook-source-files
    env $(env | sed -n 's/^\(AWS_[A-Za-z0-9_]*\)=.*/-u \1/p') "$bin_dir/{{runbooks_test}}" test --test "nothing to find" blocks/aws-auth/testdata/detect

# Check the installed `runbooks` command on a packaged app's executable, an AppImage or an installed launcher
check-installed-command $target: _bun-install
    mise x bun -- bun scripts/cli/installedCommand.ts "$target"

[doc("Start the packaged app and check that it trusts a runbook, renders a file and writes one, and on Windows runs a script under the bash on PATH")]
check-packaged-app: _bun-install
    mise x bun -- bunx playwright test --config e2e/playwright.packaged.config.ts --grep "renders each file once trusted"
    mise x bun -- bunx playwright test --config e2e/playwright.packaged.config.ts --grep "runs a script under the bash on PATH on Windows"

[positional-arguments]
[doc("Start the app in dev mode, its data in $TMPDIR/runbooks-app-dev; arguments go to the app: a runbook, --watch")]
dev *args: _bun-install _electron-binary fetch-boilerplate fetch-plugins
    data="${TMPDIR:-/tmp}"; data="${data%/}/runbooks-app-dev"; for arg; do shift; case "$arg" in "") ;; --user-data-dir=*) data=; set -- "$@" "$arg" ;; *) set -- "$@" "$arg" ;; esac; done; mise x node -- npx electron-vite dev -c electron.vite.app.config.ts --entry app-out/main/index.js -- ${data:+"--user-data-dir=$data"} "$@"

[doc("Start the app in dev mode with a runbook open, the sample runbook by default")]
dev-runbook path="testdata/sample-runbooks/my-first-runbook": (dev path)

[doc("Build the app and run its Playwright specs (e2e/)")]
test-e2e: build test-e2e-run

[positional-arguments]
[doc("Run the Playwright specs (e2e/) against the build in app-out/, without building first; arguments go to playwright test, such as --shard=1/4")]
test-e2e-run *args: _bun-install fetch-boilerplate
    mise x bun -- bunx playwright test --config e2e/playwright.config.ts "$@"

[doc("Print the walks (e2e/map/) as tables")]
walks: _bun-install
    mise x bun -- bun e2e/map/show.ts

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

        for f in "$frameworks_dir"/*.dylib "$frameworks_dir"/*.node; do
            [ -f "$f" ] && codesign --force --sign - --timestamp=none --options runtime "$f"
        done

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

        codesign --force --sign - --timestamp=none --options runtime \
            --entitlements "$ENTITLEMENTS" "$app"

        echo "Verifying $app"
        codesign --verify --deep --strict --verbose=2 "$app"
        "{{just_executable()}}" check-plugins "" "$app/Contents/Resources/bin"

        arch_suffix="$(basename "$(dirname "$app")")"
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

[doc("Run the specs tagged @packaged against the app `just package-local` packaged")]
test-e2e-packaged: _bun-install
    mise x bun -- bunx playwright test --config e2e/playwright.packaged.config.ts
