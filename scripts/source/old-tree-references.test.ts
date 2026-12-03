/**
 * The old-tree guard (old-tree-references.ts) over the repo, and its scan's
 * own cases. It lives until 6.5 PR3, which deletes the old tree and this
 * test with it, and adds old-tree-gone.test.ts in their place.
 */
import { describe, expect, it } from "bun:test"
import path from "node:path"
import {
  OLD_TREE,
  type Pins,
  type Reference,
  referencesIn,
  unpinned,
} from "./old-tree-references.ts"
import { trackedText } from "./tracked-text.ts"

const REPO = path.resolve(import.meta.dirname, "../..")

/**
 * This file. It names the old tree as data, in ALLOWED's pins and in the
 * scan's cases, so the guard leaves it out rather than pin it to itself.
 */
const SELF = path.relative(REPO, import.meta.path)

/**
 * The PR that removes a file's last reference to the old tree, and with it
 * the file's entry. The guard goes in 6.5 PR3, so an entry for a later one
 * ends with it.
 */
type RemovedBy =
  | "6.5 PR2, build and CI"
  | "6.5 PR3, the deletion"
  | "6.5 PR4, docs"
  | "the baseline's retirement"
  | "never: the rebuild's index"

interface Allowed {
  /** Why the file names the old tree. */
  readonly why: string
  readonly until: RemovedBy
  /**
   * Each path in the old tree the file names, with how many times. A
   * reference more or fewer fails the guard, so a file adds none, and a
   * reference removed takes its pin with it.
   */
  readonly names: Pins
}

