import { describe, it, expect } from "bun:test"
import { Effect } from "effect"
import { parseRemoteSource } from "../../remote-source.ts"
import { parseGitRemoteUrl } from "./remote-url.ts"
import {
  addressWithoutCredentials,
  gitCredentialUsername,
  isHttpRemoteUrl,
  isPlainHttpRemoteUrl,
  sameHttpOrigin,
  stripUrlCredentials,
  withGitConfig,
  withGitHttpAuth,
  withVariables,
} from "./url.ts"
import type { GitEnvironment } from "../../services/GitClient.ts"
import { gitSpawnEnv } from "./env.ts"

const TOKEN = "ghp_TESTTOKEN1234567890"

type Env = Readonly<Record<string, string | undefined>>

const configOf = (env: Env) =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i): readonly [string, string] => [
    env[`GIT_CONFIG_KEY_${i}`] ?? "",
    env[`GIT_CONFIG_VALUE_${i}`] ?? "",
  ])

const helped = (config: ReturnType<typeof configOf>) =>
  config.flatMap(([key]) => (/^credential\..+\.helper$/.test(key) ? [key] : []))

describe("gitCredentialUsername", () => {
  it("uses `oauth2` for GitLab", () => {
    expect(gitCredentialUsername("gitlab")).toBe("oauth2")
  })

  it("uses `x-access-token` for GitHub and when the provider is unknown", () => {
    expect(gitCredentialUsername("github")).toBe("x-access-token")
    expect(gitCredentialUsername(undefined)).toBe("x-access-token")
  })
})

