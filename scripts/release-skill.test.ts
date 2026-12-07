import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

/**
 * The release skill's scripts, in .claude/skills/release/, which bun test
 * doesn't look in. capture.ts launches Electron, which a unit test can't,
 * so its launch is pinned in its source: what keeps the app off the
 * person's screen, keychain, user data and home folder.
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
