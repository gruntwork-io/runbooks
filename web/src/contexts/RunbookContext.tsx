/**
 * RunbookContext - Shared State Management for Runbook Blocks
 *
 * This context enables communication between different block components in a runbook.
 * It solves the problem of passing data between independently-authored MDX components
 * without requiring explicit prop drilling or global state management.
 *
 * ## Key Concepts
 *
 * **Inputs**: User-provided values from `<Inputs>` components. These are form fields
 * that collect configuration (e.g., AWS region, account name). Each Inputs component
 * registers its values and boilerplate config schema under a unique ID.
 *
 * **Outputs**: Key-value pairs produced by `<Check>` and `<Command>` blocks after
 * execution. Scripts can write to $RUNBOOK_OUTPUT to expose values (e.g., account IDs,
 * resource ARNs) that downstream blocks can consume. A value the script marked
 * `sensitive:` is stored as a `Redacted` (see lib/outputValues.ts).
 *
 * ## Data Flow
 *
 * 1. `<Inputs id="config">` registers user values → context stores them under "config"
 * 2. `<Command id="create-account" inputsId="config">` executes with those values
 * 3. Script writes `account_id=123` to $RUNBOOK_OUTPUT
 * 4. Command registers outputs → context stores them under "create_account"
 * 5. Later blocks access via `{{ .outputs.create_account.account_id }}`
 *
 * ## Usage in Components
 *
 * ```tsx
 * const { registerInputs, getInputs } = useRunbookContext()
 *
 * // Register form values
 * registerInputs("my-form", { region: "us-west-2" }, boilerplateConfig)
 *
 * // Get inputs for API requests
 * const inputs = getInputs("my-form")
 * // → [{ name: "region", type: "string", value: "us-west-2" }]
 * ```
 */

import { createContext, useState, useCallback, useMemo } from "react"
import type { ReactNode } from "react"
import type { BoilerplateConfig } from "@/types/boilerplateConfig"
import type { BoilerplateVariable } from "@/types/boilerplateVariable"
import { BoilerplateVariableType } from "@/types/boilerplateVariable"
import { normalizeBlockId } from "@/lib/utils"
import { flattenBlockOutputs } from "@/lib/templateUtils"
import type { TemplateContext } from "@/lib/templateUtils"
import type { OutputValue as BlockOutputValue, OutputValues } from "@/lib/outputValues"
import { BlockRunsProvider } from "./BlockRunsContext"
import { useAgentOutputs } from "./useAgentBridge"
import { maskOutputs } from "@/lib/outputValues"

/**
 * Data stored for each registered Inputs block.
 * - We need the variable values the user entered
 * - We also need the boilerplate.yml config underlying the variables so that any consuming
 *   templates know how to render the boilerplate template!
 */
export interface BlockInputs {
  /** Variable values entered by the user */
  values: Record<string, unknown>
  /** Parsed boilerplate configuration (schema) */
  config: BoilerplateConfig
}

/**
 * A named, typed value for the Go template engine.
 * Used to send both inputs and outputs to the backend — each entry is a named,
 * typed value that the backend can properly convert to Go types.
 */
export interface TemplateValue {
  name: string
  type: BoilerplateVariableType | string
  value: unknown
}

/**
 * An output value with its name and value - produced by Check/Command blocks.
 * Outputs are strings (written via $RUNBOOK_OUTPUT as key=value pairs), or a
 * `Redacted` string for one the script marked `sensitive:`.
 */
export interface OutputValue {
  name: string
  value: BlockOutputValue
}

/**
 * Data stored for each Command/Check block's outputs, including metadata.
 */
export interface BlockOutputs {
  /** The output values from the script (key-value pairs). Sensitive ones are `Redacted`. */
  values: OutputValues
  /** When outputs were captured */
  timestamp: string
  /**
   * The outputs came back from a run in an earlier session, and the block
   * read state that may have changed since (Azure, or the repository). Set by
   * markOutputsFromEarlierRun; registering the block's outputs again clears it.
   */
  fromEarlierRun?: boolean
}

/**
 * Flatten TemplateValue[] to a plain key-value map.
 * Strips the { name, type, value } wrapper — parallel to flattenBlockOutputs.
 */
export function flattenInputs(inputs: TemplateValue[]): Record<string, unknown> {
  return Object.fromEntries(inputs.map((i) => [i.name, i.value]))
}

/**
 * Helper function to convert a values map to OutputValue[].
 * Useful when you need the array form.
 */
export function valuesToOutputs(values: OutputValues): OutputValue[] {
  return Object.entries(values).map(([name, value]) => ({ name, value }))
}

/**
 * Context interface for sharing state between blocks.
 *
 * - Inputs components register their values and config.
 * - Check/Command blocks register their outputs after execution.
 * - TemplateInline, Command, and Check components consume inputs for API requests.
 */
export interface RunbookContextType {
  /** The runbook name derived from its directory path (e.g., "github-pull-request") */
  runbookName: string | undefined

