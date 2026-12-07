import { describe, it, expect } from "bun:test"
import { tokenHost } from "./token-host.ts"

describe("tokenHost", () => {
  it.each([
    ["github", undefined, "github.com"],
    ["github", "", "github.com"],
    ["github", "  ", "github.com"],
    ["github", "ghe.acme.dev", "ghe.acme.dev"],
    ["github", " https://GHE.acme.dev/acme ", "ghe.acme.dev"],
    ["gitlab", undefined, "gitlab.com"],
    ["gitlab", "", "gitlab.com"],
    ["gitlab", "\t", "gitlab.com"],
    ["gitlab", "git.acme.dev:8443", "git.acme.dev:8443"],
  ] as const)("reads %s's %j as %j", (provider, written, host) => {
    expect(tokenHost(provider, written)).toBe(host)
  })

  it.each([
    ["github", "not a host"],
    ["github", "ftp://ghe.acme.dev"],
    ["gitlab", "git@acme.dev"],
    ["gitlab", "user:pass@git.acme.dev"],
  ] as const)("reads %s's %j as no host, not the public one", (provider, written) => {
    expect(tokenHost(provider, written)).toBeUndefined()
  })
})
