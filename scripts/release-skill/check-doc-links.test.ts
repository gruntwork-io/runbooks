import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/** The release skill's .claude/skills/release/check-doc-links.sh, run with bash on a docs build written here. */
const SKILL = path.join(import.meta.dir, "../../.claude/skills/release")

describe("check-doc-links.sh", () => {
  let scratch = ""
  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "check-doc-links-"))
  })
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  /** A docs build in the scratch folder: a home page, and one page with an id on it. */
  const docs = () => {
    const dist = path.join(scratch, "dist")
    mkdirSync(path.join(dist, "made-here/page"), { recursive: true })
    writeFileSync(path.join(dist, "index.html"), "<h1>Runbooks</h1>")
    writeFileSync(path.join(dist, "made-here/page/index.html"), '<h2 id="here">Here</h2>')
    return dist
  }

  /** Runs the script on release notes that link `links`, against `dist`. */
  const check = (links: ReadonlyArray<string>, dist: string) => {
    const notes = path.join(scratch, "notes.md")
    writeFileSync(notes, links.map((link) => `- A change. [Docs](${link}) (#1)`).join("\n"))
    const result = Bun.spawnSync(["bash", path.join(SKILL, "check-doc-links.sh"), notes, dist], {
      stdout: "pipe",
      stderr: "pipe",
    })
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
  }

  it("passes notes whose every link reaches a page, and its anchor an id there", () => {
    const result = check(
      [
        "https://runbooks.gruntwork.io/",
        "https://runbooks.gruntwork.io/made-here/page/",
        "https://runbooks.gruntwork.io/made-here/page/#here",
      ],
      docs(),
    )
    expect(result).toEqual({ code: 0, out: "checked 3 links\n", err: "" })
  })

  it("fails a link to a page the build lacks, naming it", () => {
    const result = check(["https://runbooks.gruntwork.io/made-here/nope/"], docs())
    expect(result.code).toBe(1)
    expect(result.out).toBe(
      "no page: https://runbooks.gruntwork.io/made-here/nope/\nchecked 1 links\n",
    )
  })

  it("fails an anchor the page has no id for, naming it", () => {
    const result = check(["https://runbooks.gruntwork.io/made-here/page/#nope"], docs())
    expect(result.code).toBe(1)
    expect(result.out).toBe(
      "no anchor: https://runbooks.gruntwork.io/made-here/page/#nope\nchecked 1 links\n",
    )
  })

  it("stops with 2, saying to build the docs, when there is no build", () => {
    const result = check(
      ["https://runbooks.gruntwork.io/made-here/page/"],
      path.join(scratch, "no-dist"),
    )
    expect(result.code).toBe(2)
    expect(result.out).toBe("")
    expect(result.err).toContain("build the docs first")
  })
})
