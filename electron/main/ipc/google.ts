/**
 * IPC handlers for Google Cloud authentication.
 *
 * Bridges Electron ipcMain to the Google auth domain module: service-account
 * key validation, the loopback OAuth flow, gcloud-configuration auth, ambient
 * credential detection, and project selection.
 *
 * Custody (plan §6): the renderer may SEND a secret the user pasted, but no
 * `google:*` result ever returns credential material. MAIN materialises the
 * credentials file, writes the session env, and hands back metadata only —
 * the discipline github.ts follows, not the raw-key round trip aws.ts performs.
 * Two rules follow from that and are load bearing here:
 *   1. every secret is `registerSecret`ed BEFORE anything that could throw with
 *      the material in its message, and every outbound `error` string goes
 *      through `redactSecrets` (a JSON parse failure or a JWT signing error can
 *      otherwise carry a private key);
 *   2. a session-env write that fails must never void a credential that just
 *      validated — it degrades to `sessionEnvWarning` copy on the success card.
 *
 * All errors surfaced from here are RUNTIME errors per AGENTS.md: they render
 * inline in the block, never via reportError().
 */
import { ipcMain } from "electron"
import { Cause, Exit, Option } from "effect"
import { runtime, sessionManager } from "./runtime.ts"
import {
  validateServiceAccountKey,
  validateAccessToken,
  validateAdcDocument,
  readCredentialFile,
  readCredentialFileContents,
  listGcloudConfigurations,
  readApplicationDefaultCredentials,
  startOAuthFlow,
  pollOAuthFlow,
  cancelOAuthFlow,
  listProjects,
  checkProject,
  detectEnvCredentials,
  DEFAULT_GOOGLE_SCOPES,
  ENV_PREFIX_PATTERN,
  isOAuthClientConfigured,
  resolveOAuthClient,
} from "../../../src/domain/google/auth.ts"
import { credentialTypeFromDocumentType } from "../../../src/domain/google/gcloud-config.ts"
import {
  differsFromConfirmedPrincipal,
  namesAnotherAccount,
} from "../../../src/domain/google/account-mismatch.ts"
import {
  evaluateRequiredGoogleScopes,
  insufficientScopesErrorMessage,
} from "../../../src/domain/google/scopes.ts"
import type {
  AdcInfo,
  GcloudConfiguration,
  GoogleCredentialRef,
  GoogleIdentity,
  GoogleProject,
} from "../../../src/services/GoogleClient.ts"
import type {
  AdcInfoIpc,
  GcloudConfigurationIpc,
  GoogleAccountInfo,
  GoogleCredentialTypeIpc,
  GoogleProjectIpc,
} from "../../shared/channels.ts"
import {
  activeCredentialFor,
  commitCredential,
  identityKeyFor,
  materializeForIdentity,
  setActiveCredential,
  type ActiveGoogleCredential,
} from "./google-credential-registry.ts"
import {
  commitBlockProject,
  sessionEnvForCredential,
  type GoogleSessionEnvChange,
} from "./google-session-env.ts"
import { redactSecrets, registerSecret } from "../../../src/domain/vcs/redact.ts"
import { makeLogger } from "../logger.ts"
import { sendAsGoogle } from "../../../src/domain/send-as-me/send.ts"
import type { HttpRequest } from "../../../src/services/HttpRequest.ts"
import { errorMessage } from "../../../src/errors/message.ts"

const log = makeLogger("ipc:google")

/** Which ambient location a detection request should read. */
type DetectionSource = "env" | "adc" | "gcloud"

// ---------------------------------------------------------------------------
// Main-process credential state
//
// The per-block credential registry lives in ./google-credential-registry.ts:
// the same state, split out so its multi-block rules — a block never borrows a
// neighbour's credential, and a block's materialised file is released only by
// that block re-authenticating — can be exercised without an Electron ipcMain.
// ---------------------------------------------------------------------------

/**
 * Credential established by a completed OAuth flow, keyed by its flowId, so the
 * project picker can list projects for the flow it just finished. Only one
 * loopback flow is meaningful at a time, so the map is reset on every
 * completion rather than grown.
 */
const flowCredentials = new Map<string, GoogleCredentialRef>()

/**
 * Display names learned from the last project listing, so `google:set-project`
 * can name the project without a second Resource Manager round trip.
 */
const projectDisplayNames = new Map<string, string>()

// ---------------------------------------------------------------------------
// Secret hygiene
// ---------------------------------------------------------------------------

/**
 * Register every secret-bearing field of a credentials document for redaction.
 * Called before any parse or validate that could throw with the material in its
 * message — the raw document is registered first so even a truncated/malformed
 * document is covered.
 */
function registerCredentialSecrets(json: string): void {
  registerSecret(json)
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>
    for (const field of ["private_key", "client_secret", "refresh_token", "access_token"]) {
      const value = parsed[field]
      if (typeof value === "string") registerSecret(value)
    }
  } catch {
    // Not parseable JSON: the raw string above is what redaction needs anyway.
  }
}

/** Every error string leaving this module goes through here. */
const toErrorMessage = (err: unknown): string => redactSecrets(errorMessage(err))

/** The raw `type` field of a credentials document, when it has a readable one. */
function readRawCredentialType(json: string): string | undefined {
  try {
    const parsed = JSON.parse(json) as { type?: unknown }
    return typeof parsed.type === "string" ? parsed.type : undefined
  } catch {
    return undefined
  }
}

/**
 * Narrow a credentials document's `type` onto the IPC union, through the same
 * list the layer validates against. Undefined when the type is missing or
 * unsupported.
 */
function readCredentialTypeSafe(json: string): GoogleCredentialTypeIpc | undefined {
  try {
    return credentialTypeFromDocumentType(readRawCredentialType(json))
  } catch {
    // Missing or unsupported type: report none rather than guess.
    return undefined
  }
}

// ---------------------------------------------------------------------------
// IPC DTO mappers — metadata only, by construction
// ---------------------------------------------------------------------------

