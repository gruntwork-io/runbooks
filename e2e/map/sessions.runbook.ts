import { chapter, filler, script } from "./reload.runbook.ts"

const adding = (id: string, title: string) =>
  `<Command id="${id}" title="${title}" command='echo ${id} >> "$HOME/ran.txt"' />`

const titled = (title: string, ...parts: ReadonlyArray<string>) =>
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
