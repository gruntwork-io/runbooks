import { describe, it, expect } from "bun:test"
import { Effect } from "effect"
import {
  cliScopes,
  GH_ENV_OVERRIDES,
  detectTokenType,
  detectEnvCredentials,
  detectCliCredentials,
  detectHostsYmlCredentials,
  parseGhCliScopes,
  parseGhHostsToken,
  resolveGhHostsPath,
  ENV_PREFIX_PATTERN,
} from "./auth.ts"
import { makeTestEnvironment } from "../../test-utils/TestEnvironment.ts"
import { makeTestSpawner, makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { Layer } from "effect"
import { COLLECTED_OUTPUT_BOUNDS, type OutputLine } from "../../services/ProcessSpawner.ts"

const GH_READS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_HOST",
]

const stderrFlood: OutputLine[] = Array.from(
  { length: COLLECTED_OUTPUT_BOUNDS.lines + 1 },
  (_, i) => ({
    line: `warning: ${i}`,
    source: "stderr",
  }),
)

describe("detectTokenType", () => {
  it("identifies classic PAT", () => {
    expect(detectTokenType("ghp_abc123")).toBe("classic_pat")
  })

  it("identifies fine-grained PAT", () => {
    expect(detectTokenType("github_pat_abc123")).toBe("fine_grained_pat")
  })

  it("identifies OAuth token", () => {
    expect(detectTokenType("gho_abc123")).toBe("oauth")
  })

  it("identifies GitHub App installation token", () => {
    expect(detectTokenType("ghs_abc123")).toBe("github_app")
  })

  it("identifies GitHub App user-to-server token", () => {
    expect(detectTokenType("ghu_abc123")).toBe("github_app")
  })

  it("returns unknown for unrecognized prefix", () => {
    expect(detectTokenType("random_token")).toBe("unknown")
  })

  it("returns unknown for empty string", () => {
    expect(detectTokenType("")).toBe("unknown")
  })
})

describe("detectEnvCredentials", () => {
  // Precedence is GITHUB_TOKEN > GH_TOKEN, but gh prefers GH_TOKEN, so the divergence shows via shadowedVar.
  it("returns GITHUB_TOKEN when set", async () => {
    const layer = makeTestEnvironment({ GITHUB_TOKEN: "ghp_test123" })
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result).toEqual({ token: "ghp_test123", envVar: "GITHUB_TOKEN" })
  })

  it("falls back to GH_TOKEN when GITHUB_TOKEN is missing", async () => {
    const layer = makeTestEnvironment({ GH_TOKEN: "gho_fallback" })
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result).toEqual({ token: "gho_fallback", envVar: "GH_TOKEN" })
  })

  it("prefers GITHUB_TOKEN over GH_TOKEN and flags the shadowed var", async () => {
    const layer = makeTestEnvironment({
      GITHUB_TOKEN: "ghp_primary",
      GH_TOKEN: "gho_secondary",
    })
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result?.token).toBe("ghp_primary")
    expect(result?.envVar).toBe("GITHUB_TOKEN")
    expect(result?.shadowedVar).toBe("GH_TOKEN")
  })

  it("does not flag shadowing when both vars hold the SAME token", async () => {
    const layer = makeTestEnvironment({
      GITHUB_TOKEN: "ghp_same",
      GH_TOKEN: "ghp_same",
    })
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result?.shadowedVar).toBeUndefined()
  })

  it("returns undefined when neither is set", async () => {
    const layer = makeTestEnvironment({})
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })
})