describe("stripUrlCredentials", () => {
  it.each([
    [
      `https://x-access-token:${TOKEN}@github.com/owner/repo.git`,
      "https://github.com/owner/repo.git",
    ],
    [
      `https://oauth2:${TOKEN}@gitlab.example.com:8443/group/sub/proj.git`,
      "https://gitlab.example.com:8443/group/sub/proj.git",
    ],
    [`http://${TOKEN}@git.corp.net/team/repo`, "http://git.corp.net/team/repo"],
    [
      `ssh://git:${TOKEN}@gitlab.example.com:2222/group/proj.git`,
      "ssh://git@gitlab.example.com:2222/group/proj.git",
    ],
    [`git://anon:${TOKEN}@example.com/x.git`, "git://anon@example.com/x.git"],
    [
      `https://gitlab.example.com/group/proj.git?private_token=${TOKEN}`,
      "https://gitlab.example.com/group/proj.git",
    ],
    [`https://github.com/owner/repo.git#${TOKEN}`, "https://github.com/owner/repo.git"],
    [`ssh://git:${TOKEN}@example.com/x.git?token=${TOKEN}#${TOKEN}`, "ssh://git@example.com/x.git"],
    [
      `https://user:${TOKEN}/@github.com/owner/repo.git`,
      "https://[REDACTED]/@github.com/owner/repo.git",
    ],
    [
      `https://user:${TOKEN}?#@github.com/owner/repo.git`,
      "https://[REDACTED]/@github.com/owner/repo.git",
    ],
    [
      `https://oauth2:${TOKEN}@github.com:acme/repo.git`,
      "https://[REDACTED]/@github.com:acme/repo.git",
    ],
    [`ssh://git:${TOKEN}/@example.com/x.git`, "ssh://[REDACTED]/@example.com/x.git"],
    [`https://github.com:acme/repo.git?token=${TOKEN}`, "https://github.com:acme/repo.git"],
    [`git::https://user:${TOKEN}@host/r`, "git::https://host/r"],
    [` \tG\tiT::https://user:${TOKEN}@host/r`, "GiT::https://host/r"],
    [`git:: https://user:${TOKEN}@host/r`, "git:: https://host/r"],
    [`git::git::ssh://git:${TOKEN}@host/r`, "git::git::ssh://git@host/r"],
    [`git::https://user:${TOKEN}/@host/r`, "git::https://[REDACTED]/@host/r"],
  ])("removes what may be a secret from %s", (input, expected) => {
    const result = stripUrlCredentials(input)
    expect(result).toBe(expected)
    expect(result).not.toContain(TOKEN)
  })

  it.each([
    [`https://us/${TOKEN}:pw@host/r`, "https://[REDACTED]/@host/r"],
    [`https://u:12/${TOKEN}@host/r`, "https://[REDACTED]/@host/r"],
    [`https://u:${TOKEN}@ss@host/r`, "https://[REDACTED]/@host/r"],
    [` https://us/${TOKEN}@host/r?x=1`, "https://[REDACTED]/@host/r"],
    [`ht\ttps://us/${TOKEN}@host/r`, "https://[REDACTED]/@host/r"],
    [`https://${TOKEN}/@github.com/o/r`, "https://[REDACTED]/@github.com/o/r"],
    [`https://${TOKEN}\\@github.com/o/r`, "https://[REDACTED]/@github.com/o/r"],
    [`https://us/-/${TOKEN}@github.com/o/r`, "https://[REDACTED]/@github.com/o/r"],
    [`https://u:12/-/${TOKEN}@github.com/o/r`, "https://[REDACTED]/@github.com/o/r"],
    [`https://us?${TOKEN}@github.com/o/r`, "https://[REDACTED]/@github.com/o/r"],
    [`https://u:12?${TOKEN}@github.com/o/r`, "https://[REDACTED]/@github.com/o/r"],
    [`https://${TOKEN}#@github.com/o/r`, "https://[REDACTED]/@github.com/o/r"],
    [`https://u:12#${TOKEN}@github.com/o/r`, "https://[REDACTED]/@github.com/o/r"],
    [`git::https://us?${TOKEN}@github.com/o/r`, "git::https://[REDACTED]/@github.com/o/r"],
  ])("shows nothing before the last @ of an address it refuses: %s", (address, shown) => {
    expect(stripUrlCredentials(address)).toBe(shown)
  })

  it("shows neither the user nor the password of a Windows domain login", () => {
    const address = `https://CORP\\me:${TOKEN}@host/tfs/Coll/_git/repo`
    const shown = "https://[REDACTED]/@host/tfs/Coll/_git/repo"
    expect(stripUrlCredentials(address)).toBe(shown)
    expect(addressWithoutCredentials(address)).toBe(shown)
  })

  it.each(["https", "ssh", "git", "hg"])(
    "keeps a %s address that the URL parser refuses one that every reader refuses",
    (scheme) => {
      const shown = stripUrlCredentials(`${scheme}://me:${TOKEN}/word@github.com/owner/repo.git`)
      expect(URL.canParse(shown)).toBe(false)
      expect(parseGitRemoteUrl(shown)).toBeUndefined()
      expect(Effect.runSync(Effect.result(parseRemoteSource(shown)))._tag).toBe("Failure")
    },
  )

  it.each([
    "ssh://github.com/?@[evil.example]",
    "ssh://git@github.com/x@[evil.example]/../o/r.git?x",
    "ssh://git:pw@github.com/x@[evil.example]/../o/r.git",
    "ssh://git@github.com/o/r.git?x@[evil.example]/y",
    "ssh://git@github.com/o/r.git#x@[evil.example]/y",
    "github.com:o/r.git?@[evil.example]:y",
    "ssh://git@github.com/o/r.git?x\n@[evil.example]/y",
    "ssh://evil.example:%2f@github.com/o/r.git",
  ])("gives nothing to read for %j, whose host is hidden in what it takes out", (url) => {
    expect(parseGitRemoteUrl(url)).toBeUndefined()
    expect(stripUrlCredentials(url)).toBe("[REDACTED]")
    expect(parseGitRemoteUrl("[REDACTED]")).toBeUndefined()
  })

  it.each([
    ["one slash", "https:/me@github.com/o/r.git"],
    ["no slash", "https:me@github.com/o/r.git"],
    ["one slash and a query", "https:/github.com/o/r.git?a"],
    ["a password and another scheme's one slash", "ftp:/me:pw@github.com/o/r.git"],
    ["a fragment on a short address", "github.com:o/r.git#x"],
    ["a query on a short address", "github.com:o/r.git?x"],
    ["a fragment that is a short address's whole path", "myalias:#x/o/r"],
  ])("shows nothing that reads as another host or path: %s", (_, url) => {
    expect(stripUrlCredentials(url)).toBe("[REDACTED]")
  })

  it("returns a credential-free http(s) URL exactly as given", () => {
    for (const url of ["https://github.com/owner/repo", "https://GitHub.com/owner/repo.git"]) {
      expect(stripUrlCredentials(url)).toBe(url)
    }
  })

  it.each([
    "ssh://git@gitlab.example.com:2222/group/proj.git",
    "git@github.com:owner/repo.git",
    "git://example.com/x.git",
    "/srv/git/repo.git",
    "/srv/me@work/repo.git",
    "https://github.com:acme/repo.git",
    "",
    "not a url",
  ])("leaves %p unchanged", (url) => {
    expect(stripUrlCredentials(url)).toBe(url)
  })
})

