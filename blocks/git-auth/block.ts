import { Option, Redacted, Result, Schema } from "effect"
import {
  type Alias,
  BlockId,
  type CredentialRequest,
  defineCredential,
  type DetectSource,
  type GitCredentialRef,
  inlineCode,
  type InstructionStep,
  type LevelLook,
  MAX_TARGET_CHARS,
  type MethodLook,
  type OutputDecls,
  requiredTitle,
} from "@runbooks/blocks-core/contract"
import { cutText } from "@runbooks/core/cut-text"
import { pastedCode } from "@runbooks/core/credential/hints"
import {
  methodList,
  methodsIssues,
  methodTab,
  requestMethods,
} from "@runbooks/core/credential/methodTab"
import { INVISIBLE_CHARACTER } from "@runbooks/core/document/invisible"
import {
  evaluate,
  maskActions,
  ONE_VALUE_POLICY,
  parseTemplate,
} from "@runbooks/core/document/valueTemplate"
import { holdsBraces, isTemplateString } from "@runbooks/core/domain/boilerplate/templateString"
import {
  isSafeShellWord,
  namedWord,
  shellWord,
  unsafeShellWord,
} from "@runbooks/core/domain/exec/blockEnv"
import { ENV_PREFIX_PATTERN } from "@runbooks/core/domain/env-prefix"
import {
  DEFAULT_GITHUB_HOST,
  githubHostKind,
  githubWebBase,
  isGitHubDotCom,
  tryNormalizeGitHubHost,
} from "@runbooks/core/domain/git/github-host"
import {
  DEFAULT_GITLAB_BASE_URL,
  tryNormalizeGitLabHost,
} from "@runbooks/core/domain/git/gitlab-host"
import {
  CLI_SOURCE,
  DEFAULT_HOSTS,
  DEFAULT_OAUTH_SCOPES,
  GIT_PROVIDER_OUTPUT,
  GIT_PROVIDERS,
  GITHUB_NAMES,
  GITLAB_NAMES,
  type GitProvider,
  IDENTITY_OUTPUTS,
  isGitProvider,
  LEVELS,
  METHODS,
  normalizeHost,
  NOT_A_HOST,
  oauthClientIdFor,
  oauthClientIdSetting,
  PROVIDER_LABELS,
  SETTINGS,
  TOKEN_FIELD,
} from "@runbooks/core/domain/gitAuth/request"

const DEFAULT_SOURCES = ["env", CLI_SOURCE] as const

const DEFAULT_PROVIDER: GitProvider = "github"

const GITLAB_INSTRUCTION_SCOPES = ["read_repository", "write_repository"]

const Prefix = Schema.String.check(
  Schema.isPattern(ENV_PREFIX_PATTERN, {
    message:
      "a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as PROD_",
  }),
)

const LABELS = {
  [METHODS.oauth]: "Sign in with GitHub",
  [METHODS.pat]: "Personal Access Token",
}

const TOKEN_PREFIXES = { github: ["github_pat_...", "ghp_..."], gitlab: ["glpat-..."] } as const

