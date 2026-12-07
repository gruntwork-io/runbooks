import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  BASE_ENV,
  privateTextOf,
  refuseLines,
} from "../../.claude/skills/release/capture-checks.ts"

/**
 * The release skill's capture script, .claude/skills/release/capture.ts,
 * and the parts of it that run without the app, capture-checks.ts, which
 * run here. capture.ts launches Electron, which a unit test can't, so its
 * launch is pinned in its source: what keeps the app off the person's
 * screen, keychain, user data and home folder.
 */
const SKILL = path.join(import.meta.dir, "../../.claude/skills/release")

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

  it("commits as a made-up person, whom a picture of a commit may show", () => {
    // The home folder holds no git identity, and git would make one from the account's full name.
    expect(BASE_ENV).toMatchObject({
      GIT_AUTHOR_NAME: "Ada",
      GIT_AUTHOR_EMAIL: "ada@example.com",
      GIT_COMMITTER_NAME: "Ada",
      GIT_COMMITTER_EMAIL: "ada@example.com",
    })
  })

  it("never shows the window, before the app is let start", () => {
    const hide = source.indexOf("BrowserWindow.prototype.show = () => {}")
    expect(hide).toBeGreaterThan(-1)
    expect(source).toContain("BrowserWindow.prototype.showInactive = () => {}")
    expect(source.indexOf("start()", hide)).toBeGreaterThan(hide)
  })
})

describe("the private text a picture is refused for", () => {
  // A made-up machine's, not this one's.
  const refused = privateTextOf({ home: "/Users/grace", user: "grace", host: "grace-mbp.local" })
  /** The refusal of `lines`, or "" when they may be shown. */
  const refusalOf = (lines: ReadonlyArray<string>): string => {
    try {
      refuseLines(lines, refused)
      return ""
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  it("is the home folder, anywhere in a line, masked in the refusal", () => {
    expect(refusalOf(["cd /Users/grace/project"])).toContain(
      "your home folder: cd <home folder>/project",
    )
  })

  it("is the user name and the host's short name as words, in any case", () => {
    expect(refusalOf(["running as Grace"])).toContain("your user name: running as <user name>")
    expect(refusalOf(["ssh grace-mbp"])).toContain("your host name: ssh <host name>")
    expect(refusalOf(["gracefully done"])).toBe("")
  })

  it("leaves out a user or host name shorter than three letters, which words hold by chance", () => {
    const short = privateTextOf({ home: "/home/al", user: "al", host: "ab.local" })
    expect(short.map(({ what }) => what)).toEqual(["home folder"])
  })

  it("passes lines that hold none of it", () => {
    expect(refusalOf(["author: Ada <ada@example.com>", "/tmp/runbooks-capture-x/home"])).toBe("")
  })
})
