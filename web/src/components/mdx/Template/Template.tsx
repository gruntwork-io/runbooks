import { useMemo, useState, useEffect, useRef, useCallback, startTransition } from "react"
import { BoilerplateInputsForm } from "../_shared/components/BoilerplateInputsForm"
import { hiddenVariables } from "../_shared/lib/showWhen"
import { ErrorDisplay } from "../_shared/components/ErrorDisplay"
import { LoadingDisplay } from "../_shared/components/LoadingDisplay"
import type { AppError } from "@/types/error"
import { useApiGetBoilerplateConfig } from "@/hooks/useApiGetBoilerplateConfig"
import { useApiBoilerplateRender } from "@/hooks/useApiBoilerplateRender"
import { useRunbookContext, useInputs, useAllOutputs, flattenInputs } from "@/contexts/useRunbook"
import { useComponentIdRegistry } from "@/contexts/ComponentIdRegistry"
import { useErrorReporting } from "@/contexts/useErrorReporting"
import { issueAnchor } from "@/contexts/ErrorReportingContext.types"
import {
  buildRenderVariables,
  computeUnmetOutputDependencies,
  flattenBlockOutputs,
  revealTemplateOutputs,
} from "@/lib/templateUtils"
import { computeChangeKey } from "@/lib/changeDetection"
import { markStage } from "@/lib/renderPerf"
import { XCircle } from "lucide-react"
import { useInstructionMode } from "@/contexts/useInstructionMode"
import { TemplateInstruction } from "./TemplateInstruction"
import { localOnlyValues, useSharedTemplateVars } from "./useSharedTemplateVars"
import { useFormHistory } from "../_shared/hooks/useFormHistory"
import { useRenderHistory } from "../_shared/hooks/useRenderHistory"
import { useBindingError } from "../_shared/hooks/useBindingError"
import { lookupsError } from "../_shared/lib/lookupsError"

/**
 * Template component - generates files from a boilerplate template directory.
 *
 * This component loads a boilerplate configuration, renders a form for any
 * variables defined in the template, and generates files to the workspace.
 *
 * ## Variable Categories
 *
 * When a Template references external inputs via `inputsId`, variables fall into three categories:
 *
 * 1. **Local-only Variables** - exist only in the template's boilerplate.yml.
 *    These are editable in the form.
 *
 * 2. **Imported-only Variables** - exist only in imported sources (not in template's boilerplate.yml).
 *    These are not shown in the form but are passed through to the template engine.
 *
 * 3. **Shared Variables** - exist in BOTH the template's boilerplate.yml AND imported sources.
 *    These are read-only in the form and stay live-synced to imported values.
 *
 * @param props.id - Unique identifier for this component (required)
 * @param props.path - Path to the boilerplate template directory (required)
 * @param props.inputsId - Optional ID(s) of Inputs components to import variable values from
 * @param props.auth - Binds each lookup group the boilerplate.yml uses to an
 *   auth block by id, such as `{{ google: "workspace" }}`
 *
 * @example
 * // Standalone template with its own form
 * <Template id="vpc-setup" path="templates/vpc" />
 *
 * @example
 * // Template importing variables from an Inputs block
 * <Inputs id="config">...</Inputs>
 * <Template id="vpc-setup" path="templates/vpc" inputsId="config" />
 */
interface TemplateProps {
  id: string
  path: string
  /** Reference to one or more Inputs by ID. When multiple IDs are provided, variables are merged in order (later IDs override earlier ones). */
  inputsId?: string | string[]
  /** Where template output is written. "generated" (default) writes to $GENERATED_FILES. "worktree" writes to the active git worktree ($REPO_FILES). */
  target?: "generated" | "worktree"
  /** Binds each lookup group the boilerplate.yml uses to an auth block by id. */
  auth?: Readonly<Record<string, string>>
}

const NO_BINDING: Readonly<Record<string, string>> = {}

