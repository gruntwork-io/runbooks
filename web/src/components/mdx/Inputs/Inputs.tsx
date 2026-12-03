import { useMemo, useEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import { flattenInputs, useInputs, useRunbookContext } from "@/contexts/useRunbook"
import { BoilerplateInputsForm } from "../_shared/components/BoilerplateInputsForm"
import { DuplicateIdError } from "../_shared/components/DuplicateIdError"
import { ErrorDisplay } from "../_shared/components/ErrorDisplay"
import { LoadingDisplay } from "../_shared/components/LoadingDisplay"
import type { AppError } from "@/types/error"
import { useApiGetBoilerplateConfig } from "@/hooks/useApiGetBoilerplateConfig"
import { extractYamlFromChildren } from "../_shared/lib/extractYamlFromChildren"
import { useInputRegistration } from "../_shared/hooks/useInputRegistration"
import { untouchedValue } from "../_shared/lib/untouchedValue"
import { useBindingError } from "../_shared/hooks/useBindingError"
import { lookupsError } from "../_shared/lib/lookupsError"

/**
 * Inputs component - collects user input via a web form.
 *
 * This component loads a boilerplate configuration and renders a web form
 * to collect variable values. It does NOT generate files - use <Template> for that.
 *
 * The collected variables are published to context so they can be used by:
 * - <Template> components (for file generation)
 * - <TemplateInline> components (for inline preview)
 * - <Command> and <Check> components (for script variable substitution)
 *
 * @param props.id - Unique identifier for this component (required)
 * @param props.path - Path to a boilerplate.yml file (relative to runbook)
 * @param props.children - Inline boilerplate.yml content as YAML code block
 * @param props.auth - Binds each lookup group the boilerplate.yml uses to an
 *   auth block by id, such as `{{ google: "workspace" }}`
 * @param props.inputsId - Forms whose values this form's linked defaults can
 *   use, such as a locked field built from a name another form asks for
 *
 * (Use one of path or children, but not both)
 */
interface InputsProps {
  id: string
  path?: string
  prefilledVariables?: Record<string, unknown>
  children?: ReactNode // For inline boilerplate.yml content
  variant?: "standard" | "embedded" // 'embedded' means the Inputs are used inside Command or Check blocks
  auth?: Readonly<Record<string, string>>
  /** Forms whose values this form's linked defaults can use */
  inputsId?: string | string[]
}

const NO_BINDING: Readonly<Record<string, string>> = {}

function Inputs({
  id,
  path,
  prefilledVariables = {},
  children,
  variant = "standard",
  auth = NO_BINDING,
  inputsId,
}: InputsProps) {
  // The values of the forms inputsId names, for linked defaults such as
  // "aws.{{ .name }}" when another form asks for the name. Keyed on the ids,
  // since an array literal in MDX is a new array on every render.
  const imported = useInputs(inputsId)
  const importedValues = useMemo(() => flattenInputs(imported), [imported])
  const importsKey = JSON.stringify([inputsId ?? []].flat())
  const importsFrom = useMemo(() => JSON.parse(importsKey) as string[], [importsKey])

  // Extract boolean to avoid React element in dependency array
  const hasChildren = Boolean(children)

  // Validate props
  const validationError = useMemo((): AppError | null => {
    if (!id) {
      return {
        message: "The <Inputs> component requires a non-empty 'id' prop.",
        details: "Please provide a unique 'id' for this component instance.",
      }
    }

    if (!path && !hasChildren) {
      return {
        message: "Invalid <Inputs> configuration.",
        details:
          "Please specify either a 'path' to a boilerplate.yml file or provide inline YAML content.",
      }
    }

    if (path && hasChildren) {
      return {
        message: "Invalid <Inputs> configuration.",
        details:
          "You cannot specify both a 'path' and inline YAML content. Please provide only one.",
      }
    }

    return null
  }, [id, path, hasChildren])

  // Extract inline YAML content from children if provided
  const yamlExtraction = children ? extractYamlFromChildren(children) : { content: "", error: null }
  const inlineYamlContent = yamlExtraction.content
  const inlineContentError = yamlExtraction.error

  // Load boilerplate config from path or inline YAML
  const {
    data: boilerplateConfig,
    isLoading,
    error: apiError,
  } = useApiGetBoilerplateConfig(path, inlineYamlContent, !validationError && !inlineContentError)

  // Values already registered under this id when this instance mounted. A
  // Command/Check swaps its whole layout when instruction mode is toggled, so
  // its nested Inputs remounts; it resumes from these values, or the fresh form
  // would re-register its config defaults over what the user typed. The resume
  // applies to any remount under the same RunbookContext, not just a toggle
  // (a reload, or another runbook reusing the id), so it is limited to the
  // embedded variant, the only one a toggle remounts. A standalone Inputs
  // starts from its own defaults. On top of either come the values the
  // session's history has for this block (see useInputRegistration).
  const { blockInputs } = useRunbookContext()
  const [registeredValues] = useState(() =>
    variant === "embedded" ? blockInputs[id]?.values : undefined,
  )

  // Apply prefilled variables, then any registered values, to the boilerplate config.
  // A locked variable takes no registered value: nobody could have typed it,
  // so it starts from what the runbook says, as it does from the history.
  const boilerplateConfigWithPrefilledVariables = useMemo(() => {
    if (!boilerplateConfig) return null
    const overrides: Record<string, unknown> = { ...prefilledVariables }
    const locked = new Set(boilerplateConfig.variables.filter((v) => v.locked).map((v) => v.name))
    for (const [name, value] of Object.entries(registeredValues ?? {})) {
      if (value !== undefined && !locked.has(name)) overrides[name] = value
    }
    if (Object.keys(overrides).length === 0) return boilerplateConfig
    return {
      ...boilerplateConfig,
      variables: boilerplateConfig.variables.map((variable) => ({
        ...variable,
        default: Object.prototype.hasOwnProperty.call(overrides, variable.name)
          ? overrides[variable.name]
          : variable.default,
      })),
    }
  }, [boilerplateConfig, prefilledVariables, registeredValues])

  // What each field resets to: the runbook's value for it, prefilled or the
  // config's default. Not a registered or saved value, which the user typed.
  const defaults = Object.fromEntries(
    (boilerplateConfig?.variables ?? []).map((variable) => [
      variable.name,
      (Object.hasOwn(prefilledVariables, variable.name)
        ? prefilledVariables[variable.name]
        : variable.default) ?? untouchedValue(variable),
    ]),
  )

  const declarationsError = lookupsError("<Inputs>", boilerplateConfig?.lookups)
  const bindingError = useBindingError(
    boilerplateConfig?.lookups,
    auth,
    "<Inputs>",
    "its boilerplate.yml's",
  )

  // Shared registration logic (ID registry, error reporting, form state, debouncing)
  const blockRef = useRef<HTMLDivElement>(null)
  const {
    isDuplicate,
    isNormalizedCollision,
    collidingId,
    formConfig,
    initialData,
    hasSubmitted,
    handleAutoUpdate,
    handleSubmit,
  } = useInputRegistration({
    id,
    componentType: "Inputs",
    blockRef,
    boilerplateConfig: boilerplateConfigWithPrefilledVariables,
    validationError,
    extraError: inlineContentError,
    alwaysSubmitted: variant === "embedded",
    importedValues,
  })

  // For embedded variant, automatically submit when form is ready
  const hasTriggeredInitialSubmit = useRef(false)
  useEffect(() => {
    if (
      variant === "embedded" &&
      boilerplateConfig &&
      Object.keys(initialData).length > 0 &&
      !hasTriggeredInitialSubmit.current &&
      !hasSubmitted
    ) {
      hasTriggeredInitialSubmit.current = true
      void handleSubmit(initialData)
    }
  }, [variant, boilerplateConfig, hasSubmitted, initialData, handleSubmit])

  if (isDuplicate) {
    return (
      <DuplicateIdError
        id={id}
        isNormalizedCollision={isNormalizedCollision}
        collidingId={collidingId}
      />
    )
  }
  if (isLoading) {
    return <LoadingDisplay message="Loading configuration..." />
  }
  if (validationError) {
    return <ErrorDisplay error={validationError} issueId={id} />
  }
  if (inlineContentError) {
    return <ErrorDisplay error={inlineContentError} issueId={id} />
  }
  if (apiError) {
    return <ErrorDisplay error={apiError} />
  }
  if (declarationsError ?? bindingError) {
    return <ErrorDisplay error={(declarationsError ?? bindingError)!} />
  }

  return (
    <div ref={blockRef} data-testid={id}>
      <BoilerplateInputsForm
        id={id}
        blockType="Inputs"
        boilerplateConfig={formConfig}
        initialData={initialData}
        onAutoRender={handleAutoUpdate}
        onGenerate={handleSubmit}
        isGenerating={false}
        isAutoRendering={false}
        enableAutoRender={true}
        hasGeneratedSuccessfully={hasSubmitted}
        variant={variant}
        isInlineMode={true}
        defaults={defaults}
        auth={auth}
        importedValues={importedValues}
        importsFrom={importsFrom}
      />
    </div>
  )
}

Inputs.displayName = "Inputs"

export default Inputs