/** The files that may name the old tree, the paths each may name, and why. */
const ALLOWED: Readonly<Record<string, Allowed>> = {
  ".github/workflows/test.yml": {
    why: "The old app's e2e job uploads its results from web/test-results/ and electron/e2e/test-results/.",
    until: "6.5 PR2, build and CI",
    names: {
      "electron/e2e/test-results/": 1,
      "web/test-results/": 1,
    },
  },
  "components.json": {
    why: "shadcn's config, which writes UI components into web/.",
    until: "6.5 PR2, build and CI",
    names: {
      "web/src/css/App.css": 1,
    },
  },
  "e2e/look/look.ts": {
    why: "The look harness compares today's app with the rebuild through web/e2e/fixtures.ts.",
    until: "6.5 PR2, build and CI",
    names: {
      "web/e2e/fixtures.ts": 1,
    },
  },
  "electron.vite.config.ts": {
    why: "Builds the old app from electron/ and web/.",
    until: "6.5 PR2, build and CI",
    names: {
      "electron/main/index.ts": 1,
      "electron/preload/embed.ts": 1,
      "electron/preload/index.ts": 1,
      web: 1,
      "web/index.html": 1,
      "web/src": 1,
    },
  },
  justfile: {
    why: "The old app's recipes: build, test-web, test-e2e-run and the like.",
    until: "6.5 PR2, build and CI",
    names: {
      "cli/index.ts": 1,
      "electron/e2e/playwright.config.ts": 2,
      "test/**": 1,
      web: 1,
      "web/**": 1,
      "web/playwright.config.ts": 2,
    },
  },
  "package.json": {
    why: "The old app's scripts, and bun test's ignores for web/ and test/.",
    until: "6.5 PR2, build and CI",
    names: {
      "electron/": 2,
      "electron/e2e/playwright.config.ts": 1,
      "src/": 2,
      "test/**": 2,
      web: 2,
      "web/**": 2,
      "web/playwright.config.ts": 1,
    },
  },
  "playwright.config.ts": {
    why: "The old app's Playwright config, over electron/e2e.",
    until: "6.5 PR2, build and CI",
    names: {
      "electron/e2e": 1,
    },
  },
  "scripts/no-nested-node-modules.ts": {
    why: "Refuses a web/node_modules or cli/node_modules, which only the old tree's folders hold; package.json's scripts, the justfile and the old configs call it.",
    until: "6.5 PR2, build and CI",
    names: {
      "cli/node_modules": 1,
      "web/node_modules": 1,
    },
  },
  "scripts/no-nested-node-modules.test.ts": {
    why: "Tests scripts/no-nested-node-modules.ts.",
    until: "6.5 PR2, build and CI",
    names: {
      "cli/": 1,
      "cli/node_modules": 3,
      "cli/node_modules/.cache": 1,
      "cli/node_modules/@effect/platform": 1,
      "cli/node_modules/effect": 1,
      "web/": 1,
      "web/node_modules": 7,
      "web/node_modules/.tmp": 1,
      "web/node_modules/.vite-temp": 1,
      "web/node_modules/.vite/deps": 1,
      "web/node_modules/react": 3,
      "web/src": 2,
    },
  },
  "tsconfig.e2e.json": {
    why: "Includes electron/e2e/** and test/**, the old e2e specs and integration suites.",
    until: "6.5 PR2, build and CI",
    names: {
      "electron/e2e/**/*": 1,
      "test/**/*": 1,
    },
  },
  "tsconfig.json": {
    why: "References the old tree's projects, and maps shadcn's @/ to web/src.",
    until: "6.5 PR2, build and CI",
    names: {
      "web/src/*": 1,
      "web/tsconfig.json": 1,
    },
  },
  "tsconfig.main.json": {
    why: "The old app's main process project.",
    until: "6.5 PR2, build and CI",
    names: {
      "electron/main/**/*": 1,
      "electron/shared/**/*": 1,
      "src/ini.d.ts": 1,
      "src/node-crypto.d.ts": 1,
    },
  },
  "tsconfig.preload.json": {
    why: "The old app's preload project.",
    until: "6.5 PR2, build and CI",
    names: {
      "electron/preload/**/*": 1,
    },
  },
  "tsconfig.src.json": {
    why: "The project of the old tree's src/ and cli/.",
    until: "6.5 PR2, build and CI",
    names: {
      "cli/**/*": 1,
      "src/**/*": 1,
    },
  },
  "vitest.config.ts": {
    why: "Runs the old renderer's unit tests (web/vitest.config.ts).",
    until: "6.5 PR2, build and CI",
    names: {
      "web/vitest.config.ts": 1,
    },
  },
  "vitest.integration.config.ts": {
    why: "Runs the old tree's integration suites in test/integration/.",
    until: "6.5 PR2, build and CI",
    names: {
      "test/integration/**/*.test.ts": 1,
    },
  },
  ".gitattributes": {
    why: "Keeps electron/main/cli-launcher/* LF in every checkout while the files are there.",
    until: "6.5 PR3, the deletion",
    names: {
      "electron/main/cli-launcher/*": 1,
    },
  },
  ".oxfmtrc.json": {
    why: "Keeps the format check off test/fixtures/ and web/src/css/github-markdown.css while they are there.",
    until: "6.5 PR3, the deletion",
    names: {
      "test/fixtures/**": 1,
      "web/src/css/github-markdown.css": 1,
    },
  },
  ".oxlintrc.json": {
    why: "The old tree's lint overrides. PR2 swaps them for an ignore of the old tree, which the deletion drops.",
    until: "6.5 PR3, the deletion",
    names: {
      "cli/**/*.test.ts": 1,
      "electron/": 3,
      "electron/**/*.test.ts": 1,
      "src/": 3,
      "src/**": 1,
      "src/**/*.test.ts": 1,
      "src/domain/**": 1,
      "src/domain/**/*.test.ts": 1,
      "src/domain/exec/outputValues.test.ts": 1,
      "src/domain/exec/script.test.ts": 1,
      "src/mdx.ts": 1,
      "src/remarkLiteralOnly.ts": 1,
      "test/**": 2,
      "web/src/**": 1,
      "web/src/**/*.test.ts": 1,
      "web/src/**/*.test.tsx": 1,
      "web/src/**/__tests__/**": 1,
      "web/src/contexts/ApiContext.tsx": 1,
      "web/src/main.tsx": 1,
      "web/src/test/**": 1,
    },
  },
  "knip.json": {
    why: "The old tree's entries, project globs and test configs. PR2 swaps them for an ignore of the old tree, which the deletion drops.",
    until: "6.5 PR3, the deletion",
    names: {
      "cli/index.ts": 1,
      "electron/e2e/playwright.config.ts": 1,
      "electron/main/index.ts": 1,
      "electron/preload/embed.ts": 1,
      "electron/preload/index.ts": 1,
      "test/fixtures/**": 1,
      "web/playwright.config.ts": 1,
      "web/src/components/ui/**": 1,
      "web/src/main.tsx": 1,
      "web/src/types/boilerplateVariable.ts": 1,
      "web/vitest.config.ts": 1,
    },
  },
  "AGENTS.md": {
    why: "Names the old tree's folders, which 6.5 deletes, the old specs baseline/ maps, and the three files that read the old tree until PR2. agents-md.test.ts fails on these once the folders are gone, so the deletion rewrites them.",
    until: "6.5 PR3, the deletion",
    names: {
      "cli/": 3,
      "electron/": 2,
      "src/": 2,
      "test/": 2,
      "web/": 4,
      "web/e2e/fixtures.ts": 1,
    },
  },
  "docs/src/content/docs/development/workflow.md": {
    why: "The docs' development page describes the old app's layout and recipes.",
    until: "6.5 PR4, docs",
    names: {
      "cli/": 3,
      "cli/index.ts": 1,
      "cli/node_modules": 1,
      "electron/": 2,
      "src/": 3,
      "test/integration/": 1,
      "web/": 5,
      "web/node_modules": 1,
      "web/playwright.config.ts": 1,
      "web/src/": 1,
      "web/src/components/ui/": 1,
      "web/vitest.config.ts": 1,
    },
  },
  "vcs-auth-v2-design.md": {
    why: "The old app's design notes for its VCS sign-in (#182, #219), on electron/, src/ and web/.",
    until: "6.5 PR4, docs",
    names: {
      "electron/e2e/playwright.config.ts": 1,
      "electron/main/": 1,
      "electron/main/index.ts": 4,
      "electron/main/ipc/": 1,
      "electron/main/ipc/github.ts": 3,
      "electron/main/ipc/gitlab.ts": 2,
      "electron/main/ipc/index.ts": 1,
      "electron/main/ipc/runtime.ts": 3,
      "electron/main/ipc/telemetry.ts": 1,
      "electron/main/ipc/vcs-tristate.ts": 1,
      "electron/main/logger.ts": 2,
      "electron/main/recent-hosts.ts": 4,
      "electron/main/remote.ts": 4,
      "electron/main/window.ts": 4,
      "electron/shared/channels.ts": 4,
      "src/domain/": 1,
      "src/domain/git/cli-token.ts": 4,
      "src/domain/github/auth.ts": 6,
      "src/domain/gitlab/auth.test.ts": 1,
      "src/domain/gitlab/auth.ts": 8,
      "src/domain/tls/system-ca.test.ts": 1,
      "src/domain/tls/system-ca.ts": 5,
      "src/domain/vcs/cli-status.ts": 1,
      "src/domain/vcs/redact.ts": 4,
      "src/errors/index.ts": 2,
      "src/layers/": 2,
      "src/layers/AppLayer.ts": 2,
      "src/layers/GitHubHttpClient.ts": 2,
      "src/layers/GitLabHttpClient.ts": 2,
      "src/layers/MixpanelTelemetry.ts": 1,
      "src/layers/VcsCredentialsLive.ts": 4,
      "src/remote-source.ts": 8,
      "src/services/": 1,
      "src/services/VcsCredentials.ts": 3,
      "test/**": 3,
      "test/fixtures/tls/": 1,
      "test/fixtures/tls/*": 3,
      "test/fixtures/vcs-cli/": 3,
      "test/integration/": 1,
      "test/integration/**": 3,
      "test/integration/tls-custom-ca.test.ts": 3,
      "web/": 1,
      "web/src": 1,
      "web/src/components/mdx/GitAuth/": 1,
      "web/src/components/mdx/GitAuth/GitAuth.tsx": 1,
      "web/src/components/mdx/GitAuth/components/TlsErrorCard.tsx": 1,
    },
  },
  "baseline/baseline.ts": {
    why: "E2E_SPECS and STEP_0_E2E_SPECS name today's 27 e2e specs. No code reads the files they name.",
    until: "the baseline's retirement",
    names: {
      "electron/e2e/agent-access.spec.ts": 1,
      "electron/e2e/command-palette.spec.ts": 1,
      "electron/e2e/concurrent-runs.spec.ts": 1,
      "electron/e2e/custom-ca.spec.ts": 1,
      "electron/e2e/electron.spec.ts": 1,
      "electron/e2e/execution-flow.spec.ts": 1,
      "electron/e2e/files-panel.spec.ts": 1,
      "electron/e2e/find-in-page.spec.ts": 1,
      "electron/e2e/iframe-messaging.spec.ts": 1,
      "electron/e2e/iframe.spec.ts": 1,
      "electron/e2e/kitchen-sink.spec.ts": 1,
      "electron/e2e/long-paths.spec.ts": 1,
      "electron/e2e/runbook-assets.spec.ts": 1,
      "electron/e2e/runbook-scrollbar.spec.ts": 1,
      "electron/e2e/sessions.spec.ts": 1,
      "electron/e2e/system.spec.ts": 1,
      "electron/e2e/theme.spec.ts": 1,
      "electron/e2e/vcs-auth.spec.ts": 1,
      "electron/e2e/watch-mode.spec.ts": 1,
      "web/e2e/admonition.spec.ts": 1,
      "web/e2e/chapters.spec.ts": 1,
      "web/e2e/instruction-mode.spec.ts": 1,
      "web/e2e/prerequisites.spec.ts": 1,
      "web/e2e/resize-runbook.spec.ts": 1,
      "web/e2e/script-env.spec.ts": 1,
      "web/e2e/template-defaults.spec.ts": 1,
      "web/e2e/test-sample-runbooks.spec.ts": 1,
    },
  },
  "baseline/gate/e2eSpecs.ts": {
    why: "The gate's e2e map is keyed by those 27 names: what each old spec tested, and the specs in e2e/ that cover it. It reads only the e2e/ files its credits name.",
    until: "the baseline's retirement",
    names: {
      "electron/e2e/agent-access.spec.ts": 1,
      "electron/e2e/command-palette.spec.ts": 1,
      "electron/e2e/concurrent-runs.spec.ts": 1,
      "electron/e2e/custom-ca.spec.ts": 1,
      "electron/e2e/electron.spec.ts": 1,
      "electron/e2e/execution-flow.spec.ts": 1,
      "electron/e2e/files-panel.spec.ts": 1,
      "electron/e2e/find-in-page.spec.ts": 1,
      "electron/e2e/iframe-messaging.spec.ts": 1,
      "electron/e2e/iframe.spec.ts": 1,
      "electron/e2e/kitchen-sink.spec.ts": 1,
      "electron/e2e/long-paths.spec.ts": 1,
      "electron/e2e/runbook-assets.spec.ts": 1,
      "electron/e2e/runbook-scrollbar.spec.ts": 1,
      "electron/e2e/sessions.spec.ts": 1,
      "electron/e2e/system.spec.ts": 1,
      "electron/e2e/theme.spec.ts": 1,
      "electron/e2e/vcs-auth.spec.ts": 1,
      "electron/e2e/watch-mode.spec.ts": 1,
      "web/e2e/admonition.spec.ts": 1,
      "web/e2e/chapters.spec.ts": 1,
      "web/e2e/instruction-mode.spec.ts": 1,
      "web/e2e/prerequisites.spec.ts": 1,
      "web/e2e/resize-runbook.spec.ts": 1,
      "web/e2e/script-env.spec.ts": 1,
      "web/e2e/template-defaults.spec.ts": 1,
      "web/e2e/test-sample-runbooks.spec.ts": 1,
    },
  },
  "baseline/gate/e2eSpecs.test.ts": {
    why: "Takes two of the map's keys to test the map.",
    until: "the baseline's retirement",
    names: {
      "electron/e2e/command-palette.spec.ts": 1,
      "electron/e2e/custom-ca.spec.ts": 1,
    },
  },
  "baseline/security-tests.ts": {
    why: "Each guard's tests[].file names the old file a listed test came from. The check reads the new tree.",
    until: "the baseline's retirement",
    names: {
      "electron/main/ipc/path-guard.test.ts": 1,
      "electron/main/ipc/session-env.test.ts": 1,
      "electron/main/ipc/session.test.ts": 1,
      "src/domain/boilerplate/flattenInputs.test.ts": 1,
      "src/domain/exec/blockEnv.test.ts": 1,
      "src/domain/exec/executor.test.ts": 1,
      "src/domain/git/env.test.ts": 1,
      "src/domain/git/local-repo.test.ts": 2,
      "src/layers/GitCliClient.test.ts": 1,
      "src/layers/WasmBoilerplate.test.ts": 1,
      "src/path-validation.test.ts": 1,
      "src/remarkLiteralOnly.test.ts": 1,
      "web/src/components/__tests__/MDXContainer.security.test.tsx": 1,
    },
  },
  "baseline/behaviour-changes.ts": {
    why: "CHANGES entries cite the old code whose behaviour the rebuild changes.",
    until: "the baseline's retirement",
    names: {
      "electron/main/recent-hosts.ts": 1,
      "src/domain/exec/authEnv.ts": 1,
      "src/domain/gitlab/auth.ts": 1,
      "web/e2e/test-sample-runbooks.spec.ts": 1,
    },
  },
  "baseline/behaviour-changes/dual-clone.patch": {
    why: "Quotes dual-clone's runbook_test.yml as context, with the line naming the old spec.",
    until: "the baseline's retirement",
    names: {
      "web/e2e/test-sample-runbooks.spec.ts": 1,
    },
  },
  ".more9s/rebuild.md": {
    why: "The rebuild's index: its rows name the old files and specs a port or a gap is about.",
    until: "never: the rebuild's index",
    names: {
      "cli/test/fuzz.ts": 1,
      "electron/e2e/": 1,
      "electron/e2e/agent-access.spec.ts": 1,
      "electron/e2e/sessions.spec.ts": 1,
      "src/": 1,
      "src/domain/registry/executable.ts": 1,
      "src/remarkLiteralOnly.ts": 1,
      "web/e2e/resize-runbook.spec.ts": 1,
    },
  },
}