const toAccountInfo = (identity: GoogleIdentity): GoogleAccountInfo => ({
  principal: identity.email,
  accountType: identity.accountType,
  ...(identity.scopes ? { scopes: [...identity.scopes] } : {}),
  ...(identity.expiresAt ? { expiresAt: identity.expiresAt } : {}),
})

const toProjectIpc = (project: GoogleProject): GoogleProjectIpc => ({
  projectId: project.projectId,
  displayName: project.displayName,
  ...(project.projectNumber ? { projectNumber: project.projectNumber } : {}),
  ...(project.state ? { state: project.state } : {}),
})

const toConfigurationIpc = (config: GcloudConfiguration): GcloudConfigurationIpc => ({
  name: config.name,
  isActive: config.isActive,
  ...(config.account ? { account: config.account } : {}),
  ...(config.project ? { project: config.project } : {}),
  ...(config.region ? { region: config.region } : {}),
  ...(config.zone ? { zone: config.zone } : {}),
  authType: config.authType,
})

const toAdcInfoIpc = (adc: AdcInfo): AdcInfoIpc => ({
  path: adc.path,
  type: adc.type,
  ...(adc.clientEmail ? { clientEmail: adc.clientEmail } : {}),
  ...(adc.quotaProjectId ? { quotaProjectId: adc.quotaProjectId } : {}),
})

// ---------------------------------------------------------------------------
// Session environment
// ---------------------------------------------------------------------------

/**
 * Append to the session env, reproducing appendSessionEnvAndRecord's failure
 * semantics without its GitProvider typing or its vcs:session-changed push: a
 * failed write returns the success-card warning copy instead of failing the
 * authentication. Undefined on success. `generation` is the session
 * generation captured when the request arrived; the write is dropped if a
 * different runbook opened since.
 */
async function appendGoogleSessionEnv(
  env: Record<string, string>,
  generation: number,
): Promise<string | undefined> {
  if (Object.keys(env).length === 0) return undefined
  try {
    await runtime.runPromise(sessionManager.appendToEnv(env, generation))
    return undefined
  } catch (err) {
    return `Authenticated, but the credential could not be saved to the session (${toErrorMessage(err)}). Blocks that consume it may not see it.`
  }
}

/**
 * Delete session-env keys a just-established credential no longer carries.
 * `appendGoogleSessionEnv` can only ever SET a key; a credential transition
 * that drops one entirely (a file-backed credential replaced by a bare access
 * token, which has no file for `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` to
 * point at) needs a real delete, or the previous value — possibly a path
 * `materializeForIdentity` has since released — keeps routing gcloud to a
 * credential this authentication doesn't own. Same failure semantics as its
 * sibling — surfaced as `sessionEnvWarning` copy, never a failed
 * authentication — because a swallowed failure here is worse than a swallowed
 * append: it leaves a WRONG credential silently active for `gcloud` instead of
 * merely a missing one. `generation` works as for `appendGoogleSessionEnv`.
 */
async function clearGoogleSessionEnv(
  keys: string[],
  generation: number,
): Promise<string | undefined> {
  if (keys.length === 0) return undefined
  try {
    await runtime.runPromise(sessionManager.removeFromEnv(keys, generation))
    return undefined
  } catch (err) {
    return `Authenticated, but a stale gcloud CLI credential override could not be cleared from the session (${toErrorMessage(err)}). Bare gcloud commands may keep using a previous credential until this block re-authenticates.`
  }
}

/**
 * Apply a change `./google-session-env.ts` worked out: set, then delete.
 * Returns the success-card warning, if any. `generation` works as for
 * `appendGoogleSessionEnv`: both writes are dropped once a different runbook
 * has opened.
 */
async function applyGoogleSessionEnv(
  change: GoogleSessionEnvChange,
  generation: number,
): Promise<string | undefined> {
  const warning = await appendGoogleSessionEnv(change.set, generation)
  // The delete is skipped once the append already warned: that means the
  // session write failed wholesale, so a second attempt against the same
  // broken session would only duplicate the warning for one root cause.
  if (warning) return warning
  return clearGoogleSessionEnv([...change.clear], generation)
}

// ---------------------------------------------------------------------------
// Validation + credential establishment
// ---------------------------------------------------------------------------

/**
 * Validate a credentials document. `authorized_user`, `external_account` and
 * `impersonated_service_account` take the ADC path; a service-account key — and
 * anything whose `type` cannot be read, which is overwhelmingly a mis-pasted
 * key — takes the service-account path, whose error copy names the problem.
 */
async function validateCredentialDocument(
  json: string,
  projectIdOverride?: string,
): Promise<GoogleIdentity> {
  registerCredentialSecrets(json)
  // Every supported type except a service-account key takes the ADC path. A
  // hand-kept list here once omitted `external_account_authorized_user` (what a
  // workforce-pool `gcloud auth application-default login` writes) and rejected
  // that perfectly good ADC as "Not a service account key".
  const type = readCredentialTypeSafe(json)
  const isAdcDocument = type !== undefined && type !== "service_account"
  return isAdcDocument
    ? runtime.runPromise(validateAdcDocument(json, projectIdOverride))
    : runtime.runPromise(validateServiceAccountKey(json, projectIdOverride))
}

interface AuthSuccessInput {
  /** The GoogleAuth block this credential belongs to. Never a global. */
  readonly blockId?: string
  readonly identity: GoogleIdentity
  /** Credential document to materialise, when it is not already a file on disk. */
  readonly documentJson?: string
  /** An existing on-disk credential file — reused as-is, never copied. */
  readonly existingPath?: string
  /** §8.4 only. */
  readonly accessToken?: string
  readonly projectId?: string
  readonly region?: string
  readonly zone?: string
  readonly configuration?: string
}

interface AuthSuccess {
  readonly ref: GoogleCredentialRef
  readonly credentialsPath?: string
  readonly projectId?: string
  readonly sessionEnvWarning?: string
}

