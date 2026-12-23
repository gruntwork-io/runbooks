import { describe, it, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import {
  detectTokenType,
  detectEnvCredentials,
  detectCliCredentialsForHost,
  readGlabTokenForHost,
  detectConfigCredentials,
  detectConfigHosts,
  detectHostMeta,
  resolveGlabConfigPaths,
  parseGlabToken,
  parseGlabExpiry,
  readGlabHostMeta,
  enumerateGlabHosts,
  mayAutoSendEnvToken,
  mayAutoSendGlabToken,
} from "./auth.ts"
import { GLAB_ENV_OVERRIDES } from "../vcs/forgeCli.ts"
import { envTokenHost } from "../git/gitlab-host.ts"
import { makeTestEnvironment } from "../../test-utils/TestEnvironment.ts"
import { makeControlledSpawner, makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { COLLECTED_OUTPUT_BOUNDS, type OutputLine } from "../../services/ProcessSpawner.ts"

describe("detectTokenType", () => {
  it("identifies a personal access token", () => {
    expect(detectTokenType("glpat-abc123")).toBe("pat")
  })

  it("returns unknown for an unrecognized prefix", () => {
    expect(detectTokenType("random_token")).toBe("unknown")
  })

  it("returns unknown for an empty string", () => {
    expect(detectTokenType("")).toBe("unknown")
  })
})

describe("detectEnvCredentials", () => {
  it("returns GITLAB_TOKEN when set", async () => {
    const layer = makeTestEnvironment({ GITLAB_TOKEN: "glpat-test123" })
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result).toEqual({ token: "glpat-test123", envVar: "GITLAB_TOKEN" })
  })

  it("follows glab's documented precedence: GITLAB_TOKEN > GITLAB_ACCESS_TOKEN > OAUTH_TOKEN", async () => {
    const all = makeTestEnvironment({
      GITLAB_TOKEN: "glpat-first",
      GITLAB_ACCESS_TOKEN: "glpat-second",
      OAUTH_TOKEN: "a".repeat(64),
    })
    expect(
      (await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(all))))?.envVar,
    ).toBe("GITLAB_TOKEN")

    const secondOnly = makeTestEnvironment({
      GITLAB_ACCESS_TOKEN: "glpat-second",
      OAUTH_TOKEN: "a".repeat(64),
    })
    expect(
      (await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(secondOnly))))?.envVar,
    ).toBe("GITLAB_ACCESS_TOKEN")
  })

  it("honors OAUTH_TOKEN — a real, glab-honored legacy credential", async () => {
    const layer = makeTestEnvironment({ OAUTH_TOKEN: "b".repeat(64) })
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result).toEqual({ token: "b".repeat(64), envVar: "OAUTH_TOKEN" })
  })

  it("returns undefined when none is set", async () => {
    const layer = makeTestEnvironment({})
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })

  it("treats a blank token var as unset, as glab does", async () => {
    const unprefixed = makeTestEnvironment({
      GITLAB_TOKEN: "  ",
      GITLAB_ACCESS_TOKEN: "glpat-access",
    })
    expect(
      await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(unprefixed))),
    ).toEqual({ token: "glpat-access", envVar: "GITLAB_ACCESS_TOKEN" })

    const prefixed = makeTestEnvironment({
      CI_GITLAB_TOKEN: "\t",
      CI_GITLAB_ACCESS_TOKEN: "glpat-ci",
    })
    expect(
      await Effect.runPromise(detectEnvCredentials("CI_").pipe(Effect.provide(prefixed))),
    ).toEqual({ token: "glpat-ci", envVar: "CI_GITLAB_ACCESS_TOKEN" })

    const blankOnly = makeTestEnvironment({ GITLAB_TOKEN: " ", CI_GITLAB_TOKEN: " " })
    expect(
      await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(blankOnly))),
    ).toBeUndefined()
    expect(
      await Effect.runPromise(detectEnvCredentials("CI_").pipe(Effect.provide(blankOnly))),
    ).toBeUndefined()
  })

  it("does not read GITHUB_TOKEN", async () => {
    const layer = makeTestEnvironment({ GITHUB_TOKEN: "ghp_should_be_ignored" })
    const result = await Effect.runPromise(detectEnvCredentials().pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })

  it("with a prefix, reads <PREFIX>GITLAB_TOKEN and ignores the unprefixed token", async () => {
    const layer = makeTestEnvironment({
      GITLAB_TOKEN: "glpat-personal",
      CI_GITLAB_TOKEN: "glpat-ci",
    })
    const result = await Effect.runPromise(detectEnvCredentials("CI_").pipe(Effect.provide(layer)))
    expect(result).toEqual({ token: "glpat-ci", envVar: "CI_GITLAB_TOKEN" })
  })

  it("with a prefix, falls back to <PREFIX>GITLAB_ACCESS_TOKEN only", async () => {
    const layer = makeTestEnvironment({ CI_GITLAB_ACCESS_TOKEN: "glpat-ci-access" })
    const result = await Effect.runPromise(detectEnvCredentials("CI_").pipe(Effect.provide(layer)))
    expect(result).toEqual({ token: "glpat-ci-access", envVar: "CI_GITLAB_ACCESS_TOKEN" })
  })

  it("with a prefix, never falls back to the unprefixed vars", async () => {
    const layer = makeTestEnvironment({
      GITLAB_TOKEN: "glpat-personal",
      GITLAB_ACCESS_TOKEN: "glpat-personal-access",
      OAUTH_TOKEN: "a".repeat(64),
    })
    const result = await Effect.runPromise(detectEnvCredentials("CI_").pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })

  it("with a prefix, does not read <PREFIX>OAUTH_TOKEN (it names no provider)", async () => {
    const layer = makeTestEnvironment({ CI_OAUTH_TOKEN: "a".repeat(64) })
    const result = await Effect.runPromise(detectEnvCredentials("CI_").pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })

  it("rejects a prefix that fails ENV_PREFIX_PATTERN (defense in depth)", async () => {
    const layer = makeTestEnvironment({
      GITLAB_TOKEN: "glpat-personal",
      "ci-GITLAB_TOKEN": "glpat-ci",
    })
    const result = await Effect.runPromise(detectEnvCredentials("ci-").pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })

  it("treats an empty prefix as no prefix", async () => {
    const layer = makeTestEnvironment({ GITLAB_TOKEN: "glpat-test123" })
    const result = await Effect.runPromise(detectEnvCredentials("").pipe(Effect.provide(layer)))
    expect(result).toEqual({ token: "glpat-test123", envVar: "GITLAB_TOKEN" })
  })
})

describe("envTokenHost — the binding rule", () => {
  it("binds to gitlab.com by default", () => {
    expect(envTokenHost({})).toBe("gitlab.com")
  })

  it("follows glab's env precedence: GITLAB_HOST > GITLAB_URI > GL_HOST", () => {
    expect(
      envTokenHost({
        GITLAB_HOST: "one.example",
        GITLAB_URI: "two.example",
        GL_HOST: "three.example",
      }),
    ).toBe("one.example")
    expect(envTokenHost({ GITLAB_URI: "two.example", GL_HOST: "three.example" })).toBe(
      "two.example",
    )
    expect(envTokenHost({ GL_HOST: "three.example" })).toBe("three.example")
  })

  it("normalizes URLs, ports, and trailing slashes", () => {
    expect(envTokenHost({ GITLAB_HOST: "https://git.corp.example/" })).toBe("git.corp.example")
    expect(envTokenHost({ GITLAB_HOST: "git.corp.example:8443" })).toBe("git.corp.example:8443")
  })

  it("the env token is NEVER sendable to a host other than envHost", () => {
    const env = { GITLAB_HOST: "git.corp.example" }
    expect(mayAutoSendEnvToken("git.corp.example", env)).toBe(true)
    expect(mayAutoSendEnvToken("gitlab.com", env)).toBe(false)
    expect(mayAutoSendEnvToken("evil.example", env)).toBe(false)

    expect(mayAutoSendEnvToken("gitlab.com", {})).toBe(true)
    expect(mayAutoSendEnvToken("git.corp.example", {})).toBe(false)
  })

  it("an unparseable host var yields NO binding — never a silent gitlab.com rebind", () => {
    const env = { GITLAB_HOST: "git.corp.example:badport" }
    expect(envTokenHost(env)).toBeUndefined()
    expect(mayAutoSendEnvToken("gitlab.com", env)).toBe(false)
    expect(mayAutoSendEnvToken("git.corp.example", env)).toBe(false)
  })

  it("empty/blank host vars count as unset, not as a gitlab.com binding", () => {
    // glab precedence with '' set must fall through to the next var, not short-circuit the chain.
    expect(envTokenHost({ GITLAB_HOST: "", GITLAB_URI: "git.corp.example" })).toBe(
      "git.corp.example",
    )
    expect(envTokenHost({ GITLAB_HOST: "  ", GL_HOST: "git.corp.example" })).toBe(
      "git.corp.example",
    )
    expect(envTokenHost({ GITLAB_HOST: "" })).toBe("gitlab.com")
  })

  it("a prefixed token is bound by the prefixed host vars, in the same precedence", () => {
    expect(
      envTokenHost(
        {
          CI_GITLAB_HOST: "one.example",
          CI_GITLAB_URI: "two.example",
          CI_GL_HOST: "three.example",
        },
        "CI_",
      ),
    ).toBe("one.example")
    expect(envTokenHost({ CI_GITLAB_URI: "two.example", CI_GL_HOST: "three.example" }, "CI_")).toBe(
      "two.example",
    )
    expect(envTokenHost({ CI_GL_HOST: "three.example" }, "CI_")).toBe("three.example")

    const env = { CI_GITLAB_HOST: "git.corp.example" }
    expect(mayAutoSendEnvToken("git.corp.example", env, "CI_")).toBe(true)
    expect(mayAutoSendEnvToken("gitlab.com", env, "CI_")).toBe(false)
  })

  it("a prefixed token ignores the unprefixed host vars (defaults to gitlab.com)", () => {
    const env = { GITLAB_HOST: "git.corp.example" }
    expect(envTokenHost(env, "CI_")).toBe("gitlab.com")
    expect(mayAutoSendEnvToken("gitlab.com", env, "CI_")).toBe(true)
    expect(mayAutoSendEnvToken("git.corp.example", env, "CI_")).toBe(false)
  })

  it("never over plain http, even to the bound host (prefixed or not)", () => {
    expect(mayAutoSendEnvToken("http://gitlab.com", {})).toBe(false)
    expect(mayAutoSendEnvToken("http://gitlab.com", {}, "CI_")).toBe(false)
    expect(mayAutoSendEnvToken("HTTP://GitLab.com/", {})).toBe(false)
    expect(mayAutoSendEnvToken("https://gitlab.com", {})).toBe(true)
    expect(mayAutoSendEnvToken("https://gitlab.com", {}, "CI_")).toBe(true)

    const env = {
      GITLAB_HOST: "http://git.corp.example",
      CI_GITLAB_HOST: "http://git.corp.example",
    }
    expect(mayAutoSendEnvToken("http://git.corp.example", env)).toBe(false)
    expect(mayAutoSendEnvToken("http://git.corp.example", env, "CI_")).toBe(false)
    expect(mayAutoSendEnvToken("https://git.corp.example", env)).toBe(true)
    expect(mayAutoSendEnvToken("git.corp.example", env, "CI_")).toBe(true)
  })

  it.each(["ftp://gitlab.com", "https://ho%st", "https://[fe80::1%eth0]", ""])(
    "never to a target that doesn't parse (%j), not even with a token bound to gitlab.com",
    (target) => {
      expect(mayAutoSendEnvToken(target, {})).toBe(false)
      expect(mayAutoSendEnvToken(target, {}, "CI_")).toBe(false)
    },
  )
})

describe("GLAB_ENV_OVERRIDES", () => {
  it("unsets each token variable glab reads and NO_PROMPT, and sets NO_PROMPT never", () => {
    for (const name of ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "NO_PROMPT"]) {
      expect(GLAB_ENV_OVERRIDES.unset).toContain(name)
      expect(Object.keys(GLAB_ENV_OVERRIDES.set)).not.toContain(name)
    }
  })
})

describe("detectCliCredentialsForHost — the three exit contracts", () => {
  const HOST = "gitlab.example.com"

  it("contract (a): exit 0 + token on stdout, with per-host argv and child-env hygiene", async () => {
    const { layer, calls } = makeRecordingSpawner(() => ({
      lines: [{ line: "glpat-per-host", source: "stdout" }],
      exitCode: 0,
    }))
    const env = makeTestEnvironment({
      GITLAB_TOKEN: "glpat-ambient",
      GITLAB_ACCESS_TOKEN: "glpat-ambient2",
      OAUTH_TOKEN: "c".repeat(64),
      NO_PROMPT: "true",
      PATH: "/usr/bin",
    })

    const result = await Effect.runPromise(
      detectCliCredentialsForHost(HOST).pipe(Effect.provide(Layer.merge(layer, env))),
    )

    expect(result).toEqual({ kind: "token", token: "glpat-per-host" })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe("glab")
    expect(calls[0]!.args).toEqual(["config", "get", "token", "--host", HOST])
    // NO_PROMPT is stripped too: deprecated in glab, it prints a warning on STDOUT ahead of every parsed payload.
    expect(calls[0]!.env!.GITLAB_TOKEN).toBeUndefined()
    expect(calls[0]!.env!.GITLAB_ACCESS_TOKEN).toBeUndefined()
    expect(calls[0]!.env!.OAUTH_TOKEN).toBeUndefined()
    expect(calls[0]!.env!.GLAB_CHECK_UPDATE).toBe("false")
    expect(calls[0]!.env!.GLAB_SEND_TELEMETRY).toBe("false")
    expect(calls[0]!.env!.GLAB_NO_PROMPT).toBe("true")
    expect(calls[0]!.env!.NO_PROMPT).toBeUndefined()
    expect(calls[0]!.env!.NO_COLOR).toBe("1")
    expect(calls[0]!.env!.PATH).toBe("/usr/bin")
  })

  it("contract (b): exit 0 + empty stdout = host not configured, never an error", async () => {
    const { layer } = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    const result = await Effect.runPromise(
      detectCliCredentialsForHost(HOST).pipe(
        Effect.provide(Layer.merge(layer, makeTestEnvironment())),
      ),
    )
    expect(result).toEqual({ kind: "absent" })
  })

  it("contract (c): exit 1 + stderr `not found in keyring` = keyring-blocked", async () => {
    const { layer } = makeRecordingSpawner(() => ({
      lines: [{ line: "failed to get token: secret not found in keyring", source: "stderr" }],
      exitCode: 1,
    }))
    const result = await Effect.runPromise(
      detectCliCredentialsForHost(HOST).pipe(
        Effect.provide(Layer.merge(layer, makeTestEnvironment())),
      ),
    )
    expect(result).toEqual({ kind: "keyring-blocked" })
  })

  describe("past a flood of warnings on standard error", () => {
    const flood: OutputLine[] = Array.from(
      { length: COLLECTED_OUTPUT_BOUNDS.lines + 1 },
      (_, i) => ({ line: `warning: ${i}`, source: "stderr" }),
    )
    const read = (lines: OutputLine[], exitCode: number) =>
      Effect.runPromise(
        detectCliCredentialsForHost(HOST).pipe(
          Effect.provide(
            Layer.merge(
              makeRecordingSpawner(() => ({ lines, exitCode })).layer,
              makeTestEnvironment(),
            ),
          ),
        ),
      )

    it("contract (a): reads the token", async () => {
      expect(await read([...flood, { line: "glpat-per-host", source: "stdout" }], 0)).toEqual({
        kind: "token",
        token: "glpat-per-host",
      })
    })

    it("contract (c): reads `not found in keyring` as glab's last word", async () => {
      const keyring: OutputLine = {
        line: "failed to get token: secret not found in keyring",
        source: "stderr",
      }
      expect(await read([...flood, keyring], 1)).toEqual({ kind: "keyring-blocked" })
    })
  })

  it("spawn ENOENT = not-installed (gates the binary-absent config.yml fallback)", async () => {
    const { layer } = makeRecordingSpawner(() => "ENOENT")
    const result = await Effect.runPromise(
      detectCliCredentialsForHost(HOST).pipe(
        Effect.provide(Layer.merge(layer, makeTestEnvironment())),
      ),
    )
    expect(result).toEqual({ kind: "not-installed" })
  })

  it("any other failure mode degrades to absent — never breakage", async () => {
    const { layer } = makeRecordingSpawner(() => ({
      lines: [{ line: "some unexpected error", source: "stderr" }],
      exitCode: 2,
    }))
    const result = await Effect.runPromise(
      detectCliCredentialsForHost(HOST).pipe(
        Effect.provide(Layer.merge(layer, makeTestEnvironment())),
      ),
    )
    expect(result).toEqual({ kind: "absent" })
  })

  it("runs one glab at a time, whatever the host", async () => {
    const { layer, calls, maxConcurrent } = makeRecordingSpawner(
      () => ({ lines: [{ line: "glpat-x", source: "stdout" }], exitCode: 0 }),
      { delayMs: 15 },
    )
    const full = Layer.merge(layer, makeTestEnvironment())
    await Effect.runPromise(
      Effect.all(
        ["one.example.com", "two.example.com"].map((host) =>
          detectCliCredentialsForHost(host).pipe(Effect.provide(full)),
        ),
        { concurrency: "unbounded" },
      ),
    )
    expect(calls).toHaveLength(2)
    expect(maxConcurrent()).toBe(1)
  })

  it("gives the run back when a reader is interrupted, waiting or running", async () => {
    const { layer, processes } = makeControlledSpawner()
    const full = Layer.merge(layer, makeTestEnvironment())
    const read = (host: string) =>
      Effect.forkChild(detectCliCredentialsForHost(host).pipe(Effect.provide(full)), {
        startImmediately: true,
      })
    const hosts = () => processes.map((process) => process.args.at(-1))
    await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* read("running.example.com")
        const waiting = yield* read("waiting.example.com")
        const next = yield* read("next.example.com")
        yield* Effect.yieldNow
        expect(hosts()).toEqual(["running.example.com"])
        yield* Fiber.interrupt(waiting)
        yield* Fiber.interrupt(running)
        yield* TestClock.adjust(1)
        expect(hosts()).toEqual(["running.example.com", "next.example.com"])
        processes[1]!.finish(0, [{ line: "glpat-next", source: "stdout" }])
        expect(yield* Fiber.join(next)).toEqual({ kind: "token", token: "glpat-next" })
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })
})

describe("resolveGlabConfigPaths", () => {
  it("probes the legacy ~/.config before the macOS platform path on darwin", () => {
    const paths = resolveGlabConfigPaths({
      env: { HOME: "/Users/x" },
      platform: "darwin",
    })
    const legacyIdx = paths.indexOf("/Users/x/.config/glab-cli/config.yml")
    const libIdx = paths.indexOf("/Users/x/Library/Application Support/glab-cli/config.yml")
    // glab checks the legacy location first, then the macOS default.
    expect(legacyIdx).toBe(0)
    expect(libIdx).toBeGreaterThan(legacyIdx)
  })

  it("uses ~/.config on linux", () => {
    const paths = resolveGlabConfigPaths({
      env: { HOME: "/home/x" },
      platform: "linux",
    })
    expect(paths).toEqual(["/home/x/.config/glab-cli/config.yml"])
  })

  it("uses %LOCALAPPDATA% on win32, after the legacy ~/.config probe", () => {
    const paths = resolveGlabConfigPaths({
      env: { USERPROFILE: "C:/Users/x", LOCALAPPDATA: "C:/Users/x/AppData/Local" },
      platform: "win32",
    })
    // Legacy ~/.config is probed first, then %LOCALAPPDATA% (not Roaming).
    expect(paths[0]).toContain(".config")
    expect(paths.some((p) => p.includes("AppData/Local") && p.includes("glab-cli"))).toBe(true)
    expect(paths.some((p) => p.includes("Roaming"))).toBe(false)
  })

  it("prioritizes GLAB_CONFIG_DIR, then legacy ~/.config, then XDG_CONFIG_HOME", () => {
    const paths = resolveGlabConfigPaths({
      env: { HOME: "/home/x", GLAB_CONFIG_DIR: "/cfg", XDG_CONFIG_HOME: "/xdg" },
      platform: "linux",
    })
    expect(paths[0]).toBe("/cfg/config.yml")
    expect(paths[1]).toBe("/home/x/.config/glab-cli/config.yml")
    expect(paths[2]).toBe("/xdg/glab-cli/config.yml")
  })
})

describe("parseGlabToken", () => {
  it("extracts a !!null-tagged gitlab.com token (glab's obfuscation)", () => {
    const yaml =
      "host: gitlab.com\n" +
      "hosts:\n" +
      "  gitlab.com:\n" +
      "    token: !!null glpat-from_config\n" +
      "    user: tester\n"
    expect(parseGlabToken(yaml)).toBe("glpat-from_config")
  })

  it("extracts a plain (untagged) token", () => {
    const yaml = "hosts:\n  gitlab.com:\n    token: glpat-plain\n"
    expect(parseGlabToken(yaml)).toBe("glpat-plain")
  })

  it("extracts an opaque OAuth token (no glpat- prefix)", () => {
    const yaml =
      'hosts:\n  gitlab.com:\n    token: !!null eb57f299deadbeef\n    is_oauth2: "true"\n'
    expect(parseGlabToken(yaml)).toBe("eb57f299deadbeef")
  })

  it("returns undefined when there is no gitlab.com host", () => {
    const yaml = "hosts:\n  gitlab.example.com:\n    token: glpat-selfmanaged\n"
    expect(parseGlabToken(yaml)).toBeUndefined()
  })

  it("reads a self-hosted host's token when that host is passed", () => {
    const yaml =
      "hosts:\n" +
      "  gitlab.com:\n" +
      "    token: glpat-saas\n" +
      "  gitlab.example.com:\n" +
      "    token: !!null glpat-selfmanaged\n"
    expect(parseGlabToken(yaml, "gitlab.example.com")).toBe("glpat-selfmanaged")
    expect(parseGlabToken(yaml)).toBe("glpat-saas")
  })

  it("returns undefined for empty or malformed content", () => {
    expect(parseGlabToken("")).toBeUndefined()
    expect(parseGlabToken("not: [valid")).toBeUndefined()
  })
})

describe("detectConfigCredentials", () => {
  const configYml =
    "host: gitlab.com\n" +
    "hosts:\n" +
    "  gitlab.com:\n" +
    "    token: !!null glpat-from_config\n" +
    "    user: tester\n"

  it("reads the gitlab.com token from the legacy ~/.config path", async () => {
    const home = "/home/tester"
    const layer = Layer.merge(
      makeTestFileSystem({
        [`${home}/.config/glab-cli/config.yml`]: configYml,
      }),
      makeTestEnvironment({ HOME: home }),
    )

    const result = await Effect.runPromise(detectConfigCredentials().pipe(Effect.provide(layer)))
    expect(result).toBe("glpat-from_config")
  })

  it("reads glab's Windows config folder when the app runs on Windows", async () => {
    const home = "/home/tester"
    const layer = Layer.merge(
      makeTestFileSystem({
        [`${home}/AppData/Local/glab-cli/config.yml`]: configYml,
      }),
      makeTestEnvironment({ HOME: home }, "win32"),
    )

    const result = await Effect.runPromise(detectConfigCredentials().pipe(Effect.provide(layer)))
    expect(result).toBe("glpat-from_config")
  })

  it("reads a self-hosted host's token when that host is passed", async () => {
    const home = "/home/tester"
    const layer = Layer.merge(
      makeTestFileSystem({
        [`${home}/.config/glab-cli/config.yml`]:
          "hosts:\n" +
          "  gitlab.com:\n" +
          "    token: glpat-saas\n" +
          "  gitlab.example.com:\n" +
          "    token: glpat-selfmanaged\n",
      }),
      makeTestEnvironment({ HOME: home }),
    )

    const result = await Effect.runPromise(
      detectConfigCredentials("gitlab.example.com").pipe(Effect.provide(layer)),
    )
    expect(result).toBe("glpat-selfmanaged")
  })

  it("honors a GLAB_CONFIG_DIR override", async () => {
    const layer = Layer.merge(
      makeTestFileSystem({ "/custom/glab/config.yml": configYml }),
      makeTestEnvironment({ HOME: "/home/tester", GLAB_CONFIG_DIR: "/custom/glab" }),
    )

    const result = await Effect.runPromise(detectConfigCredentials().pipe(Effect.provide(layer)))
    expect(result).toBe("glpat-from_config")
  })

  it("returns undefined when no config file exists", async () => {
    const layer = Layer.merge(makeTestFileSystem({}), makeTestEnvironment({ HOME: "/home/tester" }))

    const result = await Effect.runPromise(detectConfigCredentials().pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })

  it("returns undefined when the config has no gitlab.com token", async () => {
    const home = "/home/tester"
    const layer = Layer.merge(
      makeTestFileSystem({
        [`${home}/.config/glab-cli/config.yml`]:
          "hosts:\n  gitlab.example.com:\n    token: glpat-selfmanaged\n",
      }),
      makeTestEnvironment({ HOME: home }),
    )

    const result = await Effect.runPromise(detectConfigCredentials().pipe(Effect.provide(layer)))
    expect(result).toBeUndefined()
  })
})

const multiHostYml =
  "host: gitlab.com\n" +
  "hosts:\n" +
  "  gitlab.com:\n" +
  "    token: !!null oauthdotcom0000\n" +
  '    is_oauth2: "true"\n' +
  "    user: odgrim\n" +
  "  gitlab.gruntwork.io:\n" +
  "    token: glpat-selfmanaged\n" +
  "    api_host: gitlab.gruntwork.io\n" +
  "    user: root\n"

describe("parseGlabToken (multi-host)", () => {
  it("reads the requested host's token, not just gitlab.com", () => {
    expect(parseGlabToken(multiHostYml, "gitlab.gruntwork.io")).toBe("glpat-selfmanaged")
  })

  it("defaults to gitlab.com when no host is given", () => {
    expect(parseGlabToken(multiHostYml)).toBe("oauthdotcom0000")
  })

  it("returns undefined for a host not present in the config", () => {
    expect(parseGlabToken(multiHostYml, "gitlab.absent.io")).toBeUndefined()
  })
})

describe("enumerateGlabHosts", () => {
  it("lists every host and reports glab's declared default", () => {
    expect(enumerateGlabHosts(multiHostYml)).toEqual({
      hosts: ["gitlab.com", "gitlab.gruntwork.io"],
      defaultHost: "gitlab.com",
    })
  })

  it("falls back to the first host when the declared default is absent", () => {
    const yaml = "host: gitlab.absent.io\n" + "hosts:\n  gitlab.gruntwork.io:\n    token: glpat-x\n"
    expect(enumerateGlabHosts(yaml)).toEqual({
      hosts: ["gitlab.gruntwork.io"],
      defaultHost: "gitlab.gruntwork.io",
    })
  })

  it("returns an empty list and the gitlab.com default for empty/malformed content", () => {
    expect(enumerateGlabHosts("")).toEqual({ hosts: [], defaultHost: "gitlab.com" })
    expect(enumerateGlabHosts("not: [valid")).toEqual({ hosts: [], defaultHost: "gitlab.com" })
  })
})

describe("detectConfigCredentials (multi-host)", () => {
  it("reads a self-managed host's token from the config file", async () => {
    const home = "/home/tester"
    const layer = Layer.merge(
      makeTestFileSystem({
        [`${home}/.config/glab-cli/config.yml`]: multiHostYml,
      }),
      makeTestEnvironment({ HOME: home }),
    )

    const result = await Effect.runPromise(
      detectConfigCredentials("gitlab.gruntwork.io").pipe(Effect.provide(layer)),
    )
    expect(result).toBe("glpat-selfmanaged")
  })
})

describe("detectConfigHosts", () => {
  it("enumerates hosts and the default from the first glab config found", async () => {
    const home = "/home/tester"
    const layer = Layer.merge(
      makeTestFileSystem({
        [`${home}/.config/glab-cli/config.yml`]: multiHostYml,
      }),
      makeTestEnvironment({ HOME: home }),
    )

    const result = await Effect.runPromise(detectConfigHosts().pipe(Effect.provide(layer)))
    expect(result).toEqual({
      hosts: ["gitlab.com", "gitlab.gruntwork.io"],
      defaultHost: "gitlab.com",
    })
  })

  it("returns an empty list with the gitlab.com default when no glab config exists", async () => {
    const layer = Layer.merge(makeTestFileSystem({}), makeTestEnvironment({ HOME: "/home/tester" }))

    const result = await Effect.runPromise(detectConfigHosts().pipe(Effect.provide(layer)))
    expect(result).toEqual({ hosts: [], defaultHost: "gitlab.com" })
  })
})

describe("readGlabHostMeta", () => {
  const yaml = `hosts:
    gitlab.com:
        token: !!null abc123
        is_oauth2: "true"
        oauth2_expiry_date: 2030-01-02 15:04:05 -0700 MST
    git.corp.example:
        token: glpat-pat
    keyringhost.example:
        use_keyring: true
`

  it("reads is_oauth2 + expiry for an OAuth host (tolerating !!null tags)", () => {
    const meta = readGlabHostMeta(yaml, "gitlab.com")
    expect(meta.isOAuth2).toBe(true)
    expect(meta.oauth2ExpiryDate).toBeInstanceOf(Date)
    expect((meta.oauth2ExpiryDate as Date).toISOString()).toBe("2030-01-02T22:04:05.000Z")
    expect(meta.useKeyring).toBe(false)
  })

  it("reads a host with a token and no is_oauth2 as not OAuth", () => {
    expect(readGlabHostMeta(yaml, "git.corp.example")).toEqual({
      isOAuth2: false,
      oauth2ExpiryDate: undefined,
      useKeyring: false,
    })
  })

  it("reads the use_keyring marker", () => {
    expect(readGlabHostMeta(yaml, "keyringhost.example").useKeyring).toBe(true)
  })

  it("reads nothing of a host's skip_tls_verify, set or not", () => {
    const skipping = "hosts:\n    git.corp.example:\n        token: glpat-pat\n"
    for (const value of ["true", "false", '"true"']) {
      expect(
        readGlabHostMeta(`${skipping}        skip_tls_verify: ${value}\n`, "git.corp.example"),
      ).toEqual(readGlabHostMeta(skipping, "git.corp.example"))
    }
    expect(Object.keys(readGlabHostMeta(skipping, "git.corp.example"))).not.toContain(
      "skipTlsVerify",
    )
  })

  it("reads api_protocol (lowercased), unset when the host has none", () => {
    const http = "hosts:\n    git.corp.example:\n        api_protocol: HTTP\n"
    expect(readGlabHostMeta(http, "git.corp.example").apiProtocol).toBe("http")
    expect(readGlabHostMeta(yaml, "gitlab.com").apiProtocol).toBeUndefined()
  })

  it("returns inert defaults for unknown hosts and malformed yaml", () => {
    expect(readGlabHostMeta(yaml, "missing.example")).toEqual({
      isOAuth2: false,
      oauth2ExpiryDate: undefined,
      useKeyring: false,
    })
    expect(readGlabHostMeta(":::not yaml [", "gitlab.com").isOAuth2).toBe(false)
  })
})

describe("parseGlabExpiry", () => {
  it("parses Go's default time format (zone name dropped, offset kept)", () => {
    expect(parseGlabExpiry("2024-08-08 19:22:11.804742 -0500 CDT")!.toISOString()).toBe(
      "2024-08-09T00:22:11.000Z",
    )
  })

  it("parses without fractional seconds and without zone name", () => {
    expect(parseGlabExpiry("2024-08-08 19:22:11 -0500")!.toISOString()).toBe(
      "2024-08-09T00:22:11.000Z",
    )
  })

  it("parses RFC3339", () => {
    expect(parseGlabExpiry("2024-08-09T00:22:11Z")!.toISOString()).toBe("2024-08-09T00:22:11.000Z")
  })

  it("reads RFC 822 in UTC or with a numeric offset as that instant", () => {
    for (const [text, instant] of [
      ["02 Jan 25 15:04 UTC", "2025-01-02T15:04:00.000Z"],
      ["02 Jan 25 15:04 GMT", "2025-01-02T15:04:00.000Z"],
      ["02 Jan 25 15:04 -03", "2025-01-02T18:04:00.000Z"],
      ["02 Jan 25 15:04 +08", "2025-01-02T07:04:00.000Z"],
      ["02 Jan 25 15:04 +0530", "2025-01-02T09:34:00.000Z"],
      ["02 Jan 25 15:04 -0330", "2025-01-02T18:34:00.000Z"],
    ] as const) {
      expect(parseGlabExpiry(text)).toEqual(new Date(instant))
    }
  })

  it("reads RFC 822 with any other named zone as local time", () => {
    for (const zone of ["CET", "CEST", "BST", "IST", "JST", "EST", "CST", "PST", "ChST"]) {
      expect(parseGlabExpiry(`02 Jul 25 15:04 ${zone}`)).toEqual(new Date(2025, 6, 2, 15, 4))
    }
  })

  it("returns undefined for an RFC 822 date that doesn't exist", () => {
    for (const text of [
      "31 Feb 25 15:04 UTC",
      "31 Feb 25 15:04 CET",
      "02 Foo 25 15:04 CET",
      "02 Jan 25 27:04 CET",
      "02 Jan 25 15:61 +0530",
    ]) {
      expect(parseGlabExpiry(text)).toBeUndefined()
    }
  })

  it("returns undefined for garbage", () => {
    expect(parseGlabExpiry("not a date")).toBeUndefined()
    expect(parseGlabExpiry("")).toBeUndefined()
    expect(parseGlabExpiry(42)).toBeUndefined()
    expect(parseGlabExpiry(undefined)).toBeUndefined()
  })
})

describe("readGlabTokenForHost — OAuth staleness (fake clock)", () => {
  const HOST = "stale.example.com"
  const configWith = (expiry: string) => `hosts:
    ${HOST}:
        token: !!null oauth-old-token
        is_oauth2: "true"
        oauth2_expiry_date: ${expiry}
`
  const fsLayer = (expiry: string) =>
    makeTestFileSystem({ "/home/u/.config/glab-cli/config.yml": configWith(expiry) })
  const envLayer = makeTestEnvironment({ HOME: "/home/u" })

  it("fresh token: reads directly, no glab auth status spawn", async () => {
    const { layer, calls } = makeRecordingSpawner(() => ({
      lines: [{ line: "oauth-old-token", source: "stdout" }],
      exitCode: 0,
    }))
    const now = () => new Date("2030-01-01T00:00:00Z")
    const result = await Effect.runPromise(
      readGlabTokenForHost(HOST, now).pipe(
        Effect.provide(Layer.mergeAll(layer, envLayer, fsLayer("2030-06-01 00:00:00 +0000"))),
      ),
    )
    expect(result).toEqual({ kind: "token", token: "oauth-old-token" })
    expect(calls.map((c) => c.args[0])).toEqual(["config"])
  })

  it("stale token (expires within 60s): refreshes via `glab auth status`, then re-reads", async () => {
    const { layer, calls } = makeRecordingSpawner((_cmd, args) =>
      args[0] === "auth"
        ? { lines: [{ line: "✓ Logged in to stale.example.com", source: "stderr" }], exitCode: 0 }
        : { lines: [{ line: "oauth-refreshed-token", source: "stdout" }], exitCode: 0 },
    )
    const now = () => new Date("2030-05-31T23:59:30Z")
    const result = await Effect.runPromise(
      readGlabTokenForHost(HOST, now).pipe(
        Effect.provide(Layer.mergeAll(layer, envLayer, fsLayer("2030-06-01 00:00:00 +0000"))),
      ),
    )
    expect(result).toEqual({ kind: "token", token: "oauth-refreshed-token" })
    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
      ["auth", "status"],
      ["config", "get"],
    ])
    expect(calls[0]!.args).toEqual(["auth", "status", "--hostname", HOST])
  })

  it("stale token + failed refresh: degrades to oauth-stale (exact remediation copy is the caller's)", async () => {
    const { layer } = makeRecordingSpawner((_cmd, args) =>
      args[0] === "auth"
        ? { lines: [{ line: "API call failed: dial tcp: timeout", source: "stderr" }], exitCode: 1 }
        : { lines: [{ line: "oauth-old-token", source: "stdout" }], exitCode: 0 },
    )
    const now = () => new Date("2030-06-01T01:00:00Z")
    const result = await Effect.runPromise(
      readGlabTokenForHost(HOST, now).pipe(
        Effect.provide(Layer.mergeAll(layer, envLayer, fsLayer("2030-06-01 00:00:00 +0000"))),
      ),
    )
    expect(result).toEqual({ kind: "oauth-stale" })
  })

  it("stale token + glab missing: degrades to oauth-stale", async () => {
    const { layer } = makeRecordingSpawner(() => "ENOENT")
    const now = () => new Date("2030-06-01T01:00:00Z")
    const result = await Effect.runPromise(
      readGlabTokenForHost(HOST, now).pipe(
        Effect.provide(Layer.mergeAll(layer, envLayer, fsLayer("2030-06-01 00:00:00 +0000"))),
      ),
    )
    expect(result).toEqual({ kind: "oauth-stale" })
  })

  it("reads the token it renewed before another glab runs", async () => {
    const { layer, calls } = makeRecordingSpawner(
      () => ({ lines: [{ line: "oauth-refreshed-token", source: "stdout" }], exitCode: 0 }),
      { delayMs: 5 },
    )
    const full = Layer.mergeAll(layer, envLayer, fsLayer("2030-06-01 00:00:00 +0000"))
    const read = readGlabTokenForHost(HOST, () => new Date("2030-06-01T01:00:00Z")).pipe(
      Effect.provide(full),
    )
    await Effect.runPromise(Effect.all([read, read], { concurrency: "unbounded" }))
    expect(calls.map((c) => c.args[0])).toEqual(["auth", "config", "auth", "config"])
  })

  const verbsAt = async (expiry: string, now: Date) => {
    const { layer, calls } = makeRecordingSpawner(() => ({
      lines: [{ line: "oauth-token", source: "stdout" }],
      exitCode: 0,
    }))
    await Effect.runPromise(
      readGlabTokenForHost(HOST, () => now).pipe(
        Effect.provide(Layer.mergeAll(layer, envLayer, fsLayer(expiry))),
      ),
    )
    return calls.map((c) => c.args[0])
  }
  const hoursFrom = (date: Date, hours: number) => new Date(date.getTime() + hours * 3_600_000)
  const rfc822 = (wallClockAsUtc: Date, zone: string) => {
    const [, day, month, year, time] = wallClockAsUtc.toUTCString().split(" ")
    return `${day} ${month} ${year!.slice(2)} ${time!.slice(0, 5)} ${zone}`
  }
  const local = new Date(2030, 5, 15, 12, 30)
  const localWallClock = new Date(Date.UTC(2030, 5, 15, 12, 30))
  const instant = new Date("2030-06-15T12:30:00Z")

  for (const [zone, expiry, text] of [
    ...["CET", "BST", "IST", "CST"].map(
      (name) => [name, local, rfc822(localWallClock, name)] as const,
    ),
    ["-03", instant, rfc822(hoursFrom(instant, -3), "-03")] as const,
    ["UTC", instant, rfc822(instant, "UTC")] as const,
  ]) {
    it(`an RFC 822 expiry in ${zone}: renews once past, and not before`, async () => {
      expect(await verbsAt(text, hoursFrom(expiry, 1))).toEqual(["auth", "config"])
      expect(await verbsAt(text, hoursFrom(expiry, -1))).toEqual(["config"])
    })
  }

  it("an expiry that can't be read leaves it to glab auth status", async () => {
    for (const text of ["soon", "31 Feb 30 12:30 CET"]) {
      expect(await verbsAt(text, instant)).toEqual(["auth", "config"])
    }
  })

  it("an empty or blank expiry is no expiry", async () => {
    for (const text of ["", '""', '"  "']) {
      expect(await verbsAt(text, instant)).toEqual(["config"])
    }
  })

  it("non-OAuth host: never consults glab auth status regardless of clock", async () => {
    const { layer, calls } = makeRecordingSpawner(() => ({
      lines: [{ line: "glpat-pat-token", source: "stdout" }],
      exitCode: 0,
    }))
    const fsPat = makeTestFileSystem({
      "/home/u/.config/glab-cli/config.yml": `hosts:\n    ${HOST}:\n        token: glpat-pat-token\n`,
    })
    const result = await Effect.runPromise(
      readGlabTokenForHost(HOST, () => new Date("2099-01-01T00:00:00Z")).pipe(
        Effect.provide(Layer.mergeAll(layer, envLayer, fsPat)),
      ),
    )
    expect(result).toEqual({ kind: "token", token: "glpat-pat-token" })
    expect(calls.every((c) => c.args[0] === "config")).toBe(true)
  })
})