/** Each reference in `text`, as `line: path`. */
const named = (file: string, text: string): string[] =>
  referencesIn(file, text).map(({ line, path: at }) => `${line}: ${at}`)

describe("referencesIn", () => {
  it("finds an import, a string and a regex, and not a comment", () => {
    const text = [
      'import { a } from "../electron/e2e/main-process.ts"',
      "// electron/main/index.ts",
      "/* src/mdx.ts",
      "   web/src/App.tsx */",
      'const u = "https://example.com/x"; const p = "web/src/App.tsx"',
      "const r = /src\\/mdx\\.ts/",
      "const half = total / 2 / count",
    ].join("\n")
    expect(named("e2e/a.spec.ts", text)).toEqual([
      "1: electron/e2e/main-process.ts",
      "5: web/src/App.tsx",
      "6: src/mdx.ts",
    ])
  })

  it("joins the literals a join( or resolve( call takes in a row, from the file's folder after `..`", () => {
    const text = [
      'const a = path.join(import.meta.dirname, "..", "test", "fixtures", "tls")',
      'const b = path.resolve(ROOT, "web", "public")',
      'const c = path.join(dir, "src", "infra")',
    ].join("\n")
    expect(named("e2e/forge.ts", text)).toEqual(["1: test/fixtures/tls", "2: web/public"])
  })

  it("reads a template's parts, a part after a substitution and a `/` as a path from it", () => {
    const text = "const a = `${ROOT}/web/src/${name}.tsx`\nconst b = `x ${`src/logger.ts`}`"
    expect(named("baseline/a.test.ts", text)).toEqual(["1: web/src/", "2: src/logger.ts"])
  })

  it("counts a path in the old tree's folders, a folder alone, a glob over one, and a folder its tools write", () => {
    const text = [
      '"src/infra"',
      '"web/eu-west-1/2"',
      '"electron/@types/node"',
      '"packages/core/src/engine/protocol.ts"',
      '"src/"',
      '"test/**"',
      '"web/node_modules/react"',
      '"cli/index.ts"',
    ].join("\n")
    expect(named("scripts/a.test.ts", text)).toEqual([
      "5: src/",
      "6: test/**",
      "7: web/node_modules/react",
      "8: cli/index.ts",
    ])
  })

  it("reads a JSON file's plain paths from its own folder, and resolves `..` from it", () => {
    const text = '{ "include": ["src/**/*", "../../web/src/x.ts"] }'
    expect(named("packages/core/tsconfig.json", text)).toEqual(["1: web/src/x.ts"])
    expect(named("tsconfig.json", text)).toEqual(["1: src/**/*"])
  })

  it("reads a tool's config, a TOML file, a runbook and test data from their own folder", () => {
    expect(
      named(
        "packages/core/vitest.config.ts",
        'export default { include: ["src/domain/**/*.test.ts"] }',
      ),
    ).toEqual([])
    expect(named("packages/core/bunfig.toml", 'preload = ["src/test-utils/setup.ts"]')).toEqual([])
    expect(
      named("testdata/sample-runbooks/a/runbook.mdx", "```bash\nmkdir -p web/src\n```"),
    ).toEqual([])
    expect(named("e2e/runbooks/a/check.sh", "cat src/types.ts")).toEqual([])
    expect(
      named("blocks/command/testdata/a/runbook_test.yml", "path: ../../../../web/src/x.ts"),
    ).toEqual(["1: web/src/x.ts"])
  })

  // A plain path in other code is from the repo root, where bun runs the
  // tests, so a made-up one in a test that matches the old tree counts too.
  it("reads a plain path in a test's code from the repo root, a made-up one too", () => {
    expect(named("packages/core/src/a.test.ts", 'const f = "src/services/a.ts"')).toEqual([
      "1: src/services/a.ts",
    ])
  })

  it("reads markdown's code spans, code blocks, link targets and tags, and not its prose or comments", () => {
    const text = [
      "Prose names src/mdx.ts and web/src without code.",
      "A span: `electron/main/index.ts`, and a link: [logo](./web/public/a.svg).",
      '<img alt="x" src="./web/public/b.svg">',
      "<!-- test/fixtures/tls -->",
      "```sh",
      "cd cli/commands",
      "```",
      "[dark]: ./web/public/c.svg",
    ].join("\n")
    expect(named("README.md", text)).toEqual([
      "6: cli/commands",
      "2: electron/main/index.ts",
      "2: web/public/a.svg",
      "8: web/public/c.svg",
      "3: web/public/b.svg",
    ])
  })

  it("reads an .mdx page's import and export lines as code, and its prose not", () => {
    const text = [
      'import Logo from "../../web/src/Logo.tsx"',
      "",
      "The old page lived in web/src/pages.",
      "",
      'export const old = "web/src/pages/old.tsx"',
    ].join("\n")
    expect(named("docs/guide/a.mdx", text)).toEqual([
      "1: web/src/Logo.tsx",
      "5: web/src/pages/old.tsx",
    ])
  })

  it("skips each script kind's `//` and `/* */` comments, and counts its strings", () => {
    for (const file of ["a.ts", "a.tsx", "a.mts", "a.cts", "a.js", "a.jsx", "a.mjs", "a.cjs"])
      expect([file, ...named(file, '// web/src/x\n/* web/src/y */ f("web/src/z")')]).toEqual([
        file,
        "2: web/src/z",
      ])
    for (const file of ["tsconfig.json", "a.jsonc"])
      expect([
        file,
        ...named(file, '{\n  // web/src/x\n  "a": "web/src/z" /* web/src/y */\n}'),
      ]).toEqual([file, "3: web/src/z"])
  })

  it("skips each `#`-commented kind's comments: a `#` that starts a line or follows a space", () => {
    const kinds = [
      "a.yml",
      "a.yaml",
      "a.sh",
      "a.bash",
      "a.py",
      "a.toml",
      "a.hcl",
      "a.tf",
      "justfile",
      "Dockerfile",
      ".gitignore",
      ".vercelignore",
      ".gitattributes",
    ]
    for (const file of kinds)
      expect([
        file,
        ...named(file, "# web/src/x\nweb/src/y # web/src/z\necho a#web/src/w"),
      ]).toEqual([file, "2: web/src/y", "3: web/src/w"])
  })

  it("reads a CSS file but its comments, and any other text file but its HTML comments, by line", () => {
    const css = '/* web/src/a.css\n */\n@import "web/src/b.css";'
    expect(named("packages/ui/a.css", css)).toEqual(["3: web/src/b.css"])
    const notes = "<!-- web/src/a\n-->\n\nsee web/src/c"
    expect(named("NOTES.txt", notes)).toEqual(["4: web/src/c"])
  })

  it("counts a path that starts a word, not one inside a name, a path or a substitution", () => {
    const inside = [
      "xsrc/types.ts",
      "a.src/types.ts",
      "@web/src/x",
      "my-web/src/x",
      "a/web/src/x",
      "a\\web/src/x",
      "~web/src/x",
      "$src/types.ts",
    ]
    expect(named("NOTES.txt", inside.join("\n"))).toEqual([])
    expect(named("NOTES.txt", "(web/src/x) =web/src/y")).toEqual(["1: web/src/x", "1: web/src/y"])
  })

  it("leaves a sentence's full stop off a path", () => {
    expect(named("a.yml", "run: echo see web/src/x.ts.")).toEqual(["1: web/src/x.ts"])
  })

  it("counts a folder named alone after cd, pushd, working-directory:, --cwd or -C, and not elsewhere", () => {
    const text = [
      "cd web && vitest run",
      "pushd electron",
      "    working-directory: web",
      "bun --cwd web test; bun --cwd=cli x",
      "git -C test status",
      "name: Run web unit tests in src",
      "cd webpack; cd web-app; cd web.d",
    ].join("\n")
    expect(named("justfile", text)).toEqual([
      "1: web",
      "2: electron",
      "3: web",
      "4: web",
      "4: cli",
      "5: test",
    ])
    const scripts = '{ "test": "bun test", "test:web": "cd web && vitest run" }'
    expect(named("package.json", scripts)).toEqual(["1: web"])
  })

  it("counts a folder named alone after a substitution naming the working directory, and a deeper path after any", () => {
    const text = [
      "cp a $GITHUB_WORKSPACE/web",
      "cp a ${GITHUB_WORKSPACE}/cli; ls $PWD/src $(pwd)/test",
      "path: ${{ github.workspace }}/electron",
      "ls $HOME/web ${{ runner.temp }}/web/src/x",
    ].join("\n")
    expect(named(".github/workflows/test.yml", text)).toEqual([
      "1: web",
      "2: cli",
      "2: src",
      "2: test",
      "3: electron",
      "4: web/src/x",
    ])
  })

  it("counts a folder named alone where code joins it to the repo root or the script's folder", () => {
    const text = [
      'const a = path.join(cwd, "web")',
      'const b = path.join(tmp, "src")',
      'const c = path.join(import.meta.dirname, "..", "src")',
      "const d = `${ROOT}/cli`",
      "const e = `${import.meta.dirname}/../test`",
      "const f = `${tmp}/web`",
      'const g = path.join(process.cwd(), "electron", "main")',
      'const h = path.resolve(ROOT, "web/src")',
    ].join("\n")
    expect(named("scripts/a.ts", text).sort()).toEqual([
      "1: web",
      "3: src",
      "4: cli",
      "5: test",
      "7: electron/main",
      "8: web/src",
    ])
    expect(named("vite.config.ts", 'root: path.resolve(__dirname, "web")')).toEqual(["1: web"])
    const references = '{ "references": [{ "path": "../../web" }, { "path": "../platform-node" }] }'
    expect(named("packages/core/tsconfig.json", references)).toEqual(["1: web"])
  })

  it("reads a workflow's, a shell script's and the justfile's `./` and `../` from the repo root, where they run", () => {
    expect(named(".github/workflows/ci.yml", "run: cat ./web/src/x ../web/src/y")).toEqual([
      "1: web/src/x",
    ])
    expect(named("scripts/a.sh", "cat ./web/src/x")).toEqual(["1: web/src/x"])
    expect(named("justfile", "look:\n    cat ./web/src/x")).toEqual(["2: web/src/x"])
    expect(named("e2e/look/run.sh", "cat ../../web/src/x")).toEqual([])
  })

  it("reads a `#`-commented file up to its comments", () => {
    const text = [
      "path: |",
      "  web/test-results/ # electron/main",
      "# src/mdx.ts",
      'run: echo "#web/src" ${{ github.workspace }}/electron/e2e/x',
    ].join("\n")
    expect(named(".github/workflows/test.yml", text)).toEqual([
      "2: web/test-results/",
      "4: web/src",
      "4: electron/e2e/x",
    ])
  })
})