const eitherOf = (items: ReadonlyArray<string>): string =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`

const originOf = (provider: GitProvider, host: string | undefined): string =>
  provider === "github"
    ? githubWebBase(host ?? DEFAULT_GITHUB_HOST)
    : (host ?? DEFAULT_GITLAB_BASE_URL)

const ownHost = (provider: GitProvider, host: string | undefined): string | undefined =>
  host === undefined || host === DEFAULT_HOSTS[provider]
    ? undefined
    : host.replace(/^https?:\/\//i, "")

/** GitHub Enterprise Server may lack fine-grained tokens, so its steps make a classic one. */
const createSteps = (provider: GitProvider, host: string | undefined): string => {
  const origin = originOf(provider, host)
  const link = (url: string) => `[${url.replace(/^https?:\/\//, "")}](${url})`
  if (provider === "gitlab")
    return `1. Create a personal access token: ${link(`${origin}/-/user_settings/personal_access_tokens`)}
2. Select scopes: choose \`api\` for full access, or \`read_repository\` and \`write_repository\` for clone and push only.
3. Create and copy the token, and paste it above. GitLab personal access tokens start with \`glpat-\`.`
  if (host !== undefined && githubHostKind(host) === "ghes")
    return `1. Create a personal access token: ${link(`${origin}/settings/tokens/new`)}
2. Select scopes: choose \`repo\` (clone, push, and pull requests).
3. Generate and copy the token, and paste it above. Classic tokens start with \`ghp_\`.`
  return `1. Create a fine-grained token: ${link(`${origin}/settings/personal-access-tokens/new`)}
2. Set repository access: select "Only select repositories" and choose the repos you need, or "All repositories" for broader access.
3. Grant these permissions:
   - **Contents**: Read and write (for clone/push)
   - **Pull requests**: Read and write (for creating PRs)
   - **Metadata**: Read-only (required, usually auto-selected)
4. Generate and copy the token, and paste it above. Fine-grained tokens start with \`github_pat_\`.`
}

const tokenVariables = (provider: GitProvider, host: string | undefined): string => {
  const own = ownHost(provider, host)
  if (provider === "gitlab")
    return own === undefined
      ? "Set `GITLAB_TOKEN` to your GitLab access token."
      : `Set \`GITLAB_TOKEN\` to your access token there, and \`GITLAB_HOST\` to \`${own}\`.`
  if (own === undefined) return "Set `GITHUB_TOKEN` to your GitHub access token."
  const variable = githubHostKind(own) === "ghes" ? "GH_ENTERPRISE_TOKEN" : "GITHUB_TOKEN"
  return `Set \`${variable}\` to your access token there, and \`GH_HOST\` to \`${own}\`.`
}

const loginCommand = (provider: GitProvider, host: string | undefined): string => {
  const own = ownHost(provider, host)
  const at = own !== undefined && isSafeShellWord(own) ? ` --hostname ${shellWord(own)}` : ""
  return `${provider === "github" ? "gh" : "glab"} auth login${at}`
}

const autoQuestion = (provider: GitProvider, host: string | undefined, reload = false) => {
  const label = PROVIDER_LABELS[provider]
  return {
    question: `How can I authenticate to ${label} automatically?`,
    answer: `Runbooks can detect your ${label} credentials so you don't have to sign in each time.

**Option 1: ${provider === "github" ? "GitHub CLI" : "glab CLI"}.** Run \`${loginCommand(provider, host)}\` in your terminal.

**Option 2: Environment variable.** ${tokenVariables(provider, host)}

Then click **${reload ? "Reload" : "Check again"}**, and Runbooks finds them: no need to reload the runbook.`,
  }
}

const TOKEN_VARIABLES: Record<GitProvider, string> = {
  github: "GITHUB_TOKEN",
  gitlab: "GITLAB_TOKEN",
}

const nothingFoundHintOf = (p: GitAuthProps): string => {
  const offered = providersOf(p)
  const host = offered.length === 1 ? pinnedHost(p) : undefined
  const logins = offered.map((provider) => `'${loginCommand(provider, host)}'`)
  const clis = offered.map((provider) => `the ${PROVIDER_LABELS[provider]} CLI`)
  return `Sign in below, set ${eitherOf(offered.map((provider) => TOKEN_VARIABLES[provider]))}, or run ${eitherOf(logins)} (install ${eitherOf(clis)} first if you don't have it).`
}

const INSTANCE_URL_FIELD: NonNullable<LevelLook["typed"]> = {
  label: "GitLab Instance URL",
  placeholder: "https://gitlab.com",
  help: "Leave blank for the GitLab host above. Set this to validate a token for a self-hosted instance (e.g. `https://gitlab.example.com`).",
}

const asksHost = (p: Written): boolean =>
  pinnedProvider(p) !== undefined && writtenHost(p) === undefined

const levelLooksOf = (p: GitAuthProps): { readonly [level: string]: LevelLook } | undefined => {
  const provider = pinnedProvider(p)
  if (writtenHost(p) !== undefined) return undefined
  if (provider === undefined) return { [LEVELS.host]: { label: "Host" } }
  return {
    [LEVELS.host]: {
      label: `${PROVIDER_LABELS[provider]} host`,
      ...(provider === "gitlab" ? { typed: INSTANCE_URL_FIELD } : {}),
    },
  }
}

const looksOf = (p: GitAuthProps): { readonly [method: string]: MethodLook } => {
  const offered = providersOf(p)
  const host = pinnedHost(p)
  const pinned = offered.length === 1 ? offered[0] : undefined
  const detects = p.detectCredentials !== false
  return {
    [METHODS.oauth]: {
      icon: "external-link",
      description:
        "Click the button below to sign in with GitHub. You'll be redirected to authorize this app.",
      submit: "Sign in with GitHub",
      help: detects
        ? [
            autoQuestion(
              "github",
              pinned === "github" ? host : undefined,
              pinned === "github" && asksHost(p),
            ),
          ]
        : [],
    },
    [METHODS.pat]: {
      icon: "key-round",
      description: `Enter a ${eitherOf(offered.map((provider) => PROVIDER_LABELS[provider]))} Personal Access Token.`,
      help: [
        ...offered.map((provider) => ({
          question:
            pinned === undefined
              ? `How do I create a ${PROVIDER_LABELS[provider]} token?`
              : "How do I create a token?",
          answer: createSteps(provider, pinned === undefined ? undefined : host),
        })),
        ...(detects && offered.includes("gitlab")
          ? [
              autoQuestion(
                "gitlab",
                pinned === "gitlab" ? host : undefined,
                pinned === "gitlab" && asksHost(p),
              ),
            ]
          : []),
      ],
      fields: {
        [TOKEN_FIELD]:
          pinned === "gitlab"
            ? { placeholder: "Your GitLab access token (glpat-...)" }
            : pinned === "github"
              ? {
                  placeholder: eitherOf(TOKEN_PREFIXES.github),
                  help: "Fine-grained tokens start with `github_pat_`, classic tokens with `ghp_`",
                }
              : {
                  placeholder: `Your ${eitherOf(offered.map((provider) => PROVIDER_LABELS[provider]))} access token (${eitherOf(offered.flatMap((provider) => TOKEN_PREFIXES[provider]))})`,
                },
      },
    },
  }
}

const Source = Schema.Union([
  Schema.Literals(["env", CLI_SOURCE]),
  Schema.Struct({ env: Schema.Struct({ prefix: Schema.optionalKey(Prefix) }) }),
  Schema.Struct({ block: BlockId }),
])

/** A copy of azure-auth's and google-auth's given(), which trim as Rust does; this one trims as JavaScript does. */
const given = (text: string | undefined): string | undefined => {
  const trimmed = text?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

interface Written {
  readonly provider?: string
  readonly hideProviderSelect?: boolean
  readonly host?: string
  readonly instanceUrl?: string
}

const startOf = (p: Written): GitProvider | undefined => {
  if (given(p.instanceUrl) !== undefined) return "gitlab"
  if (p.provider === undefined) return DEFAULT_PROVIDER
  return isGitProvider(p.provider) ? p.provider : undefined
}

const writtenHost = (p: Written): string | undefined => given(p.instanceUrl) ?? given(p.host)

const pinnedProvider = (p: Written): GitProvider | undefined =>
  p.hideProviderSelect === true || writtenHost(p) !== undefined ? startOf(p) : undefined

const pinnedHost = (p: Written): string | undefined => {
  const host = writtenHost(p)
  const start = startOf(p)
  return host === undefined || start === undefined ? undefined : normalizeHost(start, host)
}

const PLAIN_HTTP = /^http:\/\//i

const schemeAndHost = (written: string): string | undefined => {
  const masked = maskActions(written, "a")
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i.exec(masked)
  if (match === null) return undefined
  const [, scheme = "", authority = ""] = match
  if (!written.startsWith(scheme)) return undefined
  const from = scheme.length + authority.lastIndexOf("@") + 1
  return /^[a-z0-9.-]+(?::\d+)?$/i.test(masked.slice(from, scheme.length + authority.length))
    ? written.slice(0, scheme.length) + written.slice(from, scheme.length + authority.length)
    : undefined
}

const namedInstance = (instance: string | undefined): string | undefined =>
  instance === undefined ? undefined : namedWord(instance, MAX_TARGET_CHARS)

const plainHttpIssues = (
  p: Written & { readonly allowPlainHttp?: boolean },
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly issue: string }> => {
  if (startOf(p) === undefined) return []
  const written = writtenHost(p)
  const pinsGitLab = written !== undefined && startOf(p) === "gitlab"
  if (p.allowPlainHttp === true && !pinsGitLab)
    return [
      {
        path: ["allowPlainHttp"],
        issue:
          pinnedProvider(p) === "github"
            ? "it does nothing on GitHub, which is reached over https:// whatever the host says: remove it"
            : "it allows a GitLab instance the block pins over http:// in instanceUrl or host, and the block pins none: pin one, or remove it",
      },
    ]
  if (p.allowPlainHttp === true || !pinsGitLab) return []
  const normalized = normalizeHost("gitlab", written)
  const plain =
    normalized === undefined
      ? isTemplateString(written) && PLAIN_HTTP.test(written)
      : normalized.startsWith("http://")
  if (!plain) return []
  const named = namedInstance(normalized ?? schemeAndHost(written))
  return [
    {
      path: [given(p.instanceUrl) === undefined ? "host" : "instanceUrl"],
      issue: `it names ${named === undefined ? "" : `${named}, `}a GitLab instance over plain http://, which gets the token unencrypted: use https://, or set allowPlainHttp={true} to send it over http:// anyway`,
    },
  ]
}

const HTTPS = /^https:\/\//i

const httpsWhateverFills = (written: string): boolean =>
  isTemplateString(written)
    ? HTTPS.test(written)
    : normalizeHost("gitlab", written)?.startsWith("https://") === true

const httpsPinIssues = (
  p: Written & { readonly allowPlainHttp?: boolean },
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly issue: string }> => {
  const written = writtenHost(p)
  if (
    p.allowPlainHttp !== true ||
    written === undefined ||
    startOf(p) === "github" ||
    !httpsWhateverFills(written)
  )
    return []
  const named = namedInstance(normalizeHost("gitlab", written) ?? schemeAndHost(written))
  return [
    {
      path: ["allowPlainHttp"],
      issue: `it allows plain http only for an http:// instance the block pins, and this block pins ${named ?? "one over https://"}: remove it`,
    },
  ]
}

const SHOWN_VALUE_CHARS = 40

const shownValue = (value: string): string =>
  Array.from(
    JSON.stringify(
      value.length > SHOWN_VALUE_CHARS ? `${cutText(value, SHOWN_VALUE_CHARS)}…` : value,
    ),
    (character) =>
      INVISIBLE_CHARACTER.test(character)
        ? character
            .split("")
            .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
            .join("")
        : character,
  ).join("")

const isOneValue = (text: string): boolean => {
  const parsed = parseTemplate(text, ONE_VALUE_POLICY)
  if (Result.isFailure(parsed)) return false
  const { pieces } = evaluate(parsed.success, () => ({ value: "", sensitive: false }), "use")
  return pieces.length === 1 && pieces[0]?._tag === "Ref"
}

const Provider = Schema.String.check(
  Schema.makeFilter((provider: string) => {
    if (isGitProvider(provider) || isOneValue(provider)) return undefined
    const named = `it names ${shownValue(provider)}, which is no provider: "github" or "gitlab"`
    return holdsBraces(provider)
      ? `${named}, nor one value alone, such as {{ .inputs.GitProvider }}`
      : named
  }),
)

const hostIssues = (
  start: GitProvider | undefined,
  host: string,
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly issue: string }> => {
  const takes = start === undefined ? GIT_PROVIDERS : [start]
  if (takes.some((provider) => normalizeHost(provider, host) !== undefined)) return []
  return [
    {
      path: ["host"],
      issue:
        start === undefined
          ? `${NOT_A_HOST.github}, nor ${NOT_A_HOST.gitlab.replace(/^not /, "")}`
          : NOT_A_HOST[start],
    },
  ]
}

const GitAuthProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Sign in to GitHub"'),
  provider: Schema.optionalKey(
    Provider.annotate({
      description:
        'The provider the block starts on, "github" or "gitlab": it looks for that provider\'s login first. An `instanceUrl` starts it on GitLab. It may be one value alone, such as `{{ .inputs.GitProvider }}`: the block waits for it, starts over when it changes, and fails on any other value.',
      default: DEFAULT_PROVIDER,
    }),
  ),
  hideProviderSelect: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the block is locked to `provider`: the user isn't asked which provider, and the block looks only for that provider's login.",
      default: false,
    }),
  ),
  host: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'The host the block signs in to, which locks it to `provider`: a GitHub host, such as `github.com`, `github.example.com` (GitHub Enterprise Server) or `acme.ghe.com` (a GHE.com tenant), or with `provider="gitlab"` a GitLab host, such as `gitlab.example.com`.',
    }),
  ),
  instanceUrl: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The GitLab instance the block signs in to, such as `https://gitlab.example.com`, and so its provider, GitLab. It wins over `host`. Only its scheme, host and port count: a path after them, as in `https://example.com/gitlab`, is dropped, and every API call goes to the host, so a GitLab installed under a path isn't supported.",
    }),
  ),
  allowPlainHttp: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the block may sign in to a GitLab instance reached over plain `http://`, named in `instanceUrl` or `host`: the token then goes to it unencrypted. Without it, an `http://` instance is a configuration error, and so is `allowPlainHttp` where it would allow nothing: on a block that pins no GitLab instance, such as GitHubAuth, or beside one written over `https://`.",
      default: false,
    }),
  ),
  oauthClientId: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]).annotate({
      description:
        "The client ID of the GitHub OAuth app Sign in with GitHub uses: a string for the GitHub host `host` pins, or for `github.com` without one, or a map from each GitHub host to its app's ID. Without one, it uses Gruntwork's app on `github.com`, and has none on an enterprise host.",
    }),
  ),
  oauthScopes: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        "The scopes Sign in with GitHub asks for. A token that lacks one is still used, with a warning on its card. The default is GitHub's only.",
      default: DEFAULT_OAUTH_SCOPES,
    }),
  ),
  detectCredentials: Schema.optionalKey(
    Schema.Union([Schema.Literal(false), Schema.Array(Source)]).annotate({
      description:
        'Where the block looks for credentials before the user signs in, in order: `"env"`, the GitHub and GitLab token variables, each for its host; `{ env: { prefix: "PROD_" } }`, the same under a prefix; `"cli"`, the tokens gh and glab hold; `{ block: "id" }`, the outputs of a block that runs, one at most. `false` looks nowhere.',
      default: DEFAULT_SOURCES,
    }),
  ),
  defaultTab: Schema.optionalKey(
    methodTab(LABELS).annotate({
      description:
        'The tab the block opens on: "oauth" (Sign in with GitHub) or "pat" (Personal Access Token). With `methods`, one it lists. Without this prop, the first method the block offers that can start: Sign in with GitHub when the block starts on GitHub and has an app for its host (`github.com`, or an enterprise `host` with an `oauthClientId`), and Personal Access Token otherwise, as for GitLab or an `instanceUrl`.',
    }),
  ),
  methods: Schema.optionalKey(
    methodList(LABELS).annotate({
      description:
        'The sign-in methods the block offers, in the order its tabs show them: "oauth" (Sign in with GitHub) or "pat" (Personal Access Token). Without it, every one its provider has. A block that may sign in to GitLab lists "pat": GitLab has no other.',
    }),
  ),
}).check(
  Schema.makeFilter((p) => {
    const start = startOf(p)
    const blocks = Array.isArray(p.detectCredentials)
      ? p.detectCredentials.filter((source) => typeof source === "object" && "block" in source)
      : []
    const instanceUrl = given(p.instanceUrl)
    const host = given(p.host)
    const clientHosts =
      typeof p.oauthClientId === "object" ? Object.keys(p.oauthClientId) : ([] as string[])
    return [
      ...(blocks.length > 1
        ? [
            {
              path: ["detectCredentials"],
              issue:
                "it names more than one block: a GitAuth block reads one block's outputs at most",
            },
          ]
        : []),
      ...(instanceUrl !== undefined && p.provider === "github"
        ? [
            {
              path: ["instanceUrl"],
              issue:
                'instanceUrl names a GitLab instance: set provider="gitlab", or name a GitHub host in host',
            },
          ]
        : instanceUrl !== undefined &&
            !isTemplateString(instanceUrl) &&
            normalizeHost("gitlab", instanceUrl) === undefined
          ? [
              {
                path: ["instanceUrl"],
                issue: "not a GitLab instance URL, such as https://gitlab.example.com",
              },
            ]
          : []),
      ...(instanceUrl === undefined && host !== undefined && !isTemplateString(host)
        ? hostIssues(start, host)
        : []),
      ...plainHttpIssues(p),
      ...methodsIssues(p, LABELS),
      ...gitLabIssues(p),
      ...clientHosts.flatMap((name) =>
        tryNormalizeGitHubHost(name) === undefined
          ? [
              {
                path: ["oauthClientId", name],
                issue: "not a GitHub host: oauthClientId's keys name the hosts each app is for",
              },
            ]
          : [],
      ),
    ]
  }),
)
export type GitAuthProps = typeof GitAuthProps.Type