describe("withGitHttpAuth", () => {
  const base = { PATH: "/usr/bin", GIT_TERMINAL_PROMPT: "0" }

  it("authenticates an https URL through env-based git config", () => {
    const env = withGitHttpAuth(
      base,
      "https://gitlab.example.com:8443/group/proj.git",
      TOKEN,
      "oauth2",
    )

    expect(env).toEqual({
      ...base,
      RUNBOOKS_GIT_USERNAME: "oauth2",
      RUNBOOKS_GIT_TOKEN: TOKEN,
      RUNBOOKS_GIT_ORIGIN: "https://gitlab.example.com:8443",
      GIT_CONFIG_COUNT: "7",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.https://gitlab.example.com:8443.helper",
      GIT_CONFIG_VALUE_1: expect.stringContaining("$RUNBOOKS_GIT_TOKEN"),
      GIT_CONFIG_KEY_2: "http.https://gitlab.example.com:8443/.extraHeader",
      GIT_CONFIG_VALUE_2: "",
      GIT_CONFIG_KEY_3: "http.https://gitlab.example.com:8443/.proactiveAuth",
      GIT_CONFIG_VALUE_3: "none",
      GIT_CONFIG_KEY_4: "http.https://gitlab.example.com:8443/group/proj.git.proactiveAuth",
      GIT_CONFIG_VALUE_4: "none",
      GIT_CONFIG_KEY_5: "url.https://gitlab.example.com:8443/group/proj.git.insteadOf",
      GIT_CONFIG_VALUE_5: "https://gitlab.example.com:8443/group/proj.git",
      GIT_CONFIG_KEY_6: "url.https://gitlab.example.com:8443/group/proj.git.pushInsteadOf",
      GIT_CONFIG_VALUE_6: "https://gitlab.example.com:8443/group/proj.git",
    })
  })

  it("holds each setting it is given after its own, as one for a longer address wins over the origin's", () => {
    const longer = ["http.https://github.com/owner.proactiveauth", "none"] as const
    const url = "https://github.com/owner/repo.git"
    const config = configOf(withGitHttpAuth(base, url, TOKEN, "me", [[url, url]], [longer]))
    expect(config.slice(3, 5)).toEqual([["http.https://github.com/.proactiveAuth", "none"], longer])
  })

  it("compares the host itself where its name has an underscore, as no setting for it alone reaches git", () => {
    const config = configOf(withGitHttpAuth(base, "https://My_Host/o/r", TOKEN))
    expect(helped(config)).toEqual([])
    expect(config.slice(0, 2)).toEqual([
      ["credential.helper", ""],
      ["credential.helper", expect.stringContaining(`= "$RUNBOOKS_GIT_ORIGIN" ]`)],
    ])
    expect(config.at(-1)).toEqual(["url.https://my_host/o/r.pushInsteadOf", "https://My_Host/o/r"])
  })

  it("defaults the username to `x-access-token`", () => {
    const env = withGitHttpAuth(base, "https://github.com/owner/repo.git", TOKEN)
    expect(env.RUNBOOKS_GIT_USERNAME).toBe("x-access-token")
  })

  it("keeps the token out of the config, and gives it to the origin alone, in place of the login the address holds", () => {
    const address = "https://olduser:oldpass@github.com/owner/repo.git"
    const config = configOf(withGitHttpAuth(base, address, TOKEN))

    expect(JSON.stringify(config)).not.toContain(TOKEN)
    expect(helped(config)).toEqual(["credential.https://github.com.helper"])
    expect(config.slice(-2)).toEqual([
      ["url.https://github.com/owner/repo.git.insteadOf", address],
      ["url.https://github.com/owner/repo.git.pushInsteadOf", address],
    ])
  })

  it("takes the login out of the address git makes of the one it is given, on that origin alone, and turns on an empty login where a .netrc may be", () => {
    const given = "https://github.com/owner/repo.git"
    const rewritten = (reached: string, netrc = false) =>
      configOf(
        withGitHttpAuth(base, given, TOKEN, undefined, [[given, reached]], [], netrc),
      ).filter(([key]) => key.startsWith("url.") || key.endsWith(".emptyAuth"))
    for (const reached of ["https://old:pass@github.com/m/r.git", "https://GitHub.com:443/m/r.git"])
      for (const [netrc, emptyAuth] of [
        [false, []],
        [true, ["http.https://github.com/", "http.https://github.com/m/r.git"]],
      ] as const)
        expect(rewritten(reached, netrc)).toEqual([
          ...emptyAuth.map((at) => [`${at}.emptyAuth`, "true"] as const),
          ["url.https://github.com/m/r.git.insteadOf", given],
          ["url.https://github.com/m/r.git.pushInsteadOf", given],
        ])
    expect(rewritten("https://old:pass@git.example.com/owner/repo.git")).toEqual([])
    expect(rewritten("git@github.com:owner/repo.git")).toEqual([])
  })

  it("appends after config entries the environment already carries", () => {
    const withExisting = {
      ...base,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "user.name",
      GIT_CONFIG_VALUE_1: "Someone",
    }

    const env = withGitHttpAuth(withExisting, "https://github.com/owner/repo.git", TOKEN)

    expect(env.GIT_CONFIG_COUNT).toBe("9")
    expect(env.GIT_CONFIG_KEY_0).toBe("core.autocrlf")
    expect(env.GIT_CONFIG_KEY_1).toBe("user.name")
    expect(env.GIT_CONFIG_KEY_2).toBe("credential.helper")
    expect(env.GIT_CONFIG_KEY_4).toBe("http.https://github.com/.extraHeader")
    expect(withExisting.GIT_CONFIG_COUNT).toBe("2")
  })

  it.each([
    "ssh://git@gitlab.example.com:2222/group/proj.git",
    "git@github.com:owner/repo.git",
    "git://example.com/x.git",
    "file:///srv/git/repo.git",
    "/srv/git/repo.git",
    "not a url",
  ])("returns the environment unchanged for the non-http(s) URL %p", (url) => {
    expect(withGitHttpAuth(base, url, TOKEN)).toBe(base)
  })

  it("returns the environment unchanged when there is no token", () => {
    expect(withGitHttpAuth(base, "https://github.com/owner/repo.git", undefined)).toBe(base)
    expect(withGitHttpAuth(base, "https://github.com/owner/repo.git", "")).toBe(base)
  })
})

