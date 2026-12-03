import { useState, useCallback, useRef, useEffect } from "react"
import { useApi } from "@/contexts/ApiContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useSession } from "@/contexts/useSession"
import { normalizeBlockId } from "@/lib/utils"
import { revealOutputs } from "@/lib/outputValues"
import { omitUndefined } from "@/lib/omitUndefined"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { parseSavedGoogleAuth, type GoogleSignIn, type SavedGoogleAuth } from "@/lib/sessionHistory"
import type {
  AdcInfo,
  AdcPrincipalLookup,
  DetectedGoogleCredentials,
  GcloudConfigInfo,
  GoogleAccountInfo,
  GoogleAuthMethod,
  GoogleAuthStatus,
  GoogleCredentialSource,
  GoogleCredentialType,
  GoogleDetectionStatus,
  GoogleProjectInfo,
} from "../types"
import {
  chooseConfiguration,
  configurationsUsableWith,
  resolveDefaultAuthMethod,
  toAdcPrincipalLookup,
} from "../utils"
import { signInHint } from "@/components/mdx/_shared/lib/signInHint"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** 2s x 150 = 5 minutes, matching the layer's OAUTH_FLOW_TTL_MS. */
const OAUTH_POLL_INTERVAL_MS = 2000
const OAUTH_POLL_MAX_ATTEMPTS = 150

/**
 * `google:oauth-start` reports a build without a registered OAuth client with
 * this copy (plan §5.2). The tab is normally already disabled by the
 * `google:oauth-available` probe below; this pattern is the fallback for a
 * build whose client id is present but rejected at start time.
 */
const OAUTH_NOT_CONFIGURED_PATTERN = /not configured/i

/**
 * Copy for a credential that authenticated but has no project to work against.
 * Publishing blank `GOOGLE_CLOUD_PROJECT` under `__AUTHENTICATED: 'true'` and
 * calling it success is how a runbook ends up with every later command failing
 * on "The project property must be set".
 */
const NO_PROJECT_WARNING =
  'Authenticated, but no Google Cloud project is set. Commands that need a project will fail until one is chosen — set the block\'s `project` prop, set `core/project` in your gcloud configuration, or use "Change project".'

const NO_USABLE_ADC_MESSAGE =
  "No usable Application Default Credentials. Run `gcloud auth application-default login`, then click Refresh."

// The lookup depends on this joined string, not on the `scopes` array, whose
// identity changes on every render of the runbook's MDX.
const SCOPE_SEPARATOR = " "

function describeFailure(error: unknown): string {
  return error instanceof Error ? error.message : "The request to the main process failed"
}

function gcloudReplaySource(signIn: { configuration?: string | undefined }): "gcloud" | "adc" {
  return signIn.configuration ? "gcloud" : "adc"
}

/** Shown by a resumed session's block whose sign-in can't be done again. */
const NOT_RESUMABLE_MESSAGE =
  "The sign-in from the last time this session was open can't be resumed: Runbooks deletes the Google credentials it saves for a pasted key or a Google sign-in when it quits. Sign in again."

// ---------------------------------------------------------------------------
// Local structural types
//
// These mirror the metadata-only shapes returned by the `google:*` channels.
// They are declared locally (rather than imported from electron/shared) so the
// renderer keeps a single source of truth for its own view models; the IPC
// results are structurally compatible.
// ---------------------------------------------------------------------------

/** The subset of `google:env-credentials` we turn into a detection card. */
interface EnvDetectionPayload {
  projectId?: string
  projectName?: string
  account?: { principal: string; accountType: "service_account" | "user"; scopes?: string[] }
  credentialType?: GoogleCredentialType
  envVar?: string
  path?: string
  configuration?: string
  quotaProjectId?: string
  insufficientScopes?: boolean
  missingScopes?: string[]
  grantedScopes?: string[]
}

/** Result of one detection attempt against a single source. */
interface DetectionAttemptResult {
  success: boolean
  detected?: DetectedGoogleCredentials
  /** A credential was present but did not validate — worth a warning chip. */
  foundButInvalid?: boolean
  /**
   * Why a found credential failed validation, as MAIN reported it (already
   * redacted). Appended to the chip's per-source copy.
   */
  reason?: string
  error?: string
}

/**
 * Where a walk of the detection sources ended. The walk only computes this;
 * applyDetectionOutcome writes it to state.
 */
type DetectionOutcome =
  | { kind: "detected"; credentials: DetectedGoogleCredentials }
  /** Paused on a block source that has not run; `remaining` follow it. */
  | { kind: "waiting"; blockId: string; remaining: GoogleCredentialSource[] }
  | { kind: "done"; warnings: string[] }

/** Identity metadata carried from a completed auth into project selection. */
interface PendingAccount {
  principal?: string
  accountType?: "service_account" | "user"
  credentialType?: GoogleCredentialType
  scopes?: string[]
  /** When a bare access token expires, as an ISO timestamp */
  expiresAt?: string
  credentialsPath?: string
}

/**
 * What doing a restored sign-in again returns: the common part of the
 * `google:*` results it can come from.
 */
interface ReplayResult {
  valid: boolean
  account?: {
    principal?: string
    accountType?: "service_account" | "user"
    scopes?: string[]
    expiresAt?: string
  }
  projectId?: string
  credentialsPath?: string
  credentialType?: GoogleCredentialType
  region?: string
  zone?: string
  error?: string
  sessionEnvWarning?: string
}

/** Everything needed to finish an authentication and publish block outputs. */
interface AuthCompletion extends PendingAccount {
  projectId: string
  projectName?: string
  region?: string
  zone?: string
  sessionEnvWarning?: string
}

// ---------------------------------------------------------------------------
// Public contract (plan §3) — the block component is built against this shape.
// ---------------------------------------------------------------------------

export interface UseGoogleAuthOptions {
  id: string
  project?: string | undefined
  scopes?: string[] | undefined
  oauthClientId?: string | undefined
  oauthClientSecret?: string | undefined
  oauthClientFile?: string | undefined
  defaultRegion?: string | undefined
  defaultZone?: string | undefined
  gcloudConfiguration?: string | undefined
  detectCredentials?: false | GoogleCredentialSource[] | undefined
  /** Tab to open on; validated by resolveDefaultAuthMethod. */
  defaultTab?: string | undefined
}

export interface UseGoogleAuthReturn {
  // ---- Core state -----------------------------------------------------------
  authMethod: GoogleAuthMethod
  setAuthMethod: (m: GoogleAuthMethod) => void
  authStatus: GoogleAuthStatus
  errorMessage: string | null
  /** Project-access warning from google:check-project, or a sessionEnvWarning. */
  warningMessage: string | null
  accountInfo: GoogleAccountInfo | null

  // ---- Detection state ------------------------------------------------------
  detectionStatus: GoogleDetectionStatus
  detectedCredentials: DetectedGoogleCredentials | null
  detectionWarning: string | null
  waitingForBlockId: string | null
  /**
   * The line above the sign-in form, ahead of "Check again". Null with
   * detection off: there is nothing to check again.
   */
  manualHint: string | null

  // ---- Service-account tab --------------------------------------------------
  serviceAccountKey: string
  setServiceAccountKey: (v: string) => void
  showServiceAccountKey: boolean
  setShowServiceAccountKey: (v: boolean) => void
  /** Base name of a chosen key file. The renderer never holds its contents. */
  keyFileName: string | null
  /** Absolute path of a chosen key file — what MAIN reads and validates. */
  keyFilePath: string | null
  loadKeyFromFile: () => Promise<void>
  /** Free-text project override for the SA tab. Follows the `project` prop until edited. */
  projectIdInput: string
  setProjectIdInput: (v: string) => void

  // ---- Region (secondary) ---------------------------------------------------
  selectedRegion: string
  setSelectedRegion: (v: string) => void

  // ---- gcloud tab -----------------------------------------------------------
  gcloudConfigs: GcloudConfigInfo[]
  selectedConfig: GcloudConfigInfo | null
  setSelectedConfig: (c: GcloudConfigInfo | null) => void
  loadingConfigs: boolean
  configSearch: string
  setConfigSearch: (v: string) => void
  loadGcloudConfigs: () => Promise<void>
  /** Metadata for the well-known ADC file, or null when absent. */
  adcInfo: AdcInfo | null
  adcPrincipal: AdcPrincipalLookup

  // ---- OAuth tab ------------------------------------------------------------
  /** Non-null while a loopback flow is live. Renders the "finish in the browser" card. */
  oauthFlowId: string | null
  oauthAuthUrl: string | null
  /**
   * True when neither the build default, author props/file, operator env, nor an
   * operator-picked Desktop client JSON can supply an OAuth client yet.
   */
  oauthUnavailable: boolean
  /**
   * Base name of a Desktop OAuth client JSON the operator chose in-session.
   * The renderer holds the path only — MAIN reads `installed.client_*`.
   */
  oauthClientFileName: string | null
  /** Absolute path of the operator-chosen Desktop OAuth client JSON. */
  oauthClientFilePath: string | null
  /** Opens the native file picker for a Console Desktop-app `client_secret_*.json`. */
  loadOAuthClientFromFile: () => Promise<void>
  /** Clears an operator-chosen client JSON so Sign-In falls back to props/env. */
  clearOAuthClientFile: () => void

  // ---- Project selection sub-flow -------------------------------------------
  projects: GoogleProjectInfo[]
  selectedProject: GoogleProjectInfo | null
  loadingProjects: boolean
  projectSearch: string
  setProjectSearch: (v: string) => void

