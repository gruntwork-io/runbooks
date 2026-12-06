import { useState, useRef, useEffect, useMemo, useCallback } from "react"
import type { ReactNode } from "react"
import { useApi } from "@/contexts/ApiContext"
import { useGetFile } from "@/hooks/useApiGetFile"
import { useRunbookContext, useAllOutputs, type TemplateValue } from "@/contexts/useRunbook"
import { useApiExec } from "@/hooks/useApiExec"
import type { ExecState, FilesCapturedEvent, LogEntry } from "@/hooks/useApiExec"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { restoreRun, runEnded, runStarted } from "@/lib/sessionHistory"
import { useExecutableRegistry } from "@/hooks/useExecutableRegistry"
import { useGeneratedFiles } from "@/hooks/useGeneratedFiles"
import { useGitWorkTree } from "@/contexts/useGitWorkTree"
import { useLogs } from "@/contexts/useLogs"
import { usePageBlocks, type BlockComponentType } from "@/contexts/ComponentIdRegistry"
import { extractInlineInputsId } from "../lib/extractInlineInputsId"
import { extractTemplateDependenciesFromString } from "@/lib/extractTemplateDependencies"
import { computeSha256Hash } from "@/lib/hash"
import { normalizeBlockId } from "@/lib/utils"
import {
  buildTemplatePayload,
  hasEmptyNumericInputs,
  maskTemplateOutputs,
  referencesSensitiveOutput,
  revealTemplateOutputs,
  type BlockOutput,
  type TemplateContext,
} from "@/lib/templateUtils"
import {
  revealOutput,
  revealOutputs,
  type OutputValue,
  type OutputValues,
} from "@/lib/outputValues"
import type { ComponentType, ExecutionStatus } from "../types"
import type { AppError } from "@/types/error"
import { createAppError } from "@/types/error"
import { useScriptFileChange } from "./useScriptFileChange"
import { useTemplateDependencies } from "./useTemplateDependencies"
import { useOutputOverrides } from "./useOutputOverrides"
import type { PlanSummary } from "@/lib/planSummary"
import {
  applyOverrides,
  envValueParts,
  isOverridden,
  overrideFor,
  type EnvVar,
  type OutputRef,
} from "../lib/outputOverrides"
import type { ScriptFileChange } from "../../../../../../electron/shared/channels.ts"
import {
  AWS_AUTH_ENV_VARS,
  GIT_AUTH_ENV_VARS,
  GITHUB_AUTH_ENV_VARS,
  GOOGLE_AUTH_ENV_VARS,
  AZURE_AUTH_ENV_VARS,
} from "../../../../../../src/domain/exec/authEnv.ts"
import { AZURE_CREDENTIAL_ENV_VARS } from "../../../../../../src/domain/azure/env.ts"
import {
  decodeTenantRows,
  TENANT_BLOCK_TITLE_OUTPUT,
  TENANT_ROWS_OUTPUT,
  tenantRoleEnv,
  unmetTenantRoles,
  type TenantRow,
} from "../../../../../../src/domain/azure/tenantRoles.ts"
import { recheckTenantRoles } from "../../AzureAuth/tenantRecheck"
import {
  parseBlockEnv,
  sameBlockEnv,
  type BlockEnv,
} from "../../../../../../src/domain/exec/blockEnv.ts"

interface UseScriptExecutionProps {
  componentId: string
  path?: string | undefined
  command?: string | undefined
  /** Reference to one or more Inputs by ID. When multiple IDs are provided, variables are merged in order (later IDs override earlier ones). */
  inputsId?: string | string[] | undefined
  /** Reference to an AwsAuth block by ID for AWS credentials. The credentials will be passed as environment variables for this execution only. */
  awsAuthId?: string | undefined
  /** Reference to a GitHubAuth block by ID for GitHub credentials. The credentials will be passed as environment variables for this execution only. */
  githubAuthId?: string | undefined
  /** Reference to a GitAuth block by ID (GitHub or GitLab). Whichever token/user vars the referenced block emitted (GITHUB_* or GITLAB_*) are passed as environment variables for this execution only. */
  gitAuthId?: string | undefined
  /** Reference to a GoogleAuth block by ID for Google Cloud credentials. The block's credential path and project/region/zone vars are passed as environment variables for this execution only. */
  googleAuthId?: string | undefined
  /** Reference to an AzureAuth block by ID. The block's AZURE_CONFIG_DIR, tenant, subscription and service principal vars are passed as environment variables for this execution only. */
  azureAuthId?: string | undefined
  /** The tenant roles of the azureAuthId block the script needs ready (src/domain/azure/tenantRoles.ts). */
  azureTenants?: readonly string[] | undefined
  children?: ReactNode
  componentType: ComponentType
  /** Whether to use PTY (pseudo-terminal) for script execution. Defaults to true. Set to false to use pipes instead, which may be needed for scripts that don't work well with PTY. */
  usePty?: boolean | undefined
  /** Per-execution timeout in milliseconds. When omitted, the executor's default timeout applies. */
  timeoutMs?: number | undefined
  /** The block's `env` prop, as the runbook gives it: checked here (see blockEnv.ts). */
  env?: unknown
}

const NO_ENV: BlockEnv = {}

/**
 * Blocks whose outputs describe Azure or the repository. A script that uses
 * one of their outputs read that state.
 */
const AZURE_OR_REPO_BLOCK_TYPES: ReadonlySet<BlockComponentType> = new Set([
  "AzureAuth",
  "GitAuth",
  "GitHubAuth",
  "GitLabAuth",
  "GitClone",
])

const REPO_FILES_REFERENCE = /\bREPO_FILES\b/

/**
 * Whether a block's outputs from an earlier session may describe Azure or the
 * repository as they no longer are: the block signs in to Azure or a git host
 * through its props, reads the repository through $REPO_FILES, or uses
 * outputs of an Azure or git block, or outputs already marked from an earlier
 * run.
 */
function readsAzureOrRepo({
  azureAuthId,
  gitAuthId,
  githubAuthId,
  scriptTexts,
  outputBlockIds,
  isAzureOrRepoBlock,
}: {
  azureAuthId?: string | undefined
  gitAuthId?: string | undefined
  githubAuthId?: string | undefined
  /** The script and its env templates, as written. */
  scriptTexts: readonly string[]
  /** The blocks whose outputs the script or its env use. */
  outputBlockIds: readonly string[]
  isAzureOrRepoBlock: (blockId: string) => boolean
}): boolean {
  if (azureAuthId || gitAuthId || githubAuthId) return true
  if (scriptTexts.some((text) => REPO_FILES_REFERENCE.test(text))) return true
  return outputBlockIds.some(isAzureOrRepoBlock)
}

