/**
 * AGENTS.md names only what is there. In its code (inline code and code
 * blocks), each repository path is a file or folder from the repository's
 * root, and each `just <recipe>` is a recipe the justfile has, as just itself
 * lists them (`just --summary`).
 *
 * A word of code is a path when it holds a `/` or is a file name with an
 * extension `FILE_NAME` knows. A `<name>` part stands for any one name, and
 * the path must then match at least one; a trailing `/...` is the CLI's
 * "every runbook under", and is dropped. Not paths: a relative module
 * specifier (`./`, `../`), which names a file from the file that imports it;
 * a package specifier (`@`); and a word holding `:`, `=`, `$`, `{` or `}`,
 * such as a URL, `node:path`, an assignment or a template.
 */
import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "..")

/** A file name with no folder: a stem, then an extension of the repository's files. */
const FILE_NAME =
  /^[\w.-]*[\w-]\.(?:ts|tsx|js|mjs|cjs|json|jsonc|md|mdx|yml|yaml|toml|lock|patch|sh|css|html)$/u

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
  return bare
    .replace(/\/\.\.\.$/u, "")
    .replace(/\/$/u, "")
    .replaceAll(/<[^>/]+>/gu, "*")
}

/** Whether `pattern`, a path from `root` or a glob, names a file or folder there. */
function existsIn(root: string, pattern: string): boolean {
  if (!pattern.includes("*")) return existsSync(path.join(root, pattern))
  return new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: false }).next().done === false
}

/** Each problem with `markdown`: a path that is not under `root`, or a recipe not in `recipes`. */
function problemsOf(
  markdown: string,
  root: string,
  recipes: ReadonlySet<string>,
): ReadonlyArray<string> {
  const problems = new Set<string>()
  for (const code of codeOf(markdown)) {
    for (const [, recipe = ""] of code.matchAll(/(?:^|[\s;&|(])just\s+([A-Za-z_][\w-]*)/gu))
      if (!recipes.has(recipe))
        problems.add(`\`just ${recipe}\`: the justfile has no recipe ${recipe} (\`just --list\`)`)
    for (const word of code.split(/\s+/u)) {
      const named = pathOf(word)
      if (named !== undefined && !existsIn(root, named))
        problems.add(
          `\`${word}\`: no file or folder ${named} from the repository's root. Write a path from the root, with <name> for a part that varies.`,
        )
    }
  }
  return [...problems]
}

/** The justfile's recipes, as just lists them. */
function recipesOf(root: string): ReadonlySet<string> {
  const listed = Bun.spawnSync(["just", "--justfile", path.join(root, "justfile"), "--summary"], {
    cwd: root,
  })
  if (listed.exitCode !== 0) throw new Error(`just --summary failed: ${listed.stderr.toString()}`)
  return new Set(listed.stdout.toString().trim().split(/\s+/u))
}

describe("AGENTS.md", () => {
  it("names only paths that exist and recipes the justfile has", () => {
    const agents = readFileSync(path.join(ROOT, "AGENTS.md"), "utf8")
    expect(problemsOf(agents, ROOT, recipesOf(ROOT))).toEqual([])
  })
})

describe("problemsOf", () => {
  const recipes = new Set(["lint", "gate-fixtures"])
  const problems = (markdown: string) => problemsOf(markdown, ROOT, recipes)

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