  // ---- Handlers -------------------------------------------------------------
  handleServiceAccountSubmit: () => void
  handleOAuthLogin: () => Promise<void>
  handleCancelOAuth: () => void
  handleGcloudAuth: () => Promise<void>
  handleProjectSelect: (p: GoogleProjectInfo) => Promise<void>
  handleChangeProject: () => Promise<void>
  handleConfirmDetected: () => Promise<void>
  handleRejectDetected: () => void
  handleRetryDetection: () => void
  handleManualAuth: () => void
  /** Project picker Cancel: back to the success card after "Change project", otherwise start over. */
  handleCancelProjectSelect: () => void
  /** Decline insufficient-scopes detection and start Google Sign-In with required scopes. */
  handleSignInWithRequiredScopes: () => Promise<void>
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/**
 * State machine for the `<GoogleAuth>` block: three authentication tabs
 * (service-account key, Google sign-in, gcloud configuration), credential
 * auto-detection behind a confirmation gate, and project selection.
 *
 * Secret custody (plan §6): the renderer may SEND a user-pasted service-account
 * key, but MAIN owns every credential write — the session env, the materialised
 * credentials file, and the redaction registry. No `google:*` result carries
 * credential material, and this hook never calls `session:set-env`.
 *
 * Every error surfaced here is a RUNTIME error (invalid key, expired ADC, OAuth
 * denial, network failure) and renders inline via `errorMessage` /
 * `detectionWarning`. Configuration errors (duplicate id, more than one
 * `{ block: … }` source) are the block component's job via `reportError()`.
 */
export function useGoogleAuth({
  id,
  project,
  scopes,
  oauthClientId,
  oauthClientSecret,
  oauthClientFile,
  defaultRegion,
  defaultZone,
  gcloudConfiguration,
  detectCredentials = ["env", "adc"],
  defaultTab,
}: UseGoogleAuthOptions): UseGoogleAuthReturn {
  const api = useApi()
  const { registerOutputs, blockOutputs } = useRunbookContext()
  const { isReady: sessionReady } = useSession()

  // ---- Session history ------------------------------------------------------
  // The sign-in the session's history has for this block. One that can be
  // done again starts as signed in, and is done again below; one that can't
  // starts over, saying why.
  const history = useSessionHistory()
  const [restored] = useState(() => {
    const saved = parseSavedGoogleAuth(history.saved(id, "auth"))
    return saved?.status === "signed-in" ? saved : undefined
  })
  const resumes = restored !== undefined && restored.signIn.kind !== "none"
  // How the current sign-in was made: set by each sign-in, kept with it in the
  // history. Every sign-in sets a new object, which is how the restore below
  // tells that the user has moved on.
  const signInRef = useRef<GoogleSignIn>(restored?.signIn ?? { kind: "none" })

  // ---- Core auth state ------------------------------------------------------
  // The starting tab is the author's `defaultTab` (validated), not a constant.
  // Only the initial value comes from the prop — the user's tab clicks own it
  // from then on.
  const [authMethod, setAuthMethod] = useState<GoogleAuthMethod>(() =>
    resolveDefaultAuthMethod(defaultTab),
  )
  const [authStatus, setAuthStatus] = useState<GoogleAuthStatus>(() => {
    if (restored === undefined) return "pending"
    return resumes ? "authenticated" : "failed"
  })
  const [errorMessage, setErrorMessage] = useState<string | null>(() =>
    restored !== undefined && !resumes ? NOT_RESUMABLE_MESSAGE : null,
  )
  const [warningMessage, setWarningMessage] = useState<string | null>(null)
  // Warnings about the project in force: its check and its session write. A
  // new pick replaces them, so they're kept apart from the sign-in's own.
  const [projectWarnings, setProjectWarnings] = useState<readonly string[]>([])
  const [accountInfo, setAccountInfo] = useState<GoogleAccountInfo | null>(() =>
    resumes && restored
      ? omitUndefined({
          ...restored.account,
          projectId: restored.projectId || undefined,
          projectName: restored.projectName,
        })
      : null,
  )

  // ---- Detection state ------------------------------------------------------
  const [detectionStatus, setDetectionStatus] = useState<GoogleDetectionStatus>(
    detectCredentials === false || resumes ? "done" : "pending",
  )
  const [detectedCredentials, setDetectedCredentials] = useState<DetectedGoogleCredentials | null>(
    null,
  )
  const [detectionWarning, setDetectionWarning] = useState<string | null>(null)
  // Whether the last detection run found no credentials, valid or not. Drives
  // the hint above the sign-in form.
  const [nothingDetected, setNothingDetected] = useState(false)
  // Counter that re-arms the detection effect for "Check again".
  const [detectionAttempt, setDetectionAttempt] = useState(0)
  const detectionAttemptedRef = useRef(resumes)
  // For block-based detection, which block we paused the walk on.
  const [waitingForBlockId, setWaitingForBlockId] = useState<string | null>(null)
  // Sources listed AFTER the block source we paused on. Detection resumes here
  // if the block eventually runs but cannot supply usable credentials.
  const remainingSourcesRef = useRef<GoogleCredentialSource[]>([])

  // ---- Service-account tab --------------------------------------------------
  const [serviceAccountKey, setServiceAccountKey] = useState("")
  const [showServiceAccountKey, setShowServiceAccountKey] = useState(false)
  // Absolute path of a key file the user chose. The renderer holds the PATH and
  // never the contents — MAIN reads and validates the file itself (D12).
  const [keyFilePath, setKeyFilePath] = useState<string | null>(null)
  const [keyFileName, setKeyFileName] = useState<string | null>(null)
  // null until the user edits the field. Until then it follows the `project`
  // prop, which can be a template that only resolves (or changes) after mount.
  const [projectIdOverride, setProjectIdOverride] = useState<string | null>(null)
  const projectIdInput = projectIdOverride ?? project ?? ""

  // ---- Region (secondary) ---------------------------------------------------
  const [selectedRegion, setSelectedRegion] = useState(
    resumes && restored ? restored.region : (defaultRegion ?? ""),
  )

  // ---- gcloud tab -----------------------------------------------------------
  const [gcloudConfigs, setGcloudConfigs] = useState<GcloudConfigInfo[]>([])
  const [selectedConfig, setSelectedConfig] = useState<GcloudConfigInfo | null>(null)
  const choseNoConfigurationRef = useRef(false)
  const gcloudLoadInFlightRef = useRef<Promise<void> | null>(null)
  const [loadingConfigs, setLoadingConfigs] = useState(false)
  const [configSearch, setConfigSearch] = useState("")
  const [adcInfo, setAdcInfo] = useState<AdcInfo | null>(null)
  const [adcPrincipal, setAdcPrincipal] = useState<AdcPrincipalLookup>({ status: "checking" })

  // ---- OAuth tab ------------------------------------------------------------
  const [oauthFlowId, setOauthFlowId] = useState<string | null>(null)
  const [oauthAuthUrl, setOauthAuthUrl] = useState<string | null>(null)
  // Seeded from a MAIN capability probe on mount (see the effect below), NOT
  // discovered after a failed click: an author who supplies their own client id
  // is available by definition and needs no round trip (see oauthUnavailable).
  const [oauthReportedUnavailable, setOauthUnavailable] = useState(false)
  // Operator-chosen Desktop OAuth client JSON (path only — same custody rule as
  // the SA key picker). Author `oauthClientFile` wins when both are set.
  const [oauthClientFilePath, setOauthClientFilePath] = useState<string | null>(null)
  const [oauthClientFileName, setOauthClientFileName] = useState<string | null>(null)
  // Generation of the live OAuth poll loop. Every sign-in start and every
  // stopOAuthPolling bumps it, and a loop keeps going only while its own
  // generation is current. A shared "cancelled" boolean that the next sign-in
  // reset let a poll still in flight from a cancelled flow resume, and its
  // failure then cancelled the NEW flow.
  const oauthPollGenerationRef = useRef(0)
  const oauthPollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Mirrors oauthFlowId so the unmount cleanup can cancel MAIN's loopback
  // listener without taking the state value as an effect dependency.
  const oauthFlowIdRef = useRef<string | null>(null)

  const effectiveOauthClientFile = oauthClientFile || oauthClientFilePath || undefined
  const oauthUnavailable = oauthReportedUnavailable && !oauthClientId && !effectiveOauthClientFile

  // ---- Project selection ----------------------------------------------------
  const [projects, setProjects] = useState<GoogleProjectInfo[]>([])
  const [selectedProject, setSelectedProject] = useState<GoogleProjectInfo | null>(null)
  const [loadingProjects, setLoadingProjects] = useState(false)
  const [projectSearch, setProjectSearch] = useState("")

  // Credentials file MAIN materialised for the in-flight authentication. Held
  // across the `select_project` detour so the outputs published after the user
  // picks a project still name the right file.
  const pendingCredentialsPathRef = useRef<string | null>(null)

  // True only while the picker was opened by "Change project" from a green card
  // whose outputs are still live, so Cancel can return to that card instead of
  // starting over. Cleared by any commit attempt and by any output withdrawal.
  const changingProjectRef = useRef(false)

  // ---------------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------------

  /** Accumulate advisory copy without clobbering an earlier warning. */
  const appendWarning = useCallback((warning?: string | null) => {
    if (!warning) return
    setWarningMessage((prev) => (prev && prev !== warning ? `${prev}; ${warning}` : warning))
  }, [])

  /** Accumulate advisory copy about the project in force. */
  const appendProjectWarning = useCallback((warning?: string | null) => {
    if (!warning) return
    setProjectWarnings((prev) => (prev.includes(warning) ? prev : [...prev, warning]))
  }, [])

  /**
   * Stop the OAuth poll loop and release MAIN's loopback listener. Every exit
   * path (cancel, re-auth, unmount) goes through here — an abandoned flow
   * otherwise holds a listening socket until its server-side TTL expires.
   */
  const stopOAuthPolling = useCallback(
    (opts?: { cancelFlow?: boolean }) => {
      oauthPollGenerationRef.current++
      if (oauthPollTimeoutRef.current) {
        clearTimeout(oauthPollTimeoutRef.current)
        oauthPollTimeoutRef.current = null
      }
      const flowId = oauthFlowIdRef.current
      oauthFlowIdRef.current = null
      if (flowId && opts?.cancelFlow !== false) {
        void api.invoke("google:oauth-cancel", { flowId }).catch(() => {
          /* the flow's TTL cleans it up regardless */
        })
      }
    },
    [api],
  )

  /**
   * Confirm the project is readable with the credential we just registered.
   * Advisory only — the analogue of AwsAuth's region check, never fatal.
   */
  const checkProjectStatus = useCallback(
    async (projectId: string) => {
      if (!projectId) return
      try {
        // blockId: MAIN checks against THIS block's credential, not whichever
        // GoogleAuth block authenticated most recently.
        const data = await api.invoke("google:check-project", { blockId: id, projectId })
        if (data.warning) {
          appendProjectWarning(data.warning)
        }
      } catch (error) {
        console.error("Failed to check Google Cloud project status:", error)
      }
    },
    [api, id, appendProjectWarning],
  )

  /**
   * Withdraw this block's authentication contract, and drop the credential path
   * with it. Called at the START of every flow that can make MAIN materialise a
   * new credential file.
   *
   * MAIN supersedes the previous file during that IPC call, but these outputs
   * are what a `<Command googleAuthId>` actually injects, and they are not
   * rewritten until `completeAuthentication` — which on the OAuth tab in a
   * multi-project org waits for the user to pick a project. Leaving the old
   * values standing across that window let a step run against a path the app had
   * already replaced, while the card still read as green.
   *
   * `registerOutputs` REPLACES the whole values map, so the stale path goes with
   * the marker. `'false'` rather than an omitted key keeps the withdrawal
   * legible in the outputs inspector.
   *
   * With the outputs gone there is no green card left for the project picker's
   * Cancel to return to, so the "Change project" detour ends here too.
   */
  const invalidateBlockOutputs = useCallback(() => {
    changingProjectRef.current = false
    registerOutputs(id, { __AUTHENTICATED: "false" })
  }, [id, registerOutputs])

  /**
   * Publish this block's outputs in ONE call. `registerOutputs` REPLACES the
   * whole values map, so a partial second write would wipe the rest (plan §7.2).
   * `GOOGLE_APPLICATION_CREDENTIALS` is a path, not a secret — publishing it is
   * what makes multi-project `googleAuthId` routing work.
   */
  const registerBlockOutputs = useCallback(
    (result: AuthCompletion) => {
      registerOutputs(id, {
        GOOGLE_APPLICATION_CREDENTIALS: result.credentialsPath ?? "",
        // Bridges the gcloud CLI's own credential store to this same file — see
        // MAIN's buildGoogleSessionEnv. Blank for a bare access-token credential,
        // which has no file to bridge with.
        CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: result.credentialsPath ?? "",
        GOOGLE_CLOUD_PROJECT: result.projectId,
        CLOUDSDK_CORE_PROJECT: result.projectId,
        GOOGLE_PROJECT: result.projectId,
        CLOUDSDK_CORE_ACCOUNT: result.principal ?? "",
        GOOGLE_CLOUD_REGION: result.region ?? "",
        CLOUDSDK_COMPUTE_REGION: result.region ?? "",
        GOOGLE_REGION: result.region ?? "",
        CLOUDSDK_COMPUTE_ZONE: result.zone ?? "",
        GOOGLE_ZONE: result.zone ?? "",
        GOOGLE_AUTH_TYPE: result.credentialType ?? "",
        __AUTHENTICATED: "true",
      })

      // The path above is now the one steps will use, so whatever it superseded is
      // finally safe for MAIN to zero. Fire-and-forget: this is key-material
      // hygiene, never a precondition for the block being usable, and MAIN's
      // will-quit sweep is the backstop if it never lands.
      void api
        .invoke("google:credential-committed", {
          blockId: id,
          ...(result.credentialsPath ? { credentialsPath: result.credentialsPath } : {}),
        })
        .catch(() => {
          /* superseded files fall through to the will-quit sweep */
        })
    },
    [api, id, registerOutputs],
  )

  /**
   * Keep a sign-in, or a sign-out, in the session's history. Nothing is
   * recorded when it is what the history already has, as when a restored
   * sign-in is done again.
   */
  const lastSavedAuthRef = useRef(restored ? JSON.stringify(restored) : undefined)
  const recordAuth = useCallback(
    (saved: SavedGoogleAuth) => {
      const json = JSON.stringify(parseSavedGoogleAuth(saved))
      if (json === lastSavedAuthRef.current) return
      lastSavedAuthRef.current = json
      history.record(id, "auth", saved)
    },
    [history, id],
  )

  /**
   * The single success epilogue: every tab and the detection-confirm path end
   * here. MAIN has already written the session env by this point; the renderer
   * only records what happened and publishes the outputs.
   */
  const completeAuthentication = useCallback(
    async (result: AuthCompletion) => {
      if (result.credentialsPath) {
        pendingCredentialsPathRef.current = result.credentialsPath
      }
      const credentialsPath =
        result.credentialsPath ?? pendingCredentialsPathRef.current ?? undefined

      setAccountInfo({
        ...(result.projectId ? { projectId: result.projectId } : {}),
        ...(result.projectName ? { projectName: result.projectName } : {}),
        ...(result.principal ? { principal: result.principal } : {}),
        ...(result.accountType ? { accountType: result.accountType } : {}),
        ...(result.credentialType ? { credentialType: result.credentialType } : {}),
        ...(result.scopes && result.scopes.length > 0 ? { scopes: result.scopes } : {}),
        ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
        ...(credentialsPath ? { credentialsPath } : {}),
      })

      registerBlockOutputs(credentialsPath === undefined ? result : { ...result, credentialsPath })
      recordAuth({
        status: "signed-in",
        block: "google",
        signIn: signInRef.current,
        account: omitUndefined({
          principal: result.principal,
          accountType: result.accountType,
          credentialType: result.credentialType,
          scopes: result.scopes,
          expiresAt: result.expiresAt,
        }),
        projectId: result.projectId,
        ...(result.projectName ? { projectName: result.projectName } : {}),
        region: result.region ?? "",
        zone: result.zone ?? "",
      })

      setAuthStatus("authenticated")
      setDetectionStatus("done")
      setErrorMessage(null)
      appendProjectWarning(result.sessionEnvWarning)

      // A credential can authenticate without resolving a project (a gcloud
      // configuration with no `core/project`, an authorized_user document with no
      // quota project, a principal that cannot enumerate projects). The outputs
      // are still published — the credential is real — but the success card has
      // to say the project is missing, or every later `gcloud`/`terraform` call
      // fails on "The project property must be set" with nothing to point at.
      // The card's warning says so: see `shownWarning` below.
      await checkProjectStatus(result.projectId)
    },
    [registerBlockOutputs, recordAuth, appendProjectWarning, checkProjectStatus],
  )

  /**
   * Region/zone actually in force. The picker is seeded from `defaultRegion`,
   * and its "No default region" row clears it to '' — no region, NOT a fallback
   * to the prop. The zone has no picker, so it comes from `defaultZone` only.
   */
  const effectiveRegion = selectedRegion
  const effectiveZone = defaultZone ?? ""

  /**
   * Pin a project (picker click, single-project auto-select, or the `project`
   * prop after an OAuth login). MAIN owns the session-env write.
   *
   * Only the user's explicit region/zone is sent. With none, MAIN keeps the
   * ones the block authenticated with (a gcloud configuration's compute
   * defaults as MAIN read them, say) and echoes them.
   */
  const selectProject = useCallback(
    async (projectInfo: GoogleProjectInfo, account?: PendingAccount) => {
      // Any commit attempt ends a "Change project" detour: success publishes new
      // outputs, and failure closes the picker.
      changingProjectRef.current = false
      // What was said about the previous project doesn't hold for this one.
      setProjectWarnings([])
      setSelectedProject(projectInfo)
      setAuthStatus("authenticating")
      setErrorMessage(null)

      try {
        const data = await api.invoke("google:set-project", {
          blockId: id,
          projectId: projectInfo.projectId,
          ...(effectiveRegion ? { region: effectiveRegion } : {}),
          ...(effectiveZone ? { zone: effectiveZone } : {}),
        })

        if (!data.ok) {
          setAuthStatus("failed")
          setErrorMessage(data.error || `Failed to select project "${projectInfo.projectId}"`)
          return
        }

        const identity: PendingAccount = account ?? {
          ...(accountInfo?.principal ? { principal: accountInfo.principal } : {}),
          ...(accountInfo?.accountType ? { accountType: accountInfo.accountType } : {}),
          ...(accountInfo?.credentialType ? { credentialType: accountInfo.credentialType } : {}),
          ...(accountInfo?.scopes ? { scopes: accountInfo.scopes } : {}),
          ...(accountInfo?.expiresAt ? { expiresAt: accountInfo.expiresAt } : {}),
          ...(accountInfo?.credentialsPath ? { credentialsPath: accountInfo.credentialsPath } : {}),
        }

        await completeAuthentication({
          ...identity,
          projectId: projectInfo.projectId,
          projectName: data.projectName || projectInfo.displayName,
          // MAIN's answer, not the request: with nothing requested ("Change
          // project" after the gcloud tab) it keeps the region/zone this block
          // authenticated with, and the outputs must say the same.
          region: data.region ?? effectiveRegion,
          zone: data.zone ?? effectiveZone,
          ...(data.sessionEnvWarning ? { sessionEnvWarning: data.sessionEnvWarning } : {}),
        })
      } catch (error) {
        setAuthStatus("failed")
        setErrorMessage(error instanceof Error ? error.message : "Failed to select project")
      }
    },
    [api, id, effectiveRegion, effectiveZone, accountInfo, completeAuthentication],
  )

  /**
   * Fetch the projects visible to the current credential. A listing failure
   * lands in `errorMessage`, which the picker renders inline — an empty list
   * alone would read as "no projects are visible".
   */
  const loadProjects = useCallback(async () => {
    setLoadingProjects(true)
    try {
      // A LIVE loopback flow resolves main-side by flowId; after completion the
      // session env carries the credential and no handle is needed.
      const data = await api.invoke("google:projects", {
        blockId: id,
        ...(oauthFlowIdRef.current ? { flowId: oauthFlowIdRef.current } : {}),
      })
      setProjects((data.projects ?? []) as GoogleProjectInfo[])
      if (data.error) {
        setErrorMessage(data.error)
      }
    } catch (error) {
      setProjects([])
      setErrorMessage(
        error instanceof Error ? error.message : "Failed to load Google Cloud projects",
      )
    } finally {
      setLoadingProjects(false)
    }
  }, [api, id])

  // ---------------------------------------------------------------------------
  // Detection
  // ---------------------------------------------------------------------------

  /**
   * Read Google credentials out of a referenced block's outputs. Accepts a
   * credentials path, an inline credentials JSON, or a bare access token, in
   * that order; the project falls back to the block's project vars and finally
   * to the `project` prop.
   */
  const getBlockCredentials = useCallback(
    (
      blockId: string,
    ): {
      found: boolean
      creds?: { keyPath?: string; keyJson?: string; accessToken?: string; projectId?: string }
      credentialType?: GoogleCredentialType
      error?: string
    } => {
      const normalizedId = normalizeBlockId(blockId)
      const values = blockOutputs[normalizedId]?.values

      if (!values) {
        return {
          found: false,
          error: `Block "${blockId}" has not been executed yet or has no outputs`,
        }
      }

      // The script may have marked the credential sensitive; GoogleAuth needs its real value
      const outputs: Partial<Record<string, string>> = revealOutputs(values)
      const projectId =
        outputs.CLOUDSDK_CORE_PROJECT ||
        outputs.GOOGLE_CLOUD_PROJECT ||
        outputs.GOOGLE_PROJECT ||
        project ||
        undefined

      const keyPath = outputs.GOOGLE_APPLICATION_CREDENTIALS
      if (keyPath) {
        return {
          found: true,
          creds: { keyPath, ...(projectId ? { projectId } : {}) },
          credentialType: "service_account",
        }
      }

      const keyJson = outputs.GOOGLE_CREDENTIALS
      if (keyJson) {
        return {
          found: true,
          creds: { keyJson, ...(projectId ? { projectId } : {}) },
          credentialType: "service_account",
        }
      }

      const accessToken = outputs.GOOGLE_OAUTH_ACCESS_TOKEN || outputs.CLOUDSDK_AUTH_ACCESS_TOKEN
      if (accessToken) {
        return {
          found: true,
          creds: { accessToken, ...(projectId ? { projectId } : {}) },
          credentialType: "access_token",
        }
      }

      return {
        found: false,
        error: `Block "${blockId}" did not output GOOGLE_APPLICATION_CREDENTIALS, GOOGLE_CREDENTIALS, or an access token`,
      }
    },
    [blockOutputs, project],
  )

  /** Turn a `google:env-credentials` payload into a confirmation card. */
  const toDetectedCredentials = useCallback(
    (
      data: EnvDetectionPayload,
      source: "env" | "adc" | "gcloud",
      envPrefix?: string,
    ): DetectedGoogleCredentials => ({
      projectId: data.projectId ?? "",
      ...(data.projectName ? { projectName: data.projectName } : {}),
      principal: data.account?.principal ?? "",
      credentialType: data.credentialType ?? "authorized_user",
      source,
      ...(data.quotaProjectId ? { quotaProjectId: data.quotaProjectId } : {}),
      ...(data.envVar ? { envVar: data.envVar } : {}),
      ...(envPrefix ? { envPrefix } : {}),
      ...(data.path ? { path: data.path } : {}),
      ...(data.configuration ? { configuration: data.configuration } : {}),
    }),
    [],
  )

  /**
   * READ-ONLY detection against the environment, the well-known ADC file, or
   * the active gcloud configuration. Nothing is written to the session and no
   * outputs are registered until the user confirms (plan §8.3).
   */
  const tryEnvCredentials = useCallback(
    async (options?: {
      source?: "env" | "adc" | "gcloud"
      prefix?: string
    }): Promise<DetectionAttemptResult> => {
      const source = options?.source ?? "env"
      try {
        const data = await api.invoke("google:env-credentials", {
          ...(options?.prefix ? { prefix: options.prefix } : {}),
          ...(project ? { defaultProject: project } : {}),
          source,
          ...(scopes && scopes.length > 0 ? { scopes } : {}),
        })

        if (!data.found) {
          return { success: false, ...(data.error ? { error: data.error } : {}) }
        }

        // Valid identity but missing author-required scopes — stop walking sources
        // and show recovery rather than silently trying the next credential.
        if (data.insufficientScopes && data.missingScopes && data.missingScopes.length > 0) {
          return {
            success: true,
            detected: {
              ...toDetectedCredentials(data, source, options?.prefix),
              missingScopes: data.missingScopes,
              ...(data.grantedScopes ? { grantedScopes: data.grantedScopes } : {}),
            },
          }
        }

        if (!data.valid) {
          // MAIN sends the underlying failure as `warning` on this branch.
          const reason = data.warning ?? data.error
          return { success: false, foundButInvalid: true, ...(reason ? { reason } : {}) }
        }

        return {
          success: true,
          detected: toDetectedCredentials(data, source, options?.prefix),
        }
      } catch (error) {
        return {
          success: false,
          error:
            error instanceof Error ? error.message : "Failed to check Google Cloud credentials",
        }
      }
    },
    [api, project, scopes, toDetectedCredentials],
  )

  /**
   * READ-ONLY validation of credentials found in another block's outputs.
   * `registerSession: false` keeps this a probe — confirmation is what makes
   * the credential this block's.
   */
  const tryBlockCredentials = useCallback(
    async (blockId: string): Promise<DetectionAttemptResult> => {
      const result = getBlockCredentials(blockId)

      if (!result.found || !result.creds) {
        return {
          success: false,
          error: result.error || "Could not read Google Cloud credentials from block",
        }
      }

      try {
        const data = await api.invoke("google:validate-credentials", {
          blockId: id,
          ...result.creds,
          registerSession: false,
          ...(scopes && scopes.length > 0 ? { scopes } : {}),
        })

        if (data.insufficientScopes && data.missingScopes && data.missingScopes.length > 0) {
          return {
            success: true,
            detected: {
              projectId: data.projectId ?? result.creds.projectId ?? "",
              ...(data.projectName ? { projectName: data.projectName } : {}),
              principal: data.account?.principal ?? "",
              credentialType: data.credentialType ?? result.credentialType ?? "service_account",
              source: "block",
              missingScopes: data.missingScopes,
              ...(data.grantedScopes ? { grantedScopes: data.grantedScopes } : {}),
            },
          }
        }

        if (!data.valid) {
          return { success: false, error: data.error || "Block credentials are invalid" }
        }

        return {
          success: true,
          detected: {
            projectId: data.projectId ?? result.creds.projectId ?? "",
            ...(data.projectName ? { projectName: data.projectName } : {}),
            principal: data.account?.principal ?? "",
            credentialType: data.credentialType ?? result.credentialType ?? "service_account",
            source: "block",
          },
        }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to validate block credentials",
        }
      }
    },
    [api, id, scopes, getBlockCredentials],
  )

