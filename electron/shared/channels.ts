/**
 * IPC channel constants and type definitions.
 *
 * Shared between main process and renderer (via preload).
 * See plans/electron-rewrite-ipc.md for the full API specification.
 */

// Import from the canonical src/types.ts so channels.ts and the backend
// handlers share the same contract. Re-exported so consumers can import
// these types from channels.ts directly.
import type {
  ExecRequest,
  Executable,
  FileData,
  FileTreeNode,
  FilesCapturedEvent,
  GeneratedFilesCheckResponse,
  GeneratedFilesDeleteResponse,
  HeavyDir,
  RenderInlineRequest,
  RenderRequest,
  WorkspaceChangesResponse,
  WorkspaceTreeResponse,
  ScriptFileChange,
  Section,
  SessionMetadata,
} from "../../src/types.ts"
export type { ExecRequest, ScriptFileChange, Section, SessionMetadata }
import type { EncodedOutputValues } from "../../src/domain/exec/outputValues.ts"
import type { SavedBlockState, SessionEventKind } from "../../src/domain/session/history.ts"
import type { ListedSession } from "../../src/domain/session/store.ts"
import type { TfModuleSpec } from "../../src/domain/tf-module/types.ts"
import type { ApplyResult, PlanResult, RunEvent } from "../../src/domain/terragrunt/run.ts"
import type { CodeTool, RepoFile, UnitFile } from "../../src/domain/tf-module/unit.ts"
import type { HttpReply, HttpRequest } from "../../src/services/HttpRequest.ts"
import type { MergeState } from "../../src/domain/git/merge.ts"
import type { SimulationAnswers } from "../../src/domain/simulation/answers.ts"
import type { CustomCaStatus } from "../../src/domain/tls/customCa.ts"
export type { CustomCaStatus }
import type {
  AgentRequestEvent,
  AgentResponse,
  AgentServerStatus,
} from "../../src/domain/agent/protocol.ts"
export type { AgentRequestEvent, AgentResponse, AgentServerStatus }

import type { AzurePrincipal } from "../../src/domain/azure/claims.ts"
import type { AzureSubscription, AzureTenant, RequiredRole } from "../../src/domain/azure/auth.ts"
import type { AzureAuthType } from "../../src/domain/azure/env.ts"
import type { AzureCloud } from "../../src/domain/azure/cloud.ts"
export type {
  AzureCloud as AzureCloudIpc,
  AzurePrincipal as AzurePrincipalIpc,
  AzureSubscription as AzureSubscriptionIpc,
  AzureTenant as AzureTenantIpc,
  RequiredRole as AzureRequiredRoleIpc,
  AzureAuthType as AzureAuthTypeIpc,
}

export type AzureDetectionSourceIpc = "env" | "cli"

export interface AzureSignInPinsIpc {
  tenantId?: string
  subscriptionId?: string
  requiredRoles?: RequiredRole[]
  /**
   * The object ID the sign-in must be, in the tenant it signs in to: a sign-in
   * as anyone else fails, with nothing written. Set when a block resumes a
   * detected sign-in after a restart.
   */
  principalObjectId?: string
}

export type AzureSignInResultIpc =
  | {
      status: "authenticated"
      authType: AzureAuthType
      principal: AzurePrincipal
      tenantId: string
      tenantName?: string | undefined
      subscriptionId?: string | undefined
      subscriptionName?: string | undefined
      configDir: string
      env: Record<string, string>
      sessionEnvWarning?: string
    }
  | {
      status: "select_context"
      authType: AzureAuthType
      principal: AzurePrincipal
      tenants: AzureTenant[]
      subscriptions: AzureSubscription[]
    }
  | {
      status: "failed"
      error: string
      cliMissing?: boolean
      missingRoles?: RequiredRole[]
    }

/** What session:switch did. */
export type SessionSwitchResult =
  /** The renderer is opening the session's runbook in that session. */
  | { status: "switched" }
  /** Nothing was done: a script is running, and the request did not say to stop it. */
  | { status: "script-running" }
  /** Nothing was done, for `error`, a sentence fit to show the user. */
  | { status: "failed"; error: string }

/**
 * What an invoke resolves to, in place of its result, when a newer invoke of
 * the same channel overtook it. useIpc ignores it: the newer call drives the UI.
 */
export interface Superseded {
  superseded: true
}

// ---------------------------------------------------------------------------
// Invoke channels (request/response, replaces REST GET/POST/DELETE)
// ---------------------------------------------------------------------------

export interface IpcChannelMap {
  // Runbook
  "runbook:get": {
    /**
     * A load that a newer runbook:get overtook resolves to `{ superseded: true }`,
     * which useIpc ignores. `assetHost` is the host of the runbook's
     * runbook-asset:// URLs, the only one the protocol handler serves.
     * `sessionId` identifies the session the runbook was opened in: File > Reset
     * Session reloads the same runbook under a new one. `sessionName` is what
     * the title bar shows it as, e.g. `elegant-elephant`, and `sessionDir` is
     * the session's own directory, which the title bar's folder button copies.
     * `blockStates` is what the session's history says each block was left as,
     * which the blocks start from. `sessionResumedFrom` is when a saved session
     * was last used, on the load that resumed it; a new session, and a reload
     * of the runbook in the session it has open, have none.
     * `sessionFinishedAt` is when the session was marked finished
     * (session:finish), if it was. `finishedSession` is the runbook's most
     * recent session, on the load that started a new session in its place
     * because it was finished.
     *
     * `reload` marks a watch-mode reload of the runbook the window shows. It
     * keeps the open session, even a finished one, where opening the runbook
     * again starts a new session in place of a finished one.
     */
    params: { path: string; watchMode?: boolean; remoteSource?: string; reload?: boolean }
    result:
      | {
          path: string
          content: string
          contentHash: string
          language: string
          size: number
          isWatchMode?: boolean
          warnings?: string[]
          remoteSource?: string
          assetHost: string
          sessionId: string
          sessionName: string
          sessionDir: string
          sessionResumedFrom?: string
          sessionFinishedAt?: string
          finishedSession?: { name: string; finishedAt: string }
          blockStates: SavedBlockState[]
        }
      | Superseded
  }
  "runbook:open-remote": {
    params: { url: string }
    result: { path: string; remoteSource: string }
  }
  "runbook:executables": {
    params: void
    /** The registry's executables by id, without their content, which stays in main. */
    result: { executables: Record<string, Omit<Executable, "content">>; warnings?: string[] }
  }
  /**
   * How the script file of block `componentId` differs on disk from the
   * registry's copy. `change` is null when it doesn't, or can't be read.
   */
  "runbook:script-change": {
    params: { componentId: string }
    result: { change: ScriptFileChange | null }
  }
  /**
   * Register the script file of block `componentId` as it is on disk, so Run
   * executes it. `contentHash` is the `diskContentHash` of the change the user
   * reviewed; rejects if the file has changed again since. Sends
   * registry:updated.
   */
  "runbook:reload-script": {
    params: { componentId: string; contentHash: string }
    result: { ok: true }
  }