describe("unpinned", () => {
  const at = (line: number, pathNamed: string): Reference => ({ line, path: pathNamed })
  const found = new Map([
    ["justfile", [at(55, "cli/index.ts"), at(281, "web"), at(300, "cli/index.ts")]],
    ["README.md", [at(5, "web/public/a.svg")]],
  ])

  it("passes a file that names each pinned path as many times as pinned", () => {
    expect(
      unpinned(found, {
        justfile: { "cli/index.ts": 2, web: 1 },
        "README.md": { "web/public/a.svg": 1 },
      }),
    ).toEqual([])
  })

  it("fails a pin in a file that names nothing, or that no longer exists", () => {
    expect(unpinned(new Map(), { gone: { web: 1 } })).toEqual(["gone: web named 0, pinned 1"])
  })

  it("fails a reference no pin holds, in a file with pins or without, and a pin no reference fills", () => {
    expect(unpinned(found, { justfile: { "cli/index.ts": 1, "src/mdx.ts": 1 } })).toEqual([
      "README.md: web/public/a.svg named 1 (line 5), pinned 0",
      "justfile: cli/index.ts named 2 (line 55, 300), pinned 1",
      "justfile: src/mdx.ts named 0, pinned 1",
      "justfile: web named 1 (line 281), pinned 0",
    ])
  })
})