const sourceOf = (source: typeof Source.Type): DetectSource => {
  if (source === "env") return { kind: "env", prefix: Option.none() }
  if (source === CLI_SOURCE) return { kind: "named", name: source }
  if ("block" in source) return { kind: "outputs", from: source.block }
  return { kind: "env", prefix: Option.fromUndefinedOr(source.env.prefix) }
}

const providersOf = (p: Written): ReadonlyArray<GitProvider> => {
  const pinned = pinnedProvider(p)
  if (pinned !== undefined) return [pinned]
  const start = startOf(p)
  return start === undefined
    ? GIT_PROVIDERS
    : [start, ...GIT_PROVIDERS.filter((provider) => provider !== start)]
}

const gitLabIssues = (
  p: Written & { readonly methods?: ReadonlyArray<string> },
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly issue: string }> => {
  const listed = p.methods
  if (listed === undefined || listed.length === 0 || !providersOf(p).includes("gitlab")) return []
  const locked = p.hideProviderSelect === true || writtenHost(p) !== undefined
  if (locked && startOf(p) === undefined) return []
  const PAT = `"${METHODS.pat}" (${LABELS[METHODS.pat]})`
  if (pinnedProvider(p) === "gitlab")
    return listed.every((method) => method === METHODS.pat)
      ? []
      : [
          {
            path: ["methods"],
            issue: `it names "${METHODS.oauth}", and the block signs in to GitLab, which has no method but ${PAT}: list "${METHODS.pat}" alone`,
          },
        ]
  return listed.includes(METHODS.pat)
    ? []
    : [
        {
          path: ["methods"],
          issue: `it leaves out "${METHODS.pat}", and the person may choose GitLab, which has no method but ${PAT}: add "${METHODS.pat}" to methods, or lock the block to GitHub with hideProviderSelect`,
        },
      ]
}