  // Session
  "session:get": { params: void; result: SessionMetadata }
  "session:reset": { params: void; result: { ok: true } }
  "session:set-env": { params: { env: Record<string, string> }; result: { ok: true } }
  /**
   * Rename the open runbook's session. Resolves to the name it now has, and
   * rejects with a sentence for the user when the name is not allowed (see
   * sessionNameProblem) or is another session's.
   */
  "session:rename": { params: { name: string }; result: { name: string } }
  /**
   * Mark session `sessionId` finished, because a <Finish> block finished its
   * runbook (SessionPersistence.finishSession): opening the runbook again
   * starts a new session. A session that is no longer the open one is left
   * as it is.
   */
  "session:finish": { params: { sessionId: string }; result: { ok: true } }
  /** The most recently used saved sessions, most recent first (SessionPersistence.listSessions). */
  "session:list": { params: void; result: { sessions: ListedSession[] } }
  /**
   * Open saved session `id` in the window (session-switch.ts). Stops a running
   * script only with `stopRunningScript`; without it, a running script makes
   * the switch answer `script-running` and do nothing.
   */
  "session:switch": {
    params: { id: string; stopRunningScript?: boolean }
    result: SessionSwitchResult
  }
  /**
   * Delete saved session `id` and its history, and move its directory to the
   * trash. Rejects with a sentence for the user when `id` is the open session,
   * or its directory can't be moved to the trash.
   */
  "session:delete": { params: { id: string }; result: { ok: true } }
  /**
   * Add what the user did to a block to the history of session `sessionId`
   * (src/domain/session/history.ts). `payload` is the block's state after it,
   * as JSON. An event for a session that is no longer the open one is dropped.
   * Rejects when the event is not one, e.g. its payload is too long.
   */
  "session:record-event": {
    params: { sessionId: string; blockId: string; kind: SessionEventKind; payload: unknown }
    result: { ok: true }
  }

  // Execution
  "exec:run": {
    params: ExecRequest
    /**
     * A run that finished has a status and its outputs, encoded since a
     * sensitive output's `Redacted` can't cross IPC (see encodeOutputs). A run
     * stopped before it finished has neither.
     */
    result:
      | { status: { status: string; exitCode: number }; outputs: EncodedOutputValues }
      | { status: null; cancelled?: boolean }
  }
  // `executionId` targets a specific run; when omitted, the most-recent active
  // execution is cancelled (back-compat).
  "exec:cancel": { params: { executionId?: string }; result: { ok: true } }

  // Boilerplate
  "boilerplate:variables": {
    params: { templatePath?: string; boilerplateContent?: string }
    result: BoilerplateConfig
  }
  /** A render that a newer one of the same template overtook resolves to Superseded. */
  "boilerplate:render": { params: RenderRequest; result: RenderResponse | Superseded }
  "boilerplate:render-inline": {
    /**
     * Main reads only each input's name and value, so `type` is any string,
     * as the renderer's TemplateValue has it, not src/types.ts's narrower one.
     */
    params: Omit<RenderInlineRequest, "inputs"> & {
      inputs: { name: string; type: string; value: unknown }[]
    }
    /**
     * Each template file, rendered, by its name. With generateFile it was also
     * written, and `fileTree` is the output dir's tree with the truncation
     * fields, or empty for the worktree target; a preview has neither.
     */
    result: {
      message: string
      renderedFiles: Record<
        string,
        {
          name: string
          path: string
          content: string
          language: string
          size: number
          isTruncated: boolean
        }
      >
      fileTree?: FileTreeNode[]
      totalFiles?: number
      truncatedTree?: boolean
      heavyDirs?: HeavyDir[]
    }
  }
  /**
   * Resolve template-valued inputs (`{{ .ProjectName }}-state`) against the
   * other inputs and outputs, as a render does, so a form can show what a
   * linked value comes to. A value that doesn't resolve is returned as sent.
   */
  "boilerplate:resolve-inputs": {
    params: ResolveInputsRequest
    result: { inputs: Record<string, unknown> }
  }

  // TfModule
  /** The inputs of the module a <TfModule> block presents, shaped by its runbook_block.yml. */
  "tf-module:read": { params: TfModuleReadRequest; result: TfModuleSpec }

  /** Writes the block's code to its folder in the repository's checkout. */
  "tf-module:generate": { params: TfModuleGenerateRequest; result: TfModuleGenerated }
  /**
   * Checks what a <TerragruntApply> block needs before it plans: the tools,
   * that the clone's changes are pushed, and the module the unit renders to.
   */
  "terragrunt-apply:preflight": {
    params: TerragruntApplyRequest
    result: TerragruntPreflight
  }
  /** Generates a stack's units and lists them in the order they apply. */
  "terragrunt-apply:units": { params: TerragruntApplyRequest; result: StackUnits }
  /** Plans the unit, streaming `terragrunt-apply:event` as it goes. */
  "terragrunt-apply:plan": { params: TerragruntRunRequest; result: PlanResult }
  /** Applies the plan the last `terragrunt-apply:plan` saved, streaming `terragrunt-apply:event`. */
  "terragrunt-apply:apply": { params: TerragruntRunRequest; result: ApplyResult }
  "terragrunt-apply:cancel": { params: { runId: string }; result: { ok: true } }

  // Simulation mode
  /** Whether the app answers from simulation.yml, and its scenarios. */
  "simulation:state": { params: void; result: SimulationState }
  /** Picks the scenario blocks answer from. */
  "simulation:set-scenario": { params: { name: string }; result: { ok: true } }
  /** The active scenario's answer to a lookup or check, as the API would send it. */
  "simulation:respond": { params: SimulationRespondRequest; result: HttpReply }

  // AWS Authentication
  "aws:validate": {
    params: {
      accessKeyId?: string
      secretAccessKey?: string
      sessionToken?: string
      region?: string
      credentials?: AwsCredentials
    }
    // `unreachable`: AWS gave no answer, so `valid: false` says nothing about the credentials.
    result: {
      valid: boolean
      accountId?: string
      accountName?: string
      arn?: string
      error?: string
      unreachable?: boolean
    }
  }
  "aws:profiles": {
    params: Record<string, never>
    result: { profiles: ProfileInfo[] }
  }
  "aws:sso-start": {
    params: { startUrl: string; region: string; accountId?: string; roleName?: string }
    result: {
      verificationUri: string
      userCode: string
      deviceCode: string
      clientId: string
      clientSecret: string
      error?: string
    }
  }
  "aws:sso-roles": {
    params: { accessToken: string; accountId: string; region: string }
    result: { roles: SsoRole[]; error?: string }
  }
  "aws:sso-poll": {
    params: {
      clientId: string
      clientSecret: string
      deviceCode: string
      region: string
      accountId?: string
      roleName?: string
    }
    result: {
      status?: string
      accessToken?: string
      pending?: boolean
      accounts?: SsoAccount[]
      accountId?: string
      accountName?: string
      arn?: string
      accessKeyId?: string
      secretAccessKey?: string
      sessionToken?: string
      expiresAt?: string
      error?: string
    }
  }
  "aws:sso-complete": {
    params: { accessToken: string; accountId: string; roleName: string; region: string }
    result: {
      credentials?: AwsCredentials
      accessKeyId?: string
      secretAccessKey?: string
      sessionToken?: string
      expiresAt?: string
      accountId?: string
      accountName?: string
      arn?: string
      error?: string
    }
  }
  "aws:env-credentials": {
    params: { prefix?: string; defaultRegion?: string }
    result: {
      found?: boolean
      detected?: boolean
      valid?: boolean
      credentials?: AwsCredentials
      accountId?: string
      accountName?: string
      arn?: string
      region?: string
      hasSessionToken?: boolean
      warning?: string
      error?: string
    }
  }
  "aws:env-credentials-confirm": {
    /** `expectedAccountId`: the account the prompt showed; a different one is not confirmed. */
    params: { prefix?: string; defaultRegion?: string; expectedAccountId?: string }
    result: {
      valid?: boolean
      error?: string
      /** The credentials now belong to another account; no keys are returned. */
      accountChanged?: boolean
      hasSessionToken?: boolean
      accountId?: string
      accountName?: string
      arn?: string
      accessKeyId?: string
      secretAccessKey?: string
      region?: string
      sessionToken?: string
      expiresAt?: string
    }
  }
  "aws:profile-auth": {
    params: { profileName: string; profile?: string; defaultRegion?: string }
    result: {
      valid?: boolean
      credentials?: AwsCredentials
      accessKeyId?: string
      secretAccessKey?: string
      sessionToken?: string
      /** The region the credentials were validated in: the profile's own, else `defaultRegion`. */
      region?: string
      expiresAt?: string
      accountId?: string
      accountName?: string
      arn?: string
      error?: string
    }
  }
  "aws:check-region": {
    params: {
      region: string
      accessKeyId?: string
      secretAccessKey?: string
      sessionToken?: string
      credentials?: AwsCredentials
    }
    result: { enabled: boolean; warning?: string }
  }
  // Send a request as the signed-in user, for another block such as a lookup.
  // MAIN sends only reads, to the AWS endpoints src/domain/send-as-me/aws.ts
  // lists, and rejects anything else. The renderer passes the AwsAuth block's
  // credentials, as it does for a <Command awsAuthId>.
  "aws:send": {
    params: {
      credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
      request: HttpRequest
    }
    result: HttpReply
  }

