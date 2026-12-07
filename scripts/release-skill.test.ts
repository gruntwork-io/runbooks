import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/**
 * The release skill's scripts, in .claude/skills/release/, which bun test
 * doesn't look in. capture.ts launches Electron, which a unit test can't,
 * so its launch is pinned in its source: what keeps the app off the
 * person's screen, keychain, user data and home folder. check-doc-links.sh
 * runs with bash, on a docs build written here.
 */
const ROOT = path.join(import.meta.dir, "..")
const SKILL = path.join(ROOT, ".claude/skills/release")

describe("capture.ts's launch", () => {
  const source = readFileSync(path.join(SKILL, "capture.ts"), "utf8")
  /** The options capture.ts passes to electron.launch, as written. */
  const launch = /electron\.launch\(\{([\s\S]*?)\n\s*\}\)/u.exec(source)?.[1] ?? ""

  it("launches Electron once, with options this test can read", () => {
    expect(source.match(/electron\.launch\(/gu)).toHaveLength(1)
    expect(launch).toContain("args:")
  })

  it("never opens the person's keychain", () => {
    expect(launch).toContain('"--use-mock-keychain"')
  })

  it("keeps the app's user data and home folder in a folder of its own under /tmp", () => {
    expect(source).toContain(
      'const root = fs.realpathSync(fs.mkdtempSync("/tmp/runbooks-capture-"))',
    )
    expect(source).toContain('const userData = path.join(root, "user-data")')
    expect(source).toContain('const home = path.join(root, "home")')
    expect(launch).toContain("`--user-data-dir=${userData}`")
  })

  it("gives the app that home folder, unless the caller names another", () => {
    expect(launch).toMatch(/env: \{ HOME: home, \.\.\.BASE_ENV, \.\.\.options\.env \}/u)
    expect(source).not.toMatch(/HOME: os\.homedir\(\)/u)
  })

  it("never shows the window, before the app is let start", () => {
    const hide = source.indexOf("BrowserWindow.prototype.show = () => {}")
    expect(hide).toBeGreaterThan(-1)
    expect(source).toContain("BrowserWindow.prototype.showInactive = () => {}")
    expect(source.indexOf("start()", hide)).toBeGreaterThan(hide)
  })
})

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
