import { XCircle, Square, AlertTriangle, Loader2 } from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { Admonition } from "@/components/mdx/Admonition"
import { useState, useMemo, cloneElement, isValidElement, useRef, useEffect } from "react"
import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import {
  ViewSourceCode,
  ViewLogs,
  ViewOutputs,
  useScriptExecution,
  InlineMarkdown,
  UnmetDependenciesWarning,
  UnmetAuthDependencyWarning,
  RunBlockedWarning,
  BlockIdLabel,
  Instruction,
} from "@/components/mdx/_shared"
import { AutoCollapse, CollapseButton, WhenFolded } from "./AutoCollapse"
import { DuplicateIdError } from "./DuplicateIdError"
import type { ViewLogsHandle } from "./ViewLogs"
import { ViewPlan } from "./ViewPlan/ViewPlan"
import { EarlierRunBadge } from "./EarlierRunBadge"
import { EnvVars } from "./EnvVars"
import { ProgressStep } from "./ProgressStep"
import { ScriptChangeNotice } from "./ScriptChangeNotice"
import { useRunSequencing } from "../hooks/useRunSequencing"
import { isRunBlocked, showWhenBlockState } from "@/lib/blockRuns"
import { useBlockRuns } from "@/contexts/useBlockRuns"
import { usePageBlocks } from "@/contexts/ComponentIdRegistry"
import { ErrorDisplay } from "@/components/mdx/_shared/components/ErrorDisplay"
import { useComponentIdRegistry } from "@/contexts/ComponentIdRegistry"
import { useInstructionMode } from "@/contexts/useInstructionMode"
import { useErrorReporting } from "@/contexts/useErrorReporting"
import { issueAnchor } from "@/contexts/ErrorReportingContext.types"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { useAgentBlock } from "@/contexts/useAgentBridge"
import { maskOutputs } from "@/lib/outputValues"
import { runEnded } from "@/lib/sessionHistory"
import { resolveTemplateReferences } from "@/lib/templateUtils"
import type { AppError } from "@/types/error"
import { scriptTemplateWarning } from "../../../../../../src/domain/exec/scriptTemplates.ts"
import { parseRequiredRoles } from "../../../../../../src/domain/azure/tenantRoles.ts"
import {
  describeShowWhenBlock,
  type ShowWhenBlockProp,
} from "../../../../../../src/domain/exec/showWhenBlock.ts"
import type { ComponentType, ExecutionStatus } from "../types"
import type { StatusStyles } from "../lib/statusStyles"

/**
 * The per-block configuration that distinguishes <Command>, <Check> and <Finish>.
 * Everything else (execution wiring, dependency/auth warnings, drift handling,
 * logs/outputs/source viewers, error states) is shared by ScriptBlock below.
 */
export interface ScriptBlockVariant {
  /** componentType forwarded to useScriptExecution. */
  componentType: ComponentType
  /** Registry/error-reporting name and the `<Name>` shown in messages. */
  name: "Command" | "Check" | "Finish"
  /** Primary action button label. */
  runLabel: string
  /** runningMessage used when the author doesn't provide one. */
  defaultRunningMessage: string
  /** fileName shown in the instruction source + ViewSourceCode viewers. */
  fileName: string
  /** Heading in the file-load error block. */
  fileErrorHeading: string
  /** Bold label in the render-error block. */
  renderErrorLabel: string
  /** Noun in the "Configuration Required" message ("command" / "check script"). */
  missingInputsSubject: string
  /** Show the file-script metadata block + "View Source Code" button (Command only). */
  showScriptMetadata: boolean
  /** Show the pending "Run a command/script" placeholder (Command only). */
  showPendingPlaceholder: boolean
  /** Optional icon for instruction-mode flattening (Check uses CircleQuestionMark). */
  instructionIcon?: LucideIcon
  /** Instruction-mode title for inline commands. */
  instructionInlineTitle: string
  /** Instruction-mode title for path-based scripts. */
  instructionPathTitle: string
  /** status → container / icon / icon-color accessors. */
  statusStyles: StatusStyles<ExecutionStatus>
  /**
   * The script is optional (Finish only). With neither `command` nor `path`,
   * the Run button completes the block in the renderer without running
   * anything, and there are no logs or Stop button.
   */
  scriptOptional?: boolean
  /** Whether a nested <Inputs> child can supply the script's values. Defaults to true. */
  inlineInputs?: boolean
  /**
   * Whether a warning (exit code 2) leaves the block done in the runbook's
   * progress, as it lets a block that `dependsOn` it run. Defaults to true;
   * a Finish whose final check warns hasn't finished.
   */
  warnIsDone?: boolean
}

