/**
 * AGENTS.md names only what is there. In its code (inline code and code
 * blocks):
 *
 * - each repository path is a file or folder from the repository's root,
 *   unless git ignores it: what a fetch or a build makes (`node_modules/`,
 *   `resources/bin/`) one checkout has and another lacks;
 * - each `just <recipe>` is a recipe the justfile has, private ones too
 *   (`_electron-binary`), as just itself dumps them;
 * - each code span that is one word in kebab case is a lint rule or plugin
 *   .oxlintrc.json turns on (a rule of scripts/oxlint-plugin.ts is on there
 *   as `runbooks/<rule>`), or a package package.json names. A rule defined
 *   but not on enforces nothing, so it does not count. The packages are
 *   there because the file names the SDKs a lint rule bans, some in kebab
 *   case.
 *
 * A word of code is a path when it holds a `/` or is a file name with an
 * extension `FILE_NAME` knows. A `<name>` part stands for any one name, and
 * the path must then match at least one. Trailing punctuation goes, so the
 * CLI's trailing `/...` ("every runbook under") leaves its folder. A
 * trailing `/` stays, and names a folder. Not paths: a relative module
 * specifier (`./`, `../`), which names a file from the file that imports
 * it; a package specifier (`@`); and a word holding `:`, `=`, `$`, `{` or
 * `}`, such as a URL, `node:path`, an assignment or a template.
 *
 * README.md, the docs pages (the site's and each block's `docs.mdx`) and
 * the skills (each .md file under `.claude/skills/`, a skill's supporting
 * files as well as its SKILL.md) name only recipes the justfile has, by the
 * same rule. Their paths are not checked: a page's are often a runbook's or
 * a reader's, and a skill's code holds git refs and branch names
 * (`origin/main...HEAD`) a path check would take for paths.
 * The rule reads all code, so English in code that reads as `just <word>`
 * (`just in time`, `echo just kidding`) fails it: rephrase it.
 */
import { describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "..")

/** A file name with no folder: a stem, then an extension of the repository's files. */
const FILE_NAME =
  /^[\w.-]*[\w-]\.(?:ts|tsx|js|mjs|cjs|json|jsonc|md|mdx|yml|yaml|toml|lock|patch|sh|css|html)$/u

/** A code span that is one word in kebab case: a lint rule's name, or a package's. */
const KEBAB = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/u