  // Google Cloud Authentication
  //
  // custody: mirrors github:* — the renderer may SEND a secret the user pasted
  // (`keyJson`), but no google:* result ever returns credential material.
  // `registerSession: true` makes MAIN materialise the credential file and write
  // the session env; the renderer never calls session:set-env for Google.
  "google:validate-credentials": {
    params: {
      /**
       * Which GoogleAuth block is calling. MAIN files the credential (and the
       * file it materialises) under this id, so two blocks in one runbook never
       * share, overwrite, or delete each other's credential.
       */
      blockId?: string
      /** Pasted service-account JSON, or an ADC-shaped document. Renderer -> main only. */
      keyJson?: string
      /** Absolute path to an existing credentials JSON on disk. */
      keyPath?: string
      /** A bare OAuth access token (the { block: id } source may supply one). */
      accessToken?: string
      projectId?: string
      region?: string
      zone?: string
      /** true => materialise + write session env. false/absent => read-only validation. */
      registerSession?: boolean
      /** Author `scopes` prop — required of user credentials when set (SA exempt). */
      scopes?: string[]
    }
    result: {
      valid: boolean
      account?: GoogleAccountInfo
      projectId?: string
      projectName?: string
      credentialType?: GoogleCredentialTypeIpc
      /** Absolute path of the materialised credentials file (registerSession only). */
      credentialsPath?: string
      /** Populated on registerSession with every project the credential can see. */
      projects?: GoogleProjectIpc[]
      error?: string
      sessionEnvWarning?: string
      /** Present when the credential validated but lacks author-required scopes. */
      insufficientScopes?: boolean
      missingScopes?: string[]
      grantedScopes?: string[]
    }
  }
  // Capability probe, so the Google Sign-In tab can render disabled on FIRST
  // paint rather than after a click that was always going to fail. The client
  // id itself never crosses IPC.
  "google:oauth-available": {
    params: Record<string, never>
    result: { available: boolean }
  }
  "google:oauth-start": {
    // clientId/clientSecret/clientFile/scopes are optional — MAIN resolves
    // the Desktop OAuth client from author props, a client_secret JSON file,
    // operator env (GOOGLE_OAUTH_CLIENT_*), or build defaults. An author
    // clientId must come with its clientSecret (and not with clientFile):
    // without a secret the minted authorized_user document cannot be refreshed.
    params: {
      clientId?: string
      clientSecret?: string
      clientFile?: string
      scopes?: string[]
      loginHint?: string
    }
    result: {
      flowId?: string
      authUrl?: string
      redirectUri?: string
      expiresInSeconds?: number
      error?: string
    }
  }
  "google:oauth-poll": {
    // METADATA-ONLY. On "complete" MAIN has already exchanged the code,
    // registered the secrets for redaction, materialised the ADC file and
    // written the session env. No token crosses IPC.
    params: { flowId: string; blockId?: string; region?: string; zone?: string }
    result: {
      status: "pending" | "complete" | "expired" | "failed"
      account?: GoogleAccountInfo
      projectId?: string
      credentialsPath?: string
      projects?: GoogleProjectIpc[]
      scopes?: string[]
      /** Region/zone MAIN wrote on "complete". What the block publishes. */
      region?: string
      zone?: string
      error?: string
      sessionEnvWarning?: string
    }
  }
  // A loopback listener is a real OS resource — cancel must reach main.
  "google:oauth-cancel": { params: { flowId: string }; result: { ok: true } }
  "google:gcloud-configurations": {
    params: Record<string, never>
    result: {
      configurations: GcloudConfigurationIpc[]
      activeConfiguration?: string
      configRoot?: string
      /** Present when application_default_credentials.json exists. Metadata only. */
      adc?: AdcInfoIpc
      error?: string
    }
  }
  "google:gcloud-auth": {
    params: {
      blockId?: string
      configuration?: string
      /** The account the block showed. MAIN refuses to sign in as a different one. */
      confirmedPrincipal?: string
      projectId?: string
      region?: string
      zone?: string
      /** Author `scopes` prop — required of user ADC when set. */
      scopes?: string[]
    }
    result: {
      valid: boolean
      account?: GoogleAccountInfo
      projectId?: string
      /** The EXISTING ADC path — nothing is copied for this tab. */
      credentialsPath?: string
      projects?: GoogleProjectIpc[]
      /**
       * Region/zone MAIN wrote: the requested ones, else the configuration's
       * own. What the block publishes.
       */
      region?: string
      zone?: string
      error?: string
      sessionEnvWarning?: string
      /** Present when the credential validated but lacks author-required scopes. */
      insufficientScopes?: boolean
      missingScopes?: string[]
      grantedScopes?: string[]
    }
  }
  // READ-ONLY detection: metadata only, no session write. The detect/confirm
  // split (src/domain/aws/auth.ts:55-104) is deliberate — do not collapse it.
  "google:env-credentials": {
    params: {
      prefix?: string
      defaultProject?: string
      source?: "env" | "adc" | "gcloud"
      /** Pins the gcloud configuration the 'gcloud' source reads. */
      configuration?: string
      /** Author `scopes` prop — required of user ADC when set. */
      scopes?: string[]
    }
    result: {
      found: boolean
      valid?: boolean
      account?: GoogleAccountInfo
      projectId?: string
      projectName?: string
      credentialType?: GoogleCredentialTypeIpc
      source?: "env" | "adc" | "gcloud"
      /** Which env var supplied it, e.g. "GOOGLE_APPLICATION_CREDENTIALS". */
      envVar?: string
      /** Credential file path when the source was a file. Not a secret. */
      path?: string
      configuration?: string
      quotaProjectId?: string
      warning?: string
      error?: string
      /** Present when the credential validated but lacks author-required scopes. */
      insufficientScopes?: boolean
      missingScopes?: string[]
      grantedScopes?: string[]
    }
  }
  // Same detection, but MAIN writes the session env. Returns metadata only —
  // unlike aws:env-credentials-confirm, which returns the raw keys.
  "google:env-credentials-confirm": {
    params: {
      blockId?: string
      prefix?: string
      /** Which detection source is being confirmed. */
      source?: "env" | "adc" | "gcloud"
      configuration?: string
      /** The account the block showed. MAIN refuses to sign in as a different one. */
      confirmedPrincipal?: string
      projectId?: string
      region?: string
      zone?: string
      /** Author `scopes` prop — required of user ADC when set. */
      scopes?: string[]
    }
    result: {
      valid: boolean
      account?: GoogleAccountInfo
      projectId?: string
      credentialsPath?: string
      credentialType?: GoogleCredentialTypeIpc
      /**
       * Region/zone MAIN wrote: the requested ones, else the gcloud
       * configuration's or env's own. What the block publishes.
       */
      region?: string
      zone?: string
      error?: string
      sessionEnvWarning?: string
      insufficientScopes?: boolean
      missingScopes?: string[]
      grantedScopes?: string[]
    }
  }
  // The project picker. The credential is resolved MAIN-side (pending flow,
  // then the CALLING BLOCK's own credential, then the session env) — never
  // passed in. `blockId` is what keeps a second GoogleAuth block from listing
  // the first block's projects.
  "google:projects": {
    params: { blockId?: string; flowId?: string; query?: string; pageSize?: number }
    result: { projects: GoogleProjectIpc[]; error?: string }
  }
  // Project selection happens after auth; MAIN owns the session-env write,
  // which re-points the session at the CALLING block's credential, account
  // and new project together. Keys that credential does not carry can survive
  // from another block; see google-session-env.ts.
  "google:set-project": {
    params: { blockId?: string; projectId: string; region?: string; zone?: string }
    result: {
      ok: boolean
      projectName?: string
      /**
       * Region/zone MAIN wrote: the requested ones, else those the block
       * authenticated with. What the block publishes.
       */
      region?: string
      zone?: string
      error?: string
      sessionEnvWarning?: string
    }
  }
  // <- aws:check-region, and it fails OPEN like one: `enabled: false` only for
  // a project the credential definitively cannot read. An inconclusive answer
  // (Resource Manager API disabled, network blip) reports enabled with no
  // warning rather than a red herring on the success card.
  "google:check-project": {
    params: { blockId?: string; projectId: string }
    result: { enabled: boolean; warning?: string }
  }
  // The renderer has published `credentialsPath` as this block's
  // GOOGLE_APPLICATION_CREDENTIALS output, so any file the block superseded on
  // the way here is finally safe to zero. MAIN cannot infer this moment: it
  // materialises during the auth call, but the renderer keeps handing the OLD
  // path to `<Command googleAuthId>` steps until the flow reaches
  // `completeAuthentication` — potentially several clicks later.
  "google:credential-committed": {
    params: { blockId?: string; credentialsPath?: string }
    result: { ok: true }
  }
  // Send a request as the user the GoogleAuth block `blockId` signed in as,
  // for another block such as a lookup. MAIN resolves that block's credential
  // and sends only GET requests, to the hosts src/domain/send-as-me/google.ts
  // lists, and rejects anything else.
  "google:send": {
    params: { blockId: string; request: HttpRequest }
    result: HttpReply
  }