export interface ScriptBlockProps {
  id: string
  title?: string | undefined
  description?: string | undefined
  path?: string | undefined
  command?: string | undefined
  /** Reference to one or more Inputs by ID for template variable substitution. When multiple IDs are provided, variables are merged in order (later IDs override earlier ones). */
  inputsId?: string | string[] | undefined
  /** Environment variables the script runs with, by name. Each value is a template, rendered with the same inputs and outputs as the script, and reaches the script as data: `env={{ BUCKET: "{{ .inputs.BucketName }}" }}` with `"$BUCKET"` in the script. They're set for this run only. */
  env?: Readonly<Record<string, string | number | boolean>> | undefined
  /** Reference to an AwsAuth block by ID for AWS credentials. The credentials will be passed as environment variables (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_REGION). */
  awsAuthId?: string | undefined
  /** Reference to a GitHubAuth block by ID for GitHub credentials. The credentials will be passed as environment variables (GITHUB_TOKEN, GITHUB_USER). */
  githubAuthId?: string | undefined
  /** Reference to a GitAuth block by ID (GitHub or GitLab). The block's credentials (GITHUB_TOKEN/GITHUB_USER or GITLAB_TOKEN/GITLAB_USER) will be passed as environment variables. */
  gitAuthId?: string | undefined
  /** Reference to a GoogleAuth block by ID for Google Cloud credentials. The block's credentials will be passed as environment variables (GOOGLE_APPLICATION_CREDENTIALS, GOOGLE_CLOUD_PROJECT, CLOUDSDK_CORE_PROJECT, GOOGLE_PROJECT, CLOUDSDK_CORE_ACCOUNT, and the region/zone vars). */
  googleAuthId?: string | undefined
  /** Reference to an AzureAuth block by ID. The block's AZURE_CONFIG_DIR, tenant, subscription and service principal vars, and its tenant roles' AZURE_TENANT_<ROLE> IDs, are passed as environment variables. */
  azureAuthId?: string | undefined
  /** The tenant roles of the azureAuthId block this script needs, e.g. `["landing zone", "billing"]`. The block runs only once each is ready, and they are checked again just before it does. */
  azureTenants?: string[] | undefined
  successMessage?: string | undefined
  /** Warning message (Check only — Command never reaches the warn state). */
  warnMessage?: string | undefined
  failMessage?: string | undefined
  runningMessage?: string | undefined
  children?: ReactNode // For inline Inputs component
  /** Whether to use PTY (pseudo-terminal) for script execution. Defaults to true. Set to false to use pipes instead, which may be needed for scripts that don't work well with PTY or when simpler output handling is preferred. */
  usePty?: boolean | undefined
  /** Per-execution timeout in milliseconds. When omitted, the executor's default timeout (60 minutes) applies. */
  timeoutMs?: number | undefined
  /** IDs of Command or Check blocks that must have run successfully, and not be running, before this block can run. */
  dependsOn?: string | string[] | undefined
  /** Shows the block only while another block's latest run ended a given way: `showWhenBlock={{ id: "check-plan", status: "fail" }}`. `status` is success, warn or fail, or a list of them. While the block runs it stays shown. */
  showWhenBlock?: ShowWhenBlockProp | undefined
  /** Whether this block must run alone. While it runs no other Command or Check block can start, and it can't start while another one is running. */
  exclusive?: boolean | undefined
  /** Shown inside the block once it succeeds (Finish's next steps). In instruction mode it is always shown. */
  successContent?: ReactNode
  /** Called each time the block goes to success (never on mount), or is marked done in instruction mode. */
  onComplete?: (() => void) | undefined
  /** Whether the block folds into a bar with its title once it's done, which expands it again when clicked. */
  autoCollapse?: boolean | undefined
  /** Distinguishes the Command, Check and Finish presentation. */
  variant: ScriptBlockVariant
}

/**
 * Shared implementation behind the <Command>, <Check> and <Finish> MDX blocks.
 * They differ only in the `variant` config (labels, status styling, instruction
 * wording, a couple of Command-only UI affordances, and Finish's optional
 * script) and Finish's successContent/onComplete; all execution, dependency,
 * and error-handling behavior is identical.
 */
