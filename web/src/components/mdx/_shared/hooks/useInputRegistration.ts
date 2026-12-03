/**
 * Shared hook for input-collecting MDX blocks (Inputs).
 *
 * These blocks follow the same lifecycle — register a unique ID, fetch or
 * receive a BoilerplateConfig, render a form, and submit the collected values
 * back to the runbook context. This hook extracts that common lifecycle so each
 * block only needs to supply its specific config.
 */

import { useState, useEffect, useRef, useCallback, useMemo } from "react"
import type { RefObject } from "react"
import type { BoilerplateConfig } from "@/types/boilerplateConfig"
import type { AppError } from "@/types/error"
import type { BlockComponentType } from "@/contexts/ComponentIdRegistry"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useComponentIdRegistry } from "@/contexts/ComponentIdRegistry"
import { useErrorReporting } from "@/contexts/useErrorReporting"
import { savedFormValue } from "@/lib/sessionHistory"
import { untouchedValue } from "../lib/untouchedValue"
import { useFormHistory } from "./useFormHistory"

/**
 * Options accepted by {@link useInputRegistration}.
 */
interface UseInputRegistrationOptions {
  /** Unique component ID used for registration, error reporting, and form submission. */
  id: string
  /** Block type identifier (e.g. "Inputs") for the ID registry and error reports. */
  componentType: BlockComponentType
  /** The block's outermost element, for links to it from blocks waiting on it. */
  blockRef: RefObject<HTMLElement | null>
  /** Parsed variable definitions that drive form state; null while still loading. */
  boilerplateConfig: BoilerplateConfig | null
  /** Error from prop/config validation (reported to the global error banner). */
  validationError: AppError | null
  /** Additional error to report (e.g., inline content parsing failures in Inputs). */
  extraError?: AppError | null
  /**
   * The form has no Submit button and submits itself once it is ready (an
   * embedded Inputs), so the session's history has it as submitted throughout.
   */
  alwaysSubmitted: boolean
  /**
   * The values of the forms this one imports (`inputsId`), registered with its
   * own, as a Template does, so a block reading this form can resolve the
   * linked defaults that use them. The form's own values win a name both have.
   */
  importedValues?: Readonly<Record<string, unknown>>
}

interface UseInputRegistrationReturn {
  // Registry state
  isDuplicate: boolean
  isNormalizedCollision: boolean
  collidingId: string | undefined
  // Form state
  /** `boilerplateConfig` with each variable starting from what the session's history has for it. */
  formConfig: BoilerplateConfig | null
  initialData: Record<string, unknown>
  hasSubmitted: boolean
  // Form handlers
  handleAutoUpdate: (formData: Record<string, unknown>) => void
  handleSubmit: (formData: Record<string, unknown>) => Promise<void>
}

/**
 * Shared hook for input-collecting components (Inputs).
 *
 * Encapsulates the common lifecycle:
 * 1. Component ID registration and duplicate detection
 * 2. Error reporting to the global error banner
 * 3. Form state initialization from BoilerplateConfig
 * 4. Auto-update debouncing after first submit
 * 5. Form submission
 */
