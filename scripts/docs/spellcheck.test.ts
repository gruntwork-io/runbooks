/**
 * The docs spellcheck runs two ways: CI's `just test-docs` runs
 * docs/package.json's "spellcheck" script, and the pre-commit hook runs the
 * same cspell with `bunx`, with no `bun install` in docs/. Both check the
 * files docs/cspell.json's "files" globs name. These tests hold the two the
 * same, the globs to every docs page, and the hook's trigger to every file
 * the globs name.
 */
import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Glob } from "bun"
import { Schema } from "effect"
import { parse } from "yaml"

const ROOT = path.join(import.meta.dir, "..", "..")
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8")

const PreCommit = Schema.Struct({
  repos: Schema.Array(
    Schema.Struct({
      hooks: Schema.Array(
        Schema.Struct({ id: Schema.String, entry: Schema.String, files: Schema.String }),
      ),
    }),
  ),
})
const DocsPackage = Schema.Struct({
  scripts: Schema.Struct({ spellcheck: Schema.String }),
  devDependencies: Schema.Struct({ cspell: Schema.String }),
})
const CSpellConfig = Schema.Struct({ files: Schema.optionalKey(Schema.Array(Schema.String)) })

const hook = Schema.decodeUnknownSync(PreCommit)(parse(read(".pre-commit-config.yaml")))
  .repos.flatMap((repo) => repo.hooks)
  .find((each) => each.id === "docs-spellcheck")
if (hook === undefined) throw new Error(".pre-commit-config.yaml has no docs-spellcheck hook")
const docsPackage = Schema.decodeUnknownSync(DocsPackage)(JSON.parse(read("docs/package.json")))
const cspellConfig = Schema.decodeUnknownSync(CSpellConfig)(JSON.parse(read("docs/cspell.json")))

/** The files `glob` names from `cwd`, relative to the repository. */
function filesOf(glob: string, cwd: string): string[] {
  const up = glob.match(/^(?:\.\.\/)*/u)?.[0] ?? ""
  const base = path.join(cwd, up)
  return [...new Glob(glob.slice(up.length)).scanSync({ cwd: base })].map((file) =>
    path.relative(ROOT, path.join(base, file)).split(path.sep).join("/"),
  )
}

const checked = (cspellConfig.files ?? []).flatMap((glob) => filesOf(glob, path.join(ROOT, "docs")))

describe("the docs spellcheck", () => {
  it("runs in the pre-commit hook as docs/package.json's script does, at its cspell version", () => {
    const args = docsPackage.scripts.spellcheck.replace(/^cspell/u, "")
    expect(hook.entry).toBe(
      `bash -c 'cd docs && bunx --bun cspell@${docsPackage.devDependencies.cspell}${args}'`,
    )
  })

  it("checks the files docs/cspell.json names: the site's pages and each block's", () => {
    // A file named on cspell's command line replaces the config's "files"
    expect(docsPackage.scripts.spellcheck.split(" ").filter((arg) => !arg.startsWith("-"))).toEqual(
      ["cspell"],
    )
    const pages = [
      ...filesOf("docs/src/content/**/*.{md,mdx}", ROOT),
      ...filesOf("blocks/*/docs.mdx", ROOT),
    ]
    expect(pages.filter((page) => !checked.includes(page))).toEqual([])
  })

  it("runs in the pre-commit hook when a file it checks changes", () => {
    const trigger = new RegExp(hook.files, "u")
    expect(checked.filter((file) => !trigger.test(file))).toEqual([])
  })
})
