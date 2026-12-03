import React, { useMemo, useState, useEffect, useContext } from "react"
import { ChevronDown, ChevronRight, RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { BoilerplateVariable } from "@/types/boilerplateVariable"
import type { BoilerplateConfig, Section } from "@/types/boilerplateConfig"
import { formatVariableLabel } from "../lib/formatVariableLabel"
import { FormControl } from "./FormControls"
import { DescriptionMarkdown } from "./InlineMarkdown"
import type { FieldLinks } from "./TemplateValue"
import { useFormState } from "../hooks/useFormState"
import { useFormValidation } from "../hooks/useFormValidation"
import { useResolvedTemplateValues } from "../hooks/useResolvedTemplateValues"
import { useOutputDependencyStatus } from "../hooks/useOutputDependencyStatus"
import { useOutputOptions, type OutputOptionsStatus } from "../hooks/useOutputOptions"
import { useEnteredValues } from "../hooks/useEnteredValues"
import { containsTemplateValue, isTemplateValue } from "../lib/templateValue"
import { untouchedValue } from "../lib/untouchedValue"
import {
  describeShowWhen,
  emptyValue,
  hiddenVariables,
  showWhenProblems,
  withHiddenDefaults,
} from "../lib/showWhen"
import { InstructionModeContext } from "@/contexts/InstructionModeContext.types"
import { markKeystroke } from "@/lib/renderPerf"
import { FormStatus } from "./FormStatus"
import { UnmetDependenciesWarning } from "./UnmetDependenciesWarning"
import { BlockIdLabel } from "./BlockIdLabel"
import { BlockLink } from "./BlockLink"
import { ProgressStep } from "./ProgressStep"
import type { BlockOutput } from "@/lib/templateUtils"
import { ErrorReportingContext, issueAnchor } from "@/contexts/ErrorReportingContext.types"
import { useSensitiveInputNames } from "@/contexts/useRunbook"
import type { Definitions, InputLookups } from "../../../../../../src/domain/lookups/types"
import { LookupEngineContext, useLookupEngine } from "../hooks/useLookupEngine"
import { Prefill } from "./lookups/Prefill"
import { ShortcutButton } from "./lookups/ShortcutButton"
import { SuggestInput } from "./lookups/SuggestInput"
import { useAgentBlock } from "@/contexts/useAgentBridge"
import { validateVariableValue } from "../lib/validators"
import { optionMembershipError } from "../../../../../../src/domain/boilerplate/options"

const NO_VARIABLES: BoilerplateVariable[] = []
const NO_IDS: string[] = []
const NO_VALUES: Record<string, unknown> = {}
const NO_BINDING: Readonly<Record<string, string>> = {}
const NO_DEFINITIONS: Definitions = { groups: {}, lookups: {}, checks: {} }

/** A string or number value as a text control shows it; anything else shows as empty. */
const asText = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" ? String(value) : ""

const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : [])

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length)

const quoted = (blockIds: string[]) => blockIds.map((blockId) => `"${blockId}"`).join(", ")

/**
 * The error on a field whose value uses outputs of blocks that aren't on the
 * page. A locked field can't take another value, so it isn't asked for one.
 */
function missingBlockMessage(blockIds: string[], locked: boolean): string {
  const message =
    blockIds.length === 1
      ? `Uses an output of block ${quoted(blockIds)}, but no block on this page has that id, so it can't be filled in.`
      : `Uses outputs of blocks ${quoted(blockIds)}, but no blocks on this page have those ids, so it can't be filled in.`
  return locked ? message : `${message} Enter a value instead.`
}

/** The error on a field whose options come from an output of a block that isn't on the page. */
function missingOptionsBlockMessage(blockIds: string[]): string {
  return `Its options come from an output of block ${quoted(blockIds)}, but no block on this page has that id.`
}

/** The page-level report of a form's fields that use outputs of blocks that aren't on the page. */
function missingBlocksReport(missingByField: Record<string, string[]>): string | undefined {
  const sentences = Object.entries(missingByField).map(([name, blockIds]) =>
    blockIds.length === 1
      ? `${formatVariableLabel(name)} uses an output of block ${quoted(blockIds)}, which isn't on this page.`
      : `${formatVariableLabel(name)} uses outputs of blocks ${quoted(blockIds)}, which aren't on this page.`,
  )
  return sentences.length > 0 ? sentences.join(" ") : undefined
}

