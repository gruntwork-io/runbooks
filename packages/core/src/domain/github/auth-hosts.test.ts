import { EnvPrefix } from "@runbooks/blocks-core/given"
import { describe, it, expect } from "bun:test"
import { Effect } from "effect"
import {
  DEFAULT_GITHUB_OAUTH_CLIENT_ID,
  detectCliCredentials,
  detectGhConfigHosts,
  githubEnvCredentialForHost,
  githubEnvTokenVarsForHost,
  oauthUnavailableMessage,
  parseGhHosts,
  resolveOAuthClientId,
} from "./auth.ts"
import { configuredGhHost, githubEnvBindings } from "../git/github-host.ts"
import { makeTestEnvironment } from "../../test-utils/TestEnvironment.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { Layer } from "effect"

const GHES = "ghes.example.com"
const GHEC = "acme.ghe.com"

describe("githubEnvBindings", () => {
  it("no GH_HOST → standard tokens bound to github.com, no enterprise binding", () => {
    expect(githubEnvBindings({})).toEqual({ standard: "github.com" })
    expect(githubEnvBindings({ GH_HOST: "  " })).toEqual({ standard: "github.com" })
  })

  it("GH_HOST=github.com → standard github.com", () => {
    expect(githubEnvBindings({ GH_HOST: "github.com" })).toEqual({ standard: "github.com" })
  })

  it("GH_HOST=<ghe.com tenant> → standard tokens bound to the tenant only", () => {
    expect(githubEnvBindings({ GH_HOST: GHEC })).toEqual({ standard: GHEC })
    expect(githubEnvBindings({ GH_HOST: "https://ACME.ghe.com/" })).toEqual({ standard: GHEC })
  })

  it("GH_HOST=<GHES> → standard github.com + enterprise GHES", () => {
    expect(githubEnvBindings({ GH_HOST: GHES })).toEqual({
      standard: "github.com",
      enterprise: GHES,
    })
    expect(githubEnvBindings({ GH_HOST: "GHES.example.com:8443" })).toEqual({
      standard: "github.com",
      enterprise: "ghes.example.com:8443",
    })
  })

  it("an unparseable GH_HOST binds NOTHING (never falls back to github.com)", () => {
    expect(githubEnvBindings({ GH_HOST: "ftp://ghes.example.com" })).toEqual({})
    expect(githubEnvBindings({ GH_HOST: "https://u:p@ghes.example.com" })).toEqual({})
    expect(githubEnvBindings({ GH_HOST: "not a host" })).toEqual({})
  })

  it("the prefixed variant is bound by <PREFIX>GH_HOST, never by GH_HOST", () => {
    expect(githubEnvBindings({ GH_HOST: GHES }, EnvPrefix.make("MYAPP_"))).toEqual({
      standard: "github.com",
    })
    expect(githubEnvBindings({ MYAPP_GH_HOST: GHES }, EnvPrefix.make("MYAPP_"))).toEqual({
      standard: "github.com",
      enterprise: GHES,
    })
    expect(githubEnvBindings({ MYAPP_GH_HOST: GHEC }, EnvPrefix.make("MYAPP_"))).toEqual({
      standard: GHEC,
    })
    expect(githubEnvBindings({ MYAPP_GH_HOST: "ftp://x" }, EnvPrefix.make("MYAPP_"))).toEqual({})
    expect(githubEnvBindings({ MYAPP_GH_HOST: GHES })).toEqual({ standard: "github.com" })
  })

  it("configuredGhHost returns the raw value (prefix-aware), blank as unset", () => {
    expect(configuredGhHost({ GH_HOST: "GHES.example.com" })).toBe("GHES.example.com")
    expect(configuredGhHost({ GH_HOST: "" })).toBeUndefined()
    expect(configuredGhHost({ GH_HOST: GHES }, EnvPrefix.make("MYAPP_"))).toBeUndefined()
    expect(configuredGhHost({ MYAPP_GH_HOST: GHES }, EnvPrefix.make("MYAPP_"))).toBe(GHES)
  })
})

