import type { Do } from "./entry.ts"
import { chapter, filler, script } from "./reload.runbook.ts"

export const adding = (id: string, title: string) =>
  `<Command id="${id}" title="${title}" command='echo ${id} >> "$HOME/ran.txt"' />`

export const titled = (title: string, ...parts: ReadonlyArray<string>) =>
  [`---\ntitle: ${title}\n---`, `# ${title}`, ...parts].join("\n\n")

export const RELEASE = titled(
  "Release it",
  chapter("Prepare", adding("create", "Create the repository"), ...filler("preparing", 30)),
  chapter(
    "Build",
    '<Command id="build" title="Build the release" path="build.sh" />',
    ...filler("building", 30),
    adding("tag", "Tag the release"),
    ...filler("tags", 10),
  ),
  chapter(
    "Ship",
    adding("announce", "Announce it"),
    ...filler("shipping", 30),
    adding("staging", "Staging manifests"),
    adding("tell", "Tell the team"),
    ...filler("telling", 30),
    "## After the release",
    ...filler("the release", 30),
  ),
)

export const BUILD_SCRIPT = script("build")

export const ORDER = titled("Order the parts", adding("order", "Place the order"))

export const CLOSE: Do = { do: "menu", menu: "File", item: "Close Runbook" }
export const BUTTONS = "buttons: Start new session, Dismiss"
export const ASKS = "Nothing runs until you trust this runbook. Go to the trust notice"
export const asking = (ids: ReadonlyArray<string>) => ids.map((id) => `${id}: ${ASKS}`)

export const TOOLS = titled(
  "Release the tools",
  chapter("Prepare", adding("create", "Create the repository"), ...filler("preparing", 30)),
  chapter(
    "Build",
    ...filler("building", 30),
    '<Command id="build" title="Build the release" path="build.sh" />',
    ...filler("the build", 30),
    adding("tag", "Tag the release"),
    ...filler("tags", 30),
  ),
  chapter(
    "Ship",
    adding("announce", "Announce it"),
    '<Finish id="finish" title="Finish this runbook">\n\nNext: tell your team.\n\n</Finish>',
  ),
)

const step = (id: string, title: string, props = "") =>
  `<Command id="${id}" title="${title}" path="${id}.sh"${props} />`

export const MACHINE = titled(
  "Set up your machine",
  chapter(
    "Get ready",
    [
      '<Inputs id="config">',
      "```yaml\nvariables:\n  - name: Greeting\n    type: string\n    default: hello\n```",
      "</Inputs>",
    ].join("\n"),
  ),
  chapter(
    "Try it",
    step(
      "greet",
      "Say hello",
      ` inputsId="config" outputs={["greeting"]} env={{ GREETING: "{{ .inputs.Greeting }}" }}`,
    ),
    step("save", "Save your notes"),
    ...filler("the update", 30),
    step("wait", "Wait for the update"),
    step("reply", "Answer the greeting", ` env={{ GREETING: "{{ .outputs.greet.greeting }}" }}`),
    step("show", "Show your files"),
    ...filler("your files", 30),
  ),
)

const bash = (...lines: ReadonlyArray<string>) => ["#!/bin/bash", ...lines, ""].join("\n")

export const MACHINE_SCRIPTS = {
  "greet.sh": bash('echo "$GREETING from greet"', 'echo "greeting=$GREETING" >> "$RUNBOOK_OUTPUT"'),
  "save.sh": bash("mkdir -p work", "echo saved > work/notes.txt", "cd work"),
  "wait.sh": bash("echo waiting", "sleep 60"),
  "reply.sh": bash('echo "reply to $GREETING"'),
  "show.sh": bash("find . -type f", 'echo "$PWD"'),
}

export const PARTS = titled(
  "Order the parts",
  adding("order", "Place the order"),
  ...filler("the order", 30),
  // Taller than the window, so that going to it brings its top under the bar.
  `<Command id="pack" title="Pack the parts" description="${filler("packing", 100).join(" ")}" command="true" />`,
  ...filler("the parts", 30),
)