  /**
   * Walk the author's credential sources in order, stopping at the first
   * success. A block source that has NOT executed pauses the walk rather than
   * skipping ahead — the author's ordering is the priority order. Returns where
   * the walk ended without touching state; callers hand it to
   * applyDetectionOutcome once the walk has settled.
   */
  const trySourcesInOrder = useCallback(
    async (sources: GoogleCredentialSource[]): Promise<DetectionOutcome> => {
      const warnings: string[] = []

      const succeed = (detected: DetectedGoogleCredentials): DetectionOutcome => ({
        kind: "detected",
        credentials: detected,
      })

      // The block owns the per-source copy; MAIN's reason follows it, so a
      // missing file and a revoked token do not read the same.
      const pushInvalid = (copy: string, result: DetectionAttemptResult) => {
        warnings.push(result.reason ? `${copy} (${result.reason})` : copy)
      }

      for (let i = 0; i < sources.length; i++) {
        const source = sources[i]

        // 'env' — the unprefixed Google credential env vars
        if (source === "env") {
          const result = await tryEnvCredentials({ source: "env" })
          if (result.success && result.detected) {
            return succeed(result.detected)
          }
          if (result.foundButInvalid) {
            pushInvalid(
              "Google Cloud credentials in the environment are invalid or expired",
              result,
            )
          }
        }
        // 'adc' — the well-known application_default_credentials.json
        else if (source === "adc") {
          const result = await tryEnvCredentials({ source: "adc" })
          if (result.success && result.detected) {
            return succeed(result.detected)
          }
          if (result.foundButInvalid) {
            pushInvalid("Application Default Credentials are invalid or expired", result)
          }
        }
        // 'gcloud' — the ACTIVE gcloud configuration
        else if (source === "gcloud") {
          const result = await tryEnvCredentials({ source: "gcloud" })
          if (result.success && result.detected) {
            return succeed(result.detected)
          }
          if (result.foundButInvalid) {
            pushInvalid(
              "The active gcloud configuration's credentials are invalid or expired",
              result,
            )
          }
        }
        // { env: { prefix: 'PREFIX_' } } — prefixed env vars
        else if (typeof source === "object" && "env" in source) {
          const prefix = source.env?.prefix
          const result = await tryEnvCredentials({ source: "env", ...(prefix ? { prefix } : {}) })
          if (result.success && result.detected) {
            return succeed(result.detected)
          }
          if (result.foundButInvalid) {
            pushInvalid(`${prefix ?? ""}Google Cloud credentials are invalid or expired`, result)
          }
        }
        // { block: 'id' } — another block's outputs
        else if (typeof source === "object" && "block" in source) {
          const result = await tryBlockCredentials(source.block)
          if (result.success && result.detected) {
            return succeed(result.detected)
          }
          // "Has it executed?" is `values !== undefined` — `found: false` alone
          // conflates "never ran" with "ran, but produced nothing usable".
          const normalizedBlockId = normalizeBlockId(source.block)
          const blockHasExecuted = blockOutputs[normalizedBlockId]?.values !== undefined
          if (!blockHasExecuted) {
            return { kind: "waiting", blockId: source.block, remaining: sources.slice(i + 1) }
          }
          // Executed but unusable — fall through to the next source.
        }
      }

      return { kind: "done", warnings }
    },
    [tryEnvCredentials, tryBlockCredentials, blockOutputs],
  )

