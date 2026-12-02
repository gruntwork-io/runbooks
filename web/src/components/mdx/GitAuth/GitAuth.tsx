import { useEffect, useRef, useState, useMemo } from "react"
import type { ReactNode, RefObject } from "react"
import { AlertTriangle, Loader2 } from "lucide-react"
import { InlineMarkdown } from "@/components/mdx/_shared/components/InlineMarkdown"
import { BlockIdLabel } from "@/components/mdx/_shared"
import { useComponentIdRegistry } from "@/contexts/ComponentIdRegistry"
import { stringParam, useAgentBlock, useAgentDeferred, useLatest } from "@/contexts/useAgentBridge"
import type { BlockComponentType } from "@/contexts/ComponentIdRegistry"
import { useErrorReporting } from "@/contexts/useErrorReporting"
import { useRunbookContext, useTemplateContext } from "@/contexts/useRunbook"
import { useInstructionMode } from "@/contexts/useInstructionMode"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { parseSavedGitAuth } from "@/lib/sessionHistory"
import { resolveTemplateReferences } from "@/lib/templateUtils"
import type { BlockOutput, InputName } from "@/lib/templateUtils"
import { normalizeBlockId } from "@/lib/utils"
import { GitAuthInstruction } from "./GitAuthInstruction"

import { ErrorDisplay } from "@/components/mdx/_shared/components/ErrorDisplay"
import { BlockLink } from "@/components/mdx/_shared/components/BlockLink"
import { CredentialExpiryNotice } from "@/components/mdx/_shared/components/CredentialExpiryNotice"
import { DetectionHint } from "@/components/mdx/_shared/components/DetectionHint"
import { DuplicateIdError } from "@/components/mdx/_shared/components/DuplicateIdError"
import { AutoCollapse, CollapseButton } from "@/components/mdx/_shared/components/AutoCollapse"
import { ProgressStep } from "@/components/mdx/_shared/components/ProgressStep"
import { UnmetDependenciesWarning } from "@/components/mdx/_shared/components/UnmetDependenciesWarning"
import type { AppError } from "@/types/error"
import type { GitAuthProps, GitProvider } from "./types"
import { PROVIDERS, isGitProvider } from "./providers"
import { useGitAuth } from "./hooks/useGitAuth"
import {
  getStatusClasses,
  StatusIcon,
  getStatusIconClasses,
  resolveDefaultAuthMethod,
  useResolvedProvider,
} from "./utils"
import { ProviderSelect } from "./components/ProviderSelect"
import { HostSelect } from "./components/HostSelect"
import { AuthTabs } from "./components/AuthTabs"
import { AuthSuccess } from "./components/AuthSuccess"
import { PatForm } from "./components/PatForm"
import { OAuthFlow } from "./components/OAuthFlow"
import { AutoAuthInfo } from "./components/AutoAuthInfo"
import { CustomOAuthWarning } from "./components/CustomOAuthWarning"
import { TlsErrorCard } from "./components/TlsErrorCard"
import { tryNormalizeGitHubHost } from "@/components/mdx/_shared/lib/githubHost"

type GitAuthInternalProps = GitAuthProps & { __registryType?: BlockComponentType }

const DEFAULT_TITLE = "Git Authentication"