  "azure:detect": {
    params: { prefix?: string; sources: AzureDetectionSourceIpc[]; cloud?: AzureCloud }
    result: {
      found: boolean
      source?: AzureDetectionSourceIpc
      principalName?: string
      tenantId?: string
      subscriptionId?: string
      subscriptionName?: string
      envVarPrefix?: string
      error?: string
      cliMissing?: boolean
    }
  }
  "azure:confirm-detected": {
    params: AzureSignInPinsIpc & {
      blockId: string
      source: AzureDetectionSourceIpc
      prefix?: string
      cloud?: AzureCloud
    }
    result: AzureSignInResultIpc
  }
  "azure:login-start": {
    params: { blockId: string; deviceCode: boolean; tenantId?: string; cloud?: AzureCloud }
    result: { flowId?: string; error?: string; cliMissing?: boolean }
  }
  "azure:login-poll": {
    params: AzureSignInPinsIpc & { flowId: string }
    result:
      | AzureSignInResultIpc
      | { status: "pending"; verificationUri?: string; userCode?: string }
  }
  "azure:cancel": { params: { blockId: string }; result: { ok: true } }
  "azure:service-principal": {
    params: AzureSignInPinsIpc & {
      blockId: string
      clientId: string
      tenantId: string
      clientSecret?: string
      certificatePath?: string
      cloud?: AzureCloud
    }
    result: AzureSignInResultIpc
  }
  "azure:select-context": {
    params: {
      blockId: string
      tenantId: string
      subscriptionId?: string
      requiredRoles?: RequiredRole[]
    }
    result: AzureSignInResultIpc
  }
  "azure:validate-session": {
    params: { blockId: string; configDir: string; tenantId: string }
    /**
     * `ended`: the block's config dir is gone, as it is after Runbooks quits,
     * so the sign-in can't be checked, only made again.
     */
    result: { valid: boolean; unreachable?: boolean; ended?: boolean; error?: string }
  }

  // GitHub Authentication
  //
  // Every github:* channel targets ONE GitHub host via an optional `host`
  // (github.com, a GHES host, or a `<sub>.ghe.com` tenant; bare host or URL),
  // defaulting to github.com. Main parses it strictly — an unparseable host is
  // refused, never rebound to github.com — and every token read, validated or
  // written stays with that host.
  //
  // Enumerate the known GitHub hosts for the picker: the merged, deduped
  // union of gh's hosts.yml hosts, GH_HOST, the session host, persisted
  // recents and github.com — annotated with provenance and an OFFLINE-ONLY
  // credential check. `defaultHost` follows the precedence (persisted pick
  // when it still has a credential > GH_HOST > github.com).
  "github:enumerate-hosts": {
    params: Record<string, never>
    result: {
      hosts: Array<{
        host: string
        sources: Array<"gh" | "env" | "session" | "recent">
        /** Offline-only: credential FOUND (not yet validated). */
        hasCredential: boolean
      }>
      defaultHost: string
    }
  }
  // Persist an explicit dropdown pick so it survives restart.
  "github:host-picked": { params: { host: string }; result: { ok: true } }
  "github:validate": {
    // custody: `useSessionToken` validates the provider's SESSION credential
    // for `host` (the {block:'GitAuth-id'} chaining mode — no token crosses
    // IPC); `registerSession` makes MAIN write the session env on success
    // (the PAT path); the renderer never writes session credentials.
    params: { token?: string; host?: string; registerSession?: boolean; useSessionToken?: boolean }
    result: {
      valid: boolean
      user?: GitHubUser
      scopes?: string[]
      tokenType?: string
      error?: string
      status?: number
      host?: string
    } & VcsDetectionMeta
  }
  "github:oauth-start": {
    // clientId/scopes are optional — main owns the defaults (the
    // custom-clientId author prop keeps sending an explicit clientId). The
    // Gruntwork default client ID applies to github.com only: for an
    // enterprise host without a clientId the call REJECTS (OAuth unavailable)
    // rather than falling back to github.com.
    params: { clientId?: string; scopes?: string[]; host?: string }
    // expiresIn: seconds until the device code expires; the renderer polls
    // until then.
    result: {
      deviceCode: string
      userCode: string
      verificationUri: string
      interval: number
      expiresIn?: number
      error?: string
    }
  }
  "github:oauth-poll": {
    // the completion result is METADATA-ONLY — no access token crosses
    // IPC; main writes the session env before reporting completion.
    params: { clientId?: string; deviceCode: string; host?: string }
    result: {
      status?: string
      pending?: boolean
      user?: GitHubUser
      scopes?: string[]
      tokenType?: string
      /** When the token expires, as an ISO timestamp. Absent when it doesn't. */
      expiresAt?: string
      /** GitHub answered slow_down: back off before the next poll. */
      slowDown?: boolean
      /** With slowDown: the minimum interval GitHub now requires, in seconds. */
      interval?: number
      error?: string
      /** The session-env write failed AFTER the token validated. */
      sessionEnvWarning?: string
    }
  }
  // detection results are METADATA-ONLY (outcome/source/user/scopes/
  // tokenType — never the raw token).
  "github:env-credentials": {
    params: { envVar?: string; prefix?: string; githubAuthId?: string; host?: string }
    result: {
      found: boolean
      valid?: boolean
      user?: GitHubUser
      scopes?: string[]
      tokenType?: string
      error?: string
      status?: number
      /** The GitHub host this credential was detected/validated against. */
      host?: string
    } & VcsDetectionMeta
  }
  "github:cli-credentials": {
    params: { host?: string }
    result: {
      found: boolean
      user?: GitHubUser
      scopes?: string[]
      tokenType?: string
      error?: string
      status?: number
      /** The GitHub host this credential was detected/validated against. */
      host?: string
    } & VcsDetectionMeta
  }
  // API queries use the session credential for `host` (omitted: the
  // session's GitHub host) and call that host's API.
  "github:orgs": { params: { host?: string } | void; result: GitHubOrg[] }
  "github:repos": { params: { org: string; host?: string }; result: GitHubRepo[] }
  "github:refs": { params: { owner: string; repo: string; host?: string }; result: GitHubRef[] }
  "github:labels": {
    params: { owner: string; repo: string; host?: string }
    result: { labels?: string[] }
  }