/** Information about an unmet auth dependency (AWS or GitHub) */
export interface UnmetAuthDependency {
  blockId: string
}

/**
 * Pure function: checks whether an auth dependency is satisfied.
 * Returns null if met (no authId, has env vars, or has __AUTHENTICATED marker),
 * or { blockId } if unmet.
 */
export function checkAuthDependency(
  authId: string | undefined,
  envVars: Record<string, string> | undefined,
  allOutputs: Record<string, { values: OutputValues }>,
  /**
   * Skip the `envVars`-non-empty short-circuit and let ONLY the
   * `__AUTHENTICATED` marker satisfy the dependency.
   *
   * Google needs this. `buildGoogleAuthEnvVars` force-emits
   * `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` even when blank (see its comment),
   * so `envVars` is NEVER empty for a `googleAuthId` — the short-circuit below
   * fires unconditionally and the marker is never read. That made the gate
   * one-way: once a block had authenticated, no later state could re-close it,
   * including a re-authentication that replaced the credential file the
   * previously published outputs still named.
   */
  markerOnly = false,
): UnmetAuthDependency | null {
  if (!authId) return null
  if (!markerOnly && envVars && Object.keys(envVars).length > 0) return null

  const normalizedId = normalizeBlockId(authId)
  const blockOutputs = allOutputs[normalizedId]
  if (blockOutputs?.values?.__AUTHENTICATED === "true") return null

  return { blockId: authId }
}

/**
 * Pure helper: collect the given env-var keys from an auth block's outputs.
 * Returns undefined when no block is referenced, the block has no outputs, or
 * none of the requested keys have a non-empty value.
 */
export function buildAuthEnvVars(
  blockId: string | undefined,
  allOutputs: Record<string, { values: OutputValues }>,
  keys: readonly string[],
): Record<string, string> | undefined {
  if (!blockId) return undefined
  const blockOutputs = allOutputs[normalizeBlockId(blockId)]
  if (!blockOutputs?.values) return undefined
  // The env vars are the credentials themselves, so sensitive outputs pass their real values
  const values: Partial<Record<string, string>> = revealOutputs(blockOutputs.values)
  const envVars: Record<string, string> = {}
  for (const key of keys) {
    const value = values[key]
    if (value && value !== "") {
      envVars[key] = value
    }
  }
  return Object.keys(envVars).length > 0 ? envVars : undefined
}

/**
 * Google's analogue of AWS's AWS_SESSION_TOKEN handling: CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE
 * bridges GOOGLE_APPLICATION_CREDENTIALS to the gcloud CLI's own credential store, and must be
 * re-emitted even blank rather than dropped by the generic buildAuthEnvVars. A bare access-token
 * credential has no file to bridge with, so its own outputs carry this key blank — but omitting it
 * here would fall through to whatever value a DIFFERENT GoogleAuth block left in the shared session
 * env, silently routing a bare `gcloud` call through a credential this block never authenticated.
 */
export function buildGoogleAuthEnvVars(
  blockId: string | undefined,
  allOutputs: Record<string, { values: OutputValues }>,
): Record<string, string> | undefined {
  if (!blockId) return undefined
  const blockOutputs = allOutputs[normalizeBlockId(blockId)]
  if (!blockOutputs?.values) return undefined
  const envVars = buildAuthEnvVars(blockId, allOutputs, GOOGLE_AUTH_ENV_VARS) ?? {}
  envVars.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE =
    revealOutput(blockOutputs.values.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE) || ""
  return envVars
}

export function buildAzureAuthEnvVars(
  blockId: string | undefined,
  allOutputs: Record<string, { values: OutputValues }>,
): Record<string, string> | undefined {
  if (!blockId) return undefined
  const blockOutputs = allOutputs[normalizeBlockId(blockId)]
  if (!blockOutputs?.values) return undefined
  const envVars = buildAuthEnvVars(blockId, allOutputs, AZURE_AUTH_ENV_VARS) ?? {}
  for (const name of AZURE_CREDENTIAL_ENV_VARS) envVars[name] ??= ""
  // The tenant ID of each of the block's tenant roles, as AZURE_TENANT_<ROLE>
  Object.assign(envVars, tenantRoleEnv(azureTenantRows(blockId, allOutputs)))
  return envVars
}

/** The tenant role rows an AzureAuth block published, or undefined. */
export function azureTenantRows(
  blockId: string | undefined,
  allOutputs: Record<string, { values: OutputValues }>,
): TenantRow[] | undefined {
  if (!blockId) return undefined
  const value = allOutputs[normalizeBlockId(blockId)]?.values?.[TENANT_ROWS_OUTPUT]
  return typeof value === "string" ? decodeTenantRows(value) : undefined
}

/**
 * Why a script that needs `required` tenant roles of AzureAuth block
 * `blockId` can't run yet, one sentence each; empty when they are all ready.
 */
export function checkAzureTenantRoles(
  blockId: string | undefined,
  required: readonly string[] | undefined,
  allOutputs: Record<string, { values: OutputValues }>,
): string[] {
  if (!required || required.length === 0) return []
  if (!blockId) return ["azureTenants needs azureAuthId, the AzureAuth block that declares them"]
  const values = allOutputs[normalizeBlockId(blockId)]?.values
  const title = values?.[TENANT_BLOCK_TITLE_OUTPUT]
  const name = `"${typeof title === "string" && title ? title : blockId}"`
  return unmetTenantRoles(required, azureTenantRows(blockId, allOutputs), name)
}

/**
 * The details under a script view render error when the script uses a
 * sensitive output: that render shows it as <redacted>, which a template that
 * processes the value can't handle, while the run renders the real value.
 */
export const SENSITIVE_DISPLAY_RENDER_NOTE =
  "The script view shows sensitive outputs as <redacted>, so a template that processes one (for example with fromJson) can fail here. Running the script uses the real value."

