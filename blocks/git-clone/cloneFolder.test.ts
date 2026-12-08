import { describe, expect, it } from "bun:test"
import { cloneFolder, previewOf, repositoryFolder } from "./cloneFolder.ts"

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

  it("gives none for a folder the run refuses: the working folder itself, one above it, an absolute one, or one git reads as `.git`", () => {
    for (const refused of [
      ".",
      "./",
      "..",
      "../infra",
      "a/../infra",
      "/tmp/infra",
      "C:\\infra",
      ".git",
      "infra/.GIT",
    ])
      expect(previewOf(refused, "https://github.com/acme/infra.git", SESSION)).toBeUndefined()
  })
})
