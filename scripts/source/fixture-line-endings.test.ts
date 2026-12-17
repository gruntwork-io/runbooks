import { expect, it } from "bun:test"
import path from "node:path"

const REPO = path.resolve(import.meta.dirname, "../..")

const FIXTURE = /^(testdata|blocks\/[^/]+\/testdata)\//

const SHOWN = 20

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