const startingMethod = (p: GitAuthProps): string => {
  const offered = p.methods ?? [METHODS.oauth, METHODS.pat]
  const starts = (method: string) =>
    method !== METHODS.oauth || (offersOAuth(p) && startOf(p) === "github")
  const tab = p.defaultTab !== undefined && offered.includes(p.defaultTab) ? [p.defaultTab] : []
  return [...tab, ...offered].find(starts) ?? offered[0] ?? METHODS.pat
}

const stringAppHost = (p: GitAuthProps): string => {
  const host = pinnedHost(p)
  return host !== undefined && startOf(p) === "github" ? host : DEFAULT_GITHUB_HOST
}

const clientIdSettings = (p: GitAuthProps): Readonly<Record<string, string>> => {
  const ids = p.oauthClientId
  if (ids === undefined) return {}
  if (typeof ids === "string") {
    const id = given(ids)
    return id === undefined ? {} : { [oauthClientIdSetting(stringAppHost(p))]: id }
  }
  return Object.fromEntries(
    Object.entries(ids).flatMap(([host, id]) => {
      const normalized = tryNormalizeGitHubHost(host)
      const text = given(id)
      return normalized === undefined || text === undefined
        ? []
        : [[oauthClientIdSetting(normalized), text] as const]
    }),
  )
}

