import { describe, expect, it } from "bun:test"
import { Effect, Layer, Redacted } from "effect"
import { makeTestEnvironment } from "../../test-utils/TestEnvironment.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner, type SpawnResponse } from "../../test-utils/TestSpawner.ts"
import { githubHosts, providerOfHost, tokenForHost } from "./hostToken.ts"

const GHES = "ghes.example.com"
const GHEC = "acme.ghe.com"
const HOSTS_YML = `github.com:\n    user: octocat\n${GHES}:\n    user: alice\n`
const GLAB_YML = "hosts:\n    git.corp.net:\n        token: glpat-from-the-file\n"

const printed = (line: string): SpawnResponse => ({
  lines: [{ line, source: "stdout" }],
  exitCode: 0,
})

const machine = (
  env: Record<string, string> = {},
  files: Record<string, string> = {},
  logins: Record<string, string> = {},
) => {
  const spawner = makeRecordingSpawner((command, args) => {
    const host = args[args.indexOf(command === "gh" ? "--hostname" : "--host") + 1] ?? ""
    const token = logins[host]
    return token === undefined ? { lines: [], exitCode: 1 } : printed(token)
  })
  const services = Layer.mergeAll(
    makeTestEnvironment(env),
    makeTestFileSystem(files),
    spawner.layer,
  )
  const provider = (host: string) =>
    Effect.flatMap(githubHosts, (known) => providerOfHost(host, known))
  return {
    calls: spawner.calls,
    hosts: () => Effect.runPromise(githubHosts.pipe(Effect.provide(services))),
    provider: (host: string) => Effect.runPromise(provider(host).pipe(Effect.provide(services))),
    token: (host: string) =>
      Effect.runPromise(
        Effect.flatMap(provider(host), (named) =>
          named === undefined ? Effect.succeed(undefined) : tokenForHost(named, host),
        ).pipe(
          Effect.map((token) => (token === undefined ? undefined : Redacted.value(token))),
          Effect.provide(services),
        ),
      ),
  }
}