/** Why a sign-in that outlived its runbook is refused. */
const RUNBOOK_CHANGED_ERROR =
  "A different runbook was opened while this sign-in was in progress. Sign in again from this runbook."

/**
 * The shared success path for every tab: materialise (unless the credential is
 * already a file we can point at), write the session env, and remember the
 * credential so the project channels can use it. Returns metadata only.
 *
 * `generation` is the session generation the handler captured before its
 * first await. A sign-in that finishes after a different runbook opened
 * throws instead of registering: the new runbook's session and credential
 * registry start empty, and must not inherit a credential for a block (maybe
 * one with the same id) that it never authenticated.
 *
 * Exported for tests.
 */
export async function registerAuthenticatedCredential(
  input: AuthSuccessInput,
  generation: number,
): Promise<AuthSuccess> {
  if (!sessionManager.isCurrentGeneration(generation)) throw new Error(RUNBOOK_CHANGED_ERROR)

  const projectId = input.projectId ?? input.identity.projectId
  const credentialsPath =
    input.existingPath ??
    (input.documentJson
      ? materializeForIdentity(
          input.blockId,
          identityKeyFor(input.blockId, input.identity, projectId),
          input.documentJson,
        )
      : undefined)

  const ref: GoogleCredentialRef = credentialsPath
    ? { kind: "file", path: credentialsPath }
    : { kind: "access_token", accessToken: input.accessToken ?? "" }

  const active: ActiveGoogleCredential = {
    ref,
    credentialsPath,
    principal: input.identity.email,
    credentialType: input.identity.credentialType,
    projectId,
    region: input.region,
    zone: input.zone,
    configuration: input.configuration,
  }
  const sessionEnvWarning = await applyGoogleSessionEnv(sessionEnvForCredential(active), generation)

  // The session writes above were dropped if the runbook changed while they
  // ran; the registry entry must be too. A file materialised above stays on
  // disk until the will-quit sweep, like any other abandoned flow's.
  if (!sessionManager.isCurrentGeneration(generation)) throw new Error(RUNBOOK_CHANGED_ERROR)

  setActiveCredential(input.blockId, active)

  return {
    ref,
    ...(credentialsPath ? { credentialsPath } : {}),
    ...(projectId ? { projectId } : {}),
    ...(sessionEnvWarning ? { sessionEnvWarning } : {}),
  }
}

/**
 * Best-effort project listing. A credential that cannot search projects — a
 * service account without org-level resourcemanager permissions is the common
 * case — must never fail an authentication that otherwise succeeded.
 */
async function listProjectsSafe(
  ref: GoogleCredentialRef,
  query?: string,
  pageSize?: number,
): Promise<GoogleProjectIpc[]> {
  try {
    const projects = await runtime.runPromise(listProjects(ref, query, pageSize))
    const mapped = projects.map(toProjectIpc)
    for (const project of mapped) projectDisplayNames.set(project.projectId, project.displayName)
    return mapped
  } catch {
    return []
  }
}

/**
 * The credential subsequent project calls run against: the flow that just
 * completed, then the CALLING BLOCK's own credential, then whatever the session
 * env points at (an earlier GoogleAuth block in the same session). Never passed
 * in by the renderer — it does not have it.
 */