/**
 * How the auto-render treats the script: 'raw' has no template dependencies,
 * the two awaiting modes wait on referenced inputs or block outputs, and
 * 'render' renders it.
 */
type RenderMode = "raw" | "awaiting-inputs" | "awaiting-outputs" | "render"

interface UseScriptExecutionReturn {
  // Script content
  sourceCode: string
  /**
   * The raw, un-rendered script content (the `command` prop or the loaded file),
   * with `{{ … }}` references intact. Unlike `sourceCode`, this is never gated on
   * dependency state — instruction mode resolves from it directly (spec §6.4).
   */
  rawScriptContent: string
  language?: string | undefined

  // File loading
  fileError: AppError | null

  // The block's env prop
  /** Its variables' templates by name; none when the prop isn't valid. */
  envTemplates: BlockEnv
  /**
   * Its variables as the script will get them: rendered with the current
   * values, as the script is, else as written. Sensitive outputs show as
   * <redacted>.
   */
  envVars: EnvVar[]
  /** Why the env prop isn't valid, or null when it is. */
  envError: string | null
  /** Use `value` for an output the env reads, in place of what its block outputs. */
  overrideOutput: (ref: OutputRef, value: OutputValue) => void
  /** Go back to what the output's block outputs. */
  resetOutputOverride: (ref: OutputRef) => void

  // Variables
  /** All input dependency names found in the script (for "missing config" detection) */
  inputDependencies: string[]
  /** Input dependencies that don't have values yet */
  unmetInputDependencies: string[]
  hasAllInputDependencies: boolean
  inlineInputsId: string | null

  // Output dependencies
  /** Ids of the blocks whose outputs the script references */
  outputDependencyBlockIds: string[]
  unmetOutputDependencies: BlockOutput[]
  hasAllOutputDependencies: boolean

  // Template context for prop resolution by callers
  templateContext: TemplateContext

  // AWS Auth dependency
  unmetAwsAuthDependency: UnmetAuthDependency | null
  hasAwsAuthDependency: boolean

  // GitHub Auth dependency
  unmetGitHubAuthDependency: UnmetAuthDependency | null
  hasGitHubAuthDependency: boolean

  // Google Cloud Auth dependency
  unmetGoogleAuthDependency: UnmetAuthDependency | null
  hasGoogleAuthDependency: boolean

  unmetAzureAuthDependency: UnmetAuthDependency | null
  hasAzureAuthDependency: boolean
  /** Why the tenant roles the script needs (azureTenants) aren't ready; empty when they are. */
  unmetAzureTenants: string[]
  /** Whether those tenants are being checked again before a run. */
  checkingAzureTenants: boolean

  // Rendering
  /**
   * From the moment the script's values change until its render ends: the
   * debounce before the render starts as well as the render itself. (The
   * hook's own `isRendering` state covers only a render in flight.)
   */
  isRendering: boolean
  renderError: AppError | null

  // Execution
  status: ExecutionStatus
  logs: LogEntry[]
  /** Absolute path to the on-disk log file for the latest execution, if available. */
  logFilePath: string | null
  execError: AppError | null
  execute: () => void
  cancel: () => void

  // Block outputs (key-value pairs produced by script via $RUNBOOK_OUTPUT).
  // Sensitive ones are Redacted, so ViewOutputs masks them.
  outputs: OutputValues | null
  /**
   * The outputs are restored from a run in an earlier session and may be out
   * of date (see BlockOutputs.fromEarlierRun). Cleared when the block runs.
   */
  outputsFromEarlierRun: boolean

  // What the plans the script wrote to $RUNBOOK_PLAN_DIR will change
  plan: PlanSummary | null
  /**
   * The plan is restored from an earlier run. A plan describes
   * the infrastructure as it was when it was made, so a restored one is always
   * out of date. Cleared when the block runs.
   */
  planFromEarlierRun: boolean

  // Drift detection (script changed on disk since runbook was opened)
  hasScriptDrift: boolean
  /**
   * How a script file differs on disk from the version Run executes, or null
   * when it doesn't. While it is set, the script content above is the version
   * Run executes.
   */
  scriptFileChange: ScriptFileChange | null
  /** Make Run execute the script file as it is in `scriptFileChange`. */
  reloadScript: () => void
  isReloadingScript: boolean
  scriptReloadError: AppError | null
}

/**
 * Shared hook for script execution logic used by Check and Command components.
 * Handles file loading, variable collection, template rendering, and execution.
 */