export function useInputRegistration({
  id,
  componentType,
  blockRef,
  boilerplateConfig,
  validationError,
  extraError,
  alwaysSubmitted,
  importedValues,
}: UseInputRegistrationOptions): UseInputRegistrationReturn {
  // 1. ID registry
  const { isDuplicate, isNormalizedCollision, collidingId } = useComponentIdRegistry(
    id,
    componentType,
    blockRef,
  )

  // 2. Error reporting
  const { reportError, clearError } = useErrorReporting()

  // 3. Form state. The form resumes from the session's history: the values it
  // was left with, and whether it had been submitted.
  const { saved, noteValues } = useFormHistory(id)
  const [formState, setFormState] = useState<BoilerplateConfig | null>(null)
  const [hasSubmitted, setHasSubmitted] = useState(saved?.submitted ?? false)
  const { registerInputs: registerOwn } = useRunbookContext()
  // What was last registered, so the imported values can be registered again with it when they change.
  const lastRegistered = useRef<
    { data: Record<string, unknown>; config: BoilerplateConfig } | undefined
  >(undefined)
  const registerInputs = useCallback(
    (blockId: string, data: Record<string, unknown>, config: BoilerplateConfig) => {
      lastRegistered.current = { data, config }
      registerOwn(blockId, { ...importedValues, ...data }, config)
    },
    [registerOwn, importedValues],
  )
  useEffect(() => {
    const last = lastRegistered.current
    if (last && importedValues) registerOwn(id, { ...importedValues, ...last.data }, last.config)
  }, [id, importedValues, registerOwn])

  const hasSetFormState = useRef(false)
  useEffect(() => {
    if (boilerplateConfig && !hasSetFormState.current) {
      setFormState(boilerplateConfig)
      hasSetFormState.current = true
    }
  }, [boilerplateConfig])

  const defaults = useMemo(() => {
    if (!formState) return {}
    return formState.variables.reduce(
      (acc, variable) => {
        // Same starting value as the form (see useFormState), since these are
        // registered before the user submits
        acc[variable.name] = variable.default ?? untouchedValue(variable)
        return acc
      },
      {} as Record<string, unknown>,
    )
  }, [formState])

  const initialData = useMemo(() => {
    if (saved === undefined || !formState) return defaults
    return Object.fromEntries(
      formState.variables.map((variable) => [
        variable.name,
        savedFormValue(saved, variable) ?? defaults[variable.name],
      ]),
    )
  }, [defaults, saved, formState])

  // The form takes its starting values from the variables' defaults (see
  // useFormState: `initialData` is still empty when the form mounts).
  const formConfig = useMemo(() => {
    if (!boilerplateConfig || saved === undefined) return boilerplateConfig
    return {
      ...boilerplateConfig,
      variables: boilerplateConfig.variables.map((variable) => {
        const value = savedFormValue(saved, variable)
        return value === undefined || value === null ? variable : { ...variable, default: value }
      }),
    }
  }, [boilerplateConfig, saved])

  // Register default values immediately so downstream components referencing
  // this block via inputsId can resolve template expressions before the user
  // explicitly submits. A form that was left submitted registers the values it
  // was left with. One that was not registers its defaults: what the user
  // typed and never submitted stays in the form.
  const hasRegisteredDefaults = useRef(false)
  useEffect(() => {
    if (
      boilerplateConfig &&
      Object.keys(initialData).length > 0 &&
      !hasRegisteredDefaults.current
    ) {
      hasRegisteredDefaults.current = true
      registerInputs(id, saved?.submitted ? initialData : defaults, boilerplateConfig)
    }
  }, [id, boilerplateConfig, initialData, defaults, saved, registerInputs])

  // 4. Error effect — report config/setup issues to the global banner.
  // apiError is intentionally omitted here; it is rendered inline by the component (e.g., ErrorDisplay).
  useEffect(() => {
    if (isDuplicate) {
      reportError({
        componentId: id,
        componentType,
        severity: "error",
        message: `Duplicate component ID: ${id}`,
      })
    } else if (validationError) {
      reportError({
        componentId: id,
        componentType,
        severity: "error",
        message: validationError.message,
      })
    } else if (extraError) {
      reportError({
        componentId: id,
        componentType,
        severity: "error",
        message: extraError.message,
      })
    } else {
      clearError(id)
    }
  }, [id, componentType, isDuplicate, validationError, extraError, reportError, clearError])

  // 5. Auto-update debouncing
  const autoUpdateTimerRef = useRef<NodeJS.Timeout | null>(null)

  const handleAutoUpdate = useCallback(
    (formData: Record<string, unknown>) => {
      noteValues(formData, alwaysSubmitted || hasSubmitted)
      if (!hasSubmitted) return

      if (autoUpdateTimerRef.current) {
        clearTimeout(autoUpdateTimerRef.current)
      }

      autoUpdateTimerRef.current = setTimeout(() => {
        if (boilerplateConfig) {
          registerInputs(id, formData, boilerplateConfig)
        }
      }, 200)
    },
    [id, hasSubmitted, alwaysSubmitted, boilerplateConfig, registerInputs, noteValues],
  )

  useEffect(() => {
    return () => {
      if (autoUpdateTimerRef.current) {
        clearTimeout(autoUpdateTimerRef.current)
      }
    }
  }, [])

  // 6. Submit handler
  const handleSubmit = useCallback(
    async (formData: Record<string, unknown>) => {
      if (boilerplateConfig) {
        registerInputs(id, formData, boilerplateConfig)
      }
      setHasSubmitted(true)
      noteValues(formData, true)
    },
    [id, boilerplateConfig, registerInputs, noteValues],
  )

  return {
    isDuplicate,
    isNormalizedCollision,
    collidingId,
    formConfig,
    initialData,
    hasSubmitted,
    handleAutoUpdate,
    handleSubmit,
  }
}
