import { Schema } from "effect"
import { BlockId, defineTask, requiredTitle } from "@runbooks/blocks-core/contract"
import { askToTrust, INSTALL_DEADLINE_MS, installTools } from "./install.ts"

const MiseProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Install the tools"'),
  repository: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a block that gives a repository, such as a GitClone. mise then reads the configuration of that repository. Without it, mise reads the configuration nearest to the runbook: in the runbook's folder, or in a folder above it.",
    }),
  ),
})

export const mise = defineTask({
  name: "Mise",
  since: "0.36.0",
  class: "task",
  props: MiseProps,
  children: { kind: "none" },
  references: { repository: "repository" },
  provides: ["env"],
  effects: ["process"],
  icon: "package-check",
  freshPath: true,
  timeLimit: () => INSTALL_DEADLINE_MS,
  outputs: () => ({}),
  question: {
    choices: [{ key: "trust", label: "Trust & Install", personOnly: true }],
    ask: askToTrust,
  },
  run: (_p, input) => installTools(input),
  instruction: () => [
    { kind: "text", markdown: "In the folder of the mise configuration, run:" },
    { kind: "code", language: "bash", code: "mise install" },
    {
      kind: "text",
      markdown:
        "If your shell doesn't activate mise, put `mise exec --` before each later command that uses these tools.",
    },
  ],
  labels: () => ({ run: "Install", running: "Installing the tools", again: "Install again" }),
})
