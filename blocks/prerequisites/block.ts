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
  checkCommands,
  listTexts,
  type Requirement,
  type Tool,
  type ToolList,
  toolOutputs,
} from "./toolList.ts"

const PrerequisitesProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Tools this runbook needs"'),
  ...prerequisitesShape.props.fields,
  repository: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a block that gives a repository, such as a GitClone. The check runs in that repository, so a version manager such as mise or asdf uses the versions set there. The check can't run until that block is done, and if that block is done but made no repository, it fails without checking a tool.",
    }),
  ),
  successMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the line above the tools says once every tool is found, in place of "The tools this runbook needs are installed.". Inline markdown.',
    }),
  ),
  warnMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the line above the tools says once only optional tools are missing or out of date, in place of "The required tools are installed. Some optional ones are missing or out of date.". Inline markdown.',
    }),
  ),
  failMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "What the line above the tools says once a required tool fails the check, such as one that is missing or the wrong version, in place of \"Install or update the tools marked below, then check again.\". It doesn't show when the check is stopped or can't run. Inline markdown.",
    }),
  ),
  runningMessage: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'What the line above the tools says while the check runs, in place of "Checking the tools...". Inline markdown.',
    }),
  ),
})
type PrerequisitesProps = typeof PrerequisitesProps.Type

function toolLine(tool: Tool): string {
  const version = tool.version === undefined ? "" : ` \`${tool.version}\``
  const description = tool.description === undefined ? "" : `: ${tool.description}`
  const install = tool.install === undefined ? "" : ` Install: ${tool.install}`
  return `**${tool.name}**${version}${description}${install}`
}

function requirementLines(requirement: Requirement): ReadonlyArray<string> {
  if (requirement._tag === "Tool")
    return [`- ${toolLine(requirement.tool)}${requirement.tool.optional ? " (optional)" : ""}`]
  const description = requirement.description === undefined ? "" : `: ${requirement.description}`
  const optional = requirement.optional ? " (optional)" : ""
  return [
    `- Any one of these${optional}${description}`,
    ...requirement.tools.map((tool) => `  - ${toolLine(tool)}`),
  ]
}

const instruction = (list: ToolList): Instruction => [
  { kind: "text", markdown: list.requirements.flatMap(requirementLines).join("\n") },
  { kind: "text", markdown: "To check them, run:" },
  { kind: "code", language: "bash", code: checkCommands(list) },
]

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
    done: "The tools this runbook needs are installed.",
    warning: "The required tools are installed. Some optional ones are missing or out of date.",
    failure: "Install or update the tools marked below, then check again.",
  }),
  folds: ["log", "outputs"],
  shown: {
    props: ["yaml"],
    nestedMarkdown: { yaml: listTexts },
  },
  messages: {
    success: "successMessage",
    warning: "warnMessage",
    failure: "failMessage",
    running: "runningMessage",
  },
})
