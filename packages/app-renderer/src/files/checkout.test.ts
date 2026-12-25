import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { Repository, RepositoryInfo } from "@runbooks/core/protocol"
import { optionText, refText, repositoryName } from "./checkout.tsx"

const FOLDER = "/work/3fa85f64/infra"
const info = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownSync(RepositoryInfo)({
    folder: FOLDER,
    ref: "main",
    refType: "branch",
    ...fields,
  })

describe("a repository's name", () => {
  it.each([
    ["https://github.com/acme/infra.git", "acme/infra", "https://github.com/acme/infra"],
    [
      "https://gitlab.example.com:8443/group/sub/infra",
      "group/sub/infra",
      "https://gitlab.example.com:8443/group/sub/infra",
    ],
    ["http://git.local/acme/infra/", "acme/infra", "http://git.local/acme/infra"],
    ["git@github.com:acme/infra.git", "acme/infra", "https://github.com/acme/infra"],
    ["git@[::1]:acme/infra.git", "acme/infra", "https://[::1]/acme/infra"],
    ["ssh://git@gitlab.com:2222/group/infra.git", "group/infra", "https://gitlab.com/group/infra"],
    ["git://example.com/acme/infra.git", "acme/infra", "https://example.com/acme/infra"],
  ])("from an origin on a host, %s, is its path, linked to its web page", (remote, label, href) => {
    expect(repositoryName(FOLDER, remote)).toEqual({ label, href })
  })

  it.each([
    ["/tmp/runbooks-e2e/infra.git", "infra"],
    ["file:///tmp/runbooks-e2e/infra.git", "infra"],
    ["file://nas/repos/infra.git", "infra"],
    ["C:\\repos\\infra.git", "infra"],
    ["../infra", "infra"],
  ])("from a local origin, %s, is its last part, unlinked", (remote, label) => {
    expect(repositoryName(FOLDER, remote)).toEqual({ label })
  })

  it.each([
    ["a port that is no number", "[git@github.com:x]:acme/infra.git"],
    ["a backslash", "https://github.com\\x@evil.example/acme/infra.git"],
    ["a second host in the path", "ssh://git@github.com/x@[evil.example]/../acme/infra.git"],
    ["a full-width letter", "git@ｇithub.com:acme/infra.git"],
    ["an escape in the host", "ssh://git@github.com%2f.example/acme/infra.git"],
    ["one slash", "https:/github.com/acme/infra.git"],
    ["a scheme git hands to a program", "s3://github.com/acme/infra.git"],
  ])("has no link where git may not reach the host it reads: %s", (_, remote) => {
    expect(repositoryName(FOLDER, remote)).not.toHaveProperty("href")
  })

  it("is its folder's last part with no origin, or one that names no repository", () => {
    expect(repositoryName(FOLDER, undefined)).toEqual({ label: "infra" })
    expect(repositoryName(FOLDER, "https://github.com/")).toEqual({ label: "infra" })
    expect(repositoryName(`${FOLDER}/`, undefined)).toEqual({ label: "infra" })
  })

  it("percent-encodes the path of the link for an origin written user@host:path, as a URL's path is", () => {
    expect(repositoryName(FOLDER, "git@github.com:ac\u202Eme/infra.git")).toEqual({
      label: "ac\u202Eme/infra",
      href: "https://github.com/ac%E2%80%AEme/infra",
    })
    expect(repositoryName(FOLDER, "git@github.com:ac\u001Bme/in fra?x#y.git")).toEqual({
      label: "ac\u001Bme/in fra?x#y",
      href: "https://github.com/ac%1Bme/in%20fra%3Fx%23y",
    })
    expect(repositoryName(FOLDER, "https://github.com/ac\u202Eme/infra.git").href).toBe(
      "https://github.com/ac%E2%80%AEme/infra",
    )
    expect(repositoryName(FOLDER, "git@gi\u001Bt.com:acme/infra.git")).toEqual({
      label: "acme/infra",
    })
  })

  it("keeps an escape in the URL as it is", () => {
    expect(repositoryName(FOLDER, "https://h.example/a%zz/infra")).toEqual({
      label: "a%zz/infra",
      href: "https://h.example/a%zz/infra",
    })
  })
})

describe("what is checked out", () => {
  it("is the branch or tag, or the short commit when detached", () => {
    expect(refText(info({ commit: "4b825dc642cb6eb9a060e54bf8d69288fbee4904" }))).toBe("main")
    expect(refText(info({ ref: "v1.0.0", refType: "tag" }))).toBe("v1.0.0")
    expect(
      refText(
        info({
          ref: "HEAD",
          refType: "detached",
          commit: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
        }),
      ),
    ).toBe("4b825dc")
    expect(refText(info({ ref: "HEAD", refType: "detached" }))).toBe("HEAD")
  })
})

describe("a repository in the dropdown", () => {
  const repository = Schema.decodeUnknownSync(Repository)({ block: "repo", folder: FOLDER })
  it("is its name, what it has checked out and its folder, or its folder until that is read", () => {
    expect(
      optionText(repository, {
        _tag: "Read",
        info: info({ remoteUrl: "https://github.com/acme/infra.git" }),
      }),
    ).toBe("acme/infra (main) in ./infra")
    expect(optionText(repository, undefined)).toBe("./infra")
    expect(optionText(repository, { _tag: "Failed", message: "git could not say." })).toBe(
      "./infra",
    )
  })

  it("marks each invisible character, tab and line break in it, as one line, whether or not what it has checked out is read", () => {
    const odd = Schema.decodeUnknownSync(Repository)({
      block: "repo",
      folder: "/work/s/in\u202Efra\u001B[31m\nx",
    })
    const folder = "./in[U+202E]fra[U+001B][31m[U+000A]x"
    expect(optionText(odd, undefined)).toBe(folder)
    expect(optionText(odd, { _tag: "Failed", message: "git could not say." })).toBe(folder)
    expect(optionText(odd, { _tag: "Read", info: info({ ref: "re\u202Elease" }) })).toBe(
      `in[U+202E]fra[U+001B][31m[U+000A]x (re[U+202E]lease) in ${folder}`,
    )
  })
})
