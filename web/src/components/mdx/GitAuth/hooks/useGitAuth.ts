import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo } from "react"
import { useApi } from "@/contexts/ApiContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useSession } from "@/contexts/useSession"
import { normalizeBlockId } from "@/lib/utils"
import { decodeOutputs, encodeOutputs, revealOutputs, sensitiveOutput } from "@/lib/outputValues"
import { omitUndefined } from "@/lib/omitUndefined"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { parseSavedGitAuth, type SavedGitAuth } from "@/lib/sessionHistory"
import { useCredentialExpiry } from "@/components/mdx/_shared/hooks/useCredentialExpiry"
import type {
  GitAuthMethod,
  GitAuthStatus,
  GitDetectionStatus,
  GitDetectionSource,
  GitErrorKind,
  GitHostEntry,
  GitSuccessMeta,
  GitUnreachableInfo,
  GitUserInfo,
  GitCredentialSource,
  GitCliCredentialsResponse,
  GitTokenType,
  VcsCliStatusResult,
} from "../types"
import { isCliAuthFound, OTHER_INSTANCE_SENTINEL } from "../types"
import type { ProviderConfig } from "../providers"
import { resolveDefaultAuthMethod } from "../utils"
import {
  githubOAuthUnavailableReason,
  isGitHubEnterpriseHost,
  resolveGitHubOAuthClientId,
  tryNormalizeGitHubHost,
} from "@/components/mdx/_shared/lib/githubHost"

interface UseGitAuthOptions {
  id: string
  provider: ProviderConfig
  /** Self-hosted GitLab instance URL (GitLab only); seeds the editable field. */
  instanceUrl?: string | undefined
  /** GitHub only: a client ID, or a map of host → client ID (see GitAuthProps). */
  oauthClientId?: string | Record<string, string> | undefined
  oauthScopes?: string[] | undefined
  detectCredentials?: false | GitCredentialSource[] | undefined
  /** Tab to open on; validated against the provider by resolveDefaultAuthMethod. */
  defaultTab?: string | undefined
  /** An authored host that pins the instance/GitHub host and hides the picker. */
  host?: string | undefined
  /**
   * The sign-in to start from, from the session's history: it must be for
   * `provider`. The block shows it and publishes its outputs at once, then
   * validates the session's credential for its host, and goes back to
   * sign-in if that no longer works.
   */
  restored?: Extract<SavedGitAuth, { status: "signed-in" }> | undefined
}

// Module-level so the default keeps one identity across renders: the
// detection effect and the redetect callbacks depend on it.
const DEFAULT_DETECT_CREDENTIALS: GitCredentialSource[] = ["env", "cli"]

/** GitHub's device-code lifetime in seconds when oauth-start reports none. */
const DEFAULT_OAUTH_EXPIRES_IN = 900

// Shown both when GitHub answers `expired_token` and when the polling deadline
// passes first, so a timeout never reads as a denial.
const OAUTH_CODE_EXPIRED_MESSAGE = "Authorization request expired. Please try again."

// The manual-UI hint when the author turned detection off. Nothing was looked
// for, so it must not read as a failed search or suggest a CLI login or env
// var the block will ignore.
const DETECTION_DISABLED_HINT = "This runbook doesn't use existing credentials — sign in below."

/** Shown when a CLI sign-in could not be renewed and main gave no reason. */
const cliRenewFailedMessage = (cliLabel: string, loginCmd: string) =>
  `${cliLabel} could not renew your sign-in. Run '${loginCmd}', then select Re-authenticate.`

/**
 * How long to wait before the nth retry (from 1) of a CLI renewal that left no
 * usable credential: a flaky network or keyring usually recovers within minutes.
 */
const cliRenewRetryDelay = (n: number) => Math.min(30_000 * 2 ** (n - 1), 5 * 60_000)

/** A CLI-detected OAuth sign-in that main can renew from the CLI's own token store. */
function isCliRenewable(
  provider: ProviderConfig,
  source: GitDetectionSource,
  meta: GitSuccessMeta | null | undefined,
  tokenType: GitTokenType | null | undefined,
): boolean {
  return (
    Boolean(provider.channels.refreshCliCredential) &&
    source === "cli" &&
    meta?.source === "cli" &&
    tokenType !== "pat"
  )
}

/**
 * What a validated credential reports beyond its user: the token's scopes and
 * type, where it came from, and main's advisory copy. Every success path (each
 * detection source, PAT, OAuth) hands one of these to applyCredentialDetails,
 * so the success card shows the same fields whichever way the user got there.
 */
type CredentialDetails = {
  scopes?: string[] | undefined
  expiresAt?: string | undefined
  tokenType?: GitTokenType | undefined
  meta?: GitSuccessMeta | null | undefined
  divergenceHint?: string | undefined
  sessionEnvWarning?: string | undefined
}

/**
 * A {block} source's success-card details. Its token was validated like a
 * PAT, so there is no env var or CLI source to name — only the transport.
 */
function blockCredentialDetails(result: {
  scopes?: string[] | undefined
  expiresAt?: string | undefined
  tokenType?: GitTokenType | undefined
  validatedVia?: "direct" | "cli" | undefined
  sessionEnvWarning?: string | undefined
}): CredentialDetails {
  return {
    scopes: result.scopes,
    expiresAt: result.expiresAt,
    tokenType: result.tokenType,
    sessionEnvWarning: result.sessionEnvWarning,
    meta: result.validatedVia ? { validatedVia: result.validatedVia } : null,
  }
}

/**
 * Where a walk of the detection sources ended. The walk only computes this;
 * applyDetectionOutcome writes it to state. `warnings` are the invalid
 * credentials the walk passed on its way.
 */
type DetectionOutcome =
  | {
      kind: "detected"
      source: GitDetectionSource
      user: GitUserInfo
      details: CredentialDetails
      /** A {block} source's raw token, published like a PAT. */
      token?: string | undefined
    }
  /** Stopped at a source that could not reach the host; later sources were not tried. */
  | {
      kind: "unreachable"
      errorKind: GitErrorKind
      host?: string | undefined
      coldReadOk?: boolean | undefined
      warnings: string[]
    }
  /** Paused on a block source that has not run; `remaining` follow it. */
  | { kind: "waiting"; blockId: string; remaining: GitCredentialSource[]; warnings: string[] }
  | { kind: "done"; warnings: string[] }

/**
 * Extract the bare host from a user-entered GitLab instance URL (bare host or
 * full URL, scheme optional). Returns undefined for unparseable input so the
 * caller can fall back to the picked/default host. Keeps the renderer's notion
 * of "which instance" in sync with the URL the token is actually validated
 * against on the backend (which normalizes the same way).
 */
/**
 * Whether to warn about a missing required scope: the token's scopes are
 * known (an unknown or empty list can't show one is missing) and none of
 * them is one the provider accepts.
 */
function warnsMissingScope(provider: ProviderConfig, scopes: string[] | undefined): boolean {
  if (!provider.success.showScopeWarning || !provider.success.requiredScope) return false
  if (!scopes || scopes.length === 0) return false
  const acceptable = provider.success.acceptableScopes ?? [provider.success.requiredScope]
  return !scopes.some((scope) => acceptable.includes(scope))
}

function hostFromInstanceUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    return new URL(withScheme).host || undefined
  } catch {
    return undefined
  }
}