describe("detectEnvCredentials — {env:{prefix}} variant", () => {
  it("looks up <PREFIX>GITHUB_TOKEN then <PREFIX>GH_TOKEN", async () => {
    const layer = makeTestEnvironment({
      MYAPP_GH_TOKEN: "gho_prefixed",
      GITHUB_TOKEN: "ghp_ambient",
    })
    const result = await Effect.runPromise(
      detectEnvCredentials("github.com", "MYAPP_").pipe(Effect.provide(layer)),
    )
    expect(result).toEqual({ token: "gho_prefixed", envVar: "MYAPP_GH_TOKEN" })
  })

  it("prefers <PREFIX>GITHUB_TOKEN over <PREFIX>GH_TOKEN", async () => {
    const layer = makeTestEnvironment({
      MYAPP_GITHUB_TOKEN: "ghp_first",
      MYAPP_GH_TOKEN: "gho_second",
    })
    const result = await Effect.runPromise(
      detectEnvCredentials("github.com", "MYAPP_").pipe(Effect.provide(layer)),
    )
    expect(result?.envVar).toBe("MYAPP_GITHUB_TOKEN")
  })

  it("never falls back to the unprefixed vars", async () => {
    const layer = makeTestEnvironment({ GITHUB_TOKEN: "ghp_ambient" })
    const result = await Effect.runPromise(
      detectEnvCredentials("github.com", "MYAPP_").pipe(Effect.provide(layer)),
    )
    expect(result).toBeUndefined()
  })

  it("treats an allowlist-violating prefix as absent (defense in depth)", async () => {
    const layer = makeTestEnvironment({ lower_GITHUB_TOKEN: "ghp_x" })
    const result = await Effect.runPromise(
      detectEnvCredentials("github.com", "lower_").pipe(Effect.provide(layer)),
    )
    expect(result).toBeUndefined()
  })

  it("ENV_PREFIX_PATTERN allows uppercase snake prefixes ending in underscore only", () => {
    expect(ENV_PREFIX_PATTERN.test("MYAPP_")).toBe(true)
    expect(ENV_PREFIX_PATTERN.test("CI_BUILD2_")).toBe(true)
    expect(ENV_PREFIX_PATTERN.test("MYAPP")).toBe(false)
    expect(ENV_PREFIX_PATTERN.test("myapp_")).toBe(false)
    expect(ENV_PREFIX_PATTERN.test("1APP_")).toBe(false)
    expect(ENV_PREFIX_PATTERN.test("A B_")).toBe(false)
    expect(ENV_PREFIX_PATTERN.test("")).toBe(false)
  })
})

describe("detectCliCredentials", () => {
  it("pins the read to github.com and strips ambient tokens from the child env", async () => {
    const { layer, calls } = makeRecordingSpawner(() => ({
      lines: [{ line: "ghp_cli_token", source: "stdout" }],
      exitCode: 0,
    }))
    const env = makeTestEnvironment({
      GITHUB_TOKEN: "ghp_ambient",
      GH_TOKEN: "gho_ambient",
      PATH: "/usr/bin",
    })

    const result = await Effect.runPromise(
      detectCliCredentials().pipe(Effect.provide(Layer.merge(layer, env))),
    )

    expect(result).toBe("ghp_cli_token")
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual(["auth", "token", "--hostname", "github.com"])
    expect(calls[0]!.env).toBeDefined()
    expect(calls[0]!.env!.GITHUB_TOKEN).toBeUndefined()
    expect(calls[0]!.env!.GH_TOKEN).toBeUndefined()
    expect(calls[0]!.env!.GH_PROMPT_DISABLED).toBe("1")
    expect(calls[0]!.env!.GH_NO_UPDATE_NOTIFIER).toBe("1")
    expect(calls[0]!.env!.NO_COLOR).toBe("1")
    expect(calls[0]!.env!.PATH).toBe("/usr/bin")
  })

  it("returns undefined when command fails", async () => {
    const layer = Layer.merge(
      makeTestSpawner([
        {
          command: "gh",
          args: ["auth", "token", "--hostname", "github.com"],
          outputLines: [],
          exitCode: 1,
        },
      ]),
      makeTestEnvironment(),
    )

    const result = await Effect.runPromise(detectCliCredentials().pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })

  it("reads the token past a flood of warnings on standard error", async () => {
    const { layer } = makeRecordingSpawner(() => ({
      lines: [...stderrFlood, { line: "ghp_cli_token", source: "stdout" }],
      exitCode: 0,
    }))
    const result = await Effect.runPromise(
      detectCliCredentials().pipe(Effect.provide(Layer.merge(layer, makeTestEnvironment()))),
    )
    expect(result).toBe("ghp_cli_token")
  })
})

describe("cliScopes", () => {
  it("reads the scopes gh prints on standard error, ahead of a flood of warnings there", async () => {
    const { layer } = makeRecordingSpawner(() => ({
      lines: [
        { line: "github.com", source: "stderr" },
        { line: "  - Token scopes: 'repo', 'workflow'", source: "stderr" },
        ...stderrFlood,
      ],
      exitCode: 0,
    }))
    const result = await Effect.runPromise(
      cliScopes().pipe(Effect.provide(Layer.merge(layer, makeTestEnvironment()))),
    )
    expect(result).toEqual(["repo", "workflow"])
  })

  it("runs gh with the hygiene env: no ambient token or host, prompts off", async () => {
    const { layer, calls } = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    const ambient = Object.fromEntries(GH_READS.map((name) => [name, "ambient"]))
    await Effect.runPromise(
      cliScopes().pipe(
        Effect.provide(Layer.merge(layer, makeTestEnvironment({ ...ambient, PATH: "/usr/bin" }))),
      ),
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]!.env).toEqual({ PATH: "/usr/bin", ...GH_ENV_OVERRIDES.set })
  })
})