const offersOAuth = (p: GitAuthProps): boolean => {
  if (!providersOf(p).includes("github")) return false
  const host = pinnedHost(p)
  return (
    host === undefined ||
    startOf(p) !== "github" ||
    isGitHubDotCom(host) ||
    oauthClientIdFor(clientIdSettings(p), host) !== undefined
  )
}

const scopesOf = (p: GitAuthProps): ReadonlyArray<string> =>
  (p.oauthScopes ?? []).flatMap((scope) => given(scope) ?? [])

export const request = (p: GitAuthProps): CredentialRequest => {
  const provider = pinnedProvider(p)
  const host = pinnedHost(p)
  const levelLooks = levelLooksOf(p)
  return {
    detect:
      p.detectCredentials === false ? [] : (p.detectCredentials ?? DEFAULT_SOURCES).map(sourceOf),
    pins: {
      ...(provider === undefined ? {} : { provider }),
      ...(host === undefined ? {} : { host }),
    },
    requirements: [],
    settings: {
      [SETTINGS.providers]: providersOf(p).join(","),
      ...(host === undefined ? {} : { [SETTINGS.host]: host }),
      ...(scopesOf(p).length === 0 ? {} : { [SETTINGS.oauthScopes]: scopesOf(p).join(" ") }),
      ...clientIdSettings(p),
    },
    methods: requestMethods(p.methods),
    defaultMethod: Option.some(startingMethod(p)),
    methodDefaults: {},
    methodLooks: looksOf(p),
    ...(levelLooks === undefined ? {} : { levelLooks }),
    ...(p.detectCredentials === false ? {} : { nothingFoundHint: nothingFoundHintOf(p) }),
  }
}