/**
 * Main form component for rendering a webform to initialize boilerplate variables
 *
 * This component renders a form with appropriate input controls based on the
 * boilerplate variable types. It handles form state, validation, and submission.
 * Variables can be grouped into sections using the x-section YAML property,
 * which x-sections can fold. An x-locked variable is shown read-only, and an
 * x-hidden one isn't shown at all unless it has an error. A variable with
 * x-show-when shows only while its conditions hold; while hidden it isn't
 * validated, and the values the form reports have its default.
 *
 * @param props - Form configuration object containing:
 *   - `id`: Unique identifier for the form
 *   - `boilerplateConfig`: Variable definitions and types to render
 *   - `initialData`: Optional pre-filled values for form fields
 *   - `onFormChange`: Optional callback when form data changes
 *   - `onSubmit`: Optional callback when form is submitted
 *   - `submitButtonText`: Text for the submit button (default: 'Generate')
 *   - `showSubmitButton`: Whether to show submit button (default: true)
 *   - `isGenerating`: Whether form is in loading state (default: false)
 *   - `hasGeneratedSuccessfully`: Whether the parent has generated successfully (default: false).
 *     Controlled by the parent: the Generate button stays until this is true.
 *   - `hasRenderError`: Whether the parent's latest render failed (default: false)
 * @returns JSX element representing the form
 */
interface BoilerplateInputsFormProps {
  id: string
  /** The kind of block the form belongs to, as the page-level error report names it. */
  blockType: "Inputs" | "Template"
  boilerplateConfig: BoilerplateConfig | null
  initialData?: Record<string, unknown>
  onFormChange?: (formData: Record<string, unknown>) => void
  onAutoRender?: (formData: Record<string, unknown>) => void
  onGenerate?: (formData: Record<string, unknown>) => void
  submitButtonText?: string
  showSubmitButton?: boolean
  isGenerating?: boolean
  isAutoRendering?: boolean
  enableAutoRender?: boolean
  hasGeneratedSuccessfully?: boolean
  /** Whether the parent's latest render failed. Blocks the success styling while set. */
  hasRenderError?: boolean
  variant?: "standard" | "embedded"
  /** When true, uses inline YAML mode which updates variables instead of generating files */
  isInlineMode?: boolean
  /**
   * Set of "shared" variable names - variables that exist in BOTH imported sources AND this form.
   * These are displayed as read-only and stay live-synced to imported values.
   */
  sharedVarNames?: Set<string>
  /** Live values for shared variables - these sync in real-time from imported sources */
  liveVarValues?: Record<string, unknown>
  /** Unmet output dependencies - shows warning and disables Generate button */
  unmetOutputDependencies?: BlockOutput[]
  /**
   * Values the block imports through `inputsId`. A linked default can use
   * them; the form's own values win, as they do in a render. Only used to
   * work out what linked values come to.
   */
  importedValues?: Record<string, unknown>
  /**
   * What each field resets to: the runbook's value for it. Without it, each
   * variable's default in `boilerplateConfig`, or what its control shows
   * without one. A block whose config starts from the values it saved passes
   * the runbook's own.
   */
  defaults?: Record<string, unknown>
  /**
   * Binds each lookup group the form's boilerplate.yml uses to an auth block
   * by id, such as `{ google: "workspace" }`.
   */
  auth?: Readonly<Record<string, string>>
  /** The blocks a Template imports values from (its inputsId), for AI agents' form review. */
  importsFrom?: string[]
}

/**
 * Renders a single variable field with label, input control, description, and validation error
 */
interface VariableFieldProps {
  id: string
  variable: BoilerplateVariable
  /** What the field shows: its value, or its linked value when values were entered for its chips. */
  value: unknown
  /** What a template value comes to right now, if known. */
  resolvedValue?: unknown
  error?: string | undefined
  onChange: (value: unknown) => void
  onBlur?: (() => void) | undefined
  /**
   * Why the field can't be changed here, when it can't: its value comes from
   * the block it's imported from ("inherited"), or the template locks it.
   */
  readOnly?: "inherited" | "locked" | undefined
  /** What its chips link to, and the values entered in their place. */
  links: FieldLinks
  /** Puts the runbook's value back. Undefined while the field has it, or can't be changed. */
  onReset?: (() => void) | undefined
  /** The lookups that suggest the field's values, or set it from a button. */
  lookups?: InputLookups | undefined
  /** The blocks whose output the field's options come from, while they haven't produced it. */
  optionsWaitingFor?: string[] | undefined
  /** When the field shows, in words (instruction mode states its x-show-when) */
  condition?: string | undefined
}

