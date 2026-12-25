import type { Entry } from "./entry.ts"

export interface ReloadLook {
  readonly [part: string]: string | boolean | ReadonlyArray<string>
  readonly title: string
  readonly loads: string
  readonly notice: string
  readonly asksForTrust: boolean
  readonly ran: ReadonlyArray<string>
}

const titled = (title: string) =>
  `# ${title}\n\n<Command id="tag" command='echo tag >> "$HOME/ran.txt"' />\n`

export const reload: Entry<ReloadLook> = {
  feature: "reload",
  holds: { runs: "Only a step the person ran has run." },
  legs: [
    {
      id: "reload-a",
      files: { "runbook.mdx": titled("First") },
      texts: { second: titled("Second") },
      from: { title: "First", loads: "0", notice: "none", asksForTrust: true, ran: [] },
      steps: [
        {
          id: "A0-trust",
          why: "you agree to the text you read",
          do: [{ do: "click", on: { role: "button", name: "I trust this runbook" } }],
          changes: { asksForTrust: false },
        },
        {
          id: "A3-saved",
          why: "a save under you is told",
          do: [{ do: "save", file: "runbook.mdx", as: "second" }],
          changes: { notice: "Runbook changed" },
          still: true,
        },
        {
          id: "A6-reload",
          why: "the new text asks for trust again, and the held key runs nothing",
          do: [
            { do: "click", on: { role: "button", name: "Reload" } },
            { do: "hold", keys: "Enter", repeats: 5 },
            { do: "release", keys: "Enter" },
          ],
          changes: { title: "Second", loads: "1", notice: "none", asksForTrust: true },
        },
      ],
    },
  ],
}
