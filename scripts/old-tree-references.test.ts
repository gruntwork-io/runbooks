import { describe, expect, it } from "bun:test"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { OLD_TREE, referencesIn } from "./old-tree-references.ts"

const REPO = path.resolve(import.meta.dirname, "..")

/** The 6.5 PR that removes a file's last reference to the old tree, and with it the file's entry. */
type RemovedBy =
  | "6.5 PR2, build and CI"
  | "6.5 PR3, the deletion"
  | "6.5 PR4, docs"
  | "none: the baseline's record of today's app"
  | "none: this check, which names the old tree to test its scan"
  | "none: the rebuild's index, which records what was done"

interface Allowed {
  /** Why the file names the old tree. */
  readonly why: string
  readonly until: RemovedBy
}

/** The files that may name the old tree until `until`, and why. The list only shrinks. */
const ALLOWED: Readonly<Record<string, Allowed>> = {
  ".github/workflows/test.yml": {
    why: "The old app's e2e job uploads its results from web/test-results/ and electron/e2e/test-results/.",
    until: "6.5 PR2, build and CI",
  },
  "components.json": {
    why: "shadcn's config, which writes UI components into web/.",
    until: "6.5 PR2, build and CI",
  },
  "e2e/look/look.ts": {
    why: "The look harness compares today's app with the rebuild through web/e2e/fixtures.ts.",
    until: "6.5 PR2, build and CI",
  },
  "electron.vite.config.ts": {
    why: "Builds the old app from electron/ and web/.",
    until: "6.5 PR2, build and CI",
  },
  justfile: {
    why: "The old app's recipes: build, test-web, test-e2e-run and the like.",
    until: "6.5 PR2, build and CI",
  },
  "package.json": {
    why: "The old app's scripts, and bun test's ignores for web/ and test/.",
    until: "6.5 PR2, build and CI",
  },
  "playwright.config.ts": {
    why: "The old app's Playwright config, over electron/e2e.",
    until: "6.5 PR2, build and CI",
  },
  "scripts/no-nested-node-modules.ts": {
    why: "Refuses a web/node_modules or cli/node_modules, which only the old tree's folders hold; package.json's scripts, the justfile and the old configs call it.",
    until: "6.5 PR2, build and CI",
  },
  "scripts/no-nested-node-modules.test.ts": {
    why: "Tests scripts/no-nested-node-modules.ts.",
    until: "6.5 PR2, build and CI",
  },
  "tsconfig.e2e.json": {
    why: "Includes electron/e2e/** and test/**, the old e2e specs and integration suites.",
    until: "6.5 PR2, build and CI",
  },
  "tsconfig.json": {
    why: "References the old tree's projects, and maps shadcn's @/ to web/src.",
    until: "6.5 PR2, build and CI",
  },
  "tsconfig.main.json": {
    why: "The old app's main process project.",
    until: "6.5 PR2, build and CI",
  },
  "tsconfig.preload.json": {
    why: "The old app's preload project.",
    until: "6.5 PR2, build and CI",
  },
  "tsconfig.src.json": {
    why: "The project of the old tree's src/ and cli/.",
    until: "6.5 PR2, build and CI",
  },
  "vitest.config.ts": {
    why: "Runs the old renderer's unit tests (web/vitest.config.ts).",
    until: "6.5 PR2, build and CI",
  },
  "vitest.integration.config.ts": {
    why: "Runs the old tree's integration suites in test/integration/.",
    until: "6.5 PR2, build and CI",
  },
  ".gitattributes": {
    why: "Keeps electron/main/cli-launcher/* LF in every checkout while the files are there.",
    until: "6.5 PR3, the deletion",
  },
  ".oxfmtrc.json": {
    why: "Keeps the format check off test/fixtures/ and web/src/css/github-markdown.css while they are there.",
    until: "6.5 PR3, the deletion",
  },
  ".oxlintrc.json": {
    why: "The old tree's lint overrides. PR2 swaps them for an ignore of the old tree, which the deletion drops.",
    until: "6.5 PR3, the deletion",
  },
  "knip.json": {
    why: "The old tree's entries, project globs and test configs. PR2 swaps them for an ignore of the old tree, which the deletion drops.",
    until: "6.5 PR3, the deletion",
  },
  "AGENTS.md": {
    why: "Describes the old tree's layout and commands.",
    until: "6.5 PR4, docs",
  },
  "docs/src/content/docs/development/workflow.md": {
    why: "The docs' development page describes the old app's layout and recipes.",
    until: "6.5 PR4, docs",
  },
  "vcs-auth-v2-design.md": {
    why: "The old app's design notes for its VCS sign-in (#182, #219), on electron/, src/ and web/.",
    until: "6.5 PR4, docs",
  },
  "baseline/baseline.ts": {
    why: "E2E_SPECS and STEP_0_E2E_SPECS name today's 27 e2e specs. No code reads the files they name.",
    until: "none: the baseline's record of today's app",
  },
  "baseline/gate/e2eSpecs.ts": {
    why: "The gate's e2e map is keyed by those 27 names: what each old spec tested, and the specs in e2e/ that cover it. It reads only the e2e/ files its credits name.",
    until: "none: the baseline's record of today's app",
  },
  "baseline/gate/e2eSpecs.test.ts": {
    why: "Takes two of the map's keys to test the map.",
    until: "none: the baseline's record of today's app",
  },
  "baseline/security-tests.ts": {
    why: "Each guard's tests[].file names the old file a listed test came from. The check reads the new tree.",
    until: "none: the baseline's record of today's app",
  },
  "baseline/behaviour-changes.ts": {
    why: "CHANGES entries cite the old code whose behaviour the rebuild changes.",
    until: "none: the baseline's record of today's app",
  },
  "baseline/behaviour-changes/dual-clone.patch": {
    why: "Quotes dual-clone's runbook_test.yml as context, with the line naming the old spec.",
    until: "none: the baseline's record of today's app",
  },
  ".more9s/rebuild.md": {
    why: "The rebuild's index: its rows name the old files and specs a port or a gap is about.",
    until: "none: the rebuild's index, which records what was done",
  },
  "scripts/old-tree-references.test.ts": {
    why: "This file: the entries above and the scan's tests name paths in the old tree.",
    until: "none: this check, which names the old tree to test its scan",
  },
  "testdata/sample-runbooks/dual-clone/runbook_test.yml": {
    why: "A test's description names the old spec its UI test came from. dual-clone.patch quotes the line as context, so a change to it breaks the patch.",
    until: "none: the baseline's record of today's app",
  },
}

