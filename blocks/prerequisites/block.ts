import { Schema } from "effect"
import {
  BlockId,
  defineTask,
  type Instruction,
  requiredTitle,
} from "@runbooks/blocks-core/contract"
import { runCheck } from "./check.ts"
import { CheckFindings } from "./results.ts"
import { prerequisitesShape } from "./shape.ts"
import {
  allTools,
  checkCommands,
  listTexts,
  type Requirement,
  type Tool,
  type ToolList,
  toolOutputs,
  writtenVersion,
} from "./toolList.ts"

const { yaml, ...messages } = prerequisitesShape.props.fields

const PrerequisitesProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Tools this runbook needs"'),
  yaml,
  repository: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a block that gives a repository, such as a GitClone. The check runs in that repository, so a version manager such as mise or asdf uses the versions set there. The check can't run until that block is done, and if that block is done but made no repository, it fails without checking a tool.",
    }),
  ),
  ...messages,
})
type PrerequisitesProps = typeof PrerequisitesProps.Type

const onNextLine = (indent: string, text: string) => `  \n${indent}  ${text.trimEnd()}`

function toolItem(tool: Tool, indent: string, optional: boolean): string {
  const needs = tool.version === undefined ? [] : [`needs ${writtenVersion(tool.version)}`]
  const notes = [...needs, ...(optional ? ["optional"] : [])]
  const bracket = notes.length === 0 ? "" : ` (${notes.join(", ")})`
  const description = tool.description === undefined ? "" : `: ${tool.description.trimEnd()}`
  const install =
    tool.install === undefined ? "" : onNextLine(indent, `How to install: ${tool.install}`)
  return `${indent}- **${tool.name}**${bracket}${description}${install}`
}

function requirementList(requirement: Requirement): string {
  if (requirement._tag === "Tool") return toolItem(requirement.tool, "", requirement.tool.optional)
  const optional = requirement.optional ? " (optional)" : ""
  const description =
    requirement.description === undefined ? "" : onNextLine("", requirement.description)
  return [
    `- Any one of these${optional}${description}`,
    ...requirement.tools.map((tool) => toolItem(tool, "  ", false)),
  ].join("\n")
}

const textStep = (markdown: string): Instruction[number] => ({ kind: "text", markdown })

function instruction(list: ToolList): Instruction {
  const versioned = allTools(list).some((tool) => tool.version !== undefined)
  const alternatives = list.requirements.some((requirement) => requirement._tag === "AnyOf")
  return [
    ...list.requirements.map((requirement) => textStep(requirementList(requirement))),
    textStep(
      versioned
        ? "To check them, run these, and compare each version with the one above:"
        : "To check them, run:",
    ),
    { kind: "code", language: "bash", code: checkCommands(list) },
    ...(alternatives
      ? [textStep("A line with || needs only one of its tools. An error for another is fine.")]
      : []),
  ]
}

export const prerequisites = defineTask({
  name: "Prerequisites",
  since: "0.28.0",
  class: "task",
  props: PrerequisitesProps,
  children: { kind: "yaml", prop: "yaml" },
  references: { repository: "repository" },
  effects: ["process"],
  icon: "package-check",
  freshPath: true,
  outputs: (p: PrerequisitesProps) => toolOutputs(p.yaml),
  run: (p, input) => runCheck(p.yaml, input),
  findings: CheckFindings,
  instruction: (p) => instruction(p.yaml),
  labels: () => ({
    run: "Check the tools",
    running: "Checking the tools",
    again: "Check again",
  }),
  folds: ["log", "outputs"],
  shown: {
    props: ["yaml", "successMessage", "warnMessage", "failMessage", "runningMessage"],
    nestedMarkdown: { yaml: listTexts },
  },
  messages: {
    success: "successMessage",
    warning: "warnMessage",
    failure: "failMessage",
    running: "runningMessage",
  },
})
