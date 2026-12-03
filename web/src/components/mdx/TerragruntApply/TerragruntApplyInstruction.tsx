import { Layers } from "lucide-react"
import { Instruction } from "@/components/mdx/_shared"
import { useTemplateContext } from "@/contexts/useRunbook"

interface TerragruntApplyInstructionProps {
  readonly id: string
  readonly path?: string
  readonly stack?: string
  readonly unit?: string
  readonly title?: string
  readonly description?: string
}

/**
 * Where Terragrunt generates a unit in its stack's folder: `account/budget`
 * is at `.terragrunt-stack/account/.terragrunt-stack/budget`.
 */
const generatedUnitPath = (unit: string): string =>
  unit
    .split("/")
    .map((part) => `.terragrunt-stack/${part}`)
    .join("/")

/** The commands that do what the block does, run from the clone's root. */
export function instructionCommands({
  path = "",
  stack = "",
  unit = "",
}: Pick<TerragruntApplyInstructionProps, "path" | "stack" | "unit">): string[] {
  if (path) return [`cd ${path}`, "terragrunt plan", "terragrunt apply"]
  if (unit) {
    return [
      `cd ${stack}`,
      "terragrunt stack generate",
      `cd ${generatedUnitPath(unit)}`,
      "terragrunt plan",
      "terragrunt apply",
    ]
  }
  return [`cd ${stack}`, "terragrunt stack run plan", "terragrunt stack run apply"]
}

/**
 * Instruction-mode rendering of a TerragruntApply block: the Terragrunt
 * commands that plan and apply its unit or stack, to run in the clone with the
 * auth blocks' credentials. Nothing runs from the app.
 */
export function TerragruntApplyInstruction(props: TerragruntApplyInstructionProps) {
  const templateContext = useTemplateContext()
  const target = props.path ? "unit" : props.unit ? "stack's unit" : "stack"
  return (
    <Instruction
      id={props.id}
      icon={Layers}
      title={props.title ?? "Apply with Terragrunt"}
      description={
        props.description ??
        `From the root of your clone, with the credentials the runbook's auth blocks use, plan the ${target}, review the plan, then apply it.`
      }
      command={instructionCommands(props)}
      templateContext={templateContext}
    />
  )
}
