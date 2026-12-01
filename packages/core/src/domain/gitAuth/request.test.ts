import { describe, expect, it } from "bun:test"
import { MAX_TARGET_CHARS } from "@runbooks/blocks-core/contract"
import {
  GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
  GITHUB_TOKEN_ENV_VARS,
  githubSessionEnv,
} from "../github/auth.ts"
import { GITLAB_TOKEN_ENV_VARS } from "../gitlab/auth.ts"
import {
  cutHost,
  GITHUB_NAMES,
  GITLAB_NAMES,
  IDENTITY_OUTPUTS,
  isGitProvider,
  normalizeHost,
  oauthClientIdFor,
  oauthClientIdSetting,
} from "./request.ts"

// The vocabulary GitAuth's request and its provider share: every name a
// login sets or detection reads is declared, so no run inherits one from the
// machine; and a host is named one way per provider.

describe("GitAuth's names", () => {
  it("cover every variable a GitHub login sets, on github.com and an enterprise server, and every one gh reads a token from", () => {
    const set = [
      ...Object.keys(githubSessionEnv("github.com", "fake", "octocat")),
      ...Object.keys(githubSessionEnv("ghes.example.com", "fake", "octocat")),
      ...GITHUB_TOKEN_ENV_VARS,
      ...GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
    ]
    for (const name of set) expect<ReadonlyArray<string>>(GITHUB_NAMES).toContain(name)
  })

  it("cover every variable glab reads a token or a host from", () => {
    for (const name of [...GITLAB_TOKEN_ENV_VARS, "GITLAB_HOST", "GITLAB_URI", "GL_HOST"])
      expect<ReadonlyArray<string>>(GITLAB_NAMES).toContain(name)
  })

  it("publish identity only: each output is a declared name and none holds a token", () => {
    for (const [provider, names] of Object.entries(IDENTITY_OUTPUTS)) {
      const declared: ReadonlyArray<string> = provider === "github" ? GITHUB_NAMES : GITLAB_NAMES
      for (const name of names) {
        expect(declared).toContain(name)
        expect(name).not.toContain("TOKEN")
      }
    }
  })
})

describe("GitAuth's hosts", () => {
  it("names a GitHub host bare and lower-case, and a GitLab instance by its URL, keeping http", () => {
    expect(normalizeHost("github", "https://GHES.example.com/acme/infra")).toBe("ghes.example.com")
    expect(normalizeHost("github", "api.github.com")).toBe("github.com")
    expect(normalizeHost("gitlab", "gitlab.example.com/group")).toBe("https://gitlab.example.com")
    expect(normalizeHost("gitlab", "http://gitlab.local:8080/")).toBe("http://gitlab.local:8080")
  })

  it("names no host for one that doesn't parse, never the default", () => {
    expect(normalizeHost("github", "not a host")).toBeUndefined()
    expect(normalizeHost("gitlab", "ftp://gitlab.corp")).toBeUndefined()
  })

  it("knows its two providers and no other", () => {
    expect(["github", "gitlab", "bitbucket", ""].map(isGitProvider)).toEqual([
      true,
      true,
      false,
      false,
    ])
  })
})

describe("GitAuth's hosts in an error", () => {
  /** A UTF-16 high surrogate with no low one after it: half a character. */
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u

  it("names a host of MAX_TARGET_CHARS whole, and cuts a longer one to MAX_TARGET_CHARS ending in …", () => {
    const atLimit = "a".repeat(MAX_TARGET_CHARS)
    expect(cutHost(atLimit)).toBe(atLimit)
    expect(cutHost(`${atLimit}b`)).toBe(`${"a".repeat(MAX_TARGET_CHARS - 1)}…`)
  })

  it("cuts by character, never between a surrogate pair, and stays within MAX_TARGET_CHARS UTF-16 units", () => {
    // The emoji is two UTF-16 units: at 251 it would end at 253, past the 252 before "…".
    const split = cutHost(`${"a".repeat(MAX_TARGET_CHARS - 2)}😀${"b".repeat(10)}`)
    expect(split).toBe(`${"a".repeat(MAX_TARGET_CHARS - 2)}…`)
    // At 250 it ends at 252, and is kept whole.
    const kept = cutHost(`${"a".repeat(MAX_TARGET_CHARS - 3)}😀${"b".repeat(10)}`)
    expect(kept).toBe(`${"a".repeat(MAX_TARGET_CHARS - 3)}😀…`)
    for (const cut of [split, kept]) {
      expect(cut).not.toMatch(LONE_SURROGATE)
      expect(cut.length).toBeLessThanOrEqual(MAX_TARGET_CHARS)
    }
  })
})

describe("GitAuth's OAuth app", () => {
  it("is the host's own, else the one for every host, else none", () => {
    const settings = {
      oauthClientId: "Iv1.every",
      [oauthClientIdSetting("ghes.example.com")]: "Iv1.ghes",
    }
    expect(oauthClientIdFor(settings, "ghes.example.com")).toBe("Iv1.ghes")
    expect(oauthClientIdFor(settings, "acme.ghe.com")).toBe("Iv1.every")
    expect(oauthClientIdFor({}, "acme.ghe.com")).toBeUndefined()
  })
})