  /** The original remote URL when the runbook was opened from a remote source (e.g., GitHub URL). */
  remoteSource: string | undefined

  /**
   * Local path to the runbook's .mdx file (the temp clone for a remote
   * runbook). Used to tell an LLM which runbook a block's logs came from.
   */
  runbookFilePath: string | undefined

  /**
   * Identifies the runbook for per-runbook localStorage (done marks, task-list
   * checkboxes): the remote URL when opened from one (remote clones land in a
   * new temp folder on every open), otherwise the runbook's local directory.
   */
  storageScope: string | undefined

  /**
   * The host of the runbook's runbook-asset:// URLs, from runbook:get. Each
   * runbook has its own, so framed asset pages of different runbooks never
   * share an origin. Undefined outside a runbook, where ./assets/ URLs are
   * left as written.
   */
  assetHost: string | undefined

  /** All registered inputs data, keyed by Inputs block ID */
  blockInputs: Record<string, BlockInputs>

  /** Register or update an Inputs component's data */
  registerInputs: (id: string, values: Record<string, unknown>, config: BoilerplateConfig) => void

  /**
   * Get inputs for API requests.
   * Returns an array of { name, type, value } objects suitable for sending to the backend.
   * The backend uses the type information to properly convert JSON values to Go types.
   */
  getInputs: (inputsId: string | string[]) => TemplateValue[]

  /** All registered block outputs, keyed by Command/Check block ID */
  blockOutputs: Record<string, BlockOutputs>

  /** Register or replace a block's outputs (completely replaces previous outputs) */
  registerOutputs: (blockId: string, values: OutputValues) => void

  /**
   * Mark the block's registered outputs as from an earlier run (see
   * BlockOutputs.fromEarlierRun). Does nothing while the block has none.
   */
  markOutputsFromEarlierRun: (blockId: string) => void

  /** Get outputs for a specific block */
  getOutputs: (blockId: string) => OutputValue[] | undefined

  /**
   * Get the full template context for rendering.
   *
   * Returns a `TemplateContext` with two namespaces:
   * - `inputs`: merged input values from the specified `inputsId` block(s)
   * - `outputs`: flattened outputs from ALL blocks (outputs are global — any block
   *   can reference any other block's outputs regardless of `inputsId`)
   *
   * The `inputsId` parameter controls **input scoping only** — it determines which
   * Inputs blocks contribute to the `inputs` namespace. Outputs are always global
   * because output producers (Command/Check) and consumers are independent.
   *
   * Sensitive outputs stay `Redacted` here. A render sends plain strings, so it
   * picks revealTemplateOutputs or maskTemplateOutputs (see templateUtils).
   *
   * @param inputsId - One or more Inputs block IDs to read input values from
   * @returns TemplateContext with { inputs, outputs } namespaces
   *
   * @example
   * getTemplateContext("aws-config")
   * // → { inputs: { region: "us-west-2" }, outputs: { create_account: { account_id: "123" } } }
   */
  getTemplateContext: (inputsId?: string | string[]) => TemplateContext
}

export const RunbookContext = createContext<RunbookContextType | undefined>(undefined)

/**
 * Provider component that enables state sharing between blocks.
 * - Inputs register their values
 * - Check/Command blocks register their outputs
 * - Templates consume both via getTemplateContext
 *
 * @example
 * <RunbookContextProvider>
 *   <Inputs id="config-a">...</Inputs>
 *   <Command id="create-account" ... />
 *   <Command inputsId="config-a" command="echo {{ .outputs.create_account.account_id }}" />
 * </RunbookContextProvider>
 */
