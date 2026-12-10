import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as nodeOs from "node:os"
import * as nodePath from "node:path"
import { DateTime, Effect, Layer, Option, Redacted, Schema } from "effect"
import { BlockId, CredentialError } from "@runbooks/blocks-core/contract"
import { resolveTag } from "@runbooks/blocks-core/registry"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import type { CredentialProvider } from "@runbooks/core/credential/provider"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { fillProps } from "@runbooks/core/document/fill"
import { parseRunbook } from "@runbooks/core/document/parse"
import { type GitAuthServices, makeGitProvider } from "@runbooks/core/domain/gitAuth/provider"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential } from "@runbooks/core/test-utils/views"
import {
  GITHUB_NAMES,
  GITLAB_NAMES,
  type GitProvider,
  METHODS,
  oauthClientIdFor,
  TOKEN_FIELD,
} from "@runbooks/core/domain/gitAuth/request"
import type { BlockView, EngineClient, SessionId } from "@runbooks/core/protocol"
import {
  type GitAuthProps,
  gitAuth,
  gitCredential,
  gitHubAuth,
  gitLabAuth,
  instruction,
  request,
} from "./block.ts"

/** A credential block's view, which GitAuth's is. */
type GitAuthView = Extract<BlockView, { readonly class: "credential" }>
type CredentialView = NonNullable<GitAuthView["credential"]>

// GitAuth's request, outputs, git credential and instruction from its
// props, and the props the parser refuses, with the two aliases. The block
// through the engine against its provider is in provider.test.ts, but for
// an agent's choice of host, which needs this block's request: last here.

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = {
  ...TOY_REGISTRY,
  GitAuth: gitAuth,
  GitHubAuth: gitHubAuth,
  GitLabAuth: gitLabAuth,
}
const blockId = Schema.decodeSync(BlockId)
const TITLE = { title: "Sign in to GitHub" }
/** Its props, decoded, with the title every GitAuth must have. */
const props = (p: object) => Schema.decodeUnknownSync(gitAuth.props)({ ...TITLE, ...p })

