import type { Do } from "./entry.ts"

export const filler = (about: string, lines: number) =>
  Array.from({ length: lines }, (_, at) => `Line ${at + 1} about ${about}.`)

export const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

export const echoing = (id: string, props = "") =>
  `<Command id="${id}" title="The ${id} step"${props} command='echo ${id} >> "$HOME/ran.txt"' />`

const FIELD = [
  '<Inputs id="who">',
  "```yaml\nvariables:\n  - name: owner\n    type: string\n```",
  "</Inputs>",
].join("\n")

interface Written {
  readonly tag?: string
  readonly heading?: string
  /** What stands under the heading, after the link. */
  readonly under?: ReadonlyArray<string>
  readonly chapters?: number
  readonly after?: ReadonlyArray<string>
}

export const draft = (
  name: string,
  {
    tag = '<Command id="tag" title="The tag step" path="tag.sh" />',
    heading = "Rollback plan",
    under = [echoing("restore")],
    chapters = 5,
    after = [],
  }: Written = {},
) =>
  [
    "# Reloaded runbook",
    `The ${name} draft.`,
    FIELD,
    ...[
      chapter("Plan", echoing("outline"), tag, ...filler("the plan", 20)),
      chapter("Build", ...filler("building", 20)),
      chapter("Ship", ...filler("shipping", 20)),
      chapter(
        "Operate",
        ...filler("operating", 12),
        `## ${heading}`,
        "Read [what to verify](#runbook-block-verify) first.",
        ...under,
        ...filler("watching", 8),
        // Taller than the window, so that going to it brings its top under the bar.
        echoing("verify", ` description="${filler("what to verify", 100).join(" ")}"`),
        ...filler("after the rollback", 30),
      ),
      chapter("Retire", ...filler("retiring", 24), "## The end", "Nothing is left."),
    ].slice(0, chapters),
    ...after,
  ].join("\n\n")

export const script = (line: string) => `#!/bin/bash\necho "${line}" >> "$HOME/ran.txt"\n`

export const press = (name: string, step?: string): Do => ({
  do: "click",
  on: { role: "button", name, ...(step === undefined ? {} : { step }) },
})

export const TO_ROLLBACK_PLAN: ReadonlyArray<Do> = [
  press("Next chapter: Build"),
  press("Next chapter: Ship"),
  press("Next chapter: Operate"),
  { do: "scroll", to: "Rollback plan" },
]

export const TO_PLAN: ReadonlyArray<Do> = [
  press("Previous chapter: Operate"),
  press("Previous chapter: Ship"),
  press("Previous chapter: Build"),
  press("Previous chapter: Plan"),
]

/** By the keyboard alone, so the letters go to whatever has the focus. */
export const typed = (letters: string): ReadonlyArray<Do> =>
  letters.split("").map((keys) => ({ do: "key", keys }))