describe("isHttpRemoteUrl", () => {
  it.each([
    "https://github.com/o/r.git",
    "http://127.0.0.1:8080/o\\r.git",
    "HTTPS://GitHub.com/o/r",
  ])("is true for %s, which withGitHttpAuth attaches a token to", (url) => {
    expect(isHttpRemoteUrl(url)).toBe(true)
    expect(withGitHttpAuth({}, url, "tok").RUNBOOKS_GIT_TOKEN).toBe("tok")
  })

  it.each(["git@github.com:o/r.git", "ssh://git@github.com/o/r.git", "/srv/git/o/r.git", ""])(
    "is false for %j, which never gets a token",
    (url) => {
      expect(isHttpRemoteUrl(url)).toBe(false)
      expect(withGitHttpAuth({}, url, "tok")).toEqual({})
    },
  )
})

describe("isPlainHttpRemoteUrl", () => {
  it.each([
    "http://gitlab.corp/g/p.git",
    "HTTP://GitLab.corp/g/p.git",
    "http:gitlab.corp/g/p.git",
    "http:/gitlab.corp/g/p.git",
    "ht\ttp://gitlab.corp/g/p.git",
  ])("is true for %j", (url) => {
    expect(isPlainHttpRemoteUrl(url)).toBe(true)
    const env = withGitHttpAuth({}, url, "tok")
    expect(env.GIT_CONFIG_KEY_1).toBe("credential.http://gitlab.corp.helper")
  })

  it.each([
    "https://gitlab.corp/g/p.git",
    "git@gitlab.corp:g/p.git",
    "ssh://git@gitlab.corp/g/p.git",
    "",
  ])("is false for %j", (url) => {
    expect(isPlainHttpRemoteUrl(url)).toBe(false)
  })
})

