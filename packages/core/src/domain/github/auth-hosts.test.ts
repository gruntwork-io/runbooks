import { describe, it, expect } from "bun:test"
import { Effect } from "effect"
import {
  DEFAULT_GITHUB_OAUTH_CLIENT_ID,
  detectCliCredentials,
  detectGhConfigHosts,
  oauthUnavailableMessage,
  parseGhHosts,
  resolveOAuthClientId,
} from "./auth.ts"
import { makeTestEnvironment } from "../../test-utils/TestEnvironment.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { Layer } from "effect"

const GHES = "ghes.example.com"
const GHEC = "acme.ghe.com"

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
