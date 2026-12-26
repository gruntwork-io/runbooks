import { type Entry, inWords, type Seen } from "./entry.ts"
import { FEATURES } from "./features.ts"
import { reload } from "./reload.entry.ts"
import { reloadReading } from "./reload.reading.ts"
import { sessions } from "./sessions.entry.ts"
import { sessionsReading } from "./sessions.reading.ts"
import { trust } from "./trust.entry.ts"
import { trustReading } from "./trust.reading.ts"
import { paired, type Walk } from "./walk.ts"

/** Every walk: what is played and printed. */
export const WALKS: ReadonlyArray<Walk> = [
  paired(trust, trustReading),
  paired(reload, reloadReading),
  paired(sessions, sessionsReading),
]

export const ENTRIES: ReadonlyArray<Entry<Seen>> = WALKS.map(({ entry }) => entry)

const cell = (text: string) => text.replaceAll("|", "\\|")
const short = (text: string) =>
  text.length > 120 ? `${text.slice(0, 20)}…${text.slice(-20)}` : text
const shown = (value: unknown) =>
  Array.isArray(value) ? value.map(String).map(short).join(", ") || "none" : String(value)

const told = (look: Partial<Seen>) =>
  Object.entries(look)
    .map(([part, value]) => `${part}: ${shown(value)}`)
    .join("; ")

const rows = Object.fromEntries(Object.values(FEATURES).flatMap((area) => Object.entries(area)))

export function printed({ feature, holds, legs }: Entry<Seen>): string {
  return [
    `# ${feature}: ${rows[feature]?.is}`,
    "",
    "After every step:",
    ...Object.entries(holds).map(([name, rule]) => `- **${name}**: ${rule}`),
    ...legs.flatMap((leg) => [
      "",
      `## ${leg.id}`,
      "",
      `Starts from: ${told(leg.from)}`,
      "",
      "| Step | The person | What changes | Why |",
      "|---|---|---|---|",
      ...leg.steps.map((step) => {
        const changes = told(step.changes) || "nothing"
        return `| ${[step.id, inWords(step), changes, step.why].map(cell).join(" | ")} |`
      }),
    ]),
    "",
  ].join("\n")
}

if (import.meta.main) console.log(ENTRIES.map(printed).join("\n"))