describe("tokenForHost", () => {
  it("takes GITHUB_TOKEN before GH_TOKEN, and either before gh's login", async () => {
    const gh = { "github.com": "gho_x" }
    expect(await machine({ GITHUB_TOKEN: "a", GH_TOKEN: "b" }, {}, gh).token("github.com")).toBe(
      "a",
    )
    expect(await machine({ GH_TOKEN: "b" }, {}, gh).token("github.com")).toBe("b")
    expect(await machine({}, {}, gh).token("github.com")).toBe("gho_x")
  })

  it("sends a GitHub Enterprise Server its own token, never GITHUB_TOKEN", async () => {
    const both = machine({ GH_HOST: GHES, GH_ENTERPRISE_TOKEN: "e", GITHUB_TOKEN: "d" })
    expect(await both.token(GHES)).toBe("e")
    expect(await both.token("github.com")).toBe("d")
    expect(await machine({ GH_HOST: GHES, GITHUB_TOKEN: "d" }).token(GHES)).toBeUndefined()
  })

  it("asks gh for the login of an Enterprise Server its hosts.yml lists", async () => {
    const h = machine(
      { GH_CONFIG_DIR: "/cfg", GITHUB_TOKEN: "d" },
      { "/cfg/hosts.yml": HOSTS_YML },
      { [GHES]: "ghp_ghes" },
    )
    expect(await h.token(GHES)).toBe("ghp_ghes")
    expect(await h.token(GHES.toUpperCase())).toBe("ghp_ghes")
  })

  it("sends a ghe.com tenant GITHUB_TOKEN only when GH_HOST names it", async () => {
    expect(await machine({ GITHUB_TOKEN: "d" }).token(GHEC)).toBeUndefined()
    expect(await machine({ GITHUB_TOKEN: "d", GH_HOST: GHEC }).token(GHEC)).toBe("d")
    expect(await machine({ GITHUB_TOKEN: "d" }, {}, { [GHEC]: "gho_t" }).token(GHEC)).toBe("gho_t")
  })

  it("sends GITLAB_TOKEN to the host GITLAB_HOST names alone, and glab's login to the others", async () => {
    const h = machine(
      { GITLAB_TOKEN: "bound", GITLAB_HOST: "git.corp.example" },
      {},
      { "gitlab.com": "glpat-cli" },
    )
    expect(await h.token("git.corp.example")).toBe("bound")
    expect(await h.token("gitlab.com")).toBe("glpat-cli")
    expect(await machine({ GITLAB_TOKEN: "saas" }).token("GitLab.com")).toBe("saas")
  })

  it("asks no tool for a host nothing names, and sends it nothing", async () => {
    const h = machine(
      { GITHUB_TOKEN: "d", GITLAB_TOKEN: "y", GH_ENTERPRISE_TOKEN: "e" },
      {},
      { [GHES]: "ghp_ghes", "bitbucket.org": "x" },
    )
    expect(await h.token(GHES)).toBeUndefined()
    expect(await h.token("bitbucket.org")).toBeUndefined()
    expect(h.calls).toEqual([])
  })

  it.each([
    ["github.com.evil.example", 0],
    ["evilgithub.com", 0],
    [`${GHES}:8443`, 0],
    ["gitlab.com:8443", 1],
  ])(
    "sends %s no token of the host its name resembles, and asks a tool only for that very host",
    async (host, asked) => {
      const h = machine(
        { GITHUB_TOKEN: "d", GITLAB_TOKEN: "y", GH_HOST: GHES, GH_ENTERPRISE_TOKEN: "e" },
        {},
        { "github.com": "gho_x", "gitlab.com": "glpat-cli", [GHES]: "ghp_ghes" },
      )
      expect(await h.token(host)).toBeUndefined()
      expect(h.calls.map(({ args }) => args.at(-1))).toEqual(Array(asked).fill(host))
    },
  )

  it("takes no token from gh's or glab's own files", async () => {
    const files = {
      "/cfg/hosts.yml": "github.com:\n    oauth_token: gho_from_the_file\n",
      "/home/u/.config/glab-cli/config.yml": GLAB_YML,
    }
    const h = machine({ GH_CONFIG_DIR: "/cfg", HOME: "/home/u" }, files)
    expect(await h.token("github.com")).toBeUndefined()
    expect(await h.token("git.corp.net")).toBeUndefined()
  })
})

describe("providerOfHost", () => {
  it("knows github.com, ghe.com's tenants, gh's hosts and GH_HOST as GitHub", async () => {
    for (const host of ["github.com", "GitHub.com", GHEC])
      expect(await machine().provider(host)).toBe("github")
    const listed = machine({ GH_CONFIG_DIR: "/cfg" }, { "/cfg/hosts.yml": HOSTS_YML })
    expect(await listed.provider(GHES)).toBe("github")
    expect(await machine({ GH_HOST: `https://${GHES}/` }).provider(GHES)).toBe("github")
  })

  it("knows gitlab.com, glab's hosts and GITLAB_HOST as GitLab", async () => {
    const h = machine(
      { HOME: "/home/u", GITLAB_HOST: "code.example" },
      { "/home/u/.config/glab-cli/config.yml": GLAB_YML },
    )
    for (const host of ["gitlab.com", "git.corp.net", "code.example"])
      expect(await h.provider(host)).toBe("gitlab")
  })

  it("places no other host", async () => {
    for (const host of [GHES, "bitbucket.org", ""])
      expect(await machine().provider(host)).toBeUndefined()
  })
})

describe("githubHosts", () => {
  it("lists gh's hosts, then GH_HOST when it is a host", async () => {
    const files = { "/cfg/hosts.yml": HOSTS_YML }
    expect(
      await machine({ GH_CONFIG_DIR: "/cfg", GH_HOST: "Code.example" }, files).hosts(),
    ).toEqual(["github.com", GHES, "code.example"])
    expect(await machine({ GH_HOST: "ftp://x" }).hosts()).toEqual([])
  })
})