async function resolveCredentialRef(
  blockId?: string,
  flowId?: string,
): Promise<GoogleCredentialRef | undefined> {
  if (flowId) {
    const flowRef = flowCredentials.get(flowId)
    if (flowRef) return flowRef
  }
  const active = activeCredentialFor(blockId)
  if (active) return active.ref
  try {
    const session = await runtime.runPromise(sessionManager.getSession())
    const path = session.env.get("GOOGLE_APPLICATION_CREDENTIALS")
    if (path) return { kind: "file", path }
    const token = session.env.get("GOOGLE_OAUTH_ACCESS_TOKEN")
    if (token) return { kind: "access_token", accessToken: token }
  } catch {
    // No active session yet — nothing ambient to fall back on.
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Ambient credential detection (the 'env' / 'adc' / 'gcloud' sources)
// ---------------------------------------------------------------------------

/**
 * A credential located by detection, before it has been validated. Carries
 * secret material (`documentJson` / `accessToken`) and therefore never leaves
 * this module — only the metadata fields are copied into an IPC result.
 */
interface ResolvedCredential {
  readonly source: DetectionSource
  readonly documentJson?: string
  /** On-disk credential file. A path is not a secret (D12). */
  readonly path?: string
  readonly accessToken?: string
  readonly credentialType?: GoogleCredentialTypeIpc
  readonly projectId?: string
  readonly region?: string
  readonly zone?: string
  readonly envVar?: string
  readonly configuration?: string
  readonly configurationAccount?: string
  readonly quotaProjectId?: string
}

/** Metadata for a credential file, or undefined when it cannot be read. */
async function readCredentialFileSafe(filePath: string): Promise<AdcInfo | undefined> {
  try {
    return await runtime.runPromise(readCredentialFile(filePath))
  } catch {
    // A GOOGLE_APPLICATION_CREDENTIALS pointing at a missing or unreadable file
    // is "found but invalid", not "not found" — let validation say so.
    return undefined
  }
}

async function resolveEnvSource(
  prefix: string | undefined,
  defaultProject: string | undefined,
): Promise<ResolvedCredential | undefined> {
  const env = await runtime.runPromise(detectEnvCredentials(prefix))
  if (!env) return undefined

  const projectId = env.projectId ?? defaultProject
  const base = {
    source: "env" as const,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(env.region ? { region: env.region } : {}),
    ...(env.zone ? { zone: env.zone } : {}),
    ...(env.envVar ? { envVar: env.envVar } : {}),
  }

  if (env.credentialsPath) {
    const info = await readCredentialFileSafe(env.credentialsPath)
    return {
      ...base,
      path: env.credentialsPath,
      ...(info?.type ? { credentialType: info.type } : {}),
      ...(info?.quotaProjectId ? { quotaProjectId: info.quotaProjectId } : {}),
    }
  }
  if (env.credentialsJson) {
    registerCredentialSecrets(env.credentialsJson)
    const type = readCredentialTypeSafe(env.credentialsJson)
    return { ...base, documentJson: env.credentialsJson, ...(type ? { credentialType: type } : {}) }
  }
  if (env.accessToken) {
    registerSecret(env.accessToken)
    return { ...base, accessToken: env.accessToken, credentialType: "access_token" }
  }
  return undefined
}

async function resolveAdcSource(
  defaultProject: string | undefined,
): Promise<ResolvedCredential | undefined> {
  const adc = await runtime.runPromise(readApplicationDefaultCredentials())
  if (!adc) return undefined
  const projectId = defaultProject ?? adc.quotaProjectId
  return {
    source: "adc",
    path: adc.path,
    credentialType: adc.type,
    ...(projectId ? { projectId } : {}),
    ...(adc.quotaProjectId ? { quotaProjectId: adc.quotaProjectId } : {}),
  }
}

interface GcloudResolution {
  readonly configuration?: GcloudConfiguration
  readonly adc?: AdcInfo
  readonly configRoot: string
}

/** The named gcloud configuration, or the active one when no name is given. */
async function resolveGcloudConfiguration(name?: string): Promise<GcloudResolution> {
  const listing = await runtime.runPromise(listGcloudConfigurations())
  const configuration = name
    ? listing.configurations.find((c) => c.name === name)
    : (listing.configurations.find((c) => c.isActive) ??
      listing.configurations.find((c) => c.name === listing.activeConfiguration))
  return {
    ...(configuration ? { configuration } : {}),
    ...(listing.adc ? { adc: listing.adc } : {}),
    configRoot: listing.configRoot,
  }
}

async function resolveGcloudSource(
  configurationName: string | undefined,
  defaultProject: string | undefined,
): Promise<ResolvedCredential | undefined> {
  const resolved = await resolveGcloudConfiguration(configurationName)
  // A gcloud configuration is not self-sufficient the way an AWS profile is:
  // without Application Default Credentials there is nothing to authenticate
  // with, however complete the configuration looks.
  if (!resolved.configuration || !resolved.adc) return undefined
  const { configuration, adc } = resolved
  const projectId = defaultProject ?? configuration.project
  return {
    source: "gcloud",
    path: adc.path,
    credentialType: adc.type,
    ...(projectId ? { projectId } : {}),
    ...(configuration.region ? { region: configuration.region } : {}),
    ...(configuration.zone ? { zone: configuration.zone } : {}),
    ...(adc.quotaProjectId ? { quotaProjectId: adc.quotaProjectId } : {}),
    configuration: configuration.name,
    ...(configuration.account ? { configurationAccount: configuration.account } : {}),
  }
}

async function resolveApplicationDefaultCredentials(): Promise<GcloudResolution> {
  const listing = await runtime.runPromise(listGcloudConfigurations())
  return { ...(listing.adc ? { adc: listing.adc } : {}), configRoot: listing.configRoot }
}

function extractConfiguration(resolved: ResolvedCredential) {
  return { name: resolved.configuration, account: resolved.configurationAccount }
}

function describeAccountMismatch(
  configuration: { readonly name?: string | undefined; readonly account?: string | undefined },
  signedIn: Pick<GoogleIdentity, "email">,
): string {
  return (
    `gcloud configuration "${configuration.name}" is set up for ${configuration.account}, ` +
    `but your Application Default Credentials sign in as ${signedIn.email}. ` +
    `Choose a configuration set up for ${signedIn.email}, or sign in without one.`
  )
}

function refuseChangedAccount(
  confirmedPrincipal: string | undefined,
  signedIn: Pick<GoogleIdentity, "email">,
): { valid: false; error: string } | undefined {
  if (!differsFromConfirmedPrincipal(confirmedPrincipal, signedIn)) return undefined
  const error = signedIn.email
    ? `The signed-in account is now ${signedIn.email}, not ${confirmedPrincipal}. ` +
      `Check the account, then try again.`
    : `These credentials do not say which account they sign in as, ` +
      `so they cannot be matched to ${confirmedPrincipal}. Sign in another way.`
  return { valid: false, error }
}

function resolveDetectionSource(
  source: DetectionSource,
  prefix: string | undefined,
  configuration: string | undefined,
  defaultProject: string | undefined,
): Promise<ResolvedCredential | undefined> {
  switch (source) {
    case "adc":
      return resolveAdcSource(defaultProject)
    case "gcloud":
      return resolveGcloudSource(configuration, defaultProject)
    case "env":
      return resolveEnvSource(prefix, defaultProject)
  }
}

/** Validate whatever detection found, reading the file when it is a path. */
async function validateResolvedCredential(resolved: ResolvedCredential): Promise<GoogleIdentity> {
  if (resolved.accessToken) {
    return runtime.runPromise(validateAccessToken(resolved.accessToken, resolved.projectId))
  }
  const documentJson =
    resolved.documentJson ??
    (resolved.path
      ? await runtime.runPromise(readCredentialFileContents(resolved.path))
      : undefined)
  if (!documentJson) {
    throw new Error("No Google Cloud credentials found")
  }
  return validateCredentialDocument(documentJson, resolved.projectId)
}

/**
 * The prefix is untrusted renderer input: allowlist-validate it in MAIN before
 * it is ever used to build an env var name (github.ts:170-177 precedent).
 */
function invalidPrefixError(prefix: string | undefined): string | undefined {
  if (prefix !== undefined && !ENV_PREFIX_PATTERN.test(prefix)) {
    return `Invalid env prefix "${prefix}": must match ${ENV_PREFIX_PATTERN}`
  }
  return undefined
}

/** Refuse user ADC that lacks the author's explicitly required scopes. */
function scopeCheckFailure(
  identity: GoogleIdentity,
  required: string[] | undefined,
):
  | {
      insufficientScopes: true
      missingScopes: string[]
      grantedScopes: string[]
      error: string
    }
  | undefined {
  if (!required?.length) return undefined
  const evaluation = evaluateRequiredGoogleScopes({
    required,
    ...(identity.scopes !== undefined ? { granted: identity.scopes } : {}),
    accountType: identity.accountType,
    credentialType: identity.credentialType,
  })
  if (evaluation.ok) return undefined
  return {
    insufficientScopes: true,
    missingScopes: [...evaluation.missing],
    grantedScopes: [...evaluation.granted],
    // The login it suggests replaces the machine's credentials, so it keeps the default scopes too.
    error: insufficientScopesErrorMessage(evaluation.missing, [
      ...new Set([...DEFAULT_GOOGLE_SCOPES, ...required]),
    ]),
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export function registerGoogleHandlers(): void {
  // -------------------------------------------------------------------------
  // Service-account tab, and the read-only probe used by the {block:id} source
  // -------------------------------------------------------------------------
  ipcMain.handle(
    "google:validate-credentials",
    async (
      _event,
      params: {
        blockId?: string
        keyJson?: string
        keyPath?: string
        accessToken?: string
        projectId?: string
        region?: string
        zone?: string
        registerSession?: boolean
        scopes?: string[]
      },
    ) => {
      const generation = sessionManager.getGeneration()
      try {
        let identity: GoogleIdentity
        let documentJson: string | undefined
        let existingPath: string | undefined

        if (params.keyJson) {
          documentJson = params.keyJson
          identity = await validateCredentialDocument(documentJson, params.projectId)
        } else if (params.keyPath) {
          // An existing file is pointed at, never copied: the fewer places key
          // material lives, the better.
          existingPath = params.keyPath
          documentJson = await runtime.runPromise(readCredentialFileContents(params.keyPath))
          identity = await validateCredentialDocument(documentJson, params.projectId)
        } else if (params.accessToken) {
          registerSecret(params.accessToken)
          identity = await runtime.runPromise(
            validateAccessToken(params.accessToken, params.projectId),
          )
        } else {
          return { valid: false, error: "No Google Cloud credentials provided" }
        }

        const scopeFailure = scopeCheckFailure(identity, params.scopes)
        if (scopeFailure) {
          return {
            valid: false,
            account: toAccountInfo(identity),
            ...(identity.projectId ? { projectId: identity.projectId } : {}),
            ...(identity.projectName ? { projectName: identity.projectName } : {}),
            credentialType: identity.credentialType,
            ...scopeFailure,
          }
        }

        const base = {
          valid: true as const,
          account: toAccountInfo(identity),
          ...(identity.projectId ? { projectId: identity.projectId } : {}),
          ...(identity.projectName ? { projectName: identity.projectName } : {}),
          credentialType: identity.credentialType,
        }

        // Detection is read-only; confirmation is what makes a credential this
        // block's credential. registerSession is that confirmation.
        if (!params.registerSession) return base

        const success = await registerAuthenticatedCredential(
          {
            ...(params.blockId ? { blockId: params.blockId } : {}),
            identity,
            // registerAuthenticatedCredential prefers existingPath: a credential
            // the caller pointed at on disk is used where it lives, never copied.
            ...(documentJson ? { documentJson } : {}),
            ...(existingPath ? { existingPath } : {}),
            ...(params.accessToken ? { accessToken: params.accessToken } : {}),
            ...(params.projectId ? { projectId: params.projectId } : {}),
            ...(params.region ? { region: params.region } : {}),
            ...(params.zone ? { zone: params.zone } : {}),
          },
          generation,
        )

        const projects = await listProjectsSafe(success.ref)

        return {
          ...base,
          ...(success.projectId ? { projectId: success.projectId } : {}),
          ...(success.credentialsPath ? { credentialsPath: success.credentialsPath } : {}),
          // Always sent when there is anything to send: a SINGLE visible project
          // is what the renderer auto-selects, so withholding it strands a
          // credential whose own document carries no project_id.
          ...(projects.length > 0 ? { projects } : {}),
          ...(success.sessionEnvWarning ? { sessionEnvWarning: success.sessionEnvWarning } : {}),
        }
      } catch (err) {
        return { valid: false, error: toErrorMessage(err) }
      }
    },
  )

  // -------------------------------------------------------------------------
  // OAuth tab — loopback redirect + PKCE (D3). The listener lives in the layer;
  // only the opaque flowId ever crosses IPC.
  // -------------------------------------------------------------------------
  // Cheap capability probe so the block can render the Google Sign-In tab
  // disabled on FIRST paint, instead of only after a click that was always
  // going to fail. Checks build defaults and operator env
  // (GOOGLE_OAUTH_CLIENT_*); author props/file skip this probe in the
  // renderer. The client id/secret themselves never cross IPC.
  ipcMain.handle("google:oauth-available", async () => {
    try {
      const available = await runtime.runPromise(isOAuthClientConfigured())
      return { available }
    } catch {
      return { available: false }
    }
  })

  ipcMain.handle(
    "google:oauth-start",
    async (
      _event,
      params: {
        clientId?: string
        clientSecret?: string
        clientFile?: string
        scopes?: string[]
        loginHint?: string
      },
    ) => {
      // Resolve props / oauthClientFile / operator env / build defaults in MAIN
      // so a client-secret JSON path never needs its contents in the renderer.
      try {
        const resolved = await runtime.runPromise(
          resolveOAuthClient({
            ...(params.clientId ? { clientId: params.clientId } : {}),
            ...(params.clientSecret ? { clientSecret: params.clientSecret } : {}),
            ...(params.clientFile ? { clientFile: params.clientFile } : {}),
          }),
        )
        registerSecret(resolved.clientSecret)

        const scopes = params.scopes?.length ? params.scopes : [...DEFAULT_GOOGLE_SCOPES]
        const flow = await runtime.runPromise(
          startOAuthFlow({
            clientId: resolved.clientId,
            clientSecret: resolved.clientSecret,
            scopes,
            ...(params.loginHint ? { loginHint: params.loginHint } : {}),
          }),
        )
        return {
          flowId: flow.flowId,
          authUrl: flow.authUrl,
          redirectUri: flow.redirectUri,
          expiresInSeconds: flow.expiresInSeconds,
        }
      } catch (err) {
        return { error: toErrorMessage(err) }
      }
    },
  )

  ipcMain.handle(
    "google:oauth-poll",
    async (
      _event,
      params: { flowId: string; blockId?: string; region?: string; zone?: string },
    ) => {
      const generation = sessionManager.getGeneration()
      try {
        const result = await runtime.runPromise(pollOAuthFlow(params.flowId))

        if (result.status === "pending") return { status: "pending" as const }
        if (result.status !== "complete") {
          return {
            status: result.status,
            ...(result.error ? { error: redactSecrets(result.error) } : {}),
          }
        }
        if (!result.adcJson) {
          return {
            status: "failed" as const,
            error: "Sign-in completed without returning credentials",
          }
        }

        registerCredentialSecrets(result.adcJson)
        registerSecret(result.accessToken)

        // The freshly minted token is the cheap way to read identity; the
        // long-lived refresh token in the ADC document is what gets materialised
        // (D6 — a one-hour bearer would go stale mid-runbook).
        const identity = result.accessToken
          ? await runtime.runPromise(validateAccessToken(result.accessToken))
          : await runtime.runPromise(validateAdcDocument(result.adcJson))

        // The region/zone are written here, not only by a set-project: with no
        // `project` prop and no listable projects, no set-project follows.
        const success = await registerAuthenticatedCredential(
          {
            ...(params.blockId ? { blockId: params.blockId } : {}),
            identity,
            documentJson: result.adcJson,
            ...(params.region ? { region: params.region } : {}),
            ...(params.zone ? { zone: params.zone } : {}),
          },
          generation,
        )

        flowCredentials.clear()
        flowCredentials.set(params.flowId, success.ref)

        // The OAuth tab is the one tab that can have no implicit project, so the
        // picker gets the full list — including a single project, which the hook
        // auto-selects.
        const projects = await listProjectsSafe(success.ref)
        const scopes = result.scopes ?? identity.scopes

        return {
          status: "complete" as const,
          account: toAccountInfo(identity),
          ...(success.projectId ? { projectId: success.projectId } : {}),
          ...(success.credentialsPath ? { credentialsPath: success.credentialsPath } : {}),
          ...(projects.length > 0 ? { projects } : {}),
          ...(scopes ? { scopes: [...scopes] } : {}),
          // What was actually written, so the block publishes it.
          ...(params.region ? { region: params.region } : {}),
          ...(params.zone ? { zone: params.zone } : {}),
          ...(success.sessionEnvWarning ? { sessionEnvWarning: success.sessionEnvWarning } : {}),
        }
      } catch (err) {
        return { status: "failed" as const, error: toErrorMessage(err) }
      }
    },
  )

  // A loopback listener is a real OS resource: cancelling must reach main, and
  // must succeed even if the flow is already gone.
  ipcMain.handle("google:oauth-cancel", async (_event, params: { flowId: string }) => {
    try {
      await runtime.runPromise(cancelOAuthFlow(params.flowId))
    } catch {
      // Already closed, expired, or never existed — nothing left to release.
    }
    flowCredentials.delete(params.flowId)
    return { ok: true as const }
  })

  // -------------------------------------------------------------------------
  // gcloud tab
  // -------------------------------------------------------------------------
  ipcMain.handle("google:gcloud-configurations", async () => {
    try {
      const listing = await runtime.runPromise(listGcloudConfigurations())
      return {
        configurations: listing.configurations.map(toConfigurationIpc),
        ...(listing.activeConfiguration
          ? { activeConfiguration: listing.activeConfiguration }
          : {}),
        configRoot: listing.configRoot,
        ...(listing.adc ? { adc: toAdcInfoIpc(listing.adc) } : {}),
      }
    } catch (err) {
      return { configurations: [], error: toErrorMessage(err) }
    }
  })

  ipcMain.handle(
    "google:gcloud-auth",
    async (
      _event,
      params: {
        blockId?: string
        configuration?: string
        confirmedPrincipal?: string
        projectId?: string
        region?: string
        zone?: string
        scopes?: string[]
      },
    ) => {
      const generation = sessionManager.getGeneration()
      try {
        const resolved = params.configuration
          ? await resolveGcloudConfiguration(params.configuration)
          : await resolveApplicationDefaultCredentials()
        if (params.configuration && !resolved.configuration) {
          return {
            valid: false,
            error: `gcloud configuration "${params.configuration}" was not found in ${resolved.configRoot}`,
          }
        }
        if (!resolved.adc) {
          return {
            valid: false,
            error:
              "No Application Default Credentials found. Run `gcloud auth application-default login`.",
          }
        }

        const { configuration, adc } = resolved
        const projectId = params.projectId ?? configuration?.project
        const region = params.region ?? configuration?.region
        const zone = params.zone ?? configuration?.zone
        const documentJson = await runtime.runPromise(readCredentialFileContents(adc.path))
        const identity = await validateCredentialDocument(documentJson, projectId)
        const changedAccount = refuseChangedAccount(params.confirmedPrincipal, identity)
        if (changedAccount) return changedAccount
        if (configuration && namesAnotherAccount(configuration.account, identity)) {
          return { valid: false, error: describeAccountMismatch(configuration, identity) }
        }

        const scopeFailure = scopeCheckFailure(identity, params.scopes)
        if (scopeFailure) {
          return {
            valid: false,
            account: toAccountInfo(identity),
            ...scopeFailure,
          }
        }

        // Nothing is materialised for this tab: GOOGLE_APPLICATION_CREDENTIALS
        // points at the user's own application_default_credentials.json.
        const success = await registerAuthenticatedCredential(
          {
            ...(params.blockId ? { blockId: params.blockId } : {}),
            identity,
            existingPath: adc.path,
            ...(projectId ? { projectId } : {}),
            ...(region ? { region } : {}),
            ...(zone ? { zone } : {}),
            ...(configuration ? { configuration: configuration.name } : {}),
          },
          generation,
        )

        const projects = await listProjectsSafe(success.ref)

        return {
          valid: true,
          account: toAccountInfo(identity),
          ...(success.projectId ? { projectId: success.projectId } : {}),
          ...(success.credentialsPath ? { credentialsPath: success.credentialsPath } : {}),
          // Sent whenever there is anything to send. A configuration with no
          // `core/project` set has nothing to fall back on, so even a SINGLE
          // visible project matters — the renderer auto-selects it rather than
          // reporting success with a blank project.
          ...(projects.length > 0 ? { projects } : {}),
          // What was actually written, so the block publishes it: the
          // configuration read above fills these when the renderer sent none,
          // and the renderer's own listing of it may be stale.
          ...(region ? { region } : {}),
          ...(zone ? { zone } : {}),
          ...(success.sessionEnvWarning ? { sessionEnvWarning: success.sessionEnvWarning } : {}),
        }
      } catch (err) {
        return { valid: false, error: toErrorMessage(err) }
      }
    },
  )

  // -------------------------------------------------------------------------
  // Detection: read-only metadata, no session write, nothing materialised
  // -------------------------------------------------------------------------
  ipcMain.handle(
    "google:env-credentials",
    async (
      _event,
      params: {
        prefix?: string
        defaultProject?: string
        source?: DetectionSource
        /**
         * Pins the gcloud configuration the 'gcloud' source reads. Accepted
         * ahead of the channel type, which currently only carries the active
         * configuration; absent, the active configuration is used.
         */
        configuration?: string
        /** Author `scopes` prop — required of user ADC when set. */
        scopes?: string[]
      } = {},
    ) => {
      const prefix = params.prefix || undefined
      const prefixError = invalidPrefixError(prefix)
      if (prefixError) return { found: false, error: prefixError }

      const source = params.source ?? "env"
      try {
        const resolved = await resolveDetectionSource(
          source,
          prefix,
          params.configuration,
          params.defaultProject,
        )
        if (!resolved) return { found: false, source }

        const metadata = {
          found: true,
          source: resolved.source,
          ...(resolved.credentialType ? { credentialType: resolved.credentialType } : {}),
          ...(resolved.envVar ? { envVar: resolved.envVar } : {}),
          ...(resolved.path ? { path: resolved.path } : {}),
          ...(resolved.configuration ? { configuration: resolved.configuration } : {}),
          ...(resolved.quotaProjectId ? { quotaProjectId: resolved.quotaProjectId } : {}),
        }

        try {
          const identity = await validateResolvedCredential(resolved)
          if (namesAnotherAccount(resolved.configurationAccount, identity)) {
            return {
              found: false,
              source,
              error: describeAccountMismatch(extractConfiguration(resolved), identity),
            }
          }
          const projectId = resolved.projectId ?? identity.projectId
          const scopeFailure = scopeCheckFailure(identity, params.scopes)
          if (scopeFailure) {
            return {
              ...metadata,
              valid: false,
              account: toAccountInfo(identity),
              ...(projectId ? { projectId } : {}),
              ...(identity.projectName ? { projectName: identity.projectName } : {}),
              ...scopeFailure,
            }
          }
          return {
            ...metadata,
            valid: true,
            account: toAccountInfo(identity),
            ...(projectId ? { projectId } : {}),
            ...(identity.projectName ? { projectName: identity.projectName } : {}),
          }
        } catch (err) {
          // Found but unusable. The block owns the user-facing copy for each
          // source; the underlying reason rides along as a warning.
          return {
            ...metadata,
            valid: false,
            ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
            warning: toErrorMessage(err),
          }
        }
      } catch (err) {
        return { found: false, source, error: toErrorMessage(err) }
      }
    },
  )

  // Same detection, re-run at confirm time (the credential may have changed
  // between detect and confirm), but MAIN writes the session env. Metadata
  // only — unlike aws:env-credentials-confirm, which returns the raw keys.
  ipcMain.handle(
    "google:env-credentials-confirm",
    async (
      _event,
      params: {
        blockId?: string
        prefix?: string
        source?: DetectionSource
        configuration?: string
        confirmedPrincipal?: string
        projectId?: string
        region?: string
        zone?: string
        scopes?: string[]
      } = {},
    ) => {
      const generation = sessionManager.getGeneration()
      const prefix = params.prefix || undefined
      const prefixError = invalidPrefixError(prefix)
      if (prefixError) return { valid: false, error: prefixError }

      const source = params.source ?? "env"
      try {
        const resolved = await resolveDetectionSource(
          source,
          prefix,
          params.configuration,
          params.projectId,
        )
        if (!resolved) {
          return {
            valid: false,
            error: "No Google Cloud credentials found in environment variables",
          }
        }

        const identity = await validateResolvedCredential(resolved)
        const changedAccount = refuseChangedAccount(params.confirmedPrincipal, identity)
        if (changedAccount) return changedAccount
        if (namesAnotherAccount(resolved.configurationAccount, identity)) {
          return {
            valid: false,
            error: describeAccountMismatch(extractConfiguration(resolved), identity),
          }
        }
        const scopeFailure = scopeCheckFailure(identity, params.scopes)
        if (scopeFailure) {
          return {
            valid: false,
            account: toAccountInfo(identity),
            credentialType: identity.credentialType,
            ...scopeFailure,
          }
        }
        const projectId = params.projectId ?? resolved.projectId
        const region = params.region ?? resolved.region
        const zone = params.zone ?? resolved.zone

        const success = await registerAuthenticatedCredential(
          {
            ...(params.blockId ? { blockId: params.blockId } : {}),
            identity,
            // Only inline JSON is materialised; a credential that is already a
            // file on disk is pointed at where it lives.
            ...(resolved.path ? { existingPath: resolved.path } : {}),
            ...(!resolved.path && resolved.documentJson
              ? { documentJson: resolved.documentJson }
              : {}),
            ...(resolved.accessToken ? { accessToken: resolved.accessToken } : {}),
            ...(projectId ? { projectId } : {}),
            ...(region ? { region } : {}),
            ...(zone ? { zone } : {}),
            ...(resolved.configuration ? { configuration: resolved.configuration } : {}),
          },
          generation,
        )

        return {
          valid: true,
          account: toAccountInfo(identity),
          ...(success.projectId ? { projectId: success.projectId } : {}),
          ...(success.credentialsPath ? { credentialsPath: success.credentialsPath } : {}),
          credentialType: identity.credentialType,
          // What was actually written, so the block publishes it: the 'gcloud'
          // and 'env' sources fill these from the configuration or env when
          // the renderer sent none, and the renderer cannot know that.
          ...(region ? { region } : {}),
          ...(zone ? { zone } : {}),
          ...(success.sessionEnvWarning ? { sessionEnvWarning: success.sessionEnvWarning } : {}),
        }
      } catch (err) {
        return { valid: false, error: toErrorMessage(err) }
      }
    },
  )

  // -------------------------------------------------------------------------
  // Project selection
  // -------------------------------------------------------------------------
  ipcMain.handle(
    "google:projects",
    async (
      _event,
      params: { blockId?: string; flowId?: string; query?: string; pageSize?: number } = {},
    ) => {
      const ref = await resolveCredentialRef(params.blockId, params.flowId)
      if (!ref) {
        return { projects: [], error: "No Google Cloud credentials available in this session" }
      }
      try {
        const projects = await runtime.runPromise(listProjects(ref, params.query, params.pageSize))
        const mapped = projects.map(toProjectIpc)
        for (const project of mapped)
          projectDisplayNames.set(project.projectId, project.displayName)
        return { projects: mapped }
      } catch (err) {
        return { projects: [], error: toErrorMessage(err) }
      }
    },
  )

  ipcMain.handle(
    "google:set-project",
    async (
      _event,
      params: { blockId?: string; projectId: string; region?: string; zone?: string },
    ) => {
      if (!params.projectId) return { ok: false, error: "No project selected" }
      const generation = sessionManager.getGeneration()
      try {
        // Re-points the session at the CALLING block's credential, account
        // and new project together; see commitBlockProject. It runs before
        // the first await, so the registry entry it re-points is this
        // runbook's; the session write is scoped to `generation`, so a
        // different runbook opened while it runs keeps its env, and its
        // same-id block's entry, as they were.
        const { env, region, zone } = commitBlockProject(params)
        const sessionEnvWarning = await applyGoogleSessionEnv(env, generation)

        const projectName = projectDisplayNames.get(params.projectId)
        return {
          ok: true,
          ...(projectName ? { projectName } : {}),
          // What was actually written, so the block publishes it rather than
          // only what it asked for.
          ...(region ? { region } : {}),
          ...(zone ? { zone } : {}),
          ...(sessionEnvWarning ? { sessionEnvWarning } : {}),
        }
      } catch (err) {
        return { ok: false, error: toErrorMessage(err) }
      }
    },
  )

  // The aws:check-region analogue, and it FAILS OPEN like one: only a definite
  // "denied" produces a warning. A Resource Manager API that has not been
  // enabled, a scope-limited token, or a momentary network drop tells us
  // nothing about the project, and every gcloud/OpenTofu command in the runbook
  // may work fine — so it must not put a red herring on the success card.
  ipcMain.handle(
    "google:check-project",
    async (_event, params: { blockId?: string; projectId: string }) => {
      const ref = await resolveCredentialRef(params.blockId)
      if (!ref) {
        return {
          enabled: false,
          warning: "No Google Cloud credentials available to check project access",
        }
      }
      const exit = await runtime.runPromiseExit(checkProject(params.projectId, ref))
      if (Exit.isSuccess(exit)) {
        if (exit.value === "denied") {
          return {
            enabled: false,
            warning: `Project ${params.projectId} is not accessible with these credentials`,
          }
        }
        // "accessible" and "unknown" both read as enabled; only the former is
        // proof, and there is nothing useful to say about the latter.
        return { enabled: true }
      }
      // A typed failure: the credential itself could not be turned into a
      // client — that is worth saying out loud.
      const failure = Cause.findErrorOption(exit.cause)
      if (Option.isSome(failure)) {
        return { enabled: false, warning: toErrorMessage(failure.value) }
      }
      // A defect or an interruption says nothing about the project, so it
      // fails open like aws:check-region. The cause only: never the credential.
      log.error("Project access check crashed:", Cause.pretty(exit.cause))
      return { enabled: true }
    },
  )

  // The renderer's half of the deferred-release contract in
  // google-credential-registry.ts. Best-effort by construction: every path this
  // can miss (renderer crash, abandoned project picker) merely delays a 0600
  // file to the will-quit sweep, whereas releasing without it deletes a
  // credential a running step is about to read.
  ipcMain.handle(
    "google:credential-committed",
    async (_event, params: { blockId?: string; credentialsPath?: string }) => {
      commitCredential(params.blockId, params.credentialsPath)
      return { ok: true as const }
    },
  )

  ipcMain.handle(
    "google:send",
    async (_event, params: { blockId: string; request: HttpRequest }) => {
      const credential = params?.blockId ? activeCredentialFor(params.blockId) : undefined
      if (!credential) {
        throw new Error(
          `The GoogleAuth block "${params?.blockId ?? ""}" isn't signed in. Sign in with it first.`,
        )
      }
      return runtime.runPromise(sendAsGoogle(credential.ref, params.request, credential.projectId))
    },
  )
}
