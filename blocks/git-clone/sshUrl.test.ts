import { describe, expect, it } from "bun:test"
import { sshRemoteForSignIn, sshSignInNote } from "./sshUrl.ts"

// When a Git URL is SSH on the host of the sign-in, which the clone sends no
// token to, and the HTTPS URL for the same repository.

describe("sshRemoteForSignIn", () => {
  it.each([
    ["git@gitlab.com:group/project.git", "gitlab.com", "https://gitlab.com/group/project.git"],
    [
      "git@gitlab.com:gruntwork-io/demo/infrastructure-live-azure.git",
      "gitlab.com",
      "https://gitlab.com/gruntwork-io/demo/infrastructure-live-azure.git",
    ],
    ["git@github.com:acme/infra", "github.com", "https://github.com/acme/infra"],
    [
      "ssh://git@gitlab.com/group/sub/project.git",
      "gitlab.com",
      "https://gitlab.com/group/sub/project.git",
    ],
    // The SSH port is dropped; the sign-in's host keeps its web port.
    [
      "ssh://git@gitlab.corp:2222/group/project.git",
      "gitlab.corp",
      "https://gitlab.corp/group/project.git",
    ],
    [
      "ssh://git@gitlab.corp:2222/group/sub/project.git",
      "gitlab.corp:8443",
      "https://gitlab.corp:8443/group/sub/project.git",
    ],
    [
      "[git@gitlab.corp:2222]:group/project.git",
      "gitlab.corp:8443",
      "https://gitlab.corp:8443/group/project.git",
    ],
    [
      "git+ssh://git@GitLab.com/group/project.git",
      "gitlab.com",
      "https://gitlab.com/group/project.git",
    ],
  ])("rewrites %s for %s", (url, host, https) => {
    expect(sshRemoteForSignIn(url, host)).toEqual({ httpsUrl: https })
  })

  it.each([
    "https://gitlab.com/group/project.git",
    "http://gitlab.com/group/project.git",
    "/home/me/repo",
    "file:///srv/repo.git",
    "",
  ])("ignores %s, which is not an SSH remote", (url) => {
    expect(sshRemoteForSignIn(url, "gitlab.com")).toBeUndefined()
  })

  it("ignores an SSH remote on a host other than the sign-in's", () => {
    expect(sshRemoteForSignIn("git@github.com:acme/infra.git", "gitlab.com")).toBeUndefined()
    expect(sshRemoteForSignIn("git@gitlab.com:g/p.git", "gitlab.example.com")).toBeUndefined()
  })

  it.each([
    "git@gitlab.com:/srv/git/project.git",
    "git@gitlab.com:~me/project.git",
    "git@gitlab.com:project.git",
    "ssh://git@gitlab.com/~me/project.git",
    "git@gitlab.com:group/../project.git",
    "git@gitlab.com:group/pro%20ject.git",
  ])("offers no HTTPS URL for %s", (url) => {
    expect(sshRemoteForSignIn(url, "gitlab.com")).toEqual({ httpsUrl: undefined })
  })
})

describe("sshSignInNote", () => {
  it("names the sign-in's forge, and says what to use to clone with it", () => {
    expect(sshSignInNote("github")).toContain("not your GitHub sign-in")
    expect(sshSignInNote("gitlab")).toContain("not your GitLab sign-in")
    expect(sshSignInNote("gitlab")).toContain("Use the HTTPS URL")
  })
})