function TemplateInteractive({ id, path, inputsId, target, auth = NO_BINDING }: TemplateProps) {
  // Register with ID registry to detect duplicates (including normalized collisions like "a-b" vs "a_b")
  const blockRef = useRef<HTMLDivElement>(null)
  const { isDuplicate, isNormalizedCollision, collidingId } = useComponentIdRegistry(
    id,
    "Template",
    blockRef,
  )

  const { reportError, clearError } = useErrorReporting()

  // The form resumes from the values the session's history has for it. One it
  // has as generated resumes as generated: it renders again on every change,
  // without the Generate button.
  const { saved: savedForm, noteValues } = useFormHistory(id)
  const { hasWriteBeforeMount, isUnchangedSinceMount, noteWritten } = useRenderHistory(id)
  const savedGenerated = savedForm?.submitted === true

  const [shouldRender, setShouldRender] = useState(savedGenerated)
  const [renderFormData, setRenderFormData] = useState<Record<string, unknown>>({})
  // Bumped on every Generate click so the auto-render effect re-runs (see handleGenerate)
  const [generateNonce, setGenerateNonce] = useState(0)

  // Track if we've ever successfully generated (stays true even if subsequent renders fail)
  const [hasEverGenerated, setHasEverGenerated] = useState(savedGenerated)

  // (Worktree/file tree updates are handled by useApiBoilerplateRender via useFileTreeUpdater)

  // Get the runbook context to register our config
  const { registerInputs } = useRunbookContext()

  // Get inputs from referenced Inputs components (if any) and convert to values map
  const inputs = useInputs(inputsId)
  // Keyed on the ids, since an array literal in MDX is a new array on every render
  const importsKey = JSON.stringify([inputsId ?? []].flat())
  const importsFrom = useMemo(() => JSON.parse(importsKey) as string[], [importsKey])
  const inputValues = useMemo(() => flattenInputs(inputs), [inputs])

  // Get all block outputs to check dependencies and pass to template rendering
  const allOutputs = useAllOutputs()

  // Validate props
  const validationError = useMemo((): AppError | null => {
    if (!id) {
      return {
        message: "The <Template> component requires a non-empty 'id' prop.",
        details: "Please provide a unique 'id' for this component instance.",
      }
    }

    if (!path) {
      return {
        message: "The <Template> component requires a 'path' prop.",
        details: "Please specify the path to the boilerplate template directory.",
      }
    }

    return null
  }, [id, path])

  // Load boilerplate config from the template path
  const {
    data: boilerplateConfig,
    isLoading,
    error: apiError,
  } = useApiGetBoilerplateConfig(
    path,
    "", // No inline YAML for Template
    !validationError,
  )

  const declarationsError = lookupsError("<Template>", boilerplateConfig?.lookups)
  const bindingError = useBindingError(
    boilerplateConfig?.lookups,
    auth,
    "<Template>",
    "its boilerplate.yml's",
  )

  // Report errors to the error reporting context
  useEffect(() => {
    // Determine if there's an error to report
    if (isDuplicate) {
      reportError({
        componentId: id,
        componentType: "Template",
        severity: "error",
        message: `Duplicate component ID: ${id}`,
      })
    } else if (validationError) {
      reportError({
        componentId: id,
        componentType: "Template",
        severity: "error",
        message: validationError.message,
      })
    } else if (apiError) {
      reportError({
        componentId: id,
        componentType: "Template",
        severity: "error",
        message: apiError.message,
      })
    } else {
      // No error, clear any previously reported error
      clearError(id)
    }
  }, [id, isDuplicate, validationError, apiError, reportError, clearError])

  // Shared variables (in BOTH imported sources AND this template's boilerplate.yml),
  // their live imported values, and the form's initial data.
  // This must be before early returns to maintain hook order
  const { sharedVarNames, liveVarValues, initialData } = useSharedTemplateVars(
    boilerplateConfig,
    inputValues,
    savedForm,
  )

  // Compute unmet output dependencies - outputs from other blocks that this template needs
  // but which haven't been produced yet
  const unmetOutputDependencies = useMemo(
    () => computeUnmetOutputDependencies(boilerplateConfig?.outputDependencies ?? [], allOutputs),
    [boilerplateConfig?.outputDependencies, allOutputs],
  )

  // Check if all output dependencies are satisfied
  const hasAllOutputDependencies = unmetOutputDependencies.length === 0

  // Track the latest local form data for registration (without causing re-renders)
  const localVarValuesRef = useRef<Record<string, unknown>>({})

  // Register merged values when imported values or config changes
  useEffect(() => {
    if (boilerplateConfig && id) {
      // Shared vars are read-only and live-synced, so the imported (live) value
      // overrides the local copy, which may not be synced yet when this effect runs.
      const mergedData = { ...inputValues, ...localVarValuesRef.current, ...liveVarValues }
      registerInputs(id, mergedData, boilerplateConfig)
    }
  }, [id, boilerplateConfig, inputValues, liveVarValues, registerInputs])

  // Render API call - only triggered when shouldRender is true
  // Pass the component id as templateId to enable smart file cleanup when outputs change
  const {
    data: renderResult,
    isLoading: isGenerating,
    error: renderError,
    isAutoRendering,
    autoRender,
  } = useApiBoilerplateRender(path, id, renderFormData, shouldRender, target)

  if (renderResult && !hasEverGenerated) {
    setHasEverGenerated(true)
  }

  // Track successful generation (file tree updates are handled by useApiBoilerplateRender).
  // Marks render-committed and painted stages; the gap between IPC response and this
  // effect firing captures React scheduler + reconciliation + commit + passive-effect flush.
  useEffect(() => {
    if (!renderResult) return
    markStage("Template:render-committed", { id })
    const raf = requestAnimationFrame(() => markStage("Template:painted", { id }))
    return () => cancelAnimationFrame(raf)
  }, [renderResult, id])

  // Check if form data has all required values filled. One x-show-when hides isn't asked for.
  const hasAllRequiredValues = useCallback(
    (localVarValues: Record<string, unknown>): boolean => {
      if (!boilerplateConfig) return false
      const hidden = hiddenVariables(boilerplateConfig.variables, localVarValues)
      return boilerplateConfig.variables.every((variable) => {
        const isRequired = variable.validations?.some((v) => v.type === "required")
        if (!isRequired || hidden.has(variable.name)) return true

        const value = localVarValues[variable.name]
        return value !== undefined && value !== null && value !== ""
      })
    },
    [boilerplateConfig],
  )

  // Flatten block outputs for template rendering (used in the outputs namespace).
  // A Template writes files, so sensitive outputs render with their real
  // values. That also keeps them in the dedupe key below, so a new value
  // re-renders.
  const flattenedOutputs = useMemo(
    () => revealTemplateOutputs(flattenBlockOutputs(allOutputs)),
    [allOutputs],
  )

  const lastRenderedKeyRef = useRef<string | null>(null)
  // Set by Generate: the next render writes the files even if they would come
  // out as the session's history says they were written.
  const generateClickedRef = useRef(false)

  // Render the files for `key`. A resumed block whose files would come out
  // as they were written before renders nothing: writing them again would
  // undo changes made to them since.
  const dispatchRender = useCallback(
    (mergedData: Record<string, unknown>, key: string) => {
      // The template's own files count too: a change to them, with the same
      // values, renders different files.
      const written = JSON.stringify([
        path,
        boilerplateConfig?.contentHash ?? null,
        mergedData,
        target ?? null,
      ])
      const write = () => {
        autoRender(path, mergedData)
        noteWritten(written)
      }
      if (generateClickedRef.current || !hasWriteBeforeMount()) {
        generateClickedRef.current = false
        write()
        return
      }
      void isUnchangedSinceMount(written).then((unchanged) => {
        // A newer render has taken this one's place.
        if (lastRenderedKeyRef.current !== key || unchanged) return
        write()
      })
    },
    [
      path,
      target,
      boilerplateConfig?.contentHash,
      autoRender,
      hasWriteBeforeMount,
      isUnchangedSinceMount,
      noteWritten,
    ],
  )

  // Dispatch the IPC inline rather than waiting for an effect — RunbookContext
  // reconciliation between commit and effect-flush added ~200 ms otherwise.
  // The effect below handles upstream-driven changes (inputValues, outputs).
  const handleAutoRender = useCallback(
    (localVarValues: Record<string, unknown>) => {
      markStage("Template:handleAutoRender", { id })
      localVarValuesRef.current = localVarValues
      noteValues(localOnlyValues(localVarValues, sharedVarNames), shouldRender)

      if (
        shouldRender &&
        boilerplateConfig &&
        hasAllOutputDependencies &&
        hasAllRequiredValues(localVarValues)
      ) {
        const key = computeChangeKey(inputValues, localVarValues, flattenedOutputs)
        if (key !== lastRenderedKeyRef.current) {
          lastRenderedKeyRef.current = key
          const mergedData = buildRenderVariables(
            { ...inputValues, ...localVarValues },
            flattenedOutputs,
          )
          markStage("Template:inline-autoRender-call", { id })
          dispatchRender(mergedData, key)
        }
      }

      // Deprioritize RunbookContext churn so the IPC dispatched above isn't
      // blocked by reconciliation.
      startTransition(() => {
        if (boilerplateConfig && id) {
          const mergedData = { ...inputValues, ...localVarValues }
          registerInputs(id, mergedData, boilerplateConfig)
        }
      })
    },
    [
      id,
      boilerplateConfig,
      inputValues,
      registerInputs,
      shouldRender,
      hasAllOutputDependencies,
      flattenedOutputs,
      hasAllRequiredValues,
      dispatchRender,
      noteValues,
      sharedVarNames,
    ],
  )

  // Upstream-only auto-render: fires when imported values or other-block outputs
  // change, and on every Generate click (generateNonce). Local form-input changes
  // are handled inline by handleAutoRender above; the lastRenderedKeyRef dedupe
  // guards against a redundant IPC if both fire for the same key.
  useEffect(() => {
    if (!shouldRender || !boilerplateConfig || !hasAllOutputDependencies) return

    // When an imported shared var changes, this effect runs before the form's
    // live-sync has refreshed localVarValuesRef, so overlay the live values.
    // Key, required-values check and render payload must all use this same
    // object; a stale ref in any one of them renders the previous value or
    // stores a key for a render that never happened.
    const effectiveLocal = { ...localVarValuesRef.current, ...liveVarValues }
    const key = computeChangeKey(inputValues, effectiveLocal, flattenedOutputs)
    if (key === lastRenderedKeyRef.current) return
    lastRenderedKeyRef.current = key

    if (!hasAllRequiredValues(effectiveLocal)) return

    const mergedData = buildRenderVariables({ ...inputValues, ...effectiveLocal }, flattenedOutputs)
    markStage("Template:effect-autoRender-call", { id })
    dispatchRender(mergedData, key)
  }, [
    shouldRender,
    generateNonce,
    boilerplateConfig,
    hasAllOutputDependencies,
    inputValues,
    liveVarValues,
    flattenedOutputs,
    hasAllRequiredValues,
    dispatchRender,
    id,
  ])

  // Handle form submission / generation
  const handleGenerate = useCallback(
    (localVarValues: Record<string, unknown>) => {
      // Store latest form data
      localVarValuesRef.current = localVarValues
      noteValues(localOnlyValues(localVarValues, sharedVarNames), true)

      const mergedData = buildRenderVariables(
        { ...inputValues, ...localVarValues },
        flattenedOutputs,
      )

      // Register our variables in the block context
      if (boilerplateConfig) {
        const registrationData = { ...inputValues, ...localVarValues }
        registerInputs(id, registrationData, boilerplateConfig)
      }

      // Trigger the render with merged data. The effect above dispatches it;
      // clearing the dedupe key and bumping the nonce makes every click dispatch,
      // so Generate retries a render that failed with unchanged values.
      setRenderFormData(mergedData)
      setShouldRender(true)
      lastRenderedKeyRef.current = null
      generateClickedRef.current = true
      setGenerateNonce((n) => n + 1)
    },
    [
      id,
      boilerplateConfig,
      registerInputs,
      inputValues,
      flattenedOutputs,
      noteValues,
      sharedVarNames,
    ],
  )

  // Early return for duplicate ID error
  if (isDuplicate) {
    return (
      <div
        {...issueAnchor(id)}
        className="relative rounded-sm border bg-destructive-muted border-destructive/30 mb-5 p-4"
      >
        <div className="flex items-center text-destructive">
          <XCircle className="size-6 mr-4 flex-shrink-0" />
          <div className="text-md">
            {isNormalizedCollision ? (
              <>
                <strong>ID Collision:</strong>
                <br />
                The ID <code className="bg-destructive-muted px-1 rounded">{`"${id}"`}</code>{" "}
                collides with{" "}
                <code className="bg-destructive-muted px-1 rounded">{`"${collidingId}"`}</code>{" "}
                because hyphens are converted to underscores for template access. Use different IDs
                to avoid this collision.
              </>
            ) : (
              <>
                <strong>Duplicate ID Error:</strong> Another Template component already uses id="
                {id}". Each Template must have a unique id.
              </>
            )}
          </div>
        </div>
      </div>
    )
  }

  // Early return for loading state
  if (isLoading) {
    return <LoadingDisplay message="Loading template configuration..." />
  }

  // Early return for validation errors
  if (validationError) {
    return <ErrorDisplay error={validationError} issueId={id} />
  }

  // Early return for API errors (config loading errors)
  if (apiError) {
    return <ErrorDisplay error={apiError} issueId={id} />
  }

  if (declarationsError ?? bindingError) {
    return <ErrorDisplay error={(declarationsError ?? bindingError)!} issueId={id} />
  }

  // Render the form with output dependency warning and inline render errors
  return (
    <div ref={blockRef} data-testid={id}>
      {/* Show render errors inline (don't unmount the form) */}
      {renderError && <ErrorDisplay error={renderError} />}

      <BoilerplateInputsForm
        id={id}
        blockType="Template"
        boilerplateConfig={boilerplateConfig}
        initialData={initialData}
        onAutoRender={handleAutoRender}
        onGenerate={handleGenerate}
        isGenerating={isGenerating}
        isAutoRendering={isAutoRendering}
        enableAutoRender={true}
        hasGeneratedSuccessfully={hasEverGenerated}
        hasRenderError={Boolean(renderError)}
        variant="standard"
        isInlineMode={false}
        sharedVarNames={sharedVarNames}
        liveVarValues={liveVarValues}
        unmetOutputDependencies={unmetOutputDependencies}
        importedValues={inputValues}
        auth={auth}
        importsFrom={importsFrom}
      />
    </div>
  )
}

/**
 * Template entry point. Branches on instruction mode before any render hooks
 * run: in instruction mode it renders the variable form plus a copy-pasteable
 * `boilerplate` invocation (no files written); otherwise the interactive
 * generate UI. Branching here keeps the render-to-disk path out of the
 * instruction component entirely.
 */
function Template(props: TemplateProps) {
  const { enabled: instructionMode } = useInstructionMode()
  if (instructionMode) {
    return <TemplateInstruction {...props} />
  }
  return <TemplateInteractive {...props} />
}

Template.displayName = "Template"

export default Template