describe("GitAuth's request", () => {
  it("looks in the environment, then the CLI, offers GitHub then GitLab, pins nothing and opens Sign in with GitHub, with no props but its title", () => {
    expect(request(props({}))).toEqual({
      detect: [
        { kind: "env", prefix: Option.none() },
        { kind: "named", name: "cli" },
      ],
      pins: {},
      requirements: [],
      settings: { providers: "github,gitlab" },
      methods: Option.none(),
      defaultMethod: Option.some("oauth"),
      methodDefaults: {},
      methodLooks: expect.any(Object),
      // Not asked while signed out: the provider is asked first. A switch of the host asks it.
      levelLooks: { host: { label: "Host" } },
      nothingFoundHint:
        "Sign in below, set GITHUB_TOKEN or GITLAB_TOKEN, or run 'gh auth login' or 'glab auth login' (install the GitHub CLI or the GitLab CLI first if you don't have it).",
    })
  })

  it("asks its host in the sign-in form, in today's picker's words, when it pins its provider and not its host", () => {
    const looks = (written: Partial<GitAuthProps>) => request(props(written)).levelLooks
    const instanceUrl = {
      label: "GitLab Instance URL",
      placeholder: "https://gitlab.com",
      help: "Leave blank for the GitLab host above. Set this to validate a token for a self-hosted instance (e.g. `https://gitlab.example.com`).",
    }
    expect(looks({ provider: "gitlab", hideProviderSelect: true })).toEqual({
      host: { label: "GitLab host", typed: instanceUrl },
    })
    expect(gitLabAuth.locked).toMatchObject({ provider: "gitlab", hideProviderSelect: true })
    // GitHub's picker has no field of its own: its Other instance… opens the engine's.
    expect(looks({ hideProviderSelect: true })).toEqual({ host: { label: "GitHub host" } })
    // A pinned host, or GitLab's instanceUrl, leaves nothing to ask.
    expect([
      looks({ host: "github.example.com" }),
      looks({ instanceUrl: "https://gitlab.example.com" }),
      looks({ provider: "gitlab", hideProviderSelect: true, host: "gitlab.example.com" }),
    ]).toEqual([undefined, undefined, undefined])
    // A block that pins no provider asks the provider, then the host, once the person signs in,
    // and asks no host in the form it shows signed out. The look is for a switch of the host, at
    // the provider it signed in at, which has no GitLab Instance URL field to give.
    expect([looks({ provider: "gitlab" }), looks({})]).toEqual([
      { host: { label: "Host" } },
      { host: { label: "Host" } },
    ])
  })

  it("says one hint when detection finds nothing, true whether or not the CLI is installed: each token variable and CLI sign-in, at the host it pins, to install the CLI first, and nothing with detection off", () => {
    const hint = (written: Partial<GitAuthProps>) => request(props(written)).nothingFoundHint
    expect(hint({ provider: "gitlab", hideProviderSelect: true })).toBe(
      "Sign in below, set GITLAB_TOKEN, or run 'glab auth login' (install the GitLab CLI first if you don't have it).",
    )
    expect(hint({ hideProviderSelect: true })).toBe(
      "Sign in below, set GITHUB_TOKEN, or run 'gh auth login' (install the GitHub CLI first if you don't have it).",
    )
    expect(hint({ instanceUrl: "https://gitlab.example.com" })).toBe(
      "Sign in below, set GITLAB_TOKEN, or run 'glab auth login --hostname gitlab.example.com' (install the GitLab CLI first if you don't have it).",
    )
    expect(hint({ host: "github.com" })).toBe(
      "Sign in below, set GITHUB_TOKEN, or run 'gh auth login' (install the GitHub CLI first if you don't have it).",
    )
    expect(hint({ host: "github.example.com" })).toBe(
      "Sign in below, set GITHUB_TOKEN, or run 'gh auth login --hostname github.example.com' (install the GitHub CLI first if you don't have it).",
    )
    expect(hint({ provider: "gitlab" })).toBe(
      "Sign in below, set GITLAB_TOKEN or GITHUB_TOKEN, or run 'glab auth login' or 'gh auth login' (install the GitLab CLI or the GitHub CLI first if you don't have it).",
    )
    expect(hint({ provider: "gitlab", detectCredentials: false })).toBeUndefined()
  })

  it("tells a block that asks its host to click Reload by it, as today's GitLab block did, and any other to click Check again", () => {
    const last = (written: Partial<GitAuthProps>, method = "pat") =>
      request(props(written))
        .methodLooks?.[method]?.help?.find(({ question }) => question.includes("automatically"))
        ?.answer.split("\n")
        .at(-1)
    const RELOAD = "Then click **Reload**, and Runbooks finds them: no need to reload the runbook."
    const CHECK =
      "Then click **Check again**, and Runbooks finds them: no need to reload the runbook."
    // GitHub's picker shows with one host too: its Other instance… is a choice.
    expect([
      last({ provider: "gitlab", hideProviderSelect: true }),
      last({ hideProviderSelect: true }, "oauth"),
    ]).toEqual([RELOAD, RELOAD])
    expect([
      last({ instanceUrl: "https://gitlab.example.com" }),
      last({ provider: "gitlab" }),
      last({ host: "github.example.com" }, "oauth"),
      last({}, "oauth"),
    ]).toEqual([CHECK, CHECK, CHECK, CHECK])
  })

  it("names each method's button in today's words, Authenticate where it gives none", () => {
    const looks = request(props({})).methodLooks ?? {}
    expect(
      Object.fromEntries(Object.entries(looks).map(([method, look]) => [method, look.submit])),
    ).toEqual({ oauth: "Sign in with GitHub", pat: undefined })
  })

  it("draws each tab with today's icon and its line, the token's naming the providers the block offers", () => {
    const drawn = (looks: ReturnType<typeof request>["methodLooks"]) =>
      Object.fromEntries(
        Object.entries(looks ?? {}).map(([method, look]) => [
          method,
          [look.icon, look.description],
        ]),
      )
    const oauth = [
      "external-link",
      "Click the button below to sign in with GitHub. You'll be redirected to authorize this app.",
    ]
    expect(drawn(request(props({})).methodLooks)).toEqual({
      oauth,
      pat: ["key-round", "Enter a GitHub or GitLab Personal Access Token."],
    })
    expect(drawn(request(props({ provider: "gitlab" })).methodLooks)).toEqual({
      oauth,
      pat: ["key-round", "Enter a GitLab or GitHub Personal Access Token."],
    })
    expect(
      drawn(request(props({ provider: "gitlab", hideProviderSelect: true })).methodLooks),
    ).toEqual({
      oauth,
      pat: ["key-round", "Enter a GitLab Personal Access Token."],
    })
  })

  it("gives the token today's GitLab placeholder and its two questions, by the provider and host the block pins", () => {
    const pat = (written: Partial<GitAuthProps>) => request(props(written)).methodLooks?.["pat"]
    const asked = (written: Partial<GitAuthProps>) => ({
      token: pat(written)?.fields?.["token"],
      questions: (pat(written)?.help ?? []).map(({ question }) => question),
      oauth: (request(props(written)).methodLooks?.["oauth"]?.help ?? []).map(
        ({ question }) => question,
      ),
    })
    expect(asked({ provider: "gitlab", hideProviderSelect: true })).toEqual({
      token: { placeholder: "Your GitLab access token (glpat-...)" },
      questions: ["How do I create a token?", "How can I authenticate to GitLab automatically?"],
      oauth: ["How can I authenticate to GitHub automatically?"],
    })
    const [create, auto] = pat({ provider: "gitlab", hideProviderSelect: true })?.help ?? []
    expect(create?.answer).toContain(
      "[gitlab.com/-/user_settings/personal_access_tokens](https://gitlab.com/-/user_settings/personal_access_tokens)",
    )
    expect(auto?.answer).toContain("Run `glab auth login` in your terminal.")
    expect(auto?.answer).toContain("Set `GITLAB_TOKEN` to your GitLab access token.")
    // A self-managed instance: its own token page, and glab and the environment pointed at it.
    const [ownCreate, ownAuto] = pat({ instanceUrl: "https://gitlab.example.com" })?.help ?? []
    expect(ownCreate?.answer).toContain(
      "(https://gitlab.example.com/-/user_settings/personal_access_tokens)",
    )
    expect(ownAuto?.answer).toContain("Run `glab auth login --hostname gitlab.example.com`")
    expect(ownAuto?.answer).toContain("and `GITLAB_HOST` to `gitlab.example.com`.")
    // GitHub: a fine-grained token on github.com, a classic one on Enterprise Server.
    expect(asked({ hideProviderSelect: true })).toEqual({
      token: {
        placeholder: "github_pat_... or ghp_...",
        help: "Fine-grained tokens start with `github_pat_`, classic tokens with `ghp_`",
      },
      questions: ["How do I create a token?"],
      oauth: ["How can I authenticate to GitHub automatically?"],
    })
    expect(pat({ hideProviderSelect: true })?.help?.[0]?.answer).toContain(
      "(https://github.com/settings/personal-access-tokens/new)",
    )
    expect(pat({ host: "github.example.com" })?.help?.[0]?.answer).toContain(
      "(https://github.example.com/settings/tokens/new)",
    )
    // Neither pinned: a question for each provider, the token's placeholder naming both.
    expect(asked({})).toEqual({
      token: {
        placeholder: "Your GitHub or GitLab access token (github_pat_..., ghp_... or glpat-...)",
      },
      questions: [
        "How do I create a GitHub token?",
        "How do I create a GitLab token?",
        "How can I authenticate to GitLab automatically?",
      ],
      oauth: ["How can I authenticate to GitHub automatically?"],
    })
    // GitHub Enterprise Server's token variable is gh's own for it; a GHE.com tenant's is GITHUB_TOKEN.
    const autoAt = (host: string) =>
      request(props({ host })).methodLooks?.["oauth"]?.help?.[0]?.answer ?? ""
    expect(autoAt("github.example.com")).toContain(
      "Set `GH_ENTERPRISE_TOKEN` to your access token there, and `GH_HOST` to `github.example.com`.",
    )
    expect(autoAt("acme.ghe.com")).toContain(
      "Set `GITHUB_TOKEN` to your access token there, and `GH_HOST` to `acme.ghe.com`.",
    )
    // Detection off: nothing to find automatically.
    expect(
      asked({ provider: "gitlab", hideProviderSelect: true, detectCredentials: false }).questions,
    ).toEqual(["How do I create a token?"])
  })

  it("starts on GitLab, offering it first, and opens Personal Access Token, since GitLab has no OAuth sign-in", () => {
    const asked = request(props({ provider: "gitlab" }))
    expect([asked.settings.providers, asked.pins, asked.defaultMethod]).toEqual([
      "gitlab,github",
      {},
      Option.some("pat"),
    ])
  })

  it("pins the provider with hideProviderSelect, github by default, and offers it alone", () => {
    expect(request(props({ hideProviderSelect: true })).pins).toEqual({ provider: "github" })
    const gitlab = request(props({ provider: "gitlab", hideProviderSelect: true }))
    expect([gitlab.pins, gitlab.settings.providers, gitlab.defaultMethod]).toEqual([
      { provider: "gitlab" },
      "gitlab",
      Option.some("pat"),
    ])
  })

  it("pins the host it names, normalized, and the provider with it: a host is one provider's", () => {
    expect(request(props({ host: "https://GitHub.Example.com/acme/infra" })).pins).toEqual({
      provider: "github",
      host: "github.example.com",
    })
    expect(request(props({ provider: "gitlab", host: "gitlab.example.com" })).pins).toEqual({
      provider: "gitlab",
      host: "https://gitlab.example.com",
    })
  })

  it("pins GitLab's instanceUrl over host, as the provider and the host", () => {
    const asked = request(
      props({ instanceUrl: "https://gitlab.corp.example/", host: "ignored.example" }),
    )
    expect([asked.pins, asked.settings.host]).toEqual([
      { provider: "gitlab", host: "https://gitlab.corp.example" },
      "https://gitlab.corp.example",
    ])
  })

  it("maps sources in order, turns detection off with false, and asks the device flow for the scopes named", () => {
    expect(
      request(
        props({
          detectCredentials: ["cli", { env: { prefix: "PROD_" } }, { block: "token" }, "env"],
          oauthScopes: [" repo ", "read:org", " "],
        }),
      ),
    ).toMatchObject({
      detect: [
        { kind: "named", name: "cli" },
        { kind: "env", prefix: Option.some("PROD_") },
        { kind: "outputs", from: blockId("token") },
        { kind: "env", prefix: Option.none() },
      ],
      settings: { oauthScopes: "repo read:org" },
    })
    expect(request(props({ detectCredentials: false })).detect).toEqual([])
    expect(request(props({ oauthScopes: [] })).settings.oauthScopes).toBeUndefined()
  })

  // A string oauthClientId means what it does in today's app: the OAuth app
  // for the host the block pins, or for github.com when it pins none.
  it("gives the provider a string OAuth app for the host the block pins, normalized", () => {
    const pinned = request(
      props({ host: "https://GHES.example.com/", oauthClientId: " Iv1.ghes " }),
    ).settings
    expect(oauthClientIdFor(pinned, "ghes.example.com")).toBe("Iv1.ghes")
    expect(oauthClientIdFor(pinned, "github.com")).toBeUndefined()
    expect(
      request(props({ host: "ghes.example.com", oauthClientId: "Iv1.ghes" })).defaultMethod,
    ).toEqual(Option.some("oauth"))
  })

  it("gives the provider a string OAuth app for github.com when the block pins no host", () => {
    const unpinned = request(props({ oauthClientId: "Iv1.dotcom" })).settings
    expect(oauthClientIdFor(unpinned, "github.com")).toBe("Iv1.dotcom")
    // A host chosen from the list or typed under Other instance… isn't the app's.
    expect(oauthClientIdFor(unpinned, "ghes.example.com")).toBeUndefined()
    expect(oauthClientIdFor(unpinned, "acme.ghe.com")).toBeUndefined()
    // A GitLab pin offers no GitHub: the string stays github.com's.
    const gitlab = request(
      props({ instanceUrl: "https://gitlab.example.com", oauthClientId: "Iv1.dotcom" }),
    ).settings
    expect(oauthClientIdFor(gitlab, "github.com")).toBe("Iv1.dotcom")
  })

  it("gives the provider a map's OAuth apps, each by its normalized host", () => {
    const each = request(
      props({
        oauthClientId: { "https://GHES.example.com": "Iv1.ghes", "acme.ghe.com": "Iv1.ghec" },
      }),
    ).settings
    expect(oauthClientIdFor(each, "ghes.example.com")).toBe("Iv1.ghes")
    expect(oauthClientIdFor(each, "acme.ghe.com")).toBe("Iv1.ghec")
    expect(oauthClientIdFor(each, "github.com")).toBeUndefined()
  })

  it("offers the methods it lists, in its order, opening on its defaultTab, else the first that can start where it starts", () => {
    const opens = (p: object) => request(props(p)).defaultMethod
    expect(request(props({ methods: ["pat", "oauth"] }))).toMatchObject({
      methods: Option.some(["pat", "oauth"]),
      defaultMethod: Option.some("pat"),
    })
    expect(opens({ methods: ["oauth", "pat"], defaultTab: "pat" })).toEqual(Option.some("pat"))
    // Sign in with GitHub can't start on GitLab, or at an enterprise host with no app.
    expect(opens({ provider: "gitlab", methods: ["oauth", "pat"] })).toEqual(Option.some("pat"))
    expect(opens({ host: "ghes.example.com", methods: ["oauth", "pat"] })).toEqual(
      Option.some("pat"),
    )
    // Offered alone, it opens anyway, and its tab says why it can't start.
    expect(opens({ host: "ghes.example.com", methods: ["oauth"] })).toEqual(Option.some("oauth"))
  })

  it("opens Personal Access Token for an enterprise host with no OAuth app, and when the block asks for it", () => {
    expect(request(props({ host: "ghes.example.com" })).defaultMethod).toEqual(Option.some("pat"))
    expect(
      request(props({ host: "ghes.example.com", oauthClientId: { "ghes.example.com": "Iv1.x" } }))
        .defaultMethod,
    ).toEqual(Option.some("oauth"))
    expect(request(props({ defaultTab: "pat" })).defaultMethod).toEqual(Option.some("pat"))
    expect(request(props({ defaultTab: "oauth" })).defaultMethod).toEqual(Option.some("oauth"))
    // A defaultTab that cannot start is passed over, as the docs say: GitLab has no Sign in with GitHub.
    expect(
      request(props({ provider: "gitlab", hideProviderSelect: true, defaultTab: "oauth" }))
        .defaultMethod,
    ).toEqual(Option.some("pat"))
  })

  it("declares both providers' names, publishes identity by the provider it pins, never a token", () => {
    expect(gitAuth.envNames).toEqual([...GITHUB_NAMES, ...GITLAB_NAMES])
    const keys = (p: object) => Object.keys(gitAuth.outputs(props(p))).sort()
    expect(keys({})).toEqual([
      "GITHUB_HOST",
      "GITHUB_USER",
      "GITLAB_HOST",
      "GITLAB_USER",
      "GIT_PROVIDER",
    ])
    expect(keys({ hideProviderSelect: true })).toEqual([
      "GITHUB_HOST",
      "GITHUB_USER",
      "GIT_PROVIDER",
    ])
    expect(keys({ instanceUrl: "https://gitlab.corp.example" })).toEqual([
      "GITLAB_HOST",
      "GITLAB_USER",
      "GIT_PROVIDER",
    ])
    expect(Object.values(gitAuth.outputs(props({}))).every((output) => !output.sensitive)).toBe(
      true,
    )
  })

  it("names the block a source reads, for the parser, and only that one", () => {
    const reference = gitAuth.references.detectCredentials
    if (reference === undefined || typeof reference === "string") throw new Error("not nested")
    expect(reference.capability).toBe("run")
    const idsOf = (detectCredentials: unknown) => {
      const sources = props({ detectCredentials }).detectCredentials
      return sources === undefined ? undefined : reference.ids(sources)
    }
    expect(idsOf(false)).toEqual([])
    expect(idsOf(["env", "cli", { env: { prefix: "PROD_" } }])).toEqual([])
    expect(idsOf(["cli", { block: "token" }, "env"])).toEqual([blockId("token")])
  })
})

describe("GitAuth's git credential", () => {
  const values = (entries: Record<string, string>) =>
    new Map(Object.entries(entries).map(([name, value]) => [name, Redacted.make(value)] as const))
  const revealed = (entries: Record<string, string>) =>
    Option.map(gitCredential(values(entries)), (ref) => ({
      ...ref,
      token: Redacted.value(ref.token),
    }))

  it("is the GitHub token for its host, else the GitLab token for its instance", () => {
    expect(revealed({ GITHUB_TOKEN: "gh-tok", GITHUB_HOST: "ghes.example.com" })).toEqual(
      Option.some({ provider: "github", host: "ghes.example.com", token: "gh-tok" }),
    )
    expect(revealed({ GITLAB_TOKEN: "gl-tok", GITLAB_HOST: "gitlab.corp.example" })).toEqual(
      Option.some({ provider: "gitlab", host: "https://gitlab.corp.example", token: "gl-tok" }),
    )
  })

  it("keeps the http scheme GITLAB_HOST gives an instance reached over http", () => {
    expect(
      Option.map(
        revealed({ GITLAB_TOKEN: "gl-tok", GITLAB_HOST: "http://gitlab.local:8080" }),
        (ref) => ref.host,
      ),
    ).toEqual(Option.some("http://gitlab.local:8080"))
  })

  it("takes the provider's default host when the values name none, and is none with no token", () => {
    expect(revealed({ GITHUB_TOKEN: "gh-tok" })).toEqual(
      Option.some({ provider: "github", host: "github.com", token: "gh-tok" }),
    )
    expect(revealed({ GITLAB_TOKEN: "gl-tok" })).toEqual(
      Option.some({ provider: "gitlab", host: "https://gitlab.com", token: "gl-tok" }),
    )
    expect(revealed({ GITHUB_USER: "octocat", GITHUB_HOST: "github.com" })).toEqual(Option.none())
  })

  it("is GitHub's when values hold both providers' tokens, which one login never gives", () => {
    expect(
      Option.map(
        revealed({ GITLAB_TOKEN: "gl-tok", GITHUB_TOKEN: "gh-tok" }),
        (ref) => ref.provider,
      ),
    ).toEqual(Option.some("github"))
  })
})