export function RunbookContextProvider({
  children,
  runbookName,
  remoteSource,
  runbookFilePath,
  storageScope,
  assetHost,
}: {
  children?: ReactNode
  runbookName?: string | undefined
  remoteSource?: string | undefined
  runbookFilePath?: string | undefined
  storageScope?: string | undefined
  assetHost?: string | undefined
}) {
  const [blockInputs, setBlockInputs] = useState<Record<string, BlockInputs>>({})
  const [blockOutputs, setBlockOutputs] = useState<Record<string, BlockOutputs>>({})

  const registerInputs = useCallback(
    (id: string, values: Record<string, unknown>, config: BoilerplateConfig) => {
      setBlockInputs((prev) => {
        const existing = prev[id]

        // Check if values actually changed (shallow comparison of values object)
        if (existing) {
          const existingKeys = Object.keys(existing.values)
          const newKeys = Object.keys(values)

          // Same number of keys and all values equal
          const valuesUnchanged =
            existingKeys.length === newKeys.length &&
            existingKeys.every((key) => existing.values[key] === values[key])

          if (valuesUnchanged) {
            // No change, return previous state to avoid re-render
            return prev
          }
        }

        console.log(
          `[RunbookContext] registerInputs updating [${id}]: keys=${Object.keys(values).length}, configVars=${config?.variables?.length ?? 0}`,
        )
        return {
          ...prev,
          [id]: { values, config },
        }
      })
    },
    [],
  )

  // Internal helper to get merged config (used by getInputs)
  const getConfig = useCallback(
    (inputsId: string | string[]): BoilerplateConfig => {
      const ids = Array.isArray(inputsId) ? inputsId : [inputsId]

      // Collect all variables from all configs
      const allVariables: BoilerplateVariable[] = []
      for (const id of ids) {
        const data = blockInputs[id]
        if (data?.config?.variables) {
          allVariables.push(...data.config.variables)
        }
      }

      // Dedupe by variable name, keeping the last occurrence (later IDs win)
      const variableMap = new Map<string, BoilerplateVariable>()
      for (const variable of allVariables) {
        variableMap.set(variable.name, variable)
      }

      return {
        variables: Array.from(variableMap.values()),
      }
    },
    [blockInputs],
  )

  // Internal helper to get merged values (used by getInputs and getTemplateContext)
  const getValues = useCallback(
    (inputsId: string | string[]): Record<string, unknown> => {
      const ids = Array.isArray(inputsId) ? inputsId : [inputsId]
      // Merge values from all inputsIds, later IDs override earlier ones
      return ids.reduce(
        (acc, id) => {
          const data = blockInputs[id]
          return data ? { ...acc, ...data.values } : acc
        },
        {} as Record<string, unknown>,
      )
    },
    [blockInputs],
  )

  const getInputs = useCallback(
    (inputsId: string | string[]): TemplateValue[] => {
      const config = getConfig(inputsId)
      const values = getValues(inputsId)

      // Build inputs array from config variables with name, type, and current value
      const configVarNames = new Set<string>()
      const result: TemplateValue[] = (config.variables || []).map((variable) => {
        configVarNames.add(variable.name)
        return {
          name: variable.name,
          type: variable.type || BoilerplateVariableType.String,
          value: values[variable.name],
        }
      })

      // Also include extra values that aren't in the config. These are passed through
      // as Map type so the backend can process them as template variables alongside
      // the declared config variables.
      for (const [name, value] of Object.entries(values)) {
        if (!configVarNames.has(name)) {
          result.push({
            name,
            type: BoilerplateVariableType.Map,
            value,
          })
        }
      }

      return result
    },
    [getConfig, getValues],
  )

  const registerOutputs = useCallback((blockId: string, values: OutputValues) => {
    const normalizedId = normalizeBlockId(blockId)
    console.log(
      `[RunbookContext] registerOutputs [${blockId} → ${normalizedId}]: keys=${Object.keys(values).length}`,
    )
    setBlockOutputs((prev) => ({
      ...prev,
      [normalizedId]: {
        values,
        timestamp: new Date().toISOString(),
      },
    }))
  }, [])

  const markOutputsFromEarlierRun = useCallback((blockId: string) => {
    const normalizedId = normalizeBlockId(blockId)
    setBlockOutputs((prev) => {
      const entry = prev[normalizedId]
      if (!entry || entry.fromEarlierRun) return prev
      return { ...prev, [normalizedId]: { ...entry, fromEarlierRun: true } }
    })
  }, [])

  const getOutputs = useCallback(
    (blockId: string): OutputValue[] | undefined => {
      const normalizedId = normalizeBlockId(blockId)
      const data = blockOutputs[normalizedId]
      return data ? valuesToOutputs(data.values) : undefined
    },
    [blockOutputs],
  )

  const getTemplateContext = useCallback(
    (inputsId?: string | string[]): TemplateContext => {
      const inputs = inputsId ? getValues(inputsId) : {}
      const outputs = flattenBlockOutputs(blockOutputs)
      return { inputs, outputs }
    },
    [getValues, blockOutputs],
  )

  // What get_outputs answers an AI agent: every block's outputs, sensitive ones masked
  useAgentOutputs(() =>
    Object.fromEntries(
      Object.entries(blockOutputs).map(([blockId, data]) => [blockId, maskOutputs(data.values)]),
    ),
  )

  const contextValue = useMemo(
    () => ({
      runbookName,
      remoteSource,
      runbookFilePath,
      storageScope,
      assetHost,
      blockInputs,
      registerInputs,
      getInputs,
      blockOutputs,
      registerOutputs,
      markOutputsFromEarlierRun,
      getOutputs,
      getTemplateContext,
    }),
    [
      runbookName,
      remoteSource,
      runbookFilePath,
      storageScope,
      assetHost,
      blockInputs,
      registerInputs,
      getInputs,
      blockOutputs,
      registerOutputs,
      markOutputsFromEarlierRun,
      getOutputs,
      getTemplateContext,
    ],
  )

  return (
    <RunbookContext.Provider value={contextValue}>
      <BlockRunsProvider>{children}</BlockRunsProvider>
    </RunbookContext.Provider>
  )
}

// Hooks are in a separate file to satisfy react-refresh requirements
// See: useRunbook.ts for useRunbookContext and other hooks