function GitAuthInteractive({
  id,
  title = DEFAULT_TITLE,
  description,
  provider: initialProvider = "github",
  hideProviderSelect = false,
  instanceUrl,
  oauthClientId,
  oauthScopes,
  detectCredentials,
  host,
  defaultTab,
  inputsId,
  __registryType = "GitAuth",
  autoCollapse,
}: GitAuthInternalProps) {
  const validationError = useMemo((): AppError | null => {
    if (!id) {
      return {
        message: `The <${__registryType}> component requires a non-empty 'id' prop.`,
        details: "Please provide a unique 'id' for this component instance.",
      }
    }
    if (!isGitProvider(initialProvider)) {
      return {
        message: `The <${__registryType}> component has an invalid 'provider' prop: ${JSON.stringify(initialProvider)}.`,
        details: "Valid values are 'github' and 'gitlab' (lowercase).",
      }
    }
    return null
  }, [id, initialProvider, __registryType])

  // An authored GitHub `host` that can't be parsed is a configuration error:
  // nothing is sent anywhere (never silently to github.com).
  const hostConfigError = useMemo((): AppError | null => {
    if (initialProvider !== "github" || host === undefined || tryNormalizeGitHubHost(host))
      return null
    return {
      message: `The <${__registryType}> component has an invalid 'host' prop: ${JSON.stringify(host)}.`,
      details:
        'Set \'host\' to a GitHub host such as "github.example.com" or "acme.ghe.com", or remove it.',
    }
  }, [initialProvider, host, __registryType])

  // Either configuration error renders ErrorDisplay (below) and keeps
  // detection off.
  const configError = validationError ?? hostConfigError

  // Resolve template expressions in display props
  const templateCtx = useTemplateContext(inputsId)
  const resolvedTitle = useMemo(
    () => (title ? resolveTemplateReferences(title, templateCtx) : title),
    [title, templateCtx],
  )
  const resolvedDescription = useMemo(
    () => (description ? resolveTemplateReferences(description, templateCtx) : description),
    [description, templateCtx],
  )

  // Check for duplicate component IDs
  const blockRef = useRef<HTMLDivElement>(null)
  const { isDuplicate, isNormalizedCollision, collidingId } = useComponentIdRegistry(
    id,
    __registryType,
    blockRef,
  )

  // Error reporting context (for configuration errors only)
  const { reportError, clearError } = useErrorReporting()

  // The sign-in the session's history has for this block. The block starts
  // on its provider, when the picker lets the user choose one.
  const history = useSessionHistory()
  const [restored] = useState(() => {
    const saved = parseSavedGitAuth(history.saved(id, "auth"))
    if (saved?.status !== "signed-in") return undefined
    return saved.provider === initialProvider || !hideProviderSelect ? saved : undefined
  })

  // Selected provider (GitHub | GitLab)
  // An invalid `provider` prop renders the validation error below, but the
  // hooks still run first, so they start on GitHub.
  const [provider, setProvider] = useState<GitProvider>(
    restored?.provider ?? (isGitProvider(initialProvider) ? initialProvider : "github"),
  )
  const providerConfig = PROVIDERS[provider]

  // State for custom OAuth warning
  const [customOAuthDismissed, setCustomOAuthDismissed] = useState(false)
  const [useDefaultOAuth, setUseDefaultOAuth] = useState(false)

  // Per-provider OAuth scopes (GitHub only).
  const effectiveOAuthScopes = oauthScopes ?? providerConfig.defaultOAuthScopes

  // All auth state and handlers from custom hook. The authored `host` pins
  // the authored provider only — switching to the other provider in the
  // picker falls back to that provider's own host selection.
  const auth = useGitAuth({
    id,
    provider: providerConfig,
    instanceUrl,
    oauthClientId: useDefaultOAuth ? undefined : oauthClientId,
    oauthScopes: effectiveOAuthScopes,
    // No detection behind a configuration error: it would authenticate (and
    // publish outputs for) a block the user can't see.
    detectCredentials: configError ? false : detectCredentials,
    host: provider === initialProvider ? host : undefined,
    defaultTab,
    // Behind a configuration error, nothing is restored either.
    restored: configError ? undefined : restored,
  })

  // Switch providers: cancel any in-flight OAuth poll, drop the prior
  // provider's outputs, reset transient + detection state so detection re-runs,
  // and reset the auth method to the new provider's default (GitLab has no
  // OAuth, so a leftover 'oauth' method would render no form at all). The
  // author's `defaultTab` applies again here when the new provider offers it.
  const handleSelectProvider = (next: GitProvider) => {
    if (next === provider) return
    auth.cancelOAuth()
    auth.clearRegisteredOutputs(next)
    auth.resetAuth()
    auth.resetDetectionState()
    auth.setAuthMethod(resolveDefaultAuthMethod(PROVIDERS[next], defaultTab))
    setCustomOAuthDismissed(false)
    setUseDefaultOAuth(false)
    setProvider(next)
  }

  const withdrawSignIn = () => {
    auth.cancelOAuth()
    auth.clearRegisteredOutputs()
    auth.resetAuth()
    auth.resetDetectionState()
  }

  // `initialProvider` changes only when it is a template expression and the
  // value it resolves to changes (see GitAuth below).
  const followedProviderRef = useRef(initialProvider)
  useEffect(() => {
    if (followedProviderRef.current === initialProvider) return
    followedProviderRef.current = initialProvider
    // The switch also cancels a sign-in and withdraws outputs, which can't happen during render.
    // oxlint-disable-next-line react-compiler/set-state-in-effect
    if (isGitProvider(initialProvider)) handleSelectProvider(initialProvider)
    else withdrawSignIn()
  })

  // A CLI OAuth sign-in being renewed from the CLI is not shown as expiring.
  const expiry = auth.cliRenewing ? undefined : auth.expiry

  // "Other instance…" in the host picker asks for the instance-URL field.
  // Focused from here rather than from PatForm: the form remounts whenever
  // detection re-runs, and a remount must not re-take focus for an old pick.
  const instanceFieldRef = useRef<HTMLInputElement>(null)
  const instanceFieldFocusNonce = auth.instanceFieldFocusNonce
  useEffect(() => {
    if (!instanceFieldFocusNonce) return
    instanceFieldRef.current?.focus()
  }, [instanceFieldFocusNonce])

  // Whether the block looks for existing credentials. With detection off, the
  // controls and copy that re-run or explain detection (Check again, Reload,
  // the host picker's credential annotations, the auto-auth FAQ) are hidden,
  // as AwsAuth and GoogleAuth hide their "Check again".
  const detectionEnabled = detectCredentials !== false

  // Host picker + config reload. GitLab shows it with a single known host too,
  // for the "Other instance…" row; GitHub only when there is a choice, so
  // github.com-only users see no picker. Where it is absent, the manual hint
  // carries "Check again" instead of the picker's Reload.
  const showHostPicker =
    auth.hostSelectable &&
    ((auth.availableHosts?.length ?? 0) > 1 ||
      (providerConfig.supportsManualInstance && auth.authStatus !== "authenticated"))

  // When the OAuth tab is disabled (unreachable), make sure the PAT form
  // is the one showing rather than a dead OAuth pane.
  const oauthDisabled = auth.oauthUnavailableReason !== null
  const setAuthMethod = auth.setAuthMethod
  useEffect(() => {
    if (oauthDisabled && auth.authMethod === "oauth") {
      setAuthMethod("pat")
    }
  }, [oauthDisabled, auth.authMethod, setAuthMethod])

  // Report configuration errors only
  useEffect(() => {
    if (isDuplicate) {
      reportError({
        componentId: id,
        componentType: __registryType,
        severity: "error",
        message: `Duplicate component ID: ${id}`,
      })
    } else if (configError) {
      reportError({
        componentId: id,
        componentType: __registryType,
        severity: "error",
        message: configError.message,
      })
    } else {
      clearError(id)
    }
  }, [id, isDuplicate, configError, reportError, clearError, __registryType])

  // Early return for validation errors (e.g. missing id prop, invalid host)
  // What an AI agent sees of this block and does to it, through the app's MCP
  // server: the same handlers as the block's own tabs, pickers and buttons.
  const latestAuth = useLatest(auth)
  const defer = useAgentDeferred()
  const signedIn = auth.authStatus === "authenticated"
  useAgentBlock(id, {
    type: __registryType,
    title: resolvedTitle,
    status: () =>
      auth.authStatus === "authenticated"
        ? "success"
        : auth.authStatus === "authenticating"
          ? "running"
          : auth.authStatus === "failed"
            ? "fail"
            : "pending",
    blockedBy: () => [
      ...(configError ? [configError.message] : []),
      ...(isDuplicate ? [`Duplicate block id "${id}"`] : []),
      ...(auth.waitingForBlockId
        ? [`Waiting for block "${auth.waitingForBlockId}", whose credential it uses`]
        : []),
    ],
    needsHuman: () =>
      auth.authStatus === "authenticating" && auth.oauthUserCode && auth.oauthVerificationUri
        ? `The person at the window must open ${auth.oauthVerificationUri} in a browser and enter the code ${auth.oauthUserCode} to finish signing in to ${providerConfig.label}.`
        : undefined,
    detail: () => ({
      state: {
        provider,
        host: auth.selectedHost,
        availableHosts: auth.availableHosts,
        signedInAs: signedIn ? auth.userInfo?.login : undefined,
        detectedFrom: auth.detectionSource ?? undefined,
        authMethod: auth.authMethod,
        error: auth.errorMessage ?? undefined,
        unreachable: auth.unreachableInfo ?? undefined,
        missingScope: auth.missingScope || undefined,
      },
    }),
    actions: () => [
      {
        name: "reload_detection",
        description: `Look again for a ${providerConfig.label} credential in the environment and the CLI's sign-in, as the block's Reload does.`,
        changes: false,
      },
      {
        name: "select_host",
        description: "Pick the host to sign in to, as the block's host picker does.",
        params: {
          host: { type: "string", description: "A host from state.availableHosts", required: true },
        },
        changes: false,
        ...(auth.hostSelectable ? {} : { unavailable: "This block's host is fixed." }),
      },
      {
        name: "select_provider",
        description:
          "Switch between GitHub and GitLab, as the block's provider picker does. Switching away from a signed-in provider signs out of it.",
        params: {
          provider: { type: "string", description: '"github" or "gitlab"', required: true },
        },
        changes: signedIn,
        ...(hideProviderSelect ? { unavailable: "This block's provider is fixed." } : {}),
      },
      {
        name: "start_browser_sign_in",
        description: `Start signing in to ${providerConfig.label} in the browser. The person at the window then has to enter a code (see needsHuman).`,
        changes: true,
        ...(signedIn
          ? { unavailable: "Already signed in." }
          : !providerConfig.supportsOAuth
            ? { unavailable: `${providerConfig.label} has no browser sign-in here; use a token.` }
            : auth.oauthUnavailableReason
              ? { unavailable: auth.oauthUnavailableReason }
              : {}),
      },
      {
        name: "cancel_sign_in",
        description: "Stop a browser sign-in that is waiting.",
        changes: false,
        ...(auth.authStatus === "authenticating"
          ? {}
          : { unavailable: "No sign-in is in progress." }),
      },
      {
        name: "sign_in_with_token",
        description: `Sign in with a ${providerConfig.label} personal access token, as the block's token tab does. Prefer a credential the environment already has (reload_detection).`,
        params: {
          token: { type: "string", description: "The personal access token", required: true },
        },
        changes: true,
        ...(signedIn ? { unavailable: "Already signed in." } : {}),
      },
      {
        name: "sign_out",
        description: "Forget this block's credential and start over, as the block's Sign out does.",
        changes: true,
        ...(signedIn ? {} : { unavailable: "Not signed in." }),
      },
      {
        name: "retry",
        description: "Try the unreachable host again.",
        changes: false,
        ...(auth.unreachableInfo ? {} : { unavailable: "The host isn't unreachable." }),
      },
    ],
    act: (action, params) => {
      switch (action) {
        case "reload_detection":
          auth.reloadDetection()
          return { ok: true }
        case "select_host": {
          const pickedHost = stringParam(params, "host")
          if (!pickedHost) return { ok: false, reason: "host is required" }
          auth.handleHostSelect(pickedHost)
          return { ok: true }
        }
        case "select_provider": {
          const next = stringParam(params, "provider")
          if (!next || !isGitProvider(next))
            return { ok: false, reason: 'provider must be "github" or "gitlab"' }
          handleSelectProvider(next)
          return { ok: true }
        }
        case "start_browser_sign_in":
          auth.setAuthMethod("oauth")
          void auth.startOAuth()
          return {
            ok: true,
            note: "Waiting for the person at the window to enter the code; see needsHuman.",
          }
        case "cancel_sign_in":
          auth.cancelOAuth()
          return { ok: true }
        case "sign_in_with_token": {
          const token = stringParam(params, "token")
          if (!token) return { ok: false, reason: "token is required" }
          auth.setAuthMethod("pat")
          auth.setPatToken(token)
          // The submit reads the token from state, so it waits for the render
          defer(() => void latestAuth.current.handlePatSubmit())
          return { ok: true }
        }
        case "sign_out":
          auth.reAuthenticate()
          return { ok: true }
        case "retry":
          auth.retryUnreachable()
          return { ok: true }
        default:
          return { ok: false, reason: `Unknown action "${action}"` }
      }
    },
  })

  if (configError) {
    return <ErrorDisplay error={configError} issueId={id} />
  }

  // Early return for duplicate ID
  if (isDuplicate) {
    return (
      <DuplicateIdError
        id={id}
        isNormalizedCollision={isNormalizedCollision}
        collidingId={collidingId}
        componentName={__registryType}
        className="runbook-block"
      />
    )
  }

  // A token that has expired, or is about to, shows as a failed sign-in.
  const shownStatus = expiry === "expiring" || expiry === "expired" ? "failed" : auth.authStatus
  const statusClasses = getStatusClasses(shownStatus)
  const iconClasses = getStatusIconClasses(shownStatus)

  // The picker stays up after signing in: detection can sign in to one
  // provider (say GitHub, from an earlier block) when the user wanted the other.
  const showProviderSelect = !hideProviderSelect

  // Show custom OAuth warning if using non-default client ID and not dismissed
  const showCustomOAuthWarning =
    auth.isCustomClientId &&
    !customOAuthDismissed &&
    !useDefaultOAuth &&
    auth.authStatus !== "authenticated" &&
    auth.authMethod === "oauth"

  const done = shownStatus === "authenticated"
  return (
    <AutoCollapse enabled={autoCollapse} done={done}>
      <div
        ref={blockRef}
        data-fold="path"
        data-testid={id}
        className={`runbook-block relative rounded-sm border ${statusClasses} mb-5 p-4`}
      >
        <ProgressStep done={done} />

        {/* ID label - positioned at top right */}
        <div data-fold="keep" className="absolute top-3 right-3 z-20 flex items-center gap-1">
          <BlockIdLabel id={id} size="large" />
          <CollapseButton />
        </div>

        {/* Header with provider logo */}
        <div data-fold="path" className="flex items-start gap-4 @container">
          <div data-fold="keep" className="border-r border-border pr-3 mr-0 self-stretch">
            <StatusIcon
              status={shownStatus}
              className={`size-6 ${iconClasses} ${auth.authStatus === "authenticating" ? "animate-spin" : ""}`}
            />
          </div>

          <div data-fold="path" className="flex-1 min-w-0">
            {/* Title row with provider icon */}
            <div data-fold="title" className="flex items-center gap-1 mb-2">
              <providerConfig.Logo className="size-6 text-foreground" />
              <div className="text-md font-bold text-foreground">
                <InlineMarkdown>{resolvedTitle}</InlineMarkdown>
              </div>
            </div>

            {resolvedDescription && (
              <div className="text-md text-muted-foreground mb-4">
                <InlineMarkdown>{resolvedDescription}</InlineMarkdown>
              </div>
            )}

            {/* Provider picker */}
            {showProviderSelect && (
              <ProviderSelect provider={provider} onSelect={handleSelectProvider} />
            )}

            {/* Host picker + config reload. Auto-detection lands on the CLI's
              default host first, so the switcher stays visible after
              authenticating whenever more than one host is available — that's
              how the user moves from gitlab.com to a self-managed instance
              (or github.com to GitHub Enterprise). GitLab also shows it with a
              single host, for the "Other instance…" row; GitHub only when
              there is a choice, so github.com-only users see no picker.
              With detection off it stays (the host still decides where the
              user signs in) but as a plain list, without Reload. */}
            {showHostPicker && (
              <HostSelect
                id={id}
                provider={providerConfig}
                hosts={auth.availableHosts}
                value={auth.selectedHost}
                onChange={auth.handleHostSelect}
                onReload={auth.reloadDetection}
                downgradedHosts={auth.downgradedHosts}
                disabled={auth.detectionStatus === "pending"}
                detectsCredentials={detectionEnabled}
              />
            )}

            {/* Detection pending state - waiting for block or checking credentials */}
            {auth.detectionStatus === "pending" && (
              <div className="mb-4 text-info text-sm flex items-center gap-2">
                <Loader2 className="size-4 animate-spin" />
                <span>
                  {auth.waitingForBlockId ? (
                    <>
                      Waiting for{" "}
                      <BlockLink blockId={auth.waitingForBlockId} className="bg-info-muted" /> to
                      run...
                    </>
                  ) : (
                    "Checking for existing authentication..."
                  )}
                </span>
              </div>
            )}

            {/* Success state */}
            {auth.authStatus === "authenticated" && auth.userInfo && (
              <AuthSuccess
                userInfo={auth.userInfo}
                provider={providerConfig}
                detectionSource={auth.detectionSource}
                detectedScopes={auth.detectedScopes}
                detectedTokenType={auth.detectedTokenType}
                missingScope={auth.missingScope}
                sessionEnvWarning={auth.sessionEnvWarning}
                host={auth.selectedHost}
                successMeta={auth.successMeta}
                divergenceHint={auth.divergenceHint}
                sessionStale={auth.sessionStale}
                gitSslBackend={auth.cliStatus?.git?.sslBackend}
                onApplySchannel={auth.applySchannel}
                onReAuthenticate={auth.reAuthenticate}
              />
            )}
            {expiry && auth.expiresAt && (
              <CredentialExpiryNotice
                expiresAt={auth.expiresAt}
                expiry={expiry}
                {...(auth.cliRenewError
                  ? {
                      // Re-detects, so a fresh CLI login is picked up at once.
                      onSignInAgain: auth.retryUnreachable,
                      remedy: {
                        subject: `Your ${providerConfig.cli.binary} sign-in`,
                        detail: auth.cliRenewError,
                        actionLabel: "Re-authenticate",
                      },
                    }
                  : { onSignInAgain: auth.reAuthenticate })}
              />
            )}

            {/* Error state (for manual auth failures) */}
            {auth.authStatus === "failed" && auth.errorMessage && (
              <div className="mb-4 text-destructive text-sm flex items-start gap-2">
                <AlertTriangle className="size-4 mt-0.5 flex-shrink-0" />
                <div className="min-w-0">
                  <strong>Authentication failed:</strong> {auth.errorMessage}
                </div>
              </div>
            )}

            {/* Detection warning (found credentials but they're invalid) */}
            {auth.detectionWarning && auth.authStatus !== "authenticated" && (
              <div className="mb-4 bg-warning-muted border border-warning/30 rounded p-3 text-sm text-warning-foreground flex items-start gap-2">
                <AlertTriangle className="size-4 mt-0.5 flex-shrink-0" />
                <div className="min-w-0">
                  <strong>Invalid credentials detected:</strong> {auth.detectionWarning}
                  <br />
                  <span className="text-warning-foreground">
                    Please authenticate manually below, or fix the credentials and reload.
                  </span>
                </div>
              </div>
            )}

            {/* Unreachable host: a TLS/server-cert/network failure is
              NEVER an invalid-credentials warning. The card renders above the
              still-available manual UI. */}
            {auth.unreachableInfo && auth.authStatus !== "authenticated" && (
              <TlsErrorCard
                info={auth.unreachableInfo}
                onRetry={auth.retryUnreachable}
                retrying={auth.detectionStatus === "pending"}
              />
            )}

            {/* Authentication form (only show when not authenticated and detection is done) */}
            {auth.authStatus !== "authenticated" && auth.detectionStatus === "done" && (
              <>
                {/* CLI-status-driven hint + the "Check again" control. The host
                  picker carries Reload instead; without the picker (a
                  github.com-only GitHub block, or a `host`-pinned block) this is
                  the only way to re-run detection after Re-authenticate turns
                  focus re-detection off. With detection disabled the hint is
                  neutral copy and there is nothing to check again. */}
                {auth.manualHint && (
                  <DetectionHint
                    hint={auth.manualHint}
                    onCheckAgain={
                      !showHostPicker && detectionEnabled ? auth.retryUnreachable : undefined
                    }
                  />
                )}

                {/* Custom OAuth Warning */}
                {showCustomOAuthWarning && (
                  <CustomOAuthWarning
                    clientId={auth.effectiveClientId!}
                    onUseDefault={() => setUseDefaultOAuth(true)}
                    onContinue={() => setCustomOAuthDismissed(true)}
                  />
                )}

                {/* Method tabs */}
                <AuthTabs
                  authMethod={auth.authMethod}
                  setAuthMethod={auth.setAuthMethod}
                  provider={providerConfig}
                  oauthDisabled={oauthDisabled}
                  oauthDisabledReason={auth.oauthUnavailableReason ?? undefined}
                />

                {/* OAuth Flow (GitHub only) */}
                {providerConfig.supportsOAuth &&
                  auth.authMethod === "oauth" &&
                  !showCustomOAuthWarning &&
                  !oauthDisabled && (
                    <OAuthFlow
                      authStatus={auth.authStatus}
                      userCode={auth.oauthUserCode}
                      verificationUri={auth.oauthVerificationUri}
                      onStartOAuth={auth.startOAuth}
                      onCancelOAuth={auth.cancelOAuth}
                      provider={providerConfig}
                      showAutoAuthInfo={detectionEnabled}
                    />
                  )}

                {/* PAT Form */}
                {auth.authMethod === "pat" && (
                  <>
                    <PatForm
                      authStatus={auth.authStatus}
                      patToken={auth.patToken}
                      setPatToken={auth.setPatToken}
                      showPatToken={auth.showPatToken}
                      setShowPatToken={auth.setShowPatToken}
                      onSubmit={auth.handlePatSubmit}
                      provider={providerConfig}
                      host={auth.selectedHost}
                      instanceUrl={auth.gitlabInstanceUrl}
                      setInstanceUrl={auth.setGitlabInstanceUrl}
                      instanceInputRef={instanceFieldRef}
                    />
                    {/* Providers without OAuth (GitLab) surface the auto-detect
                      FAQ here, since there is no OAuth tab to carry it. */}
                    {!providerConfig.supportsOAuth && detectionEnabled && (
                      <div className="mt-4">
                        <AutoAuthInfo provider={providerConfig} />
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </AutoCollapse>
  )
}

/**
 * GitAuth entry point. A thin wrapper that branches on instruction mode before
 * any auth hooks run: in instruction mode it renders a plain "Log into
 * GitHub/GitLab" instruction (no token capture); otherwise it renders the
 * interactive authentication UI. Branching here keeps `useGitAuth` (and its
 * on-mount detection) out of the instruction path entirely.
 */
export function GitAuth(props: GitAuthInternalProps) {
  const { enabled: instructionMode } = useInstructionMode()
  const { provider, isResolved, unmetInputDeps, unmetOutputDeps } = useResolvedProvider(
    props.provider ?? "github",
    props.inputsId,
  )
  if (instructionMode) {
    return <GitAuthInstruction {...props} />
  }
  if (!isResolved && props.id) {
    return (
      <GitAuthAwaitingProvider
        {...props}
        unmetInputDeps={unmetInputDeps}
        unmetOutputDeps={unmetOutputDeps}
      />
    )
  }
  return <GitAuthInteractive {...props} provider={provider} />
}

type GitAuthAwaitingProviderProps = GitAuthInternalProps & {
  unmetInputDeps: InputName[]
  unmetOutputDeps: BlockOutput[]
}

function GitAuthAwaitingProvider(props: GitAuthAwaitingProviderProps) {
  const { id, inputsId, __registryType = "GitAuth", unmetInputDeps, unmetOutputDeps } = props
  const blockRef = useRef<HTMLDivElement>(null)
  const duplicate = useComponentIdRegistry(id, __registryType, blockRef)
  const templateCtx = useTemplateContext(inputsId)
  const title = resolveTemplateReferences(props.title ?? DEFAULT_TITLE, templateCtx)
  useWithdrawnOutputs(id)
  useAgentBlock(id, {
    type: __registryType,
    title,
    status: () => "pending",
    blockedBy: () => describeUnmetDependencies(unmetInputDeps, unmetOutputDeps),
    detail: () => ({}),
    readsForms: () => [inputsId ?? []].flat(),
  })
  if (duplicate.isDuplicate) {
    return (
      <DuplicateIdError
        id={id}
        {...duplicate}
        componentName={__registryType}
        className="runbook-block"
      />
    )
  }
  const description = props.description && resolveTemplateReferences(props.description, templateCtx)
  return (
    <AwaitingProviderCard id={id} blockRef={blockRef} title={title}>
      <AwaitingProviderBody
        description={description}
        unmetInputDeps={unmetInputDeps}
        unmetOutputDeps={unmetOutputDeps}
      />
    </AwaitingProviderCard>
  )
}

interface AwaitingProviderBodyProps {
  description: string | undefined
  unmetInputDeps: InputName[]
  unmetOutputDeps: BlockOutput[]
}

function AwaitingProviderBody({
  description,
  unmetInputDeps,
  unmetOutputDeps,
}: AwaitingProviderBodyProps) {
  return (
    <>
      {description && (
        <div className="text-md text-muted-foreground mb-4">
          <InlineMarkdown>{description}</InlineMarkdown>
        </div>
      )}
      <UnmetDependenciesWarning
        blockType="sign-in block"
        unmetInputDeps={unmetInputDeps}
        unmetOutputDeps={unmetOutputDeps}
      />
    </>
  )
}

interface AwaitingProviderCardProps {
  id: string
  blockRef: RefObject<HTMLDivElement | null>
  title: string
  children: ReactNode
}

function AwaitingProviderCard({ id, blockRef, title, children }: AwaitingProviderCardProps) {
  return (
    <div
      ref={blockRef}
      data-testid={id}
      className={`runbook-block relative rounded-sm border ${getStatusClasses("pending")} mb-5 p-4`}
    >
      <ProgressStep done={false} />
      <div className="absolute top-3 right-3 z-20">
        <BlockIdLabel id={id} size="large" />
      </div>
      <div className="text-md font-bold text-foreground mb-2">
        <InlineMarkdown>{title}</InlineMarkdown>
      </div>
      {children}
    </div>
  )
}

function useWithdrawnOutputs(id: string) {
  const { registerOutputs, blockOutputs } = useRunbookContext()
  const publishedOutputs = blockOutputs[normalizeBlockId(id)]?.values ?? {}
  const hasPublishedOutputs = Object.keys(publishedOutputs).length > 0
  useEffect(() => {
    if (hasPublishedOutputs) registerOutputs(id, {})
  }, [hasPublishedOutputs, id, registerOutputs])
}

function describeUnmetDependencies(
  unmetInputDeps: InputName[],
  unmetOutputDeps: BlockOutput[],
): string[] {
  return [
    ...(unmetInputDeps.length > 0 ? [`Inputs without a value: ${unmetInputDeps.join(", ")}`] : []),
    ...unmetOutputDeps.map(
      (dep) => `Waiting for outputs of "${dep.blockId}": ${dep.outputNames.join(", ")}`,
    ),
  ]
}

// Set displayName for React DevTools and component detection
GitAuth.displayName = "GitAuth"