describe("the old tree", () => {
  // Compares OLD_TREE with the old tree while it is there.
  it("is what OLD_TREE holds: each folder's tracked entries", () => {
    const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", ...Object.keys(OLD_TREE)], {
      cwd: REPO,
    })
    const held = new Map<string, Set<string>>()
    for (const file of listed.stdout.toString().split("\0").filter(Boolean)) {
      const [top = "", next = ""] = file.split("/")
      held.set(top, (held.get(top) ?? new Set()).add(next))
    }
    expect(
      Object.fromEntries(Array.from(held, ([top, entries]) => [top, [...entries].sort()])),
    ).toEqual(
      Object.fromEntries(
        Object.entries(OLD_TREE).map(([top, entries]) => [top, [...entries].sort()]),
      ),
    )
  })

  it("is named by no file outside it but as ALLOWED pins: move a new reference off it, and drop the pin of one removed", () => {
    const found = new Map(
      trackedText(REPO)
        .filter(([file]) => file !== SELF && !Object.hasOwn(OLD_TREE, file.split("/")[0] ?? ""))
        .map(([file, text]) => [file, referencesIn(file, text)] as const)
        .filter(([, references]) => references.length > 0),
    )
    const pinned = Object.fromEntries(
      Object.entries(ALLOWED).map(([file, { names }]) => [file, names]),
    )
    expect(unpinned(found, pinned)).toEqual([])
  })
})