  // GitLab Authentication
  // Enumerate the known GitLab hosts for the picker:
  // the merged, deduped union of glab-config hosts, env hosts, the session
  // host, and persisted recents — annotated with provenance and an
  // OFFLINE-ONLY credential check (no network, no per-host subprocess).
  // `defaultHost` follows the precedence (persisted pick when it still has
  // a credential > env > glab's top-level host > gitlab.com).
  "gitlab:enumerate-hosts": {
    params: Record<string, never>
    result: {
      hosts: Array<{
        host: string
        sources: Array<"glab" | "env" | "session" | "recent">
        /** Offline-only: credential FOUND (not yet validated). */
        hasCredential: boolean
      }>
      defaultHost: string
    }
  }
  // Persist an explicit dropdown pick (any source) so it survives restart.
  // Renderer-initiated on every HostSelect change.
  "gitlab:host-picked": { params: { host: string }; result: { ok: true } }
  "gitlab:validate": {
    // The GitLab instance to validate against (default gitlab.com). `host` is a
    // bare host from the picker (or an authored `host` prop); `instanceUrl` is a
    // manually-entered instance URL that overrides `host` when present.
    // registerSession/useSessionToken per github:validate (custody).
    params: {
      token?: string
      host?: string
      instanceUrl?: string
      registerSession?: boolean
      useSessionToken?: boolean
    }
    result: {
      valid: boolean
      user?: GitHubUser
      scopes?: string[]
      tokenType?: string
      error?: string
      status?: number
    } & VcsDetectionMeta
  }
  "gitlab:env-credentials": {
    // Param keys mirror github:env-credentials so the shared useGitAuth hook can
    // call either channel with one payload shape; the gitlab handler ignores
    // envVar/githubAuthId. `host` (picker) or `instanceUrl` (manual field,
    // overrides `host`) selects the instance to validate against.
    params: {
      envVar?: string
      prefix?: string
      githubAuthId?: string
      host?: string
      instanceUrl?: string
    }
    result: {
      found: boolean
      valid?: boolean
      user?: GitHubUser
      scopes?: string[]
      tokenType?: string
      error?: string
      status?: number
      host?: string
    } & VcsDetectionMeta
  }
  "gitlab:cli-credentials": {
    // `host` selects which glab-configured instance to detect (default: glab's
    // own default host); `instanceUrl` (manual field) overrides it when present.
    params: { host?: string; instanceUrl?: string }
    result: {
      found: boolean
      user?: GitHubUser
      scopes?: string[]
      tokenType?: string
      error?: string
      status?: number
      host?: string
    } & VcsDetectionMeta
  }
  // Re-read glab's token for the session's glab OAuth sign-in and swap a
  // fresher one into the session env. Metadata only: no token crosses IPC.
  // `not-glab` means the session credential is not one this applies to.
  "gitlab:refresh-cli-credential": {
    params: { host?: string; instanceUrl?: string }
    result: GitLabCliRefreshResult
  }
  // `host` is the GitLab instance host the repo lives on (self-hosted or
  // gitlab.com), derived by the renderer from the repo's remote URL.
  "gitlab:labels": {
    params: { owner: string; repo: string; host?: string }
    result: { labels?: string[] }
  }
  // Repository browser queries. They use the session's GitLab token, sent
  // only to the instance it is bound to; `host` (bare host, port kept) names
  // that instance and defaults to it. A failure rejects.
  "gitlab:namespaces": { params: { host?: string }; result: GitLabNamespace[] }
  "gitlab:projects": {
    params: {
      namespace: { id: number; kind: GitLabNamespace["kind"] }
      search?: string
      host?: string
    }
    result: { projects: GitLabProject[]; truncated: boolean }
  }
  // `project` is the project's full path, such as `group/subgroup/project`.
  "gitlab:refs": { params: { project: string; host?: string }; result: GitLabRef[] }

  // Git Operations
  /** A clone that fails rejects. */
  "git:clone": {
    params: GitCloneRequest
    result:
      | {
          status: "success"
          error?: undefined
          fileCount: number
          absolutePath: string
          relativePath: string
          /** Branch the clone landed on — the base branch of any PR opened against it. */
          ref: string
          /** False for a repo with no commits: it has no branch a PR could target. */
          hasCommits: boolean
          outputs: Record<string, string>
        }
      /** git:clone-cancel stopped the clone. */
      | { status: "cancelled"; error?: undefined }
      /** The destination exists, and the request didn't set `force` to replace it. */
      | { status?: undefined; error: "directory_exists" }
  }
  // Stops the clone started with this `cloneId`: git is killed, not just
  // detached from the UI, so it can't keep writing into the destination.
  "git:clone-cancel": { params: { cloneId: string }; result: { ok: true } }
  "git:local-repo": {
    params: GitLocalRepoRequest
    result: GitLocalRepoResponse
  }
  // Commit the clone's changes onto an open PR/MR's branch, then push it.
  "git:push": {
    params: {
      worktreePath: string
      /** The branch to commit on and push. Left out, the branch the clone is on. */
      branchName?: string
      /** The message for the commit of the clone's changes. */
      commitMessage: string
      /**
       * Repo-relative paths to commit. Left out, every change in the clone; an
       * empty list pushes the commits already made.
       */
      paths?: string[]
      provider?: "github" | "gitlab"
      /** Renderer-chosen id for this push; each of its git:* events carries it back. */
      requestId: string
    }
    result:
      | {
          ok: true
          branch: string
          /** The commit the pushed branch is at. */
          commitSha?: string
          /** Whether a new commit was made, not only existing ones pushed. */
          committed: boolean
        }
      | { error: string }
  }
  "git:init-default-branch": {
    params: { worktreePath: string; branch: string; provider?: "github" | "gitlab" }
    result: { branch: string } | { error: string }
  }
  "git:pull-request": {
    params: PullRequestRequest
    result: { url: string; number: number } | { error: string }
  }
  "git:merge-request": {
    params: PullRequestRequest
    result: { url: string; number: number } | { error: string }
  }
  "git:delete-branch": { params: { worktreePath: string; branch: string }; result: { ok: true } }
  /** Whether a GitHub pull request can merge now, as GitHub says, and with which method. */
  "git:pr-merge-state": { params: GitHubPrRef; result: MergeState }
  /** Merges a GitHub pull request with the method GitHub says it can merge with now. */
  "git:pr-merge": { params: GitHubPrRef & { headSha: string }; result: { sha: string } }
  /** Commits HEAD has that origin's copy of `baseBranch` (else the local one) doesn't. */
  "git:commits-ahead": {
    params: { worktreePath: string; baseBranch: string }
    result: { count: number }
  }

  // Workspace
  /** The tree of `worktreePath`, a repo or one of its folders, as getWorkspaceTree builds it. */
  "workspace:tree": { params: { worktreePath: string }; result: WorkspaceTreeResponse }
  "workspace:dirs": { params: { worktreePath: string }; result: { dirs?: string[] } }
  "workspace:file": {
    params: { worktreePath: string; filePath: string }
    result: WorkspaceFileResponse
  }
  /** The repo's uncommitted changes, or only `singleFile`'s, as getWorkspaceChanges finds them. */
  "workspace:changes": {
    params: { worktreePath: string; singleFile?: string }
    result: WorkspaceChangesResponse
  }
  "workspace:register": { params: { worktreePath: string }; result: { ok: true } }
  "workspace:set-active": { params: { worktreePath: string }; result: { ok: true } }