/** Each piece of code in `markdown`: each inline code span, and each line of a code block. */
function codeOf(markdown: string): ReadonlyArray<string> {
  const code: string[] = []
  let inBlock = false
  for (const line of markdown.split("\n")) {
    if (/^\s*(?:```|~~~)/u.test(line)) inBlock = !inBlock
    else if (inBlock) code.push(line)
    else for (const [, span = ""] of line.matchAll(/`([^`\n]+)`/gu)) code.push(span)
  }
  return code
}

/** The repository path `word` names, as a glob when a part is a `<name>`, or undefined if it names none. */
function pathOf(word: string): string | undefined {
  const bare = word.replace(/^[("'[]+|[)"',.;:\]]+$/gu, "")
  if (/^(?:\.\.?\/|@|\/|-)/u.test(bare) || /[:=${}]/u.test(bare)) return undefined
  if (!bare.includes("/") && !FILE_NAME.test(bare)) return undefined
  return bare.replaceAll(/<[^>/]+>/gu, "*")
}

/** Whether `pattern`, a path from `root` or a glob, names a file or folder there; a folder if it ends in `/`. */
function existsIn(root: string, pattern: string): boolean {
  if (!pattern.includes("*")) return existsSync(path.join(root, pattern))
  const folder = pattern.endsWith("/")
  for (const found of new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: false }))
    if (!folder || statSync(path.join(root, found)).isDirectory()) return true
  return false
}

/** Whether git ignores `file`, a path from `root`. */
const ignoredIn = (root: string, file: string) =>
  Bun.spawnSync(["git", "check-ignore", "-q", file], { cwd: root }).exitCode === 0

/** Each `just <recipe>` in `code`, one piece of code, whose recipe is not in `recipes`. */
const recipeProblemsOf = (code: string, recipes: ReadonlySet<string>): ReadonlyArray<string> =>
  Array.from(code.matchAll(/(?:^|[\s;&|(])just\s+([A-Za-z_][\w-]*)/gu), ([, recipe = ""]) => recipe)
    .filter((recipe) => !recipes.has(recipe))
    .map(
      (recipe) =>
        `\`just ${recipe}\`: the justfile has no recipe ${recipe} (\`just --list\`); English in code that reads as \`just <word>\` fails too: rephrase it`,
    )

/**
 * Each problem with `markdown`: a path that is not under `root` and git does
 * not ignore, a recipe not in `recipes`, or a kebab-case word not in `names`.
 */
function problemsOf(
  markdown: string,
  root: string,
  recipes: ReadonlySet<string>,
  names: ReadonlySet<string>,
): ReadonlyArray<string> {
  const problems = new Set<string>()
  for (const code of codeOf(markdown)) {
    if (KEBAB.test(code) && !names.has(code))
      problems.add(
        `\`${code}\`: no lint rule or plugin .oxlintrc.json turns on, and no package package.json names`,
      )
    for (const problem of recipeProblemsOf(code, recipes)) problems.add(problem)
    for (const word of code.split(/\s+/u)) {
      const named = pathOf(word)
      if (named !== undefined && !existsIn(root, named) && !ignoredIn(root, named))
        problems.add(
          `\`${word}\`: no file or folder ${named} from the repository's root. Write a path from the root, with <name> for a part that varies.`,
        )
    }
  }
  return [...problems]
}

/** The justfile's recipes, private ones too, as just dumps them. `just --summary` leaves out the private. */
function recipesOf(root: string): ReadonlySet<string> {
  const dumped = Bun.spawnSync(
    ["just", "--justfile", path.join(root, "justfile"), "--dump", "--dump-format", "json"],
    { cwd: root },
  )
  if (dumped.exitCode !== 0) throw new Error(`just --dump failed: ${dumped.stderr.toString()}`)
  const { recipes } = JSON.parse(dumped.stdout.toString()) as {
    readonly recipes: Readonly<Record<string, unknown>>
  }
  return new Set(Object.keys(recipes))
}

/** README.md, every docs page (the site's, and each block's `docs.mdx`), and each .md file under `.claude/skills/`. */
function docsOf(root: string): ReadonlyArray<string> {
  const pages = (pattern: string) => [...new Bun.Glob(pattern).scanSync({ cwd: root })]
  return [
    "README.md",
    ...pages("docs/src/content/docs/**/*.{md,mdx}"),
    ...pages("blocks/*/docs.mdx"),
    ...pages(".claude/skills/**/*.md"),
  ].sort()
}

interface Oxlintrc {
  readonly rules?: Readonly<Record<string, unknown>>
  readonly overrides?: ReadonlyArray<{ readonly rules?: Readonly<Record<string, unknown>> }>
}

/**
 * The names a kebab-case word may be: each part of each rule key of
 * `root`'s .oxlintrc.json, which names the rule and, before a `/`, its
 * plugin (`runbooks/no-throw-in-blocks`), and each package its package.json
 * names.
 */
function namesOf(root: string): ReadonlySet<string> {
  const read = (file: string): unknown => JSON.parse(readFileSync(path.join(root, file), "utf8"))
  const lint = read(".oxlintrc.json") as Oxlintrc
  const packages = read("package.json") as Readonly<
    Record<"dependencies" | "devDependencies", Readonly<Record<string, string>> | undefined>
  >
  const keys = [lint.rules, ...(lint.overrides ?? []).map(({ rules }) => rules)].flatMap((rules) =>
    Object.keys(rules ?? {}),
  )
  return new Set([
    ...keys.flatMap((key) => key.split("/")),
    ...Object.keys(packages.dependencies ?? {}),
    ...Object.keys(packages.devDependencies ?? {}),
  ])
}

describe("AGENTS.md", () => {
  it("names only paths that exist, recipes the justfile has, and lint rules there are", () => {
    const agents = readFileSync(path.join(ROOT, "AGENTS.md"), "utf8")
    expect(problemsOf(agents, ROOT, recipesOf(ROOT), namesOf(ROOT))).toEqual([])
  })
})

describe("README.md, the docs pages and the skills", () => {
  it("name only recipes the justfile has", () => {
    const recipes = recipesOf(ROOT)
    const pages = docsOf(ROOT)
    expect(pages).toContain("README.md")
    expect(pages).toContain("docs/src/content/docs/development/workflow.md")
    expect(pages).toContain("blocks/command/docs.mdx")
    expect(pages).toContain(".claude/skills/new-block/SKILL.md")
    const problems = pages.flatMap((page) =>
      codeOf(readFileSync(path.join(ROOT, page), "utf8")).flatMap((code) =>
        recipeProblemsOf(code, recipes).map((problem) => `${page}: ${problem}`),
      ),
    )
    expect(problems).toEqual([])
  })
})

describe("docsOf", () => {
  it("reads each .md file under .claude/skills, whatever its name or folder, and no other file there", () => {
    const root = mkdtempSync(path.join(tmpdir(), "agents-md-"))
    try {
      for (const file of [
        ".claude/skills/one/SKILL.md",
        ".claude/skills/one/notes.md",
        ".claude/skills/one/more/deep.md",
        ".claude/skills/one/script.ts",
      ]) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
        writeFileSync(path.join(root, file), "")
      }
      expect(docsOf(root).filter((page) => page.startsWith(".claude/"))).toEqual([
        ".claude/skills/one/SKILL.md",
        ".claude/skills/one/more/deep.md",
        ".claude/skills/one/notes.md",
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("recipesOf", () => {
  it("has the private recipes, which run though `just --list` leaves them out", () => {
    const recipes = recipesOf(ROOT)
    expect(recipes.has("_electron-binary")).toBe(true)
    expect(recipes.has("test-unit")).toBe(true)
    expect(recipes.has("test-backend")).toBe(false)
  })
})

describe("namesOf", () => {
  it("knows each rule and plugin .oxlintrc.json turns on, and each package", () => {
    const names = namesOf(ROOT)
    const known = [
      "no-throw-in-blocks",
      "no-restricted-imports",
      "react-compiler",
      "runbooks",
      "chokidar",
      "canvas-confetti",
    ]
    expect(known.filter((name) => !names.has(name))).toEqual([])
    expect(names.has("no-thrw-in-blocks")).toBe(false)
  })
})

describe("problemsOf", () => {
  const recipes = new Set(["lint", "gate-fixtures"])
  const names = new Set(["no-throw-in-blocks", "react-compiler", "google-auth-library"])
  const problems = (markdown: string) => problemsOf(markdown, ROOT, recipes, names)

  it("takes a path or recipe that is there, in inline code or a code block", () => {
    expect(
      problems(
        [
          "The registry is `blocks/index.ts`; the config is `.oxlintrc.json` (`justfile` too).",
          "```bash",
          "just lint",
          "just gate-fixtures testdata/feature-demos/admonition",
          "bun packages/cli/src/main.ts test blocks/command/testdata/...",
          "```",
        ].join("\n"),
      ),
    ).toEqual([])
  })

  it("names a path that is not there, in inline code or a code block", () => {
    const found = problems(
      ["See `blocks/nope/block.ts`.", "```", "bun test scripts/nope.test.ts", "```"].join("\n"),
    )
    expect(found).toHaveLength(2)
    expect(found[0]).toContain("blocks/nope/block.ts")
    expect(found[1]).toContain("scripts/nope.test.ts")
  })

  it("names a file name with no folder that is not at the root", () => {
    expect(problems("Each folder holds `block.ts`.")).toHaveLength(1)
    expect(problems("The lock is `bun.lock`.")).toEqual([])
  })

  it("takes a <name> part as any one name, and names a path no name fills", () => {
    expect(problems("`blocks/<name>/testdata/<case>/runbook_test.yml`")).toEqual([])
    const found = problems("`blocks/<name>/nope.ts`")
    expect(found).toHaveLength(1)
    expect(found[0]).toContain("blocks/*/nope.ts")
  })

  it("names a recipe the justfile lacks, in inline code or a code block", () => {
    const found = problems(
      ["Run `just nope`.", "```", "just lint && just gone x", "```"].join("\n"),
    )
    expect(found).toHaveLength(2)
    expect(found[0]).toContain("just nope")
    expect(found[1]).toContain("just gone")
  })

  it("takes a folder, and a <name> glob that matches only folders", () => {
    expect(
      problems(
        "`blocks/command/`, `blocks/<name>/testdata`, `blocks/<name>/testdata/`, `blocks/command/testdata/...`",
      ),
    ).toEqual([])
  })

  it("names a file written as a folder, with a trailing /", () => {
    expect(problems("`justfile/`")).toHaveLength(1)
    expect(problems("`blocks/<name>/docs.mdx/`")).toHaveLength(1)
    expect(problems("`blocks/<name>/docs.mdx`")).toEqual([])
  })

  it("passes a path git ignores, which one checkout has and another lacks", () => {
    expect(problems("`node_modules/nope/AGENTS.md`, `resources/bin/nope`")).toEqual([])
    expect(problems("`resources/nope`")).toHaveLength(1)
  })

  it("names a kebab-case word that is no lint rule, lint plugin or package", () => {
    expect(
      problems(
        "Lint rule `no-throw-in-blocks`, the `react-compiler` rules, `google-auth-library`.",
      ),
    ).toEqual([])
    const found = problems("Lint rule `no-thrw-in-blocks`.")
    expect(found).toHaveLength(1)
    expect(found[0]).toContain("no-thrw-in-blocks")
  })

  it("reads no prose, and no word of code that is not a repository path", () => {
    expect(
      problems(
        [
          "It does just nope/thing in prose.",
          '`export { toy as Toy } from "./toy/block.ts"`',
          "`@runbooks/blocks-core/contract`, `node:fs/promises`, `https://example.com/a/b`",
          "`RUNBOOKS_FAKE_CREDENTIALS=1`, `{{ .outputs.id.key }}`, `.tsx`, `Effect.runFork`",
          '`<Toy id="hello" />`, `just --list`',
        ].join("\n"),
      ),
    ).toEqual([])
  })
})
