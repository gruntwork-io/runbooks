import { describe, expect, it } from "bun:test"
import { Clock, Effect, Fiber, Layer, Option, Redacted, Result, Stream } from "effect"
import { TestClock } from "effect/testing"
import { CredentialError, MAX_TARGET_CHARS } from "@runbooks/blocks-core/contract"
import type { ProviderConfig } from "../../credential/provider.ts"
import {
  type ForgeFailure,
  GitHubApiError,
  GitLabApiError,
  RetryAfterMillis,
} from "../../errors/index.ts"
import { Environment } from "../../services/Environment.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { GitHubClient, type GitHubClientShape } from "../../services/GitHubClient.ts"
import { GitLabClient, type GitLabClientShape } from "../../services/GitLabClient.ts"
import { SystemTrust, type SystemTrustShape } from "../../services/SystemTrust.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeControlledSpawner, makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { gitCredentialProvider } from "./live.ts"
import { MinPollSeconds } from "./provider.ts"

const github = (
  answer: Effect.Effect<{ readonly user: { readonly login: string } }, GitHubApiError>,
) => ({ validateToken: () => answer }) as unknown as GitHubClientShape
const gitlab = (
  answer: Effect.Effect<{ readonly user: { readonly login: string } }, GitLabApiError>,
) => ({ validateToken: () => answer }) as unknown as GitLabClientShape

const config = (environment: Record<string, string> = {}): ProviderConfig => ({
  stateDir: "/state/s1/git",
  environment: new Map(
    Object.entries(environment).map(([name, value]) => [name, Redacted.make(value)]),
  ),
  caBundleFile: Option.none(),
  proxy: Option.none(),
  settings: {},
})

const opened = (
  clients: {
    readonly github?: GitHubClientShape
    readonly gitlab?: GitLabClientShape
    readonly trust?: SystemTrustShape
  },
  environment: Record<string, string> = {},
  spawner: Pick<ReturnType<typeof makeRecordingSpawner>, "layer"> = makeRecordingSpawner(() => ({
    lines: [],
    exitCode: 1,
  })),
  files: Record<string, string> = {},
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(gitCredentialProvider, (construct) => construct(config(environment))),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            GitHubClient,
            clients.github ?? github(Effect.succeed({ user: { login: "octocat" } })),
          ),
          Layer.succeed(
            GitLabClient,
            clients.gitlab ?? gitlab(Effect.succeed({ user: { login: "tanuki" } })),
          ),
          spawner.layer,
          Layer.succeed(FileSystem, testFileSystem(files, ["/home/app"])),
          clients.trust === undefined ? Layer.empty : Layer.succeed(SystemTrust, clients.trust),
          Layer.succeed(Environment, {
            get: (key) => Effect.succeed(key === "GITHUB_TOKEN" ? "fake-app-token" : undefined),
            getAll: () => Effect.succeed({ GITHUB_TOKEN: "fake-app-token", PATH: "/app/bin" }),
            platform: "linux",
          }),
        ),
      ),
    ),
  )

const signInKind = async (provider: Awaited<ReturnType<typeof opened>>, at: "github" | "gitlab") =>
  Option.match(await signInError(provider, at), {
    onNone: () => "succeeded",
    onSome: (error) => error.kind,
  })

const TOKEN = "fake-token-0001"

const signInError = async (
  provider: Awaited<ReturnType<typeof opened>>,
  at: "github" | "gitlab",
  token = TOKEN,
) => {
  const result = await Effect.runPromise(
    Effect.result(
      Stream.runDrain(
        provider.signIn(
          "pat",
          { token: Redacted.make(token) },
          { pins: { provider: at }, requirements: [] },
        ),
      ),
    ),
  )
  return result._tag === "Failure" ? Option.some(result.failure) : Option.none()
}

