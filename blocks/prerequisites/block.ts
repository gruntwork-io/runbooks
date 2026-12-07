/**
 * Prerequisites: checks that the tools a runbook needs are installed, from
 * the list in the ```yaml fence inside it (`toolList.ts`): each tool on
 * PATH, at a version that meets its constraint, or any one tool of an
 * `anyOf` list. A required tool not met fails the block; only optional
 * ones not met is a warning, whose outputs are kept. It gives each tool's
 * path, and the version it read, as outputs (`toolOutputs`).
 *
 * It runs no script of the runbook's, so it is not a script task: bash looks
 * the tools up, then runs each version command (`check.ts`). What it runs is
 * the tool list, in the runbook's text, so trust covers it, and its view
 * shows each version command as it runs it. It runs processes
 * (`effects: ["process"]`), so, as every task with that effect does, it waits
 * for an exclusive task and holds one back, and takes `envFrom` and `env`,
 * which set the PATH it looks on. Before each check the app reads PATH again
 * from the login shell (`freshPath`), so it finds a tool installed since; a
 * read that fails or is stopped leaves PATH as it was, and the engine says
 * so under the block and in its log. It must have a `title`.
 */
import { Schema } from "effect"
import { defineTask, type Instruction, requiredTitle } from "@runbooks/blocks-core/contract"
import { runCheck } from "./check.ts"
import { CheckFindings } from "./results.ts"
import {
  checkCommands,
  listTexts,
  type Requirement,
  type Tool,
  type ToolList,
  ToolListYaml,
  toolOutputs,
} from "./toolList.ts"

const PrerequisitesProps = Schema.Struct({
  /** Its heading, which it must have (`requiredTitle`): today's default, "Tools this runbook needs", is gone. */
  title: requiredTitle('name it, such as title="Tools this runbook needs"'),
  /** The tools, from the ```yaml fence inside it: only there, as the parser reads it. */
  yaml: ToolListYaml,
  /** Shown by the view (`shown`), each in the status it is for. */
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
        'What the line above the tools says once the check fails, as it does when a required tool is missing or out of date, or when the check is stopped, in place of "Install or update the tools marked below, then check again.". Inline markdown.',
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

/** One tool as a line of the instruction's list: its name, constraint, description and install hint. */
function toolLine(tool: Tool): string {
  const version = tool.version === undefined ? "" : ` \`${tool.version}\``
  const description = tool.description === undefined ? "" : `: ${tool.description}`
  const install = tool.install === undefined ? "" : ` Install: ${tool.install}`
  return `**${tool.name}**${version}${description}${install}`
}

/** One requirement as markdown list items: a tool, or an `anyOf` list's tools under it. */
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

/** Today's instruction mode: the tools, with every install hint, and the commands that check them. */
const instruction = (list: ToolList): Instruction => [
  { kind: "text", markdown: list.requirements.flatMap(requirementLines).join("\n") },
  { kind: "text", markdown: "To check them, run:" },
  { kind: "code", language: "bash", code: checkCommands(list) },
]

export const prerequisites = defineTask({
  name: "Prerequisites",
  // It first shipped in v0.28.0 (72bd37c0, #367).
  since: "0.28.0",
  class: "task",
  props: PrerequisitesProps,
  children: { kind: "yaml", prop: "yaml" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  icon: "package-check",
  freshPath: true,
  outputs: (p: PrerequisitesProps) => toolOutputs(p.yaml),
  run: (p, input) => runCheck(p.yaml, input),
  // What the check found of each tool, which the view marks, a failed check's too.
  findings: CheckFindings,
  instruction: (p) => instruction(p.yaml),
  // Today's button says "Check", which names another block here (the lint's block-name rule), so
  // it says what it checks, then today's "Check again". The frame's status line has no ellipsis,
  // as Check's "Checking" has none.
  labels: { run: "Check the tools", running: "Checking the tools", again: "Check again" },
  // The tool list shows what the check found: the log and the outputs stay closed, and the block its size.
  folds: ["log", "outputs"],
  // The tool list too: the view shows each tool, its texts as markdown, and the command that reads
  // its version.
  shown: {
    props: ["yaml", "successMessage", "warnMessage", "failMessage", "runningMessage"],
    markdown: ["successMessage", "warnMessage", "failMessage", "runningMessage"],
    nestedMarkdown: { yaml: listTexts },
  },
  cosmetic: ["title", "successMessage", "warnMessage", "failMessage", "runningMessage"],
})
