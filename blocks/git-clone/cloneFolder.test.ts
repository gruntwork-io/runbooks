import { describe, expect, it } from "bun:test"
import { NAME_MAX_BYTES } from "@runbooks/core/domain/files/folderInside"
import { cloneFolder, isCloneUrl, previewOf, repositoryFolder } from "./cloneFolder.ts"

describe("the folder a clone goes in", () => {
  it("is Local Path when it holds one, else the repository's name", () => {
    expect(cloneFolder("infra-live", "https://github.com/acme/infra.git")).toBe("infra-live")
    expect(cloneFolder("", "https://github.com/acme/infra.git")).toBe("infra")
    expect(cloneFolder("", "git@github.com:acme/infra.git")).toBe("infra")
  })

  it("is `repo` for a name that is no folder of its own", () => {
    expect(repositoryFolder("https://github.com/acme/.git.git")).toBe("repo")
    expect(repositoryFolder("")).toBe("repo")
    expect(repositoryFolder("https://github.com/acme/..")).toBe("repo")
  })
})

describe("the preview of where a clone goes", () => {
  const SESSION = "/work/sessions/s1"

  it("labels the folder from `session` and gives its whole path", () => {
    expect(previewOf("infra-live", "", SESSION)).toEqual({
      label: "session/infra-live",
      path: "/work/sessions/s1/infra-live",
    })
    expect(previewOf("  nested/infra  ", "", `${SESSION}/`)).toEqual({
      label: "session/nested/infra",
      path: "/work/sessions/s1/nested/infra",
    })
  })

  it("takes the repository's name from Git URL when Local Path is empty", () => {
    expect(previewOf("", "https://github.com/acme/infra.git", SESSION)).toEqual({
      label: "session/infra",
      path: "/work/sessions/s1/infra",
    })
    expect(previewOf("", "https://github.com/acme/.git.git", SESSION)?.label).toBe("session/repo")
  })

  it("leaves out a `.` part and a doubled separator, as the engine resolves the path", () => {
    expect(previewOf("./infra//live/", "", SESSION)).toEqual({
      label: "session/infra/live",
      path: "/work/sessions/s1/infra/live",
    })
  })

  it("uses the working folder's own separator", () => {
    expect(previewOf("infra/live", "", "C:\\Users\\me\\sessions\\s1")).toEqual({
      label: "session/infra\\live",
      path: "C:\\Users\\me\\sessions\\s1\\infra\\live",
    })
  })

  it("gives none where the form names no folder yet", () => {
    expect(previewOf("", "", SESSION)).toBeUndefined()
    expect(previewOf("  ", "  ", SESSION)).toBeUndefined()
  })

  it("gives none for a Git URL the run refuses, whether Local Path names the folder or not", () => {
    for (const refused of [
      "h",
      "not a url",
      "file:///srv/infra.git",
      "ext::sh -c touch% /tmp/pwned",
      "--upload-pack=touch /tmp/pwned",
      "https://github.com",
      "https://github.com/acme",
      "git@github.com:acme",
      "ftp://github.com/acme/infra.git",
    ]) {
      expect(isCloneUrl(refused), refused).toBe(false)
      expect(previewOf("", refused, SESSION), refused).toBeUndefined()
      expect(previewOf("infra-live", refused, SESSION), refused).toBeUndefined()
    }
  })

  it("draws for each Git URL the run takes, and for a Local Path before any URL is typed", () => {
    for (const taken of [
      "https://github.com/acme/infra.git",
      "http://git.example.com/acme/infra",
      "git@github.com:acme/infra.git",
      "  https://github.com/acme/infra  ",
    ]) {
      expect(isCloneUrl(taken.trim()), taken).toBe(true)
      expect(previewOf("", taken, SESSION)?.label, taken).toBe("session/infra")
      expect(previewOf("infra-live", taken, SESSION)?.label, taken).toBe("session/infra-live")
    }
    expect(previewOf("infra-live", "", SESSION)?.label).toBe("session/infra-live")
  })

  it("draws a folder `..` takes back to its own name, as the run resolves it", () => {
    expect(previewOf("a/../infra", "", SESSION)).toEqual({
      label: "session/infra",
      path: "/work/sessions/s1/infra",
    })
    expect(previewOf("a/../infra2", "", SESSION)?.label).toBe("session/infra2")
  })

  it("reads a Unix working folder's names as it does: `...`, a drive, a UNC path and a backslash are names", () => {
    expect(previewOf("...", "", SESSION)?.label).toBe("session/...")
    expect(previewOf("C:\\x", "", SESSION)?.label).toBe("session/C:\\x")
    expect(previewOf("\\\\srv\\share", "", SESSION)?.label).toBe("session/\\\\srv\\share")
    expect(previewOf("a\\b", "", SESSION)?.label).toBe("session/a\\b")
  })

  it("draws a path inside the working folder, written whole, as its folder", () => {
    expect(previewOf(`${SESSION}/repo`, "", SESSION)).toEqual({
      label: "session/repo",
      path: "/work/sessions/s1/repo",
    })
  })

  it("reads a Windows working folder's as it does: either separator, `...` goes up, and a path inside it written whole", () => {
    const WINDOWS = "C:\\Users\\me\\sessions\\s1"
    expect(previewOf("a\\..\\infra/live", "", WINDOWS)).toEqual({
      label: "session/infra\\live",
      path: "C:\\Users\\me\\sessions\\s1\\infra\\live",
    })
    expect(previewOf("c:/users/ME/sessions/S1/repo", "", WINDOWS)?.label).toBe("session/repo")
    for (const refused of ["...", "..\\x", "C:\\x", "\\\\srv\\share", "/x", "C:x"])
      expect(previewOf(refused, "", WINDOWS), refused).toBeUndefined()
  })

  it("gives none for a folder the run refuses: the working folder itself, one above it or outside it, one git reads as `.git`, or no file name", () => {
    for (const refused of [
      ".",
      "./",
      "..",
      "../infra",
      "a/../..",
      "../s1/infra",
      "/tmp/infra",
      "/work/sessions",
      SESSION,
      ".git",
      "infra/.GIT",
      "git~1",
      "a\0b",
      "x".repeat(NAME_MAX_BYTES + 1),
      "\u20ac".repeat(86),
    ])
      expect(
        previewOf(refused, "https://github.com/acme/infra.git", SESSION),
        refused,
      ).toBeUndefined()
  })

  it("gives none for a repository name that is no file name, as Local Path would", () => {
    expect(
      previewOf("", `https://github.com/acme/${"r".repeat(NAME_MAX_BYTES)}.git`, SESSION),
    ).toEqual(expect.objectContaining({ label: `session/${"r".repeat(NAME_MAX_BYTES)}` }))
    expect(
      previewOf("", `https://github.com/acme/${"r".repeat(NAME_MAX_BYTES + 1)}.git`, SESSION),
    ).toBeUndefined()
  })
})