export function ScriptBlock({
  id,
  title,
  description,
  path,
  command,
  inputsId,
  env,
  awsAuthId,
  githubAuthId,
  gitAuthId,
  googleAuthId,
  azureAuthId,
  azureTenants,
  successMessage = "Success",
  warnMessage = "Warning",
  failMessage = "Failed",
  runningMessage,
  children,
  usePty,
  timeoutMs,
  dependsOn,
  showWhenBlock,
  exclusive = false,
  successContent,
  onComplete,
  autoCollapse,
  variant,
}: ScriptBlockProps) {
  const validationError = useMemo((): AppError | null => {
    if (!id) {
      return {
        message: `The <${variant.name}> component requires a non-empty 'id' prop.`,
        details: "Please provide a unique 'id' for this component instance.",
      }
    }
    return null
  }, [id, variant.name])

  // Check for duplicate component IDs (including normalized collisions like "a-b" vs "a_b")
  const blockRef = useRef<HTMLDivElement>(null)
  const { isDuplicate, isNormalizedCollision, collidingId } = useComponentIdRegistry(
    id,
    variant.name,
    blockRef,
  )

  const { reportError, clearError } = useErrorReporting()

  const parsedAzureTenants = parseRequiredRoles(azureTenants)
  const azureTenantsError = parsedAzureTenants.ok
    ? parsedAzureTenants.roles.length > 0 && !azureAuthId
      ? "azureTenants needs azureAuthId, the AzureAuth block that declares the roles"
      : null
    : parsedAzureTenants.error

  // Instruction mode flattens this block into a copy-pasteable instruction.
  const { enabled: instructionMode } = useInstructionMode()

  const {
    sourceCode,
    rawScriptContent,
    language,
    fileError: getFileError,
    envTemplates,
    envVars,
    envError,
    overrideOutput,
    resetOutputOverride,
    inputDependencies,
    unmetInputDependencies,
    hasAllInputDependencies,
    inlineInputsId,
    outputDependencyBlockIds,
    unmetOutputDependencies,
    hasAllOutputDependencies,
    unmetAwsAuthDependency,
    hasAwsAuthDependency,
    unmetGitHubAuthDependency,
    hasGitHubAuthDependency,
    unmetGoogleAuthDependency,
    hasGoogleAuthDependency,
    unmetAzureAuthDependency,
    hasAzureAuthDependency,
    unmetAzureTenants,
    checkingAzureTenants,
    isRendering,
    renderError,
    templateContext,
    status: execStatus,
    logs,
    logFilePath,
    execError,
    execute: handleExecute,
    cancel,
    outputs,
    outputsFromEarlierRun,
    plan,
    planFromEarlierRun,
    hasScriptDrift,
    scriptFileChange,
    reloadScript,
    isReloadingScript,
    scriptReloadError,
  } = useScriptExecution({
    componentId: id,
    path,
    command,
    inputsId,
    awsAuthId,
    githubAuthId,
    gitAuthId,
    googleAuthId,
    azureAuthId,
    azureTenants: parsedAzureTenants.ok ? parsedAzureTenants.roles : undefined,
    children,
    componentType: variant.componentType,
    usePty,
    timeoutMs,
    env,
  })

  // With no script to run (a <Finish> without a final check), the Run button
  // completes the block right here: nothing reaches IPC. The session's history
  // keeps that as a run that succeeded, which useScriptExecution restores like
  // any other run, so the block starts completed when the session resumes.
  const history = useSessionHistory()
  const scriptless = !!variant.scriptOptional && !command && !path
  // Templates in the script still work, but env is the way to pass values
  const templateWarning = scriptless ? null : scriptTemplateWarning(rawScriptContent)
  const [scriptlessDone, setScriptlessDone] = useState(execStatus === "success")
  const completeScriptless = () => {
    setScriptlessDone(true)
    history.record(
      id,
      "run",
      runEnded({
        logs: [],
        status: "success",
        exitCode: null,
        error: null,
        outputs: null,
        plan: null,
        logFilePath: null,
      }),
    )
  }
  const status: ExecutionStatus = scriptless ? (scriptlessDone ? "success" : "pending") : execStatus
  const done = status === "success" || (status === "warn" && variant.warnIsDone !== false)

  // Call onComplete on each transition into success: a first run or a re-run,
  // but never a block that mounts already succeeded.
  const prevStatusRef = useRef(status)
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = status
    if (status === "success" && prev !== "success") onComplete?.()
  }, [status, onComplete])

  const { blockers: runBlockers, stopRun } = useRunSequencing({
    blockId: id,
    status,
    exclusive,
    dependsOn,
    outputDependencyIds: outputDependencyBlockIds,
    stop: cancel,
  })

  const { runs } = useBlockRuns()
  const pageBlocks = usePageBlocks()
  const visibility = showWhenBlockState({
    blockId: id,
    value: showWhenBlock,
    status,
    runs,
    isOnPage: showWhenBlock?.id ? pageBlocks.isOnPage(showWhenBlock.id) : undefined,
  })
  const showWhenBlockError = visibility.error

  // Clone children and add variant="embedded" prop if it's an Inputs component
  const childrenWithVariant = useMemo(() => {
    if (!children) return null

    // If children is a valid React element, clone it with variant prop
    if (isValidElement(children)) {
      return cloneElement(children, { variant: "embedded" } as Record<string, unknown>)
    }

    return children
  }, [children])

  // State for controlling ViewSourceCode
  const [showSourceCode, setShowSourceCode] = useState(false)

  // Ref for scrolling to ViewSourceCode section
  const viewSourceCodeRef = useRef<HTMLDivElement>(null)
  const logsRef = useRef<ViewLogsHandle>(null)

  // Determine if we should display the command inline
  const displayCommand = useMemo(() => {
    // Don't display if using path (ViewSourceCode handles it)
    if (path) return null

    // Display inline command if present
    if (command) {
      const isMultiLine = command.includes("\n")
      return { content: sourceCode, isMultiLine } // Use sourceCode (may be rendered with variables)
    }

    return null
  }, [path, command, sourceCode])

  // Calculate script metadata for file-based scripts (Command only)
  const scriptMetadata = useMemo(() => {
    if (!path || command) return null

    const lines = sourceCode.split("\n").length
    const languageDisplay = language || "shell"

    return { lines, language: languageDisplay }
  }, [path, command, sourceCode, language])

  // Resolve display string props using template context
  const resolvedTitle = useMemo(
    () => (title ? resolveTemplateReferences(title, templateContext) : title),
    [title, templateContext],
  )
  const resolvedDescription = useMemo(
    () => (description ? resolveTemplateReferences(description, templateContext) : description),
    [description, templateContext],
  )
  const resolvedSuccessMessage = useMemo(
    () => resolveTemplateReferences(successMessage, templateContext),
    [successMessage, templateContext],
  )
  const resolvedWarnMessage = useMemo(
    () => resolveTemplateReferences(warnMessage, templateContext),
    [warnMessage, templateContext],
  )
  const resolvedFailMessage = useMemo(
    () => resolveTemplateReferences(failMessage, templateContext),
    [failMessage, templateContext],
  )
  const resolvedRunningMessage = useMemo(
    () =>
      resolveTemplateReferences(runningMessage ?? variant.defaultRunningMessage, templateContext),
    [runningMessage, variant.defaultRunningMessage, templateContext],
  )

  // The ID label is pinned to the block's top-right corner. Without a title
  // row beside it, the full-width command box (or, with `path`, the separator)
  // can be the first row: a pending Check has no placeholder line. Keep both
  // clear of the label, as the drift Admonition does. Keyed on the title alone
  // so the width stays put as status lines come and go.
  const clearIdLabel = resolvedTitle ? "" : "mr-12"

  // Check if component requires variables but none are configured. Only Inputs
  // blocks supply `.inputs` values; an auth block reference never does.
  const missingInputsConfig = inputDependencies.length > 0 && !inputsId && !inlineInputsId

  // Report errors to the error reporting context
  useEffect(() => {
    // Determine if there's an error to report
    if (isDuplicate) {
      reportError({
        componentId: id,
        componentType: variant.name,
        severity: "error",
        message: `Duplicate component ID: ${id}`,
      })
    } else if (getFileError) {
      reportError({
        componentId: id,
        componentType: variant.name,
        severity: "error",
        message: getFileError.message,
      })
    } else if (envError) {
      reportError({
        componentId: id,
        componentType: variant.name,
        severity: "error",
        message: envError,
      })
    } else if (azureTenantsError) {
      reportError({
        componentId: id,
        componentType: variant.name,
        severity: "error",
        message: azureTenantsError,
      })
    } else if (showWhenBlockError) {
      reportError({
        componentId: id,
        componentType: variant.name,
        severity: "error",
        message: showWhenBlockError,
      })
    } else if (missingInputsConfig) {
      reportError({
        componentId: id,
        componentType: variant.name,
        severity: "warning",
        message: `Missing Inputs configuration for variables: ${inputDependencies.join(", ")}`,
      })
    } else {
      // No error, clear any previously reported error
      clearError(id)
    }
  }, [
    id,
    isDuplicate,
    getFileError,
    envError,
    azureTenantsError,
    showWhenBlockError,
    missingInputsConfig,
    inputDependencies,
    reportError,
    clearError,
    variant.name,
  ])

  // What an AI agent sees of this block and does to it, through the app's MCP
  // server: Run and Stop are this block's own buttons.
  const agentBlockedBy = (): string[] => {
    const reasons: string[] = []
    if (validationError) reasons.push(validationError.message)
    if (getFileError) reasons.push(getFileError.message)
    if (envError) reasons.push(envError)
    if (isDuplicate) reasons.push(`Duplicate block id "${id}"`)
    if (instructionMode)
      reasons.push("Instruction mode is on: blocks show instructions instead of running")
    if (status === "running") reasons.push("Already running")
    if (isRendering) reasons.push("The script is still being rendered")
    if (renderError) reasons.push(`The script couldn't be rendered: ${renderError.message}`)
    if (inputDependencies.length > 0 && !hasAllInputDependencies) {
      reasons.push(`Inputs without a value: ${unmetInputDependencies.join(", ")}`)
    }
    for (const dep of unmetOutputDependencies) {
      reasons.push(`Waiting for outputs of "${dep.blockId}": ${dep.outputNames.join(", ")}`)
    }
    for (const dep of [
      unmetAwsAuthDependency,
      unmetGitHubAuthDependency,
      unmetGoogleAuthDependency,
      unmetAzureAuthDependency,
    ]) {
      if (dep) reasons.push(`Auth block "${dep.blockId}" hasn't authenticated`)
    }
    if (azureTenantsError) reasons.push(azureTenantsError)
    else if (!unmetAzureAuthDependency) reasons.push(...unmetAzureTenants)
    if (checkingAzureTenants) reasons.push("Checking the Azure tenants it needs")
    for (const { run, reason } of runBlockers.running) {
      reasons.push(
        reason === "exclusive"
          ? `Block "${run.blockId}" is running, and one of the two is exclusive`
          : `Block "${run.blockId}" it depends on is running`,
      )
    }
    if (runBlockers.notSucceeded.length > 0) {
      reasons.push(`dependsOn: ${runBlockers.notSucceeded.join(", ")} hasn't succeeded`)
    }
    if (scriptless && status === "success") reasons.push("Already done")
    return reasons
  }
  // Set when an agent starts a run, until the block's status shows it: a
  // second start in that gap would cancel the first run partway
  const agentRunPendingRef = useRef(false)
  useEffect(() => {
    agentRunPendingRef.current = false
  }, [status])
  useAgentBlock(id, {
    type: variant.name,
    readsForms: () => [...[inputsId ?? []].flat(), ...(inlineInputsId ? [inlineInputsId] : [])],
    title: resolvedTitle,
    status: () => status,
    blockedBy: agentBlockedBy,
    detail: (logOffset, logLimit) => {
      const page = logs.slice(logOffset, logOffset + logLimit).map((entry) => entry.line)
      return {
        logs: page,
        logOffset,
        logTotal: logs.length,
        nextLogOffset: Math.min(logOffset, logs.length) + page.length,
        outputs: outputs ? maskOutputs(outputs) : {},
        ...(execError
          ? {
              error: execError.details
                ? `${execError.message}: ${execError.details}`
                : execError.message,
            }
          : {}),
      }
    },
    run: () => {
      if (agentRunPendingRef.current) return { started: false, reason: "A run is already starting" }
      const blocked = agentBlockedBy()
      if (blocked.length > 0) return { started: false, reason: blocked.join("; ") }
      agentRunPendingRef.current = true
      if (scriptless) completeScriptless()
      else handleExecute()
      return { started: true }
    },
    cancel: () => {
      if (status !== "running") return false
      cancel()
      return true
    },
  })

  const statusClasses = variant.statusStyles.getStatusClasses(status)
  const iconClasses = variant.statusStyles.getStatusIconClasses(status)

  // Early return for validation errors (e.g. missing id prop)
  if (validationError) {
    return <ErrorDisplay error={validationError} />
  }

  // Early return for duplicate ID error
  if (isDuplicate) {
    return (
      <DuplicateIdError
        id={id}
        isNormalizedCollision={isNormalizedCollision}
        collidingId={collidingId}
        componentName={variant.name}
        showUniquenessHint
      />
    )
  }

  // Early return for file errors - show only error message
  if (getFileError) {
    return (
      <div
        {...issueAnchor(id)}
        className="relative rounded-sm border bg-destructive-muted border-destructive/30 mb-5 p-4"
      >
        <div className="flex items-center text-destructive">
          <XCircle className="size-6 mr-4 flex-shrink-0" />
          <div className="text-md">
            <strong>{variant.fileErrorHeading}:</strong>
            <br />
            {getFileError.message}
            {path && (
              <span>
                . Failed to load file at {path}. Does the file exist? Do you have permission to read
                it?
              </span>
            )}
          </div>
        </div>
      </div>
    )
  }

  // An env prop that isn't valid registers no script, so the block can't run
  if (envError) {
    return (
      <div
        {...issueAnchor(id)}
        className="relative rounded-sm border bg-destructive-muted border-destructive/30 mb-5 p-4"
      >
        <div className="flex items-center text-destructive">
          <XCircle className="size-6 mr-4 flex-shrink-0" />
          <div className="text-md">
            <strong>{variant.fileErrorHeading}:</strong>
            <br />
            {envError}
          </div>
        </div>
      </div>
    )
  }

  // A showWhenBlock prop that isn't valid can't decide when the block shows
  if (showWhenBlockError) {
    return (
      <div
        {...issueAnchor(id)}
        className="relative rounded-sm border bg-destructive-muted border-destructive/30 mb-5 p-4"
      >
        <div className="flex items-center text-destructive">
          <XCircle className="size-6 mr-4 flex-shrink-0" />
          <div className="text-md">
            <strong>{variant.fileErrorHeading}:</strong>
            <br />
            {showWhenBlockError}
          </div>
        </div>
      </div>
    )
  }

  // Check if command/script requires variables but none are configured
  if (missingInputsConfig) {
    return (
      <div
        {...issueAnchor(id)}
        className="relative rounded-sm border bg-warning-muted border-warning/30 mb-5 p-4"
      >
        <div className="flex items-center text-warning-foreground">
          <AlertTriangle className="size-6 mr-4 flex-shrink-0" />
          <div className="text-md">
            <strong>Configuration Required:</strong>
            <br />
            This {variant.missingInputsSubject} requires variables ({inputDependencies.join(", ")})
            but no Inputs component is configured.{" "}
            {variant.inlineInputs === false ? (
              <>
                Please add an <code className="bg-warning-muted px-1 rounded">inputsId</code> prop
                referencing an existing Inputs block.
              </>
            ) : (
              <>
                Please add either:
                <ul className="list-disc ml-6 mt-2">
                  <li>
                    An inline <code className="bg-warning-muted px-1 rounded">{"<Inputs>"}</code>{" "}
                    component as a child
                  </li>
                  <li>
                    An <code className="bg-warning-muted px-1 rounded">inputsId</code> prop
                    referencing an existing Inputs
                  </li>
                </ul>
              </>
            )}
          </div>
        </div>
      </div>
    )
  }

  // Instruction mode: flatten to a copy-pasteable instruction. Nothing runs —
  // no exec:run, no logs/outputs, no disabled Run button (spec §6.4). Resolve
  // from the raw script content so it works regardless of dependency state.
  // A nested <Inputs> stays a form: it is how the user supplies the values
  // substituted into the displayed command.
  // A block with showWhenBlock is always shown, with its condition: nothing
  // runs, so no block has a result to decide it.
  if (instructionMode) {
    const condition = visibility.condition
    const instructionDescription = condition
      ? [`Only when ${describeShowWhenBlock(condition)}.`, resolvedDescription]
          .filter(Boolean)
          .join(" ")
      : resolvedDescription
    return (
      <Instruction
        id={id}
        icon={variant.instructionIcon}
        title={
          resolvedTitle || (path ? variant.instructionPathTitle : variant.instructionInlineTitle)
        }
        description={instructionDescription}
        command={scriptless || path ? undefined : rawScriptContent}
        source={
          path
            ? { content: rawScriptContent, path, language, fileName: variant.fileName }
            : undefined
        }
        templateContext={templateContext}
        env={scriptless ? undefined : envTemplates}
        inputs={childrenWithVariant}
        note={successContent}
        onMarkedDone={onComplete}
        autoCollapse={autoCollapse}
      />
    )
  }

  // Hidden by showWhenBlock. Without its ProgressStep, it isn't a step of the
  // runbook's progress either.
  if (!visibility.shown) return null

  // Determine if the action button should be disabled
  const isRunDisabled =
    status === "running" ||
    isRendering ||
    (inputDependencies.length > 0 && !hasAllInputDependencies) ||
    !hasAllOutputDependencies ||
    !hasAwsAuthDependency ||
    !hasGitHubAuthDependency ||
    !hasGoogleAuthDependency ||
    !hasAzureAuthDependency ||
    unmetAzureTenants.length > 0 ||
    !!azureTenantsError ||
    checkingAzureTenants ||
    isRunBlocked(runBlockers) ||
    (scriptless && status === "success")

  // Main render
  return (
    <AutoCollapse enabled={autoCollapse} done={done}>
      <div
        data-fold="path"
        ref={blockRef}
        data-testid={id}
        className={`runbook-block relative rounded-sm border ${statusClasses} mb-5 p-4`}
      >
        <ProgressStep done={done} />

        {/* ID label - positioned at top right */}
        <div data-fold="keep" className="absolute top-3 right-3 z-20 flex items-center gap-1">
          <BlockIdLabel id={id} size="large" />
          <CollapseButton />
        </div>

        {/* A changed script file can be reviewed and reloaded in place */}
        {path && scriptFileChange && (
          <ScriptChangeNotice
            path={path}
            change={scriptFileChange}
            onReload={reloadScript}
            isReloading={isReloadingScript}
            reloadError={scriptReloadError}
          />
        )}

        {/* Script drift warning - mr-12 leaves room for the ID label */}
        {hasScriptDrift && !scriptFileChange && (
          <Admonition type="warning" title="Script changed" className="space-y-2 mr-12">
            <p>
              This script has changed since the runbook was loaded. Although the <em>UI</em> shows
              the latest version, for security reasons, Runbooks will <em>execute</em> the version
              that was present when the runbook was last opened or reloaded, or, if Runbooks was
              started with{" "}
              <code className="bg-warning-muted px-1 rounded text-xs">
                --disable-live-file-reload
              </code>
              , when it was opened in this app session (opening another runbook and coming back
              rebuilds it).
            </p>
            <p>
              To execute the latest version, close and reopen the runbook (in watch mode, saving{" "}
              <code className="bg-warning-muted px-1 rounded text-xs">runbook.mdx</code> also
              reloads it). If Runbooks was started with{" "}
              <code className="bg-warning-muted px-1 rounded text-xs">
                --disable-live-file-reload
              </code>
              , quit and restart the app instead. If reloading doesn't resolve this, check for
              escape sequences (e.g.{" "}
              <code className="bg-warning-muted px-1 rounded text-xs">\n</code>) in inline commands
              that may be interpreted differently by the browser and backend.
            </p>
          </Admonition>
        )}

        {/* Main container */}
        <div data-fold="path" className="flex @container">
          <div
            data-fold="keep"
            className="border-r border-border pr-2 mr-4 flex flex-col items-center"
          >
            <variant.statusStyles.StatusIcon
              status={status}
              data-testid={`icon-${status}`}
              className={`size-6 ${iconClasses} ${status === "running" ? "animate-spin" : ""}`}
            />
          </div>

          {/* Main body */}
          <div data-fold="path" className="flex-1 min-w-0 space-y-2">
            {variant.showPendingPlaceholder && status === "pending" && command && !title && (
              <div className="text-muted-foreground font-semibold text-sm">Run a command</div>
            )}
            {variant.showPendingPlaceholder &&
              status === "pending" &&
              !command &&
              path &&
              !title && (
                <div className="text-muted-foreground font-semibold text-sm">Run a script</div>
              )}

            {/* Title and description */}
            {resolvedTitle && (
              <div data-fold="title" className="text-md font-bold text-muted-foreground">
                <InlineMarkdown>{resolvedTitle}</InlineMarkdown>
              </div>
            )}
            {/* Folded, a block without a title shows what it runs in its place */}
            {!resolvedTitle && (
              <WhenFolded>
                <div
                  data-fold="title"
                  className={`font-mono text-sm text-muted-foreground truncate ${clearIdLabel}`}
                >
                  {path ?? sourceCode.split("\n")[0]}
                </div>
              </WhenFolded>
            )}
            {resolvedDescription && (
              <div className="text-md text-muted-foreground mb-3">
                <InlineMarkdown>{resolvedDescription}</InlineMarkdown>
              </div>
            )}

            {status === "success" && resolvedSuccessMessage && (
              <div className="text-success font-semibold text-sm mb-3">
                <InlineMarkdown>{resolvedSuccessMessage}</InlineMarkdown>
              </div>
            )}
            {status === "warn" && resolvedWarnMessage && (
              <div className="text-warning font-semibold text-sm mb-3">
                <InlineMarkdown>{resolvedWarnMessage}</InlineMarkdown>
              </div>
            )}
            {status === "fail" && resolvedFailMessage && (
              <div className="text-destructive font-semibold text-sm mb-3">
                <InlineMarkdown>{resolvedFailMessage}</InlineMarkdown>
              </div>
            )}
            {status === "running" && resolvedRunningMessage && (
              <div className="text-info font-semibold text-sm mb-3">
                <InlineMarkdown>{resolvedRunningMessage}</InlineMarkdown>
              </div>
            )}
            {status === "success" && successContent && <div className="mb-3">{successContent}</div>}
            {!scriptless && outputsFromEarlierRun && (
              <div className="mb-3">
                <EarlierRunBadge data-testid={`${id}-earlier-run`} />
              </div>
            )}

            {/* Render inline Inputs children if present */}
            {childrenWithVariant && <div className="mb-4">{childrenWithVariant}</div>}

            {/* The env vars the script gets, so they can be checked before Run */}
            {!scriptless && envVars.length > 0 && (
              <EnvVars
                blockId={id}
                envVars={envVars}
                onOverride={overrideOutput}
                onReset={resetOutputOverride}
                disabled={status === "running"}
                className={clearIdLabel}
              />
            )}

            {templateWarning && (
              <div
                data-testid={`${id}-template-warning`}
                className={`text-xs text-warning-foreground flex items-start gap-1.5 mb-3 ${clearIdLabel}`}
              >
                <AlertTriangle className="size-3.5 mt-px flex-shrink-0" />
                <span>{templateWarning}</span>
              </div>
            )}

            {/* Display script metadata for file-based scripts */}
            {variant.showScriptMetadata && scriptMetadata && (
              <div className="text-xs text-muted-foreground flex items-center flex-wrap gap-3 mb-2">
                <span className="inline-flex items-center gap-1">
                  <span className="font-semibold">Language:</span>
                  <span className="font-mono bg-muted rounded">{scriptMetadata.language}</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="font-semibold">Lines:</span>
                  <span className="font-mono">{scriptMetadata.lines}</span>
                </span>
                {path && (
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <span className="font-semibold">Path:</span>
                    <span className="font-mono truncate max-w-xs" title={path}>
                      {path}
                    </span>
                  </span>
                )}
                <button
                  onClick={() => {
                    setShowSourceCode(true)
                    // Scroll to ViewSourceCode section with a slight delay to ensure it's open
                    setTimeout(() => {
                      viewSourceCodeRef.current?.scrollIntoView({
                        behavior: "smooth",
                        block: "nearest",
                      })
                    }, 100)
                  }}
                  className="inline-flex items-center gap-1 text-primary hover:text-primary/80 hover:underline cursor-pointer"
                >
                  View Source Code
                </button>
              </div>
            )}

            {/* Display inline command if present */}
            {displayCommand && (
              <div
                className={`font-mono text-xs mb-3 bg-gray-900 rounded p-3 text-gray-100 whitespace-pre-wrap ${clearIdLabel}`}
              >
                {displayCommand.content}
              </div>
            )}

            {/* Separator */}
            <div className={`border-b border-border ${clearIdLabel}`}></div>

            {/* Show unmet input/output dependencies */}
            {!isRendering && (
              <UnmetDependenciesWarning
                blockType={variant.componentType}
                unmetInputDeps={unmetInputDependencies}
                unmetOutputDeps={unmetOutputDependencies}
              />
            )}

            {/* Show unmet AWS auth dependency */}
            {hasAllInputDependencies && hasAllOutputDependencies && (
              <UnmetAuthDependencyWarning
                dependency={unmetAwsAuthDependency}
                heading="Waiting for AWS authentication:"
                hint="Authenticate with the referenced AwsAuth block first."
              />
            )}

            {/* Show unmet GitHub auth dependency */}
            {hasAllInputDependencies && hasAllOutputDependencies && (
              <UnmetAuthDependencyWarning
                dependency={unmetGitHubAuthDependency}
                heading="Waiting for git authentication:"
                hint="Authenticate with the referenced authentication block first."
              />
            )}

            {/* Show unmet Google Cloud auth dependency */}
            {hasAllInputDependencies && hasAllOutputDependencies && (
              <UnmetAuthDependencyWarning
                dependency={unmetGoogleAuthDependency}
                heading="Waiting for Google Cloud authentication:"
                hint="Authenticate with the referenced GoogleAuth block first."
              />
            )}

            {hasAllInputDependencies && hasAllOutputDependencies && (
              <UnmetAuthDependencyWarning
                dependency={unmetAzureAuthDependency}
                heading="Waiting for Azure authentication:"
                hint="Sign in with the referenced AzureAuth block first."
              />
            )}

            {hasAllInputDependencies &&
              hasAllOutputDependencies &&
              hasAzureAuthDependency &&
              (unmetAzureTenants.length > 0 || azureTenantsError) && (
                <div
                  className="mb-3 text-sm text-warning-foreground flex items-start gap-2"
                  data-testid={`${id}-azure-tenants`}
                >
                  <AlertTriangle className="size-4 mt-0.5 flex-shrink-0" />
                  <div className="min-w-0">
                    <strong>Waiting for Azure tenants:</strong>
                    <ul className="list-disc ml-5 mt-1 text-xs">
                      {(azureTenantsError ? [azureTenantsError] : unmetAzureTenants).map(
                        (reason) => (
                          <li key={reason}>{reason}</li>
                        ),
                      )}
                    </ul>
                  </div>
                </div>
              )}
            {checkingAzureTenants && (
              <div className="mb-3 text-sm text-info flex items-center gap-2" role="status">
                <Loader2 className="size-4 animate-spin" />
                Checking the Azure tenants this block needs...
              </div>
            )}

            <RunBlockedWarning
              blockType={variant.componentType}
              exclusive={exclusive}
              blockers={runBlockers}
              onStop={stopRun}
            />

            {renderError && hasAllOutputDependencies && (
              <div className="mb-3 text-sm text-destructive flex items-start gap-2">
                <XCircle className="size-4 mt-0.5 flex-shrink-0" />
                <div className="min-w-0">
                  <strong>{variant.renderErrorLabel}:</strong> {renderError.message}
                  {renderError.details && (
                    <div className="text-xs mt-1 text-destructive">{renderError.details}</div>
                  )}
                </div>
              </div>
            )}

            {execError && (
              <div className="mb-3 text-sm text-destructive flex items-start gap-2">
                <XCircle className="size-4 mt-0.5 flex-shrink-0" />
                <div className="min-w-0">
                  <strong>{execError.message}</strong>
                  {execError.details && (
                    <div className="text-xs mt-1 text-destructive">{execError.details}</div>
                  )}
                </div>
              </div>
            )}

            <div className="flex items-center w-full justify-between">
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isRunDisabled}
                  onClick={() => (scriptless ? completeScriptless() : handleExecute())}
                >
                  {variant.runLabel}
                </Button>
                {!scriptless && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => cancel()}
                    disabled={status !== "running"}
                    className="text-destructive hover:text-destructive hover:bg-destructive-muted disabled:text-muted-foreground disabled:hover:bg-transparent"
                  >
                    <Square className="size-4 mr-1" />
                    Stop
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Expandable sections inside the main box. Without a script there are
          no logs, outputs or source to show. */}
        {!scriptless && (
          <div
            className="mt-4 space-y-2"
            // Tints the panels' surfaces (bg-panel) by how the run ended.
            data-panel-tone={
              status === "success" || status === "fail" || status === "warn" ? status : undefined
            }
          >
            <ViewPlan
              plan={plan}
              fromEarlierRun={planFromEarlierRun}
              logs={logs}
              onShowInLogs={(unit) => logsRef.current?.showLinesWith(`[${unit}]`)}
            />
            <ViewLogs
              ref={logsRef}
              logs={logs}
              status={status}
              autoOpen={status === "running"}
              blockId={id}
              logFilePath={logFilePath}
            />
            <ViewOutputs
              outputs={outputs}
              autoOpen={outputs !== null && Object.keys(outputs).length > 0}
              fromEarlierRun={outputsFromEarlierRun}
            />
            {/* Only show ViewSourceCode if path is used */}
            {path && (
              <div ref={viewSourceCodeRef}>
                <ViewSourceCode
                  sourceCode={sourceCode}
                  path={path}
                  language={language}
                  fileName={variant.fileName}
                  isOpen={showSourceCode}
                  onToggle={setShowSourceCode}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </AutoCollapse>
  )
}