const isBinary = (bytes: Buffer): boolean => bytes.subarray(0, 8000).includes(0)

/** Each tracked text file outside the old tree, with its text. */
function trackedOutsideOldTree(): Array<readonly [string, string]> {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: REPO })
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed in ${REPO}`)
  return listed.stdout
    .toString()
    .split("\0")
    .filter((file) => file !== "")
    .filter((file) => !Object.hasOwn(OLD_TREE, file.split("/")[0] ?? ""))
    .filter((file) => statSync(path.join(REPO, file)).isFile())
    .flatMap((file) => {
      const bytes = readFileSync(path.join(REPO, file))
      return isBinary(bytes) ? [] : [[file, bytes.toString("utf8")] as const]
    })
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

  it("reads markdown's code spans, code blocks, link targets and tags, and not its prose or comments", () => {
    const text = [
      "Prose names src/mdx.ts and web/src without code.",
      "A span: `electron/main/index.ts`, and a link: [logo](./web/public/a.svg).",
      '<img alt="x" src="./web/public/b.svg">',
      "<!-- test/fixtures/tls -->",
      "```sh",
      "cd cli/commands",
      "```",
    ].join("\n")
    expect(named("README.md", text)).toEqual([
      "6: cli/commands",
      "2: electron/main/index.ts",
      "2: web/public/a.svg",
      "3: web/public/b.svg",
    ])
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

describe("the old tree", () => {
  // Compares OLD_TREE with the old tree while it is there; 6.5 PR3 deletes
  // the tree and this case with it, and old-tree-gone.test.ts takes over.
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

  const references = trackedOutsideOldTree().flatMap(([file, text]) =>
    named(file, text).map((at) => ({ file, at })),
  )

  it("is named by no file outside it but those ALLOWED lists: move each of these off it", () => {
    const unlisted = references.filter(({ file }) => !Object.hasOwn(ALLOWED, file))
    expect(unlisted.map(({ file, at }) => `${file}:${at}`)).toEqual([])
  })

  it("is still named by each file ALLOWED lists: remove the entry of a file that no longer names it", () => {
    const naming = new Set(references.map(({ file }) => file))
    expect(Object.keys(ALLOWED).filter((file) => !naming.has(file))).toEqual([])
  })
})