export function useGitAuth({
  id,
  provider,
  instanceUrl,
  oauthClientId,
  oauthScopes = ["repo"],
  detectCredentials = DEFAULT_DETECT_CREDENTIALS,
  host: authoredHost,
  defaultTab,
  restored: restoredOption,
}: UseGitAuthOptions) {
  // Taken once, and only for the provider it was saved for
  const [restored] = useState(() =>
    restoredOption?.provider === provider.id ? restoredOption : undefined,
  )
  // A GitHub host is normalized like main does (so `https://GHES.corp/` and
  // `ghes.corp` agree). An unparseable one is kept raw: main refuses it rather
  // than falling back to github.com, and GitAuth reports it as a config error.
  const host =
    authoredHost && provider.id === "github"
      ? (tryNormalizeGitHubHost(authoredHost) ?? authoredHost)
      : authoredHost

  const api = useApi()
  const { registerOutputs, blockOutputs } = useRunbookContext()
  const { isReady: sessionReady } = useSession()
  const history = useSessionHistory()

  // Core auth state. The starting tab is the author's `defaultTab` when the
  // provider offers it; otherwise the provider's own default (GitHub → OAuth,
  // GitLab → PAT, as it has no OAuth). Only the initial value comes from the
  // prop — the user's tab clicks own it from then on.
  const [authMethod, setAuthMethod] = useState<GitAuthMethod>(() =>
    resolveDefaultAuthMethod(provider, defaultTab),
  )
  const [authStatus, setAuthStatus] = useState<GitAuthStatus>(
    restored ? "authenticated" : "pending",
  )
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [userInfo, setUserInfo] = useState<GitUserInfo | null>(() =>
    restored ? omitUndefined(restored.user) : null,
  )

  // Detection state. A restored sign-in needs no detection.
  const [detectionStatus, setDetectionStatus] = useState<GitDetectionStatus>(
    detectCredentials === false || restored ? "done" : "pending",
  )
  const [detectionSource, setDetectionSource] = useState<GitDetectionSource>(
    restored?.source ?? null,
  )
  const [detectedScopes, setDetectedScopes] = useState<string[] | null>(restored?.scopes ?? null)
  const [expiresAt, setExpiresAt] = useState(restored?.expiresAt)
  const [detectedTokenType, setDetectedTokenType] = useState<GitTokenType | null>(
    restored?.tokenType ?? null,
  )
  const [missingScope, setMissingScope] = useState(() =>
    restored ? warnsMissingScope(provider, restored.scopes ?? undefined) : false,
  )
  const [detectionWarning, setDetectionWarning] = useState<string | null>(null)
  const [sessionEnvWarning, setSessionEnvWarning] = useState<string | null>(null)
  const [unreachableInfo, setUnreachableInfo] = useState<GitUnreachableInfo | null>(null)
  // Manual-UI hint copy from main (e.g. the glab keyring contracts) —
  // informational, distinct from any warning chip.
  const [detectionHint, setDetectionHint] = useState<string | null>(null)
  // both-set-and-differ env hint, shown on the success card.
  const [divergenceHint, setDivergenceHint] = useState<string | null>(null)
  const [cliStatus, setCliStatus] = useState<VcsCliStatusResult | null>(null)
  const [successMeta, setSuccessMeta] = useState<GitSuccessMeta | null>(() =>
    restored?.meta ? omitUndefined(restored.meta) : null,
  )
  // set when another block's auth replaced this provider's single
  // session credential with a different host (vcs:session-changed).
  const [sessionStale, setSessionStale] = useState(false)
  const authenticatedHostRef = useRef<string | undefined>(undefined)
  // A CLI OAuth sign-in (glab) is renewed from the CLI as it nears expiry. The
  // block warns once renewal fails (`cliRenewError`), or as for any other
  // credential when main cannot renew this one (`cliRenewUnsupported`).
  const [cliRenewError, setCliRenewError] = useState<string | null>(null)
  const [cliRenewUnsupported, setCliRenewUnsupported] = useState(false)
  const lastCliRenewKeyRef = useRef<string | null>(null)
  // Consecutive renewals that left no usable credential; each schedules a retry.
  const [cliRenewFailures, setCliRenewFailures] = useState(0)
  const [cliRenewRetryNonce, setCliRenewRetryNonce] = useState(0)
  // Set when a restored CLI sign-in was signed out because the CLI could not
  // renew it: the login to sign back in as once a renewal works again.
  const [cliRecoveryLogin, setCliRecoveryLogin] = useState<string | null>(null)
  // While a restored CLI sign-in is re-checked, its saved expiry is not shown.
  const [restoreCheckPending, setRestoreCheckPending] = useState(
    () =>
      restored !== undefined &&
      isCliRenewable(provider, restored.source ?? null, restored.meta, restored.tokenType),
  )
  // Set by reAuthenticate: focus re-detection stays off until detection is
  // re-armed explicitly (Check again, Retry, Reload, a host pick or a
  // provider switch). State, not a ref, because it gates focusRedetectArmed.
  const [redetectSuppressed, setRedetectSuppressed] = useState(false)
  const detectionAttemptedRef = useRef(restored !== undefined)
  // Bumped to invalidate in-flight detection loops; checked after every await.
  const detectionRunRef = useRef(0)

  // ---------------------------------------------------------------------------
  // Host selection (GitLab can be logged into several instances via glab;
  // GitHub into github.com and Enterprise hosts via gh). When the author
  // pinned a `host`, there is nothing to enumerate and we are "ready" immediately.
  // ---------------------------------------------------------------------------
  const hostSelectable = Boolean(provider.supportsHostSelection && !host)
  // Without enumeration the host list is just the pinned host, derived below.
  const hostsEnumerable = hostSelectable && Boolean(provider.channels.enumerateHosts)
  const [enumeratedHosts, setEnumeratedHosts] = useState<GitHostEntry[]>([])
  const availableHosts = useMemo<GitHostEntry[]>(() => {
    if (hostsEnumerable) return enumeratedHosts
    return host ? [{ host, sources: [], hasCredential: false }] : []
  }, [hostsEnumerable, enumeratedHosts, host])
  const [selectedHost, setSelectedHost] = useState<string>(
    host ??
      (restored?.provider === provider.id && !restored.instanceUrl
        ? restored.host
        : provider.defaultHost),
  )
  // A provider switch must not carry the other provider's host (a GitLab host
  // would read as a GitHub Enterprise host) — reset it during render, before
  // anything derives from it, until enumeration picks the new provider's host.
  const [selectedHostProvider, setSelectedHostProvider] = useState(provider.id)
  if (selectedHostProvider !== provider.id) {
    setSelectedHostProvider(provider.id)
    setSelectedHost(host ?? provider.defaultHost)
  }
  // Hosts whose key icon was downgraded after a failed validation this
  // session (the dropdown must never contradict the warning chip).
  const [downgradedHosts, setDowngradedHosts] = useState<ReadonlySet<string>>(new Set())
  // Bumped to force the detection effect to re-run (host change / manual reload).
  const [detectionNonce, setDetectionNonce] = useState(0)
  // Bumped to force re-enumeration of glab hosts (manual "reload config").
  const [hostsReloadNonce, setHostsReloadNonce] = useState(0)
  // The enumeration whose host list is settled. Keyed to the provider and the
  // reload rather than a boolean so a GitHub→GitLab switch or a reload closes
  // the gate on the very render it happens: the enumerate and detection effects
  // run in the same flush, and a stale `true` would let detection run against
  // the gitlab.com default before the glab hosts (and the persisted pick) are
  // known.
  const hostsKey = `${provider.id}#${hostsReloadNonce}`
  const [hostsReadyFor, setHostsReadyFor] = useState<string | null>(null)
  const hostsReady = !hostsEnumerable || hostsReadyFor === hostsKey
  // True once the user explicitly picks a host, so a config reload preserves it
  // instead of snapping back to glab's default. A restored sign-in's host
  // counts as picked.
  const userPickedHostRef = useRef(restored !== undefined)

  // For block-based detection, track which block we're waiting for
  const [waitingForBlockId, setWaitingForBlockId] = useState<string | null>(null)
  // The rest of a detection walk paused on a {block} source that has not run:
  // the sources after it and the warnings collected before it. The block
  // watcher resumes the walk once that block has run.
  const pausedWalkRef = useRef<{ sources: GitCredentialSource[]; warnings: string[] } | null>(null)

  // PAT form state
  const [patToken, setPatToken] = useState("")
  const [showPatToken, setShowPatToken] = useState(false)
  // The current PAT submission. Each submit takes the next number and
  // clearDetectionState (a provider switch, Re-authenticate, a host pick,
  // Reload, Retry) bumps it, so a validation still in flight when the card
  // was reset neither signs the card in nor publishes outputs for the
  // provider or host the card has moved away from.
  const patSubmitRef = useRef(0)

  // GitLab self-hosted instance URL, seeded from the prop and editable in the
  // PAT form. Only meaningful for the GitLab provider; sent with the token so
  // validation/detection targets the right instance (empty → gitlab.com).
  const [gitlabInstanceUrl, setGitlabInstanceUrl] = useState(
    restored ? restored.instanceUrl : (instanceUrl ?? ""),
  )
  // Bumped when "Other instance…" is picked; the block focuses the
  // instance-URL field on each bump.
  const [instanceFieldFocusNonce, setInstanceFieldFocusNonce] = useState(0)

  // The instance URL to send over IPC: only for GitLab, and only when non-empty
  // (so GitHub and the gitlab.com default both send nothing).
  const instanceUrlForIpc =
    provider.supportsManualInstance && gitlabInstanceUrl.trim()
      ? gitlabInstanceUrl.trim()
      : undefined

  // The host threaded into provider IPC calls. Held in a ref so the credential
  // callbacks don't need it as a dependency (which would churn the detect loop).
  // A manually-entered instance URL wins over the picked/authored host (matching
  // the backend's `instanceUrl ?? host` rule), so the session GITLAB_HOST and the
  // success banner agree with the instance the token was validated against.
  const effectiveHost = provider.supportsHostSelection
    ? ((instanceUrlForIpc ? hostFromInstanceUrl(instanceUrlForIpc) : undefined) ??
      host ??
      selectedHost)
    : undefined
  const effectiveHostRef = useRef<string | undefined>(effectiveHost)
  useLayoutEffect(() => {
    effectiveHostRef.current = effectiveHost
  }, [effectiveHost])

  // OAuth state
  const [oauthUserCode, setOauthUserCode] = useState<string | null>(null)
  const [oauthVerificationUri, setOauthVerificationUri] = useState<string | null>(null)
  // The current device flow. Each startOAuth takes the next number; cancel,
  // reset, re-detection and unmount bump it. Every continuation of a flow
  // (the oauth-start reply, each poll reply, each scheduled poll) re-checks
  // its number, so a poll in flight when its flow ended can never resume or
  // publish.
  const oauthFlowRef = useRef(0)
  const oauthPollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // The author-supplied client ID for the active GitHub host (GitHub OAuth
  // only). Undefined on github.com means main uses its default Gruntwork app —
  // the renderer never holds that constant. Undefined on an enterprise host
  // means OAuth is unavailable there (main has no default for it).
  const oauthHost = effectiveHost ?? provider.defaultHost
  const effectiveClientId =
    provider.id === "github"
      ? resolveGitHubOAuthClientId(oauthClientId, authoredHost, oauthHost)
      : undefined
  const isEnterpriseOAuthHost = provider.id === "github" && isGitHubEnterpriseHost(oauthHost)
  // The custom-app warning offers "use the default app", which only exists on
  // github.com; an enterprise host always uses the author's own app.
  const isCustomClientId = Boolean(effectiveClientId) && !isEnterpriseOAuthHost

  // Whether to warn about a missing required scope. Only warns when the token's
  // scopes are actually known (an unknown/empty list means we can't claim a
  // scope is missing) and none of the acceptable scopes are present. Acceptable
  // scopes default to [requiredScope], but a provider can list several when more
  // than one grants the needed access (e.g. GitLab's `api` ⊇ `write_repository`).
  // The warning's copy lives in the provider config
  // (`provider.success.scopeWarningDetail`) and is rendered by AuthSuccess.
  const shouldWarnMissingScope = useCallback(
    (scopes: string[] | undefined): boolean => warnsMissingScope(provider, scopes),
    [provider],
  )

  // Helper to check for credentials from block outputs. A referenced GitAuth
  // block (marked __AUTHENTICATED) is metadata-only — its credential
  // lives in the session env and is resolved MAIN-SIDE via the validate
  // channels' useSessionToken mode.
  const getBlockCredentials = useCallback(
    (
      blockId: string,
    ): { found: boolean; token?: string; isGitAuthBlock?: boolean; error?: string } => {
      const normalizedId = normalizeBlockId(blockId)
      const values = blockOutputs[normalizedId]?.values

      if (!values) {
        return {
          found: false,
          error: `Block "${blockId}" has not been executed yet or has no outputs`,
        }
      }

      // The script may have marked the token sensitive; GitAuth needs its real value
      const outputs: Partial<Record<string, string>> = revealOutputs(values)
      const isGitAuthBlock = outputs.__AUTHENTICATED === "true"
      const token =
        outputs[provider.env.tokenVar] ||
        provider.env.altTokenVars.map((v) => outputs[v]).find(Boolean)
      if (!token) {
        if (isGitAuthBlock) {
          // The referenced GitAuth block authenticated; its token is in the
          // session env (main-side), not in outputs.
          return { found: true, isGitAuthBlock: true }
        }
        const names = [provider.env.tokenVar, ...provider.env.altTokenVars].join(" or ")
        return { found: false, error: `Block "${blockId}" did not output ${names}` }
      }

      return { found: true, token, isGitAuthBlock }
    },
    [blockOutputs, provider],
  )

  // Whether a {block} source should still be waited on. getBlockCredentials'
  // `found: false` conflates "never ran" with "ran, but left no token", so
  // this looks at the outputs directly: no outputs at all means the block has
  // not run. A GitAuth block's pre-auth placeholder also counts as not run —
  // switching its provider (or re-authenticating) registers just
  // GIT_PROVIDER, and a block chained off it must keep waiting for the real
  // auth rather than fall through to later sources.
  const blockPending = useCallback(
    (blockId: string): boolean => {
      const values = blockOutputs[normalizeBlockId(blockId)]?.values
      if (values === undefined) return true
      const outputs: Partial<Record<string, string>> = revealOutputs(values)
      const hasToken = [provider.env.tokenVar, ...provider.env.altTokenVars].some((v) =>
        Boolean(outputs[v]),
      )
      return outputs.GIT_PROVIDER !== undefined && outputs.__AUTHENTICATED !== "true" && !hasToken
    },
    [blockOutputs, provider],
  )

  // Register credentials as BLOCK OUTPUTS only (main writes the session
  // env during validation). Used by the PAT path and the non-GitAuth
  // {block:'id'} path, where the renderer legitimately holds the token.
  // GIT_PROVIDER lets a downstream PR/MR block derive its channel;
  // __AUTHENTICATED is the session-env chaining marker. The token is a
  // sensitive output, whatever it came from (including a block that marked it
  // `sensitive:`), so a template that shows it shows <redacted>. Its readers
  // (gitAuthId/githubAuthId, a {block} source) reveal the real value.
  const registerCredentials = useCallback(
    (token: string, user: GitUserInfo): void => {
      registerOutputs(id, {
        [provider.env.tokenVar]: sensitiveOutput(token),
        [provider.env.userVar]: user.login,
        [provider.env.hostVar]: effectiveHostRef.current ?? provider.defaultHost,
        GIT_PROVIDER: provider.id,
        __AUTHENTICATED: "true",
      })
    },
    [id, provider, registerOutputs],
  )

  // Metadata-only output registration for the env/cli/oauth/session-chained
  // paths — no raw token ever enters block outputs for these.
  const registerMetadataOutputs = useCallback(
    (user?: GitUserInfo): void => {
      registerOutputs(id, {
        ...(user ? { [provider.env.userVar]: user.login } : {}),
        [provider.env.hostVar]: effectiveHostRef.current ?? provider.defaultHost,
        GIT_PROVIDER: provider.id,
        __AUTHENTICATED: "true",
      })
    },
    [id, provider, registerOutputs],
  )

  // Clear this block's registered outputs. When the user explicitly switches
  // providers, pass `retainProvider` so the new provider's id is written
  // immediately — downstream blocks (e.g. GitPullRequest) need GIT_PROVIDER
  // to derive the right channel even before authentication completes.
  const clearRegisteredOutputs = useCallback(
    (retainProvider?: string) => {
      registerOutputs(id, retainProvider ? { GIT_PROVIDER: retainProvider } : {})
    },
    [id, registerOutputs],
  )

  // The host an unreachable card should name: the effective (picked/pinned/
  // entered) host. A backend-reported host wins.
  const unreachableHost = useCallback(
    (reportedHost?: string): string => {
      return reportedHost ?? effectiveHostRef.current ?? provider.defaultHost
    },
    [provider],
  )

  const markUnreachable = useCallback(
    (errorKind: GitErrorKind, reportedHost?: string, coldReadOk?: boolean) => {
      setUnreachableInfo({ errorKind, host: unreachableHost(reportedHost), coldReadOk })
    },
    [unreachableHost],
  )

  // Publish what a validated credential reported to the success card. Shared
  // by every success path (detection, PAT, OAuth) so none of them can drop a
  // field the others show; each field is set outright, so the card reflects
  // exactly this credential.
  const applyCredentialDetails = useCallback(
    (details: CredentialDetails) => {
      const scopes = details.scopes && details.scopes.length > 0 ? details.scopes : null
      setDetectedScopes(scopes)
      setExpiresAt(details.expiresAt)
      setMissingScope(shouldWarnMissingScope(details.scopes))
      setDetectedTokenType(details.tokenType ?? null)
      setSuccessMeta(details.meta ?? null)
      setDivergenceHint(details.divergenceHint ?? null)
      setSessionEnvWarning(details.sessionEnvWarning ?? null)
    },
    [shouldWarnMissingScope],
  )

  // Shared success epilogue — every detection source ends a successful
  // detection the same way, and it is the only place detection publishes
  // outputs, so a caller that has checked its run is still current can't
  // publish for a stale one. Outputs are metadata-only, but WITH the user var:
  // downstream blocks read GITHUB_USER/GITLAB_USER regardless of credential
  // source. `token` is for a {block} source whose block output a raw token:
  // the renderer already holds it, so it is published like a PAT.
  const finishAuthenticated = useCallback(
    (
      src: GitDetectionSource,
      user: GitUserInfo,
      details: CredentialDetails,
      opts?: { token?: string | undefined },
    ) => {
      setDetectionSource(src)
      setAuthStatus("authenticated")
      setUserInfo(user)
      applyCredentialDetails(details)
      setDetectionStatus("done")
      if (opts?.token) {
        registerCredentials(opts.token, user)
      } else {
        registerMetadataOutputs(user)
      }
    },
    [applyCredentialDetails, registerCredentials, registerMetadataOutputs],
  )

  // Validate a token via the provider's API. `registerSession` makes MAIN
  // write the session env on success (the PAT and block paths);
  // `useSessionToken` validates the provider's session credential instead of
  // sending one (the GitAuth-block chaining mode — no token crosses IPC).
  const validateToken = useCallback(
    async (
      token: string | undefined,
      opts?: { registerSession?: boolean; useSessionToken?: boolean },
    ): Promise<{
      valid: boolean
      user?: GitUserInfo | undefined
      scopes?: string[] | undefined
      expiresAt?: string | undefined
      tokenType?: GitTokenType | undefined
      error?: string | undefined
      errorKind?: GitErrorKind | undefined
      coldReadOk?: boolean | undefined
      validatedVia?: "direct" | "cli" | undefined
      sessionEnvWarning?: string | undefined
    }> => {
      try {
        // A manually-entered instance URL takes precedence over the picked host.
        const data = await api.invoke(provider.channels.validate, {
          ...(token !== undefined ? { token } : {}),
          ...(opts?.registerSession ? { registerSession: true } : {}),
          ...(opts?.useSessionToken ? { useSessionToken: true } : {}),
          ...(instanceUrlForIpc
            ? { instanceUrl: instanceUrlForIpc }
            : omitUndefined({ host: effectiveHostRef.current })),
        })
        return {
          valid: data.valid,
          user: data.user as GitUserInfo | undefined,
          scopes: data.scopes,
          expiresAt: data.expiresAt,
          tokenType: data.tokenType as GitTokenType | undefined,
          error: data.error,
          errorKind: data.errorKind as GitErrorKind | undefined,
          coldReadOk: data.coldReadOk,
          validatedVia: data.validatedVia,
          sessionEnvWarning: data.sessionEnvWarning,
        }
      } catch (error) {
        return {
          valid: false,
          error: error instanceof Error ? error.message : "Failed to validate token",
        }
      }
    },
    [api, provider, instanceUrlForIpc],
  )

  // Try to detect credentials from environment variables
  const tryEnvCredentials = useCallback(
    async (options?: {
      prefix?: string | undefined
    }): Promise<{
      success: boolean
      user?: GitUserInfo | undefined
      scopes?: string[] | undefined
      expiresAt?: string | undefined
      tokenType?: GitTokenType | undefined
      error?: string | undefined
      foundButInvalid?: boolean | undefined
      warning?: string | undefined
      envVar?: string | undefined
      divergenceHint?: string | undefined
      validatedVia?: "direct" | "cli" | undefined
      sessionEnvWarning?: string | undefined
      unreachable?:
        | { errorKind: GitErrorKind; host?: string | undefined; coldReadOk?: boolean | undefined }
        | undefined
    }> => {
      try {
        const data = (await api.invoke(provider.channels.envCredentials, {
          prefix: options?.prefix || "",
          ...(instanceUrlForIpc
            ? { instanceUrl: instanceUrlForIpc }
            : omitUndefined({ host: effectiveHostRef.current })),
        })) as unknown as GitCliCredentialsResponse

        if (!data.found) {
          return { success: false, error: data.error }
        }

        if (data.outcome === "unreachable" && data.errorKind) {
          return {
            success: false,
            error: data.error,
            unreachable: {
              errorKind: data.errorKind,
              host: data.host,
              coldReadOk: data.coldReadOk,
            },
          }
        }

        if (!data.valid) {
          // Token was found but is invalid. `warning` carries main's exact chip
          // copy ("<VAR> is not valid for <host>" — never "expired").
          return {
            success: false,
            error: data.error,
            foundButInvalid: true,
            warning: data.warning,
            envVar: data.envVar,
          }
        }

        return {
          success: true,
          user: data.user as GitUserInfo | undefined,
          scopes: data.scopes,
          expiresAt: data.expiresAt,
          tokenType: data.tokenType as GitTokenType | undefined,
          divergenceHint: data.divergenceHint,
          envVar: data.envVar,
          validatedVia: data.validatedVia,
          sessionEnvWarning: data.sessionEnvWarning,
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to check env credentials",
        }
      }
    },
    [api, provider, instanceUrlForIpc],
  )

  // Try to detect credentials from the provider's CLI
  const tryCliCredentials = useCallback(async (): Promise<{
    success: boolean
    user?: GitUserInfo | undefined
    scopes?: string[] | undefined
    expiresAt?: string | undefined
    tokenType?: GitTokenType | undefined
    error?: string | undefined
    foundButInvalid?: boolean | undefined
    warning?: string | undefined
    hint?: string | undefined
    host?: string | undefined
    source?: "env" | "cli" | "config" | undefined
    validatedVia?: "direct" | "cli" | undefined
    sessionEnvWarning?: string | undefined
    unreachable?:
      | { errorKind: GitErrorKind; host?: string | undefined; coldReadOk?: boolean | undefined }
      | undefined
  }> => {
    try {
      const data = (await api.invoke(
        provider.channels.cliCredentials,
        instanceUrlForIpc
          ? { instanceUrl: instanceUrlForIpc }
          : omitUndefined({ host: effectiveHostRef.current }),
      )) as unknown as GitCliCredentialsResponse

      if (data.outcome === "unreachable" && data.errorKind) {
        return {
          success: false,
          error: data.error,
          host: data.host,
          unreachable: { errorKind: data.errorKind, host: data.host, coldReadOk: data.coldReadOk },
        }
      }

      if (!isCliAuthFound(data)) {
        // A token WAS found but did not validate (expired OAuth token, wrong
        // host, etc.). Main classifies this authoritatively as outcome
        // 'invalid' (found + !valid); trust that signal rather than re-deriving
        // it from HTTP status codes or error-string matching (a GitLab 401 body
        // reads "401 Unauthorized", not "invalid"/"expired"). Mirrors the env
        // path, which keys off the same outcome.
        const foundButInvalid = data.outcome === "invalid"
        return {
          success: false,
          error: data.error,
          foundButInvalid,
          warning: data.warning,
          hint: data.hint,
          host: data.host,
        }
      }

      return {
        success: true,
        user: data.user,
        scopes: data.scopes,
        expiresAt: data.expiresAt,
        tokenType: data.tokenType,
        host: data.host,
        source: data.source,
        validatedVia: data.validatedVia,
        sessionEnvWarning: data.sessionEnvWarning,
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to check CLI credentials",
      }
    }
  }, [api, provider, instanceUrlForIpc])

  // Try to detect credentials from block outputs (block-chaining):
  // a referenced GitAuth block resolves against the SESSION env in main
  // (useSessionToken mode — no token crosses IPC); any other block's
  // renderer-held output value flows as today, with main writing the session.
  // Publishes nothing: the caller does, via finishAuthenticated, once it has
  // checked the detection run survived the validation await.
  const tryBlockCredentials = useCallback(
    async (
      blockId: string,
    ): Promise<{
      success: boolean
      user?: GitUserInfo | undefined
      token?: string | undefined
      scopes?: string[] | undefined
      tokenType?: GitTokenType | undefined
      validatedVia?: "direct" | "cli" | undefined
      error?: string | undefined
      sessionEnvWarning?: string | undefined
      unreachable?: { errorKind: GitErrorKind; coldReadOk?: boolean | undefined } | undefined
    }> => {
      const result = getBlockCredentials(blockId)

      if (!result.found) {
        return { success: false, error: result.error || "Could not read token from block" }
      }

      const useSessionToken = result.token === undefined && result.isGitAuthBlock === true
      const validation = useSessionToken
        ? await validateToken(undefined, { useSessionToken: true })
        : await validateToken(result.token, { registerSession: true })

      if (!validation.valid || !validation.user) {
        // Transport failure: the block's token was not consumed/judged.
        if (validation.errorKind) {
          return {
            success: false,
            error: validation.error,
            unreachable: { errorKind: validation.errorKind, coldReadOk: validation.coldReadOk },
          }
        }
        return { success: false, error: validation.error || "Block token is invalid" }
      }

      return {
        success: true,
        user: validation.user,
        // Absent on the session-chained path, whose outputs stay metadata-only.
        token: result.token,
        scopes: validation.scopes,
        tokenType: validation.tokenType,
        validatedVia: validation.validatedVia,
        sessionEnvWarning: validation.sessionEnvWarning,
      }
    },
    [getBlockCredentials, validateToken],
  )

  // Discover which hosts the user is logged into via glab/gh, to drive the
  // host picker. Skipped when the author pinned a `host`. Re-runs on a manual
  // config reload (hostsReloadNonce).
  useEffect(() => {
    const channel = provider.channels.enumerateHosts
    if (!hostSelectable || !channel || !sessionReady) return

    let cancelled = false
    void (async () => {
      try {
        const data = await api.invoke(channel, {})
        if (cancelled) return
        // the enumerate result is the annotated merged union (objects);
        // membership checks compare against hosts.map(h => h.host).
        const enumerated = (data.hosts ?? []) as GitHostEntry[]
        // A restored sign-in's host stays pickable even when nothing else
        // names it any more, while the block shows that sign-in's provider.
        const restoredHost =
          restored?.provider === provider.id && !restored.instanceUrl ? restored.host : undefined
        const hosts =
          restoredHost && !enumerated.some((h) => h.host === restoredHost)
            ? [...enumerated, { host: restoredHost, sources: [], hasCredential: true }]
            : enumerated
        const hostNames = hosts.map((h) => h.host)
        setEnumeratedHosts(hosts)
        // Honor the default (persisted pick > env > CLI config > the
        // provider's SaaS host) on first load; preserve a user's explicit
        // pick (if still present) across a config reload.
        setSelectedHost((prev) =>
          userPickedHostRef.current && hostNames.includes(prev)
            ? prev
            : data.defaultHost || hostNames[0] || provider.defaultHost,
        )
      } catch {
        if (!cancelled) {
          setEnumeratedHosts([])
          setSelectedHost(provider.defaultHost)
        }
      } finally {
        if (!cancelled) setHostsReadyFor(hostsKey)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [api, hostSelectable, provider, sessionReady, hostsKey, restored])

  // Walk the detection sources in order, stopping at the first success. A
  // {block} source whose block has not run yet pauses the walk (the author's
  // order is the priority order); one that ran without a usable token falls
  // through to the next source. `runId` is the detection run the walk belongs
  // to: every await re-checks it before touching state, so a provider switch,
  // host change or reload drops the walk, and the walk then returns null.
  //
  // Returns where the walk ended for applyDetectionOutcome to write. The CLI
  // hint and host downgrades are set as the walk passes them, so they show
  // while later sources are still being tried.
  const trySourcesInOrder = useCallback(
    async (
      sources: GitCredentialSource[],
      runId: number,
      priorWarnings: string[] = [],
    ): Promise<DetectionOutcome | null> => {
      const cancelled = () => detectionRunRef.current !== runId
      const warnings = [...priorWarnings]

      // 'unreachable' stops the chain WITHOUT consuming later sources: every
      // one of them would hit the same wall. Warnings accumulated from earlier
      // (genuinely invalid) sources are preserved.
      const unreachable = (info: {
        errorKind: GitErrorKind
        host?: string | undefined
        coldReadOk?: boolean | undefined
      }): DetectionOutcome => ({ kind: "unreachable", ...info, warnings })

      for (let i = 0; i < sources.length; i++) {
        const source = sources[i]
        // Check for 'env' (standard env vars) or { env: { prefix: 'PREFIX_' } }
        // (prefixed env vars) — the same channel, differing only in the prefix
        if (source === "env" || (typeof source === "object" && "env" in source)) {
          const prefix = source === "env" ? undefined : (source.env as { prefix?: string })?.prefix
          const result = await tryEnvCredentials({ prefix })
          if (cancelled()) return null
          if (result.unreachable) {
            return unreachable(result.unreachable)
          }
          if (result.success && result.user) {
            return {
              kind: "detected",
              source: "env",
              user: result.user,
              details: {
                scopes: result.scopes,
                expiresAt: result.expiresAt,
                tokenType: result.tokenType,
                divergenceHint: result.divergenceHint,
                sessionEnvWarning: result.sessionEnvWarning,
                meta: { source: "env", envVar: result.envVar, validatedVia: result.validatedVia },
              },
            }
          }
          if (result.foundButInvalid) {
            // env-chip copy: "<VAR> is not valid for <host>" — never
            // "expired" (a 401 can't distinguish expired from wrong-host).
            // Main supplies the exact copy; the construction is the fallback.
            warnings.push(
              result.warning ??
                `${result.envVar ?? `${prefix ?? ""}${provider.env.tokenVar}`} is not valid for ${unreachableHost()}`,
            )
          }
        }
        // Check for 'cli' - provider CLI
        else if (source === "cli") {
          const result = await tryCliCredentials()
          if (cancelled()) return null
          if (result.unreachable) {
            return unreachable(result.unreachable)
          }
          if (result.hint) {
            // Informational manual-UI hint (e.g. the glab keyring contracts)
            // — distinct from a warning chip by design. Downgrades the
            // host's key icon (the credential exists but is unreadable).
            setDetectionHint(result.hint)
            const downgraded = unreachableHost(result.host)
            setDowngradedHosts((prev) => new Set(prev).add(downgraded))
          }
          if (result.success && result.user) {
            return {
              kind: "detected",
              source: "cli",
              user: result.user,
              details: {
                scopes: result.scopes,
                expiresAt: result.expiresAt,
                tokenType: result.tokenType,
                sessionEnvWarning: result.sessionEnvWarning,
                meta: { source: result.source ?? "cli", validatedVia: result.validatedVia },
              },
            }
          }
          if (result.foundButInvalid) {
            const where = result.host ? ` for ${result.host}` : ""
            warnings.push(
              result.warning ?? `${provider.cli.label} token${where} is invalid or expired`,
            )
            // downgrade the picked host's key icon for the rest of the
            // session so the dropdown never contradicts the warning chip.
            const downgraded = unreachableHost(result.host)
            setDowngradedHosts((prev) => new Set(prev).add(downgraded))
          }
        }
        // Check for { block: 'id' } - block outputs
        else if (typeof source === "object" && "block" in source) {
          const result = await tryBlockCredentials(source.block)
          if (cancelled()) return null
          if (result.unreachable) {
            return unreachable(result.unreachable)
          }
          if (result.success && result.user) {
            return {
              kind: "detected",
              source: "block",
              user: result.user,
              details: blockCredentialDetails(result),
              token: result.token,
            }
          }
          // If the block hasn't run yet, wait for it before trying the
          // lower-priority sources after it.
          if (blockPending(source.block)) {
            return {
              kind: "waiting",
              blockId: source.block,
              remaining: sources.slice(i + 1),
              warnings,
            }
          }
          // The block ran but left no usable token — fall through.
        }
      }

      return { kind: "done", warnings }
    },
    [
      provider,
      unreachableHost,
      tryEnvCredentials,
      tryCliCredentials,
      tryBlockCredentials,
      blockPending,
    ],
  )

  // Write where a detection walk ended, unless a provider switch, host change
  // or reload started a new run since the walk began.
  const applyDetectionOutcome = useCallback(
    (outcome: DetectionOutcome | null, runId: number) => {
      if (outcome === null || detectionRunRef.current !== runId) return
      switch (outcome.kind) {
        case "detected":
          finishAuthenticated(outcome.source, outcome.user, outcome.details, {
            token: outcome.token,
          })
          return
        case "unreachable":
          // Detection still ends 'done' so the manual UI renders beneath the
          // error card.
          markUnreachable(outcome.errorKind, outcome.host, outcome.coldReadOk)
          if (outcome.warnings.length > 0) {
            setDetectionWarning(outcome.warnings.join("; "))
          }
          setDetectionStatus("done")
          return
        case "waiting":
          // Stash the rest of the walk, with the warnings so far, for the block
          // watcher to resume. detectionStatus stays 'pending' until then.
          pausedWalkRef.current = { sources: outcome.remaining, warnings: outcome.warnings }
          setWaitingForBlockId(outcome.blockId)
          return
        case "done":
          // Nothing found; show any warnings from invalid credentials.
          if (outcome.warnings.length > 0) {
            setDetectionWarning(outcome.warnings.join("; "))
          }
          setDetectionStatus("done")
      }
    },
    [markUnreachable, finishAuthenticated],
  )

  // Run credential detection when session is ready
  useEffect(() => {
    // Skip if detection is disabled or already attempted
    if (detectCredentials === false || detectionAttemptedRef.current) {
      return
    }

    // Wait for session to be ready before making API calls
    if (!sessionReady) {
      return
    }

    // Wait until the available hosts are known so detection targets the right
    // GitLab instance instead of the gitlab.com default.
    if (!hostsReady) {
      return
    }

    detectionAttemptedRef.current = true

    const runId = detectionRunRef.current
    void trySourcesInOrder(detectCredentials, runId).then((outcome) =>
      applyDetectionOutcome(outcome, runId),
    )
  }, [
    detectCredentials,
    sessionReady,
    hostsReady,
    detectionNonce,
    trySourcesInOrder,
    applyDetectionOutcome,
  ])

  // Probe CLI install state (vcs:cli-status) once detection settles — drives
  // the hint copy and the Windows schannel suggestion. Runs on SUCCESS
  // too: the schannel suggestion lives on the success card, and zero-click
  // detection is its primary path (main caches the probe, so this is cheap).
  // Advisory: failures leave the hint generic.
  useEffect(() => {
    if (detectionStatus !== "done") return
    let cancelled = false
    void (async () => {
      try {
        const status = await api.invoke("vcs:cli-status")
        if (!cancelled) setCliStatus(status as VcsCliStatusResult)
      } catch {
        /* hint copy is enrichment */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [api, detectionStatus])

  // Resume detection once the block it paused on has run: the walk picks up
  // at that block's source, so its token (or its lack of one, which falls
  // through to the sources after it) is handled exactly as in the walk.
  useEffect(() => {
    if (!waitingForBlockId || authStatus === "authenticated") {
      return
    }

    if (blockPending(waitingForBlockId)) {
      return // Still waiting
    }

    // Take the paused walk exactly once: blockOutputs changes whenever any
    // block registers outputs, and a re-run of this effect while the block's
    // token is being validated must not resume it a second time.
    const paused = pausedWalkRef.current
    if (!paused) {
      return
    }
    pausedWalkRef.current = null

    const runId = detectionRunRef.current
    void trySourcesInOrder(
      [{ block: waitingForBlockId }, ...paused.sources],
      runId,
      paused.warnings,
    ).then((outcome) => applyDetectionOutcome(outcome, runId))
  }, [waitingForBlockId, authStatus, blockPending, trySourcesInOrder, applyDetectionOutcome])

  // Handle PAT submission
  const handlePatSubmit = useCallback(async () => {
    if (!patToken) {
      setErrorMessage("Personal Access Token is required")
      return
    }

    const submit = ++patSubmitRef.current
    setAuthStatus("authenticating")
    setErrorMessage(null)
    setUnreachableInfo(null)

    // registerSession makes MAIN write the session env; the PAT transits
    // renderer→main once.
    const validation = await validateToken(patToken, { registerSession: true })

    // The card was reset (e.g. a provider switch) while main validated.
    if (patSubmitRef.current !== submit) return

    if (!validation.valid || !validation.user) {
      // Transport failure: never report the token as invalid — render
      // the TLS/server-cert/network card instead of an auth failure.
      if (validation.errorKind) {
        markUnreachable(validation.errorKind, undefined, validation.coldReadOk)
        setAuthStatus("pending")
        return
      }
      setAuthStatus("failed")
      setErrorMessage(validation.error || "Invalid token")
      return
    }

    registerCredentials(patToken, validation.user)
    setAuthStatus("authenticated")
    setUserInfo(validation.user)
    // Scopes come back for GitHub classic PATs (the X-OAuth-Scopes header);
    // fine-grained PATs and GitLab tokens may report none.
    applyCredentialDetails({
      scopes: validation.scopes,
      expiresAt: validation.expiresAt,
      tokenType: validation.tokenType,
      sessionEnvWarning: validation.sessionEnvWarning,
      meta: validation.validatedVia ? { validatedVia: validation.validatedVia } : null,
    })
  }, [patToken, applyCredentialDetails, validateToken, registerCredentials, markUnreachable])

  // End the current device flow: bump the flow number so every continuation
  // of it stops, and drop its scheduled poll. Shared by cancel, reset,
  // re-detection and unmount.
  const stopOAuthPolling = useCallback(() => {
    oauthFlowRef.current += 1
    if (oauthPollTimeoutRef.current) {
      clearTimeout(oauthPollTimeoutRef.current)
      oauthPollTimeoutRef.current = null
    }
  }, [])

  // Poll for OAuth completion until the device code expires. GitHub reports
  // `expired_token` itself once it lapses; the deadline is only a backstop.
  // `flow` is the device flow this loop belongs to; once it is no longer the
  // current one the loop stops without touching state or outputs.
  const pollOAuthCompletion = useCallback(
    async (
      flow: number,
      deviceCode: string,
      interval: number = 5,
      expiresIn: number = DEFAULT_OAUTH_EXPIRES_IN,
    ) => {
      const deadline = Date.now() + expiresIn * 1000
      let currentInterval = Math.max(interval, 5) * 1000 // GitHub requires at least 5 seconds
      const stale = () => oauthFlowRef.current !== flow

      const poll = async () => {
        if (stale()) return

        try {
          const data = await api.invoke("github:oauth-poll", {
            ...(effectiveClientId ? { clientId: effectiveClientId } : {}),
            deviceCode,
            host: oauthHost,
          })

          if (stale()) return

          if (data.status === "pending") {
            if (Date.now() >= deadline) {
              setAuthStatus("failed")
              setErrorMessage(OAUTH_CODE_EXPIRED_MESSAGE)
              return
            }
            // slow_down (RFC 8628 §3.5): add 5 seconds, or wait GitHub's new
            // interval if that is longer, for this and every later poll.
            if (data.slowDown) {
              currentInterval = Math.max(currentInterval + 5000, (data.interval ?? 0) * 1000)
            }
            oauthPollTimeoutRef.current = setTimeout(() => {
              void poll()
            }, currentInterval)
          } else if (data.status === "complete") {
            // Success! The completion is METADATA-ONLY: main already wrote
            // the session env; the token never reaches the renderer.
            const user = data.user as unknown as GitUserInfo
            registerMetadataOutputs(user)
            setAuthStatus("authenticated")
            setUserInfo(user)
            applyCredentialDetails({
              scopes: data.scopes,
              expiresAt: data.expiresAt,
              tokenType: data.tokenType as GitTokenType | undefined,
              sessionEnvWarning: data.sessionEnvWarning,
            })
          } else if (data.status === "expired") {
            setAuthStatus("failed")
            setErrorMessage(OAUTH_CODE_EXPIRED_MESSAGE)
          } else {
            // Denied, or another error main reported
            setAuthStatus("failed")
            setErrorMessage(data.error || "Authorization failed")
          }
        } catch (error) {
          if (stale()) return
          setAuthStatus("failed")
          setErrorMessage(
            error instanceof Error ? error.message : "Failed to check authorization status",
          )
        }
      }

      void poll()
    },
    [api, effectiveClientId, oauthHost, registerMetadataOutputs, applyCredentialDetails],
  )

  // Start OAuth device flow
  const startOAuth = useCallback(async () => {
    // A new flow supersedes any earlier one, even a poll still in flight.
    stopOAuthPolling()
    const flow = oauthFlowRef.current
    setAuthStatus("authenticating")
    setErrorMessage(null)

    try {
      const data = await api.invoke("github:oauth-start", {
        ...(effectiveClientId ? { clientId: effectiveClientId } : {}),
        scopes: oauthScopes,
        host: oauthHost,
      })

      // Cancelled (or reset) while GitHub issued the code.
      if (oauthFlowRef.current !== flow) return

      if (data.error) {
        setAuthStatus("failed")
        setErrorMessage(data.error)
        return
      }

      setOauthUserCode(data.userCode)
      setOauthVerificationUri(data.verificationUri)

      // Start polling for completion (use interval and expiry from GitHub,
      // default 5s and 15 minutes)
      // Note: We don't auto-open the browser - let user see the code first
      const pollInterval = data.interval || 5
      void pollOAuthCompletion(
        flow,
        data.deviceCode,
        pollInterval,
        data.expiresIn || DEFAULT_OAUTH_EXPIRES_IN,
      )
    } catch (error) {
      if (oauthFlowRef.current !== flow) return
      setAuthStatus("failed")
      setErrorMessage(error instanceof Error ? error.message : "Failed to start OAuth flow")
    }
  }, [api, effectiveClientId, oauthHost, oauthScopes, pollOAuthCompletion, stopOAuthPolling])

  // Cancel OAuth polling
  const cancelOAuth = useCallback(() => {
    stopOAuthPolling()
    setAuthStatus("pending")
    setOauthUserCode(null)
    setOauthVerificationUri(null)
  }, [stopOAuthPolling])

  // Cleanup on unmount: cancel any pending OAuth polling
  useEffect(() => stopOAuthPolling, [stopOAuthPolling])

  // Clear the credential-detection display state (status, user, source badges,
  // scopes, warnings, hints, success meta). Shared by resetAuth and the
  // redetect entry points so a new detection field only has to be cleared once.
  // It puts the card back to 'pending', so it also ends any sign-in still in
  // flight: the device flow (including a poll in flight) and a PAT validation.
  // Otherwise a result for the card's previous state (e.g. a PAT validated
  // against the host just switched away from) would still sign it in.
  const clearDetectionState = useCallback(() => {
    stopOAuthPolling()
    patSubmitRef.current += 1
    setOauthUserCode(null)
    setOauthVerificationUri(null)
    setAuthStatus("pending")
    setUserInfo(null)
    setDetectionSource(null)
    setDetectedScopes(null)
    setExpiresAt(undefined)
    setDetectedTokenType(null)
    setMissingScope(false)
    setDetectionWarning(null)
    setUnreachableInfo(null)
    setDetectionHint(null)
    setDivergenceHint(null)
    setSuccessMeta(null)
    setSessionStale(false)
    setSessionEnvWarning(null)
    setCliRenewError(null)
    setCliRenewUnsupported(false)
    setCliRenewFailures(0)
    setCliRecoveryLogin(null)
    setRestoreCheckPending(false)
    lastCliRenewKeyRef.current = null
  }, [stopOAuthPolling])

  // Reset the card to the sign-in form. Leaves the block's outputs alone:
  // a provider switch writes the new GIT_PROVIDER before calling this, and
  // reAuthenticate withdraws the old credential itself.
  const resetAuth = useCallback(() => {
    clearDetectionState()
    setErrorMessage(null)
    setPatToken("")
  }, [clearDetectionState])

  // "Re-authenticate" on the success card. The card going back to the form
  // takes the block's outputs with it (GIT_PROVIDER stays for downstream
  // PR/MR blocks), so an `*AuthId` step stays gated until the new sign-in
  // instead of running with the replaced credential. The session env keeps
  // the old token until the next sign-in replaces it; this does not clear it.
  // Focus re-detection stays off until the user asks for a check: it would
  // sign straight back in with the ambient env/CLI credential the user is
  // trying to replace, e.g. while they are away creating a new token.
  const reAuthenticate = useCallback(() => {
    clearRegisteredOutputs(provider.id)
    setRedetectSuppressed(true)
    resetAuth()
  }, [clearRegisteredOutputs, provider.id, resetAuth])

  // Reset detection so it re-runs for a freshly-selected provider. Setting
  // detectionStatus back to 'pending' (when detection is enabled) shows the
  // "Checking…" state instead of flashing the manual form, and clearing
  // detectionAttemptedRef lets the detection effect fire again. Every
  // explicit re-detection (beginRedetect) and a provider switch pass through
  // here, so this is also what re-arms focus re-detection after reAuthenticate.
  const resetDetectionState = useCallback(() => {
    detectionRunRef.current += 1 // invalidate any in-flight detection loop
    detectionAttemptedRef.current = false
    pausedWalkRef.current = null
    setWaitingForBlockId(null)
    setRedetectSuppressed(false)
    setDetectionStatus(detectCredentials === false ? "done" : "pending")
  }, [detectCredentials])

  // Clear transient auth/detection state and arm the detection effect to fire
  // again. Shared by host switching, the manual config reload and Retry.
  // Leaving an authenticated card also withdraws its outputs, as
  // reAuthenticate does (GIT_PROVIDER stays): e.g. a host pick that finds
  // nothing on the new host must not leave the old host's credential
  // published, and an `*AuthId` step must not run with it while "Checking…".
  const beginRedetect = useCallback(() => {
    if (authStatus === "authenticated") clearRegisteredOutputs(provider.id)
    clearDetectionState()
    resetDetectionState()
  }, [authStatus, clearRegisteredOutputs, provider.id, clearDetectionState, resetDetectionState])

  // Flush main's per-(binary,host) CLI read cache (invalidation) so an
  // explicit re-detection observes a terminal `gh auth switch`/`glab auth
  // login` immediately instead of after the 5-minute TTL. Fire-and-forget.
  const invalidateMainCache = useCallback(() => {
    void api.invoke("vcs:invalidate-cache").catch(() => {})
  }, [api])

  // The success card's "Apply" for the Windows schannel suggestion: main sets
  // git's http.sslBackend to schannel. Fire-and-forget, like the suggestion.
  const applySchannel = useCallback(() => {
    void api.invoke("vcs:apply-git-schannel").catch(() => {})
  }, [api])

  // Switch the selected host and re-detect against it. Compares with the
  // host the picker shows (effectiveHost), not the internal pick: once a
  // GitLab instance URL is entered the two differ, and picking the previously
  // picked host must still take effect.
  const changeHost = useCallback(
    (nextHost: string) => {
      if (nextHost === effectiveHostRef.current) return
      userPickedHostRef.current = true
      invalidateMainCache()
      // Persist the explicit pick (any source) so it survives restart.
      if (provider.channels.hostPicked) {
        void api.invoke(provider.channels.hostPicked, { host: nextHost }).catch(() => {})
      }
      // A pick supersedes an entered or prop-seeded instance URL, which would
      // otherwise keep overriding effectiveHost and every IPC call.
      setGitlabInstanceUrl("")
      setSelectedHost(nextHost)
      beginRedetect()
      setDetectionNonce((n) => n + 1)
    },
    [api, provider, beginRedetect, invalidateMainCache],
  )

  // HostSelect onChange wrapper: the "Other instance…" row uses a sentinel
  // value intercepted BEFORE changeHost. When authenticated it leaves the
  // success card (it is "Re-authenticate") so the PAT form, which
  // carries the instance-URL field, renders; either way that field is then
  // focused. It does NOT alter selectedHost or run detection; the controlled
  // select snaps back to its prior value on the next render.
  const handleHostSelect = useCallback(
    (value: string) => {
      if (value === OTHER_INSTANCE_SENTINEL && provider.supportsManualInstance) {
        // Only when authenticated: resetting a pending form would also wipe a
        // typed token and the current host's unreachable card.
        if (authStatus === "authenticated") reAuthenticate()
        setAuthMethod("pat")
        setInstanceFieldFocusNonce((n) => n + 1)
        return
      }
      changeHost(value)
    },
    [provider, authStatus, reAuthenticate, changeHost],
  )

  // Re-read glab's config (hosts may have changed after a `glab auth login`) and
  // re-run detection for the current host. Backs the "Reload" button.
  //
  // Bumps only hostsReloadNonce — NOT detectionNonce — which closes the hosts
  // gate (keyed to it) in the same batch as beginRedetect. Re-enumeration
  // reopens the gate,
  // and that transition (with detectionAttemptedRef already cleared by
  // beginRedetect) drives a single detection against the freshly-resolved
  // host. With the gate still open, any re-render before the enumerate
  // effect ran (beginRedetect's own state updates are one) would detect
  // against the *pre-reload* host and lock detectionAttemptedRef, so a
  // changed glab default would never be re-detected.
  const reloadDetection = useCallback(() => {
    // Reload re-enumerates, flushes the CLI token cache (via
    // vcs:invalidate-cache), resets the key-icon downgrades, and re-runs
    // trust install + detection.
    invalidateMainCache()
    setDowngradedHosts(new Set())
    beginRedetect()
    // A pinned host has nothing to re-enumerate and no gate to reopen.
    if (!hostsEnumerable) {
      setDetectionNonce((n) => n + 1)
      return
    }
    setHostsReloadNonce((n) => n + 1)
  }, [beginRedetect, invalidateMainCache, hostsEnumerable])

  // The unreachable card's Retry and the "Check again" control:
  // clears the card, flushes main's CLI cache, and re-runs detection. The
  // backend re-runs the cold-read trust refresh automatically on the next
  // TLS-classified failure, so a CA installed mid-session is picked up without
  // an app restart. Bumps detectionNonce directly (unlike reloadDetection's
  // hostsReady round-trip) so it works for host-less providers (GitHub) too.
  const retryUnreachable = useCallback(() => {
    invalidateMainCache()
    beginRedetect()
    setDetectionNonce((n) => n + 1)
  }, [beginRedetect, invalidateMainCache])

  // Track which host this block authenticated against, and watch for another
  // block replacing the provider's single session credential.
  if (authStatus !== "authenticated" && sessionStale) {
    setSessionStale(false)
  }
  useEffect(() => {
    authenticatedHostRef.current =
      authStatus === "authenticated"
        ? (effectiveHostRef.current ?? provider.defaultHost)
        : undefined
  }, [authStatus, provider])

  useEffect(() => {
    const unsubscribe = api.on("vcs:session-changed", (payload) => {
      if (payload.provider !== provider.id) return
      const myHost = authenticatedHostRef.current
      if (myHost && payload.host !== myHost) {
        setSessionStale(true)
      }
    })
    return unsubscribe
  }, [api, provider])

  // re-run detection automatically on window focus
  // while sitting IDLE in the manual UI — makes the terminal-`gh auth login`
  // flow genuinely zero-click. Debounced. Armed ONLY in 'pending': the OAuth
  // device flow guarantees a focus round-trip ('authenticating' — a redetect
  // would unmount the code panel mid-flow), and a redetect after 'failed'
  // would wipe the failure UI the user is reading. After an explicit
  // Re-authenticate, re-detection is user-initiated only (Check again, Retry,
  // Reload), as AwsAuth's and GoogleAuth's "Check again" always is.
  const focusRedetectArmed =
    detectCredentials !== false &&
    detectionStatus === "done" &&
    authStatus === "pending" &&
    !redetectSuppressed
  useEffect(() => {
    if (!focusRedetectArmed) return
    let lastRun = 0
    const onFocus = () => {
      const now = Date.now()
      if (now - lastRun < 2_000) return
      lastRun = now
      retryUnreachable()
    }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [focusRedetectArmed, retryUnreachable])

  // Renewing a CLI OAuth sign-in. glab's OAuth tokens live two hours and glab
  // replaces its token when it refreshes, which revokes the copy this block
  // put in the session; main re-reads glab's token and swaps it in.
  const expiry = useCredentialExpiry(authStatus === "authenticated" ? expiresAt : undefined)
  const cliRenewable =
    authStatus === "authenticated" &&
    !cliRenewUnsupported &&
    isCliRenewable(provider, detectionSource, successMeta, detectedTokenType)

  const requestCliRenewal = useCallback(async () => {
    const channel = provider.channels.refreshCliCredential
    if (!channel) return undefined
    return api.invoke(
      channel,
      instanceUrlForIpc
        ? { instanceUrl: instanceUrlForIpc }
        : omitUndefined({ host: effectiveHostRef.current }),
    )
  }, [api, provider, instanceUrlForIpc])

  type CliRenewal = Awaited<ReturnType<typeof requestCliRenewal>>

  // Show a renewed credential's expiry and scopes. False when the renewal did
  // not leave a usable credential for this block's user.
  const applyCliRenewal = useCallback(
    (result: CliRenewal, login: string | undefined): boolean => {
      if (result?.outcome !== "refreshed" && result?.outcome !== "unchanged") return false
      if (login !== undefined && result.user.login !== login) return false
      const at = result.expiresAt === undefined ? Number.NaN : Date.parse(result.expiresAt)
      if (!Number.isNaN(at) && at <= Date.now()) return false
      setExpiresAt(result.expiresAt)
      if (result.scopes && result.scopes.length > 0) {
        setDetectedScopes(result.scopes)
        setMissingScope(shouldWarnMissingScope(result.scopes))
      }
      setCliRenewError(null)
      setCliRenewFailures(0)
      return true
    },
    [shouldWarnMissingScope],
  )

  // The copy for a renewal that left no usable credential.
  const cliRenewFailure = useCallback(
    (result: CliRenewal): string => {
      if (result?.outcome === "failed" || result?.outcome === "transient") return result.error
      if (result?.outcome === "unreachable") {
        return `Runbooks could not reach ${result.host} to renew your ${provider.cli.binary} sign-in. Check your connection, then select Re-authenticate.`
      }
      return cliRenewFailedMessage(provider.cli.binary, provider.cli.loginCmd)
    },
    [provider],
  )

  // Renew once the sign-in enters the expiry warning, and again once it has
  // expired: glab only refreshes a token that is due, so the first attempt
  // can find the same token, which then carries the sign-in to its expiry.
  // A renewal that fails is retried with backoff and never signs the block out.
  useEffect(() => {
    if (!cliRenewable || restoreCheckPending) return
    if (expiry !== "expiring" && expiry !== "expired") return
    const key = `${expiry}#${expiresAt}#${cliRenewRetryNonce}`
    if (lastCliRenewKeyRef.current === key) return
    lastCliRenewKeyRef.current = key
    const runId = detectionRunRef.current
    const submit = patSubmitRef.current
    const current = () => detectionRunRef.current === runId && patSubmitRef.current === submit
    const login = userInfo?.login
    void requestCliRenewal()
      .catch(() => undefined)
      .then((result) => {
        if (!current()) return
        if (result === undefined || result.outcome === "not-glab") {
          setCliRenewUnsupported(true)
          return
        }
        if (applyCliRenewal(result, login)) return
        setCliRenewError(cliRenewFailure(result))
        setCliRenewFailures((n) => n + 1)
      })
  }, [
    cliRenewable,
    restoreCheckPending,
    expiry,
    expiresAt,
    cliRenewRetryNonce,
    userInfo,
    requestCliRenewal,
    applyCliRenewal,
    cliRenewFailure,
  ])

  useEffect(() => {
    if (!cliRenewable || cliRenewFailures === 0) return
    if (expiry !== "expiring" && expiry !== "expired") return
    const timer = setTimeout(
      () => setCliRenewRetryNonce((n) => n + 1),
      cliRenewRetryDelay(cliRenewFailures),
    )
    return () => clearTimeout(timer)
  }, [cliRenewable, cliRenewFailures, expiry])

  // A sign-in signed out because the CLI could not renew it comes back by
  // itself: renewal is retried with backoff, and once it works for the same
  // user, detection runs again as the Reload button does.
  useEffect(() => {
    if (authStatus !== "failed" || cliRecoveryLogin === null) return
    let attempt = 1
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    const tryRenew = () => {
      void requestCliRenewal()
        .catch(() => undefined)
        .then((result) => {
          if (cancelled) return
          if (result === undefined || result.outcome === "not-glab") return
          const renewed =
            (result.outcome === "refreshed" || result.outcome === "unchanged") &&
            result.user.login === cliRecoveryLogin
          if (renewed) {
            retryUnreachable()
            return
          }
          attempt += 1
          timer = setTimeout(tryRenew, cliRenewRetryDelay(attempt))
        })
    }
    timer = setTimeout(tryRenew, cliRenewRetryDelay(attempt))
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [authStatus, cliRecoveryLogin, requestCliRenewal, retryUnreachable])

  // Main also renews on its own, before a git operation or API call that
  // would use a token about to expire, or after GitLab refused one.
  useEffect(() => {
    if (!cliRenewable) return
    return api.on("gitlab:cli-credential-refreshed", (payload) => {
      if (payload.host !== authenticatedHostRef.current) return
      applyCliRenewal({ outcome: "refreshed", ...payload }, userInfo?.login)
    })
  }, [api, cliRenewable, userInfo, applyCliRenewal])

  // A restored sign-in is published at once, and then checked: the session's
  // history says the credential worked when the session was last open, not
  // that it still does (a token can be revoked or expire, and another block
  // can have replaced the provider's single session credential). The check
  // validates the session's own credential for the host, so no token crosses
  // IPC. An unreachable host says nothing
  // about the credential, so it leaves the sign-in as it is.
  const [restoredAtMount] = useState(restored)
  useEffect(() => {
    if (restoredAtMount === undefined) return
    registerOutputs(id, decodeOutputs(restoredAtMount.outputs))
    // Any sign-in, reset or re-detection since bumps one of these.
    const runId = detectionRunRef.current
    const submit = patSubmitRef.current
    const flow = oauthFlowRef.current
    const current = () =>
      detectionRunRef.current === runId &&
      patSubmitRef.current === submit &&
      oauthFlowRef.current === flow
    const login = restoredAtMount.user.login
    const fail = (message: string) => {
      clearRegisteredOutputs(provider.id)
      clearDetectionState()
      setAuthStatus("failed")
      setErrorMessage(message)
    }
    const validateSession = () =>
      validateToken(undefined, { useSessionToken: true }).then((check) => {
        if (!current()) return
        if (!check.valid && check.errorKind) return
        if (check.valid && check.user?.login === login) {
          // The saved expiry is from when the session was last open; a fresh
          // one wins, but a check that reports none says nothing about it.
          if (check.expiresAt !== undefined) setExpiresAt(check.expiresAt)
          return
        }
        fail(
          check.valid
            ? `The session's ${provider.label} credential now belongs to ${check.user?.login ?? "another user"}, not ${login}. Sign in again.`
            : `The sign-in saved with this session no longer works (${check.error ?? "the credential was refused"}). Sign in again.`,
        )
      })
    if (!restoreCheckPending) {
      void validateSession()
      return
    }
    // A CLI OAuth sign-in is re-read from the CLI, whose token has likely been
    // refreshed (and the saved copy revoked) since the session was last open.
    void requestCliRenewal()
      .catch(() => undefined)
      .then((result) => {
        if (!current()) return
        setRestoreCheckPending(false)
        if (result === undefined || result.outcome === "not-glab") {
          setCliRenewUnsupported(true)
          void validateSession()
          return
        }
        // Left as it is: the expiry effect retries the renewal.
        if (result.outcome === "unreachable" || result.outcome === "transient") return
        if (applyCliRenewal(result, login)) return
        // The session's copy is usable until it expires or GitLab refuses it.
        const message = cliRenewFailure(result)
        void validateToken(undefined, { useSessionToken: true }).then((check) => {
          if (!current()) return
          if (!check.valid && check.errorKind) return
          if (check.valid && check.user?.login === login) {
            if (check.expiresAt !== undefined) setExpiresAt(check.expiresAt)
            setCliRenewError(message)
            return
          }
          fail(message)
          setCliRecoveryLogin(login)
        })
      })
    // Runs once, for the sign-in the block mounted with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoredAtMount])

  // Keep the block's sign-in in the session's history: what it signed in as
  // and the outputs it published, or that it signed out. Nothing is recorded
  // for the sign-in the block was restored with.
  const ownOutputs = blockOutputs[normalizeBlockId(id)]?.values
  const lastSavedAuthRef = useRef(restored ? JSON.stringify(restored) : undefined)
  useEffect(() => {
    let saved: SavedGitAuth | undefined
    if (authStatus === "authenticated") {
      if (!userInfo || ownOutputs?.__AUTHENTICATED !== "true") return
      saved = parseSavedGitAuth({
        status: "signed-in",
        block: "git",
        provider: provider.id,
        host: effectiveHost ?? provider.defaultHost,
        instanceUrl: gitlabInstanceUrl,
        user: userInfo,
        source: detectionSource,
        scopes: detectedScopes,
        expiresAt,
        tokenType: detectedTokenType,
        meta: successMeta,
        outputs: encodeOutputs(ownOutputs),
      })
    } else if (lastSavedAuthRef.current !== undefined) {
      // The card left a sign-in: its outputs went with it.
      saved = { status: "signed-out" }
    }
    if (saved === undefined) return
    const json = JSON.stringify(saved)
    if (json === lastSavedAuthRef.current) return
    lastSavedAuthRef.current = saved.status === "signed-in" ? json : undefined
    history.record(id, "auth", saved)
  }, [
    history,
    id,
    provider,
    authStatus,
    userInfo,
    ownOutputs,
    effectiveHost,
    gitlabInstanceUrl,
    detectionSource,
    detectedScopes,
    expiresAt,
    detectedTokenType,
    successMeta,
  ])

  const oauthUnavailableReason =
    provider.supportsOAuth &&
    unreachableInfo &&
    (unreachableInfo.errorKind === "network" || unreachableInfo.errorKind === "tls")
      ? `${unreachableInfo.host} is unreachable — fix connectivity first`
      : provider.supportsOAuth && isEnterpriseOAuthHost && !effectiveClientId
        ? githubOAuthUnavailableReason(oauthHost, { cliLogin: detectCredentials !== false })
        : null

  // Manual-UI hint line: a main-supplied contract copy (keyring
  // cases) wins; otherwise the vcs:cli-status-driven default. Suppressed when
  // a warning chip already explains the situation. With detection disabled
  // it is fixed, neutral copy instead: nothing was searched for, so there is
  // no login command or env var to suggest.
  const manualHint = (() => {
    if (detectionHint) return detectionHint
    if (detectionWarning || unreachableInfo) return null
    if (detectCredentials === false) return DETECTION_DISABLED_HINT
    // The error above says why the last sign-in failed; "no credentials" would contradict it.
    if (authStatus === "failed") {
      return "Sign-in failed. Fix what the error above says, or sign in again below."
    }
    const providerCliStatus = cliStatus?.[provider.cli.binary]
    if (!providerCliStatus) return null
    const lead = `No existing credentials found. Sign in below, set ${provider.env.tokenVar}, or`
    // Both gh and glab take --hostname for a non-default host.
    const loginCmd =
      oauthHost !== provider.defaultHost
        ? `${provider.cli.loginCmd} --hostname ${oauthHost}`
        : provider.cli.loginCmd
    return providerCliStatus.installed
      ? `${lead} run '${loginCmd}'.`
      : `${lead} install the ${provider.label} CLI (${provider.cli.binary}).`
  })()

  return {
    // Auth state
    authMethod,
    setAuthMethod,
    authStatus,
    errorMessage,
    userInfo,

    // Detection state
    detectionStatus,
    detectionSource,
    detectedScopes,
    expiresAt,
    detectedTokenType,
    missingScope,
    detectionWarning,
    sessionEnvWarning,
    expiry,
    // True while a CLI OAuth sign-in is renewed from the CLI rather than warned about.
    cliRenewing: cliRenewable && cliRenewError === null,
    cliRenewError: cliRenewable ? cliRenewError : null,
    // The wait ends when the block runs, before the resumed walk settles.
    waitingForBlockId:
      waitingForBlockId && blockPending(waitingForBlockId) ? waitingForBlockId : null,

    // Tri-state unreachable outcome
    unreachableInfo,
    retryUnreachable,
    oauthUnavailableReason,

    // Manual-UI hint + diagnostics
    manualHint,
    divergenceHint,
    cliStatus,
    successMeta,
    sessionStale,

    // Host selection
    hostSelectable,
    availableHosts,
    selectedHost: effectiveHost ?? selectedHost,
    changeHost,
    handleHostSelect,
    downgradedHosts,
    reloadDetection,

    // PAT form
    patToken,
    setPatToken,
    showPatToken,
    setShowPatToken,
    handlePatSubmit,
    gitlabInstanceUrl,
    setGitlabInstanceUrl,
    instanceFieldFocusNonce,

    // OAuth
    effectiveClientId,
    isCustomClientId,
    oauthUserCode,
    oauthVerificationUri,
    startOAuth,
    cancelOAuth,

    // Actions
    resetAuth,
    reAuthenticate,
    resetDetectionState,
    clearRegisteredOutputs,
    applySchannel,
  }
}
