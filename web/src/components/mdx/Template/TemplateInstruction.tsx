import { useMemo, useState, useCallback, useEffect } from "react"
import { FileCode } from "lucide-react"
import { BoilerplateInputsForm } from "../_shared/components/BoilerplateInputsForm"
import { ErrorDisplay } from "../_shared/components/ErrorDisplay"
import { LoadingDisplay } from "../_shared/components/LoadingDisplay"
import { CodeBlock } from "../_shared/components/CodeBlock"
import { BlockIdLabel } from "../_shared/components/BlockIdLabel"
import { CompletionCheckbox } from "../_shared/components/CompletionCheckbox"
import { useBlockCompletion } from "../_shared/hooks/useBlockCompletion"
import { useBindingError } from "../_shared/hooks/useBindingError"
import { lookupsError } from "../_shared/lib/lookupsError"
import { useApiGetBoilerplateConfig } from "@/hooks/useApiGetBoilerplateConfig"
import { useRunbookContext, useInputs, flattenInputs } from "@/contexts/useRunbook"
import { buildBoilerplateInvocation } from "@/components/mdx/_shared/lib/instructionCommands"
import { localOnlyValues, useSharedTemplateVars } from "./useSharedTemplateVars"
import { useFormHistory } from "../_shared/hooks/useFormHistory"

const NO_BINDING: Readonly<Record<string, string>> = {}

interface TemplateInstructionProps {
  id: string
  path: string
  inputsId?: string | string[]
  target?: "generated" | "worktree"
  auth?: Readonly<Record<string, string>>
}

/**
 * Instruction-mode rendering of a Template block (spec §6.4): the form is kept
 * (it's how the user supplies variables) but the Generate button is gone.
 * Instead we show a copy-pasteable `boilerplate` invocation built from the
 * collected variables. No files are written — the render-to-disk path
 * (`useApiBoilerplateRender`) is never invoked because this is a separate
 * component from the interactive Template.
 */
export function TemplateInstruction({
  id,
  path,
  inputsId,
  target,
  auth,
}: TemplateInstructionProps) {
  const { registerInputs } = useRunbookContext()
  const inputs = useInputs(inputsId)
  const inputValues = useMemo(() => flattenInputs(inputs), [inputs])

  const { data: config, isLoading, error } = useApiGetBoilerplateConfig(path, "", true)

  // Same shared-variable handling as the interactive Template: variables that
  // are also imported are read-only in the form and live-synced to the imported
  // values. liveVarValues is spread last below, so the command and context never
  // show a stale form copy of an imported value.
  // The form resumes from, and keeps, the same values in the session's history
  // as the interactive Template's, so a switch of mode carries them over.
  const { saved: savedForm, noteValues } = useFormHistory(id)
  const { sharedVarNames, liveVarValues, initialData } = useSharedTemplateVars(
    config,
    inputValues,
    savedForm,
  )

  const [formValues, setFormValues] = useState<Record<string, unknown>>({})

  // Publish collected variables to the runbook context so sibling blocks resolve
  // them, exactly as the interactive Template does — minus any file generation.
  const handleFormChange = useCallback(
    (data: Record<string, unknown>) => {
      setFormValues(data)
      // The form reports {} before it has its initial values.
      if (Object.keys(data).length > 0) {
        // Nothing is generated in this mode, so the flag stays as it was left.
        noteValues(localOnlyValues(data, sharedVarNames), savedForm?.submitted ?? false)
      }
      if (config) {
        registerInputs(id, { ...inputValues, ...data, ...liveVarValues }, config)
      }
    },
    [config, id, inputValues, liveVarValues, registerInputs, noteValues, sharedVarNames, savedForm],
  )

  // Publish defaults/imported values, but let any value the user has already
  // entered in a local-only var win — otherwise a later change to imported
  // `inputValues` would re-run this effect and clobber the user's edits in
  // context with defaults. Shared vars are read-only and live-synced, so their
  // imported (live) value always wins.
  useEffect(() => {
    if (config) {
      registerInputs(
        id,
        { ...inputValues, ...initialData, ...formValues, ...liveVarValues },
        config,
      )
    }
  }, [config, id, inputValues, initialData, formValues, liveVarValues, registerInputs])

  const invocation = useMemo(
    () =>
      buildBoilerplateInvocation({
        path,
        variables: { ...inputValues, ...formValues, ...liveVarValues },
        target,
      }),
    [path, inputValues, formValues, liveVarValues, target],
  )

  const { completed, toggle } = useBlockCompletion(id)
  // The same checks as the interactive block, so a misdeclared or unbound form says so up front.
  const declarationsError = lookupsError("<Template>", config?.lookups)
  const bindingError = useBindingError(
    config?.lookups,
    auth ?? NO_BINDING,
    "<Template>",
    "its boilerplate.yml's",
  )

  if (isLoading) return <LoadingDisplay message="Loading template configuration..." />
  if (error) return <ErrorDisplay error={error} />
  const lookupProblem = declarationsError ?? bindingError
  if (lookupProblem) return <ErrorDisplay error={lookupProblem} issueId={id} />

  return (
    <div
      data-testid={`instruction-${id}`}
      data-instruction-mode="true"
      data-completed={completed || undefined}
      className={`runbook-block relative rounded-sm border mb-5 p-4 ${
        completed ? "border-success/40 bg-success-muted" : "border-border bg-muted/40"
      }`}
    >
      <div className="absolute top-3 right-3 z-20">
        <BlockIdLabel id={id} size="large" />
      </div>

      <div className="flex">
        <div className="border-r border-border pr-2 mr-4 flex flex-col items-center">
          <FileCode className={`size-6 ${completed ? "text-success" : "text-muted-foreground"}`} />
        </div>

        <div className="flex-1 min-w-0 space-y-3">
          <div className="flex justify-end mr-8 -mb-1">
            <CompletionCheckbox completed={completed} onToggle={toggle} />
          </div>
          <div className="text-md font-bold text-foreground">Generate files with boilerplate:</div>
          <div className="text-md text-muted-foreground">
            Fill in the variables, then run this command in your terminal:
          </div>

          <BoilerplateInputsForm
            id={id}
            blockType="Template"
            boilerplateConfig={config}
            initialData={initialData}
            onFormChange={handleFormChange}
            showSubmitButton={false}
            enableAutoRender={false}
            variant="standard"
            sharedVarNames={sharedVarNames}
            liveVarValues={liveVarValues}
            importedValues={inputValues}
            {...(auth ? { auth } : {})}
          />

          <CodeBlock>
            <code className="language-bash whitespace-pre-wrap">{invocation}</code>
          </CodeBlock>
        </div>
      </div>
    </div>
  )
}
