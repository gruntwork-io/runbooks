import { describe, it, expect } from "bun:test"
import { Redacted, Schema } from "effect"
import { BLOCK_ENV, BlockId } from "@runbooks/blocks-core/contract"
import { EnvPrefix } from "@runbooks/blocks-core/given"
import { GIT_PROVIDER_FACTS } from "./providers.ts"
import { FORGE_TOKEN_ENV_VARS, hostsNamed, tokensFor, variablesTokens } from "./token-host.ts"

const blockId = Schema.decodeSync(BlockId)

const MYAPP = EnvPrefix.make("MYAPP_")

const prefixed = (prefix: string, env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).map(([name, value]) => [`${prefix}${name}`, value]))

const redacted = (env: Record<string, string>) =>
  Object.fromEntries(Object.entries(env).map(([name, value]) => [name, Redacted.make(value)]))

const read = (
  env: Record<string, string>,
  sources: Record<string, string> = {},
  reads: Parameters<typeof variablesTokens>[2] = {},
) =>
  variablesTokens(
    redacted(env),
    new Map(
      Object.entries(sources).map(([name, block]) => [
        name,
        block === BLOCK_ENV ? BLOCK_ENV : blockId(block),
      ]),
    ),
    reads,
  ).map(({ provider, variable, token, host, hostVariable, plainHttp, isFor, source }) => ({
    provider,
    variable,
    token: Redacted.value(token),
    host,
    hostVariable,
    plainHttp,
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

  it("reads plain strings too, and gives the token redacted", () => {
    const [token] = variablesTokens(
      { GITHUB_TOKEN: "a", GITHUB_HOST: undefined, GH_HOST: "acme.ghe.com" },
      new Map(),
    )
    expect(token).toMatchObject({ variable: "GITHUB_TOKEN", host: "acme.ghe.com" })
    expect(Redacted.isRedacted(token?.token)).toBe(true)
  })

  describe.each(["", MYAPP] as const)("with the prefix %j", (prefix) => {
    const boundBy = (token: string, hosts: Record<string, string>) =>
      read(prefixed(prefix, { [token]: "t", ...hosts }), {}, { prefix }).map(
        ({ variable, host, hostVariable, isFor }) => ({ variable, host, hostVariable, isFor }),
      )
    const named = (variable: string | undefined) =>
      variable === undefined ? undefined : `${prefix}${variable}`

    it.each([
      [{}, "github.com", undefined, "for github.com"],
      [{ GITHUB_HOST: " " }, "github.com", undefined, "for github.com"],
      [{ GH_HOST: "  " }, "github.com", undefined, "for github.com"],
      [
        { GITHUB_HOST: "https://GHE.acme.dev/x" },
        "ghe.acme.dev",
        "GITHUB_HOST",
        `for ghe.acme.dev, as ${prefix}GITHUB_HOST says`,
      ],
      [
        { GITHUB_HOST: "http://ghe.acme.dev" },
        "ghe.acme.dev",
        "GITHUB_HOST",
        `for ghe.acme.dev, as ${prefix}GITHUB_HOST says`,
      ],
      [
        { GH_HOST: "github.com" },
        "github.com",
        "GH_HOST",
        `for github.com, as ${prefix}GH_HOST says`,
      ],
      [
        { GH_HOST: "https://ACME.ghe.com/" },
        "acme.ghe.com",
        "GH_HOST",
        `for acme.ghe.com, as ${prefix}GH_HOST says`,
      ],
      [{ GH_HOST: "ghe.acme.dev" }, "github.com", undefined, "for github.com"],
      [
        { GITHUB_HOST: "ghe.acme.dev", GH_HOST: "acme.ghe.com" },
        "ghe.acme.dev",
        "GITHUB_HOST",
        `for ghe.acme.dev, as ${prefix}GITHUB_HOST says`,
      ],
      [
        { GITHUB_HOST: "ghe.acme.dev", GH_HOST: "ghe.acme.dev" },
        "ghe.acme.dev",
        "GITHUB_HOST",
        `for ghe.acme.dev, as ${prefix}GITHUB_HOST says`,
      ],
      [
        { GITHUB_HOST: "not a host" },
        undefined,
        undefined,
        `for no host, as ${prefix}GITHUB_HOST names none Runbooks can read`,
      ],
      [
        { GH_HOST: "ftp://acme.ghe.com" },
        undefined,
        undefined,
        `for no host, as ${prefix}GH_HOST names none Runbooks can read`,
      ],
      [
        { GH_HOST: "https://u:p@ghe.acme.dev" },
        undefined,
        undefined,
        `for no host, as ${prefix}GH_HOST names none Runbooks can read`,
      ],
    ] as const)("binds GitHub's token by %j to %j", (hosts, host, variable, isFor) => {
      expect(boundBy("GITHUB_TOKEN", hosts)).toEqual([
        { variable: `${prefix}GITHUB_TOKEN`, host, hostVariable: named(variable), isFor },
      ])
    })

    it.each([
      [
        { GH_HOST: "GHE.acme.dev" },
        "ghe.acme.dev",
        "GH_HOST",
        `for ghe.acme.dev, as ${prefix}GH_HOST says`,
      ],
      [
        { GH_HOST: "ghe.acme.dev:8443" },
        "ghe.acme.dev:8443",
        "GH_HOST",
        `for ghe.acme.dev:8443, as ${prefix}GH_HOST says`,
      ],
      [
        { GH_HOST: "ghe.acme.dev", GITHUB_HOST: "https://GHE.acme.dev/" },
        "ghe.acme.dev",
        "GH_HOST",
        `for ghe.acme.dev, as ${prefix}GH_HOST says`,
      ],
      [
        { GH_HOST: "ghe.acme.dev", GITHUB_HOST: "other.acme.dev" },
        undefined,
        undefined,
        `for no host, as ${prefix}GITHUB_HOST names another host than ${prefix}GH_HOST`,
      ],
      [
        { GH_HOST: "ghe.acme.dev", GITHUB_HOST: "github.com" },
        undefined,
        undefined,
        `for no host, as ${prefix}GITHUB_HOST names another host than ${prefix}GH_HOST`,
      ],
      [
        { GH_HOST: "ghe.acme.dev", GITHUB_HOST: "not a host" },
        undefined,
        undefined,
        `for no host, as ${prefix}GITHUB_HOST names none Runbooks can read`,
      ],
      [
        { GH_HOST: "not a host" },
        undefined,
        undefined,
        `for no host, as ${prefix}GH_HOST names none Runbooks can read`,
      ],
      ...[
        {},
        { GITHUB_HOST: "ghe.acme.dev" },
        { GH_HOST: " " },
        { GH_HOST: "github.com" },
        { GH_HOST: "acme.ghe.com" },
        { GH_HOST: "acme.ghe.com", GITHUB_HOST: "acme.ghe.com" },
      ].map(
        (hosts) =>
          [
            hosts,
            undefined,
            undefined,
            `for no host, as ${prefix}GH_HOST names no GitHub Enterprise Server`,
          ] as const,
      ),
    ] as const)("binds GitHub's enterprise token by %j to %j", (hosts, host, variable, isFor) => {
      for (const token of ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"])
        expect(boundBy(token, hosts)).toEqual([
          { variable: `${prefix}${token}`, host, hostVariable: named(variable), isFor },
        ])
    })

    it.each([
      [{}, "gitlab.com", undefined, "for gitlab.com"],
      [{ GITLAB_HOST: " " }, "gitlab.com", undefined, "for gitlab.com"],
      [
        { GITLAB_HOST: "", GITLAB_URI: "https://git.acme.dev/" },
        "git.acme.dev",
        "GITLAB_URI",
        `for git.acme.dev, as ${prefix}GITLAB_URI says`,
      ],
      [
        { GITLAB_HOST: "one.acme.dev", GITLAB_URI: "two.acme.dev", GL_HOST: "three.acme.dev" },
        "one.acme.dev",
        "GITLAB_HOST",
        `for one.acme.dev, as ${prefix}GITLAB_HOST says`,
      ],
      [
        { GITLAB_URI: "one.acme.dev", GL_HOST: "two.acme.dev" },
        "one.acme.dev",
        "GITLAB_URI",
        `for one.acme.dev, as ${prefix}GITLAB_URI says`,
      ],
      [
        { GL_HOST: "git.acme.dev:8443" },
        "git.acme.dev:8443",
        "GL_HOST",
        `for git.acme.dev:8443, as ${prefix}GL_HOST says`,
      ],
      [
        { GITLAB_HOST: "HTTP://git.acme.dev" },
        undefined,
        undefined,
        `for no host, as ${prefix}GITLAB_HOST names an instance over plain http:// and the token goes only over https`,
      ],
      [
        { GITLAB_HOST: "user:pass@git.acme.dev" },
        undefined,
        undefined,
        `for no host, as ${prefix}GITLAB_HOST names none Runbooks can read`,
      ],
      [
        { GITLAB_HOST: "git.acme.dev:badport", GL_HOST: "git.acme.dev" },
        undefined,
        undefined,
        `for no host, as ${prefix}GITLAB_HOST names none Runbooks can read`,
      ],
    ] as const)("binds GitLab's token by %j to %j", (hosts, host, variable, isFor) => {
      expect(boundBy("GITLAB_TOKEN", hosts)).toEqual([
        { variable: `${prefix}GITLAB_TOKEN`, host, hostVariable: named(variable), isFor },
      ])
    })

    it.each([
      [{ GITLAB_HOST: "HTTP://GitLab.corp.example/x" }, "http://gitlab.corp.example"],
      [{ GL_HOST: "http://gitlab.corp.example:8080" }, "http://gitlab.corp.example:8080"],
      [{ GITLAB_HOST: "https://gitlab.corp.example" }, undefined],
      [{ GITLAB_HOST: "ftp://gitlab.corp.example" }, undefined],
      [{ GITLAB_HOST: "gitlab.corp.example", GL_HOST: "http://other.example" }, undefined],
      [{}, undefined],
    ] as const)("gives the plain http address %j names, %j", (hosts, plainHttp) => {
      expect(
        read(prefixed(prefix, { GITLAB_TOKEN: "t", ...hosts }), {}, { prefix }).map(
          (token) => token.plainHttp,
        ),
      ).toEqual([plainHttp])
    })

    it("reads its own token and host variables, and none with another prefix or without one", () => {
      const other = prefix === "" ? "MYAPP_" : ""
      const hosts = {
        GITHUB_HOST: "ghe.acme.dev",
        GH_HOST: "ghe.acme.dev",
        GL_HOST: "git.acme.dev",
      }
      const tokens = { GITHUB_TOKEN: "a", GH_ENTERPRISE_TOKEN: "b", GITLAB_TOKEN: "c" }
      expect(
        read({ ...prefixed(prefix, tokens), ...prefixed(other, hosts) }, {}, { prefix }).map(
          ({ variable, host }) => [variable, host],
        ),
      ).toEqual([
        [`${prefix}GITHUB_TOKEN`, "github.com"],
        [`${prefix}GH_ENTERPRISE_TOKEN`, undefined],
        [`${prefix}GITLAB_TOKEN`, "gitlab.com"],
      ])
      expect(
        read(
          { ...prefixed(other, tokens), ...prefixed(prefix, hosts) },
          {},
          { variables: FORGE_TOKEN_ENV_VARS, prefix },
        ),
      ).toEqual([])
    })

    it.each([
      [{}, { "github.com": "GITHUB_TOKEN", "gitlab.com": "GITLAB_TOKEN" }],
      [
        { GH_HOST: "ghe.acme.dev" },
        {
          "github.com": "GITHUB_TOKEN",
          "ghe.acme.dev": "GH_ENTERPRISE_TOKEN",
          "gitlab.com": "GITLAB_TOKEN",
        },
      ],
      [
        { GH_HOST: "acme.ghe.com" },
        { "acme.ghe.com": "GITHUB_TOKEN", "gitlab.com": "GITLAB_TOKEN" },
      ],
      [{ GH_HOST: "ftp://ghe.acme.dev" }, { "gitlab.com": "GITLAB_TOKEN" }],
      [
        { GITHUB_HOST: "ghe.acme.dev" },
        { "ghe.acme.dev": "GITHUB_TOKEN", "gitlab.com": "GITLAB_TOKEN" },
      ],
      [
        { GITHUB_HOST: "ghe.acme.dev", GH_HOST: "ghe.acme.dev" },
        { "ghe.acme.dev": "GITHUB_TOKEN", "gitlab.com": "GITLAB_TOKEN" },
      ],
      [
        { GITHUB_HOST: "other.acme.dev", GH_HOST: "ghe.acme.dev" },
        { "other.acme.dev": "GITHUB_TOKEN", "gitlab.com": "GITLAB_TOKEN" },
      ],
      [
        { GITLAB_HOST: "git.acme.dev" },
        { "github.com": "GITHUB_TOKEN", "git.acme.dev": "GITLAB_TOKEN" },
      ],
      [{ GITLAB_HOST: "git.acme.dev:badport" }, { "github.com": "GITHUB_TOKEN" }],
      [{ GITLAB_HOST: "http://git.acme.dev" }, { "github.com": "GITHUB_TOKEN" }],
    ] as const)(
      "of every token beside %j, one goes to each of %j and none to another host",
      (hosts, sent) => {
        const tokens = variablesTokens(
          redacted(
            prefixed(prefix, {
              ...Object.fromEntries(FORGE_TOKEN_ENV_VARS.map((name) => [name, `fake-${name}`])),
              ...hosts,
            }),
          ),
          new Map(),
          { variables: FORGE_TOKEN_ENV_VARS, prefix },
        )
        const targets = [
          "github.com",
          "ghe.acme.dev",
          "other.acme.dev",
          "acme.ghe.com",
          "other.ghe.com",
          "gitlab.com",
          "git.acme.dev",
          "http://gitlab.com",
          "http://git.acme.dev",
          "",
        ]
        expect(
          targets.flatMap((host) =>
            tokensFor(tokens, () => host).map(({ variable }) => [host, variable]),
          ),
        ).toEqual(Object.entries(sent).map(([host, variable]) => [host, `${prefix}${variable}`]))
      },
    )
  })

  it.each([
    [{ GITLAB_TOKEN: "a", GITLAB_ACCESS_TOKEN: "b", OAUTH_TOKEN: "c" }, "", "GITLAB_TOKEN"],
    [{ GITLAB_ACCESS_TOKEN: "b", OAUTH_TOKEN: "c" }, "", "GITLAB_ACCESS_TOKEN"],
    [{ GITLAB_TOKEN: " ", OAUTH_TOKEN: "c" }, "", "OAUTH_TOKEN"],
    [{ GITLAB_TOKEN: " ", MYAPP_GITLAB_TOKEN: "x" }, "", undefined],
    [{ MYAPP_GITLAB_TOKEN: "a", MYAPP_GITLAB_ACCESS_TOKEN: "b" }, MYAPP, "MYAPP_GITLAB_TOKEN"],
    [
      { MYAPP_GITLAB_TOKEN: "\t", MYAPP_GITLAB_ACCESS_TOKEN: "b", GITLAB_TOKEN: "x" },
      MYAPP,
      "MYAPP_GITLAB_ACCESS_TOKEN",
    ],
    [{ MYAPP_OAUTH_TOKEN: "c", OAUTH_TOKEN: "x" }, MYAPP, undefined],
    [{ GH_TOKEN: "b", GITHUB_TOKEN: "a" }, "", "GITHUB_TOKEN"],
    [{ MYAPP_GITHUB_TOKEN: "", MYAPP_GH_TOKEN: "b" }, MYAPP, "MYAPP_GH_TOKEN"],
    [{ GITHUB_ENTERPRISE_TOKEN: "b", GH_ENTERPRISE_TOKEN: "a" }, "", "GH_ENTERPRISE_TOKEN"],
  ] as const)(
    "of %j with the prefix %j reads %j, in whatever order the caller names them",
    (env, prefix, variable) => {
      for (const variables of [FORGE_TOKEN_ENV_VARS, [...FORGE_TOKEN_ENV_VARS].reverse()])
        expect(read(env, {}, { variables, prefix }).map((token) => token.variable)).toEqual(
          variable === undefined ? [] : [variable],
        )
    },
  )

  it("reads GH_ENTERPRISE_TOKEN beside GITHUB_TOKEN for the Enterprise Server GH_HOST names, unless GITHUB_HOST names another host", () => {
    const both = { GITHUB_TOKEN: "s", GH_ENTERPRISE_TOKEN: " e ", GH_HOST: "GHE.acme.dev" }
    const standard = { provider: "github", variable: "GITHUB_TOKEN", token: "s" }
    const enterprise = { provider: "github", variable: "GH_ENTERPRISE_TOKEN", token: "e" }
    for (const [hosts, standardHost, enterpriseHost] of [
      [{}, "github.com", "ghe.acme.dev"],
      [{ GITHUB_HOST: "ghe.acme.dev" }, "ghe.acme.dev", "ghe.acme.dev"],
      [{ GITHUB_HOST: "other.acme.dev" }, "other.acme.dev", undefined],
    ] as const)
      expect(read({ ...both, ...hosts })).toEqual([
        expect.objectContaining({ ...standard, host: standardHost }),
        expect.objectContaining({ ...enterprise, host: enterpriseHost }),
      ])
  })

  it("reads only the token variables the caller names", () => {
    const env = { GH_TOKEN: "a", GH_ENTERPRISE_TOKEN: "b", GITLAB_ACCESS_TOKEN: "c" }
    const names = (variables?: ReadonlyArray<string>) =>
      read(env, {}, variables === undefined ? {} : { variables }).map(({ variable }) => variable)
    expect(names()).toEqual(["GH_TOKEN", "GH_ENTERPRISE_TOKEN"])
    expect(names(GIT_PROVIDER_FACTS.github.tokenVariables)).toEqual(["GH_TOKEN"])
    expect(names(GIT_PROVIDER_FACTS.gitlab.tokenVariables)).toEqual([])
    expect(names(FORGE_TOKEN_ENV_VARS)).toEqual([
      "GH_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITLAB_ACCESS_TOKEN",
    ])
  })

  it("holds a prefixed token to the host its own block gave", () => {
    const env = { MYAPP_GITHUB_TOKEN: "t", MYAPP_GITHUB_HOST: "ghe.acme.dev" }
    expect(
      read(env, { MYAPP_GITHUB_TOKEN: "login", MYAPP_GITHUB_HOST: "login" }, { prefix: MYAPP }),
    ).toEqual([expect.objectContaining({ host: "ghe.acme.dev", source: "login" })])
    expect(
      read(env, { MYAPP_GITHUB_TOKEN: "login", MYAPP_GITHUB_HOST: "script" }, { prefix: MYAPP }),
    ).toEqual([
      expect.objectContaining({
        host: undefined,
        hostVariable: undefined,
        isFor: "for no host, as script gave MYAPP_GITHUB_HOST and login gave MYAPP_GITHUB_TOKEN",
      }),
    ])
    expect(
      read(env, { MYAPP_GITHUB_TOKEN: "login" }, { prefix: MYAPP }).map(({ host }) => host),
    ).toEqual(["github.com"])
  })

  it("gives no plain http address that another source than the token's named or could have named", () => {
    const plainHttp = (env: Record<string, string>, sources: Record<string, string>) =>
      read({ GITLAB_TOKEN: "t", ...env }, { GITLAB_TOKEN: "login", ...sources }).map(
        (token) => token.plainHttp,
      )
    const named = { GITLAB_URI: "http://git.acme.dev" }
    expect(plainHttp(named, { GITLAB_URI: "login" })).toEqual(["http://git.acme.dev"])
    expect(plainHttp(named, { GITLAB_URI: "script" })).toEqual([undefined])
    expect(
      plainHttp({ ...named, GITLAB_HOST: "" }, { GITLAB_URI: "login", GITLAB_HOST: "script" }),
    ).toEqual([undefined])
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
    expect(
      read(
        { GITLAB_TOKEN: "t", GL_HOST: "git.acme.dev" },
        { GITLAB_TOKEN: "login", GL_HOST: BLOCK_ENV },
      ),
    ).toEqual([
      expect.objectContaining({
        host: undefined,
        isFor: `for no host, as ${BLOCK_ENV} gave GL_HOST and login gave GITLAB_TOKEN`,
      }),
    ])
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
    for (const block of [BLOCK_ENV, "login"])
      expect(
        read(
          { GITHUB_TOKEN: "t", GH_HOST: "ghe.acme.dev" },
          { GITHUB_TOKEN: block, GH_HOST: "script" },
        ),
      ).toEqual([expect.objectContaining({ host: "github.com", isFor: "for github.com" })])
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
    expect(
      blank(
        { GITHUB_TOKEN: "t", GITHUB_HOST: " " },
        { GITHUB_TOKEN: "login", GITHUB_HOST: BLOCK_ENV },
      ),
    ).toEqual([`for no host, as ${BLOCK_ENV} set GITHUB_HOST blank and login gave GITHUB_TOKEN`])
    expect(
      blank({ GITHUB_TOKEN: "t", GH_HOST: "" }, { GITHUB_TOKEN: "login", GH_HOST: "script" }),
    ).toEqual(["for no host, as script set GH_HOST blank and login gave GITHUB_TOKEN"])
    expect(
      blank(
        { GITLAB_TOKEN: "t", GITLAB_HOST: "" },
        { GITLAB_TOKEN: "login", GITLAB_HOST: "script" },
      ),
    ).toEqual(["for no host, as script set GITLAB_HOST blank and login gave GITLAB_TOKEN"])
    expect(
      blank(
        { GITLAB_TOKEN: "t", GITLAB_URI: "" },
        { GITLAB_TOKEN: "login", GITLAB_URI: BLOCK_ENV },
      ),
    ).toEqual([`for no host, as ${BLOCK_ENV} set GITLAB_URI blank and login gave GITLAB_TOKEN`])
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

  it("leaves out each token and host of the person's own of a provider the runbook gives a token of, a blank one too, and keeps the other provider's", () => {
    const own = {
      GITHUB_TOKEN: "own",
      GH_TOKEN: "own",
      GITHUB_ENTERPRISE_TOKEN: "own",
      GH_ENTERPRISE_TOKEN: "own",
      GITHUB_HOST: "own.acme.dev",
      GH_HOST: "own.acme.dev",
    }
    const ownGitLab = {
      GITLAB_TOKEN: "own",
      GITLAB_HOST: "own.example",
      GITLAB_URI: "own.example",
      GL_HOST: "own.example",
    }
    const from = (given: Record<string, string>, person: Record<string, string>, block: string) =>
      read(
        { ...person, ...given },
        Object.fromEntries(Object.keys(given).map((name) => [name, block])),
      ).map(({ variable, token, host }) => ({ variable, token, host }))
    for (const block of [BLOCK_ENV, "script"]) {
      for (const variable of ["GITHUB_TOKEN", "GH_TOKEN"]) {
        expect(from({ [variable]: "t" }, own, block)).toEqual([
          { variable, token: "t", host: "github.com" },
        ])
        expect(from({ [variable]: "t", GH_HOST: "acme.ghe.com" }, own, block)).toEqual([
          { variable, token: "t", host: "acme.ghe.com" },
        ])
        expect(from({ [variable]: " " }, own, block)).toEqual([])
      }
      for (const variable of ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
        expect(from({ [variable]: "t", GH_HOST: "ghe.acme.dev" }, own, block)).toEqual([
          { variable, token: "t", host: "ghe.acme.dev" },
        ])
        expect(read({ ...own, [variable]: "t" }, { [variable]: block })).toEqual([
          expect.objectContaining({
            variable,
            token: "t",
            host: undefined,
            isFor: "for no host, as GH_HOST names no GitHub Enterprise Server",
          }),
        ])
      }
      expect(from({ GITLAB_TOKEN: "t" }, ownGitLab, block)).toEqual([
        { variable: "GITLAB_TOKEN", token: "t", host: "gitlab.com" },
      ])
      for (const variable of ["GITLAB_HOST", "GITLAB_URI", "GL_HOST"])
        expect(
          from({ GITLAB_TOKEN: "t", [variable]: "git.acme.dev" }, ownGitLab, block),
          variable,
        ).toEqual([{ variable: "GITLAB_TOKEN", token: "t", host: "git.acme.dev" }])
      expect(from({ GITLAB_TOKEN: "" }, ownGitLab, block)).toEqual([])
      expect(from({ GITHUB_TOKEN: "" }, { ...own, ...ownGitLab }, block)).toEqual([
        { variable: "GITLAB_TOKEN", token: "own", host: "own.example" },
      ])
      expect(from({ GITLAB_TOKEN: "" }, { ...own, ...ownGitLab }, block)).toEqual([
        { variable: "GITHUB_TOKEN", token: "own", host: "own.acme.dev" },
        { variable: "GH_ENTERPRISE_TOKEN", token: "own", host: "own.acme.dev" },
      ])
    }
  })

  it.each([
    ["GITHUB_TOKEN", "GITHUB_HOST"],
    ["GITHUB_TOKEN", "GH_HOST"],
    ["GITLAB_TOKEN", "GITLAB_HOST"],
    ["GITLAB_TOKEN", "GITLAB_URI"],
    ["GITLAB_TOKEN", "GL_HOST"],
  ])("binds the person's own %s to no host the runbook names in %s", (token, variable) => {
    for (const block of [BLOCK_ENV, "script"])
      for (const host of ["other.ghe.com", "ghe.other.dev"])
        expect(read({ [token]: "own", [variable]: host }, { [variable]: block }), host).toEqual([
          expect.objectContaining({
            host: undefined,
            isFor: `for no host, as ${block} gave ${variable} and no block gave ${token}`,
          }),
        ])
  })
})

describe("whose a variable's token is", () => {
  const own = (source: string | undefined) =>
    variablesTokens(
      { GITHUB_TOKEN: Redacted.make("a") },
      new Map(
        source === undefined
          ? []
          : [["GITHUB_TOKEN", source === BLOCK_ENV ? BLOCK_ENV : blockId(source)]],
      ),
    ).map((token) => [token.own, token.source])

  it("is the person's own only when neither a block nor the block's env gave the variable", () => {
    expect(own(undefined)).toEqual([[true, undefined]])
    expect(own(BLOCK_ENV)).toEqual([[false, undefined]])
    expect(own("github")).toEqual([[false, blockId("github")]])
  })
})

describe("hostsNamed", () => {
  it.each([
    [{}, [], undefined],
    [{ GITHUB_HOST: " ", GH_HOST: "", GITLAB_HOST: " " }, [], undefined],
    [
      { GITHUB_HOST: "https://GHE.acme.dev/x", GH_HOST: "acme.ghe.com" },
      ["ghe.acme.dev", "acme.ghe.com"],
      undefined,
    ],
    [{ GITHUB_HOST: "ghe.acme.dev", GH_HOST: "http://ghe.acme.dev" }, ["ghe.acme.dev"], undefined],
    [{ GITHUB_HOST: "not a host", GH_HOST: "ghe.acme.dev" }, ["ghe.acme.dev"], undefined],
    [{ GITLAB_HOST: "one.acme.dev", GITLAB_URI: "two.acme.dev" }, [], "one.acme.dev"],
    [{ GITLAB_HOST: "", GL_HOST: "http://git.acme.dev:8080" }, [], "git.acme.dev:8080"],
    [{ GITLAB_HOST: "ftp://git.acme.dev", GL_HOST: "git.acme.dev" }, [], undefined],
  ] as const)("of %j are GitHub's %j and GitLab's %j", (env, github, gitlab) => {
    expect(hostsNamed(env)).toEqual({ github, gitlab })
    expect(hostsNamed(prefixed(MYAPP, env), MYAPP)).toEqual({ github, gitlab })
    expect(hostsNamed(env, MYAPP)).toEqual({ github: [], gitlab: undefined })
  })

  it("are read from redacted values too", () => {
    expect(
      hostsNamed({
        GH_HOST: Redacted.make("ghe.acme.dev"),
        GL_HOST: Redacted.make("git.acme.dev"),
      }),
    ).toEqual({ github: ["ghe.acme.dev"], gitlab: "git.acme.dev" })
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