describe("githubEnvTokenVarsForHost / githubEnvCredentialForHost — scoping matrix", () => {
  const ALL = {
    GITHUB_TOKEN: "ghp_dotcom",
    GH_TOKEN: "gho_dotcom2",
    GH_ENTERPRISE_TOKEN: "ghp_enterprise",
    GITHUB_ENTERPRISE_TOKEN: "ghp_enterprise2",
  }

  it("no GH_HOST: GITHUB_TOKEN only for github.com; enterprise tokens bound nowhere", () => {
    expect(githubEnvTokenVarsForHost("github.com", ALL)).toEqual(["GITHUB_TOKEN", "GH_TOKEN"])
    expect(githubEnvTokenVarsForHost(GHES, ALL)).toEqual([])
    expect(githubEnvTokenVarsForHost(GHEC, ALL)).toEqual([])
    expect(githubEnvCredentialForHost("github.com", ALL)?.token).toBe("ghp_dotcom")
    expect(githubEnvCredentialForHost(GHES, ALL)).toBeUndefined()
    expect(githubEnvCredentialForHost(GHEC, ALL)).toBeUndefined()
  })

  it("GH_HOST=GHES: GH_ENTERPRISE_TOKEN only for that GHES host; GITHUB_TOKEN still github.com only", () => {
    const env = { ...ALL, GH_HOST: GHES }
    expect(githubEnvTokenVarsForHost(GHES, env)).toEqual([
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
    ])
    expect(githubEnvCredentialForHost(GHES, env)).toEqual({
      token: "ghp_enterprise",
      envVar: "GH_ENTERPRISE_TOKEN",
    })
    expect(
      githubEnvCredentialForHost(GHES, { GITHUB_TOKEN: "ghp_dotcom", GH_HOST: GHES }),
    ).toBeUndefined()
    expect(githubEnvCredentialForHost("github.com", env)?.envVar).toBe("GITHUB_TOKEN")
    expect(
      githubEnvCredentialForHost("github.com", {
        GH_ENTERPRISE_TOKEN: "ghp_enterprise",
        GH_HOST: GHES,
      }),
    ).toBeUndefined()
    expect(githubEnvCredentialForHost("other-ghes.example.com", env)).toBeUndefined()
    expect(githubEnvCredentialForHost(GHEC, env)).toBeUndefined()
  })

  it("GITHUB_ENTERPRISE_TOKEN is the fallback for the GHES host (gh's order)", () => {
    const env = { GH_HOST: GHES, GITHUB_ENTERPRISE_TOKEN: "ghp_e2" }
    expect(githubEnvCredentialForHost(GHES, env)).toEqual({
      token: "ghp_e2",
      envVar: "GITHUB_ENTERPRISE_TOKEN",
    })
    const both = { GH_HOST: GHES, GH_ENTERPRISE_TOKEN: "a", GITHUB_ENTERPRISE_TOKEN: "b" }
    expect(githubEnvCredentialForHost(GHES, both)).toEqual({
      token: "a",
      envVar: "GH_ENTERPRISE_TOKEN",
    })
  })

  it("GH_HOST=<ghe.com>: GITHUB_TOKEN only for that tenant, NOT github.com", () => {
    const env = { ...ALL, GH_HOST: GHEC }
    expect(githubEnvCredentialForHost(GHEC, env)?.token).toBe("ghp_dotcom")
    expect(githubEnvCredentialForHost("github.com", env)).toBeUndefined()
    expect(githubEnvCredentialForHost("other.ghe.com", env)).toBeUndefined()
    expect(
      githubEnvCredentialForHost(GHEC, { GH_HOST: GHEC, GH_ENTERPRISE_TOKEN: "e" }),
    ).toBeUndefined()
  })

  it("the target host is normalized (case, URL form, api. origin)", () => {
    const env = { GH_HOST: GHES, GH_ENTERPRISE_TOKEN: "e", GITHUB_TOKEN: "d" }
    expect(githubEnvCredentialForHost("https://GHES.example.com/o/r", env)?.token).toBe("e")
    expect(githubEnvCredentialForHost("api.github.com", env)?.token).toBe("d")
  })

  it("an unparseable GH_HOST binds nothing — not even github.com", () => {
    const env = { ...ALL, GH_HOST: "ftp://ghes.example.com" }
    expect(githubEnvTokenVarsForHost("github.com", env)).toEqual([])
    expect(githubEnvCredentialForHost("github.com", env)).toBeUndefined()
    expect(githubEnvCredentialForHost(GHES, env)).toBeUndefined()
  })

  it("an unparseable target host yields nothing", () => {
    expect(githubEnvTokenVarsForHost("", ALL)).toEqual([])
    expect(githubEnvTokenVarsForHost("https://u:p@github.com", ALL)).toEqual([])
  })

  describe("prefix variant (bound by <PREFIX>GH_HOST)", () => {
    it("without <PREFIX>GH_HOST, <PREFIX>GITHUB_TOKEN binds to github.com only", () => {
      const env = { MYAPP_GITHUB_TOKEN: "p_dotcom", MYAPP_GH_ENTERPRISE_TOKEN: "p_ent" }
      expect(githubEnvTokenVarsForHost("github.com", env, EnvPrefix.make("MYAPP_"))).toEqual([
        "MYAPP_GITHUB_TOKEN",
        "MYAPP_GH_TOKEN",
      ])
      expect(githubEnvCredentialForHost("github.com", env, EnvPrefix.make("MYAPP_"))).toEqual({
        token: "p_dotcom",
        envVar: "MYAPP_GITHUB_TOKEN",
      })
      expect(githubEnvCredentialForHost(GHES, env, EnvPrefix.make("MYAPP_"))).toBeUndefined()
    })

    it("<PREFIX>GH_HOST=GHES binds <PREFIX>GH_ENTERPRISE_TOKEN to that host", () => {
      const env = {
        MYAPP_GH_HOST: GHES,
        MYAPP_GH_ENTERPRISE_TOKEN: "p_ent",
        MYAPP_GITHUB_TOKEN: "p_dotcom",
      }
      expect(githubEnvTokenVarsForHost(GHES, env, EnvPrefix.make("MYAPP_"))).toEqual([
        "MYAPP_GH_ENTERPRISE_TOKEN",
        "MYAPP_GITHUB_ENTERPRISE_TOKEN",
      ])
      expect(githubEnvCredentialForHost(GHES, env, EnvPrefix.make("MYAPP_"))).toEqual({
        token: "p_ent",
        envVar: "MYAPP_GH_ENTERPRISE_TOKEN",
      })
      expect(githubEnvCredentialForHost("github.com", env, EnvPrefix.make("MYAPP_"))?.token).toBe(
        "p_dotcom",
      )
      expect(
        githubEnvCredentialForHost(
          GHES,
          { MYAPP_GH_HOST: GHES, MYAPP_GITHUB_TOKEN: "p_dotcom" },
          EnvPrefix.make("MYAPP_"),
        ),
      ).toBeUndefined()
    })

    it("the unprefixed GH_HOST does NOT bind prefixed tokens", () => {
      const env = {
        GH_HOST: GHES,
        MYAPP_GH_ENTERPRISE_TOKEN: "p_ent",
        MYAPP_GITHUB_TOKEN: "p_dotcom",
      }
      expect(githubEnvCredentialForHost(GHES, env, EnvPrefix.make("MYAPP_"))).toBeUndefined()
      expect(githubEnvCredentialForHost("github.com", env, EnvPrefix.make("MYAPP_"))?.token).toBe(
        "p_dotcom",
      )
    })

    it("<PREFIX>GH_HOST=<ghe.com> binds <PREFIX>GITHUB_TOKEN to the tenant, not github.com", () => {
      const env = { MYAPP_GH_HOST: GHEC, MYAPP_GITHUB_TOKEN: "p" }
      expect(githubEnvCredentialForHost(GHEC, env, EnvPrefix.make("MYAPP_"))?.token).toBe("p")
      expect(
        githubEnvCredentialForHost("github.com", env, EnvPrefix.make("MYAPP_")),
      ).toBeUndefined()
    })

    it("<PREFIX>GH_HOST does not affect unprefixed tokens", () => {
      const env = { MYAPP_GH_HOST: GHEC, GITHUB_TOKEN: "d" }
      expect(githubEnvCredentialForHost("github.com", env)?.token).toBe("d")
      expect(githubEnvCredentialForHost(GHEC, env)).toBeUndefined()
    })

    it("an unparseable <PREFIX>GH_HOST binds no prefixed token", () => {
      const env = { MYAPP_GH_HOST: "ftp://x", MYAPP_GITHUB_TOKEN: "p" }
      expect(
        githubEnvCredentialForHost("github.com", env, EnvPrefix.make("MYAPP_")),
      ).toBeUndefined()
    })
  })
})