export function useScriptExecution({
  componentId,
  path,
  command,
  inputsId,
  awsAuthId,
  githubAuthId,
  gitAuthId,
  googleAuthId,
  azureAuthId,
  azureTenants,
  children,
  componentType,
  usePty,
  timeoutMs,
  env,
}: UseScriptExecutionProps): UseScriptExecutionReturn {
  // IPC bridge for rendering the script's template
  const api = useApi()

  // Get executable registry to look up executable ID
  const { getExecutableByComponentId, registryVersion } = useExecutableRegistry()

  // Get file tree context for updating when files are captured
  const { updateGeneratedFileTree } = useGeneratedFiles()

  // Get worktree context for triggering immediate changelog refresh
  const { invalidateGitFileTree } = useGitWorkTree()

  // Get logs context for global log aggregation
  const { registerLogs } = useLogs()

  // Get runbook context for registering outputs and getting template context
  const { registerOutputs, markOutputsFromEarlierRun, getTemplateContext } = useRunbookContext()

  // Get the session's history, which keeps this block's runs
  const history = useSessionHistory()

  // Whether the block's registered outputs, if any, are the ones restored
  // from its last run in the history: true until it runs (see
  // outputsFromEarlierRun)
  const [hasRestoredOutputs, setHasRestoredOutputs] = useState(true)

  // The kinds of the blocks on the page, by id
  const { componentTypeOf } = usePageBlocks()

  // Callback to handle files captured from command execution
  const handleFilesCaptured = useCallback(
    (event: FilesCapturedEvent) => {
      // Update the file tree with the new tree from the backend
      // The fileTree is already validated by Zod in useApiExec
      if (event.fileTree) {
        updateGeneratedFileTree({
          fileTree: event.fileTree,
          truncatedTree: event.truncatedTree,
          totalFiles: event.totalFiles,
          heavyDirs: event.heavyDirs,
        })
      }
      // Trigger immediate changelog refresh so changes appear without waiting for next poll
      invalidateGitFileTree()
    },
    [updateGeneratedFileTree, invalidateGitFileTree],
  )

  // Publishes a finished run's outputs for other blocks to read. This is the
  // only place a run writes them. A run that published none registers an
  // empty map, which withdraws the outputs of the run before it and tells
  // downstream watchers (e.g. AwsAuth block-based detection) "ran but produced
  // no outputs" (an empty entry) apart from "hasn't run yet" (no entry).
  const handleFinished = useCallback(
    (outputValues: OutputValues) => {
      setHasRestoredOutputs(false)
      registerOutputs(componentId, outputValues)
    },
    [componentId, registerOutputs],
  )

  // Only load file content if path is provided (not for inline commands)
  const shouldFetchFile = !!path && !command
  const {
    data: fileData,
    error: getFileError,
    silentRefetch: rereadFile,
  } = useGetFile(path || "", shouldFetchFile)

  // Re-read the script file whenever the main process rebuilds the registry.
  // A watch-mode reload rebuilds it even when runbook.mdx was saved unchanged,
  // which neither recompiles the MDX nor remounts this block, so without this
  // the block would keep showing the script it first read while Run executes
  // the rebuilt registry's version. Reloading one script rebuilds its entry.
  const registryVersionRef = useRef(registryVersion)
  useEffect(() => {
    if (registryVersionRef.current === registryVersion) return
    registryVersionRef.current = registryVersion
    if (shouldFetchFile) rereadFile()
  }, [registryVersion, shouldFetchFile, rereadFile])

  // A script file that changes on disk keeps running as the registry's copy
  // until the user reloads it.
  const {
    change: scriptFileChange,
    reload: reloadScript,
    isReloading: isReloadingScript,
    reloadError: scriptReloadError,
  } = useScriptFileChange(
    componentId,
    shouldFetchFile ? getExecutableByComponentId(componentId)?.id : undefined,
  )

  // Determine raw script content: command prop takes precedence over file
  // path. A changed script file shows as the registry's copy, the version
  // Run executes; the file as read here may already be the changed one.
  const fileContent = scriptFileChange ? scriptFileChange.registeredContent : fileData?.content
  const rawScriptContent = command || fileContent || ""
  const language = fileData?.language

  // The block's env prop. MDX passes a new object on every render, so it's
  // keyed by its JSON. Run uses the registry's copy, which the main process
  // read from the runbook (see hasScriptDrift).
  const envKey = env === undefined ? "" : JSON.stringify(env)
  const parsedEnv = useMemo(
    () => parseBlockEnv(envKey === "" ? undefined : JSON.parse(envKey)),
    [envKey],
  )
  const envTemplates = parsedEnv.ok ? parsedEnv.env : NO_ENV
  const envError = parsedEnv.ok ? null : parsedEnv.error

  // The env values made of text and output references. The user can enter any
  // of those outputs by hand (see lib/outputOverrides.ts).
  const envParts = useMemo(
    () =>
      new Map(Object.entries(envTemplates).map(([name, value]) => [name, envValueParts(value)])),
    [envTemplates],
  )
  const overridableOutputs = useMemo(() => {
    const refs = new Map<string, OutputRef>()
    for (const parts of envParts.values()) {
      for (const part of parts ?? []) {
        if (part.kind === "output") refs.set(part.ref.fullPath, part.ref)
      }
    }
    return refs
  }, [envParts])
  const {
    overrides: outputOverrides,
    setOverride: overrideOutput,
    resetOverride: resetOutputOverride,
  } = useOutputOverrides(componentId, overridableOutputs)

  // State for computed hash of inline command content (for drift detection)
  // Store the command along with its hash to avoid race conditions when command prop changes
  const [commandHashResult, setCommandHashResult] = useState<{
    command: string
    hash: string
  } | null>(null)

  // Compute hash of inline command content when it changes
  useEffect(() => {
    if (!command) return

    // Track if this effect instance is still active (handles unmount and re-runs)
    let isActive = true
    void computeSha256Hash(command).then((hash) => {
      if (isActive) {
        setCommandHashResult({ command, hash })
      }
    })

    return () => {
      isActive = false
    }
  }, [command])

  // Detect script drift: when the current content differs from what's registered
  // This applies to both file-based scripts AND inline commands
  const hasScriptDrift = useMemo(() => {
    const executable = getExecutableByComponentId(componentId)
    if (!executable?.contentHash) return false

    // Run sets the registry's env, so a changed env prop has drifted too
    if (!sameBlockEnv(executable.env ?? NO_ENV, envTemplates)) return true

    // For inline commands, compare computed hash against registry hash
    if (command) {
      // If the hash we have is not for the current command, we can't know the drift status yet.
      // Returning false is a safe default until the new hash is computed.
      if (commandHashResult?.command !== command) {
        return false
      }
      return commandHashResult.hash !== executable.contentHash
    }

    // For file-based scripts, the main process compares the file on disk
    // against the registry's copy
    return scriptFileChange !== null
  }, [
    command,
    commandHashResult,
    scriptFileChange,
    componentId,
    getExecutableByComponentId,
    envTemplates,
  ])

  // Extract inline Inputs ID from children if present
  const inlineInputsId = useMemo(() => extractInlineInputsId(children), [children])

  // Build the complete list of inputsIds to merge (inline has highest precedence, so it goes last)
  const allInputsIds = useMemo(() => {
    const ids: string[] = []

    // Add external inputsId(s) first
    if (inputsId) {
      if (Array.isArray(inputsId)) {
        ids.push(...inputsId)
      } else {
        ids.push(inputsId)
      }
    }

    // Add inline inputsId last (highest precedence)
    if (inlineInputsId) {
      ids.push(inlineInputsId)
    }

    return ids
  }, [inputsId, inlineInputsId])

  // Extract all template dependencies (inputs + outputs) from the script and
  // its env, so Run waits for the values either one needs
  const allDeps = useMemo(
    () => extractTemplateDependenciesFromString(rawScriptContent, ...Object.values(envTemplates)),
    [rawScriptContent, envTemplates],
  )
  // The blocks whose outputs the script or its env use
  const allOutputBlockIds = useMemo(
    () => [...new Set(allDeps.flatMap((dep) => (dep.type === "output" ? [dep.blockId] : [])))],
    [allDeps],
  )
  // An output entered by hand isn't waited for
  const neededDeps = useMemo(
    () =>
      allDeps.filter(
        (dep) => dep.type !== "output" || !isOverridden(outputOverrides, dep.fullPath),
      ),
    [allDeps, outputOverrides],
  )

  // Resolve them against the inputs (typed for API requests, flattened for
  // lookups) and block outputs
  const {
    rawInputs: inputs,
    inputs: inputValues,
    outputs: flattenedOutputs,
    inputDeps,
    outputDeps,
    unmetInputDeps: unmetInputDependencies,
    unmetOutputDeps: unmetOutputDependencies,
  } = useTemplateDependencies(neededDeps, allInputsIds.length > 0 ? allInputsIds : undefined)
  // The outputs the block renders with: the entered ones in place of their blocks'
  const outputsWithOverrides = useMemo(
    () => applyOverrides(flattenedOutputs, outputOverrides),
    [flattenedOutputs, outputOverrides],
  )

  const outputDependencyBlockIds = useMemo(
    () => [...new Set(outputDeps.map((dep) => dep.blockId))],
    [outputDeps],
  )
  const hasAllInputDependencies = unmetInputDependencies.length === 0
  const hasAllOutputDependencies = unmetOutputDependencies.length === 0

  // Get all block outputs from context for auth credentials and sensitive outputs
  const allOutputs = useAllOutputs()

  // Get AWS auth credentials from outputs if awsAuthId is specified
  // These will be passed as per-execution env vars (overriding session env)
  const awsAuthEnvVars = useMemo((): Record<string, string> | undefined => {
    if (!awsAuthId) return undefined

    const normalizedId = normalizeBlockId(awsAuthId)
    const blockOutputs = allOutputs[normalizedId]

    if (!blockOutputs?.values) return undefined

    // The env vars are the credentials themselves, so sensitive outputs pass their real values
    const values: Partial<Record<string, string>> = revealOutputs(blockOutputs.values)

    // Check if we have the minimum required credentials (access key + secret)
    const accessKeyId = values.AWS_ACCESS_KEY_ID
    const secretAccessKey = values.AWS_SECRET_ACCESS_KEY
    if (!accessKeyId || !secretAccessKey) return undefined

    // Return credentials as env vars
    // IMPORTANT: We include AWS_SESSION_TOKEN even if empty to explicitly clear any
    // session token that might be in the session environment from a different auth block.
    // Without this, using IAM user credentials (no session token) after SSO credentials
    // (which have a session token) would result in InvalidToken errors.
    const envVars = {
      AWS_ACCESS_KEY_ID: accessKeyId,
      AWS_SECRET_ACCESS_KEY: secretAccessKey,
      AWS_REGION: values.AWS_REGION || "",
      AWS_SESSION_TOKEN: values.AWS_SESSION_TOKEN || "",
    } satisfies Record<(typeof AWS_AUTH_ENV_VARS)[number], string>

    return envVars
  }, [awsAuthId, allOutputs])

  const unmetAwsAuthDependency = useMemo(
    () => checkAuthDependency(awsAuthId, awsAuthEnvVars, allOutputs),
    [awsAuthId, awsAuthEnvVars, allOutputs],
  )
  const hasAwsAuthDependency = unmetAwsAuthDependency === null

  // Get GitHub auth credentials from outputs if githubAuthId is specified
  // These will be passed as per-execution env vars (overriding session env)
  const githubAuthEnvVars = useMemo(
    () => buildAuthEnvVars(githubAuthId, allOutputs, GITHUB_AUTH_ENV_VARS),
    [githubAuthId, allOutputs],
  )

  // Get git auth credentials from outputs if gitAuthId is specified. Unlike
  // githubAuthId (GitHub only), this is provider-agnostic: it passes through
  // whichever token/user vars the referenced GitAuth block emitted, so a GitLab
  // block's GITLAB_TOKEN/GITLAB_USER reach the spawned process under the right
  // names.
  const gitAuthEnvVars = useMemo(
    () => buildAuthEnvVars(gitAuthId, allOutputs, GIT_AUTH_ENV_VARS),
    [gitAuthId, allOutputs],
  )

  // A block referencing either a GitHubAuth (githubAuthId) or a GitAuth
  // (gitAuthId) block is gated until that reference is satisfied. The combined
  // result drives the existing UnmetGitHubAuthDependency UI.
  const unmetGitHubAuthDependency = useMemo(
    () =>
      checkAuthDependency(githubAuthId, githubAuthEnvVars, allOutputs) ??
      checkAuthDependency(gitAuthId, gitAuthEnvVars, allOutputs),
    [githubAuthId, githubAuthEnvVars, gitAuthId, gitAuthEnvVars, allOutputs],
  )
  const hasGitHubAuthDependency = unmetGitHubAuthDependency === null

  // Get Google Cloud credentials from outputs if googleAuthId is specified.
  const googleAuthEnvVars = useMemo(
    () => buildGoogleAuthEnvVars(googleAuthId, allOutputs),
    [googleAuthId, allOutputs],
  )

  const unmetGoogleAuthDependency = useMemo(
    () => checkAuthDependency(googleAuthId, googleAuthEnvVars, allOutputs, true),
    [googleAuthId, googleAuthEnvVars, allOutputs],
  )
  const hasGoogleAuthDependency = unmetGoogleAuthDependency === null

  const azureAuthEnvVars = useMemo(
    () => buildAzureAuthEnvVars(azureAuthId, allOutputs),
    [azureAuthId, allOutputs],
  )
  const unmetAzureAuthDependency = useMemo(
    () => checkAuthDependency(azureAuthId, azureAuthEnvVars, allOutputs, true),
    [azureAuthId, azureAuthEnvVars, allOutputs],
  )
  const hasAzureAuthDependency = unmetAzureAuthDependency === null
  const azureTenantsKey = azureTenants ? azureTenants.join("\n") : ""
  const unmetAzureTenants = useMemo(
    () =>
      checkAzureTenantRoles(
        azureAuthId,
        azureTenantsKey ? azureTenantsKey.split("\n") : undefined,
        allOutputs,
      ),
    [azureAuthId, azureTenantsKey, allOutputs],
  )
  // Set while the tenants the script needs are checked again before it runs
  const [checkingAzureTenants, setCheckingAzureTenants] = useState(false)

  // Whether the script view's render shows a sensitive output as <redacted>
  // (see the render effect below)
  const displayMasksSensitiveOutput = useMemo(
    () => referencesSensitiveOutput(outputDeps, allOutputs),
    [outputDeps, allOutputs],
  )

  // State for rendered script content, and the env vars rendered with it
  const [renderedScript, setRenderedScript] = useState<string | null>(null)
  const [renderedEnv, setRenderedEnv] = useState<Record<string, string> | null>(null)
  const [renderError, setRenderError] = useState<AppError | null>(null)
  const [isRendering, setIsRendering] = useState(false)
  // The key of the last render that ended, rendered or failed. A pending render
  // whose key differs is still to come, so the block counts as rendering from
  // the moment its values change, not only once the debounced render starts.
  const [settledRenderKey, setSettledRenderKey] = useState<string | null>(null)

  // A referenced block that hasn't produced its outputs yet puts the script in
  // 'awaiting-outputs'. Rendering then would fail on the missing
  // `{{ .outputs.X.Y }}` keys and surface a confusing template error, so the
  // raw template shows instead (clearing any stale render/error) until the
  // outputs land. The outputs can come back with the values rendered last time
  // (a failed re-run registers {} for the block, then a later run restores
  // them), so the dedupe key must go too or that render would be skipped as a
  // duplicate.
  const renderMode = getRenderMode(
    allDeps.length > 0,
    hasAllInputDependencies,
    hasAllOutputDependencies,
  )
  const [prevRenderMode, setPrevRenderMode] = useState(renderMode)

  // State for registry errors (when executable not found)
  const [registryError, setRegistryError] = useState<AppError | null>(null)

  // Track last rendered variables to prevent duplicate renders
  const lastRenderedVariablesRef = useRef<string | null>(null)
  const autoUpdateTimerRef = useRef<NodeJS.Timeout | null>(null)

  // Track if component is mounted to prevent setState on unmounted component
  const isMountedRef = useRef(true)

  // Monotonic render counter: only the latest render may commit. IPC calls
  // can't be cancelled, so a slower earlier render is dropped instead.
  const renderSeqRef = useRef(0)

  // Determine the actual script content to use
  const sourceCode =
    !discardsRender(renderMode) && renderedScript !== null ? renderedScript : rawScriptContent
  const envVars = useMemo(
    (): EnvVar[] =>
      Object.entries(envTemplates).map(([name, template]) => {
        const value = (discardsRender(renderMode) ? undefined : renderedEnv?.[name]) ?? template
        const parts = envParts.get(name)
        if (!parts) return { name, value }
        return {
          name,
          value,
          parts: parts.map((part) =>
            part.kind === "text"
              ? part
              : {
                  kind: "output",
                  ref: part.ref,
                  output:
                    flattenedOutputs[normalizeBlockId(part.ref.blockId)]?.[part.ref.outputName],
                  override: overrideFor(outputOverrides, part.ref),
                },
          ),
        }
      }),
    [envTemplates, envParts, renderMode, renderedEnv, flattenedOutputs, outputOverrides],
  )

  // The block's last run, from the session's history. The block starts from
  // it, and its outputs go back in the runbook context for the blocks that
  // read them. A run that ended without outputs registers an empty map, as
  // handleFinished did when it ended.
  const [restoredRun] = useState(() => restoreRun(history.saved(componentId, "run")))
  useEffect(() => {
    const ended =
      restoredRun?.status === "success" ||
      restoredRun?.status === "warn" ||
      restoredRun?.status === "fail"
    if (ended) registerOutputs(componentId, restoredRun.outputs ?? {})
  }, [restoredRun, componentId, registerOutputs])

  // Restored outputs of a block that read Azure or the repository are marked
  // as from an earlier run: either may have changed since. The mark stays
  // until a run of this block registers new outputs (handleFinished), even if
  // what decided it changes. A block whose script file loads later, or whose
  // upstream block is marked later, is marked then.
  const ownOutputs = allOutputs[normalizeBlockId(componentId)]
  const restoredOutputsReadAzureOrRepo =
    hasRestoredOutputs &&
    ownOutputs !== undefined &&
    Object.keys(ownOutputs.values).length > 0 &&
    readsAzureOrRepo({
      azureAuthId,
      gitAuthId,
      githubAuthId,
      scriptTexts: [rawScriptContent, ...Object.values(envTemplates)],
      outputBlockIds: allOutputBlockIds,
      isAzureOrRepoBlock: (blockId) => {
        const type = componentTypeOf(blockId)
        return (
          (type !== undefined && AZURE_OR_REPO_BLOCK_TYPES.has(type)) ||
          allOutputs[normalizeBlockId(blockId)]?.fromEarlierRun === true
        )
      },
    })
  useEffect(() => {
    if (restoredOutputsReadAzureOrRepo) markOutputsFromEarlierRun(componentId)
  }, [restoredOutputsReadAzureOrRepo, componentId, markOutputsFromEarlierRun])
  const outputsFromEarlierRun = ownOutputs?.fromEarlierRun === true

  const handleRunStarted = useCallback(() => {
    history.record(componentId, "run", runStarted())
  }, [history, componentId])

  const handleRunEnded = useCallback(
    (state: ExecState) => {
      history.record(componentId, "run", runEnded(state))
    },
    [history, componentId],
  )

  // Files written to $GENERATED_FILES are auto-captured after successful execution:
  // onFilesCaptured updates the file tree, onFinished registers outputs.
  const {
    state: execState,
    execute: executeScript,
    cancel: cancelExec,
  } = useApiExec({
    onFilesCaptured: handleFilesCaptured,
    onFinished: handleFinished,
    initialState: restoredRun,
    onRunStarted: handleRunStarted,
    onRunEnded: handleRunEnded,
  })

  // Map exec state to our status type, handling warn status for Check components
  // Note: componentType never changes, so we can directly check without memoization
  const status: ExecutionStatus =
    execState.status === "warn" && componentType === "command"
      ? "fail"
      : (execState.status as ExecutionStatus)

  const logs = execState.logs
  const logFilePath = execState.logFilePath
  const execError = execState.error
  const outputs = execState.outputs

  // Register logs with global context whenever they change
  useEffect(() => {
    registerLogs(componentId, logs)
  }, [componentId, logs, registerLogs])

  // Trigger immediate changelog refresh when execution completes successfully.
  // Scripts may write directly to $REPO_FILES without using $GENERATED_FILES,
  // so we need to refresh even when no files_captured event was emitted.
  useEffect(() => {
    if (status === "success" || status === "warn") {
      invalidateGitFileTree()
    }
  }, [status, invalidateGitFileTree])

  // Function to render script with inputs. `errorDetails` explains a failed
  // render under its error message.
  const renderScript = useCallback(
    async (
      renderInputs: TemplateValue[],
      key: string,
      errorDetails = "Failed to render script with variables",
    ) => {
      // Supersede any pending render request
      const seq = ++renderSeqRef.current

      setIsRendering(true)
      setRenderError(null)

      // Build template files object with just the script content
      // For Command/Check, we only need simple variable substitution - we don't need the full
      // boilerplate.yml config (which may include dependencies that aren't relevant here).
      // We just need to render {{ .inputs.VarName }} / {{ .outputs.X.Y }} templates with the variable values.
      const templateFiles: Record<string, string> = {
        // 'script.sh' is just a filename identifier for the API request/response
        // Each API call is isolated, so no risk of collision between components
        "script.sh": rawScriptContent,
      }
      // The env vars render with the script, each as its own file
      const envNames = Object.keys(envTemplates).filter((name) =>
        envTemplates[name]!.includes("{{"),
      )
      for (const name of envNames) templateFiles[`env:${name}`] = envTemplates[name]!

      try {
        const responseData = await api.invoke("boilerplate:render-inline", {
          templateFiles,
          inputs: renderInputs,
        })

        // Check if component is still mounted and this is still the latest render
        if (!isMountedRef.current || seq !== renderSeqRef.current) return
        const renderedFiles = responseData.renderedFiles

        // Check if we got the expected file structure
        if (!renderedFiles || !renderedFiles["script.sh"]) {
          setRenderError(
            createAppError(
              "Render response missing expected file",
              "The API did not return the rendered script.sh file",
            ),
          )
          setIsRendering(false)
          setSettledRenderKey(key)
          return
        }

        setRenderedScript(renderedFiles["script.sh"].content)
        setRenderedEnv(
          Object.fromEntries(
            envNames.flatMap((name) => {
              const file = renderedFiles[`env:${name}`]
              return file ? [[name, file.content]] : []
            }),
          ),
        )
        setIsRendering(false)
        setSettledRenderKey(key)
      } catch (err) {
        // Check if component is still mounted and this is still the latest render
        if (!isMountedRef.current || seq !== renderSeqRef.current) return

        const errorMessage = err instanceof Error ? err.message : "Unknown error"
        setRenderError(createAppError(errorMessage, errorDetails))
        setIsRendering(false)
        setSettledRenderKey(key)
      }
    },
    [api, rawScriptContent, envTemplates],
  )

  // Template context for prop resolution by callers (Command/Check resolve display string props)
  const templateContext = useMemo(
    () => ({ inputs: inputValues, outputs: outputsWithOverrides }),
    [inputValues, outputsWithOverrides],
  )

  // The payload and dedupe key for the next auto-render, or null when the
  // script shouldn't render now.
  const pendingRender = useMemo(() => {
    // Skip render when a numeric input is empty (user is mid-edit, e.g., clearing
    // a number field before typing a new value). Sending "" to the backend would
    // cause type-conversion errors like strconv.Atoi("").
    if (renderMode !== "render" || hasEmptyNumericInputs(inputs)) return null
    // This render is only shown (execute() renders again, with the real
    // values), so a sensitive output shows as <redacted> in the script view. A
    // template that processes its value (e.g. fromJson) can then fail here and
    // not when the script runs, so such an error says why.
    const errorDetails = displayMasksSensitiveOutput ? SENSITIVE_DISPLAY_RENDER_NOTE : undefined
    const payload = buildTemplatePayload({
      inputs: templateContext.inputs,
      outputs: maskTemplateOutputs(templateContext.outputs),
    })
    // The script and env are part of the key so a changed command with
    // unchanged values still re-renders.
    return {
      payload,
      key: JSON.stringify([rawScriptContent, envTemplates, payload]),
      errorDetails,
    }
  }, [
    renderMode,
    inputs,
    templateContext,
    rawScriptContent,
    envTemplates,
    displayMasksSensitiveOutput,
  ])

  const [prevRenderKey, setPrevRenderKey] = useState(pendingRender?.key ?? null)
  if (renderMode !== prevRenderMode) {
    setPrevRenderMode(renderMode)
    if (discardsRender(renderMode)) {
      setIsRendering(false)
      setRenderedScript(null)
      setRenderedEnv(null)
      setPrevRenderKey(null)
      setSettledRenderKey(null)
      if (renderMode === "awaiting-outputs") {
        setRenderError(null)
      }
    }
  }
  if (pendingRender && pendingRender.key !== prevRenderKey) {
    setPrevRenderKey(pendingRender.key)
    // Clear any stale render error immediately so it doesn't flash while
    // we wait for the debounced re-render with the updated variables.
    setRenderError(null)
  }

  // Auto-update when variables change (debounced).
  // Whenever this effect discards the rendered script it also forgets the last
  // render key, so the next pass with every dependency met renders again even
  // if the values match the ones rendered before, and it drops any render
  // still in flight, which would otherwise land over the raw script.
  useEffect(() => {
    if (discardsRender(renderMode)) {
      renderSeqRef.current++
      lastRenderedVariablesRef.current = null
      return
    }

    if (!pendingRender || pendingRender.key === lastRenderedVariablesRef.current) {
      return
    }

    // Clear existing timer (handles cleanup when dependencies change)
    if (autoUpdateTimerRef.current) {
      clearTimeout(autoUpdateTimerRef.current)
    }

    // Debounce: wait 300ms after last change before rendering
    const { payload, key, errorDetails } = pendingRender
    autoUpdateTimerRef.current = setTimeout(() => {
      lastRenderedVariablesRef.current = key
      void renderScript(payload, key, errorDetails)
    }, 300)

    // Cleanup: clear timer when effect re-runs or on unmount
    return () => {
      if (autoUpdateTimerRef.current) {
        clearTimeout(autoUpdateTimerRef.current)
      }
    }
  }, [renderMode, pendingRender, renderScript])

  // Handle starting execution
  const execute = useCallback(() => {
    // Clear any previous registry error
    setRegistryError(null)

    // Get the full template context with inputs and outputs namespaces
    const ctx = getTemplateContext(allInputsIds.length > 0 ? allInputsIds : undefined)

    // The execution API expects template_var_values as a nested map matching the
    // Go template dot context: { inputs: { region: "us-west-2" }, outputs: { ... } }.
    // The script runs with the real values of sensitive outputs, and with the
    // outputs entered by hand in place of their blocks'.
    const processedVariables: Record<string, unknown> = {
      inputs: ctx.inputs,
      outputs: revealTemplateOutputs(applyOverrides(ctx.outputs, outputOverrides)),
    }

    // Merge AWS, GitHub, generic Git, Google Cloud and Azure auth env vars
    const authEnvVars = {
      ...awsAuthEnvVars,
      ...githubAuthEnvVars,
      ...gitAuthEnvVars,
      ...googleAuthEnvVars,
      ...azureAuthEnvVars,
    }
    const mergedAuthEnvVars = Object.keys(authEnvVars).length > 0 ? authEnvVars : undefined

    // Look up the executable in the registry and run it by executable ID
    const executable = getExecutableByComponentId(componentId)

    if (!executable) {
      // Show error to user instead of silently failing
      setRegistryError(
        createAppError(
          `Executable not found for component "${componentId}"`,
          "This means that Runbooks attempted to run a script or command that was not defined when the runbook was loaded. " +
            "Common causes include changing a script before reloading the runbook, or syntax errors in the command or script path. " +
            "Try closing and reopening your runbook (if Runbooks was started with --disable-live-file-reload, quit and restart the app instead), " +
            "or check the runbooks server logs for details.",
        ),
      )
      return
    }

    const required = azureTenantsKey ? azureTenantsKey.split("\n") : []
    const recheck =
      azureAuthId && required.length > 0 ? recheckTenantRoles(azureAuthId, required) : undefined
    if (!recheck) {
      executeScript(executable.id, processedVariables, mergedAuthEnvVars, usePty, timeoutMs)
      return
    }
    // A tenant the script needs may have stopped giving tokens since it was
    // checked (an expired sign-in, another tenant's sign-in): ask again first.
    setCheckingAzureTenants(true)
    void recheck
      .then((rows) => {
        if (!isMountedRef.current) return
        setCheckingAzureTenants(false)
        const title =
          allOutputs[normalizeBlockId(azureAuthId!)]?.values?.[TENANT_BLOCK_TITLE_OUTPUT]
        const reasons = unmetTenantRoles(
          required,
          rows,
          `"${typeof title === "string" && title ? title : azureAuthId}"`,
        )
        if (reasons.length > 0) {
          setRegistryError(
            createAppError("An Azure tenant this block needs isn't ready", reasons.join(". ")),
          )
          return
        }
        executeScript(
          executable.id,
          processedVariables,
          { ...mergedAuthEnvVars, ...tenantRoleEnv(rows) },
          usePty,
          timeoutMs,
        )
      })
      .catch((err: unknown) => {
        if (!isMountedRef.current) return
        setCheckingAzureTenants(false)
        setRegistryError(
          createAppError(
            "Couldn't check the Azure tenants this block needs",
            err instanceof Error ? err.message : String(err),
          ),
        )
      })
  }, [
    azureAuthId,
    azureTenantsKey,
    allOutputs,
    executeScript,
    componentId,
    getExecutableByComponentId,
    allInputsIds,
    getTemplateContext,
    outputOverrides,
    awsAuthEnvVars,
    githubAuthEnvVars,
    gitAuthEnvVars,
    googleAuthEnvVars,
    azureAuthEnvVars,
    usePty,
    timeoutMs,
  ])

  // Cleanup on unmount: cancel all pending operations
  useEffect(() => {
    isMountedRef.current = true

    return () => {
      isMountedRef.current = false

      // Cancel any ongoing execution
      cancelExec()
    }
  }, [cancelExec])

  // Combine exec error and registry error - show registry error if present
  const combinedExecError = registryError || execError

  return {
    // Script content
    sourceCode,
    rawScriptContent,
    language,

    // File loading
    fileError: getFileError,

    // The block's env prop
    envTemplates,
    envVars,
    envError,
    overrideOutput,
    resetOutputOverride,

    // Variables
    inputDependencies: inputDeps,
    unmetInputDependencies,
    hasAllInputDependencies,
    inlineInputsId,

    // Output dependencies
    outputDependencyBlockIds,
    unmetOutputDependencies,
    hasAllOutputDependencies,

    // Template context for prop resolution
    templateContext,

    // AWS Auth dependency
    unmetAwsAuthDependency,
    hasAwsAuthDependency,

    // GitHub Auth dependency
    unmetGitHubAuthDependency,
    hasGitHubAuthDependency,

    // Google Cloud Auth dependency
    unmetGoogleAuthDependency,
    hasGoogleAuthDependency,
    unmetAzureAuthDependency,
    hasAzureAuthDependency,
    unmetAzureTenants,
    checkingAzureTenants,

    // Rendering
    isRendering: isRendering || (pendingRender !== null && pendingRender.key !== settledRenderKey),
    renderError,

    // Execution
    status,
    logs,
    logFilePath,
    execError: combinedExecError,
    execute,
    cancel: cancelExec,

    // Block outputs
    outputs,
    outputsFromEarlierRun,

    // What the script's plans will change
    plan: execState.plan,
    // A run replaces the plan, restored or not, so while it is the restored
    // one it is from the earlier session.
    planFromEarlierRun: execState.plan !== null && execState.plan === restoredRun?.plan,

    // Drift detection
    hasScriptDrift,
    scriptFileChange,
    reloadScript,
    isReloadingScript,
    scriptReloadError,
  }
}

function getRenderMode(
  hasTemplateDeps: boolean,
  hasAllInputDependencies: boolean,
  hasAllOutputDependencies: boolean,
): RenderMode {
  if (!hasTemplateDeps) return "raw"
  if (!hasAllInputDependencies) return "awaiting-inputs"
  if (!hasAllOutputDependencies) return "awaiting-outputs"
  return "render"
}

/** Reports whether the mode shows the raw script and drops any rendered one. */
function discardsRender(mode: RenderMode): boolean {
  return mode === "raw" || mode === "awaiting-outputs"
}