describe("sameHttpOrigin", () => {
  it("matches http(s) URLs by scheme, host and port only", () => {
    expect(
      sameHttpOrigin("https://github.com/a/b.git", "https://x-access-token:t@GitHub.com:443/c/d"),
    ).toBe(true)
    expect(sameHttpOrigin("http://127.0.0.1:8080/r.git", "http://127.0.0.1:8080/other.git")).toBe(
      true,
    )
  })

  it("rejects a different host, port or scheme, and non-http URLs", () => {
    expect(sameHttpOrigin("https://github.com/a/b.git", "https://ghe.example.com/a/b.git")).toBe(
      false,
    )
    expect(sameHttpOrigin("https://host:8443/a.git", "https://host/a.git")).toBe(false)
    expect(sameHttpOrigin("https://github.com/a.git", "http://github.com/a.git")).toBe(false)
    expect(sameHttpOrigin("ssh://git@github.com/a.git", "ssh://git@github.com/a.git")).toBe(false)
    expect(sameHttpOrigin("git@github.com:a/b.git", "https://github.com/a/b.git")).toBe(false)
    expect(sameHttpOrigin("", "")).toBe(false)
  })
})

describe("a GitEnvironment", () => {
  it("is what gitSpawnEnv built, or that with variables added by url.ts, and no plain record or spread copy of one", () => {
    const built = gitSpawnEnv({}, "linux")
    const start = (env: GitEnvironment) => env
    const { ...copy } = built
    const more: Record<string, string> = { GIT_CONFIG_COUNT: "0" }
    // @ts-expect-error a plain record has no guard
    start({ PATH: "/usr/bin" })
    // @ts-expect-error a copy may leave a guard out
    start(copy)
    // @ts-expect-error a variable added by hand could replace a guard
    start({ ...copy, GIT_CONFIG_COUNT: "0" })
    // @ts-expect-error a record spread over it could replace any guard
    start({ ...copy, ...more })
    for (const env of [
      withGitConfig(built, [["core.quotePath", "true"]]),
      withGitHttpAuth(built, "https://github.com/acme/infra", "fake-token"),
      withVariables(built, { GIT_AUTHOR_NAME: "Someone" }),
    ])
      expect(start(env)).toMatchObject({ GIT_TERMINAL_PROMPT: "0" })
  })

  it("takes no GIT_CONFIG variable and no guard's key written out in a call", () => {
    const built = gitSpawnEnv({}, "linux")
    // @ts-expect-error the count says how many guards git reads
    withVariables(built, { GIT_CONFIG_COUNT: "0" })
    // @ts-expect-error git reads config from it
    withVariables(built, { GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='true'" })
    // @ts-expect-error it could replace a guard's key
    withVariables(built, { GIT_CONFIG_KEY_0: "user.name" })
    // @ts-expect-error a guard's key
    withGitConfig(built, [["core.fsmonitor", "true"]])
    // @ts-expect-error a guard's key, in another case
    withGitConfig(built, [["core.fsMonitor", "true"]])
    withGitConfig(built, [
      ["user.name", "x"],
      // @ts-expect-error a guard's key after another entry
      ["core.fsmonitor", "true"],
    ])
    withGitConfig(built, [
      // @ts-expect-error a guard's key before another entry
      ["core.fsmonitor", "true"],
      ["user.name", "x"],
    ])
    const either = { GIT_AUTHOR_NAME: "x" } as
      | { GIT_AUTHOR_NAME: string }
      | { GIT_CONFIG_COUNT: string }
    // @ts-expect-error it may be the count
    withVariables(built, either)
    // @ts-expect-error Windows reads it as the count
    withVariables(built, { git_config_count: "0" })
  })

  it("leaves out a GIT_CONFIG variable known only at run time, in any case", () => {
    const built: Readonly<Record<string, string | undefined>> = gitSpawnEnv({}, "linux")
    const variables: Record<string, string> = {
      GIT_CONFIG_COUNT: "0",
      git_config_parameters: "'core.fsmonitor'='true'",
      GIT_AUTHOR_NAME: "Someone",
    }
    expect(withVariables(built, variables)).toEqual({ ...built, GIT_AUTHOR_NAME: "Someone" })
  })

  it("leaves out a guard's key known only at run time, and counts the entries it keeps", () => {
    const built: Readonly<Record<string, string | undefined>> = gitSpawnEnv({}, "linux")
    const entries: Array<[string, string]> = [
      ["Core.FSMonitor", "true"],
      ["core.quotePath", "true"],
      ["safe.bareRepository", "all"],
      ["protocol.ext.allow", "always"],
      ["user.name", "Someone"],
    ]
    expect(withGitConfig(built, entries)).toEqual({
      ...built,
      GIT_CONFIG_COUNT: "8",
      GIT_CONFIG_KEY_3: "core.quotePath",
      GIT_CONFIG_VALUE_3: "true",
      GIT_CONFIG_KEY_4: "user.name",
      GIT_CONFIG_VALUE_4: "Someone",
      GIT_CONFIG_KEY_5: "core.fsmonitor",
      GIT_CONFIG_VALUE_5: "false",
      GIT_CONFIG_KEY_6: "safe.bareRepository",
      GIT_CONFIG_VALUE_6: "explicit",
      GIT_CONFIG_KEY_7: "protocol.ext.allow",
      GIT_CONFIG_VALUE_7: "never",
    })
  })

  it("writes the guards again after what it adds to an environment that ends in them", () => {
    const built = gitSpawnEnv({}, "linux")
    const keys = (env: Readonly<Record<string, string | undefined>>) =>
      Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => env[`GIT_CONFIG_KEY_${i}`])
    const guards = ["core.fsmonitor", "safe.bareRepository", "protocol.ext.allow"]
    const auth = [
      "credential.helper",
      "credential.https://github.com.helper",
      "http.https://github.com/.extraHeader",
      "http.https://github.com/.proactiveAuth",
      "http.https://github.com/acme/infra.proactiveAuth",
      "url.https://github.com/acme/infra.insteadOf",
      "url.https://github.com/acme/infra.pushInsteadOf",
    ]
    const url = "https://github.com/acme/infra"
    const included = withGitConfig(built, [["include.path", "/elsewhere"]])

    expect(keys(included)).toEqual([...guards, "include.path", ...guards])
    expect(keys(withGitHttpAuth(built, url, TOKEN))).toEqual([...guards, ...auth, ...guards])
    expect(keys(withGitHttpAuth(included, url, TOKEN))).toEqual([
      ...guards,
      "include.path",
      ...guards,
      ...auth,
      ...guards,
    ])
  })

  it("adds the entries alone to an environment that doesn't end in the guards", () => {
    expect(withGitConfig({}, [["user.name", "x"]])).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "x",
    })
  })

  it("reads no more than the last entries of a count of any size", () => {
    expect(withGitConfig({ GIT_CONFIG_COUNT: "999999999" }, [["user.name", "x"]])).toEqual({
      GIT_CONFIG_COUNT: "1000000000",
      GIT_CONFIG_KEY_999999999: "user.name",
      GIT_CONFIG_VALUE_999999999: "x",
    })
  })
})