describe("detectCliCredentials(host)", () => {
  it("pins --hostname to the requested host and strips every token/host env var", async () => {
    const spawner = makeRecordingSpawner(() => ({
      lines: [{ line: "ghp_from_gh", source: "stdout" }],
      exitCode: 0,
    }))
    const layer = Layer.mergeAll(
      spawner.layer,
      makeTestEnvironment({
        GH_HOST: "elsewhere.example.com",
        GH_TOKEN: "x",
        GITHUB_TOKEN: "y",
        GH_ENTERPRISE_TOKEN: "z",
        GITHUB_ENTERPRISE_TOKEN: "w",
      }),
    )
    const token = await Effect.runPromise(detectCliCredentials(GHES).pipe(Effect.provide(layer)))
    expect(token).toBe("ghp_from_gh")
    expect(spawner.calls[0]!.args).toEqual(["auth", "token", "--hostname", GHES])
    const env = spawner.calls[0]!.env!
    for (const name of [
      "GH_HOST",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
    ]) {
      expect(env[name]).toBeUndefined()
    }
  })
})

const MULTI_HOST_YML = `
github.com:
    user: octocat
    oauth_token: gho_dotcom
    git_protocol: https
GHES.Example.com:
    user: alice
    oauth_token: ghp_ghes
acme.ghe.com:
    git_protocol: https
    user: bob
    users:
        bob:
            oauth_token: gho_tenant
        carol:
            oauth_token: gho_carol
keyring.example.com:
    user: dave
    git_protocol: https
`