describe("GH_ENV_OVERRIDES", () => {
  it("unsets each variable gh reads a token or a host from, and sets none of them", () => {
    for (const name of GH_READS) {
      expect(GH_ENV_OVERRIDES.unset).toContain(name)
      expect(Object.keys(GH_ENV_OVERRIDES.set)).not.toContain(name)
    }
  })
})

describe("parseGhCliScopes (gh auth status output)", () => {
  const cases: Array<{ name: string; input: string; expected: string[] | undefined }> = [
    {
      name: "standard output with multiple scopes",
      input: `github.com
  ✓ Logged in to github.com account josh-padnick (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'`,
      expected: ["gist", "read:org", "repo", "workflow"],
    },
    {
      name: "single scope",
      input: `github.com
  ✓ Logged in to github.com account user (keyring)
  - Token scopes: 'repo'`,
      expected: ["repo"],
    },
    {
      name: "scopes without quotes",
      input: `github.com
  - Token scopes: repo, gist, read:org`,
      expected: ["repo", "gist", "read:org"],
    },
    {
      name: "singular Token scope (no s)",
      input: `github.com
  - Token scope: 'repo'`,
      expected: ["repo"],
    },
    {
      name: "no scopes line returns undefined",
      input: `github.com
  ✓ Logged in to github.com account user (keyring)
  - Active account: true`,
      expected: undefined,
    },
    { name: "empty input returns undefined", input: "", expected: undefined },
    {
      name: "scopes with double quotes",
      input: `github.com
  - Token scopes: "repo", "gist"`,
      expected: ["repo", "gist"],
    },
    {
      name: "mixed quotes",
      input: `github.com
  - Token scopes: 'repo', "gist", read:org`,
      expected: ["repo", "gist", "read:org"],
    },
    {
      name: "scopes with extra whitespace",
      input: `github.com
  - Token scopes:   'repo'  ,  'gist'  ,  'workflow'  `,
      expected: ["repo", "gist", "workflow"],
    },
  ]

  for (const tc of cases) {
    it(tc.name, () => {
      expect(parseGhCliScopes(tc.input)).toEqual(tc.expected)
    })
  }
})