  const applyDetectionOutcome = useCallback((outcome: DetectionOutcome) => {
    switch (outcome.kind) {
      case "detected":
        setNothingDetected(false)
        setDetectedCredentials(outcome.credentials)
        setDetectionStatus("detected")
        return
      case "waiting":
        remainingSourcesRef.current = outcome.remaining
        setWaitingForBlockId(outcome.blockId)
        return
      case "done":
        if (outcome.warnings.length > 0) {
          setDetectionWarning(outcome.warnings.join("; "))
        }
        setNothingDetected(outcome.warnings.length === 0)
        setDetectionStatus("done")
    }
  }, [])

  // Effect #1 — run detection once the session is ready.
  useEffect(() => {
    if (detectCredentials === false || detectionAttemptedRef.current) {
      return
    }
    if (!sessionReady) {
      return
    }

    detectionAttemptedRef.current = true

    // MDX authors must write detectCredentials={false}; the string "false"
    // would arrive truthy. Anything that is neither `false` nor an array is
    // treated as "no sources" rather than iterated as a string.
    void trySourcesInOrder(Array.isArray(detectCredentials) ? detectCredentials : []).then(
      applyDetectionOutcome,
    )
    // detectionAttempt is unread: bumping it is what re-runs this effect.
  }, [detectCredentials, sessionReady, trySourcesInOrder, detectionAttempt, applyDetectionOutcome])

  // Effect #2 — resume the walk once the block we paused on has run.
  useEffect(() => {
    if (!waitingForBlockId || detectionStatus === "detected" || authStatus === "authenticated") {
      return
    }

    const normalizedId = normalizeBlockId(waitingForBlockId)
    const hasExecuted = blockOutputs[normalizedId]?.values !== undefined
    if (!hasExecuted) {
      return // still waiting
    }

    // Resume at the block's source, so an unusable block falls through to the
    // sources stashed at the pause exactly as it would in the walk.
    const remaining = remainingSourcesRef.current
    remainingSourcesRef.current = []
    void trySourcesInOrder([{ block: waitingForBlockId }, ...remaining]).then((outcome) => {
      setWaitingForBlockId(null)
      applyDetectionOutcome(outcome)
    })
  }, [
    waitingForBlockId,
    detectionStatus,
    authStatus,
    blockOutputs,
    trySourcesInOrder,
    applyDetectionOutcome,
  ])

  // ---------------------------------------------------------------------------
  // Detection handlers
  // ---------------------------------------------------------------------------