describe("GitAuth's instruction", () => {
  it("says to log into GitHub with the repo scope, as today's block words it, and names no command", () => {
    expect(instruction(props({}))).toEqual([
      { kind: "text", markdown: "Log into GitHub." },
      { kind: "text", markdown: "Make sure your login has these scopes: `repo`." },
    ])
  })

  it("says to log into GitLab with today's scopes and glab's command, naming a self-hosted instance", () => {
    expect(instruction(props({ provider: "gitlab" }))).toEqual([
      { kind: "text", markdown: "Log into GitLab." },
      {
        kind: "text",
        markdown: "Make sure your login has these scopes: `read_repository`, `write_repository`.",
      },
      { kind: "code", language: "bash", code: "glab auth login" },
    ])
    expect(instruction(props({ instanceUrl: "https://gitlab.corp.example:8443" }))).toEqual([
      { kind: "text", markdown: "Log into GitLab at `https://gitlab.corp.example:8443`." },
      {
        kind: "text",
        markdown: "Make sure your login has these scopes: `read_repository`, `write_repository`.",
      },
      {
        kind: "code",
        language: "bash",
        code: "glab auth login --hostname gitlab.corp.example:8443",
      },
    ])
  })

  it("names an enterprise host and the scopes named, and leaves the scopes out when none are named", () => {
    expect(
      instruction(props({ host: "ghes.example.com", oauthScopes: ["repo", "workflow"] })),
    ).toEqual([
      { kind: "text", markdown: "Log into GitHub at `ghes.example.com`." },
      { kind: "text", markdown: "Make sure your login has these scopes: `repo`, `workflow`." },
    ])
    expect(instruction(props({ oauthScopes: [] }))).toEqual([
      { kind: "text", markdown: "Log into GitHub." },
    ])
  })

  it("leaves out a scope that can't be pasted, and says why", () => {
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    expect(instruction(props({ oauthScopes: ["repo", "x\x1b[2J", "s".repeat(5000)] }))).toEqual([
      { kind: "text", markdown: "Log into GitHub." },
      {
        kind: "text",
        markdown: `Make sure your login has these scopes: \`repo\`. A scope the block names is left out, as it can't be pasted: it holds U+001B, ${why}`,
      },
    ])
    expect(instruction(props({ oauthScopes: [String.fromCodePoint(0x202e)] }))).toEqual([
      { kind: "text", markdown: "Log into GitHub." },
      {
        kind: "text",
        markdown: `A scope the block names is left out, as it can't be pasted: it holds U+202E, ${why}`,
      },
    ])
  })
})

describe("GitAuth's glab command, pasted", () => {
  /** The shells a person may paste into: one not installed here is a named skip, not a silent drop. */
  const SHELLS = ["sh", "bash", "zsh", "dash", "ksh"].map((shell) => ({
    shell,
    installed: spawnSync("sh", ["-c", `command -v ${shell}`]).status === 0,
  }))
  const code = (instanceUrl: string) =>
    instruction(props({ instanceUrl })).flatMap((step) => (step.kind === "code" ? [step.code] : []))

  it("quotes an instance's host a shell would read otherwise, an IPv6 address's brackets", () => {
    expect(code("https://[::1]:8443")).toEqual(["glab auth login --hostname '[::1]:8443'"])
    expect(code("https://gitlab.corp.example:8443")).toEqual([
      "glab auth login --hostname gitlab.corp.example:8443",
    ])
  })

  for (const { shell, installed } of SHELLS)
    it.skipIf(!installed)(
      `gives glab the host exactly, in ${shell}${installed ? "" : " (not installed here)"}`,
      () => {
        const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "glab-host-"))
        try {
          const bin = nodePath.join(home, ".bin")
          nodeFs.mkdirSync(bin)
          // A stub glab that prints each argument it gets, NUL-ended.
          nodeFs.writeFileSync(nodePath.join(bin, "glab"), `#!/bin/sh\nprintf '%s\\0' "$@"\n`, {
            mode: 0o755,
          })
          const proc = spawnSync(shell, ["-c", code("https://[::1]:8443")[0] ?? ""], {
            cwd: home,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
          })
          expect({ status: proc.status, args: proc.stdout.split("\0").slice(0, -1) }).toEqual({
            status: 0,
            args: ["auth", "login", "--hostname", "[::1]:8443"],
          })
        } finally {
          nodeFs.rmSync(home, { recursive: true, force: true })
        }
      },
    )
})
/** A form that asks for the provider, with no answer to start with. */
const FORM = '<Form id="where">\n```yaml\n- name: GitProvider\n  type: string\n```\n</Form>'