  // Generated Files
  /**
   * Whether the session's generated directory has files. When it has, `fileTree`
   * and its truncation fields are that directory's tree, as a render returns it.
   * `outputPath` picks another directory under the session; the renderer sends
   * none, only a `sessionKey` that main ignores, for useIpc to check again
   * when the session changes.
   */
  "generated-files:check": {
    params: { outputPath?: string; sessionKey?: string } | void
    result: GeneratedFilesCheckResponse & {
      fileTree?: FileTreeNode[]
      truncatedTree?: boolean
      totalFiles?: number
      heavyDirs?: HeavyDir[]
    }
  }
  /** Main also reads an optional outputPath, as for generated-files:check; the renderer sends none. */
  "generated-files:delete": { params: void; result: GeneratedFilesDeleteResponse }

  // File Operations
  /** The file at `path`, as readFileMetadata reads it. */
  "file:read": { params: { path: string }; result: FileData & { contentHash: string } }

  // Watch Mode
  "watch:subscribe": { params: void; result: { ok: true } }

  // CLI
  "cli:check-install": {
    params: void
    result: { installed: boolean; symlinkPath?: string; targetPath?: string; platform: string }
  }
  "cli:install": {
    params: void
    result: { ok: true; symlinkPath: string }
  }
  // The command palette's Install / Uninstall: the same flows as the menu
  // items, which report the outcome (or that there was nothing to do) in a
  // native dialog rather than to the caller.
  "cli:install-with-dialog": { params: void; result: { ok: true } }
  "cli:uninstall-with-dialog": { params: void; result: { ok: true } }

  // VCS CLI diagnostics: which provider CLIs are
  // installed, their versions / probe floors, and (Windows) git's TLS
  // backend. Drives the manual-UI hint copy and the schannel suggestion.
  "vcs:cli-status": {
    params: void
    result: { gh: VcsCliStatus; glab: VcsCliStatus; git?: { sslBackend?: string } }
  }
  // Flush the per-(binary,host) CLI read cache (invalidation): called by
  // the renderer on every explicit re-detection — HostSelect Reload, the
  // GitHub "Check again" control, and an explicit host pick — so a terminal
  // `gh auth switch`/re-login is picked up on demand rather than after TTL.
  "vcs:invalidate-cache": { params: void; result: { ok: true } }
  // The Windows mitigation: `git config --global http.sslBackend
  // schannel`, applied ONLY on an explicit button press (the one consented
  // write Runbooks ever offers — git config, never credentials).
  "vcs:apply-git-schannel": { params: void; result: { ok: boolean; error?: string } }

  // Native (Electron-only)
  "native:open-external": { params: { url: string }; result: { ok: true } }
  "native:show-open-dialog": {
    params: { properties: string[]; filters?: Array<{ name: string; extensions: string[] }> }
    result: { filePaths: string[] }
  }
  "native:open-runbook-dialog": { params: void; result: { ok: boolean } }
  // The app's version, for the welcome screen and the command palette: the
  // only places it shows on Windows and Linux, which have no About panel.
  "native:app-version": { params: void; result: { version: string } }
  "native:close-runbook": { params: void; result: { ok: true } }
  /** Replace the open runbook's session with a new one, as File > Reset Session does. */
  "native:reset-session": { params: void; result: { ok: true } }
  /** The user's home directory, which paths on screen are shortened against (as `~`). */
  "native:get-home-dir": { params: void; result: { path: string } }
  "native:get-cli-config": {
    params: void
    result: {
      /**
       * The local runbook the page opens: the one the app was launched with,
       * or, after View > Reload, the one the page before it showed.
       */
      runbookPath?: string
      /** Where `runbookPath` was cloned from, when it is a remote runbook. */
      remoteSource?: string
      /** The page reloaded: runbook:get should be told so, to keep the session it showed. */
      reload?: true
      remoteUrl?: string
      watch?: boolean
      disableLiveFileReload?: boolean
    }
  }
  "native:set-theme": {
    params: { theme: "light" | "dark" | "system" }
    result: { ok: true }
  }

  // Custom CA certificate (electron/main/custom-ca.ts): a certificate file
  // whose certificates Runbooks trusts besides the OS trust store's and Node's.
  "tls:custom-ca-status": { params: void; result: CustomCaStatus }
  /**
   * Main shows a file dialog and trusts the certificates in the file picked,
   * in place of any custom CA set before. `canceled`: no file was picked.
   * `rejected`: the file picked has no usable certificate, or couldn't be
   * handed on to spawned processes or saved, as a sentence fit to show the
   * user; nothing changed.
   */
  "tls:choose-custom-ca": {
    params: void
    result: { status: CustomCaStatus; canceled?: true; rejected?: string }
  }
  /**
   * Stops trusting the custom CA, and forgets it. `rejected`: it couldn't be
   * removed everywhere, as a sentence fit to show the user; nothing changed.
   */
  "tls:clear-custom-ca": { params: void; result: { status: CustomCaStatus; rejected?: string } }
  // AI agent access (electron/main/agent/): an MCP server on 127.0.0.1 that
  // drives the open runbook through the renderer. Off by default.
  "agent:status": { params: void; result: AgentServerStatus }
  /** Turn agent access on or off, or ask (or not) before each run an agent starts. */
  "agent:update": {
    params: { enabled?: boolean; confirmRuns?: boolean }
    result: AgentServerStatus
  }
  /** The renderer's answer to an agent:request. */
  "agent:respond": { params: AgentResponse; result: { ok: true } }
}

// ---------------------------------------------------------------------------
// Send channels (server-to-client events, replaces SSE)
// ---------------------------------------------------------------------------

/** What Edit > Find…, Find Next and Find Previous ask the renderer's find bar to do. */
export type FindAction = "open" | "next" | "previous"

export interface IpcEventMap {
  // Every exec event has the `executionId` of its exec:run, since several runs
  // can be streaming at once.
  "exec:log": { executionId: string; line: string; timestamp: string; replace?: boolean }
  "exec:log-file": { executionId: string; path: string }
  /** The files a step captured, as the executor reports them. */
  "exec:files-captured": FilesCapturedEvent & { executionId: string }
  /**
   * `path` is the runbook the watcher watches (as runbook:get resolved it), so
   * after a failed open the renderer reloads that runbook, not the failed one.
   */
  "watch:file-change": { type: "reload"; path: string }
  /**
   * Script files the registry was built from were written on disk.
   * `componentIds` are the blocks that run them: each asks
   * runbook:script-change whether its script now differs, and no other block
   * does anything.
   */
  "watch:script-change": { componentIds: string[] }
  /** `cloneId` echoes the request's, so a listener can drop another clone's lines. */
  "git:clone-progress": { line: string; timestamp: string; cloneId?: string }
  // Every git:log, git:status, git:pr-result, git:outputs and git:error event
  // has the `requestId` of the git:pull-request, git:merge-request or git:push
  // that sent it, since several PR/MR blocks can be running at once.
  "git:log": { requestId: string; line: string; timestamp: string; replace?: boolean }
  "git:status": { requestId: string; status: string; exitCode: number }
  "git:pr-result": {
    requestId: string
    prUrl: string
    prNumber: number
    branchName: string
    /** The head branch already had this PR/MR open, and the push updated it. */
    alreadyOpen: boolean
  }
  "git:outputs": { requestId: string; outputs: Record<string, string> }
  "git:error": { requestId: string; message?: string; code?: string; branchName?: string }
  "file:open-runbook": { path: string; remoteSource?: string }
  "menu:open-url-prompt": void
  "menu:close-runbook": void
  /** File > Rename Session…: the title bar turns the session's name into a field. */
  "menu:rename-session": void
  /** File > Switch Session…: the renderer shows the saved sessions. */
  "menu:switch-session": void
  "menu:preferences": void
  /** Custom CA Certificate…: the renderer shows the custom CA dialog. */
  "menu:custom-ca": void
  "menu:find": { action: FindAction }
  "menu:open-command-palette": void
  "registry:updated": void
  /** The MCP server asks the renderer to read or act on the open runbook; answered with agent:respond. */
  "agent:request": AgentRequestEvent
  /** An agent's request passed the server's checks: show that an agent is connected. */
  "agent:activity": void
  "agent:status-changed": AgentServerStatus
  // Pushed by main on every VCS session-env write:
  // the session holds a single GITLAB_TOKEN/GITLAB_HOST pair, so a
  // second GitLab block authenticating a different host silently replaces the
  // first block's credential — its AuthSuccess card renders a stale-session
  // warning off this event instead of implying its credential is still active.
  "vcs:session-changed": { provider: "github" | "gitlab"; host: string; source?: string }
  /** Progress of a <TfModule> plan or apply; `runId` echoes the request's, `at` is when it happened. */
  "terragrunt-apply:event": { runId: string; event: RunEvent; at: string }
  // Main swapped a fresher glab token into the session (gitlab-cli-refresh.ts).
  "gitlab:cli-credential-refreshed": {
    host: string
    user: GitHubUser
    scopes?: string[]
    expiresAt?: string
  }
}

