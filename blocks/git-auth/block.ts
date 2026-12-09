/**
 * GitAuth: signs in to GitHub or GitLab, and gives the blocks that name it
 * in `envFrom` (or `gitAuthId` on a block with no git credential prop of
 * its own) the token's environment, and a block whose `gitAuthId` names it
 * its git credential (`gitCredential`). A credential block: it does no
 * I/O, and turns its props into one request for the in-process `git`
 * provider, whose answers the engine moves the block through. The common
 * auth view draws it. GitHubAuth and GitLabAuth are aliases that lock the
 * provider.
 *
 * - It must have a `title` (`requiredTitle`): today's default, "Git
 *   Authentication", is gone, and the aliases' too.
 * - The provider and the host are chosen before signing in (`levels`), as
 *   targets: GitHub or GitLab, then the host. `hideProviderSelect` pins
 *   the provider to `provider` (github by default); `host`, or GitLab's
 *   `instanceUrl`, pins the host and with it the provider. A token is held
 *   by provider and host, never matched to a remote by its host name.
 *   `provider` may be one value alone, `{{ .inputs.GitProvider }}`, and
 *   `host` and `instanceUrl` may read values: the block fails until it has
 *   them, starts over on the provider it names when it changes, and
 *   refuses any other.
 *   A GitLab instance over plain http:// gets the token unencrypted, so
 *   the block pins one only with `allowPlainHttp`: without it, an
 *   http:// `instanceUrl` or GitLab `host` is a configuration error. A
 *   detection source's http:// instance gives no token unless it is the
 *   one the block pins (the provider's `overPlainHttp`).
 *   A block that pins its provider and not its host asks the host in its
 *   sign-in form, above the tabs, as today's host picker (`levelLooks`):
 *   the hosts the provider knows, each badged where it was found, a Reload
 *   that looks again, and on GitLab today's Instance URL field, whose host
 *   is refused over http:// as any typed host is.
 *   A signed-in block that pins no host has Switch host, which opens that
 *   form again, at the provider it signed in at, and keeps the login until
 *   the sign-in there is accepted (`Ready.switch`).
 * - Its sign-in methods: "Sign in with GitHub" (GitHub's device flow, with
 *   the OAuth app `oauthClientId` names for an enterprise host, asking for
 *   `oauthScopes`, `repo` by default) and Personal Access Token. GitLab has
 *   no OAuth sign-in. `methods` lists those it offers, in its order, and
 *   none offers both. `defaultTab` names the one it opens on, which
 *   `methods` must list (`methodsIssues`).
 * - GitLab signs in with a Personal Access Token only (`gitLabIssues`): a
 *   block that may sign in to GitLab, locked to it or letting the person
 *   choose it, must list `pat`, and one locked to GitLab lists nothing
 *   else. A block locked to a `provider` that reads a value is checked
 *   once filled, when the provider it is locked to is known.
 * - `detectCredentials` lists where to look for a login first: the
 *   environment (`"env"`, or under a prefix), the provider's CLI (`"cli"`:
 *   gh or glab), and a block's outputs (`{ block }`, at most one), which
 *   must be a block that runs. `false` turns detection off. By default it
 *   looks in the environment, then the CLI.
 * - `oauthScopes` is what the device flow asks for, not a requirement: a
 *   token without them is still taken, as today.
 * - Its outputs are identity: the provider, the user and the host. The
 *   token reaches a run only through `envFrom`, or a task's `gitAuthId`.
 */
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
import { parseValueTemplate } from "@runbooks/core/document/valueTemplate"
import { isTemplateString } from "@runbooks/core/domain/boilerplate/templateString"
import { namedWord, shellWord, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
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

/** Where today's block looks with no `detectCredentials`. */
const DEFAULT_SOURCES = ["env", CLI_SOURCE] as const

/** The provider the block starts on without `provider` or `instanceUrl`. */
const DEFAULT_PROVIDER: GitProvider = "github"

/** What instruction mode asks a GitLab login to have when the block names no scopes: today's. */
const GITLAB_INSTRUCTION_SCOPES = ["read_repository", "write_repository"]

const Prefix = Schema.String.check(
  Schema.isPattern(ENV_PREFIX_PATTERN, {
    message:
      "a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as PROD_",
  }),
)

/** Each method's tab, by its id. */
const LABELS = {
  [METHODS.oauth]: "Sign in with GitHub",
  [METHODS.pat]: "Personal Access Token",
}

/** Today's token prefixes, by provider, as its placeholder shows them. */
const TOKEN_PREFIXES = { github: ["github_pat_...", "ghp_..."], gitlab: ["glpat-..."] } as const

/** `items`, joined with commas and a last "or". */
const eitherOf = (items: ReadonlyArray<string>): string =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`

/**
 * Where `provider` serves its pages at `host`, as `pinnedHost` gives it (a
 * GitHub host, a GitLab instance's base URL), or at its public host.
 */
const originOf = (provider: GitProvider, host: string | undefined): string =>
  provider === "github"
    ? githubWebBase(host ?? DEFAULT_GITHUB_HOST)
    : (host ?? DEFAULT_GITLAB_BASE_URL)

/** The host gh or glab and the environment name for `host`: undefined for the provider's public one. */
const ownHost = (provider: GitProvider, host: string | undefined): string | undefined =>
  host === undefined || host === DEFAULT_HOSTS[provider]
    ? undefined
    : host.replace(/^https?:\/\//i, "")

/**
 * Today's "How do I create a token?" for `provider` at `host` (its public
 * host when undefined): GitLab's scopes, GitHub's fine-grained token, and
 * a classic one on Enterprise Server, which may not have fine-grained ones.
 */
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

/** The variable that holds a token for `provider` at `host`, and the one naming the host, when it isn't the public one. */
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

/** The CLI's sign-in for `provider` at `host`, naming a host that isn't its public one, as gh and glab take it. */
const loginCommand = (provider: GitProvider, host: string | undefined): string => {
  const own = ownHost(provider, host)
  return `${provider === "github" ? "gh" : "glab"} auth login${own === undefined ? "" : ` --hostname ${own}`}`
}

/**
 * Today's "How can I authenticate to GitLab automatically?", for `provider`
 * at `host`. `reload`: the block asks its host above its tabs, whose
 * Reload looks again, as today's GitLab block said; else Check again does.
 * The picker shows on GitHub too, with one host: its Other instance… is a
 * choice.
 */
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

/** The variable today's hint names for each provider's token. */
const TOKEN_VARIABLES: Record<GitProvider, string> = {
  github: "GITHUB_TOKEN",
  gitlab: "GITLAB_TOKEN",
}

/**
 * The hint when detection found nothing, after "No existing credentials
 * found.": each provider's token variable and CLI sign-in, at the host the
 * block pins, and to install the CLI first. It holds whether or not the CLI
 * is installed, so nothing probes for it.
 */
const nothingFoundHintOf = (p: GitAuthProps): string => {
  const offered = providersOf(p)
  const host = offered.length === 1 ? pinnedHost(p) : undefined
  const logins = offered.map((provider) => `'${loginCommand(provider, host)}'`)
  const clis = offered.map((provider) => `the ${PROVIDER_LABELS[provider]} CLI`)
  return `Sign in below, set ${eitherOf(offered.map((provider) => TOKEN_VARIABLES[provider]))}, or run ${eitherOf(logins)} (install ${eitherOf(clis)} first if you don't have it).`
}

/** Today's GitLab Instance URL field, in the token's form under the host picker. */
const INSTANCE_URL_FIELD: NonNullable<LevelLook["typed"]> = {
  label: "GitLab Instance URL",
  placeholder: "https://gitlab.com",
  help: "Leave blank for the GitLab host above. Set this to validate a token for a self-hosted instance (e.g. `https://gitlab.example.com`).",
}

/**
 * Whether the sign-in form asks the host, as today's host picker above the
 * tabs: on a block that pins its provider and not its host. One that pins
 * neither asks the provider first, then the host, once the person signs in
 * (the form of a switch asks its host: `levelLooksOf`).
 */
const asksHost = (p: Written): boolean =>
  pinnedProvider(p) !== undefined && writtenHost(p) === undefined

/**
 * The host picker's words, on a block that asks the host in its form:
 * "GitLab host", with GitLab's Instance URL field always shown. GitHub's
 * picker has none, and its Other instance… opens one, as the engine's
 * typed host does. A block that pins no provider and no host asks no host
 * in its signed-out form, but gives a look for the form of a switch, which
 * asks the host at the provider the block signed in at: "Host", and the
 * field Other instance… opens.
 */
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

/** How each method's tab is drawn, in today's words: the token's, for the providers and host the block pins. */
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

/** Where to look for a login. */
const Source = Schema.Union([
  Schema.Literals(["env", CLI_SOURCE]),
  Schema.Struct({ env: Schema.Struct({ prefix: Schema.optionalKey(Prefix) }) }),
  Schema.Struct({ block: BlockId }),
])

/** Text with something in it, trimmed, or undefined for none: a blank prop sets nothing, as today. */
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

/**
 * The provider the block starts on: GitLab's with an `instanceUrl`, else
 * `provider`, `DEFAULT_PROVIDER` by default. Undefined while `provider`
 * reads a value it isn't filled with yet, `{{ .inputs.GitProvider }}`:
 * the props as written, whose checks that need the provider wait for the
 * fill, as a host's that reads a value does. Filled props name one, or
 * the fill refuses them (`Provider`).
 */
const startOf = (p: Written): GitProvider | undefined => {
  if (given(p.instanceUrl) !== undefined) return "gitlab"
  if (p.provider === undefined) return DEFAULT_PROVIDER
  return isGitProvider(p.provider) ? p.provider : undefined
}

/** The host the block pins, as written: GitLab's `instanceUrl` over `host`. */
const writtenHost = (p: Written): string | undefined => given(p.instanceUrl) ?? given(p.host)

/** The provider the block pins, if any: a host is one provider's, so pinning one pins both. */
const pinnedProvider = (p: Written): GitProvider | undefined =>
  p.hideProviderSelect === true || writtenHost(p) !== undefined ? startOf(p) : undefined

/** The host the block pins, normalized, if any (the props check refuses one that doesn't parse). */
const pinnedHost = (p: Written): string | undefined => {
  const host = writtenHost(p)
  const start = startOf(p)
  return host === undefined || start === undefined ? undefined : normalizeHost(start, host)
}

/** A scheme of plain http, as written, in any case. */
const PLAIN_HTTP = /^http:\/\//i

/**
 * `written`'s scheme and host, for a configuration error to name, and
 * none of what a URL may carry beside them: a user and password, a path,
 * a query or a fragment, any of which may hold a credential the author
 * wrote. Undefined, so the error names no instance, when it has no scheme,
 * or its host is neither a name nor a value the prop reads (`{{ … }}`),
 * with a port or none. Text with no value in its host is the URL parser's
 * (`normalizeHost`), which names the host it reads.
 */
const schemeAndHost = (written: string): string | undefined => {
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i.exec(written)
  if (match === null) return undefined
  const [, scheme = "", authority = ""] = match
  const host = authority.slice(authority.lastIndexOf("@") + 1)
  return /^(?:[a-z0-9.-]|\{\{[^{}]*\}\})+(?::\d+)?$/i.test(host) ? `${scheme}${host}` : undefined
}

/**
 * An instance as a configuration error names it: its first `MAX_TARGET_CHARS`
 * characters, a DNS name's longest, then "…", with each character a reader
 * doesn't see as its code point (`namedWord`). A pin that reads a value is
 * named as written, and what it holds between `{{ }}` is the author's text.
 */
const namedInstance = (instance: string | undefined): string | undefined =>
  instance === undefined ? undefined : namedWord(instance, MAX_TARGET_CHARS)

/**
 * A GitLab instance the block pins over http:// gets the token unencrypted,
 * so the runbook has to opt in with `allowPlainHttp`. A GitHub host is
 * reached over https whatever its scheme. The scheme is read as the prop has
 * it: one that reads a value with its scheme written, such as
 * `http://{{ .inputs.Host }}`, is refused as written; one whose scheme is the
 * value's, such as `{{ .inputs.Url }}`, is checked once filled. The issue
 * names the instance, as it reads, so a filled one says which: normalized,
 * or for one that reads a value, its scheme and host alone (`schemeAndHost`).
 */
const plainHttpIssues = (
  p: Written & { readonly allowPlainHttp?: boolean },
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly issue: string }> => {
  // A provider that reads a value is checked once filled: GitLab's
  // instance may then be pinned, or GitHub's host, which this refuses.
  if (startOf(p) === undefined) return []
  const written = writtenHost(p)
  const pinsGitLab = written !== undefined && startOf(p) === "gitlab"
  // allowPlainHttp allows only a GitLab instance the block pins: anywhere
  // else it would allow nothing, which a reader of the runbook can't tell.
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
  // A text that is no instance, and reads no value, is the URL check's.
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

/** A scheme of https, as written, in any case. */
const HTTPS = /^https:\/\//i

/**
 * Whether `written`, a GitLab pin as the author wrote it, names an instance
 * over https:// whatever fills it: a literal that parses as one, a bare
 * host among them, or text that reads a value with https:// written before
 * it. One that leaves the scheme to a value, such as `{{ .inputs.Url }}`
 * or `http{{ .inputs.S }}://...`, may fill to http://; so may text before
 * a value with no scheme, such as `gitlab.{{ .inputs.Domain }}`, which the
 * check leaves alone rather than guess.
 */
const httpsWhateverFills = (written: string): boolean =>
  isTemplateString(written)
    ? HTTPS.test(written)
    : normalizeHost("gitlab", written)?.startsWith("https://") === true

/**
 * `allowPlainHttp` beside a GitLab instance the block pins over https://
 * whatever fills it, which it allows nothing for: a reader of the runbook
 * can't tell, as with `allowPlainHttp` on a block that pins none
 * (`plainHttpIssues`). Only the props as written show it, so it is one of
 * the block's `writtenChecks`: beside `{{ .inputs.Url }}` the prop allows a
 * value that fills to http://, and the fill must not refuse one that fills
 * to https://. A `provider` that reads a value is judged too: on GitLab
 * the flag allows nothing for an instance over https://, and on GitHub
 * nothing at all, which the fill refuses (`plainHttpIssues`).
 */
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

/** The most of a value `provider` refuses that its error shows. */
const SHOWN_VALUE_CHARS = 40

/**
 * A value `provider` refuses, as its error quotes it: in double quotes,
 * cut at SHOWN_VALUE_CHARS on a character's boundary (`cutText`), and
 * each invisible character written as its escape, `\u202e`, so none can
 * hide in the message or reorder it. `provider` names a provider: it
 * holds no secret.
 */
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

/**
 * Whether `text` is one value and nothing else, `{{ .inputs.GitProvider }}`
 * or `{{ .outputs.<block>.<key> }}`, as the value grammar reads it
 * (`parseValueTemplate`). The fill leaves any other action as written, a
 * function or a typo such as `{{ .input.GitProvider }}`, and text beside
 * the value makes it no provider.
 */
const isOneValue = (text: string): boolean => {
  const parsed = parseValueTemplate(text)
  return (
    Result.isSuccess(parsed) &&
    parsed.success.length === 1 &&
    parsed.success[0]?._tag === "Reference"
  )
}

/**
 * `provider`, as today's app takes it: "github" or "gitlab", or one value
 * that names one, `{{ .inputs.GitProvider }}`, checked once filled, as
 * `host` is. Anything else is refused, naming it: as written, a
 * configuration error; filled, the block's PropError, a value that itself
 * holds `{{ }}` among them.
 */
const Provider = Schema.String.check(
  Schema.makeFilter((provider: string) => {
    if (isGitProvider(provider) || isOneValue(provider)) return undefined
    const named = `it names ${shownValue(provider)}, which is no provider: "github" or "gitlab"`
    return provider.includes("{{")
      ? `${named}, nor one value alone, such as {{ .inputs.GitProvider }}`
      : named
  }),
)

/**
 * A `host` written as text, which pins the provider the block starts on:
 * refused when it is no host of that provider. While `provider` reads a
 * value, the provider is not known: refused only when it is neither
 * provider's, and checked again once filled.
 */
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
            // A prop that reads a value, `{{ .inputs.Host }}`, is checked once
            // filled, when the engine decodes the filled props: a value that
            // fails is the block's PropError, not a configuration error.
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

/** The providers the block offers, the one it starts on first: both, as written, while `provider` reads a value. */
const providersOf = (p: Written): ReadonlyArray<GitProvider> => {
  const pinned = pinnedProvider(p)
  if (pinned !== undefined) return [pinned]
  const start = startOf(p)
  return start === undefined
    ? GIT_PROVIDERS
    : [start, ...GIT_PROVIDERS.filter((provider) => provider !== start)]
}

/**
 * Where `methods` leaves GitLab, a provider the block offers, no method:
 * GitLab signs in with a Personal Access Token only, so a block locked to
 * it lists `pat` alone, and one the person may switch to GitLab lists
 * `pat` too.
 */
const gitLabIssues = (
  p: Written & { readonly methods?: ReadonlyArray<string> },
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly issue: string }> => {
  const listed = p.methods
  if (listed === undefined || listed.length === 0 || !providersOf(p).includes("gitlab")) return []
  // Locked, as written, to a provider that reads a value: the fill names it, and the rule waits for it.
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

/**
 * The method the block opens on: `defaultTab`, else the first it offers,
 * that can start where the block starts. Sign in with GitHub can start
 * only on GitHub with an app for its host (`offersOAuth`); a block that
 * offers it alone opens on it, which then says why it can't start.
 */
const startingMethod = (p: GitAuthProps): string => {
  const offered = p.methods ?? [METHODS.oauth, METHODS.pat]
  const starts = (method: string) =>
    method !== METHODS.oauth || (offersOAuth(p) && startOf(p) === "github")
  const tab = p.defaultTab !== undefined && offered.includes(p.defaultTab) ? [p.defaultTab] : []
  return [...tab, ...offered].find(starts) ?? offered[0] ?? METHODS.pat
}

/**
 * The GitHub host a string `oauthClientId` is the app for, as today's block
 * reads it: the host the block pins to GitHub, else github.com. A host
 * chosen from the list or typed has an app only in the map.
 */
const stringAppHost = (p: GitAuthProps): string => {
  const host = pinnedHost(p)
  return host !== undefined && startOf(p) === "github" ? host : DEFAULT_GITHUB_HOST
}

/** The OAuth app settings, one per host, each by its normalized host. */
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

/** Whether the device flow can start for the block as it stands: GitHub offered, with an app for a pinned enterprise host. */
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

/**
 * The scopes the block names, trimmed: what the device flow asks for and a
 * token is warned about lacking. None named gives the provider nothing to
 * set, and it asks GitHub for `repo`, as today.
 */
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

/** Its outputs, by the provider it pins: both providers' when it pins none. */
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

/**
 * A run's git credential, from the values the provider gives it: the
 * GitHub token for GITHUB_HOST, else the GitLab token for GITLAB_HOST.
 * `host` is where the provider's API is: a GitHub host, or a GitLab
 * instance URL (GITLAB_HOST is a bare host, as glab reads it, or a URL for
 * an instance reached over http). Each is the provider's default when the
 * values name none.
 */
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

/**
 * Instruction mode's "Log into GitHub" (or GitLab), as today's block words
 * it: the scopes the login needs, and for GitLab, glab's login command.
 * A block that pins no provider starts on `provider`, as today's did.
 * While `provider` reads a value that has none, "Log into GitHub or
 * GitLab." alone, as main's block says (#1498): the scopes and the
 * command are each provider's. A scope that can't be pasted
 * (`unsafeShellWord`) is left out, and the step says why.
 */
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
            // The host passed the props check's URL parse, so it holds no control or
            // invisible character; only an IPv6 address's brackets need quotes.
            code:
              glabHost === undefined || at === ""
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
    // A source reads the block's outputs once it has run, as `{{ .outputs }}` does.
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
  // The account and the repositories its token reaches change at the host between sessions.
  outsideState: true,
  envNames: ALL_NAMES,
  outputs,
  request,
  instruction,
  gitCredential,
  cosmetic: ["title"],
})

/** GitHubAuth: GitAuth for GitHub, its provider locked. */
export const gitHubAuth: Alias<typeof GitAuthProps> = {
  name: "GitHubAuth",
  since: "0.4.1",
  of: "GitAuth",
  locked: { provider: "github", hideProviderSelect: true },
}

/** GitLabAuth: GitAuth for GitLab, its provider locked. */
export const gitLabAuth: Alias<typeof GitAuthProps> = {
  name: "GitLabAuth",
  since: "0.17.0",
  of: "GitAuth",
  locked: { provider: "gitlab", hideProviderSelect: true },
}
