import { describe, it, expect } from "bun:test"
import { Redacted, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { tokensFor, variablesTokens } from "./token-host.ts"

const blockId = Schema.decodeSync(BlockId)

const read = (env: Record<string, string>, sources: Record<string, string> = {}) =>
  variablesTokens(
    Object.fromEntries(Object.entries(env).map(([name, value]) => [name, Redacted.make(value)])),
    new Map(Object.entries(sources).map(([name, block]) => [name, blockId(block)])),
  ).map(({ provider, variable, token, host, isFor, source }) => ({
    provider,
    variable,
    token: Redacted.value(token),
    host,
    isFor,
    source,
  }))

describe("variablesTokens", () => {
  it("reads GITHUB_TOKEN, else GH_TOKEN, and GITLAB_TOKEN, trimmed, a blank one as unset", () => {
    expect(read({ GITHUB_TOKEN: " a ", GH_TOKEN: "b", GITLAB_TOKEN: "c" })).toEqual([
      expect.objectContaining({ provider: "github", variable: "GITHUB_TOKEN", token: "a" }),
      expect.objectContaining({ provider: "gitlab", variable: "GITLAB_TOKEN", token: "c" }),
    ])
    expect(read({ GITHUB_TOKEN: "\t", GH_TOKEN: "b" })).toEqual([
      expect.objectContaining({ variable: "GH_TOKEN", token: "b", host: "github.com" }),
    ])
    expect(read({ GITHUB_TOKEN: "", GITLAB_TOKEN: " " })).toEqual([])
  })

  it.each([
    [{}, "github.com", "for github.com"],
    [{ GITHUB_HOST: " " }, "github.com", "for github.com"],
    [
      { GITHUB_HOST: "https://GHE.acme.dev/x" },
      "ghe.acme.dev",
      "for ghe.acme.dev, as GITHUB_HOST says",
    ],
    [{ GH_HOST: "acme.ghe.com" }, "acme.ghe.com", "for acme.ghe.com, as GH_HOST says"],
    [{ GH_HOST: "ghe.acme.dev" }, "github.com", "for github.com"],
    [
      { GITHUB_HOST: "ghe.acme.dev", GH_HOST: "acme.ghe.com" },
      "ghe.acme.dev",
      "for ghe.acme.dev, as GITHUB_HOST says",
    ],
    [
      { GITHUB_HOST: "not a host" },
      undefined,
      "for no host, as GITHUB_HOST names none Runbooks can read",
    ],
    [
      { GH_HOST: "ftp://acme.ghe.com" },
      undefined,
      "for no host, as GH_HOST names none Runbooks can read",
    ],
  ] as const)("binds GitHub's token by %j to %j", (hosts, host, isFor) => {
    expect(read({ GITHUB_TOKEN: "t", ...hosts })).toEqual([
      expect.objectContaining({ host, isFor }),
    ])
  })

  it.each([
    [{}, "gitlab.com", "for gitlab.com"],
    [
      { GITLAB_HOST: "", GITLAB_URI: "https://git.acme.dev" },
      "git.acme.dev",
      "for git.acme.dev, as GITLAB_URI says",
    ],
    [
      { GITLAB_URI: "one.acme.dev", GL_HOST: "two.acme.dev" },
      "one.acme.dev",
      "for one.acme.dev, as GITLAB_URI says",
    ],
    [
      { GL_HOST: "git.acme.dev:8443" },
      "git.acme.dev:8443",
      "for git.acme.dev:8443, as GL_HOST says",
    ],
    [
      { GITLAB_HOST: "HTTP://git.acme.dev" },
      undefined,
      "for no host, as GITLAB_HOST names an instance over plain http:// and the token goes only over https",
    ],
    [
      { GITLAB_HOST: "user:pass@git.acme.dev" },
      undefined,
      "for no host, as GITLAB_HOST names none Runbooks can read",
    ],
  ] as const)("binds GitLab's token by %j to %j", (hosts, host, isFor) => {
    expect(read({ GITLAB_TOKEN: "t", ...hosts })).toEqual([
      expect.objectContaining({ host, isFor }),
    ])
  })

  it("reads GH_ENTERPRISE_TOKEN, else GITHUB_ENTERPRISE_TOKEN, for a GitHub Enterprise Server GH_HOST only, when GITHUB_HOST isn't set", () => {
    expect(
      read({ GITHUB_TOKEN: "s", GH_ENTERPRISE_TOKEN: " e ", GH_HOST: "GHE.acme.dev" }),
    ).toEqual([
      expect.objectContaining({ variable: "GITHUB_TOKEN", host: "github.com" }),
      expect.objectContaining({
        provider: "github",
        variable: "GH_ENTERPRISE_TOKEN",
        token: "e",
        host: "ghe.acme.dev",
        isFor: "for ghe.acme.dev, as GH_HOST says",
      }),
    ])
    expect(
      read({ GH_ENTERPRISE_TOKEN: "", GITHUB_ENTERPRISE_TOKEN: "f", GH_HOST: "ghe.acme.dev" }),
    ).toEqual([expect.objectContaining({ variable: "GITHUB_ENTERPRISE_TOKEN", token: "f" })])
    expect(
      read({ GH_ENTERPRISE_TOKEN: "e", GITHUB_ENTERPRISE_TOKEN: "f", GH_HOST: "ghe.acme.dev" }),
    ).toEqual([expect.objectContaining({ variable: "GH_ENTERPRISE_TOKEN", token: "e" })])
    for (const hosts of [
      {},
      { GH_HOST: "acme.ghe.com" },
      { GH_HOST: "github.com" },
      { GH_HOST: "not a host" },
      { GH_HOST: "ghe.acme.dev", GITHUB_HOST: "ghe.acme.dev" },
    ])
      expect(read({ GH_ENTERPRISE_TOKEN: "e", ...hosts })).toEqual([])
  })

  it("binds a token to no host when another block gave the variable that names it", () => {
    expect(
      read(
        { GITHUB_TOKEN: "t", GITHUB_HOST: "ghe.acme.dev" },
        { GITHUB_TOKEN: "login", GITHUB_HOST: "login" },
      ),
    ).toEqual([expect.objectContaining({ host: "ghe.acme.dev", source: "login" })])
    expect(
      read(
        { GITHUB_TOKEN: "t", GITHUB_HOST: "ghe.acme.dev" },
        { GITHUB_TOKEN: "login", GITHUB_HOST: "script" },
      ),
    ).toEqual([
      expect.objectContaining({
        host: undefined,
        isFor: "for no host, as script gave GITHUB_HOST and login gave GITHUB_TOKEN",
      }),
    ])
    expect(read({ GITLAB_TOKEN: "t", GL_HOST: "git.acme.dev" }, { GITLAB_TOKEN: "login" })).toEqual(
      [
        expect.objectContaining({
          host: undefined,
          isFor: "for no host, as no block gave GL_HOST and login gave GITLAB_TOKEN",
        }),
      ],
    )
    expect(
      read(
        { GH_ENTERPRISE_TOKEN: "e", GH_HOST: "ghe.acme.dev" },
        { GH_ENTERPRISE_TOKEN: "login", GH_HOST: "script" },
      ),
    ).toEqual([
      expect.objectContaining({
        host: undefined,
        isFor: "for no host, as script gave GH_HOST and login gave GH_ENTERPRISE_TOKEN",
      }),
    ])
    expect(read({ GITHUB_TOKEN: "t", GH_HOST: "ghe.acme.dev" }, { GH_HOST: "script" })).toEqual([
      expect.objectContaining({ host: "github.com" }),
    ])
  })
  it("binds a token to no host when another block, or the block's own env, set a variable that would name its host blank", () => {
    const blank = (
      env: Record<string, string>,
      sources: Record<string, string>,
    ): ReadonlyArray<string | undefined> =>
      read(env, sources).map(({ host, isFor }) => host ?? isFor)
    expect(
      blank(
        { GITHUB_TOKEN: "t", GITHUB_HOST: "" },
        { GITHUB_TOKEN: "login", GITHUB_HOST: "script" },
      ),
    ).toEqual(["for no host, as script set GITHUB_HOST blank and login gave GITHUB_TOKEN"])
    expect(blank({ GITHUB_TOKEN: "t", GITHUB_HOST: " " }, { GITHUB_TOKEN: "login" })).toEqual([
      "for no host, as no block set GITHUB_HOST blank and login gave GITHUB_TOKEN",
    ])
    expect(
      blank({ GITHUB_TOKEN: "t", GH_HOST: "" }, { GITHUB_TOKEN: "login", GH_HOST: "script" }),
    ).toEqual(["for no host, as script set GH_HOST blank and login gave GITHUB_TOKEN"])
    expect(
      blank(
        { GITLAB_TOKEN: "t", GITLAB_HOST: "" },
        { GITLAB_TOKEN: "login", GITLAB_HOST: "script" },
      ),
    ).toEqual(["for no host, as script set GITLAB_HOST blank and login gave GITLAB_TOKEN"])
    expect(blank({ GITLAB_TOKEN: "t", GITLAB_URI: "" }, { GITLAB_TOKEN: "login" })).toEqual([
      "for no host, as no block set GITLAB_URI blank and login gave GITLAB_TOKEN",
    ])
    expect(
      blank(
        { GITLAB_TOKEN: "t", GITLAB_HOST: "" },
        { GITLAB_TOKEN: "login", GITLAB_HOST: "login" },
      ),
    ).toEqual(["gitlab.com"])
    expect(blank({ GITHUB_TOKEN: "t", GITHUB_HOST: "" }, {})).toEqual(["github.com"])
    expect(
      blank(
        { GITLAB_TOKEN: "t", GITLAB_HOST: "git.acme.dev", GL_HOST: "" },
        { GITLAB_TOKEN: "login", GITLAB_HOST: "login", GL_HOST: "script" },
      ),
    ).toEqual(["git.acme.dev"])
  })
})

describe("tokensFor", () => {
  const tokens = variablesTokens(
    {
      GITHUB_TOKEN: Redacted.make("g"),
      GITLAB_TOKEN: Redacted.make("l"),
      GITLAB_HOST: Redacted.make("git.acme.dev"),
    },
    new Map(),
  )

  it("gives the tokens for the host each provider reads, none, one or both", () => {
    expect(tokensFor(tokens, () => "github.com").map((t) => t.provider)).toEqual(["github"])
    expect(tokensFor(tokens, () => "git.acme.dev").map((t) => t.provider)).toEqual(["gitlab"])
    expect(tokensFor(tokens, () => "other.acme.dev")).toEqual([])
    expect(tokensFor(tokens, () => undefined)).toEqual([])
    expect(
      tokensFor(tokens, (provider) => (provider === "github" ? "github.com" : "git.acme.dev")),
    ).toHaveLength(2)
  })

  it("gives a token by the host its provider's variables name, never by how a host is named", () => {
    const own = variablesTokens(
      { GITHUB_TOKEN: Redacted.make("g"), GITLAB_TOKEN: Redacted.make("l") },
      new Map(),
    )
    for (const host of [
      "github.com.acme.dev",
      "github.acme.dev",
      "api.github.com",
      "gitlab.com.acme.dev",
      "gitlab.acme.dev",
    ])
      expect(
        tokensFor(own, () => host),
        host,
      ).toEqual([])
    const crossed = variablesTokens(
      {
        GITHUB_TOKEN: Redacted.make("g"),
        GITHUB_HOST: Redacted.make("gitlab.acme.dev"),
        GITLAB_TOKEN: Redacted.make("l"),
        GITLAB_HOST: Redacted.make("github.acme.dev"),
      },
      new Map(),
    )
    expect(tokensFor(crossed, () => "gitlab.acme.dev").map((t) => t.variable)).toEqual([
      "GITHUB_TOKEN",
    ])
    expect(tokensFor(crossed, () => "github.acme.dev").map((t) => t.variable)).toEqual([
      "GITLAB_TOKEN",
    ])
    expect(tokensFor(crossed, () => "github.com")).toEqual([])
    expect(tokensFor(crossed, () => "gitlab.com")).toEqual([])
  })
})