  /**
   * "Use These Credentials". MAIN re-validates (credentials may have changed
   * between detect and confirm), writes the session env, and returns metadata;
   * the outputs are registered from the CONFIRM response, never from
   * `detectedCredentials`.
   */
  const handleConfirmDetected = useCallback(async () => {
    if (!detectedCredentials) return

    setAuthStatus("authenticating")
    setErrorMessage(null)
    invalidateBlockOutputs()

    const source = detectedCredentials.source
    const resolvedProjectId = project || detectedCredentials.projectId || ""

    try {
      if (source === "env" || source === "adc" || source === "gcloud") {
        signInRef.current = omitUndefined({
          kind: "detected" as const,
          source,
          prefix: detectedCredentials.envPrefix,
          configuration: detectedCredentials.configuration,
        })
        const data = await api.invoke("google:env-credentials-confirm", {
          blockId: id,
          ...(detectedCredentials.envPrefix ? { prefix: detectedCredentials.envPrefix } : {}),
          source,
          ...(detectedCredentials.configuration
            ? { configuration: detectedCredentials.configuration }
            : {}),
          ...(detectedCredentials.principal
            ? { confirmedPrincipal: detectedCredentials.principal }
            : {}),
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ...(effectiveRegion ? { region: effectiveRegion } : {}),
          ...(effectiveZone ? { zone: effectiveZone } : {}),
          ...(scopes && scopes.length > 0 ? { scopes } : {}),
        })

        if (!data.valid) {
          if (data.insufficientScopes && data.missingScopes?.length) {
            setDetectedCredentials({
              ...detectedCredentials,
              missingScopes: data.missingScopes,
              ...(data.grantedScopes ? { grantedScopes: data.grantedScopes } : {}),
            })
            setAuthStatus("pending")
            setErrorMessage(null)
            return
          }
          setAuthStatus("failed")
          setErrorMessage(data.error || "Failed to register the detected credentials")
          return
        }

        await completeAuthentication({
          projectId: data.projectId ?? resolvedProjectId,
          ...(detectedCredentials.projectName
            ? { projectName: detectedCredentials.projectName }
            : {}),
          ...(data.account?.principal ? { principal: data.account.principal } : {}),
          ...(data.account?.accountType ? { accountType: data.account.accountType } : {}),
          credentialType: data.credentialType ?? detectedCredentials.credentialType,
          ...(data.account?.scopes ? { scopes: data.account.scopes } : {}),
          ...(data.account?.expiresAt ? { expiresAt: data.account.expiresAt } : {}),
          ...(data.credentialsPath ? { credentialsPath: data.credentialsPath } : {}),
          // The 'gcloud' and 'env' sources fall back to the configuration's or
          // env's own region/zone in MAIN; publish what MAIN wrote.
          region: data.region ?? effectiveRegion,
          zone: data.zone ?? effectiveZone,
          ...(data.sessionEnvWarning ? { sessionEnvWarning: data.sessionEnvWarning } : {}),
        })
        appendWarning(detectionWarning)
        return
      }

      if (source === "block") {
        // Only ONE { block: … } source is allowed per block (the component
        // reports a configuration error otherwise), which is what makes this
        // `find` unambiguous.
        const blockSource = Array.isArray(detectCredentials)
          ? (detectCredentials.find((s) => typeof s === "object" && "block" in s) as
              | { block: string }
              | undefined)
          : undefined

        if (blockSource) {
          signInRef.current = { kind: "block", blockId: blockSource.block }
          const blockResult = getBlockCredentials(blockSource.block)
          if (blockResult.found && blockResult.creds) {
            const data = await api.invoke("google:validate-credentials", {
              blockId: id,
              ...blockResult.creds,
              ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
              ...(effectiveRegion ? { region: effectiveRegion } : {}),
              ...(effectiveZone ? { zone: effectiveZone } : {}),
              registerSession: true,
              ...(scopes && scopes.length > 0 ? { scopes } : {}),
            })

            if (!data.valid) {
              if (data.insufficientScopes && data.missingScopes?.length) {
                setDetectedCredentials({
                  ...detectedCredentials,
                  missingScopes: data.missingScopes,
                  ...(data.grantedScopes ? { grantedScopes: data.grantedScopes } : {}),
                })
                setAuthStatus("pending")
                setErrorMessage(null)
                return
              }
              setAuthStatus("failed")
              setErrorMessage(data.error || "Failed to register the detected credentials")
              return
            }

            await completeAuthentication({
              projectId: data.projectId ?? resolvedProjectId,
              ...(data.projectName ? { projectName: data.projectName } : {}),
              ...(data.account?.principal ? { principal: data.account.principal } : {}),
              ...(data.account?.accountType ? { accountType: data.account.accountType } : {}),
              credentialType: data.credentialType ?? detectedCredentials.credentialType,
              ...(data.account?.scopes ? { scopes: data.account.scopes } : {}),
              ...(data.account?.expiresAt ? { expiresAt: data.account.expiresAt } : {}),
              ...(data.credentialsPath ? { credentialsPath: data.credentialsPath } : {}),
              region: effectiveRegion,
              zone: effectiveZone,
              ...(data.sessionEnvWarning ? { sessionEnvWarning: data.sessionEnvWarning } : {}),
            })
            appendWarning(detectionWarning)
            return
          }
        }
      }
    } catch (error) {
      setAuthStatus("failed")
      setErrorMessage(
        error instanceof Error ? error.message : "Failed to register the detected credentials",
      )
      return
    }

    setAuthStatus("failed")
    setErrorMessage("Failed to confirm the detected credentials")
  }, [
    api,
    id,
    detectedCredentials,
    detectCredentials,
    detectionWarning,
    project,
    scopes,
    effectiveRegion,
    effectiveZone,
    getBlockCredentials,
    completeAuthentication,
    appendWarning,
    invalidateBlockOutputs,
  ])

  /**
   * "Use Different Credentials". Nothing was written to the session, so there
   * is nothing to undo — just fall through to the manual tabs.
   */
  const handleRejectDetected = useCallback(() => {
    setDetectedCredentials(null)
    setDetectionWarning(null)
    setDetectionStatus("done")
    setAuthStatus("pending")
  }, [])

  /**
   * "Check again" — full reset plus a counter bump to re-fire.
   *
   * The control renders while an OAuth flow may still be live (the form subtree,
   * and with it the flow's Cancel button, unmounts the moment detection goes
   * back to 'pending'), so the flow has to be released here exactly as
   * `handleManualAuth` does. Otherwise MAIN keeps its loopback listener bound,
   * the poll loop keeps running against an unmounted card, and finishing the
   * consent screen later would flip the block to 'authenticated' for a
   * credential the user abandoned.
   */
  const handleRetryDetection = useCallback(() => {
    signInRef.current = { kind: "none" }
    stopOAuthPolling()
    setOauthFlowId(null)
    setOauthAuthUrl(null)
    setDetectedCredentials(null)
    setDetectionWarning(null)
    setDetectionStatus("pending")
    setAuthStatus("pending")
    setErrorMessage(null)
    setWarningMessage(null)
    setProjectWarnings([])
    setWaitingForBlockId(null)
    remainingSourcesRef.current = []
    detectionAttemptedRef.current = false
    setDetectionAttempt((prev) => prev + 1)
  }, [stopOAuthPolling])

  // ---------------------------------------------------------------------------
  // Tab 1 — service account key
  // ---------------------------------------------------------------------------

  /**
   * Choose a service-account key file. The renderer records the PATH ONLY.
   *
   * The key's contents are deliberately never read here: MAIN already accepts a
   * `keyPath` and reads/validates it in-process, so pulling the document into
   * React state would put `private_key` in the component tree, in DevTools, in
   * any renderer heap snapshot, and back over IPC — exactly what this block's
   * custody rule forbids. It would also fail for the common case, since
   * `file:read` only serves paths inside the workspace and keys normally live
   * in ~/Downloads.
   */
  const loadKeyFromFile = useCallback(async () => {
    try {
      const result = await api.invoke("native:show-open-dialog", {
        properties: ["openFile"],
        filters: [
          { name: "Service Account Key", extensions: ["json"] },
          { name: "All Files", extensions: ["*"] },
        ],
      })

      const filePath = result.filePaths?.[0]
      if (!filePath) return // user cancelled

      // A chosen file replaces anything pasted, so exactly one credential is
      // ever in play.
      setServiceAccountKey("")
      setKeyFilePath(filePath)
      setKeyFileName(filePath.split(/[\\/]/).pop() || filePath)
      setErrorMessage(null)
    } catch (error) {
      setAuthStatus("failed")
      setErrorMessage(error instanceof Error ? error.message : "Failed to open the file picker")
    }
  }, [api])

  /**
   * Typing or pasting a key clears a previously chosen file: the two inputs are
   * alternatives, and submit must be unambiguous about which one it sends.
   */
  const updateServiceAccountKey = useCallback((value: string) => {
    setServiceAccountKey(value)
    if (value) {
      setKeyFilePath(null)
      setKeyFileName(null)
    }
  }, [])

