import { describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { parseSync } from "oxc-parser"
import { trackedText } from "./tracked-text.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")

const EXTENSIONS = "ts|tsx|js|mjs|cjs|json|jsonc|md|mdx|yml|yaml|toml|sh|css|html"
const PATH_IN_COMMENT = new RegExp(
  `(?<![\\w@/:-])((?:\\.{1,2}/)?(?:[\\w.-]+/)+[\\w.-]*[\\w-]\\.(?:${EXTENSIONS}))(?![\\w/-])`,
  "gu",
)
const TEST_FILE = /(?:\.test\.tsx?$|^e2e\/|\/test-utils\/|\/integration\/)/u
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/u

const ignoredIn = (root: string, file: string) =>
  Bun.spawnSync(["git", "check-ignore", "-q", file], { cwd: root }).exitCode === 0

/** Each path a comment of `source` names, in `file`, that is neither from the root, nor beside `file`, nor beside a folder above it. */
function missingPaths(
  file: string,
  source: string,
  exists: (relative: string) => boolean,
): ReadonlyArray<string> {
  const missing: string[] = []
  for (const comment of parseSync(file, source).comments) {
    for (const [, named = ""] of comment.value
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gu, "")
      .matchAll(PATH_IN_COMMENT)) {
      if (/[*<>${}]/u.test(named)) continue
      const line = source.slice(0, comment.start).split("\n").length
      const above: string[] = []
      for (let folder = path.dirname(file); folder !== "."; folder = path.dirname(folder))
        above.push(path.join(folder, named))
      if (![named, ...above].some(exists)) missing.push(`${file}:${line} ${named}`)
    }
  }
  return missing
}

describe("a comment that names a file", () => {
  const FILES = new Set(["packages/core/src/credential/plugin.ts", "plugin/credential.schema.json"])
  const exists = (relative: string) => FILES.has(path.normalize(relative))

  it("names one that exists: from the repository's root, beside the file, or beside a folder above it", () => {
    const source = [
      "// the schema is plugin/credential.schema.json,",
      "/** and ./plugin.ts and credential/plugin.ts hold the client */",
      "const x = 1",
    ].join("\n")
    expect(missingPaths("packages/core/src/credential/plugin.test.ts", source, exists)).toEqual([])
    expect(missingPaths("packages/core/src/engine/engine.test.ts", source, exists)).toEqual([
      "packages/core/src/engine/engine.test.ts:2 ./plugin.ts",
    ])
  })

  it("is found with its line when it names a file that is not there, in a line or a block comment, and not in a string", () => {
    const source = [
      "const named = 'packages/core/src/gone.ts'",
      "// moved from packages/core/src/gone.ts, see `scripts/gone.test.ts`.",
      "/*",
      " * and plugin/gone.schema.json",
      " */",
    ].join("\n")
    expect(missingPaths("scripts/x.test.ts", source, exists)).toEqual([
      "scripts/x.test.ts:2 packages/core/src/gone.ts",
      "scripts/x.test.ts:2 scripts/gone.test.ts",
      "scripts/x.test.ts:3 plugin/gone.schema.json",
    ])
  })

  it("leaves out a pattern, a URL and a word that is no path", () => {
    const source =
      "// blocks/*/block.ts, blocks/<name>/docs.mdx, https://example.com/a/b.json, and/or, a/b"
    expect(missingPaths("scripts/x.test.ts", source, exists)).toEqual([])
  })

  it("names, in each comment of a test file, a file the repository has", () => {
    const missing = trackedText(ROOT).flatMap(([file, text]) => {
      if (!SOURCE_FILE.test(file) || !TEST_FILE.test(file)) return []
      return missingPaths(
        file,
        text,
        (relative) => existsSync(path.join(ROOT, relative)) || ignoredIn(ROOT, relative),
      )
    })
    expect(missing).toEqual([])
  })
})