const outputs = (p: GitAuthProps): OutputDecls<string> => {
  const provider = pinnedProvider(p)
  const names = [
    GIT_PROVIDER_OUTPUT,
    ...(provider === undefined ? GIT_PROVIDERS : [provider]).flatMap(
      (each) => IDENTITY_OUTPUTS[each],
    ),
  ]
  return Object.fromEntries(names.map((name) => [name, { sensitive: false }] as const))
}

export const gitCredential = (
  values: ReadonlyMap<string, Redacted.Redacted<string>>,
): Option.Option<Omit<GitCredentialRef, "block">> => {
  const hostOf = (provider: GitProvider, name: string) => {
    const host = values.get(name)
    return (
      (host === undefined ? undefined : normalizeHost(provider, Redacted.value(host))) ??
      DEFAULT_HOSTS[provider]
    )
  }
  const github = values.get("GITHUB_TOKEN")
  if (github !== undefined)
    return Option.some({ provider: "github", host: hostOf("github", "GITHUB_HOST"), token: github })
  const gitlab = values.get("GITLAB_TOKEN")
  return gitlab === undefined
    ? Option.none()
    : Option.some({ provider: "gitlab", host: hostOf("gitlab", "GITLAB_HOST"), token: gitlab })
}

export const instruction = (p: GitAuthProps): ReadonlyArray<InstructionStep> => {
  const provider = startOf(p)
  if (provider === undefined)
    return [
      {
        kind: "text",
        markdown: `Log into ${GIT_PROVIDERS.map((each) => PROVIDER_LABELS[each]).join(" or ")}.`,
      },
    ]
  const host = pinnedHost(p)
  const scopes =
    p.oauthScopes === undefined
      ? provider === "github"
        ? DEFAULT_OAUTH_SCOPES
        : GITLAB_INSTRUCTION_SCOPES
      : p.oauthScopes.flatMap((scope) => given(scope) ?? [])
  const at =
    host === undefined || host === DEFAULT_GITHUB_HOST || host === DEFAULT_GITLAB_BASE_URL
      ? ""
      : ` at ${inlineCode(host)}`
  const glabHost = host === undefined ? undefined : tryNormalizeGitLabHost(host)
  const shownScopes = scopes.flatMap((scope) => pastedCode(scope) ?? [])
  const scopeWhy = scopes.flatMap((scope) => unsafeShellWord(scope) ?? [])[0]
  return [
    { kind: "text", markdown: `Log into ${PROVIDER_LABELS[provider]}${at}.` },
    ...(scopes.length === 0
      ? []
      : [
          {
            kind: "text" as const,
            markdown: [
              ...(shownScopes.length === 0
                ? []
                : [`Make sure your login has these scopes: ${shownScopes.join(", ")}.`]),
              ...(scopeWhy === undefined
                ? []
                : [`A scope the block names is left out, as it can't be pasted: ${scopeWhy}.`]),
            ].join(" "),
          },
        ]),
    ...(provider === "gitlab"
      ? [
          {
            kind: "code" as const,
            language: "bash",
            code:
              glabHost === undefined || at === "" || !isSafeShellWord(glabHost)
                ? "glab auth login"
                : `glab auth login --hostname ${shellWord(glabHost)}`,
          },
        ]
      : []),
  ]
}