  const submitServiceAccountKey = useCallback(async () => {
    // A key file can be read again in a resumed session; a pasted key can't.
    signInRef.current = keyFilePath ? { kind: "key-file", keyPath: keyFilePath } : { kind: "none" }
    setAuthStatus("authenticating")
    setErrorMessage(null)
    setWarningMessage(null)
    setProjectWarnings([])
    invalidateBlockOutputs()

    // The field already shows the prop until the user edits it, so its value is
    // the whole request. Cleared, MAIN falls back to the key's own project_id.
    const requestedProject = projectIdInput.trim()

    try {
      const data = await api.invoke("google:validate-credentials", {
        blockId: id,
        // A chosen file is sent as a PATH; only a pasted key travels as JSON.
        ...(keyFilePath ? { keyPath: keyFilePath } : { keyJson: serviceAccountKey }),
        ...(requestedProject ? { projectId: requestedProject } : {}),
        ...(effectiveRegion ? { region: effectiveRegion } : {}),
        ...(effectiveZone ? { zone: effectiveZone } : {}),
        registerSession: true,
      })

      if (!data.valid) {
        setAuthStatus("failed")
        setErrorMessage(data.error || "Failed to validate the service account key")
        return
      }

      const visibleProjects = (data.projects ?? []) as GoogleProjectInfo[]
      setProjects(visibleProjects)
      pendingCredentialsPathRef.current = data.credentialsPath ?? null

      const identity: PendingAccount = {
        ...(data.account?.principal ? { principal: data.account.principal } : {}),
        ...(data.account?.accountType ? { accountType: data.account.accountType } : {}),
        credentialType: data.credentialType ?? "service_account",
        ...(data.account?.scopes ? { scopes: data.account.scopes } : {}),
        ...(data.account?.expiresAt ? { expiresAt: data.account.expiresAt } : {}),
        ...(data.credentialsPath ? { credentialsPath: data.credentialsPath } : {}),
      }

      // Publish the project MAIN actually registered (it echoes the one it wrote
      // into the session env), so `googleAuthId` steps and bare steps agree.
      const resolvedProjectId = data.projectId || requestedProject

      if (resolvedProjectId) {
        // MAIN already wrote the project into the session env during validate.
        await completeAuthentication({
          ...identity,
          projectId: resolvedProjectId,
          ...(data.projectName ? { projectName: data.projectName } : {}),
          region: effectiveRegion,
          zone: effectiveZone,
          ...(data.sessionEnvWarning ? { sessionEnvWarning: data.sessionEnvWarning } : {}),
        })
        return
      }

      if (visibleProjects.length === 1) {
        await selectProject(visibleProjects[0]!, identity)
        return
      }

      if (visibleProjects.length > 1) {
        setAccountInfo({
          ...(identity.principal ? { principal: identity.principal } : {}),
          ...(identity.accountType ? { accountType: identity.accountType } : {}),
          ...(identity.credentialType ? { credentialType: identity.credentialType } : {}),
          ...(identity.scopes ? { scopes: identity.scopes } : {}),
          ...(identity.credentialsPath ? { credentialsPath: identity.credentialsPath } : {}),
        })
        appendWarning(data.sessionEnvWarning)
        setAuthStatus("select_project")
        return
      }

      // A validated credential the caller cannot enumerate projects for: still
      // authenticated, just without a project to pin.
      await completeAuthentication({
        ...identity,
        projectId: "",
        region: effectiveRegion,
        zone: effectiveZone,
        ...(data.sessionEnvWarning ? { sessionEnvWarning: data.sessionEnvWarning } : {}),
      })
    } catch (error) {
      setAuthStatus("failed")
      setErrorMessage(error instanceof Error ? error.message : "Failed to connect to server")
    }
  }, [
    api,
    id,
    serviceAccountKey,
    keyFilePath,
    projectIdInput,
    effectiveRegion,
    effectiveZone,
    completeAuthentication,
    selectProject,
    appendWarning,
    invalidateBlockOutputs,
  ])

  const handleServiceAccountSubmit = useCallback(() => {
    if (!serviceAccountKey.trim() && !keyFilePath) {
      setAuthStatus("failed")
      setErrorMessage("A service account key JSON is required")
      return
    }
    void submitServiceAccountKey()
  }, [serviceAccountKey, keyFilePath, submitServiceAccountKey])

  // ---------------------------------------------------------------------------
  // Tab 2 — Google sign-in (loopback OAuth)
  // ---------------------------------------------------------------------------

  /**
   * Finish an OAuth login. The poll result is METADATA-ONLY: MAIN has already
   * exchanged the code, materialised the ADC file, and written the session env.
   */
  const finishOAuth = useCallback(
    async (data: {
      account?: { principal: string; accountType: "service_account" | "user"; scopes?: string[] }
      projectId?: string
      credentialsPath?: string
      projects?: GoogleProjectInfo[]
      scopes?: string[]
      region?: string
      zone?: string
      sessionEnvWarning?: string
    }) => {
      const visibleProjects = (data.projects ?? []) as GoogleProjectInfo[]
      setProjects(visibleProjects)
      pendingCredentialsPathRef.current = data.credentialsPath ?? null

      // The loopback listener is finished; only a LIVE flow keeps an id.
      oauthFlowIdRef.current = null
      setOauthFlowId(null)
      setOauthAuthUrl(null)

      const grantedScopes = data.scopes ?? data.account?.scopes
      const identity: PendingAccount = {
        ...(data.account?.principal ? { principal: data.account.principal } : {}),
        ...(data.account?.accountType ? { accountType: data.account.accountType } : {}),
        credentialType: "authorized_user",
        ...(grantedScopes ? { scopes: grantedScopes } : {}),
        ...(data.credentialsPath ? { credentialsPath: data.credentialsPath } : {}),
      }

      if (project) {
        const pinned = visibleProjects.find((p) => p.projectId === project) ?? {
          projectId: project,
          displayName: project,
        }
        await selectProject(pinned, identity)
        return
      }

      if (visibleProjects.length === 1) {
        await selectProject(visibleProjects[0]!, identity)
        return
      }

      if (visibleProjects.length > 1) {
        setAccountInfo({
          ...(identity.principal ? { principal: identity.principal } : {}),
          ...(identity.accountType ? { accountType: identity.accountType } : {}),
          ...(identity.credentialType ? { credentialType: identity.credentialType } : {}),
          ...(identity.scopes ? { scopes: identity.scopes } : {}),
          ...(identity.credentialsPath ? { credentialsPath: identity.credentialsPath } : {}),
        })
        appendWarning(data.sessionEnvWarning)
        setAuthStatus("select_project")
        return
      }

      // No project list to choose from — MAIN's resolved project (if any) stands,
      // and so do the region/zone it wrote on completion.
      await completeAuthentication({
        ...identity,
        projectId: data.projectId ?? "",
        region: data.region ?? "",
        zone: data.zone ?? "",
        ...(data.sessionEnvWarning ? { sessionEnvWarning: data.sessionEnvWarning } : {}),
      })
    },
    [project, selectProject, completeAuthentication, appendWarning],
  )

  /**
   * Poll the loopback flow. The loop's generation is checked before AND after
   * every await, and the pending timeout is cleared on unmount, so a torn-down
   * block never writes state or leaves MAIN's listener open, and a superseded
   * loop can never fail or cancel the flow that replaced it.
   */
  const pollOAuthCompletion = useCallback(
    (flowId: string, generation: number) => {
      let attempts = 0
      const superseded = () => generation !== oauthPollGenerationRef.current

      /**
       * Every terminal renderer path goes through `stopOAuthPolling`, which is
       * what actually issues `google:oauth-cancel`. Abandoning the flow without
       * it leaves MAIN's loopback listener bound for the rest of its TTL — and if
       * the user then finishes consent in the still-open browser tab, the
       * exchanged refresh token sits in main-process memory with nothing left to
       * collect or reap it.
       *
       * Only a current loop gets here (every caller checks `superseded()` after
       * its last await), so the flow `stopOAuthPolling` cancels is this one.
       */
      const fail = (message: string) => {
        stopOAuthPolling()
        setOauthFlowId(null)
        setOauthAuthUrl(null)
        setAuthStatus("failed")
        setErrorMessage(message)
      }

      const poll = async () => {
        if (superseded()) return

        try {
          // The region/zone ride along because MAIN writes them on completion:
          // with no project to pick, no set-project follows to write them.
          const data = await api.invoke("google:oauth-poll", {
            flowId,
            blockId: id,
            ...(effectiveRegion ? { region: effectiveRegion } : {}),
            ...(effectiveZone ? { zone: effectiveZone } : {}),
          })

          if (superseded()) return

          if (data.status === "pending") {
            if (attempts >= OAUTH_POLL_MAX_ATTEMPTS) {
              fail("Google sign-in timed out. Please try again.")
              return
            }
            attempts++
            oauthPollTimeoutRef.current = setTimeout(() => {
              void poll()
            }, OAUTH_POLL_INTERVAL_MS)
            return
          }

          if (data.status === "complete") {
            await finishOAuth(data as Parameters<typeof finishOAuth>[0])
            return
          }

          if (data.status === "expired") {
            fail("Authorization request expired. Please try again.")
            return
          }

          fail(data.error || "Google sign-in failed")
        } catch (error) {
          if (superseded()) return
          fail(error instanceof Error ? error.message : "Failed to check the sign-in status")
        }
      }

      void poll()
    },
    [api, id, effectiveRegion, effectiveZone, finishOAuth, stopOAuthPolling],
  )

  /**
   * Choose a Desktop-app OAuth client JSON (`{ "installed": { client_id,
   * client_secret, … } }`). Path only — MAIN parses it at oauth-start, so the
   * secret never enters the renderer (same custody rule as the SA key picker).
   */
  const loadOAuthClientFromFile = useCallback(async () => {
    try {
      const result = await api.invoke("native:show-open-dialog", {
        properties: ["openFile"],
        filters: [
          { name: "Desktop OAuth client JSON", extensions: ["json"] },
          { name: "All Files", extensions: ["*"] },
        ],
      })

      const filePath = result.filePaths?.[0]
      if (!filePath) return // user cancelled

      setOauthClientFilePath(filePath)
      setOauthClientFileName(filePath.split(/[\\/]/).pop() || filePath)
      setOauthUnavailable(false)
      setErrorMessage(null)
    } catch (error) {
      setAuthStatus("failed")
      setErrorMessage(error instanceof Error ? error.message : "Failed to open the file picker")
    }
  }, [api])

  const clearOAuthClientFile = useCallback(() => {
    // Clearing the path re-runs the oauth-available probe effect below, which
    // owns the author-prop short-circuit, the cancellation guard, and the
    // failure policy.
    setOauthClientFilePath(null)
    setOauthClientFileName(null)
  }, [])

  const handleOAuthLogin = useCallback(async () => {
    // Taken BEFORE oauth-start, so a stop while it is in flight (unmount,
    // re-authenticate) still keeps this flow's poll loop from starting.
    const generation = ++oauthPollGenerationRef.current
    signInRef.current = { kind: "none" }
    setAuthStatus("authenticating")
    setErrorMessage(null)
    setWarningMessage(null)
    setProjectWarnings([])
    // Withdrawn up front, not on completion: consent happens in a browser and the
    // block sits in this state for as long as the user takes.
    invalidateBlockOutputs()

    try {
      // MAIN resolves the Desktop client (props / file / env / build default)
      // and owns scopes defaults; only author/operator overrides are sent, so a
      // build's registered client never round-trips the renderer. A clientFile
      // path is read in MAIN — its secret never enters the renderer.
      const data = await api.invoke("google:oauth-start", {
        ...(oauthClientId ? { clientId: oauthClientId } : {}),
        ...(oauthClientSecret ? { clientSecret: oauthClientSecret } : {}),
        ...(effectiveOauthClientFile ? { clientFile: effectiveOauthClientFile } : {}),
        ...(scopes && scopes.length > 0 ? { scopes } : {}),
      })

      if (!data.flowId || !data.authUrl) {
        if (OAUTH_NOT_CONFIGURED_PATTERN.test(data.error ?? "")) {
          setOauthUnavailable(true)
        }
        setAuthStatus("failed")
        setErrorMessage(data.error || "Failed to start Google sign-in")
        return
      }

      oauthFlowIdRef.current = data.flowId
      setOauthFlowId(data.flowId)
      setOauthAuthUrl(data.authUrl)

      try {
        await api.invoke("native:open-external", { url: data.authUrl })
      } catch (error) {
        // Not fatal — the card renders the URL so the user can open it manually.
        console.error("Failed to open the Google sign-in URL:", error)
      }

      pollOAuthCompletion(data.flowId, generation)
    } catch (error) {
      setAuthStatus("failed")
      setErrorMessage(error instanceof Error ? error.message : "Failed to connect to server")
    }
  }, [
    api,
    oauthClientId,
    oauthClientSecret,
    effectiveOauthClientFile,
    scopes,
    pollOAuthCompletion,
    invalidateBlockOutputs,
  ])