describe("isCloneUrl", () => {
  it.each([
    "https://github.com/owner/repo",
    "https://github.com/owner/repo.git",
    "http://github.com/owner/repo",
    "git@github.com:owner/repo.git",
    "git@github.com:owner/repo",
    "git@gitlab.com:group/project",
    "gitlab@gitlab.corp.net:group/proj.git",
    "git@[::1]:owner/repo.git",
    "git@[gitlab.corp:2222]:group/project.git",
    "https://gitlab.example.com:8443/group/sub/project.git",
  ])("takes %s", (url) => {
    expect(isCloneUrl(url)).toBe(true)
  })

  it.each([
    "",
    "not-a-url",
    "https://github.com",
    "https://github.com/owner",
    "ftp://github.com/owner/repo",
    "gitlab@gitlab.corp.net:proj.git",
    "--upload-pack=x@h:a/b",
    "-oProxyCommand=x@h:a/b",
    "ext::sh@h:a/b",
    "-u@github.com:owner/repo",
    "git@-oProxyCommand=evil:owner/repo",
    "https://-evil.example.com/owner/repo",
    "git@github.com@evil.example:owner/repo",
    "git@[evil:owner/repo",
    "git@github.com]:owner/repo",
    "github.com:owner/repo",
  ])("refuses %s", (url) => {
    expect(isCloneUrl(url)).toBe(false)
  })
})