// ---------------------------------------------------------------------------
// Channel name helpers
// ---------------------------------------------------------------------------

export type InvokeChannel = keyof IpcChannelMap
export type EventChannel = keyof IpcEventMap

export interface BoilerplateConfig {
  variables: BoilerplateVariable[]
  sections: Section[]
}

export interface BoilerplateVariable {
  name: string
  type: string
  description?: string
  default?: unknown
}

/** What boilerplate:render wrote: each file's path relative to `outputDir`. */
export interface RenderResponse {
  message: string
  outputDir: string
  templatePath: string
  /**
   * The output dir's tree, with the truncation fields below. Empty for the
   * worktree target, and left out with them when the render changed nothing.
   */
  fileTree?: FileTreeNode[]
  totalFiles?: number
  truncatedTree?: boolean
  heavyDirs?: HeavyDir[]
  deletedFiles: string[]
  createdFiles: string[]
  modifiedFiles: string[]
  /** Unchanged files, which the render didn't write. */
  skippedFiles: string[]
}

export interface ResolveInputsRequest {
  /** Input values by name; template-valued ones are resolved. */
  inputs: Record<string, unknown>
  /** Block outputs for `{{ .outputs.<block>.<name> }}`, as plain strings. */
  outputs?: Record<string, Record<string, string>>
}

export interface TfModuleReadRequest {
  /** The module: a Git source, or its folder relative to the runbook. */
  source: string
}

/** Where a <TfModule> block's code goes in a repository. */
export interface TfModuleRepo {
  /** The repository's checkout in the session, when a <GitClone> block cloned it. */
  worktreePath?: string | undefined
  /** The unit's folder in the repository. */
  path: string
  /** The branch the code is compared with, which a pull request merges into. */
  baseBranch?: string | undefined
}

/** A <TfModule> block's module, and the runbook's template for the code that uses it. */
export interface TfModuleCodeRef {
  /** The module: a Git source, or its folder relative to the runbook. */
  source: string
  /** The runbook's Boilerplate template for the code that uses the module, relative to the runbook. */
  template: string
}

export interface TfModuleRenderRequest extends TfModuleCodeRef {
  /** The <TfModule> block whose code it is, which names its workspace. */
  blockId: string
  /** The block's inputs, as it publishes them. */
  values: Record<string, unknown>
  /** The repository the code goes to, when there is one. */
  repo?: TfModuleRepo | undefined
}

/**
 * A <TfModule> block's code: in its workspace, beside a root.hcl Runbooks
 * writes when the code is a Terragrunt unit, when there's no repository, or
 * in the repository's tree.
 */
export type TfModuleCode =
  | { kind: "workspace"; files: UnitFile[]; tool: CodeTool }
  | {
      kind: "repo"
      tool: CodeTool
      /** The unit's folder in the repository. */
      folder: string
      files: RepoFile[]
      /** Whether the repository has a root.hcl above a Terragrunt unit, so Apply runs it there. */
      rootHcl: boolean
      /** The release of the module the code points at, as a Git source pinned to a tag. */
      source: string
    }

export interface TfModuleGenerateRequest extends TfModuleRenderRequest {
  /**
   * The files the last generate wrote, by path relative to the checkout. They
   * are removed before this one writes, so the checkout holds only its code.
   */
  replaces?: string[] | undefined
}

export interface TfModuleGenerated {
  code: TfModuleCode
  /** Paths, relative to the checkout, that it wrote; none without a checkout. */
  written: string[]
}

/** The unit a <TerragruntApply> block runs, and the credentials it runs with. */
export interface TerragruntApplyRequest {
  blockId: string
  /** The clone's checkout in the session. */
  worktreePath: string
  /** A unit's folder, relative to the clone's root. Set this or `stack`. */
  path?: string
  /** The folder of a stack, holding its terragrunt.stack.hcl, relative to the clone's root. */
  stack?: string
  /** The unit of `stack` to run, by its path in the stack, such as `account/budget`. */
  unit?: string
  /** The bound auth blocks' env vars, which Terragrunt runs with on top of the session's. */
  env: Record<string, string>
  /** In simulation mode, every block's inputs, by block id, for the simulated unit to read. */
  blockInputs?: Record<string, Record<string, unknown>> | undefined
}

export type SimulationState =
  | { enabled: false }
  | {
      enabled: true
      scenarios: { name: string; label: string; description?: string }[]
      /** The scenario blocks answer from. Absent while simulation.yml has a problem. */
      active?: string
      /** What the active scenario answers. Absent while simulation.yml has a problem or no scenario is picked. */
      answers?: SimulationAnswers
      /** The scenario's `scripts` keys that no block on the page has, likely a typo or a renamed block. */
      unmatchedScripts?: string[]
      /** What's wrong with simulation.yml, fit to show the author. */
      error?: string
    }

export interface SimulationRespondRequest {
  /** The lookup or check, such as `google.domains`. */
  id: string
  /** The use's params, as the runbook gives them. */
  with: Record<string, string>
  /** The module that declares it, as a <TfModule> block names one, whose recorded answers fill in. */
  module?: string | undefined
}

export interface TerragruntRunRequest extends TerragruntApplyRequest {
  /** Names the run, for its events and for `terragrunt-apply:cancel`. */
  runId: string
}

/** A unit of a stack: its path in the stack, and the units of the stack it depends on. */
export interface StackUnit {
  name: string
  dependencies: string[]
}

/** A stack's units in the order they apply, and the units its generation took out. */
export interface StackUnits {
  units: StackUnit[]
  /** Units generated before that the stack no longer has; their resources still exist. */
  removed: string[]
}

/** A command the unit runs with, and whether it's on the PATH. */
export interface ToolStatus {
  command: string
  found: boolean
  version?: string
  install: string
}

/**
 * What a <TerragruntApply> block found before planning. It stops at the
 * first thing that's missing: a tool, then a push.
 */
export type TerragruntPreflight =
  | { kind: "missing-tools"; tools: ToolStatus[] }
  | { kind: "unpushed"; tools: ToolStatus[]; message: string }
  | {
      kind: "ready"
      tools: ToolStatus[]
      /** The unit's `terraform.source`, when it sets one. */
      source?: string
      /** The unit's inputs, which the module's checks read as `.inputs`. */
      inputs: Record<string, unknown>
      /** The module, with its checks; none when there's no source or it can't be read. */
      module?: TfModuleSpec
      /** Why the module's checks can't run, when the source names one Runbooks can't read. */
      moduleNote?: string
      /** Units the stack's generation took out, whose resources still exist. */
      removed?: string[]
    }

/** A GitHub pull request on a clone's repository. */
export interface GitHubPrRef {
  /** The clone's checkout in the session, whose origin names the GitHub host. */
  worktreePath: string
  owner: string
  repo: string
  number: number
}

