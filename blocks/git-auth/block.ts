import { Option, Predicate, Redacted, Result, Schema } from "effect"
import {
  type Alias,
  type CredentialRequest,
  defineCredential,
  type GitCredentialRef,
  inlineCode,
  type InstructionStep,
  type LevelLook,
  MAX_TARGET_CHARS,
  type MethodLook,
  type OutputDecls,
  requiredTitle,
} from "@runbooks/blocks-core/contract"
import { given as givenBy, givenOf } from "@runbooks/blocks-core/given"
import { cutText } from "@runbooks/core/cut-text"
import {
  detectFrom,
  detectSources,
  sourceBlocks,
  sourceIssues,
} from "@runbooks/core/credential/detectSources"
import { pastedCode } from "@runbooks/core/credential/hints"
import {
  methodList,
  methodsIssues,
  methodTab,
  noBrowserWithout,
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
import {
  DEFAULT_GITHUB_HOST,
  githubHostKind,
  isGitHubDotCom,
  tryNormalizeGitHubHost,
} from "@runbooks/core/domain/git/github-host"
import {
  DEFAULT_GITLAB_BASE_URL,
  tryNormalizeGitLabHost,
} from "@runbooks/core/domain/git/gitlab-host"
import {
  GIT_PROVIDER_FACTS,
  GIT_PROVIDERS,
  type GitProvider,
  isGitProvider,
} from "@runbooks/core/domain/git/providers"
import {
  CLI_SOURCE,
  DEFAULT_OAUTH_SCOPES,
  GIT_PROVIDER_OUTPUT,
  GITHUB_NAMES,
  GITLAB_NAMES,
  IDENTITY_OUTPUTS,
  LEVELS,
  METHODS,
  normalizeHost,
  NOT_A_HOST,
  oauthClientIdFor,
  oauthClientIdSetting,
  installCliNote,
  SETTINGS,
  TOKEN_FIELD,
} from "@runbooks/core/domain/gitAuth/request"

const DEFAULT_SOURCES = ["env", CLI_SOURCE] as const

const DEFAULT_PROVIDER: GitProvider = "github"

const INSTRUCTION_SCOPES: Readonly<Record<GitProvider, ReadonlyArray<string>>> = {
  github: DEFAULT_OAUTH_SCOPES,
  gitlab: ["read_repository", "write_repository"],
}

const LABELS = {
  [METHODS.oauth]: "Sign in with GitHub",
  [METHODS.pat]: "Personal Access Token",
}

const TOKEN_PREFIXES = { github: ["github_pat_...", "ghp_..."], gitlab: ["glpat-..."] } as const

const eitherOf = (items: ReadonlyArray<string>): string =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`

const originOf = (provider: GitProvider, host: string | undefined): string =>
  GIT_PROVIDER_FACTS[provider].webBase(host ?? GIT_PROVIDER_FACTS[provider].defaultHost)

const ownHost = (provider: GitProvider, host: string | undefined): string | undefined =>
  host === undefined || host === GIT_PROVIDER_FACTS[provider].defaultHost
    ? undefined
    : host.replace(/^https?:\/\//i, "")

/** GitHub Enterprise Server may lack fine-grained tokens, so its steps make a classic one. */
const createSteps = (provider: GitProvider, host: string | undefined): string => {
  const origin = originOf(provider, host)
  const link = (url: string) => `[${url.replace(/^https?:\/\//, "")}](${url})`
  switch (provider) {
    case "gitlab":
      return `1. Create a personal access token: ${link(`${origin}/-/user_settings/personal_access_tokens`)}
2. Select scopes: choose \`api\` for full access, or \`read_repository\` and \`write_repository\` for clone and push only.
3. Create and copy the token, and paste it above. GitLab personal access tokens start with \`glpat-\`.`
    case "github":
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
}

const tokenVariables = (provider: GitProvider, host: string | undefined): string => {
  const own = ownHost(provider, host)
  switch (provider) {
    case "gitlab":
      return own === undefined
        ? "Set `GITLAB_TOKEN` to your GitLab access token."
        : `Set \`GITLAB_TOKEN\` to your access token there, and \`GITLAB_HOST\` to \`${own}\`.`
    case "github": {
      if (own === undefined) return "Set `GITHUB_TOKEN` to your GitHub access token."
      const variable = githubHostKind(own) === "ghes" ? "GH_ENTERPRISE_TOKEN" : "GITHUB_TOKEN"
      return `Set \`${variable}\` to your access token there, and \`GH_HOST\` to \`${own}\`.`
    }
  }
}

const loginCommand = (provider: GitProvider, host: string | undefined): string => {
  const own = ownHost(provider, host)
  const at = own !== undefined && isSafeShellWord(own) ? ` --hostname ${shellWord(own)}` : ""
  return `${GIT_PROVIDER_FACTS[provider].cli} auth login${at}`
}

const autoQuestion = (provider: GitProvider, host: string | undefined, reload = false) => {
  const label = GIT_PROVIDER_FACTS[provider].name
  return {
    question: `How can I authenticate to ${label} automatically?`,
    answer: `Runbooks can detect your ${label} credentials so you don't have to sign in each time.

**Option 1: ${GIT_PROVIDER_FACTS[provider].cliName}.** Run \`${loginCommand(provider, host)}\` in your terminal.

**Option 2: Environment variable.** ${tokenVariables(provider, host)}

Then click **${reload ? "Reload" : "Check again"}**, and Runbooks finds them: no need to reload the runbook.`,
  }
}

const nothingFoundHintOf = (p: GitAuthProps): string => {
  const offered = providersOf(p)
  const host = offered.length === 1 ? pinnedHost(p) : undefined
  const logins = offered.map((provider) => `'${loginCommand(provider, host)}'`)
  return `Sign in below, set ${eitherOf(offered.map((provider) => GIT_PROVIDER_FACTS[provider].tokenVariables[0]))}, or run ${eitherOf(logins)} ${installCliNote(offered)}.`
}

const INSTANCE_URL_FIELDS: Readonly<Record<GitProvider, LevelLook["typed"]>> = {
  github: undefined,
  gitlab: {
    label: "GitLab Instance URL",
    placeholder: "https://gitlab.com",
    help: "Leave blank for the GitLab host above. Set this to validate a token for a self-hosted instance (e.g. `https://gitlab.example.com`).",
  },
}

const asksHost = (p: Written): boolean =>
  pinnedProvider(p) !== undefined && writtenHost(p) === undefined

const hostLookOf = (p: GitAuthProps): LevelLook | undefined => {
  const provider = pinnedProvider(p)
  if (writtenHost(p) !== undefined) return undefined
  if (provider === undefined) return { label: "Host" }
  const typed = INSTANCE_URL_FIELDS[provider]
  return {
    label: `${GIT_PROVIDER_FACTS[provider].name} host`,
    ...(typed === undefined ? {} : { typed }),
  }
}

const TOKEN_FIELD_LOOKS: Readonly<
  Record<GitProvider, { readonly placeholder: string; readonly help?: string }>
> = {
  github: {
    placeholder: eitherOf(TOKEN_PREFIXES.github),
    help: "Fine-grained tokens start with `github_pat_`, classic tokens with `ghp_`",
  },
  gitlab: { placeholder: "Your GitLab access token (glpat-...)" },
}

const looksOf = (p: GitAuthProps): { readonly [method: string]: MethodLook } => {
  const offered = providersOf(p)
  const host = pinnedHost(p)
  const pinned = offered.length === 1 ? offered[0] : undefined
  const detects = p.detectCredentials !== false
  const automatically = (provider: GitProvider) =>
    pinned === provider
      ? autoQuestion(provider, host, asksHost(p))
      : autoQuestion(provider, undefined)
  return {
    [METHODS.oauth]: {
      icon: "external-link",
      description:
        "Click the button below to sign in with GitHub. You'll be redirected to authorize this app.",
      submit: "Sign in with GitHub",
      help: detects ? [automatically("github")] : [],
    },
    [METHODS.pat]: {
      icon: "key-round",
      description: `Enter a ${eitherOf(offered.map((provider) => GIT_PROVIDER_FACTS[provider].name))} Personal Access Token.`,
      help: [
        ...offered.map((provider) => ({
          question:
            pinned === undefined
              ? `How do I create a ${GIT_PROVIDER_FACTS[provider].name} token?`
              : "How do I create a token?",
          answer: createSteps(provider, pinned === undefined ? undefined : host),
        })),
        ...(detects
          ? offered
              .filter((provider) => !GIT_PROVIDER_FACTS[provider].signsInByOAuth)
              .map(automatically)
          : []),
      ],
      fields: {
        [TOKEN_FIELD]:
          pinned === undefined
            ? {
                placeholder: `Your ${eitherOf(offered.map((provider) => GIT_PROVIDER_FACTS[provider].name))} access token (${eitherOf(offered.flatMap((provider) => TOKEN_PREFIXES[provider]))})`,
              }
            : TOKEN_FIELD_LOOKS[pinned],
      },
    },
  }
}

/** The git provider runs in process, so its values are trimmed as JavaScript trims. */
const asJavaScript = (text: string) => text.trim()

const given = (text: string | undefined) => givenBy(text, asJavaScript)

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
  const start = startOf(p)
  if (start === undefined) return []
  const written = writtenHost(p)
  const pinsPlainHttp = written !== undefined && GIT_PROVIDER_FACTS[start].allowsPlainHttp
  const pinned = pinnedProvider(p)
  if (p.allowPlainHttp === true && !pinsPlainHttp)
    return [
      {
        path: ["allowPlainHttp"],
        issue:
          pinned !== undefined && !GIT_PROVIDER_FACTS[pinned].allowsPlainHttp
            ? `it does nothing on ${GIT_PROVIDER_FACTS[pinned].name}, which is reached over https:// whatever the host says: remove it`
            : "it allows a GitLab instance the block pins over http:// in instanceUrl or host, and the block pins none: pin one, or remove it",
      },
    ]
  if (p.allowPlainHttp === true || !pinsPlainHttp) return []
  const normalized = normalizeHost(start, written)
  const plain =
    normalized === undefined
      ? isTemplateString(written) && PLAIN_HTTP.test(written)
      : normalized.startsWith("http://")
  if (!plain) return []
  const named = namedInstance(normalized ?? schemeAndHost(written))
  return [
    {
      path: [given(p.instanceUrl) === undefined ? "host" : "instanceUrl"],
      issue: `it names ${named === undefined ? "" : `${named}, `}a ${GIT_PROVIDER_FACTS[start].name} instance over plain http://, which gets the token unencrypted: use https://, or set allowPlainHttp={true} to send it over http:// anyway`,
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
  const start = startOf(p)
  if (
    p.allowPlainHttp !== true ||
    written === undefined ||
    (start !== undefined && !GIT_PROVIDER_FACTS[start].allowsPlainHttp) ||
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
  title: requiredTitle('name it, such as title="Sign in to Git"'),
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
    detectSources([CLI_SOURCE]).annotate({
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
    const instanceUrl = given(p.instanceUrl)
    const host = given(p.host)
    const clientHosts = Predicate.isObject(p.oauthClientId) ? Object.keys(p.oauthClientId) : []
    return [
      ...sourceIssues(p),
      ...(instanceUrl !== undefined &&
      p.provider !== undefined &&
      isGitProvider(p.provider) &&
      INSTANCE_URL_FIELDS[p.provider] === undefined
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
  const tokenOnly = providersOf(p).find((provider) => !GIT_PROVIDER_FACTS[provider].signsInByOAuth)
  if (listed === undefined || listed.length === 0 || tokenOnly === undefined) return []
  const { name } = GIT_PROVIDER_FACTS[tokenOnly]
  const locked = p.hideProviderSelect === true || writtenHost(p) !== undefined
  if (locked && startOf(p) === undefined) return []
  const PAT = `"${METHODS.pat}" (${LABELS[METHODS.pat]})`
  if (pinnedProvider(p) === tokenOnly)
    return listed.every((method) => method === METHODS.pat)
      ? []
      : [
          {
            path: ["methods"],
            issue: `it names "${METHODS.oauth}", and the block signs in to ${name}, which has no method but ${PAT}: list "${METHODS.pat}" alone`,
          },
        ]
  return listed.includes(METHODS.pat)
    ? []
    : [
        {
          path: ["methods"],
          issue: `it leaves out "${METHODS.pat}", and the person may choose ${name}, which has no method but ${PAT}: add "${METHODS.pat}" to methods, or lock the block to GitHub with hideProviderSelect`,
        },
      ]
}

const startsByOAuth = (p: Written): boolean => {
  const start = startOf(p)
  return start !== undefined && GIT_PROVIDER_FACTS[start].signsInByOAuth
}

const startingMethod = (p: GitAuthProps): string => {
  const offered = p.methods ?? [METHODS.oauth, METHODS.pat]
  const starts = (method: string) =>
    method !== METHODS.oauth || (offersOAuth(p) && startsByOAuth(p))
  const tab = p.defaultTab !== undefined && offered.includes(p.defaultTab) ? [p.defaultTab] : []
  return [...tab, ...offered].find(starts) ?? offered[0] ?? METHODS.pat
}

const stringAppHost = (p: GitAuthProps): string => {
  const host = pinnedHost(p)
  return host !== undefined && startsByOAuth(p) ? host : DEFAULT_GITHUB_HOST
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
  if (!providersOf(p).some((provider) => GIT_PROVIDER_FACTS[provider].signsInByOAuth)) return false
  const host = pinnedHost(p)
  return (
    host === undefined ||
    !startsByOAuth(p) ||
    isGitHubDotCom(host) ||
    oauthClientIdFor(clientIdSettings(p), host) !== undefined
  )
}

/** A template may turn out any value, blank too, and a blank host is one left out. */
const blankWhereTemplated = (p: GitAuthProps): GitAuthProps => ({
  ...p,
  ...(isTemplateString(p.host) ? { host: "" } : {}),
  ...(isTemplateString(p.instanceUrl) ? { instanceUrl: "" } : {}),
})

const mayOfferOAuth = (p: GitAuthProps): boolean =>
  offersOAuth(p) || offersOAuth(blankWhereTemplated(p))

const scopesOf = (p: GitAuthProps): ReadonlyArray<string> =>
  (p.oauthScopes ?? []).flatMap((scope) => given(scope) ?? [])

export const request = (p: GitAuthProps): CredentialRequest => {
  const host = pinnedHost(p)
  const look = hostLookOf(p)
  return {
    detect: detectFrom(p.detectCredentials ?? DEFAULT_SOURCES),
    pins: givenOf({ provider: pinnedProvider(p), host }, asJavaScript),
    requirements: [],
    settings: givenOf(
      {
        [SETTINGS.providers]: providersOf(p).join(","),
        [SETTINGS.host]: host,
        [SETTINGS.oauthScopes]: scopesOf(p).join(" "),
        ...clientIdSettings(p),
      },
      asJavaScript,
    ),
    methods: requestMethods(p.methods),
    defaultMethod: Option.some(startingMethod(p)),
    methodDefaults: {},
    methodLooks: looksOf(p),
    ...(look === undefined ? {} : { levels: { [LEVELS.host]: { look } } }),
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
  for (const provider of GIT_PROVIDERS) {
    const { tokenVariables: names, hostVariable } = GIT_PROVIDER_FACTS[provider]
    const token = values.get(names[0])
    if (token === undefined) continue
    const host = values.get(hostVariable)
    const named = host === undefined ? undefined : normalizeHost(provider, Redacted.value(host))
    return Option.some({ provider, host: named ?? GIT_PROVIDER_FACTS[provider].defaultHost, token })
  }
  return Option.none()
}

const loginSteps = (
  provider: GitProvider,
  host: string | undefined,
  at: string,
): ReadonlyArray<InstructionStep> => {
  switch (provider) {
    case "github":
      return []
    case "gitlab": {
      const glabHost = host === undefined ? undefined : tryNormalizeGitLabHost(host)
      return [
        {
          kind: "code",
          language: "bash",
          code:
            glabHost === undefined || at === "" || !isSafeShellWord(glabHost)
              ? "glab auth login"
              : `glab auth login --hostname ${shellWord(glabHost)}`,
        },
      ]
    }
  }
}

export const instruction = (p: GitAuthProps): ReadonlyArray<InstructionStep> => {
  const provider = startOf(p)
  if (provider === undefined)
    return [
      {
        kind: "text",
        markdown: `Log into ${GIT_PROVIDERS.map((each) => GIT_PROVIDER_FACTS[each].name).join(" or ")}.`,
      },
    ]
  const host = pinnedHost(p)
  const scopes =
    p.oauthScopes === undefined
      ? INSTRUCTION_SCOPES[provider]
      : p.oauthScopes.flatMap((scope) => given(scope) ?? [])
  const at =
    host === undefined || host === DEFAULT_GITHUB_HOST || host === DEFAULT_GITLAB_BASE_URL
      ? ""
      : ` at ${inlineCode(host)}`
  const shownScopes = scopes.flatMap((scope) => pastedCode(scope) ?? [])
  const scopeWhy = scopes.flatMap((scope) => unsafeShellWord(scope) ?? [])[0]
  return [
    { kind: "text", markdown: `Log into ${GIT_PROVIDER_FACTS[provider].name}${at}.` },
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
    ...loginSteps(provider, host, at),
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
    detectCredentials: sourceBlocks((p: GitAuthProps) =>
      providersOf(p).flatMap((provider) =>
        GIT_PROVIDER_FACTS[provider].tokenVariables.map((name) => [name] as const),
      ),
    ),
  },
  effects: ["network", "browser"],
  unusedEffects: (p) =>
    mayOfferOAuth(p) ? noBrowserWithout(METHODS.oauth, p.methods) : ["browser"],
  scope: "git",
  provider: "git",
  taskProp: { name: "gitAuthId", older: "githubAuthId" },
  envNames: ALL_NAMES,
  outputs,
  request,
  instruction,
  gitCredential,
})

export const gitHubAuth: Alias<typeof GitAuthProps> = {
  name: "GitHubAuth",
  since: "0.4.1",
  of: gitAuth,
  locked: { provider: "github", hideProviderSelect: true },
}

export const gitLabAuth: Alias<typeof GitAuthProps> = {
  name: "GitLabAuth",
  since: "0.17.0",
  of: gitAuth,
  locked: { provider: "gitlab", hideProviderSelect: true },
}