const VariableField: React.FC<VariableFieldProps> = ({
  id,
  variable,
  value,
  resolvedValue,
  error,
  onChange,
  onBlur,
  readOnly,
  links,
  onReset,
  lookups,
  optionsWaitingFor,
  condition,
}) => {
  const isBooleanType = variable.type === "bool"
  const disabled = readOnly !== undefined
  const label = formatVariableLabel(variable.name)

  return (
    <div className="space-y-1" data-testid={`field-${variable.name}`}>
      <div
        className={
          isBooleanType
            ? "flex flex-row-reverse flex-wrap items-center justify-end gap-x-2 gap-y-1"
            : "contents space-y-1"
        }
      >
        <div className="flex items-center gap-2">
          <label
            htmlFor={`${id}-${variable.name}`}
            className={`${isBooleanType ? "cursor-pointer" : "block"} text-md font-medium ${disabled ? "text-muted-foreground" : "text-foreground"}`}
          >
            {label}
            {variable.required && !disabled && (
              <span className="text-muted-foreground ml-1">*</span>
            )}
            {readOnly && (
              <span className="text-muted-foreground ml-2 text-sm font-normal">({readOnly})</span>
            )}
          </label>
          {onReset && (
            <button
              type="button"
              onClick={onReset}
              aria-label={`Reset ${label} to its default`}
              title="Reset to the default value"
              className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RotateCcw className="size-3" aria-hidden="true" />
              Reset
            </button>
          )}
        </div>

        {optionsWaitingFor ? (
          <p
            className="text-sm text-warning-foreground"
            data-testid={`options-waiting-${variable.name}`}
          >
            Waiting for{" "}
            {optionsWaitingFor.map((blockId, i) => (
              <React.Fragment key={blockId}>
                {i > 0 && ", "}
                <BlockLink blockId={blockId} />
              </React.Fragment>
            ))}{" "}
            to run. The options come from its output.
          </p>
        ) : lookups?.lookup && !disabled && !containsTemplateValue(value) ? (
          variable.type === "list" ? (
            <SuggestInput
              id={`${id}-${variable.name}`}
              multiple
              lookup={lookups.lookup}
              value={asStrings(value)}
              onChange={onChange}
              onBlur={onBlur}
              error={error}
              placeholder="Type to search, or enter a value"
            />
          ) : (
            <SuggestInput
              id={`${id}-${variable.name}`}
              lookup={lookups.lookup}
              value={asText(value)}
              onChange={onChange}
              onBlur={onBlur}
              error={error}
              placeholder="Type to search"
            />
          )
        ) : (
          <FormControl
            variable={variable}
            value={value}
            resolvedValue={resolvedValue}
            error={error}
            onChange={disabled ? () => {} : onChange}
            onBlur={onBlur}
            id={id}
            disabled={disabled}
            readOnlyLabel={readOnly}
            links={links}
          />
        )}

        {lookups?.shortcut && !disabled && (
          <ShortcutButton
            shortcut={lookups.shortcut}
            current={variable.type === "list" ? asStrings(value) : [asText(value)]}
            onAdd={(added) =>
              onChange(variable.type === "list" ? [...asStrings(value), added] : added)
            }
          />
        )}

        {variable.description && (
          <DescriptionMarkdown className={isBooleanType ? "w-full" : ""}>
            {variable.description}
          </DescriptionMarkdown>
        )}

        {condition && (
          <p className={`text-sm text-muted-foreground italic ${isBooleanType ? "w-full" : ""}`}>
            {condition}
          </p>
        )}

        {/* The block an inherited field is imported from shows its error */}
        {error && readOnly !== "inherited" && (
          <p className={`text-sm text-destructive ${isBooleanType ? "w-full" : ""}`}>{error}</p>
        )}
      </div>
    </div>
  )
}