  const handleCancelOAuth = useCallback(() => {
    stopOAuthPolling()
    setOauthFlowId(null)
    setOauthAuthUrl(null)
    setAuthStatus("pending")
    setErrorMessage(null)
  }, [stopOAuthPolling])

  /**
   * Decline an insufficient-scopes detection and start Google Sign-In with the
   * author's required scopes. When Sign-In still has no client (and the operator
   * has not picked a Desktop JSON yet) the insufficient-scopes card shows the
   * gcloud --scopes command instead; this handler is a no-op for that path
   * beyond clearing the detection card.
   */
  const handleSignInWithRequiredScopes = useCallback(async () => {
    handleRejectDetected()
    if (oauthUnavailable && !oauthClientId && !effectiveOauthClientFile) {
      return
    }
    setAuthMethod("oauth")
    await handleOAuthLogin()
  }, [
    handleRejectDetected,
    oauthUnavailable,
    oauthClientId,
    effectiveOauthClientFile,
    handleOAuthLogin,
  ])

  // Cleanup on unmount: stop polling and release MAIN's loopback listener.
  useEffect(() => {
    return () => {
      stopOAuthPolling()
    }
  }, [stopOAuthPolling])

  /**
   * Ask MAIN on mount, and again whenever an operator-picked client JSON is
   * cleared, whether an OAuth client is resolvable (build default or operator
   * env). Author props/file and an in-session operator pick skip the probe —
   * those are available by definition. When nothing is configured the Sign-In
   * tab stays selectable and OAuthFlow offers a Desktop client JSON picker
   * (plus the GOOGLE_OAUTH_CLIENT_CREDENTIALS env hint).
   */
  useEffect(() => {
    if (oauthClientId || oauthClientFile || oauthClientFilePath) {
      return
    }

    let cancelled = false
    void api
      .invoke("google:oauth-available", {})
      .then((data) => {
        if (!cancelled) setOauthUnavailable(data?.available !== true)
      })
      .catch(() => {
        // Probe unavailable: leave Sign-In selectable and let oauth-start (or
        // the Desktop client picker) have the last word.
      })

    return () => {
      cancelled = true
    }
  }, [api, oauthClientId, oauthClientFile, oauthClientFilePath])

  // ---------------------------------------------------------------------------
  // Tab 3 — gcloud configuration
  // ---------------------------------------------------------------------------

  const requiredScopesKey = (scopes ?? []).join(SCOPE_SEPARATOR)
  const lookUpAdcPrincipal = useCallback(async (): Promise<AdcPrincipalLookup> => {
    try {
      const requiredScopes = requiredScopesKey
        ? { scopes: requiredScopesKey.split(SCOPE_SEPARATOR) }
        : {}
      const detection = await api.invoke("google:env-credentials", {
        source: "adc",
        ...requiredScopes,
      })
      return toAdcPrincipalLookup(detection)
    } catch (error) {
      return { status: "unusable", reason: describeFailure(error) }
    }
  }, [api, requiredScopesKey])

  const showGcloudListing = useCallback(
    (list: GcloudConfigInfo[], adc: AdcInfo | null, lookup: AdcPrincipalLookup) => {
      setGcloudConfigs(list)
      setAdcInfo(adc)
      setAdcPrincipal(lookup)
      const usable = configurationsUsableWith(list, lookup)
      setSelectedConfig((previous) =>
        choseNoConfigurationRef.current
          ? null
          : chooseConfiguration(usable, previous?.name, gcloudConfiguration),
      )
    },
    [gcloudConfiguration],
  )

  const selectConfiguration = useCallback((configuration: GcloudConfigInfo | null) => {
    choseNoConfigurationRef.current = configuration === null
    setSelectedConfig(configuration)
  }, [])

  const showGcloudListingFailure = useCallback((error: unknown) => {
    console.error("Failed to load gcloud configurations:", error)
    setGcloudConfigs([])
    setSelectedConfig(null)
    setAdcPrincipal({ status: "unusable", reason: describeFailure(error) })
  }, [])

  const readAndShowGcloudListing = useCallback(async () => {
    setLoadingConfigs(true)
    setAdcPrincipal({ status: "checking" })
    try {
      const data = await api.invoke("google:gcloud-configurations", {})
      const list = (data.configurations ?? []) as GcloudConfigInfo[]
      const adc = (data.adc as AdcInfo | undefined) ?? null
      const lookup: AdcPrincipalLookup = adc ? await lookUpAdcPrincipal() : { status: "missing" }
      showGcloudListing(list, adc, lookup)
    } catch (error) {
      showGcloudListingFailure(error)
    } finally {
      setLoadingConfigs(false)
    }
  }, [api, lookUpAdcPrincipal, showGcloudListing, showGcloudListingFailure])

  const loadGcloudConfigs = useCallback(() => {
    gcloudLoadInFlightRef.current ??= readAndShowGcloudListing().finally(() => {
      gcloudLoadInFlightRef.current = null
    })
    return gcloudLoadInFlightRef.current
  }, [readAndShowGcloudListing])

  const handleGcloudAuth = useCallback(async () => {
    if (adcPrincipal.status !== "signed-in") {
      setAuthStatus("failed")
      setErrorMessage(NO_USABLE_ADC_MESSAGE)
      return
    }

    const configuration = selectedConfig ? { configuration: selectedConfig.name } : {}
    signInRef.current = { kind: "gcloud", ...configuration }
    setAuthStatus("authenticating")
    setErrorMessage(null)
    setWarningMessage(null)
    setProjectWarnings([])
    invalidateBlockOutputs()

    const requestedProject = project || selectedConfig?.project || ""

    try {
      // Only the user's explicit region/zone is sent, never this listing's. With
      // none, MAIN falls back to the configuration's compute defaults as it
      // reads them now (the listing may predate a `gcloud config set
      // compute/region`), keeps them on the block's credential for any
      // set-project that follows, and echoes what it wrote.
      const data = await api.invoke("google:gcloud-auth", {
        blockId: id,
        ...configuration,
        ...(adcPrincipal.principal ? { confirmedPrincipal: adcPrincipal.principal } : {}),
        ...(requestedProject ? { projectId: requestedProject } : {}),
        ...(effectiveRegion ? { region: effectiveRegion } : {}),
        ...(effectiveZone ? { zone: effectiveZone } : {}),
        ...(scopes && scopes.length > 0 ? { scopes } : {}),
      })

      if (!data.valid) {
        setAuthStatus("failed")
        setErrorMessage(
          data.error || "Failed to authenticate with the Application Default Credentials",
        )
        return
      }

      // Keep the visible projects so "Change project" needs no extra round trip.
      const visibleProjects = (data.projects ?? []) as GoogleProjectInfo[]
      setProjects(visibleProjects)
      pendingCredentialsPathRef.current = data.credentialsPath ?? null

      const identity: PendingAccount = {
        ...(data.account?.principal ? { principal: data.account.principal } : {}),
        ...(data.account?.accountType ? { accountType: data.account.accountType } : {}),
        credentialType: adcInfo?.type ?? "authorized_user",
        ...(data.account?.scopes ? { scopes: data.account.scopes } : {}),
        ...(data.account?.expiresAt ? { expiresAt: data.account.expiresAt } : {}),
        ...(data.credentialsPath ? { credentialsPath: data.credentialsPath } : {}),
      }

      const resolvedProjectId = data.projectId ?? requestedProject

      // A gcloud configuration need not set `core/project`. When it does not,
      // this tab routes into project selection exactly like the other two
      // rather than reporting success with a blank GOOGLE_CLOUD_PROJECT.
      if (resolvedProjectId) {
        await completeAuthentication({
          ...identity,
          projectId: resolvedProjectId,
          // MAIN's answer, not the request.
          region: data.region ?? "",
          zone: data.zone ?? "",
          ...(data.sessionEnvWarning ? { sessionEnvWarning: data.sessionEnvWarning } : {}),
        })
        return
      }

      // Both project routes below end in a set-project, which sends only the
      // explicit region/zone too, so MAIN's stay in force through the picker.
      if (visibleProjects.length === 1) {
        await selectProject(visibleProjects[0]!, identity)
        return
      }

      if (visibleProjects.length > 1) {
        setAccountInfo({
          ...(identity.principal ? { principal: identity.principal } : {}),
          ...(identity.accountType ? { accountType: identity.accountType } : {}),
          ...(identity.credentialType ? { credentialType: identity.credentialType } : {}),
          ...(identity.scopes ? { scopes: identity.scopes } : {}),
          ...(identity.credentialsPath ? { credentialsPath: identity.credentialsPath } : {}),
        })
        appendWarning(data.sessionEnvWarning)
        setAuthStatus("select_project")
        return
      }

      // Authenticated, but nothing anywhere names a project. completeAuthentication
      // says so on the success card instead of pretending the block is ready.
      await completeAuthentication({
        ...identity,
        projectId: "",
        region: data.region ?? "",
        zone: data.zone ?? "",
        ...(data.sessionEnvWarning ? { sessionEnvWarning: data.sessionEnvWarning } : {}),
      })
    } catch (error) {
      setAuthStatus("failed")
      setErrorMessage(error instanceof Error ? error.message : "Failed to connect to server")
    }
  }, [
    api,
    id,
    selectedConfig,
    adcPrincipal,
    adcInfo,
    project,
    scopes,
    effectiveRegion,
    effectiveZone,
    completeAuthentication,
    selectProject,
    appendWarning,
    invalidateBlockOutputs,
  ])

  // ---------------------------------------------------------------------------
  // Project selection + reset
  // ---------------------------------------------------------------------------

  const handleProjectSelect = useCallback(
    async (p: GoogleProjectInfo) => {
      await selectProject(p)
    },
    [selectProject],
  )

  /** From the success card: go back to the picker, loading it if it is empty. */
  const handleChangeProject = useCallback(async () => {
    setErrorMessage(null)
    setProjectSearch("")
    changingProjectRef.current = true
    setAuthStatus("select_project")
    if (projects.length === 0) {
      await loadProjects()
    }
  }, [projects.length, loadProjects])