export interface ProfileInfo {
  name: string
  authType: "sso" | "static" | "assume_role" | "unsupported"
  ssoStartUrl?: string
  ssoRegion?: string
  region?: string
}

export interface SsoRole {
  roleName: string
  accountId: string
}

export interface SsoAccount {
  accountId: string
  accountName: string
  emailAddress?: string
}

export interface AwsCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  region: string
}

export type GoogleCredentialTypeIpc =
  | "service_account"
  | "authorized_user"
  | "external_account"
  | "impersonated_service_account"
  | "access_token"
  | "gce_metadata"

export interface GoogleAccountInfo {
  /** Service-account or user email. The `arn` analogue. */
  principal: string
  accountType: "service_account" | "user"
  scopes?: string[]
  /** When a bare access token expires, as an ISO timestamp. Absent for credentials that refresh. */
  expiresAt?: string
}

export interface GoogleProjectIpc {
  projectId: string
  displayName: string
  projectNumber?: string
  state?: string
}

export interface GcloudConfigurationIpc {
  name: string
  isActive: boolean
  account?: string
  project?: string
  region?: string
  zone?: string
  authType: "adc-user" | "adc-service-account" | "adc-external" | "config-only" | "unsupported"
}

export interface AdcInfoIpc {
  path: string
  type: GoogleCredentialTypeIpc
  clientEmail?: string
  quotaProjectId?: string
}

/**
 * Tri-state validation outcome. The split between
 * `invalid` (a real 401/403 — warn and continue the credential chain) and
 * `unreachable` (transport failure — stop the chain WITHOUT consuming sources)
 * is what keeps a TLS or network failure from ever rendering as "Invalid
 * credentials detected".
 */
export type VcsAuthOutcome = "valid" | "invalid" | "unreachable" | "absent"

/** Transport-failure classification, mirrored from src/errors VcsTransportErrorKind. */
export type VcsErrorKind = "tls" | "server-cert" | "network"

export type GitLabCliRefreshResult =
  | { outcome: "not-glab" }
  | {
      outcome: "refreshed" | "unchanged"
      host: string
      user: GitHubUser
      scopes?: string[] | undefined
      expiresAt?: string | undefined
    }
  | { outcome: "unreachable"; host: string; errorKind: VcsErrorKind; error?: string | undefined }
  // glab reports a sign-in but gave no working token; main left the session credential as it was.
  | { outcome: "transient"; host: string; error: string }
  | { outcome: "failed"; host: string; error: string }

/** Tri-state metadata carried by detection/validation results. */
export interface VcsDetectionMeta {
  outcome?: VcsAuthOutcome
  /** When a valid token expires, as an ISO timestamp. Absent when it doesn't, or isn't known. */
  expiresAt?: string
  /** Which source produced the credential (cli-channel results may be "config" — hosts.yml/config.yml fallbacks). */
  source?: "env" | "cli" | "config"
  /** "cli" marks probe-validated degraded auth (success-card transparency line). */
  validatedVia?: "direct" | "cli"
  /** Set when outcome is "unreachable": selects the TLS / server-cert / network card. */
  errorKind?: VcsErrorKind
  /**
   * For errorKind "tls": whether the cold out-of-process trust refresh child
   * succeeded before the retry. False degrades the TLS-card copy to
   * "…then restart Runbooks" (fallback).
   */
  coldReadOk?: boolean
  /** The env var a token came from (GITHUB_TOKEN, MYAPP_GH_TOKEN, OAUTH_TOKEN, …) — drives exact chip copy. */
  envVar?: string
  /** Exact warning-chip copy, rendered VERBATIM by the renderer (contracts). */
  warning?: string
  /** Manual-UI hint line (e.g. the keyring-blocked copy) — informational, never a warning chip. */
  hint?: string
  /** Both-set-and-differ visibility hint, rendered on the success card / manual UI. */
  divergenceHint?: string
  /**
   * The credential validated but MAIN's session-env write failed (e.g. no
   * active session) — auth still succeeded; the success card shows this
   * warning instead of the whole IPC call rejecting.
   */
  sessionEnvWarning?: string
}

/** Install/version status of a provider CLI (vcs:cli-status). */
export interface VcsCliStatus {
  installed: boolean
  version?: string
  /** Whether the installed version meets the validation-probe floor (gh ≥ 2.26.0, glab ≥ 1.75.0). */
  meetsFloor: boolean
}

export interface GitHubUser {
  login: string
  name?: string
  avatarUrl?: string
}

export interface GitHubOrg {
  /** GitHub numeric database ID — stable across renames. */
  id: number
  login: string
  name?: string
}

export interface GitHubRepo {
  /** GitHub numeric database ID — stable across renames and transfers. */
  id: number
  /** Numeric database ID of the owning user or organization. */
  ownerId: number
  name: string
  fullName: string
  private: boolean
  defaultBranch: string
}

export interface GitHubRef {
  ref: string
  type: "branch" | "tag"
}

export interface GitLabNamespace {
  id: number
  kind: "group" | "user"
  /** `group/subgroup`, or the username for a personal namespace. */
  fullPath: string
}

export interface GitLabProject {
  id: number
  name: string
  pathWithNamespace: string
  httpUrlToRepo: string
  defaultBranch?: string
  visibility: string
}

export interface GitLabRef {
  ref: string
  type: "branch" | "tag"
}

/**
 * Select an existing local checkout instead of cloning. `path` is the directory
 * the user picked (absolute, or relative to the session working directory); the
 * backend resolves it to the repository root before registering it.
 */
export interface GitLocalRepoRequest {
  path: string
  /**
   * Register the repo as a session worktree (granting the workspace/PR
   * handlers access to it). False — the default — only inspects the directory,
   * which is what the block's live "is this a repo?" preview needs; the user
   * confirming their selection is what registers it.
   */
  register?: boolean
  /**
   * Provider of the linked Git Auth block. Only used to decide whether the
   * numeric GitHub org/repo IDs can be resolved, exactly as in a clone.
   */
  provider?: "github" | "gitlab"
}

/** Result of selecting a local checkout (mirrors the git:clone result shape). */
export interface GitLocalRepoResponse {
  status: "success" | "fail"
  error?: string
  absolutePath?: string
  relativePath?: string
  fileCount?: number
  remoteUrl?: string
  /** Checked out branch or tag name; empty for a repo with no commits. */
  ref?: string
  refType?: "branch" | "tag" | "detached"
  commitSha?: string
  /** False for a repo with no commits: it has no branch a PR could target. */
  hasCommits?: boolean
  outputs?: Record<string, string>
}

export interface GitCloneRequest {
  url: string
  /**
   * Renderer-chosen id for this clone. git:clone-cancel uses it to stop the
   * clone, and git:clone-progress events carry it back.
   */
  cloneId?: string
  localPath?: string
  ref?: string
  /**
   * Directory to sparse-checkout, relative to the repository root. Empty or
   * "." clones the whole repository.
   */
  repo_path?: string
  credentials?: { token: string }
  /**
   * Provider of the linked Git Auth block ("github" | "gitlab"). Selects which
   * session token authenticates a private clone, independent of the remote
   * hostname — required for self-hosted instances. Omitted by callers with no
   * linked auth block, in which case the backend falls back to the well-known
   * SaaS hostnames.
   */
  provider?: "github" | "gitlab"
  force?: boolean
}

export interface PullRequestRequest {
  /** Renderer-chosen id for this request; each of its git:* events carries it back. */
  requestId: string
  worktreePath: string
  owner: string
  repo: string
  title: string
  body?: string
  baseBranch: string
  headBranch: string
  commitMessage: string
  labels?: string[]
}

export interface WorkspaceFileResponse {
  content: string
  language?: string
  isBinary: boolean
  path: string
  size: number
}