describe("parseGhHosts", () => {
  it("lists every host (github.com + GHES + ghe.com), normalized", () => {
    expect(parseGhHosts(MULTI_HOST_YML).sort()).toEqual(
      ["acme.ghe.com", "ghes.example.com", "github.com", "keyring.example.com"].sort(),
    )
  })

  it("dedupes keys that normalize to the same host", () => {
    expect(parseGhHosts("github.com:\n  user: a\nGitHub.com:\n  user: b\n")).toEqual(["github.com"])
  })

  it("skips keys that are not parseable hosts", () => {
    expect(
      parseGhHosts("github.com:\n  user: a\n'ftp://bad':\n  user: b\n'u:p@x':\n  user: c\n"),
    ).toEqual(["github.com"])
  })

  it("is empty for invalid / non-mapping YAML", () => {
    expect(parseGhHosts("")).toEqual([])
    expect(parseGhHosts("- a\n- b\n")).toEqual([])
    expect(parseGhHosts(":\n  - [unclosed")).toEqual([])
  })
})

describe("detectGhConfigHosts", () => {
  const layer = Layer.mergeAll(
    makeTestEnvironment({ GH_CONFIG_DIR: "/cfg/gh" }),
    makeTestFileSystem({ "/cfg/gh/hosts.yml": MULTI_HOST_YML }),
  )

  it("lists all configured hosts", async () => {
    const hosts = await Effect.runPromise(detectGhConfigHosts().pipe(Effect.provide(layer)))
    expect(hosts).toContain("ghes.example.com")
    expect(hosts).toContain("acme.ghe.com")
    expect(hosts).toContain("github.com")
  })

  it("no hosts.yml → no hosts", async () => {
    const empty = Layer.mergeAll(
      makeTestEnvironment({ GH_CONFIG_DIR: "/none" }),
      makeTestFileSystem({}),
    )
    expect(await Effect.runPromise(detectGhConfigHosts().pipe(Effect.provide(empty)))).toEqual([])
  })
})