describe("gh hosts.yml fallback", () => {
  it("resolves EXACTLY ONE path in gh's order: GH_CONFIG_DIR > XDG_CONFIG_HOME/gh > ~/.config/gh", () => {
    // gh uses one config directory with no fall-through: a set GH_CONFIG_DIR with no hosts.yml means no gh config.
    expect(
      resolveGhHostsPath({
        env: { GH_CONFIG_DIR: "/custom/gh", XDG_CONFIG_HOME: "/xdg", HOME: "/home/u" },
        platform: "linux",
      }),
    ).toBe("/custom/gh/hosts.yml")
    expect(
      resolveGhHostsPath({ env: { XDG_CONFIG_HOME: "/xdg", HOME: "/home/u" }, platform: "linux" }),
    ).toBe("/xdg/gh/hosts.yml")
    expect(resolveGhHostsPath({ env: { HOME: "/home/u" }, platform: "linux" })).toBe(
      "/home/u/.config/gh/hosts.yml",
    )
    expect(resolveGhHostsPath({ env: {}, platform: "linux" })).toBeUndefined()
  })

  it("finds hosts.yml under %APPDATA% on Windows, and in the home folder without APPDATA", () => {
    const env = { APPDATA: "/users/u/AppData/Roaming", USERPROFILE: "/users/u" }
    expect(resolveGhHostsPath({ env, platform: "win32" })).toBe(
      "/users/u/AppData/Roaming/GitHub CLI/hosts.yml",
    )
    expect(resolveGhHostsPath({ env: { USERPROFILE: "/users/u" }, platform: "win32" })).toBe(
      "/users/u/.config/gh/hosts.yml",
    )
    expect(
      resolveGhHostsPath({ env: { ...env, XDG_CONFIG_HOME: "/xdg" }, platform: "win32" }),
    ).toBe("/xdg/gh/hosts.yml")
    expect(resolveGhHostsPath({ env: { ...env, GH_CONFIG_DIR: "/gh" }, platform: "win32" })).toBe(
      "/gh/hosts.yml",
    )
    expect(resolveGhHostsPath({ env, platform: "linux" })).toBe("/users/u/.config/gh/hosts.yml")
  })

  it("never falls through past a set GH_CONFIG_DIR with no hosts.yml", async () => {
    const layer = Layer.merge(
      makeTestEnvironment({ GH_CONFIG_DIR: "/empty/gh", HOME: "/home/u" }),
      makeTestFileSystem({
        "/home/u/.config/gh/hosts.yml": `github.com:\n    oauth_token: gho_other_profile\n`,
      }),
    )
    const result = await Effect.runPromise(detectHostsYmlCredentials().pipe(Effect.provide(layer)))
    expect(result).toEqual({ entryExists: false })
  })

  it("parses the github.com oauth_token", () => {
    const yaml = `github.com:\n    oauth_token: gho_disk_token\n    user: someone\n`
    expect(parseGhHostsToken(yaml)).toEqual({ entryExists: true, token: "gho_disk_token" })
  })

  it("reports an entry with no token (gh keyring storage)", () => {
    const yaml = `github.com:\n    user: someone\n    git_protocol: https\n`
    expect(parseGhHostsToken(yaml)).toEqual({ entryExists: true })
  })

  it("reports a missing github.com entry", () => {
    expect(parseGhHostsToken(`ghes.corp.example:\n    oauth_token: x\n`)).toEqual({
      entryExists: false,
    })
    expect(parseGhHostsToken("")).toEqual({ entryExists: false })
  })

  it("reads the resolved hosts.yml's github.com entry", async () => {
    const layer = Layer.merge(
      makeTestEnvironment({ HOME: "/home/u" }),
      makeTestFileSystem({
        "/home/u/.config/gh/hosts.yml": `github.com:\n    oauth_token: gho_from_disk\n`,
      }),
    )
    const result = await Effect.runPromise(detectHostsYmlCredentials().pipe(Effect.provide(layer)))
    expect(result).toEqual({ entryExists: true, token: "gho_from_disk" })
  })

  it("returns entryExists false when no hosts.yml exists", async () => {
    const layer = Layer.merge(makeTestEnvironment({ HOME: "/home/u" }), makeTestFileSystem({}))
    const result = await Effect.runPromise(detectHostsYmlCredentials().pipe(Effect.provide(layer)))
    expect(result).toEqual({ entryExists: false })
  })
})