const ALL_NAMES = [...GITHUB_NAMES, ...GITLAB_NAMES]

export const gitAuth = defineCredential({
  name: "GitAuth",
  since: "0.17.0",
  class: "credential",
  props: GitAuthProps,
  writtenChecks: [Schema.makeFilter((p: GitAuthProps) => httpsPinIssues(p))],
  children: { kind: "none" },
  references: {
    detectCredentials: {
      capability: "run",
      ids: (sources) =>
        sources === false
          ? []
          : sources.flatMap((source) =>
              typeof source === "object" && "block" in source ? [source.block] : [],
            ),
    },
  },
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network", "browser"],
  scope: "git",
  provider: "git",
  outsideState: true,
  envNames: ALL_NAMES,
  outputs,
  request,
  instruction,
  gitCredential,
  cosmetic: ["title"],
})

export const gitHubAuth: Alias<typeof GitAuthProps> = {
  name: "GitHubAuth",
  since: "0.4.1",
  of: "GitAuth",
  locked: { provider: "github", hideProviderSelect: true },
}

export const gitLabAuth: Alias<typeof GitAuthProps> = {
  name: "GitLabAuth",
  since: "0.17.0",
  of: "GitAuth",
  locked: { provider: "gitlab", hideProviderSelect: true },
}
