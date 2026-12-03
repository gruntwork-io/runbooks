import { useEffect, useRef } from "react"
import {
  extractTemplateDependenciesFromString,
  requireAllOutputs,
} from "@/lib/extractTemplateDependencies"
import { useAllOutputs } from "@/contexts/useRunbook"
import { referencesSensitiveOutput, resolveTemplateReferences } from "@/lib/templateUtils"
import type { TfModuleVariable } from "../../../../../../src/domain/tf-module/types"
import { useTemplateDependencies } from "../../_shared/hooks/useTemplateDependencies"
import { prefilledValue } from "../lib"

interface PrefilledVariableProps {
  variable: TfModuleVariable
  /** A literal value, or a string template over other blocks' outputs. */
  value: unknown
  /** What the input holds now. */
  current: unknown
  /** Whether the input holds only its starting value, so filling it overwrites nothing. */
  fillable: boolean
  /** What the input would hold if filled with the value, in the form's own shape. */
  held: (value: unknown) => unknown
  /** Puts a held value in the input. */
  onFill: (held: unknown) => void
}

/**
 * Fills an input with a value the runbook gives it through the block's
 * `prefilledVariables` prop, such as `{{ .outputs.apply_group.email }}`, once
 * every output the value reads exists. It fills each value it resolves to
 * once, so an input the user clears stays clear until the outputs give
 * another value, as after applying a step again. A new value replaces the
 * last one it filled, but never what the user typed. When it mounts on an
 * input that already holds the value, as after the form restores saved
 * values, it takes that as its own fill, so it still follows the output.
 */
export function PrefilledVariable({
  variable,
  value,
  current,
  fillable,
  held,
  onFill,
}: PrefilledVariableProps) {
  const template = typeof value === "string" ? value : undefined
  const deps = template ? requireAllOutputs(extractTemplateDependenciesFromString(template)) : []
  const { hasAllDependencies, inputs, outputs, outputDeps } = useTemplateDependencies(deps)
  const allOutputs = useAllOutputs()
  // The display resolver masks a sensitive output, so filling would write `<redacted>`.
  const sensitive = hasAllDependencies && referencesSensitiveOutput(outputDeps, allOutputs)
  const resolved =
    template === undefined
      ? value
      : hasAllDependencies && !sensitive
        ? resolveTemplateReferences(template, { inputs, outputs })
        : undefined
  const prefill = sensitive
    ? {
        error: `prefilledVariables.${variable.name} reads a sensitive output, which can't be prefilled.`,
      }
    : resolved === undefined
      ? undefined
      : prefilledValue(variable, resolved)
  const fill = prefill && "value" in prefill ? held(prefill.value) : undefined
  // Keyed on what the input would hold, so a suffix input fills again once its suffix resolves.
  const key = fill === undefined || fill === "" ? "" : JSON.stringify(fill)
  const filled = useRef("")
  // What the input held after this component last filled it.
  const left = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!key || filled.current === key) return
    const first = filled.current === ""
    filled.current = key
    if (first && JSON.stringify(current) === key) {
      left.current = key
      return
    }
    if (fillable || (left.current !== undefined && JSON.stringify(current) === left.current)) {
      onFill(fill)
      left.current = key
    }
    // Fills when the resolved value changes, not when the input does.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  if (prefill && "error" in prefill) {
    return (
      <p className="m-0 text-sm text-destructive" role="alert">
        {prefill.error}
      </p>
    )
  }
  return null
}