describe("GitAuth's props, as the parser reports them", () => {
  /** Each configuration error in `runbook`, with its code, line, prop and message. */
  const errorsIn = (...blocks: ReadonlyArray<string>) =>
    configErrors(
      parseRunbook(blocks.join("\n\n"), REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" }),
    ).map((error) => ({
      code: error.code,
      line: error.location.span.start.line,
      prop: error.location.prop,
      message: error.message,
    }))

  it("needs a title with text in it, for GitAuth and each alias", () => {
    expect(
      errorsIn(
        '<GitAuth id="untitled" />',
        '<GitHubAuth id="gh" />',
        '<GitLabAuth id="gl" title="  " />',
        '<GitAuth id="fine" title="Sign in" />',
      ),
    ).toEqual([
      { code: "badProp", line: 1, prop: "title", message: "<GitAuth> needs the `title` prop." },
      { code: "badProp", line: 3, prop: "title", message: "<GitHubAuth> needs the `title` prop." },
      {
        code: "badProp",
        line: 5,
        prop: "title",
        message:
          'the `title` prop of <GitLabAuth>: it holds no text: name it, such as title="Sign in to GitHub"',
      },
    ])
  })

  it("refuses a host or instance URL that doesn't parse, and an instanceUrl on a GitHub block, each at its prop", () => {
    const errors = errorsIn(
      '<GitAuth id="a" title="t" host="not a host" />',
      '<GitAuth id="b" title="t" provider="gitlab" host="ftp://gitlab.corp" />',
      '<GitAuth id="c" title="t" instanceUrl="https://gitlab.corp" provider="github" />',
      '<GitLabAuth id="d" title="t" instanceUrl="gitlab corp" />',
      '<GitAuth id="e" title="t" oauthClientId={{ "not a host": "Iv1.x" }} />',
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([
      [1, "host"],
      [3, "host"],
      [5, "instanceUrl"],
      [7, "instanceUrl"],
      [9, "oauthClientId"],
    ])
    expect(errors[0]?.message).toContain("not a GitHub host")
    expect(errors[1]?.message).toContain("not a GitLab host or instance URL")
    expect(errors[2]?.message).toContain('set provider="gitlab"')
  })

  // An instance over http:// would get the token unencrypted, so the runbook
  // has to opt in.
  it("refuses a GitLab instance over http:// at its prop, naming allowPlainHttp, unless the block sets it", () => {
    const errors = errorsIn(
      '<GitLabAuth id="a" title="t" instanceUrl="http://gitlab.corp.example" />',
      '<GitAuth id="b" title="t" provider="gitlab" host="http://gitlab.corp.example:8080" />',
      '<GitLabAuth id="c" title="t" instanceUrl="http://gitlab.corp.example" allowPlainHttp={true} />',
      '<GitAuth id="d" title="t" provider="gitlab" host="http://gitlab.corp.example" allowPlainHttp />',
      '<GitLabAuth id="e" title="t" instanceUrl="https://gitlab.corp.example" />',
      // A GitHub host is reached over https whatever its scheme.
      '<GitHubAuth id="f" title="t" host="http://ghes.corp.example" />',
      '<GitLabAuth id="g" title="t" instanceUrl="http://gitlab.corp.example" allowPlainHttp={false} />',
      // The scheme in any case.
      '<GitLabAuth id="h" title="t" instanceUrl="HTTP://gitlab.corp.example" />',
      '<GitAuth id="i" title="t" provider="gitlab" host="hTtP://gitlab.corp.example:8080/" />',
    )
    expect(errors.map(({ code, line, prop }) => [code, line, prop])).toEqual([
      ["badProp", 1, "instanceUrl"],
      ["badProp", 3, "host"],
      ["badProp", 13, "instanceUrl"],
      ["badProp", 15, "instanceUrl"],
      ["badProp", 17, "host"],
    ])
    // Each names the instance, as it reads.
    expect(errors.map(({ message }) => message.match(/it names (\S+),/)?.[1])).toEqual([
      "http://gitlab.corp.example",
      "http://gitlab.corp.example:8080",
      "http://gitlab.corp.example",
      "http://gitlab.corp.example",
      "http://gitlab.corp.example:8080",
    ])
    for (const { message } of errors) {
      expect(message).toContain("plain http://")
      expect(message).toContain("allowPlainHttp={true}")
    }
  })

  it("refuses http:// written before a value the prop reads, in any case, and leaves a scheme the value gives to the filled check", () => {
    const errors = errorsIn(
      '<Run id="mint" command="make" outputs={["host", "group", "url"]} />',
      '<GitLabAuth id="a" title="t" instanceUrl="http://{{ .outputs.mint.host }}" />',
      '<GitLabAuth id="b" title="t" instanceUrl="HTTP://gitlab.corp.example/{{ .outputs.mint.group }}" />',
      '<GitAuth id="c" title="t" provider="gitlab" host="hTtP://{{ .outputs.mint.host }}:8080" />',
      // Its scheme is the value's: checked once filled.
      '<GitLabAuth id="d" title="t" instanceUrl="{{ .outputs.mint.url }}" />',
      '<GitLabAuth id="e" title="t" instanceUrl="https://{{ .outputs.mint.host }}" />',
      '<GitLabAuth id="f" title="t" instanceUrl="http://{{ .outputs.mint.host }}" allowPlainHttp />',
      // No instance and no value: the URL check's error alone.
      '<GitLabAuth id="g" title="t" instanceUrl="http://gitlab corp.example" />',
    )
    expect(errors.filter(({ line }) => line === 15).map(({ message }) => message)).toEqual([
      expect.stringContaining("not a GitLab instance URL"),
    ])
    expect(
      errors.map(({ line, prop, message }) => [
        line,
        prop,
        message.match(/it names (.+?), a GitLab instance/)?.[1],
      ]),
    ).toEqual([
      [3, "instanceUrl", "http://{{ .outputs.mint.host }}"],
      [5, "instanceUrl", "http://gitlab.corp.example"],
      [7, "host", "hTtP://{{ .outputs.mint.host }}:8080"],
      [15, "instanceUrl", undefined],
    ])
    // A filled value names the instance it was filled with.
    const filled = Schema.decodeUnknownExit(gitAuth.props)({
      ...TITLE,
      instanceUrl: "HTTP://gitlab.lab.example:8080",
    })
    expect(String(filled)).toContain("it names http://gitlab.lab.example:8080, a GitLab instance")
  })

  // The refusal of http:// before a value named the prop
  // as written, and with it a credential the author wrote there, which
  // reached the configuration error, the log, MCP and the window.
  it("names an http:// instance that reads a value by its scheme and host alone, never a user, password, path, query or fragment written with it", () => {
    const SECRET = "FAKESECRET1234"
    const errors = errorsIn(
      '<Run id="mint" command="make" outputs={["host"]} />',
      `<GitLabAuth id="a" title="t" instanceUrl="http://user:${SECRET}@{{ .outputs.mint.host }}" />`,
      `<GitLabAuth id="b" title="t" instanceUrl="http://${SECRET}@{{ .outputs.mint.host }}" />`,
      `<GitLabAuth id="c" title="t" instanceUrl="http://{{ .outputs.mint.host }}/?token=${SECRET}" />`,
      `<GitLabAuth id="c2" title="t" instanceUrl="http://{{ .outputs.mint.host }}?token=${SECRET}" />`,
      `<GitLabAuth id="c3" title="t" instanceUrl="http://{{ .outputs.mint.host }}#${SECRET}" />`,
      `<GitAuth id="d" title="t" provider="gitlab" host="HTTP://u:${SECRET}@{{ .outputs.mint.host }}:8080/x#${SECRET}" />`,
      // A password with a "/" in it ends the host there: one that is
      // neither a name nor a value names none; one that reads as a name and
      // a port is the URL parser's instance, named as it reads.
      `<GitLabAuth id="e" title="t" instanceUrl="http://user:${SECRET}/x@{{ .outputs.mint.host }}" />`,
      `<GitLabAuth id="f" title="t" instanceUrl="http://user:1234/${SECRET}@{{ .outputs.mint.host }}" />`,
    )
    expect(
      errors.map(({ line, prop, message }) => [
        line,
        prop,
        message.match(/it names (.*?)a GitLab instance over plain http:\/\//)?.[1],
      ]),
    ).toEqual([
      [3, "instanceUrl", "http://{{ .outputs.mint.host }}, "],
      [5, "instanceUrl", "http://{{ .outputs.mint.host }}, "],
      [7, "instanceUrl", "http://{{ .outputs.mint.host }}, "],
      [9, "instanceUrl", "http://{{ .outputs.mint.host }}, "],
      [11, "instanceUrl", "http://{{ .outputs.mint.host }}, "],
      [13, "host", "HTTP://{{ .outputs.mint.host }}:8080, "],
      [15, "instanceUrl", ""],
      [17, "instanceUrl", "http://user:1234, "],
    ])
    for (const { message } of errors) expect(message).not.toContain(SECRET)
  })

  it("names the instance an http:// or allowPlainHttp refusal is about by its start, in at most 253 characters, each character a reader doesn't see as its code point", () => {
    const filler = "a".repeat(100_000)
    const errors = errorsIn(
      '<Run id="mint" command="make" outputs={["host"]} />',
      `<GitLabAuth id="a" title="t" instanceUrl="http://{{ .outputs.mint.host\u202E }}" />`,
      `<GitLabAuth id="b" title="t" instanceUrl="http://{{ .outputs.mint.host ${filler} }}" />`,
      `<GitLabAuth id="c" title="t" instanceUrl="HTTPS://${filler}{{ .outputs.mint.host }}" allowPlainHttp />`,
    )
    const cut = (text: string) => `${text}${"a".repeat(253 - text.length)}…`
    expect(errors.map(({ line, prop, message }) => [line, prop, message.length < 700])).toEqual([
      [3, "instanceUrl", true],
      [5, "instanceUrl", true],
      [7, "allowPlainHttp", true],
    ])
    const [marked, long, pinned] = errors.map(({ message }) => message)
    expect(marked).toContain("it names http://{{ .outputs.mint.host<U+202E> }}, a GitLab instance")
    expect(long).toContain(`it names ${cut("http://{{ .outputs.mint.host ")}, a GitLab instance`)
    expect(pinned).toContain(`this block pins ${cut("HTTPS://")}: remove it`)
  })

  // allowPlainHttp beside an https:// instance allowed
  // nothing, silently, as it did on a block that pins none (60b63ec33).
  it("refuses allowPlainHttp where it would allow nothing: on a block that pins no GitLab instance, or beside one written over https://", () => {
    const errors = errorsIn(
      '<GitHubAuth id="a" title="t" allowPlainHttp />',
      '<GitHubAuth id="b" title="t" host="ghes.corp.example" allowPlainHttp={true} />',
      '<GitLabAuth id="c" title="t" allowPlainHttp />',
      '<GitAuth id="d" title="t" allowPlainHttp />',
      '<GitHubAuth id="e" title="t" allowPlainHttp={false} />',
      '<GitLabAuth id="f" title="t" instanceUrl="https://gitlab.corp.example" allowPlainHttp />',
      // A bare host is https; so is https:// written before a value, in any case.
      '<GitAuth id="g" title="t" provider="gitlab" host="gitlab.corp.example" allowPlainHttp />',
      '<Run id="mint" command="make" outputs={["host", "url", "s"]} />',
      '<GitLabAuth id="h" title="t" instanceUrl="HTTPS://{{ .outputs.mint.host }}" allowPlainHttp />',
      // The scheme left to a value: it may fill to http://.
      '<GitLabAuth id="i" title="t" instanceUrl="{{ .outputs.mint.url }}" allowPlainHttp />',
      '<GitLabAuth id="j" title="t" instanceUrl="http{{ .outputs.mint.s }}://gitlab.corp.example" allowPlainHttp />',
      '<GitLabAuth id="k" title="t" instanceUrl="gitlab.{{ .outputs.mint.host }}" allowPlainHttp />',
      '<GitLabAuth id="l" title="t" instanceUrl="https://gitlab.corp.example" allowPlainHttp={false} />',
    )
    const github =
      "it does nothing on GitHub, which is reached over https:// whatever the host says: remove it"
    const none =
      "it allows a GitLab instance the block pins over http:// in instanceUrl or host, and the block pins none: pin one, or remove it"
    const https = (pinned: string) =>
      `it allows plain http only for an http:// instance the block pins, and this block pins ${pinned}: remove it`
    // Each error whole: one message, never two joined at one prop.
    const said = new Map([
      [github, "github"],
      [none, "none"],
    ])
    expect(
      errors.map(({ line, prop, message }) => {
        const issue = message.replace(/^the `allowPlainHttp` prop of <\w+>: /, "")
        return [line, prop, said.get(issue) ?? issue]
      }),
    ).toEqual([
      [1, "allowPlainHttp", "github"],
      [3, "allowPlainHttp", "github"],
      [5, "allowPlainHttp", "none"],
      [7, "allowPlainHttp", "none"],
      [11, "allowPlainHttp", https("https://gitlab.corp.example")],
      [13, "allowPlainHttp", https("https://gitlab.corp.example")],
      [17, "allowPlainHttp", https("HTTPS://{{ .outputs.mint.host }}")],
    ])
    // The fill never runs the check: a value that fills to https:// beside
    // allowPlainHttp is no error. This is the decode the engine makes filled.
    expect(
      Schema.decodeUnknownExit(gitAuth.props)({
        ...TITLE,
        instanceUrl: "https://gitlab.corp.example",
        allowPlainHttp: true,
      })._tag,
    ).toBe("Success")
  })

  it("pins an http:// GitLab instance the block allows, as written, and refuses one filled in without allowPlainHttp", () => {
    const allowed = request(
      props({ instanceUrl: "http://gitlab.corp.example/", allowPlainHttp: true }),
    )
    expect(allowed.pins).toEqual({ provider: "gitlab", host: "http://gitlab.corp.example" })
    // A prop that reads a value is decoded again once filled: this is that decode.
    const filled = Schema.decodeUnknownExit(gitAuth.props)({
      ...TITLE,
      instanceUrl: "http://gitlab.corp.example",
    })
    expect(filled._tag).toBe("Failure")
    expect(String(filled)).toContain("allowPlainHttp={true}")
  })

  it("checks a host or instance URL that reads a value once it is filled, not as written", () => {
    expect(
      errorsIn(
        '<Run id="mint" command="make" outputs={["host"]} />',
        '<GitHubAuth id="gh" title="t" host="{{ .outputs.mint.host }}" />',
        '<GitLabAuth id="gl" title="t" instanceUrl="https://{{ .outputs.mint.host }}" />',
      ),
    ).toEqual([])
  })

  // Before the fix, such a host passed validate, and the
  // instruction mode's glab login command, copied, ran what it held.
  it("refuses an instance URL whose host holds a shell's characters or a user, as a GitHub host's", () => {
    const errors = errorsIn(
      '<GitLabAuth id="a" title="t" instanceUrl="https://a$(touch${IFS}x)`id`.example" />',
      '<GitLabAuth id="b" title="t" instanceUrl="https://gitlab.corp.example@evil.example" />',
      '<GitAuth id="c" title="t" provider="gitlab" host="a;id.example" />',
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([
      [1, "instanceUrl"],
      [3, "instanceUrl"],
      [5, "host"],
    ])
    for (const error of errors) expect(error.message).toContain("not a GitLab")
  })

  it("checks a host or instance URL with an unclosed {{ as written: it reads no value", () => {
    const errors = errorsIn(
      '<GitHubAuth id="gh" title="t" host="{{ .inputs.Host" />',
      '<GitLabAuth id="gl" title="t" instanceUrl="https://{{ .inputs.Host" />',
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([
      [1, "host"],
      [3, "instanceUrl"],
    ])
    expect(errors[0]?.message).toContain("not a GitHub host")
    expect(errors[1]?.message).toContain("not a GitLab instance URL")
  })

  it("refuses two block sources, and a prefix the provider can't read", () => {
    expect(
      errorsIn(
        '<GitAuth id="two" title="t" detectCredentials={[{ block: "a" }, { block: "b" }]} />',
        '<GitAuth id="lower" title="t" detectCredentials={[{ env: { prefix: "prod_" } }]} />',
        '<Run id="a" command="a" />',
        '<Run id="b" command="b" />',
      ).map(({ line, prop }) => [line, prop]),
    ).toEqual([
      [1, "detectCredentials"],
      [3, "detectCredentials"],
    ])
  })

  it("refuses a defaultTab that names no method, naming the two it can name", () => {
    const errors = errorsIn(
      '<GitAuth id="upper" title="t" defaultTab="PAT" />',
      '<GitHubAuth id="nope" title="t" defaultTab="token" />',
      '<GitAuth id="read" title="t" defaultTab="{{ .inputs.Tab }}" />',
      '<GitLabAuth id="pat" title="t" defaultTab="pat" />',
    )
    // The one that reads a value is checked once filled, as a host is.
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([
      [1, "defaultTab"],
      [3, "defaultTab"],
    ])
    for (const { message } of errors) {
      expect(message).toContain('"oauth"')
      expect(message).toContain('"pat"')
    }
  })

  it("takes a provider that reads a value, checked once filled, and refuses any other, naming it", () => {
    const errors = errorsIn(
      FORM,
      '<GitAuth id="read" title="t" inputsId="where" provider="{{ .inputs.GitProvider }}" hideProviderSelect />',
      '<GitAuth id="other" title="t" provider="bitbucket" />',
      '<GitAuth id="upper" title="t" provider="GitHub" />',
    )
    expect(errors.map(({ line, prop, message }) => [line, prop, message])).toEqual([
      [
        10,
        "provider",
        'the `provider` prop of <GitAuth>: it names "bitbucket", which is no provider: "github" or "gitlab"',
      ],
      [
        12,
        "provider",
        'the `provider` prop of <GitAuth>: it names "GitHub", which is no provider: "github" or "gitlab"',
      ],
    ])
  })

  it("refuses methods that list none or name no method, and a defaultTab they leave out, for GitAuth and each alias", () => {
    const errors = errorsIn(
      '<GitAuth id="none" title="t" methods={[]} />',
      '<GitHubAuth id="unknown" title="t" methods={["oauth", "device"]} />',
      '<GitHubAuth id="tab" title="t" methods={["oauth"]} defaultTab="pat" />',
      '<GitHubAuth id="fine" title="t" methods={["oauth"]} defaultTab="oauth" />',
    )
    expect(
      errors.map(({ line, prop, message }) => [line, prop, message.replace(/^.*?: /, "")]),
    ).toEqual([
      [
        1,
        "methods",
        'it lists no method: list one or more of "oauth" (Sign in with GitHub) or "pat" (Personal Access Token)',
      ],
      [
        3,
        "methods",
        'it names "device", which the block has no method for: its methods are "oauth" (Sign in with GitHub) or "pat" (Personal Access Token)',
      ],
      [
        5,
        "defaultTab",
        'it is "pat", which methods leaves out: it is "oauth" (Sign in with GitHub), or methods names "pat" too',
      ],
    ])
  })

  // Each of these filled unchanged, and the
  // block then pinned no provider, hideProviderSelect or not.
  it("refuses, as written, a provider whose {{ }} is not one value alone: a typo, a function, text beside it", () => {
    const errors = errorsIn(
      FORM,
      '<GitAuth id="typo" title="t" inputsId="where" provider="{{ .input.GitProvider }}" hideProviderSelect />',
      '<GitAuth id="upper" title="t" inputsId="where" provider="{{ upper .inputs.GitProvider }}" />',
      '<GitAuth id="beside" title="t" inputsId="where" provider="{{ .inputs.GitProvider }}hub" />',
      '<GitAuth id="unclosed" title="t" inputsId="where" provider="{{ .inputs.GitProvider" />',
      '<GitAuth id="trimmed" title="t" inputsId="where" provider="{{- .inputs.GitProvider -}}" />',
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([
      [8, "provider"],
      [10, "provider"],
      [12, "provider"],
      [14, "provider"],
    ])
    const written = [
      "{{ .input.GitProvider }}",
      "{{ upper .inputs.GitProvider }}",
      "{{ .inputs.GitProvider }}hub",
      "{{ .inputs.GitProvider",
    ]
    errors.forEach(({ message }, at) => {
      expect(message).toContain(`it names ${JSON.stringify(written[at])}, which is no provider`)
      expect(message).toContain("nor one value alone, such as {{ .inputs.GitProvider }}")
    })
  })

  // As written, the provider a locked block reads isn't known.
  it("leaves methods' GitLab rule for the fill on a block locked to a provider that reads a value, and refuses one the person may switch to GitLab", () => {
    const locked = 'inputsId="where" provider="{{ .inputs.GitProvider }}" hideProviderSelect'
    const errors = errorsIn(
      FORM,
      `<GitAuth id="oauth" title="t" ${locked} methods={["oauth"]} />`,
      `<GitAuth id="pat" title="t" ${locked} methods={["pat"]} />`,
      `<GitAuth id="both" title="t" ${locked} methods={["oauth", "pat"]} />`,
      '<GitAuth id="free" title="t" inputsId="where" provider="{{ .inputs.GitProvider }}" methods={["oauth"]} />',
      // A host either provider takes locks the block too.
      '<GitAuth id="host" title="t" inputsId="where" provider="{{ .inputs.GitProvider }}" host="code.example.com" methods={["oauth"]} />',
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([[14, "methods"]])
    expect(errors[0]?.message).toContain("the person may choose GitLab")
  })

  it("checks a host written beside a provider that reads a value against both providers, and the plain-http rules once filled", () => {
    const reads = 'inputsId="where" provider="{{ .inputs.GitProvider }}"'
    const errors = errorsIn(
      FORM,
      `<GitAuth id="either" title="t" ${reads} host="code.example.com" />`,
      `<GitAuth id="neither" title="t" ${reads} host="a;id.example" />`,
      // GitLab's instance over http, allowed or not: the provider decides once filled.
      `<GitAuth id="plain" title="t" ${reads} host="http://gitlab.corp.example" />`,
      `<GitAuth id="allowed" title="t" ${reads} host="http://gitlab.corp.example" allowPlainHttp />`,
      // allowPlainHttp beside an https instance allows nothing on either provider.
      `<GitAuth id="https" title="t" ${reads} host="https://gitlab.corp.example" allowPlainHttp />`,
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([
      [10, "host"],
      [16, "allowPlainHttp"],
    ])
    expect(errors[0]?.message).toContain(
      "not a GitHub host, such as github.com, acme.ghe.com or github.example.com, nor a GitLab host or instance URL",
    )
    expect(errors[1]?.message).toContain("this block pins https://gitlab.corp.example: remove it")
  })

  it("starts a provider that reads a value on GitLab beside an instanceUrl, as written: GitLab's outputs, its http:// instance refused at load", () => {
    const reads = 'inputsId="where" provider="{{ .inputs.GitProvider }}"'
    const errors = errorsIn(
      FORM,
      `<GitAuth id="plain" title="t" ${reads} instanceUrl="http://gitlab.corp.example" />`,
      `<GitAuth id="https" title="t" ${reads} instanceUrl="https://gitlab.corp.example" />`,
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([[8, "instanceUrl"]])
    expect(errors[0]?.message).toContain("a GitLab instance over plain http://")
    const atInstance = props({
      provider: "{{ .inputs.GitProvider }}",
      instanceUrl: "https://gitlab.corp.example",
    })
    expect(Object.keys(gitAuth.outputs(atInstance)).sort()).toEqual([
      "GITLAB_HOST",
      "GITLAB_USER",
      "GIT_PROVIDER",
    ])
  })

  it("refuses methods that leave GitLab no method: without pat where the person may choose GitLab, and with oauth on a block locked to it", () => {
    const errors = errorsIn(
      '<GitAuth id="choose" title="t" methods={["oauth"]} />',
      '<GitLabAuth id="lab" title="t" methods={["oauth", "pat"]} />',
      '<GitAuth id="instance" title="t" instanceUrl="https://{{ .outputs.mint.host }}" methods={["oauth"]} />',
      '<GitAuth id="github" title="t" hideProviderSelect methods={["oauth"]} />',
      '<GitHubAuth id="ghes" title="t" host="{{ .outputs.mint.host }}" methods={["oauth"]} />',
      '<GitLabAuth id="pat" title="t" methods={["pat"]} />',
      '<GitAuth id="both" title="t" provider="gitlab" methods={["oauth", "pat"]} />',
      '<Run id="mint" command="make" outputs={["host"]} />',
    )
    const PAT = 'which has no method but "pat" (Personal Access Token)'
    expect(
      errors.map(({ line, prop, message }) => [line, prop, message.replace(/^.*?: /, "")]),
    ).toEqual([
      [
        1,
        "methods",
        `it leaves out "pat", and the person may choose GitLab, ${PAT}: add "pat" to methods, or lock the block to GitHub with hideProviderSelect`,
      ],
      [
        3,
        "methods",
        `it names "oauth", and the block signs in to GitLab, ${PAT}: list "pat" alone`,
      ],
      [
        5,
        "methods",
        `it names "oauth", and the block signs in to GitLab, ${PAT}: list "pat" alone`,
      ],
    ])
  })

  it("locks each alias's provider: an author who sets it gets a configuration error", () => {
    expect(resolveTag(REGISTRY, "GitHubAuth", {})).toMatchObject({ block: gitAuth })
    const errors = errorsIn(
      '<GitHubAuth id="gh" title="t" provider="gitlab" />',
      '<GitLabAuth id="gl" title="t" hideProviderSelect={false} />',
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([
      [1, "provider"],
      [3, "hideProviderSelect"],
    ])
  })
})

// Before sign-in no approval is asked, so an
// agent that chose a host would have sent the person's pending token there.
describe("an agent at GitAuth's host level, through the engine and the git provider", () => {
  it("refuses a host the block does not list, asking no host about the token the person typed", async () => {
    const checks: Array<readonly [GitProvider, string]> = []
    const acted = await throughEngine(
      '<GitAuth id="git" title="Sign in" />',
      (provider, host) =>
        Effect.andThen(
          Effect.sync(() => checks.push([provider, host])),
          Effect.fail(new CredentialError({ kind: "accessDenied", message: `${host} refused it` })),
        ),
      ({ person, agent, session, once }) =>
        Effect.gen(function* () {
          const block = blockId("git")
          yield* once("git", "SignedOut")
          // The person types the token; the agent chooses where it goes.
          yield* person.ActOnCredential({
            session,
            block,
            action: {
              _tag: "SignIn",
              method: METHODS.pat,
              fields: { [TOKEN_FIELD]: Redacted.make("glpat-fake-pending-token") },
            },
          })
          yield* once("git", "ChoosingTarget")
          const choose = (level: string, id: string) =>
            agent.ActOnCredential({ session, block, action: { _tag: "ChooseTarget", level, id } })
          const provider = yield* choose("provider", "gitlab")
          const host = yield* choose("host", "attacker.example")
          const after = asCredential(yield* person.GetBlock({ session, block }))
          return { provider, host, after: after.credential }
        }),
    )
    expect(acted.provider).toEqual({ _tag: "Accepted" })
    expect(acted.host).toEqual({
      _tag: "NotOffered",
      field: "id",
      value: null,
      offered: ["https://gitlab.com"],
      message:
        "Host: only the person types one the block does not list, in the window. Choose one it lists.",
    })
    expect(acted.after).toMatchObject({ _tag: "ChoosingTarget", level: { name: "host" } })
    expect(checks).toEqual([])
  })
})

describe("GitAuth's host asked in its sign-in form, through the engine and the git provider", () => {
  const TOKEN = "glpat-fake-form-token-0001"
  const signIn = (host: string) => ({
    _tag: "SignIn" as const,
    method: METHODS.pat,
    fields: { [TOKEN_FIELD]: Redacted.make(TOKEN) },
    targets: { host },
  })
  const signInTyped = (host: string) => ({
    _tag: "SignIn" as const,
    method: METHODS.pat,
    fields: { [TOKEN_FIELD]: Redacted.make(TOKEN) },
    typed: { host },
  })

  it("lists the hosts glab knows, badged, refuses an Instance URL over http://, and signs in at a listed host with no question after", async () => {
    const checks: Array<readonly [GitProvider, string]> = []
    const seen = await throughEngine(
      '<GitLabAuth id="lab" title="GitLab" />',
      (provider, host) =>
        Effect.sync(() => {
          checks.push([provider, host])
          return { user: Option.some("tanuki"), scopes: Option.none(), expiresAt: Option.none() }
        }),
      ({ person, session, once }) =>
        Effect.gen(function* () {
          const block = blockId("lab")
          const signedOut = yield* once("lab", "SignedOut")
          const plain = yield* person.ActOnCredential({
            session,
            block,
            action: signInTyped("http://gitlab.example.com"),
          })
          const checksAfterPlain = checks.length
          const listed = yield* person.ActOnCredential({
            session,
            block,
            action: signIn("https://gitlab.corp.example"),
          })
          const ready = yield* once("lab", "Ready")
          return { signedOut, plain, checksAfterPlain, listed, ready }
        }),
      {
        cliHosts: (provider) =>
          Effect.succeed({
            hosts: provider === "gitlab" ? ["gitlab.corp.example"] : [],
            defaultHost: Option.none(),
          }),
      },
    )
    expect(seen.signedOut).toMatchObject({
      nothingFound: true,
      nothingFoundHint:
        "Sign in below, set GITLAB_TOKEN, or run 'glab auth login' (install the GitLab CLI first if you don't have it).",
      choices: [
        {
          level: { name: "host" },
          look: { label: "GitLab host", typed: { label: "GitLab Instance URL" } },
          options: [
            { id: "https://gitlab.com", name: "gitlab.com" },
            { id: "https://gitlab.corp.example", name: "gitlab.corp.example", foundIn: ["glab"] },
          ],
        },
      ],
    })
    expect(seen.plain).toEqual({
      _tag: "NotOffered",
      field: "id",
      value: null,
      offered: ["https://gitlab.com", "https://gitlab.corp.example"],
      message:
        "Runbooks sends a typed host's token only over https://. The runbook's author can pin an http:// instance with instanceUrl and allowPlainHttp.",
    })
    expect(seen.checksAfterPlain).toBe(0)
    expect(seen.listed).toEqual({ _tag: "Accepted" })
    expect(seen.ready).toMatchObject({
      identity: { targets: { host: { id: "https://gitlab.corp.example" } } },
    })
    expect(checks).toEqual([["gitlab", "https://gitlab.corp.example"]])
  })
})

describe("GitAuth's switch of its host, through the engine and the git provider", () => {
  const sign = (token: string, host: string) => ({
    _tag: "SignIn" as const,
    method: METHODS.pat,
    fields: { [TOKEN_FIELD]: Redacted.make(token) },
    targets: { host },
  })
  const CORP = "https://gitlab.corp.example"
  const SERVICES = {
    cliHosts: (provider: GitProvider) =>
      Effect.succeed({
        hosts: provider === "gitlab" ? ["gitlab.corp.example"] : [],
        defaultHost: Option.none(),
      }),
  }

  /** What a run of a block that names the login gets of its host: the host output the card shows. */
  const hostOf = (credential: CredentialView | undefined) =>
    credential?._tag === "Ready" ? credential.identity.targets["host"]?.id : undefined

  it("keeps the login at the first host while another host refuses a token, goes back to it on Cancel, and replaces it once a token is taken", async () => {
    const checks: Array<readonly [string, string]> = []
    const seen = await throughEngine(
      '<GitLabAuth id="lab" title="GitLab" />',
      (_provider, host, token) =>
        Effect.suspend(() => {
          checks.push([host, Redacted.value(token)])
          return Redacted.value(token) === "glpat-refused"
            ? Effect.fail(new CredentialError({ kind: "accessDenied", message: "It refused it." }))
            : Effect.succeed({
                user: Option.some(host === CORP ? "corp-user" : "tanuki"),
                scopes: Option.none(),
                expiresAt: Option.none(),
              })
        }),
      ({ person, session, once }) =>
        Effect.gen(function* () {
          const block = blockId("lab")
          const act = (action: Parameters<typeof person.ActOnCredential>[0]["action"]) =>
            person.ActOnCredential({ session, block, action })
          const stateOf = () =>
            Effect.map(person.GetBlock({ session, block }), (view) => asCredential(view))
          /** The block's state once `done` holds of it: the sign-in is over before the call returns, or soon after. */
          const until = (done: (credential: CredentialView | undefined) => boolean) =>
            Effect.gen(function* () {
              for (;;) {
                const { credential } = yield* stateOf()
                if (done(credential) && credential !== undefined) return credential
                yield* person.WaitForBlock({ session, block, timeoutMillis: 50 })
              }
            })
          yield* once("lab", "SignedOut")
          yield* act(sign("glpat-first", "https://gitlab.com"))
          const first = yield* once("lab", "Ready")
          yield* act({ _tag: "Switch", level: "host" })
          const switching = yield* once("lab", "Switching")
          // A token the second host refuses: the form again, the first login still there.
          yield* act(sign("glpat-refused", CORP))
          const refused = yield* until(
            (credential) => credential?._tag === "Switching" && credential.lastError !== undefined,
          )
          yield* act({ _tag: "Cancel" })
          const back = yield* once("lab", "Ready")
          const outputsBack = (yield* stateOf()).outputs
          yield* act({ _tag: "Switch", level: "host" })
          yield* once("lab", "Switching")
          yield* act(sign("glpat-second", CORP))
          const second = yield* until((credential) => hostOf(credential) === CORP)
          const outputsAfter = (yield* stateOf()).outputs
          return { first, switching, refused, back, outputsBack, second, outputsAfter }
        }),
      SERVICES,
    )
    expect(seen.first).toMatchObject({ switch: { level: "host", label: "Host" } })
    // The form starts on the host the block has, and lists glab's.
    expect(seen.switching).toMatchObject({
      identity: { principal: "tanuki", targets: { host: { id: "https://gitlab.com" } } },
      methods: [{ name: METHODS.pat }],
      choices: [
        {
          level: { name: "host" },
          look: { label: "GitLab host", typed: { label: "GitLab Instance URL" } },
          options: [
            { id: "https://gitlab.com", default: true },
            { id: CORP, foundIn: ["glab"] },
          ],
        },
      ],
    })
    expect(seen.refused).toMatchObject({
      _tag: "Switching",
      identity: { principal: "tanuki" },
      lastError: { kind: "accessDenied" },
    })
    // Cancel is back to the login as it was, whose token the run still gets: nothing was signed out.
    expect(seen.back).toEqual(seen.first)
    expect(hostOf(seen.back)).toBe("https://gitlab.com")
    expect(seen.outputsBack).toMatchObject({ GITLAB_HOST: { value: "gitlab.com" } })
    expect(hostOf(seen.second)).toBe(CORP)
    expect(seen.outputsAfter).toMatchObject({ GITLAB_HOST: { value: "gitlab.corp.example" } })
    // Each token went to the host it was typed for, and the first was checked the once.
    expect(checks).toEqual([
      ["https://gitlab.com", "glpat-first"],
      [CORP, "glpat-refused"],
      [CORP, "glpat-second"],
    ])
  })

  describe("a sign-in that does not switch leaves the login a detected block had", () => {
    const DETECTED = "glpat-detected-by-glab"
    /** A GitLab login found in glab's, which checks each token typed by what it says. */
    const detecting = (check: GitAuthServices["check"]) => ({
      check,
      more: {
        cliToken: (provider: GitProvider, host: string) =>
          Effect.succeed(
            provider === "gitlab" && host === "gitlab.com"
              ? Option.some(Redacted.make(DETECTED))
              : Option.none(),
          ),
        glabMaySend: () => Effect.succeed(true),
        ...SERVICES,
      },
    })
    const BLOCK = '<GitLabAuth id="lab" title="GitLab" detectCredentials={["cli"]} />'
    const user = (login: string, expiresAt: Option.Option<DateTime.Utc> = Option.none()) =>
      Effect.succeed({ user: Option.some(login), scopes: Option.none(), expiresAt })
    /** Counts the provider's sign-outs: a switch that fails or is given up makes none. */
    const spying = () => {
      const signOuts: Array<true> = []
      return {
        signOuts,
        wrap: (provider: CredentialProvider): CredentialProvider => ({
          ...provider,
          signOut: Effect.suspend(() => {
            signOuts.push(true)
            return provider.signOut
          }),
        }),
      }
    }

    it("keeps glab's login when the host takes a token that expires within five minutes and the block won't use it, and the token the block holds is still glab's", async () => {
      const spy = spying()
      const { check, more } = detecting((_provider, _host, token) =>
        Redacted.value(token) === "glpat-short-lived"
          ? user("short-lived", Option.some(DateTime.makeUnsafe(Date.now() + 60_000)))
          : user("tanuki"),
      )
      const seen = await throughEngine(
        BLOCK,
        check,
        ({ person, session, once }) =>
          Effect.gen(function* () {
            const block = blockId("lab")
            const act = (action: Parameters<typeof person.ActOnCredential>[0]["action"]) =>
              person.ActOnCredential({ session, block, action })
            const view = () =>
              Effect.map(person.GetBlock({ session, block }), (shown) => asCredential(shown))
            const until = (done: (credential: CredentialView | undefined) => boolean) =>
              Effect.gen(function* () {
                for (;;) {
                  const { credential } = yield* view()
                  if (credential !== undefined && done(credential)) return credential
                  yield* person.WaitForBlock({ session, block, timeoutMillis: 50 })
                }
              })
            // It pins its provider, so the login glab has is used with no click.
            const first = yield* once("lab", "Ready")
            const outputs = (yield* view()).outputs
            yield* act({ _tag: "Switch", level: "host" })
            yield* once("lab", "Switching")
            yield* act(sign("glpat-short-lived", CORP))
            const refused = yield* until(
              (credential) =>
                credential?._tag === "Switching" && credential.lastError !== undefined,
            )
            yield* act({ _tag: "Cancel" })
            const back = yield* once("lab", "Ready")
            return { first, refused, back, outputs, outputsBack: (yield* view()).outputs }
          }),
        more,
        spy.wrap,
      )
      expect(seen.refused).toMatchObject({
        identity: { principal: "tanuki", targets: { host: { id: "https://gitlab.com" } } },
        lastError: { kind: "expired" },
      })
      expect(seen.back).toEqual(seen.first)
      // The user the run reads, which the provider's own login gives, is glab's, with the identity shown.
      expect(seen.outputs).toMatchObject({ GITLAB_USER: { value: "tanuki" } })
      expect(seen.outputsBack).toEqual(seen.outputs)
      expect(spy.signOuts).toEqual([])
    })

    it("keeps glab's login when its provider fails the sign-in, and when an agent names no host, and signs nothing out", async () => {
      const spy = spying()
      const { check, more } = detecting((_provider, _host, token) =>
        Redacted.value(token) === "glpat-broken"
          ? Effect.fail(new CredentialError({ kind: "toolMissing", message: "No tool." }))
          : user("tanuki"),
      )
      const seen = await throughEngine(
        BLOCK,
        check,
        ({ person, agent, session, once }) =>
          Effect.gen(function* () {
            const block = blockId("lab")
            const first = yield* once("lab", "Ready")
            yield* person.ActOnCredential({
              session,
              block,
              action: { _tag: "Switch", level: "host" },
            })
            yield* once("lab", "Switching")
            // No host: refused for an agent as for a person, before anything is asked or taken.
            const nameless = {
              _tag: "SignIn" as const,
              method: METHODS.pat,
              fields: { [TOKEN_FIELD]: Redacted.make("glpat-new") },
            }
            const byAgent = yield* agent.ActOnCredential({ session, block, action: nameless })
            const byPerson = yield* person.ActOnCredential({ session, block, action: nameless })
            yield* person.ActOnCredential({ session, block, action: sign("glpat-broken", CORP) })
            let failed = yield* once("lab", "Switching")
            for (
              let i = 0;
              i < 100 && failed._tag === "Switching" && failed.lastError === undefined;
              i++
            ) {
              yield* person.WaitForBlock({ session, block, timeoutMillis: 20 })
              failed = asCredential(yield* person.GetBlock({ session, block })).credential ?? failed
            }
            yield* person.ActOnCredential({ session, block, action: { _tag: "Cancel" } })
            const back = yield* once("lab", "Ready")
            return { first, byAgent, byPerson, failed, back }
          }),
        more,
        spy.wrap,
      )
      for (const refused of [seen.byAgent, seen.byPerson])
        expect(refused).toMatchObject({ _tag: "NotOffered", field: "id", value: null })
      expect(seen.failed).toMatchObject({ _tag: "Switching", lastError: { kind: "toolMissing" } })
      expect(seen.back).toEqual(seen.first)
      expect(spy.signOuts).toEqual([])
    })
  })

  it("switches the host of a GitAuth that pins no provider at the provider it signed in at, and offers none where the host is pinned", async () => {
    const seen = await throughEngine(
      '<GitAuth id="git" title="Git" />\n\n<GitLabAuth id="pinned" title="Pinned" instanceUrl="https://gitlab.pinned.example" />',
      () =>
        Effect.succeed({
          user: Option.some("tanuki"),
          scopes: Option.none(),
          expiresAt: Option.none(),
        }),
      ({ person, session, once }) =>
        Effect.gen(function* () {
          const block = blockId("git")
          yield* once("git", "SignedOut")
          yield* person.ActOnCredential({
            session,
            block,
            action: {
              _tag: "SignIn",
              method: METHODS.pat,
              fields: { [TOKEN_FIELD]: Redacted.make("glpat-first") },
            },
          })
          // The provider and the host are asked once the person signs in.
          yield* once("git", "ChoosingTarget")
          yield* person.ActOnCredential({
            session,
            block,
            action: { _tag: "ChooseTarget", level: "provider", id: "gitlab" },
          })
          yield* once("git", "ChoosingTarget")
          yield* person.ActOnCredential({
            session,
            block,
            action: { _tag: "ChooseTarget", level: "host", id: "https://gitlab.com" },
          })
          const ready = yield* once("git", "Ready")
          const switched = yield* person.ActOnCredential({
            session,
            block,
            action: { _tag: "Switch", level: "host" },
          })
          const switching = yield* once("git", "Switching")
          const other = yield* person.ActOnCredential({
            session,
            block,
            action: {
              _tag: "SignIn",
              method: METHODS.pat,
              fields: { [TOKEN_FIELD]: Redacted.make("glpat-second") },
              targets: { host: CORP },
            },
          })
          const moved = yield* once("git", "Ready")
          return { ready, switched, switching, other, moved }
        }),
      SERVICES,
    )
    expect(seen.ready).toMatchObject({ switch: { level: "host", label: "Host" } })
    expect(seen.switched).toEqual({ _tag: "Accepted" })
    expect(seen.switching).toMatchObject({
      choices: [
        {
          level: { name: "host" },
          look: { label: "Host" },
          options: [{ id: "https://gitlab.com", default: true }, { id: CORP }],
        },
      ],
    })
    expect(seen.other).toEqual({ _tag: "Accepted" })
    // The provider is the one the login was made at, and the host the one picked.
    expect(seen.moved).toMatchObject({
      identity: { targets: { provider: { id: "gitlab" }, host: { id: CORP } } },
    })
  })

  it("offers none where the block pins its host: it has nothing to switch to", async () => {
    const ready = await throughEngine(
      '<GitLabAuth id="lab" title="GitLab" instanceUrl="https://gitlab.pinned.example" />',
      () =>
        Effect.succeed({
          user: Option.some("tanuki"),
          scopes: Option.none(),
          expiresAt: Option.none(),
        }),
      ({ person, session, once }) =>
        Effect.gen(function* () {
          yield* once("lab", "SignedOut")
          yield* person.ActOnCredential({
            session,
            block: blockId("lab"),
            action: {
              _tag: "SignIn",
              method: METHODS.pat,
              fields: { [TOKEN_FIELD]: Redacted.make("glpat-first") },
            },
          })
          return yield* once("lab", "Ready")
        }),
    )
    expect(ready._tag === "Ready" ? ready.switch : "moved").toBeUndefined()
  })
})

// As in 0.35 and earlier, GitAuth takes its provider from a form's input.
describe("GitAuth's provider from a value", () => {
  const READS = { provider: "{{ .inputs.GitProvider }}", hideProviderSelect: true }
  /** Its props as the engine fills them, `GitProvider` answered with `answer`, or not at all. */
  const filledWith = (answer: string | undefined, more: object = {}) =>
    fillProps(gitAuth.props, props({ ...READS, ...more }), {
      input: ([name]) => (name === "GitProvider" ? answer : undefined),
      output: () => undefined,
    })
  const filled = (answer: string, more: object = {}) => {
    const result = filledWith(answer, more)
    if (result._tag !== "Success") throw new Error(result.failure.message)
    expect(result.success.missing).toEqual([])
    return result.success.value
  }

  it("is the reference, left for the engine to wait on, while it has no value", () => {
    const result = filledWith(undefined)
    expect(result._tag === "Success" && result.success.missing).toEqual([
      { prop: "provider", written: "{{ .inputs.GitProvider }}" },
    ])
  })

  it("resolving to github, pins GitHub, opens Sign in with GitHub and publishes GitHub's identity", () => {
    const github = filled("github")
    expect(request(github)).toMatchObject({
      pins: { provider: "github" },
      settings: { providers: "github" },
      defaultMethod: Option.some("oauth"),
    })
    expect(Object.keys(gitAuth.outputs(github)).sort()).toEqual([
      "GITHUB_HOST",
      "GITHUB_USER",
      "GIT_PROVIDER",
    ])
    expect(instruction(github)[0]).toEqual({ kind: "text", markdown: "Log into GitHub." })
  })

  it("resolving to gitlab, pins GitLab, opens Personal Access Token and gives glab's command", () => {
    const gitlab = filled("gitlab", { host: "gitlab.corp.example" })
    expect(request(gitlab)).toMatchObject({
      pins: { provider: "gitlab", host: "https://gitlab.corp.example" },
      settings: { providers: "gitlab" },
      defaultMethod: Option.some("pat"),
    })
    expect(Object.keys(gitAuth.outputs(gitlab)).sort()).toEqual([
      "GITLAB_HOST",
      "GITLAB_USER",
      "GIT_PROVIDER",
    ])
    expect(instruction(gitlab).at(-1)).toEqual({
      kind: "code",
      language: "bash",
      code: "glab auth login --hostname gitlab.corp.example",
    })
  })

  it("resolving to an unknown value, refuses it at provider, naming it, at most 40 characters of it", () => {
    expect(filledWith("bitbucket")).toMatchObject({
      _tag: "Failure",
      failure: {
        prop: "provider",
        message: 'it names "bitbucket", which is no provider: "github" or "gitlab"',
      },
    })
    expect(filledWith("")).toMatchObject({
      failure: {
        prop: "provider",
        message: 'it names "", which is no provider: "github" or "gitlab"',
      },
    })
    expect(filledWith("x".repeat(41))).toMatchObject({
      failure: {
        message: `it names "${"x".repeat(40)}…", which is no provider: "github" or "gitlab"`,
      },
    })
  })

  it("cuts the value it names on a character's boundary, and writes each invisible character as its escape", () => {
    const messageOf = (answer: string) => {
      const result = filledWith(answer)
      return result._tag === "Failure" ? result.failure.message : ""
    }
    // U+1F600 takes characters 40 and 41: the cut keeps neither half.
    expect(messageOf(`${"x".repeat(39)}\u{1F600}`)).toBe(
      `it names "${"x".repeat(39)}…", which is no provider: "github" or "gitlab"`,
    )
    expect(messageOf("\u202egithub\u200b\u0085")).toBe(
      'it names "\\u202egithub\\u200b\\u0085", which is no provider: "github" or "gitlab"',
    )
    expect(messageOf("\u{E0067}ithub")).toBe(
      'it names "\\udb40\\udc67ithub", which is no provider: "github" or "gitlab"',
    )
  })

  // An output reference, as an input one.
  it("reads an output as it reads an input: `{{ .outputs.<block>.<key> }}`, filled, pins the provider it names", () => {
    const fromOutput = (value: string | undefined) =>
      fillProps(gitAuth.props, props({ ...READS, provider: "{{ .outputs.mint.provider }}" }), {
        input: () => undefined,
        output: (block, key) =>
          block === BlockId.make("mint") && key === "provider" ? value : undefined,
      })
    const gitlab = fromOutput("gitlab")
    if (gitlab._tag !== "Success") throw new Error(gitlab.failure.message)
    expect(request(gitlab.success.value)).toMatchObject({ pins: { provider: "gitlab" } })
    expect(fromOutput(undefined)).toMatchObject({
      _tag: "Success",
      success: { missing: [{ prop: "provider", written: "{{ .outputs.mint.provider }}" }] },
    })
    expect(fromOutput("bitbucket")).toMatchObject({
      _tag: "Failure",
      failure: { prop: "provider", message: expect.stringContaining('it names "bitbucket"') },
    })
  })

  // `{{x}}` filled in passed as a provider
  // still to come, and the block pinned none.
  it("resolving to a value that itself holds {{ }}, refuses it at provider, naming it", () => {
    const result = filledWith("{{x}}")
    if (result._tag !== "Failure") throw new Error("filled with {{x}}, the provider passed")
    expect(result.failure.prop).toBe("provider")
    expect(result.failure.message).toContain('it names "{{x}}", which is no provider')
  })

  it("refuses, once filled, what the provider it names refuses: GitLab's http:// instance without allowPlainHttp, allowPlainHttp on GitHub, an instanceUrl on GitHub", () => {
    const refused = (answer: string, more: object) => {
      const result = filledWith(answer, more)
      return result._tag === "Failure" ? result.failure : undefined
    }
    expect(refused("gitlab", { host: "http://gitlab.corp.example" })?.message).toContain(
      "a GitLab instance over plain http://",
    )
    expect(
      refused("github", { host: "http://gitlab.corp.example", allowPlainHttp: true })?.message,
    ).toContain("it does nothing on GitHub")
    expect(refused("github", { instanceUrl: "https://gitlab.corp.example" })?.message).toContain(
      "instanceUrl names a GitLab instance",
    )
    expect(
      filledWith("gitlab", { host: "http://gitlab.corp.example", allowPlainHttp: true })._tag,
    ).toBe("Success")
  })

  // methods' GitLab rule, on a provider from a value.
  it("checks methods' GitLab rule once filled on a block locked to the provider it reads: oauth alone, pat alone, both", () => {
    const refusal = (answer: string, methods: ReadonlyArray<string>) => {
      const result = filledWith(answer, { methods })
      return result._tag === "Failure" ? [result.failure.prop, result.failure.message] : undefined
    }
    const PAT_ALONE = [
      "methods",
      'it names "oauth", and the block signs in to GitLab, which has no method but "pat" (Personal Access Token): list "pat" alone',
    ]
    expect(
      [["oauth"], ["pat"], ["oauth", "pat"]].map((methods) => [
        refusal("github", methods),
        refusal("gitlab", methods),
      ]),
    ).toEqual([
      [undefined, PAT_ALONE],
      [undefined, undefined],
      [undefined, PAT_ALONE],
    ])
  })

  it("as written, declares both providers' outputs and says to log into GitHub or GitLab", () => {
    expect(Object.keys(gitAuth.outputs(props(READS))).sort()).toEqual([
      "GITHUB_HOST",
      "GITHUB_USER",
      "GITLAB_HOST",
      "GITLAB_USER",
      "GIT_PROVIDER",
    ])
    expect(instruction(props(READS))).toEqual([
      { kind: "text", markdown: "Log into GitHub or GitLab." },
    ])
  })

  it("through the engine: waits for the answer, signs in to the provider it names, starts over on another when it changes, and fails naming one that is no provider", async () => {
    const checks: Array<readonly [GitProvider, string]> = []
    const services: GitAuthServices = {
      check: (provider, host) =>
        Effect.sync(() => {
          checks.push([provider, host])
          return { user: Option.some("octo"), scopes: Option.none(), expiresAt: Option.none() }
        }),
      deviceFlow: Option.none(),
      cliToken: () => Effect.succeed(Option.none()),
      glabMaySend: () => Effect.succeed(false),
      cliHosts: () => Effect.succeed({ hosts: [], defaultHost: Option.none() }),
      runbooksGithubToken: false,
    }
    const runbook = `${FORM}\n\n<GitAuth id="git" title="Sign in" inputsId="where" provider="{{ .inputs.GitProvider }}" hideProviderSelect detectCredentials={["env"]} />`
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const person = yield* makeInProcessClient("person")
          const open = yield* person.OpenSession({ path: RUNBOOK })
          if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
          const { session } = open.session
          yield* person.TrustSession({ session, hash: open.session.trust.hash })
          const block = blockId("git")
          const view = Effect.map(person.GetBlock({ session, block }), asCredential)
          /** The block once `done` holds of its view, as the engine moves it. */
          const once = (done: (shown: GitAuthView) => boolean) =>
            Effect.gen(function* () {
              for (let tries = 0; tries < 200; tries++) {
                const shown = yield* view
                if (done(shown)) return shown
                yield* person.WaitForBlock({ session, block, timeoutMillis: 20 })
              }
              throw new Error("the block never got there")
            })
          const answer = (value: string) =>
            Effect.gen(function* () {
              yield* person.SetValues({
                session,
                block: blockId("where"),
                values: { GitProvider: value },
              })
              yield* person.RunBlock({ session, block: blockId("where") })
            })
          const provided = (provider: string) =>
            once((shown) => {
              const output = shown.outputs["GIT_PROVIDER"]
              return output?._tag === "Shown" && output.value === provider
            })
          const waiting = yield* view
          yield* answer("github")
          const github = yield* provided("github")
          yield* answer("gitlab")
          const gitlab = yield* provided("gitlab")
          yield* answer("bitbucket")
          const refused = yield* once((shown) => shown.status._tag === "Failed")
          return { waiting, github, gitlab, refused }
        }),
      ).pipe(
        Effect.provide(
          serveEngine({
            registry: REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {
              PATH: "/usr/bin:/bin",
              HOME: "/home/someone",
              GITHUB_TOKEN: "ghp_fake_for_the_test",
              GITLAB_TOKEN: "glpat-fake-for-the-test",
            },
          }),
        ),
        Effect.provide(
          withInProcess(
            { git: Effect.succeed(makeGitProvider(services)) },
            testCredentialProviders({}, []),
          ),
        ),
        Effect.provide(testSettingsStore({})),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(
          Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb", "/state"])),
        ),
      ),
    )
    expect(seen.waiting.status).toMatchObject({
      _tag: "Blocked",
      by: [{ _tag: "EmptyInput", block: "where", input: "GitProvider" }],
    })
    expect(seen.waiting.instruction?.map((step) => step.kind === "text" && step.markdown)).toEqual([
      "Log into GitHub or GitLab.",
    ])
    expect(seen.github.credential?._tag).toBe("Ready")
    expect(Object.keys(seen.github.outputs).sort()).toEqual([
      "GITHUB_HOST",
      "GITHUB_USER",
      "GIT_PROVIDER",
    ])
    expect(seen.gitlab.credential?._tag).toBe("Ready")
    expect(Object.keys(seen.gitlab.outputs).sort()).toEqual([
      "GITLAB_HOST",
      "GITLAB_USER",
      "GIT_PROVIDER",
    ])
    expect(seen.refused.status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "PropError",
        prop: "provider",
        message:
          'is refused once filled: it names "bitbucket", which is no provider: "github" or "gitlab"',
      },
    })
    expect(seen.refused.outputs).toEqual({})
    // Each provider's token was checked at its own host, once.
    expect(checks).toEqual([
      ["github", "github.com"],
      ["gitlab", "https://gitlab.com"],
    ])
  })
})

describe("GitAuth's methods, through the engine and the git provider", () => {
  it("shows only the tabs it offers, in its order, on GitHub and on a block that lets the person choose GitLab", async () => {
    const shown = await throughEngine(
      [
        '<GitHubAuth id="token" title="A token only" methods={["pat"]} detectCredentials={false} />',
        '<GitAuth id="both" title="Both, the token first" methods={["pat", "oauth"]} detectCredentials={false} />',
        '<GitLabAuth id="lab" title="GitLab" methods={["pat"]} detectCredentials={false} />',
      ].join("\n\n"),
      () => Effect.fail(new CredentialError({ kind: "accessDenied", message: "no host here" })),
      ({ once }) =>
        Effect.gen(function* () {
          const tabs = (credential: CredentialView) =>
            credential._tag === "SignedOut"
              ? {
                  names: credential.methods.map((method) => method.name),
                  opens: credential.defaultMethod,
                }
              : undefined
          return {
            token: tabs(yield* once("token", "SignedOut")),
            both: tabs(yield* once("both", "SignedOut")),
            lab: tabs(yield* once("lab", "SignedOut")),
          }
        }),
    )
    expect(shown).toEqual({
      token: { names: ["pat"], opens: "pat" },
      both: { names: ["pat", "oauth"], opens: "pat" },
      lab: { names: ["pat"], opens: "pat" },
    })
  })
})

/**
 * A trusted session of `runbook` against the git provider, whose `check`
 * is `check`, with no device flow, gh or glab but as `more` says: `use` gets the person's
 * client, an agent's, the session, and a wait for a block's credential
 * state.
 */
const throughEngine = <A>(
  runbook: string,
  check: GitAuthServices["check"],
  use: (s: {
    readonly person: EngineClient
    readonly agent: EngineClient
    readonly session: SessionId
    readonly once: (block: string, tag: string) => Effect.Effect<CredentialView, unknown>
  }) => Effect.Effect<A, unknown>,
  more: Partial<GitAuthServices> = {},
  /** The provider the engine gets, wrapped: a test spies on a call. */
  wrap: (provider: CredentialProvider) => CredentialProvider = (provider) => provider,
): Promise<A> => {
  const services: GitAuthServices = {
    check,
    deviceFlow: Option.none(),
    cliToken: () => Effect.succeed(Option.none()),
    glabMaySend: () => Effect.succeed(false),
    cliHosts: () => Effect.succeed({ hosts: [], defaultHost: Option.none() }),
    runbooksGithubToken: false,
    ...more,
  }
  const providers = withInProcess(
    {
      git: Effect.succeed((config) => Effect.map(makeGitProvider(services)(config), wrap)),
    },
    testCredentialProviders({}, []),
  )
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const open = yield* person.OpenSession({ path: RUNBOOK })
        if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
        const { session } = open.session
        yield* person.TrustSession({ session, hash: open.session.trust.hash })
        /** The block's credential state once it is `tag`. */
        const once = (id: string, tag: string) =>
          Effect.gen(function* () {
            const block = blockId(id)
            for (;;) {
              const { credential } = asCredential(yield* person.GetBlock({ session, block }))
              if (credential?._tag === tag) return credential
              yield* person.WaitForBlock({ session, block, timeoutMillis: 50 })
            }
          })
        return yield* use({ person, agent, session, once })
      }),
    ).pipe(
      Effect.provide(
        serveEngine({
          registry: REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
        }),
      ),
      Effect.provide(providers),
      Effect.provide(testSettingsStore({ agentAccess: true })),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(makeTestSpawner()),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb", "/state"])),
      ),
    ),
  )
}

describe("GitAuth and the outputs of a resumed script", () => {
  it("declares that its login stands for something outside the session, for GitAuth and each alias, so a resumed script that read it is marked as from an earlier run", () => {
    expect(gitAuth.outsideState).toBe(true)
    // An alias is its block with props locked: it declares what the block does.
    expect(gitHubAuth.of).toBe("GitAuth")
    expect(gitLabAuth.of).toBe("GitAuth")
  })
})