describe("mayAutoSendGlabToken", () => {
  const config = `hosts:
    gitlab.com:
        token: glpat-a
    git.corp.example:
        token: glpat-b
        api_protocol: http
`
  const layer = Layer.merge(
    makeTestEnvironment({ HOME: "/home/u" }),
    makeTestFileSystem({ "/home/u/.config/glab-cli/config.yml": config }),
  )
  const may = (target: string, host: string) =>
    Effect.runPromise(mayAutoSendGlabToken(target, host).pipe(Effect.provide(layer)))

  it("https (explicit or a bare host) to the host glab stored the token for", async () => {
    expect(await may("https://gitlab.com", "gitlab.com")).toBe(true)
    expect(await may("gitlab.com", "gitlab.com")).toBe(true)
  })

  it("never over plain http unless glab's api_protocol for that host is http", async () => {
    expect(await may("http://gitlab.com", "gitlab.com")).toBe(false)
    expect(await may("http://git.corp.example", "git.corp.example")).toBe(true)
    expect(await may("http://unknown.example", "unknown.example")).toBe(false)
  })

  it("never to a host other than the one glab stored it for", async () => {
    expect(await may("https://evil.example", "gitlab.com")).toBe(false)
    expect(await may("https://gitlab.com:8443", "gitlab.com")).toBe(false)
    expect(await may("http://git.corp.example", "gitlab.com")).toBe(false)
  })

  it("never to a target that doesn't parse, not even glab's gitlab.com token", async () => {
    for (const target of ["ftp://gitlab.com", "https://ho%st", ""])
      expect(await may(target, "gitlab.com")).toBe(false)
  })
})