describe("resolveOAuthClientId", () => {
  it("github.com falls back to the Gruntwork default", () => {
    expect(resolveOAuthClientId("github.com")).toBe(DEFAULT_GITHUB_OAUTH_CLIENT_ID)
    expect(resolveOAuthClientId("github.com", "")).toBe(DEFAULT_GITHUB_OAUTH_CLIENT_ID)
    expect(resolveOAuthClientId("github.com", "   ")).toBe(DEFAULT_GITHUB_OAUTH_CLIENT_ID)
    expect(resolveOAuthClientId("github.com", "Iv1.custom")).toBe("Iv1.custom")
  })

  it("an enterprise host gets ONLY a configured client ID — never the github.com default", () => {
    expect(resolveOAuthClientId(GHES)).toBeUndefined()
    expect(resolveOAuthClientId(GHES, "  ")).toBeUndefined()
    expect(resolveOAuthClientId(GHEC)).toBeUndefined()
    expect(resolveOAuthClientId(GHES, "Iv1.ghes")).toBe("Iv1.ghes")
    expect(resolveOAuthClientId(GHEC, " Iv1.ghec ")).toBe("Iv1.ghec")
  })

  it("oauthUnavailableMessage names the host and the alternatives", () => {
    const msg = oauthUnavailableMessage(GHES)
    expect(msg).toContain(GHES)
    expect(msg).toContain(`gh auth login --hostname ${GHES}`)
    expect(msg.toLowerCase()).toContain("personal access token")
  })

  it("oauthUnavailableMessage ends with gh's command, the host quoted as a shell needs it, and names none it can't paste", () => {
    expect(oauthUnavailableMessage("[::1]:8443")).toMatch(
      / Use a personal access token instead, or run: gh auth login --hostname '\[::1\]:8443'$/,
    )
    const unsafe = oauthUnavailableMessage("ghes\x1b[2J.example")
    expect(unsafe).toMatch(/ Use a personal access token instead\.$/)
    expect(unsafe).not.toContain("gh auth login")
  })
})

describe("a gh hosts.yml of the wrong shape", () => {
  const withHostsYml = (content: string) =>
    Layer.mergeAll(
      makeTestEnvironment({ GH_CONFIG_DIR: "/cfg/gh" }),
      makeTestFileSystem({ "/cfg/gh/hosts.yml": content }),
    )

  const WRONG_ENTRIES: ReadonlyArray<readonly [string, string]> = [
    ["a number", "5"],
    ["a string", "gho_astoken"],
    ["a list", "[gho_a]"],
  ]

  for (const [label, entry] of WRONG_ENTRIES) {
    it(`a host whose entry is ${label} is no host, and the others stay`, async () => {
      const content = `github.com: ${entry}\n${GHES}:\n  oauth_token: ghp_ghes\n`
      expect(parseGhHosts(content)).toEqual([GHES])
      const layer = withHostsYml(content)
      expect(await Effect.runPromise(detectGhConfigHosts().pipe(Effect.provide(layer)))).toEqual([
        GHES,
      ])
    })
  }

  const HOLDING_ITSELF: ReadonlyArray<readonly [string, string]> = [
    ["a host's entry", "github.com: &gh\n  oauth_token: gho_loop\n  again: *gh\n"],
    ["the file", "&top\ngithub.com:\n  oauth_token: gho_loop\nself: *top\n"],
  ]

  for (const [label, content] of HOLDING_ITSELF) {
    it(`a file where an alias makes ${label} hold itself is no hosts file: no host`, async () => {
      expect(parseGhHosts(content)).toEqual([])
      const layer = withHostsYml(content)
      expect(await Effect.runPromise(detectGhConfigHosts().pipe(Effect.provide(layer)))).toEqual([])
    })
  }

  it("a host whose entry is null is a host", () => {
    expect(parseGhHosts("github.com:\n")).toEqual(["github.com"])
  })
})