describe("the app's git provider", () => {
  it("answers a token the host refuses as accessDenied, a TLS failure as tlsError, no answer as network, a request the host calls bad as invalidParams", async () => {
    const answers = [
      [new GitHubApiError({ status: 401, message: "Bad credentials" }), "accessDenied"],
      [new GitHubApiError({ status: 403, message: "Forbidden" }), "accessDenied"],
      [
        new GitHubApiError({ status: 0, message: "self-signed certificate", kind: "tls" }),
        "tlsError",
      ],
      [new GitHubApiError({ status: 0, message: "unknown CA", kind: "server-cert" }), "tlsError"],
      [new GitHubApiError({ status: 0, message: "ECONNREFUSED", kind: "network" }), "network"],
      [new GitHubApiError({ status: 502, message: "Bad Gateway" }), "network"],
      [new GitHubApiError({ status: 400, message: "Bad Request" }), "invalidParams"],
      [new GitHubApiError({ status: 404, message: "Not Found" }), "internal"],
    ] as const
    const kinds = []
    for (const [error] of answers)
      kinds.push(await signInKind(await opened({ github: github(Effect.fail(error)) }), "github"))
    expect(kinds).toEqual(answers.map(([, kind]) => kind))
    const gitlabRefused = await opened({
      gitlab: gitlab(Effect.fail(new GitLabApiError({ status: 401, message: "401 Unauthorized" }))),
    })
    expect(await signInKind(gitlabRefused, "gitlab")).toBe("accessDenied")
  })

  describe("the words for a failure that is no refusal of the token, each of kind network", () => {
    const said = async (failure: ForgeFailure) => {
      const answer = github(Effect.fail(new GitHubApiError(failure)))
      const { kind, message } = Option.getOrThrow(
        await signInError(await opened({ github: answer }), "github"),
      )
      return `${kind}: ${message}`
    }

    it("says the host did not answer when no answer came", async () => {
      const message = "connect ECONNREFUSED"
      const expected = `network: GitHub at github.com did not answer: ${message}`
      expect(await said({ status: 0, message, kind: "network" })).toBe(expected)
      expect(await said({ status: 0, message })).toBe(expected)
    })

    it("gives the reason alone for an answer Runbooks couldn't use, whatever its status", async () => {
      const message = "GitHub answered with more than 8 MiB."
      const statuses = [200, 302, 400, 403, 502]
      expect(
        await Promise.all(statuses.map((status) => said({ status, message, answer: "unusable" }))),
      ).toEqual(statuses.map(() => `network: GitHub at github.com: ${message}`))
    })

    it("gives the reason alone for a request Runbooks never sent", async () => {
      const message = 'invalid GitHub host: "ghe example"'
      expect(await said({ status: 0, message, answer: "neverAsked" })).toBe(
        `network: GitHub at github.com: ${message}`,
      )
    })

    it("says the status of a host's own failure, with its words when it gave any", async () => {
      expect([
        await said({ status: 502, message: "Bad Gateway" }),
        await said({ status: 503, message: "" }),
      ]).toEqual([
        "network: GitHub at github.com answered 502: Bad Gateway",
        "network: GitHub at github.com answered 503",
      ])
    })

    it("never shows the token in a reason", async () => {
      for (const failure of [
        { status: 302, message: `sent to /${TOKEN}`, answer: "unusable" },
        { status: 0, message: `invalid GitHub host: ${TOKEN}`, answer: "neverAsked" },
      ] as const)
        expect(await said(failure)).not.toContain(TOKEN)
    })
  })

  // GitHub gives a rate limit as a 403 with its rate-limit headers, both forges as a 429 (forgeHttp.ts).
  it("answers a rate limit as network, saying to wait, never that the host refused the token", async () => {
    const onGitHub = Option.getOrThrow(
      await signInError(
        await opened({
          github: github(
            Effect.fail(
              new GitHubApiError({
                status: 403,
                message: '{"message":"API rate limit exceeded for user ID 1."}',
                rateLimited: true,
                retryAfterMillis: RetryAfterMillis.make(12 * 60_000),
              }),
            ),
          ),
        }),
        "github",
      ),
    )
    const onGitLab = Option.getOrThrow(
      await signInError(
        await opened({
          gitlab: gitlab(
            Effect.fail(
              new GitLabApiError({ status: 429, message: "Retry later", rateLimited: true }),
            ),
          ),
        }),
        "gitlab",
      ),
    )
    expect([onGitHub, onGitLab].map(({ kind, message }) => [kind, message])).toEqual([
      [
        "network",
        'GitHub at github.com takes no more requests for now: {"message":"API rate limit exceeded for user ID 1."}. Wait about 12 minutes, then Check again or sign in again.',
      ],
      [
        "network",
        "GitLab at https://gitlab.com takes no more requests for now: Retry later. Wait, then Check again or sign in again.",
      ],
    ])
  })

  const APP_TRUST: SystemTrustShape = {
    reread: Effect.succeedNone,
    caBundleFile: Effect.succeedNone,
  }

  const failing = async (kind: "tls" | "server-cert", message: string, trust?: SystemTrustShape) =>
    Option.getOrThrow(
      await signInError(
        await opened({
          gitlab: gitlab(Effect.fail(new GitLabApiError({ status: 0, message, kind }))),
          ...(trust === undefined ? {} : { trust }),
        }),
        "gitlab",
      ),
    )

  it("says how to fix each certificate failure in the app: add the authority for an untrusted chain, the host's administrator for its own certificate", async () => {
    const untrusted = await failing(
      "tls",
      "unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
      APP_TRUST,
    )
    expect(untrusted.kind).toBe("tlsError")
    expect(untrusted.message).toStartWith(
      "GitLab at https://gitlab.com: its certificate isn't signed by an authority Runbooks trusts.",
    )
    expect(untrusted.message).toContain(
      `Add your organization's CA certificate with Custom CA Certificate…, in the Menu at the top right of the window`,
    )
    expect(untrusted.message).toContain("or install it in the system's trust store")
    expect(untrusted.message).toContain("then Check again or sign in again.")
    expect(untrusted.message).toEndWith(
      "Error: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    )
    const wrong = await failing(
      "server-cert",
      "Hostname/IP does not match certificate's altnames: Host: gitlab.com. is not in the cert's altnames: DNS:proxy.example (ERR_TLS_CERT_ALTNAME_INVALID)",
      APP_TRUST,
    )
    expect(wrong.kind).toBe("tlsError")
    expect(wrong.message).toStartWith("GitLab at https://gitlab.com: its certificate is invalid:")
    expect(wrong.message).toContain("Adding a CA certificate won't fix it")
    expect(wrong.message).toContain("check this computer's date and time")
    expect(wrong.message).toContain("ask the host's administrator to fix its certificate")
    expect(wrong.message).toContain("then Check again or sign in again.")
    expect(wrong.message).toContain("Error: Hostname/IP does not match")
    expect(wrong.message).not.toContain("Custom CA Certificate")
  })

  it("says how to fix them in `runbooks mcp`, which gives no SystemTrust: NODE_EXTRA_CA_CERTS, then run it again, and no menu or Check again", async () => {
    const untrusted = await failing(
      "tls",
      "unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    )
    expect(untrusted.kind).toBe("tlsError")
    expect(untrusted.message).toStartWith(
      "GitLab at https://gitlab.com: its certificate isn't signed by an authority Runbooks trusts.",
    )
    expect(untrusted.message).toContain(
      "Set NODE_EXTRA_CA_CERTS to your organization's CA certificate file, then run it again.",
    )
    expect(untrusted.message).toEndWith(
      "Error: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    )
    const wrong = await failing("server-cert", "certificate has expired (CERT_HAS_EXPIRED)")
    expect(wrong.message).toStartWith("GitLab at https://gitlab.com: its certificate is invalid:")
    expect(wrong.message).toContain("check this computer's date and time")
    expect(wrong.message).toContain("then run it again.")
    expect(wrong.message).toEndWith("Error: certificate has expired (CERT_HAS_EXPIRED)")
    for (const message of [untrusted.message, wrong.message]) {
      expect(message).not.toContain("Custom CA Certificate")
      expect(message).not.toContain("Check again")
    }
  })

  describe("with the system's trust store read again, as the app's main gives it", () => {
    const corporate = (read: () => Option.Option<{ readonly message: string }>) => {
      const counted = { validations: 0, reads: 0 }
      let trusted = false
      const client = {
        validateToken: () =>
          Effect.suspend(() => {
            counted.validations += 1
            return trusted
              ? Effect.succeed({ user: { login: "tanuki" } })
              : Effect.fail(
                  new GitLabApiError({
                    status: 0,
                    message: "unable to get local issuer certificate",
                    kind: "tls",
                  }),
                )
          }),
      } as unknown as GitLabClientShape
      const trust: SystemTrustShape = {
        reread: Effect.sync(() => {
          counted.reads += 1
          const notRead = read()
          if (Option.isNone(notRead)) trusted = true
          return notRead
        }),
        caBundleFile: Effect.succeedNone,
      }
      return { counted, clients: { gitlab: client, trust } }
    }

    it("signs in once the store holds the host's authority: read again after the certificate failure, then tried once more", async () => {
      const { counted, clients } = corporate(() => Option.none())
      expect(await signInKind(await opened(clients), "gitlab")).toBe("succeeded")
      expect(counted).toEqual({ validations: 2, reads: 1 })
    })

    it("says to restart Runbooks after installing in the store when the store couldn't be read again, and doesn't try again", async () => {
      const { counted, clients } = corporate(() =>
        Option.some({ message: "the read didn't finish in time" }),
      )
      const error = Option.getOrThrow(await signInError(await opened(clients), "gitlab"))
      expect(error.kind).toBe("tlsError")
      expect(error.message).toStartWith(
        "GitLab at https://gitlab.com: its certificate isn't signed by an authority Runbooks trusts.",
      )
      expect(error.message).toContain(
        `Add your organization's CA certificate with Custom CA Certificate…, in the Menu at the top right of the window, then Check again or sign in again.`,
      )
      expect(error.message).toContain(
        "If you install it in the system's trust store instead, restart Runbooks: it couldn't read the store again (the read didn't finish in time).",
      )
      expect(error.message).toEndWith("Error: unable to get local issuer certificate")
      expect(counted).toEqual({ validations: 1, reads: 1 })
    })

    it("reads the store again for GitHub's device flow too: its start and its polls", async () => {
      const untrusted = new GitHubApiError({ status: 0, message: "self-signed", kind: "tls" })
      const started = {
        deviceCode: "fake-device-code-0002",
        userCode: "ABCD-1234",
        verificationUri: "https://github.com/login/device",
        interval: 0,
        expiresIn: 900,
      }
      for (const [step, client] of [
        ["start", { startOAuthDeviceFlow: () => Effect.fail(untrusted) }],
        [
          "poll",
          {
            startOAuthDeviceFlow: () => Effect.succeed(started),
            pollOAuthToken: () => Effect.fail(untrusted),
          },
        ],
      ] as const) {
        let reads = 0
        const trust: SystemTrustShape = {
          reread: Effect.sync(() => {
            reads += 1
            return Option.some({ message: "the read didn't finish in time" })
          }),
          caBundleFile: Effect.succeedNone,
        }
        const provider = await opened({ github: client as unknown as GitHubClientShape, trust })
        const result = await Effect.runPromise(
          Effect.result(
            Stream.runDrain(
              provider.signIn("oauth", {}, { pins: { provider: "github" }, requirements: [] }),
            ),
          ).pipe(Effect.provide(Layer.succeed(MinPollSeconds, 0))),
        )
        if (result._tag === "Success") throw new Error(`the sign-in succeeded at its ${step}`)
        expect(result.failure.kind).toBe("tlsError")
        expect(result.failure.message).toContain("restart Runbooks")
        expect(reads).toBe(1)
      }
    })

    it("doesn't read the store again for a certificate that is itself wrong", async () => {
      let reads = 0
      const trust: SystemTrustShape = {
        reread: Effect.sync(() => {
          reads += 1
          return Option.none()
        }),
        caBundleFile: Effect.succeedNone,
      }
      const expired = gitlab(
        Effect.fail(
          new GitLabApiError({
            status: 0,
            message: "certificate has expired",
            kind: "server-cert",
          }),
        ),
      )
      expect(await signInKind(await opened({ gitlab: expired, trust }), "gitlab")).toBe("tlsError")
      expect(reads).toBe(0)
    })
  })

  it("shows no host's answer that echoes the token, redacts other tokens in one, and cuts a long one", async () => {
    const answering = (status: number) => (body: (token: string) => string) => ({
      github: {
        validateToken: (token: string) =>
          Effect.fail(
            new GitHubApiError(
              status === 0
                ? { status: 0, message: body(token), kind: "tls" }
                : { status, message: body(token) },
            ),
          ),
      } as unknown as GitHubClientShape,
      gitlab: {
        validateToken: (token: string) =>
          Effect.fail(new GitLabApiError({ status, message: body(token) })),
      } as unknown as GitLabClientShape,
    })
    const echo = (token: string) => `{"message":"no such token: ${token}"}`
    const messages: Array<string> = []
    for (const answer of [answering(400), answering(404), answering(502), answering(0)])
      for (const at of ["github", "gitlab"] as const) {
        const error = await signInError(await opened(answer(echo)), at)
        messages.push(Option.getOrThrow(error).message)
      }
    expect(messages).toHaveLength(8)
    for (const message of messages) {
      expect(message).not.toContain(TOKEN)
      expect(message).toContain("held a secret the app sent it, so the app does not show it")
    }
    const other = "glpat-abcdefghijklmnopqrstu"
    const [redacted, long, plain] = await Promise.all(
      [
        () => `the token ${other} is someone else's`,
        () => `<html>\n${"x".repeat(5000)}</html>`,
        () => "404 Project Not Found",
      ].map(async (body) =>
        Option.getOrThrow(await signInError(await opened(answering(404)(body)), "gitlab")),
      ),
    )
    expect(redacted?.message).toBe(
      "GitLab at https://gitlab.com: the token [REDACTED] is someone else's",
    )
    expect(long?.message.length).toBeLessThan(300)
    expect(long?.message).not.toContain("\n")
    expect(plain?.message).toBe("GitLab at https://gitlab.com: 404 Project Not Found")
    const astral = Option.getOrThrow(
      await signInError(
        await opened(answering(404)(() => `${"x".repeat(199)}\u{1f600} and more`)),
        "gitlab",
      ),
    )
    expect(astral.message).toBe(`GitLab at https://gitlab.com: ${"x".repeat(199)}\u{2026}`)
  })

  it("shows a host's answer without the control characters a terminal acts on", async () => {
    const body =
      "refused\r\n\tby\u001b]52;c;ZmFrZS1jbGlwLTAwMDE=\u0007 \u001b[31mred\u001b[0m\b\u007f\u009b2J done"
    const error = Option.getOrThrow(
      await signInError(
        await opened({
          gitlab: {
            validateToken: () => Effect.fail(new GitLabApiError({ status: 404, message: body })),
          } as unknown as GitLabClientShape,
        }),
        "gitlab",
      ),
    )
    const codes = Array.from({ length: error.message.length }, (_, at) =>
      error.message.charCodeAt(at),
    )
    expect(codes.filter((code) => code < 0x20 || (code >= 0x7f && code <= 0x9f))).toEqual([])
    expect(error.message).toBe(
      "GitLab at https://gitlab.com: refused by]52;c;ZmFrZS1jbGlwLTAwMDE= [31mred[0m2J done",
    )
    for (const separator of [
      "\u0007",
      " ",
      "\n",
      "\u200b",
      "\u034f",
      "\u3164",
      "\ufe00",
      "\ufe0f",
      "\u2800",
    ]) {
      const split = Option.getOrThrow(
        await signInError(
          await opened({
            gitlab: {
              validateToken: (token: string) =>
                Effect.fail(
                  new GitLabApiError({
                    status: 404,
                    message: `no such token: ${token.slice(0, 4)}${separator}${token.slice(4)}`,
                  }),
                ),
            } as unknown as GitLabClientShape,
          }),
          "gitlab",
        ),
      )
      expect([separator, split.message]).toEqual([
        separator,
        "GitLab at https://gitlab.com: (what it said held a secret the app sent it, so the app does not show it)",
      ])
    }
    const reordered = Option.getOrThrow(
      await signInError(
        await opened({
          gitlab: {
            validateToken: () =>
              Effect.fail(
                new GitLabApiError({ status: 404, message: "not \u202efound\u200b here" }),
              ),
          } as unknown as GitLabClientShape,
        }),
        "gitlab",
      ),
    )
    expect(reordered.message).toBe("GitLab at https://gitlab.com: not found here")
    const pasted = "fake-pasted\u0007token-0002"
    const refused = Option.getOrThrow(
      await signInError(
        await opened({
          github: {
            validateToken: (token: string) =>
              Effect.fail(
                new GitHubApiError({
                  status: 0,
                  message: `Header 'authorization' has invalid value: 'Bearer ${token}'`,
                  kind: "network",
                }),
              ),
          } as unknown as GitHubClientShape,
        }),
        "github",
        pasted,
      ),
    )
    expect(refused.message).not.toContain("fake-pasted")
    expect(refused.message).toContain("held a secret the app sent it, so the app does not show it")
  })

  it("shows no device flow answer that echoes the device code it was polled with", async () => {
    const deviceCode = "fake-device-code-0001"
    const client = {
      startOAuthDeviceFlow: () =>
        Effect.succeed({
          deviceCode,
          userCode: "ABCD-1234",
          verificationUri: "https://github.com/login/device",
          interval: 0,
          expiresIn: 900,
        }),
      pollOAuthToken: (_clientId: string, code: string) =>
        Effect.fail(new GitHubApiError({ status: 400, message: `no such device code: ${code}` })),
    } as unknown as GitHubClientShape
    const provider = await opened({ github: client })
    const result = await Effect.runPromise(
      Effect.result(
        Stream.runDrain(
          provider.signIn("oauth", {}, { pins: { provider: "github" }, requirements: [] }),
        ),
      ).pipe(Effect.provide(Layer.succeed(MinPollSeconds, 0))),
    )
    if (result._tag === "Success") throw new Error("the sign-in succeeded")
    expect(result.failure.kind).toBe("invalidParams")
    expect(result.failure.message).not.toContain(deviceCode)
    expect(result.failure.message).toContain(
      "held a secret the app sent it, so the app does not show it",
    )
  })

  it("quotes a device flow start's refusal, a call that sends the host no secret", async () => {
    const client = {
      startOAuthDeviceFlow: () =>
        Effect.fail(new GitHubApiError({ status: 404, message: "Not Found" })),
    } as unknown as GitHubClientShape
    const provider = await opened({ github: client })
    const result = await Effect.runPromise(
      Effect.result(
        Stream.runDrain(
          provider.signIn("oauth", {}, { pins: { provider: "github" }, requirements: [] }),
        ),
      ),
    )
    if (result._tag === "Success") throw new Error("the sign-in succeeded")
    expect(result.failure.message).toBe("GitHub at github.com: Not Found")
  })

  it("takes the expiry a host gives as the login's, and refuses one that has passed", async () => {
    const later = await opened({
      github: github(
        Effect.succeed({ user: { login: "octocat" }, expiresAt: "2999-01-01T00:00:00.000Z" }),
      ),
    })
    expect(await signInKind(later, "github")).toBe("succeeded")
    const env = await Effect.runPromise(later.env)
    expect(Option.map(env.expiresAt, (at) => at.epochMilliseconds)).toEqual(
      Option.some(Date.parse("2999-01-01T00:00:00.000Z")),
    )
    const past = await opened({
      github: github(
        Effect.succeed({ user: { login: "octocat" }, expiresAt: "2001-01-01T00:00:00.000Z" }),
      ),
    })
    expect(await signInKind(past, "github")).toBe("expired")
  })

  it("reads no RUNBOOKS_GITHUB_TOKEN, which only runbooks test takes as a login", async () => {
    const provider = await opened({}, { RUNBOOKS_GITHUB_TOKEN: "fake-ci-token-0001" })
    const found = await Effect.runPromise(
      provider.detect([{ kind: "env", prefix: Option.none() }], { pins: {}, requirements: [] }),
    )
    expect(found).toEqual(Option.none())
  })

  it("sends glab's gitlab.com token to http://gitlab.com never: glab isn't asked, and nothing is checked", async () => {
    const spawner = makeRecordingSpawner((command, args) =>
      command === "glab" && args.slice(0, 3).join(" ") === "config get token"
        ? { lines: [{ line: "fake-glab-token-0001", source: "stdout" }], exitCode: 0 }
        : { lines: [], exitCode: 1 },
    )
    const checked: Array<string | undefined> = []
    const client = {
      validateToken: (_token: string, host?: string) => {
        checked.push(host)
        return Effect.succeed({ user: { login: "tanuki" } })
      },
    } as unknown as GitLabClientShape
    const provider = await opened({ gitlab: client }, { HOME: "/home/person" }, spawner)
    const found = await Effect.runPromise(
      provider.detect([{ kind: "named", name: "cli" }], {
        pins: { provider: "gitlab", host: "http://gitlab.com" },
        requirements: [],
      }),
    )
    expect(found).toEqual(Option.none())
    expect(spawner.calls).toEqual([])
    expect(checked).toEqual([])
  })

  it("takes no token from gh's or glab's file with neither installed", async () => {
    const spawner = makeRecordingSpawner(() => "ENOENT")
    const provider = await opened({}, { HOME: "/home/person" }, spawner, {
      "/home/person/.config/gh/hosts.yml": "github.com:\n    oauth_token: fake-file-token-0001\n",
      "/home/person/.config/glab-cli/config.yml":
        "hosts:\n    gitlab.com:\n        token: fake-file-token-0002\n",
    })
    const found = await Effect.runPromise(
      provider.detect([{ kind: "named", name: "cli" }], { pins: {}, requirements: [] }),
    )
    expect(found).toEqual(Option.none())
    expect(spawner.calls.map((call) => call.command)).toEqual(["gh", "glab"])
  })

  it("runs gh with the provider's environment, without its token variables, and never the app's own", async () => {
    const spawner = makeRecordingSpawner((command, args) =>
      command === "gh" && args.join(" ") === "auth token --hostname github.com"
        ? { lines: [{ line: "fake-cli-token-0001", source: "stdout" }], exitCode: 0 }
        : { lines: [], exitCode: 1 },
    )
    const provider = await opened(
      {},
      { PATH: "/usr/bin", HOME: "/home/person", GITHUB_TOKEN: "fake-env-token-0001" },
      spawner,
    )
    const found = await Effect.runPromise(
      provider.detect([{ kind: "named", name: "cli" }], {
        pins: { provider: "github", host: "github.com" },
        requirements: [],
      }),
    )
    expect(Option.map(found, (each) => each.source)).toEqual(Option.some("cli"))
    const [call] = spawner.calls
    expect(call?.env?.PATH).toBe("/usr/bin")
    expect(call?.env?.HOME).toBe("/home/person")
    expect(call?.env?.GITHUB_TOKEN).toBeUndefined()
    expect(JSON.stringify(spawner.calls)).not.toContain("fake-app-token")
    expect(JSON.stringify(spawner.calls)).not.toContain("/app/bin")
  })
})

describe("the app's git provider, with glab logged into gitlab.com and a self-hosted instance", () => {
  const CORP = "https://gitlab.corp.example"
  const CORP_TOKEN = "fake-corp-glab-token-0001"
  const STALE = "fake-stale-glab-token-0001"
  const GLAB_CONFIG = {
    "/home/person/.config/glab-cli/config.yml":
      "hosts:\n    gitlab.com:\n        api_protocol: https\n    gitlab.corp.example:\n        api_protocol: https\n",
  }

  const glab = (tokens: Readonly<Record<string, string>>) =>
    makeRecordingSpawner((command, args) => {
      const host = args[4]
      const token =
        command === "glab" &&
        args.slice(0, 4).join(" ") === "config get token --host" &&
        host !== undefined
          ? tokens[host]
          : undefined
      return {
        lines: token === undefined ? [] : [{ line: token, source: "stdout" as const }],
        exitCode: 0,
      }
    })

  const withGlab = async (tokens: Readonly<Record<string, string>>) => {
    const spawner = glab(tokens)
    const checked: Array<string | undefined> = []
    const client = {
      validateToken: (token: string, host?: string) => {
        checked.push(host)
        return token === CORP_TOKEN && host === CORP
          ? Effect.succeed({ user: { login: "tanuki" } })
          : Effect.fail(new GitLabApiError({ status: 401, message: "401 Unauthorized" }))
      },
    } as unknown as GitLabClientShape
    const provider = await opened(
      { gitlab: client },
      { HOME: "/home/person" },
      spawner,
      GLAB_CONFIG,
    )
    const asked = () => spawner.calls.map((call) => [call.command, ...call.args].join(" "))
    return { provider, checked, asked }
  }

  it("offers gitlab.com and each host in glab's config, starting on the one glab starts on, and reads the file again at each ask", async () => {
    const at = "/home/person/.config/glab-cli/config.yml"
    const files: Record<string, string> = { ...GLAB_CONFIG }
    const provider = await opened({}, { HOME: "/home/person" }, glab({}), files)
    const listed = async () => {
      const hosts = await Effect.runPromise(
        provider.targets("host", Option.some("gitlab"), Option.none()),
      )
      return hosts.map((host) => [host.name, host.foundIn ?? [], host.default === true])
    }
    expect(await listed()).toEqual([
      ["gitlab.com", ["glab"], true],
      ["gitlab.corp.example", ["glab"], false],
    ])
    const only = "hosts:\n    gitlab.corp.example:\n        api_protocol: https\n"
    files[at] = only
    expect(await listed()).toEqual([
      ["gitlab.com", [], false],
      ["gitlab.corp.example", ["glab"], true],
    ])
    files[at] = `${only}    127.0.0.1:8443:\n        api_protocol: https\n`
    expect(await listed()).toEqual([
      ["gitlab.com", [], false],
      ["gitlab.corp.example", ["glab"], true],
      ["127.0.0.1:8443", ["glab"], false],
    ])
  })

  const detectAt = (
    provider: Awaited<ReturnType<typeof opened>>,
    pins: { readonly [level: string]: string },
  ) =>
    Effect.runPromise(
      Effect.result(provider.detect([{ kind: "named", name: "cli" }], { pins, requirements: [] })),
    )

  const expiredAt = async (statusExits: number, expiry = "2020-01-02 15:04:05 +0000 UTC") => {
    const asked: Array<string> = []
    let renewed = false
    const spawner = makeRecordingSpawner((command, args) => {
      asked.push([command, ...args].join(" "))
      if (args[0] === "auth") {
        renewed = statusExits === 0
        return { lines: [], exitCode: statusExits }
      }
      return {
        lines: [{ line: renewed ? CORP_TOKEN : STALE, source: "stdout" as const }],
        exitCode: 0,
      }
    })
    const client = {
      validateToken: (token: string) =>
        token === CORP_TOKEN
          ? Effect.succeed({ user: { login: "tanuki" } })
          : Effect.fail(new GitLabApiError({ status: 401, message: "401 Unauthorized" })),
    } as unknown as GitLabClientShape
    const provider = await opened({ gitlab: client }, { HOME: "/home/person" }, spawner, {
      "/home/person/.config/glab-cli/config.yml": [
        "hosts:",
        "    gitlab.corp.example:",
        '        is_oauth2: "true"',
        `        oauth2_expiry_date: ${expiry}`,
        "",
      ].join("\n"),
    })
    const result = await detectAt(provider, { provider: "gitlab", host: CORP })
    return { asked, result }
  }

  it("signs in with the token glab renews, when the one it holds has expired", async () => {
    const { asked, result } = await expiredAt(0)
    if (result._tag === "Failure") throw new Error(`detection failed: ${result.failure.message}`)
    expect(Option.map(result.success, ({ identity }) => identity.principal)).toEqual(
      Option.some("tanuki"),
    )
    expect(asked).toEqual([
      "glab auth status --hostname gitlab.corp.example",
      "glab config get token --host gitlab.corp.example",
    ])
  })

  it("has glab renew a login whose expiry is in RFC 822 with a named zone", async () => {
    const { asked, result } = await expiredAt(0, "02 Jan 20 15:04 CET")
    if (result._tag === "Failure") throw new Error(`detection failed: ${result.failure.message}`)
    expect(asked).toEqual([
      "glab auth status --hostname gitlab.corp.example",
      "glab config get token --host gitlab.corp.example",
    ])
  })

  it("shows the host's refusal when glab can't renew the login", async () => {
    const { asked, result } = await expiredAt(1)
    if (result._tag === "Success") throw new Error("detection found a login")
    expect(result.failure.message).toBe(`GitLab at ${CORP} refused the token.`)
    expect(asked).toEqual([
      "glab auth status --hostname gitlab.corp.example",
      "glab config get token --host gitlab.corp.example",
    ])
  })

  it("asks glab only for the instance a block pins: gitlab.com's token is never read or sent", async () => {
    const { provider, checked, asked } = await withGlab({
      "gitlab.com": STALE,
      "gitlab.corp.example": CORP_TOKEN,
    })
    const result = await detectAt(provider, { provider: "gitlab", host: CORP })
    if (result._tag === "Failure") throw new Error(`detection failed: ${result.failure.message}`)
    expect(
      Option.map(result.success, ({ identity, source }) => [
        source,
        identity.targets.host?.id,
        identity.principal,
      ]),
    ).toEqual(Option.some(["cli", CORP, "tanuki"]))
    expect(asked()).toEqual(["glab config get token --host gitlab.corp.example"])
    expect(checked).toEqual([CORP])
  })

  it("goes past gitlab.com's token GitLab refuses to the next host glab is logged into, for a block that pins no host", async () => {
    const { provider, checked, asked } = await withGlab({
      "gitlab.com": STALE,
      "gitlab.corp.example": CORP_TOKEN,
    })
    const result = await detectAt(provider, { provider: "gitlab" })
    if (result._tag === "Failure") throw new Error(`detection failed: ${result.failure.message}`)
    expect(
      Option.map(result.success, ({ identity, source }) => [
        source,
        identity.targets.host?.id,
        identity.principal,
      ]),
    ).toEqual(Option.some(["cli", CORP, "tanuki"]))
    expect(asked()).toEqual([
      "glab config get token --host gitlab.com",
      "glab config get token --host gitlab.corp.example",
    ])
    expect(checked).toEqual(["https://gitlab.com", CORP])
  })

  it("names a pinned instance URL longer than MAX_TARGET_CHARS cut, in its refusal and in checked", async () => {
    const long = `https://${`${"x".repeat(60)}.`.repeat(4)}example`
    const result = await detectAt((await withGlab({ [long.slice(8)]: STALE })).provider, {
      provider: "gitlab",
      host: long,
    })
    if (result._tag === "Success") throw new Error("detection found a login")
    const cut = `${long.slice(0, MAX_TARGET_CHARS - 1)}…`
    expect(result.failure.checked).toEqual({ refused: [cut], unchecked: [] })
    expect(result.failure.message).toBe(`GitLab at ${cut} refused the token.`)
  })

  it("names each host whose token was refused, in the order tried, and never a token", async () => {
    const REVOKED = "fake-revoked-glab-token-0001"
    const refusal = async (
      tokens: Readonly<Record<string, string>>,
      pins: { readonly [level: string]: string },
    ) => {
      const result = await detectAt((await withGlab(tokens)).provider, pins)
      if (result._tag === "Success") throw new Error("detection found a login")
      return result.failure
    }
    const pinned = await refusal(
      { "gitlab.com": CORP_TOKEN, "gitlab.corp.example": REVOKED },
      { provider: "gitlab", host: CORP },
    )
    const unpinned = await refusal(
      { "gitlab.com": STALE, "gitlab.corp.example": REVOKED },
      { provider: "gitlab" },
    )
    expect([pinned.kind, unpinned.kind]).toEqual(["accessDenied", "accessDenied"])
    expect([pinned.checked, unpinned.checked]).toEqual([
      { refused: [CORP], unchecked: [] },
      { refused: ["https://gitlab.com", CORP], unchecked: [] },
    ])
    expect(pinned.message).toContain("GitLab at https://gitlab.corp.example ")
    expect(pinned.message).not.toContain("gitlab.com")
    expect(unpinned.message).toContain("GitLab at https://gitlab.com ")
    expect(unpinned.message).toContain(CORP)
    for (const shown of [Bun.inspect(pinned), Bun.inspect(unpinned)])
      for (const token of [CORP_TOKEN, STALE, REVOKED]) expect(shown).not.toContain(token)
  })
})

describe("a gh or glab that never answers", () => {
  const HOSTS = ["gitlab.com", ...[1, 2, 3, 4].map((n) => `gitlab${n}.corp.example`)]
  const EXPIRED = {
    "/home/person/.config/glab-cli/config.yml": `hosts:\n${HOSTS.map(
      (host) =>
        `    ${host}:\n        is_oauth2: "true"\n        oauth2_expiry_date: 2020-01-02 15:04:05 +0000 UTC\n`,
    ).join("")}`,
  }

  const twoEnd = async (pins: { readonly [level: string]: string }) => {
    const spawner = makeControlledSpawner()
    const block = () => opened({}, { HOME: "/home/person" }, spawner, EXPIRED)
    const providers = [await block(), await block()]
    return Effect.runPromise(
      Effect.gen(function* () {
        const blocks = yield* Effect.forEach(providers, (provider) =>
          Effect.forkChild(
            Effect.gen(function* () {
              const result = yield* Effect.result(
                provider.detect([{ kind: "named", name: "cli" }], { pins, requirements: [] }),
              )
              return { result, seconds: (yield* Clock.currentTimeMillis) / 1000 }
            }),
            { startImmediately: true },
          ),
        )
        yield* TestClock.adjust("10 minutes")
        return yield* Effect.forEach(blocks, Fiber.join)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  }

  it.each([
    ["gitlab", "https://gitlab1.corp.example", "glab", [25, 30]],
    ["github", "ghes.example.com", "gh", [5, 5]],
  ])("says so in each of two %s blocks that pin a host", async (provider, host, tool, seconds) => {
    const ended = await twoEnd({ provider, host })
    const said = new CredentialError({
      kind: "timedOut",
      message: `${tool} did not answer when asked for its login at ${host}.`,
      checked: { refused: [], unchecked: [{ target: host, limit: "time" }] },
    })
    expect(ended).toEqual(seconds.map((at) => ({ result: Result.fail(said), seconds: at })))
  })

  it("ends each at its own limit, naming what it left unchecked, for two GitLab blocks that pin none", async () => {
    const ended = await twoEnd({ provider: "gitlab" })
    expect(ended.map((each) => each.seconds)).toEqual([120, 120])
    const messages = ended.map(({ result }) => {
      if (result._tag === "Success") throw new Error("detection ended without its limit")
      return result.failure.message
    })
    const left = (asked: ReadonlyArray<string>, hosts: string) =>
      `glab did not answer when asked for its login at ${asked.map((host) => `https://${host}`).join(", ")}. Detection stopped at its 2-minute limit, leaving ${hosts} unchecked. To use a host it didn't check, pin the block to it with host or instanceUrl.`
    expect(messages).toEqual([
      left(HOSTS.slice(0, 4), "https://gitlab4.corp.example"),
      left(HOSTS.slice(0, 3), "https://gitlab3.corp.example, https://gitlab4.corp.example"),
    ])
  })
})