describe("detectHostMeta", () => {
  it("finds the host's meta in the first config defining it", async () => {
    const layer = Layer.merge(
      makeTestEnvironment({ HOME: "/home/u" }),
      makeTestFileSystem({
        "/home/u/.config/glab-cli/config.yml": `hosts:
    gitlab.com:
        token: glpat-a
    git.corp.example:
        token: glpat-b
        api_protocol: http
`,
      }),
    )
    const meta = await Effect.runPromise(
      detectHostMeta("git.corp.example").pipe(Effect.provide(layer)),
    )
    expect(meta?.apiProtocol).toBe("http")

    const missing = await Effect.runPromise(
      detectHostMeta("not-configured.example").pipe(Effect.provide(layer)),
    )
    expect(missing).toBeUndefined()
  })
})

describe("a glab config.yml of the wrong shape", () => {
  const home = "/home/u"
  const fileAt = (path: string, content: string) =>
    Layer.merge(makeTestEnvironment({ HOME: home }), makeTestFileSystem({ [path]: content }))
  const inHome = (content: string) => fileAt(`${home}/.config/glab-cli/config.yml`, content)
  const NO_HOSTS = { hosts: [], defaultHost: "gitlab.com" }

  const WRONG_FILES: ReadonlyArray<readonly [string, string]> = [
    ["hosts is a string", "hosts: gitlab\n"],
    ["hosts is a list", "hosts:\n  - gitlab.com\n"],
    ["hosts is a number", "hosts: 5\n"],
    ["hosts is null", "hosts:\n"],
    ["the file is a list", "- gitlab.com\n"],
    ["the file is a string", "gitlab.com\n"],
    ["the file isn't YAML", "hosts: [gitlab.com\n"],
    [
      "an alias makes the hosts hold themselves",
      "hosts: &h\n  gitlab.com:\n    token: glpat-loop\n    again: *h\n",
    ],
    [
      "an alias makes the file hold itself",
      "&top\nhosts:\n  gitlab.com:\n    token: glpat-loop\nself: *top\n",
    ],
  ]

  for (const [label, content] of WRONG_FILES) {
    it(`${label}: no hosts, no token, no meta`, async () => {
      expect(enumerateGlabHosts(content)).toEqual(NO_HOSTS)
      expect(parseGlabToken(content, "gitlab.com")).toBeUndefined()
      const layer = inHome(content)
      expect(await Effect.runPromise(detectConfigHosts().pipe(Effect.provide(layer)))).toEqual(
        NO_HOSTS,
      )
      expect(
        await Effect.runPromise(detectConfigCredentials("gitlab.com").pipe(Effect.provide(layer))),
      ).toBeUndefined()
      for (const host of ["gitlab.com", "0", "length"])
        expect(
          await Effect.runPromise(detectHostMeta(host).pipe(Effect.provide(layer))),
        ).toBeUndefined()
    })
  }

  it("a config of the wrong shape is skipped for the next one glab reads", async () => {
    const layer = Layer.merge(
      makeTestEnvironment({ HOME: home, GLAB_CONFIG_DIR: "/cfg" }),
      makeTestFileSystem({
        "/cfg/config.yml": "hosts: gitlab\n",
        [`${home}/.config/glab-cli/config.yml`]:
          "hosts:\n  gitlab.com:\n    token: glpat-next\n    api_protocol: http\n",
      }),
    )
    expect(
      (await Effect.runPromise(detectHostMeta("gitlab.com").pipe(Effect.provide(layer))))
        ?.apiProtocol,
    ).toBe("http")
    expect(await Effect.runPromise(detectConfigHosts().pipe(Effect.provide(layer)))).toEqual({
      hosts: ["gitlab.com"],
      defaultHost: "gitlab.com",
    })
    expect(
      await Effect.runPromise(detectConfigCredentials("gitlab.com").pipe(Effect.provide(layer))),
    ).toBe("glpat-next")
  })

  const WRONG_ENTRIES: ReadonlyArray<readonly [string, string]> = [
    ["a number", "5"],
    ["a string", "glpat-astoken"],
    ["a list", "[glpat-a]"],
  ]

  for (const [label, entry] of WRONG_ENTRIES) {
    it(`a host whose entry is ${label} is no host, and the others stay`, async () => {
      const content =
        "host: gitlab.com\n" +
        "hosts:\n" +
        `  gitlab.com: ${entry}\n` +
        "  git.corp.example:\n" +
        "    token: glpat-corp\n"
      expect(enumerateGlabHosts(content)).toEqual({
        hosts: ["git.corp.example"],
        defaultHost: "git.corp.example",
      })
      expect(parseGlabToken(content, "gitlab.com")).toBeUndefined()
      expect(parseGlabToken(content, "git.corp.example")).toBe("glpat-corp")
      const layer = inHome(content)
      expect(
        await Effect.runPromise(detectHostMeta("gitlab.com").pipe(Effect.provide(layer))),
      ).toBeUndefined()
      expect(
        await Effect.runPromise(detectHostMeta("git.corp.example").pipe(Effect.provide(layer))),
      ).toBeDefined()
      expect(
        await Effect.runPromise(detectConfigCredentials("gitlab.com").pipe(Effect.provide(layer))),
      ).toBeUndefined()
    })
  }

  it("a host whose entry is null is a host with nothing set", async () => {
    const content = "hosts:\n  gitlab.com:\n"
    expect(enumerateGlabHosts(content)).toEqual({
      hosts: ["gitlab.com"],
      defaultHost: "gitlab.com",
    })
    expect(parseGlabToken(content, "gitlab.com")).toBeUndefined()
    expect(
      await Effect.runPromise(detectHostMeta("gitlab.com").pipe(Effect.provide(inHome(content)))),
    ).toEqual({
      isOAuth2: false,
      oauth2ExpiryDate: undefined,
      useKeyring: false,
      apiProtocol: undefined,
    })
  })

  it("a field of the wrong type reads as absent, and the host's other fields stay", () => {
    const content =
      "host: 5\n" +
      "use_keyring: true\n" +
      "hosts:\n" +
      "  git.corp.example:\n" +
      "    token: glpat-corp\n" +
      "  gitlab.com:\n" +
      "    token: 5\n" +
      "    is_oauth2: [x]\n" +
      "    api_protocol: 5\n" +
      "    use_keyring: {}\n" +
      "    oauth2_expiry_date: {}\n" +
      "  wrong.example:\n" +
      "    token: glpat-kept\n" +
      "    is_oauth2: [true]\n" +
      "    api_protocol: http\n"
    expect(enumerateGlabHosts(content)).toEqual({
      hosts: ["git.corp.example", "gitlab.com", "wrong.example"],
      defaultHost: "git.corp.example",
    })
    expect(parseGlabToken(content, "gitlab.com")).toBeUndefined()
    expect(readGlabHostMeta(content, "gitlab.com")).toEqual({
      isOAuth2: false,
      oauth2ExpiryDate: undefined,
      useKeyring: true,
      apiProtocol: undefined,
    })
    expect(parseGlabToken(content, "wrong.example")).toBe("glpat-kept")
    const kept = readGlabHostMeta(content, "wrong.example")
    expect(kept.isOAuth2).toBe(false)
    expect(kept.apiProtocol).toBe("http")
  })
})
