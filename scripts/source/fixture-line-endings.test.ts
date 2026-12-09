/**
 * A fixture is checked out as it is committed, with LF, whatever
 * `core.autocrlf` says. On Windows git sets it to `true`, which writes each
 * text file with CRLF: a template then renders with CRLF, and a runbook
 * test's `file_equals` on its output, written with LF, fails. `.gitattributes`
 * keeps the fixtures LF; this test fails on a checkout that doesn't.
 */
import { expect, it } from "bun:test"
import path from "node:path"

const REPO = path.resolve(import.meta.dirname, "../..")

/** The runbooks' fixtures: `testdata/`, and each block's. */
const FIXTURE = /^(testdata|blocks\/[^/]+\/testdata)\//

/** How many files `git ls-files --eol` lists beside each other, as the failure shows. */
const SHOWN = 20

/**
 * Each fixture as `git ls-files --eol` reports it: its line endings in the
 * index and in the working tree (`lf`, `crlf`, `mixed`, `-text` for a
 * binary file, `none` for one with no line ending), by its path from the
 * repository's root.
 */
function fixtures(): Array<{ file: string; index: string; tree: string }> {
  const listed = Bun.spawnSync(["git", "ls-files", "--eol", "--full-name", "-z", "--", ":/"], {
    cwd: REPO,
  })
  expect(listed.exitCode).toBe(0)
  return listed.stdout
    .toString()
    .split("\0")
    .flatMap((entry) => {
      const found = /^i\/(\S*)\s+w\/(\S*)\s+attr\/[^\t]*\t(.*)$/s.exec(entry)
      const [, index, tree, file] = found ?? []
      return index !== undefined && tree !== undefined && file !== undefined && FIXTURE.test(file)
        ? [{ file, index, tree }]
        : []
    })
}

it("checks out each fixture committed with LF as LF, whatever core.autocrlf is", () => {
  const all = fixtures()
  // The checks below read nothing when the listing is empty or its format has changed.
  expect(all.map(({ file }) => file)).toContain(
    "blocks/template/testdata/generate/templates/vpc/README.md",
  )
  const changed = all
    .filter(({ index, tree }) => index === "lf" && tree !== "lf")
    .map(({ file, tree }) => `${file} (working tree: ${tree})`)
  if (changed.length > 0)
    throw new Error(
      `${changed.length} fixtures are committed with LF and checked out with other line endings: ` +
        `${changed.slice(0, SHOWN).join(", ")}${changed.length > SHOWN ? ", ..." : ""}. ` +
        "Keep them LF with `eol=lf` in .gitattributes for the folder they are in.",
    )
})