  /** "Re-authenticate": clear everything and land back on the manual tabs. */
  const handleManualAuth = useCallback(() => {
    signInRef.current = { kind: "none" }
    stopOAuthPolling()
    // The card going blue has to take the block's outputs with it, or steps keep
    // injecting the credential this reset exists to replace.
    invalidateBlockOutputs()
    recordAuth({ status: "signed-out" })
    setAuthStatus("pending")
    setErrorMessage(null)
    setWarningMessage(null)
    setProjectWarnings([])
    setAccountInfo(null)
    setProjects([])
    setSelectedProject(null)
    setProjectSearch("")
    setOauthFlowId(null)
    setOauthAuthUrl(null)
    setDetectedCredentials(null)
    setDetectionWarning(null)
    setNothingDetected(false)
    setDetectionStatus("done")
    setWaitingForBlockId(null)
    remainingSourcesRef.current = []
    pendingCredentialsPathRef.current = null
  }, [stopOAuthPolling, invalidateBlockOutputs, recordAuth])

  /**
   * The project picker's Cancel. Backing out of "Change project" returns to the
   * success card: the committed credential and its outputs were never touched.
   * Cancelling the picker a fresh authentication routed into has nothing
   * committed to return to, so that starts over.
   */
  const handleCancelProjectSelect = useCallback(() => {
    if (changingProjectRef.current) {
      changingProjectRef.current = false
      setProjectSearch("")
      setErrorMessage(null)
      setAuthStatus("authenticated")
      return
    }
    handleManualAuth()
  }, [handleManualAuth])

  // ---------------------------------------------------------------------------
  // Resuming a session
  // ---------------------------------------------------------------------------

  /**
   * Do the restored sign-in again, the way it was first made: the session's
   * history says it worked when the session was last open, and the credential
   * it named is still where it was, but MAIN has to read it again to write the
   * session env, materialise its file and know the block's credential. The
   * card shows the sign-in meanwhile, and the outputs follow once it is done.
   *
   * A read-only check of the credential comes first, so a credential that now
   * signs in as someone else never reaches the session env. That sign-in is
   * recorded as signed out. Any other failure sends the block back to sign-in
   * but keeps the history as it was, since a network failure or a missing file
   * may pass, and the next resume tries again.
   *
   * One from another block's outputs waits for that block to have its outputs
   * back. One that can't be done again is recorded as signed out, so the next
   * resume starts over without saying so again.
   */
  const [restoredAtMount] = useState(restored)
  const replayStartedRef = useRef(false)
  useEffect(() => {
    if (restoredAtMount === undefined || replayStartedRef.current) return
    const signIn = restoredAtMount.signIn
    if (signIn.kind === "none") {
      replayStartedRef.current = true
      recordAuth({ status: "signed-out" })
      return
    }
    if (
      signIn.kind === "block" &&
      blockOutputs[normalizeBlockId(signIn.blockId)]?.values === undefined
    ) {
      return
    }
    replayStartedRef.current = true

    // Any sign-in or reset since replaces signInRef's object.
    const current = () => signInRef.current === signIn
    const fail = (message: string) => {
      if (!current()) return
      signInRef.current = { kind: "none" }
      invalidateBlockOutputs()
      setAccountInfo(null)
      setAuthStatus("failed")
      setErrorMessage(message)
    }
    const failWith = (reason: string) =>
      fail(
        `The Google sign-in from the last time this session was open could not be done again (${reason}). Sign in again.`,
      )

    const projectId = restoredAtMount.projectId || project || ""
    const placement = {
      ...(projectId ? { projectId } : {}),
      ...(restoredAtMount.region ? { region: restoredAtMount.region } : {}),
      ...(restoredAtMount.zone ? { zone: restoredAtMount.zone } : {}),
    }
    const scopeParams = scopes && scopes.length > 0 ? { scopes } : {}

    const blockCredentials = (blockId: string) => {
      const fromBlock = getBlockCredentials(blockId)
      if (!fromBlock.found || !fromBlock.creds) {
        return fromBlock.error ?? `block "${blockId}" has no Google credentials`
      }
      return fromBlock.creds
    }

    // Who the credential signs in as now, with nothing written.
    const check = async (): Promise<ReplayResult | string> => {
      switch (signIn.kind) {
        case "detected":
        case "gcloud": {
          const detected = await api.invoke("google:env-credentials", {
            source: signIn.kind === "gcloud" ? gcloudReplaySource(signIn) : signIn.source,
            ...(signIn.kind === "detected" && signIn.prefix ? { prefix: signIn.prefix } : {}),
            ...(signIn.configuration ? { configuration: signIn.configuration } : {}),
            ...scopeParams,
          })
          if (!detected.found) return detected.error ?? "the credential is no longer there"
          return omitUndefined({
            valid: detected.valid ?? false,
            account: detected.account,
            error: detected.error,
          })
        }
        case "key-file":
          return api.invoke("google:validate-credentials", {
            keyPath: signIn.keyPath,
            ...placement,
          })
        case "block": {
          const creds = blockCredentials(signIn.blockId)
          if (typeof creds === "string") return creds
          return api.invoke("google:validate-credentials", {
            ...creds,
            ...placement,
            ...scopeParams,
          })
        }
      }
    }

    const savedPrincipal = restoredAtMount.account.principal
    const savedAccount = savedPrincipal ? { confirmedPrincipal: savedPrincipal } : {}
    const signInAgain = async (): Promise<ReplayResult | string> => {
      switch (signIn.kind) {
        case "detected":
          return api.invoke("google:env-credentials-confirm", {
            blockId: id,
            source: signIn.source,
            ...(signIn.prefix ? { prefix: signIn.prefix } : {}),
            ...(signIn.configuration ? { configuration: signIn.configuration } : {}),
            ...savedAccount,
            ...placement,
            ...scopeParams,
          })
        case "gcloud":
          return api.invoke("google:gcloud-auth", {
            blockId: id,
            ...(signIn.configuration ? { configuration: signIn.configuration } : {}),
            ...savedAccount,
            ...placement,
            ...scopeParams,
          })
        case "key-file":
          return api.invoke("google:validate-credentials", {
            blockId: id,
            keyPath: signIn.keyPath,
            ...placement,
            registerSession: true,
          })
        case "block": {
          const creds = blockCredentials(signIn.blockId)
          if (typeof creds === "string") return creds
          return api.invoke("google:validate-credentials", {
            blockId: id,
            ...creds,
            ...placement,
            registerSession: true,
            ...scopeParams,
          })
        }
      }
    }

    void (async () => {
      const checked = await check()
      if (!current()) return
      if (typeof checked === "string") return failWith(checked)
      if (!checked.valid) return failWith(checked.error ?? "the credential was refused")
      const principal = checked.account?.principal
      if (savedPrincipal && principal && principal !== savedPrincipal) {
        recordAuth({ status: "signed-out" })
        return fail(
          `The Google credential this session signed in with now belongs to ${principal}, not ${savedPrincipal}. Sign in again.`,
        )
      }
      const data = await signInAgain()
      if (!current()) return
      if (typeof data === "string") return failWith(data)
      if (!data.valid) return failWith(data.error ?? "the credential was refused")
      const account = data.account
      await completeAuthentication({
        ...omitUndefined({
          principal: account?.principal ?? restoredAtMount.account.principal,
          accountType: account?.accountType ?? restoredAtMount.account.accountType,
          credentialType: data.credentialType ?? restoredAtMount.account.credentialType,
          scopes: account?.scopes ?? restoredAtMount.account.scopes,
          expiresAt: account?.expiresAt,
          credentialsPath: data.credentialsPath,
          projectName: restoredAtMount.projectName,
          sessionEnvWarning: data.sessionEnvWarning,
        }),
        projectId: data.projectId ?? projectId,
        region: data.region ?? restoredAtMount.region,
        zone: data.zone ?? restoredAtMount.zone,
      })
    })().catch((error: unknown) => {
      failWith(error instanceof Error ? error.message : "it could not be checked")
    })
  }, [
    api,
    id,
    project,
    scopes,
    restoredAtMount,
    blockOutputs,
    getBlockCredentials,
    invalidateBlockOutputs,
    completeAuthentication,
    recordAuth,
  ])

  // A credential can authenticate without resolving a project (a gcloud
  // configuration with no `core/project`, an authorized_user document with no
  // quota project, a principal that cannot enumerate projects). The outputs
  // are still published (the credential is real) but the success card has to
  // say the project is missing, or every later `gcloud`/`terraform` call fails
  // on "The project property must be set" with nothing to point at. Worked out
  // from the state, so it goes as soon as a project is picked.
  const noProject = authStatus === "authenticated" && !accountInfo?.projectId
  const shownWarning =
    [warningMessage, ...projectWarnings, noProject ? NO_PROJECT_WARNING : null]
      .filter(Boolean)
      .join("; ") || null

  return {
    // Core state
    authMethod,
    setAuthMethod,
    authStatus,
    errorMessage,
    warningMessage: shownWarning,
    accountInfo,

    // Detection state
    detectionStatus,
    detectedCredentials,
    detectionWarning,
    waitingForBlockId,
    manualHint:
      detectCredentials === false
        ? null
        : signInHint({ invalidDetected: detectionWarning !== null, nothingDetected }),

    // Service-account tab
    serviceAccountKey,
    setServiceAccountKey: updateServiceAccountKey,
    showServiceAccountKey,
    setShowServiceAccountKey,
    keyFileName,
    keyFilePath,
    loadKeyFromFile,
    projectIdInput,
    setProjectIdInput: setProjectIdOverride,

    // Region
    selectedRegion,
    setSelectedRegion,

    // gcloud tab
    gcloudConfigs,
    selectedConfig,
    setSelectedConfig: selectConfiguration,
    loadingConfigs,
    configSearch,
    setConfigSearch,
    loadGcloudConfigs,
    adcInfo,
    adcPrincipal,

    // OAuth tab
    oauthFlowId,
    oauthAuthUrl,
    oauthUnavailable,
    oauthClientFileName,
    oauthClientFilePath,
    loadOAuthClientFromFile,
    clearOAuthClientFile,

    // Project selection
    projects,
    selectedProject,
    loadingProjects,
    projectSearch,
    setProjectSearch,

    // Handlers
    handleServiceAccountSubmit,
    handleOAuthLogin,
    handleCancelOAuth,
    handleGcloudAuth,
    handleProjectSelect,
    handleChangeProject,
    handleConfirmDetected,
    handleRejectDetected,
    handleRetryDetection,
    handleManualAuth,
    handleCancelProjectSelect,
    handleSignInWithRequiredScopes,
  }
}