export const BoilerplateInputsForm: React.FC<BoilerplateInputsFormProps> = ({
  id,
  blockType,
  boilerplateConfig,
  initialData = {},
  onFormChange,
  onAutoRender,
  onGenerate,
  submitButtonText,
  showSubmitButton = true,
  isGenerating = false,
  isAutoRendering = false,
  enableAutoRender = true,
  hasGeneratedSuccessfully = false,
  hasRenderError = false,
  variant = "standard",
  isInlineMode = false,
  sharedVarNames = new Set(),
  liveVarValues = {},
  unmetOutputDependencies = [],
  importedValues = NO_VALUES,
  defaults,
  importsFrom = NO_IDS,
  auth = NO_BINDING,
}) => {
  // Default button text depends on mode
  const effectiveButtonText = submitButtonText ?? (isInlineMode ? "Submit" : "Generate")

  // Whether the form has been generated at least once. Controlled by the parent,
  // which only knows after the render (or submit) has actually succeeded.
  const hasGenerated = hasGeneratedSuccessfully
  // Track whether submit was attempted (to show validation error summary near button)
  const [submitAttempted, setSubmitAttempted] = useState(false)

  // Options that come from a block's output, read from it now. Validation
  // and the controls use these; form state keeps the config as written.
  const outputOptions = useOutputOptions(boilerplateConfig?.variables ?? NO_VARIABLES)
  const optionsConfig = useMemo(
    () => boilerplateConfig && { ...boilerplateConfig, variables: outputOptions.variables },
    [boilerplateConfig, outputOptions.variables],
  )

  const allVariables = boilerplateConfig?.variables ?? NO_VARIABLES

  // What a field resets to (see the `defaults` prop)
  const defaultValue = (variable: BoilerplateVariable): unknown =>
    defaults?.[variable.name] ?? variable.default ?? untouchedValue(variable)

  // What a field x-show-when hides comes to: an imported field the value it
  // imports, any other its default, or an empty value without one. Never
  // what was entered before it hid.
  const hiddenValue = (variable: BoilerplateVariable): unknown =>
    sharedVarNames.has(variable.name) && liveVarValues[variable.name] !== undefined
      ? liveVarValues[variable.name]
      : (defaultValue(variable) ?? emptyValue(variable))

  // The values the form reports: its own, with each hidden field's replaced.
  // The form keeps what was entered, so a field that shows again has it back.
  const reported = (data: Record<string, unknown>): Record<string, unknown> =>
    withHiddenDefaults(
      allVariables,
      data,
      hiddenVariables(allVariables, data, hiddenValue),
      hiddenValue,
    )

  // Always call onAutoRender so that variables are published to context
  // This allows Command/Check components to react to empty/invalid values
  // Each consumer (Inputs, Template) handles its own logic appropriately

  // Use custom hooks for state management
  const { formData, updateField, updateFields } = useFormState(
    boilerplateConfig,
    initialData,
    onFormChange && ((data) => onFormChange(reported(data))),
    onAutoRender && ((data) => onAutoRender(reported(data))),
    enableAutoRender,
  )

  // The fields x-show-when hides right now. They aren't validated or shown.
  const hidden = hiddenVariables(allVariables, formData, hiddenValue)

  const { visibleErrors, validateForm, validateField, isFormValid, markFieldTouched } =
    useFormValidation(optionsConfig, hidden)

  // The form's lookups, sent through the auth blocks `auth` binds their groups to
  const lookups = boilerplateConfig?.lookups
  // A request reads the form's values, over those it imports.
  const engine = useLookupEngine(lookups?.definitions ?? NO_DEFINITIONS, auth, {
    ...importedValues,
    ...formData,
  })

  // What each linked (template) value comes to, shown in place of its tokens
  const resolvedValues = useResolvedTemplateValues(
    formData,
    boilerplateConfig?.variables ?? NO_VARIABLES,
    importedValues,
  )

  // A value that uses an output of a block that isn't on the page can never be
  // filled in, so someone has to replace it (for a locked field, the runbook's
  // author). Its field shows the error from the start, not once touched, and
  // the form stays invalid (and red) until then. An inherited field is left to
  // the block it comes from, which shows it.
  const outputStatus = useOutputDependencyStatus()
  const missingByField: Record<string, string[]> = {}
  const missingBlockErrors: Record<string, string> = {}
  for (const variable of allVariables) {
    if (sharedVarNames.has(variable.name) || hidden.has(variable.name)) continue
    const { missing } = outputStatus(formData[variable.name])
    if (missing.length === 0) continue
    missingByField[variable.name] = missing
    missingBlockErrors[variable.name] = missingBlockMessage(missing, variable.locked === true)
  }

  // A field whose options come from an output waits for its block, shows an
  // output that isn't a list of options as its error, and once it has the
  // options, a value that isn't one of them (a default, say) from the start.
  // An inherited field is left to the block it comes from.
  const optionsWaiting: Record<string, string[]> = {}
  const optionErrors: Record<string, string> = {}
  for (const variable of outputOptions.variables) {
    const status: OutputOptionsStatus | undefined = outputOptions.status[variable.name]
    // A field x-show-when hides isn't asked for, so its options can't hold the form up either
    if (!status || sharedVarNames.has(variable.name) || hidden.has(variable.name)) continue
    if (status.kind === "waiting") optionsWaiting[variable.name] = status.waitingFor
    else if (status.kind === "missing") {
      missingByField[variable.name] = [...(missingByField[variable.name] ?? []), ...status.missing]
      missingBlockErrors[variable.name] ??= missingOptionsBlockMessage(status.missing)
    } else if (status.kind === "error") optionErrors[variable.name] = status.message
    else {
      const error = optionMembershipError(variable, formData[variable.name])
      if (error) optionErrors[variable.name] = error
    }
  }
  const hasOptionProblems =
    Object.keys(optionsWaiting).length > 0 || Object.keys(optionErrors).length > 0

  const hasMissingBlocks = Object.keys(missingBlockErrors).length > 0
  // A hidden field keeps no error from before it hid
  const shownErrors = Object.fromEntries(
    Object.entries({ ...visibleErrors, ...optionErrors, ...missingBlockErrors }).filter(
      ([name]) => !hidden.has(name),
    ),
  )

  // It's a mistake in the runbook, so the page-level error report counts it
  // too. Under its own key: the block reports (and clears) its own errors
  // under its id. Optional, as the form can render without the provider.
  const errorReporting = useContext(ErrorReportingContext)
  const reportError = errorReporting?.reportError
  const clearError = errorReporting?.clearError
  const missingReport = missingBlocksReport(missingByField)
  const missingBlocksIssueId = `${id}:missing-output-blocks`
  useEffect(() => {
    if (!reportError || !clearError || !missingReport) return
    reportError({
      componentId: missingBlocksIssueId,
      componentType: blockType,
      severity: "error",
      message: missingReport,
    })
    return () => clearError(missingBlocksIssueId)
  }, [missingBlocksIssueId, blockType, missingReport, reportError, clearError])

  // Mistakes in the x-show-when conditions, such as one on a variable the
  // form doesn't have, are mistakes in the runbook too
  const showWhenReport = showWhenProblems(allVariables).join(" ") || undefined
  const showWhenIssueId = `${id}:show-when`
  useEffect(() => {
    if (!reportError || !clearError || !showWhenReport) return
    reportError({
      componentId: showWhenIssueId,
      componentType: blockType,
      severity: "error",
      message: showWhenReport,
    })
    return () => clearError(showWhenIssueId)
  }, [showWhenIssueId, blockType, showWhenReport, reportError, clearError])

  // Instruction mode states when a conditional field shows. Optional, as the
  // form can render without the provider.
  const instructionMode = useContext(InstructionModeContext)?.enabled === true

  // Sync live variable values when they change (for shared variables)
  // Shared variables are read-only in the form and stay live-synced to imported values
  useEffect(() => {
    if (!sharedVarNames || sharedVarNames.size === 0) return
    if (Object.keys(formData).length === 0) return // Wait for form to initialize

    // Build updates only for variables that have actually changed
    const updates: Record<string, unknown> = {}
    for (const varName of sharedVarNames) {
      const liveValue = liveVarValues[varName]
      if (liveValue !== undefined && formData[varName] !== liveValue) {
        updates[varName] = liveValue
      }
    }

    // Apply updates if there are any
    if (Object.keys(updates).length > 0) {
      updateFields(updates)
    }
  }, [sharedVarNames, liveVarValues, formData, updateFields])

  // Create a map of variable name to variable for quick lookup, with the
  // options read from outputs
  const variablesByName = useMemo(
    () => new Map(outputOptions.variables.map((v) => [v.name, v])),
    [outputOptions.variables],
  )

  // The form's sections, in order. A config without any (one built in code)
  // shows its variables as one unnamed section.
  const sections: Section[] =
    boilerplateConfig?.sections && boilerplateConfig.sections.length > 0
      ? boilerplateConfig.sections
      : [{ name: "", variables: (boilerplateConfig?.variables ?? NO_VARIABLES).map((v) => v.name) }]

  // An x-hidden field stays out of the form unless it has an error to show:
  // the form never fails on something nobody can see. It shows locked, as it
  // is. One x-show-when hides isn't asked for, so has no error to show.
  const shownVariables = (section: Section): BoilerplateVariable[] =>
    section.variables.flatMap((name) => {
      const variable = variablesByName.get(name)
      return variable && !hidden.has(name) && (!variable.hidden || shownErrors[name] !== undefined)
        ? [variable]
        : []
    })

  // The collapsed sections that are open. One with an error opens, and stays
  // open once the error is fixed rather than folding away mid-edit.
  const [openSections, setOpenSections] = useState<ReadonlySet<string>>(() => new Set())
  const sectionsWithErrors = sections.filter(
    (section) =>
      section.collapsed && shownVariables(section).some((v) => shownErrors[v.name] !== undefined),
  )
  if (sectionsWithErrors.some((section) => !openSections.has(section.name))) {
    setOpenSections(new Set([...openSections, ...sectionsWithErrors.map((s) => s.name)]))
  }
  const toggleSection = (name: string) => {
    setOpenSections((prev) => {
      const next = new Set(prev)
      if (!next.delete(name)) next.add(name)
      return next
    })
  }

  /**
   * Handles form input changes
   * @param variableName - Name of the variable being changed
   * @param value - New value for the variable
   */
  const handleInputChange = (variableName: string, value: unknown) => {
    markKeystroke()
    updateField(variableName, value)
    // Validate the field on change if it's already been touched
    validateField(variableName, value)
  }

  /**
   * Handles field blur - marks field as touched and validates it
   * @param variableName - Name of the variable that lost focus
   */
  const handleFieldBlur = (variableName: string) => {
    markFieldTouched(variableName)
    validateField(variableName, formData[variableName])
  }

  /**
   * Handles form submission with validation
   * @param e - Form submission event
   */
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()

    if (!validateForm(formData) || hasMissingBlocks || hasOptionProblems) {
      setSubmitAttempted(true)
      return
    }

    // The parent reports success via hasGeneratedSuccessfully; until then the
    // Generate button stays so a failed render can be retried.
    setSubmitAttempted(false)

    if (onGenerate) {
      onGenerate(reported(formData))
    }
  }

  // The values entered in place of the chips of linked values
  const enteredValues = useEnteredValues(id, formData, handleInputChange)

  // What a chip linked to a variable shows: the variable's value, or what it
  // comes to when it is a template. Never a sensitive one's.
  const sensitiveElsewhere = useSensitiveInputNames()
  const isSensitive = (name: string) =>
    sensitiveElsewhere.has(name) || variablesByName.get(name)?.sensitive === true

  // What an AI agent sees of this form and does to it, through the app's MCP
  // server: set_inputs types into the fields, and run_block on a Template is
  // its Generate button.
  const agentReadOnly = (variable: BoilerplateVariable): boolean =>
    sharedVarNames.has(variable.name) || variable.locked === true
  const agentBlockedBy = (): string[] => [
    ...unmetOutputDependencies.map(
      (dep) => `Waiting for outputs of "${dep.blockId}": ${dep.outputNames.join(", ")}`,
    ),
    ...Object.entries(missingBlockErrors).map(([name, message]) => `${name}: ${message}`),
    ...Object.entries(optionsWaiting).map(
      ([name, ids]) => `${name}: waiting for the options from ${ids.join(", ")}`,
    ),
  ]
  // The errors `data` would have: computed from `data` alone (which fields
  // it hides, which values an output's options rule out), never from the
  // values the form holds now
  const agentErrors = (data: Record<string, unknown>): Record<string, string> => {
    const errors: Record<string, string> = {}
    const hiddenInData = hiddenVariables(allVariables, data, hiddenValue)
    for (const variable of outputOptions.variables) {
      if (hiddenInData.has(variable.name) || sharedVarNames.has(variable.name)) continue
      const status = outputOptions.status[variable.name]
      const optionError =
        status?.kind === "error"
          ? status.message
          : status === undefined || status.kind === "resolved"
            ? optionMembershipError(variable, data[variable.name])
            : undefined
      const error =
        validateVariableValue(variable, data[variable.name], formatVariableLabel(variable.name)) ??
        optionError ??
        missingBlockErrors[variable.name]
      if (error) errors[variable.name] = error
    }
    return errors
  }
  // What a linked value comes to, as its chip shows it, and what in it can't
  // be worked out yet. Nothing for a plain value.
  const agentResolution = (name: string, value: unknown, sensitive: boolean) => {
    if (!containsTemplateValue(value)) return {}
    const { waitingFor, missing } = outputStatus(value)
    const unresolved = [
      ...waitingFor.map((blockId) => `waiting for an output of block "${blockId}"`),
      ...missing.map((blockId) => `no block "${blockId}" on the page`),
    ]
    // A result that still holds a template didn't resolve, as the chip treats it
    const known = name in resolvedValues && !containsTemplateValue(resolvedValues[name])
    if (!known && unresolved.length === 0) unresolved.push("not resolved yet")
    return {
      ...(known ? { resolvedValue: sensitive ? "<redacted>" : resolvedValues[name] } : {}),
      ...(unresolved.length > 0 ? { unresolved } : {}),
    }
  }
  useAgentBlock(id, {
    type: blockType,
    status: () =>
      isGenerating
        ? "running"
        : hasGenerated
          ? blockType === "Inputs"
            ? "submitted"
            : "generated"
          : "pending",
    blockedBy: agentBlockedBy,
    detail: () => {
      const errors = agentErrors(formData)
      return {
        inputs: allVariables
          .filter((variable) => !hidden.has(variable.name))
          .map((variable) => {
            const shown = variablesByName.get(variable.name) ?? variable
            const value = formData[variable.name]
            // Sensitive here or in any block that shares the field
            const sensitive = isSensitive(variable.name)
            return {
              name: variable.name,
              type: variable.type,
              description: variable.description || undefined,
              required: variable.validations?.some((rule) => rule.type === "required") || undefined,
              sensitive: sensitive || undefined,
              options: shown.options,
              value: sensitive && value !== undefined && value !== "" ? "<redacted>" : value,
              default: sensitive ? undefined : defaultValue(variable),
              validations:
                variable.validations && variable.validations.length > 0
                  ? variable.validations.map((rule) => ({ type: rule.type, args: rule.args }))
                  : undefined,
              readOnly: agentReadOnly(variable) || undefined,
              error: errors[variable.name],
              ...agentResolution(variable.name, value, sensitive),
            }
          }),
      }
    },
    readsForms: () => importsFrom,
    setInputs: (values) => {
      const accepted: Record<string, unknown> = {}
      const rejected: Record<string, string> = {}
      for (const [name, value] of Object.entries(values)) {
        const variable = allVariables.find((v) => v.name === name)
        if (!variable) rejected[name] = "The form has no such field"
        else if (agentReadOnly(variable)) rejected[name] = "The field is read-only"
        else accepted[name] = value
      }
      updateFields(accepted)
      for (const [name, value] of Object.entries(accepted)) {
        markFieldTouched(name)
        validateField(name, value)
      }
      return { errors: agentErrors({ ...formData, ...accepted }), rejected }
    },
    ...(onGenerate && showSubmitButton
      ? {
          // Submitting an Inputs form only shares its values; a Template writes files
          runIsAction: blockType === "Template",
          run: () => {
            const blocked = agentBlockedBy()
            const errors = agentErrors(formData)
            if (isGenerating) return { started: false, reason: "Already generating" }
            if (blocked.length > 0 || Object.keys(errors).length > 0) {
              validateForm(formData)
              setSubmitAttempted(true)
              return {
                started: false,
                reason: [
                  ...blocked,
                  ...Object.entries(errors).map(([name, error]) => `${name}: ${error}`),
                ].join("; "),
              }
            }
            onGenerate(reported(formData))
            return { started: true }
          },
        }
      : {}),
  })

  const variableValue = (name: string): string | undefined => {
    if (isSensitive(name)) return undefined
    const variable = variablesByName.get(name)
    const value =
      variable && hidden.has(name)
        ? hiddenValue(variable)
        : Object.hasOwn(formData, name)
          ? formData[name]
          : importedValues[name]
    const known = containsTemplateValue(value) ? resolvedValues[name] : value
    if (typeof known === "string") return isTemplateValue(known) ? undefined : known
    return typeof known === "number" || typeof known === "boolean" ? String(known) : undefined
  }

  /**
   * Renders a variable's field
   */
  const renderField = (variable: BoilerplateVariable) => {
    const readOnly = sharedVarNames.has(variable.name)
      ? "inherited"
      : variable.locked
        ? "locked"
        : undefined
    // Once the form has its values. A value entered for a chip changes it too;
    // emptying a field without a default doesn't.
    const changed =
      Object.hasOwn(formData, variable.name) &&
      JSON.stringify(formData[variable.name] ?? "") !== JSON.stringify(defaultValue(variable) ?? "")
    return (
      <VariableField
        key={variable.name}
        id={id}
        variable={variable}
        value={enteredValues.shown(variable.name)}
        resolvedValue={resolvedValues[variable.name]}
        error={shownErrors[variable.name]}
        onChange={(value) => enteredValues.change(variable.name, value)}
        onBlur={() => handleFieldBlur(variable.name)}
        readOnly={readOnly}
        links={{
          variableValue,
          isSensitive,
          entered: enteredValues.entered(variable.name),
          enter: (key, value) => enteredValues.enter(variable.name, key, value),
          reset: (key) => enteredValues.reset(variable.name, key),
        }}
        optionsWaitingFor={optionsWaiting[variable.name]}
        lookups={lookups?.inputs[variable.name]}
        onReset={
          readOnly === undefined && changed
            ? () => enteredValues.replace(variable.name, defaultValue(variable))
            : undefined
        }
        condition={
          instructionMode && variable.showWhen ? describeShowWhen(variable.showWhen) : undefined
        }
      />
    )
  }

  /**
   * Renders a section's fields under its heading, which folds a collapsed section
   */
  const renderSection = (section: Section) => {
    const variables = shownVariables(section)
    if (variables.length === 0) return null

    // For unnamed section (empty string), don't render a header
    if (section.name === "") {
      return (
        <div key="__unsectioned__" className="space-y-5">
          {variables.map(renderField)}
        </div>
      )
    }

    const headingClasses = "text-lg font-semibold text-foreground pt-5 pb-1 border-b border-border"
    const fields = <div className="space-y-5">{variables.map(renderField)}</div>
    if (!section.collapsed) {
      return (
        <div key={section.name} className="space-y-4">
          <h3 className={headingClasses}>{section.name}</h3>
          {fields}
        </div>
      )
    }

    const open = openSections.has(section.name)
    return (
      <div key={section.name} className="space-y-4">
        <h3 className={headingClasses}>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => toggleSection(section.name)}
            className="flex w-full items-center gap-1.5 text-left cursor-pointer"
          >
            {open ? (
              <ChevronDown className="size-4 text-muted-foreground" />
            ) : (
              <ChevronRight className="size-4 text-muted-foreground" />
            )}
            {section.name}
          </button>
        </h3>
        {open && fields}
      </div>
    )
  }

  const shouldShowSubmitButton = variant !== "embedded" && showSubmitButton

  // Check if form is currently valid (for FormStatus)
  const formIsValid = isFormValid(formData) && !hasMissingBlocks && !hasOptionProblems

  // Once the form has generated successfully, highlight the block green to
  // match the success styling of run-based blocks (Command, Check, etc.).
  // Only applies to the standard variant, and reverts to neutral if the form
  // later becomes invalid or the latest render failed.
  const showSuccess = variant === "standard" && hasGenerated && formIsValid && !hasRenderError

  // Container classes by variant and state: red while a field uses a block
  // that isn't on the page, green once generated successfully
  const containerClasses =
    variant === "embedded"
      ? "runbook-block bg-transparent relative"
      : `runbook-block p-6 border rounded-lg shadow-sm mb-4 relative ${
          hasMissingBlocks
            ? "bg-destructive-muted border-destructive/30"
            : showSuccess
              ? "bg-success-muted border-success/30"
              : "bg-muted border-border"
        }`

  return (
    <LookupEngineContext.Provider value={engine}>
      <div
        // The form shows these errors as a whole: on the fields, and in its
        // color, or (for the x-show-when ones) not at all
        {...issueAnchor(missingReport && missingBlocksIssueId, showWhenReport && showWhenIssueId)}
        className={containerClasses}
      >
        {/* A form with its own Generate or Submit button is a step of the
          runbook, done while it shows its success styling */}
        {shouldShowSubmitButton && <ProgressStep done={showSuccess} />}

        {/* ID label in top-right corner for standard variant */}
        {variant === "standard" && (
          <div className="absolute top-2 right-3">
            <BlockIdLabel id={id} size="large" />
          </div>
        )}

        {Object.entries(lookups?.inputs ?? {}).map(([name, uses]) => {
          const variable = variablesByName.get(name)
          // A locked or hidden field takes its prefill too: the sign-in, not
          // the person, gives it its value.
          if (!uses.prefill || !variable || sharedVarNames.has(name)) return null
          if (hidden.has(name)) return null
          return (
            <Prefill
              key={name}
              prefill={uses.prefill}
              empty={isEmpty(formData[name])}
              onFill={(value) => handleInputChange(name, value)}
            />
          )
        })}
        <form onSubmit={handleSubmit} className="space-y-6">
          <div className="space-y-5">{sections.map(renderSection)}</div>

          {shouldShowSubmitButton && (
            <div className="pt-4 border-t border-border">
              {!hasGenerated ? (
                // Until the parent reports a successful generation: show the Generate button
                <>
                  <Button
                    type="submit"
                    variant="default"
                    disabled={
                      isGenerating ||
                      isAutoRendering ||
                      unmetOutputDependencies.length > 0 ||
                      Object.keys(optionsWaiting).length > 0
                    }
                  >
                    {effectiveButtonText}
                  </Button>
                  {/* Show validation error summary near the button after a failed submit */}
                  {submitAttempted && Object.keys(shownErrors).length > 0 && (
                    <p className="mt-3 text-sm text-destructive">
                      {Object.keys(shownErrors).length === 1 ? (
                        <>
                          There is <strong>1 validation error</strong> above. Please fix it before
                          generating.
                        </>
                      ) : (
                        <>
                          There are{" "}
                          <strong>{Object.keys(shownErrors).length} validation errors</strong>{" "}
                          above. Please fix them before generating.
                        </>
                      )}
                    </p>
                  )}
                  {/* Show warning for unmet output dependencies below the button */}
                  {unmetOutputDependencies.length > 0 && (
                    <div className="mt-3 -mb-3">
                      <UnmetDependenciesWarning
                        blockType="template"
                        unmetInputDeps={[]}
                        unmetOutputDeps={unmetOutputDependencies}
                      />
                    </div>
                  )}
                </>
              ) : (
                // After first generation: show FormStatus instead of button
                <FormStatus
                  isValid={formIsValid}
                  isUpdating={isAutoRendering}
                  isInlineMode={isInlineMode}
                  hasRenderError={hasRenderError}
                />
              )}
            </div>
          )}
        </form>
      </div>
    </LookupEngineContext.Provider>
  )
}
